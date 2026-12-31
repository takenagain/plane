# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Competing writes and confirmations on separate PostgreSQL connections.

Pause after a real row lock, then ask PostgreSQL which session is waiting. The membership
endpoints on staging use UPDATE without SELECT FOR UPDATE. In the removal-first case
an outer transaction holds that write until the confirmation is blocked.
"""

import re
import threading
import time
from contextlib import contextmanager
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

import pytest
from django.db import connection, connections, transaction
from django.db.backends.signals import connection_created
from django.utils import timezone
from rest_framework import status
from rest_framework.test import APIClient

from plane.db.models import APIToken, FileAsset, Issue, Project, ProjectMember, User, WorkspaceMember

pytestmark = [pytest.mark.contract, pytest.mark.django_db(transaction=True)]

CONFIRM_LOCKS = ["file_assets", "project_members", "workspace_members"]
LIMIT = 20


@pytest.fixture
def scene(workspace, create_user, mock_celery):
    project = Project.objects.create(name="Lock project", identifier="LCK", workspace=workspace)
    ProjectMember.objects.create(project=project, member=create_user, role=20)
    issue = Issue.objects.create(name="Hidden issue", project=project, workspace=workspace)
    return SimpleNamespace(
        workspace=workspace, project=project, admin=create_user, issue=issue, base=f"/api/workspaces/{workspace.slug}"
    )


@pytest.fixture
def guest(scene):
    user = User.objects.create(email="guest@example.com", username="guest")
    WorkspaceMember.objects.create(workspace=scene.workspace, member=user, role=5)
    ProjectMember.objects.create(project=scene.project, member=user, role=5)
    return user


@pytest.fixture(autouse=True)
def limit_waits(transactional_db):
    """Apply time limits even if a request opens a new connection."""

    def set_limits(connection, **kwargs):
        with connection.cursor() as cursor:
            cursor.execute("SET lock_timeout = '10s'")
            cursor.execute("SET statement_timeout = '15s'")

    connection_created.connect(set_limits)
    try:
        yield
    finally:
        connection_created.disconnect(set_limits)


def with_for_update(sql):
    return sql.replace(" FOR NO KEY UPDATE", " FOR UPDATE")


class Rival(threading.Thread):
    """Record locks actually acquired, and optionally pause while holding one."""

    def __init__(self, action, pause_after=None, rewrite=None):
        super().__init__(daemon=True)
        self.action, self.pause_after, self.rewrite = action, pause_after, rewrite
        self.paused, self.go = threading.Event(), threading.Event()
        self.pid = self.result = self.error = None
        self.locked = []

    def _around_statement(self, execute, sql, params, many, context):
        self.pid = context["connection"].connection.info.backend_pid
        if self.rewrite:
            sql = self.rewrite(sql)
        result = execute(sql, params, many, context)
        lock = re.search(r'FOR (?:NO KEY )?UPDATE OF "(\w+)"', sql) or re.match(r'UPDATE "(project_members)"', sql)
        if lock:
            self.locked.append(lock[1])
            if lock[1] == self.pause_after and not self.paused.is_set():
                self.paused.set()
                assert self.go.wait(LIMIT), "paused writer was never released"
        return result

    def run(self):
        try:
            with connection.execute_wrapper(self._around_statement):
                self.result = self.action()
        except Exception as error:
            self.error = error
        finally:
            connections.close_all()
            self.paused.set()


@contextmanager
def rivals(first, second):
    try:
        first.start()
        assert first.paused.wait(LIMIT) and first.pause_after in first.locked, "writer did not reach its lock"
        yield
    finally:
        for thread in (first, second):
            thread.go.set()
        for thread in (first, second):
            if thread.ident is not None:
                thread.join(LIMIT)
        for thread in (first, second):
            assert not thread.is_alive(), "writer still running"
            if thread.error:
                raise thread.error


def wait_until_blocked_by(blocker, waiter):
    deadline = time.monotonic() + LIMIT
    with connection.cursor() as cursor:
        while time.monotonic() < deadline and waiter.is_alive():
            if waiter.pid:
                cursor.execute("SELECT %s = ANY(pg_blocking_pids(%s))", [blocker.pid, waiter.pid])
                if cursor.fetchone()[0]:
                    return
            time.sleep(0.02)
    pytest.fail(f"writer did not block the other request: {waiter.result!r} {waiter.error!r}")


@pytest.fixture
def metadata_task():
    """The metadata task; ``in_transaction`` tells for each call whether its connection was still in a transaction."""
    with mock.patch("plane.api.views.asset.get_asset_object_metadata") as task:
        task.in_transaction = []
        task.delay.side_effect = lambda **_: task.in_transaction.append(connection.in_atomic_block)
        yield task


def upload(scene, user, entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT):
    """A new file of the user: attached to nothing, not confirmed and without storage metadata."""
    asset = FileAsset(
        attributes={"name": "file.png", "type": "image/png", "size": 16},
        asset=f"{scene.workspace.id}/{uuid4().hex}-file.png",
        size=16,
        workspace=scene.workspace,
        project=scene.project,
        entity_type=entity_type,
    )
    # Outside a request BaseModel.save() clears created_by unless it is passed here
    asset.save(created_by_id=user.id)
    return asset


def confirm(scene, user, asset):
    token = APIToken.objects.create(user=user, label="Lock test", token=f"lock-test-{uuid4().hex}")
    url = f"/api/v1/workspaces/{scene.workspace.slug}/assets/{asset.id}/"

    def request():
        client = APIClient()
        client.credentials(HTTP_X_API_KEY=token.token)
        return client.patch(url, {"is_uploaded": True}, format="json")

    return request


def direct_write(model, pk, **changes):
    """Lock one row, stop there, then change it and commit."""

    def write():
        with transaction.atomic():
            # The lock strength an UPDATE of these columns takes
            model.objects.select_for_update(of=("self",), no_key=True).get(pk=pk)
            assert model.objects.filter(pk=pk).update(**changes) == 1

    return Rival(write, pause_after=model._meta.db_table)


def workspace_member(scene, user):
    return WorkspaceMember.objects.get(workspace=scene.workspace, member=user)


def remove_member(scene, user, removed_from="workspace"):
    if removed_from == "workspace":
        url = f"{scene.base}/members/{workspace_member(scene, user).pk}/"
    else:
        member = ProjectMember.objects.get(project=scene.project, member=user)
        url = f"{scene.base}/projects/{scene.project.id}/members/{member.pk}/"

    def remove():
        client = APIClient()
        client.force_authenticate(user=scene.admin)
        return client.delete(url)

    return remove


def confirm_during(writer, confirming, waits_for):
    """The writer holds its rows. The confirmation waits for the row in table ``waits_for`` until the writer commits."""
    with rivals(writer, confirming):
        confirming.start()
        wait_until_blocked_by(writer, confirming)
        # It holds everything before that table, so this also shows the order of its locks.
        assert confirming.locked == CONFIRM_LOCKS[: CONFIRM_LOCKS.index(waits_for)]
    return confirming.result


def assert_not_confirmed(asset, metadata_task):
    row = FileAsset.all_objects.get(pk=asset.pk)
    assert row.is_uploaded is False
    metadata_task.delay.assert_not_called()
    return row


class TestAnotherWriterCommitsFirst:
    def test_file_attached_to_a_hidden_work_item_is_refused(self, scene, guest, metadata_task):
        asset = upload(scene, guest)
        confirming = Rival(confirm(scene, guest, asset))

        response = confirm_during(
            direct_write(FileAsset, asset.pk, issue=scene.issue), confirming, waits_for="file_assets"
        )

        assert response.status_code == status.HTTP_403_FORBIDDEN
        assert confirming.locked == CONFIRM_LOCKS
        assert assert_not_confirmed(asset, metadata_task).issue_id == scene.issue.id

    def test_deleted_file_is_not_found(self, scene, guest, metadata_task):
        asset = upload(scene, guest)
        deletion = direct_write(FileAsset, asset.pk, is_deleted=True, deleted_at=timezone.now())

        response = confirm_during(deletion, Rival(confirm(scene, guest, asset)), waits_for="file_assets")

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert assert_not_confirmed(asset, metadata_task).is_deleted is True

    @pytest.mark.parametrize("removed_from", ["workspace", "project"])
    def test_removed_uploader_is_refused(self, scene, guest, metadata_task, removed_from):
        asset = upload(scene, guest)
        remove = remove_member(scene, guest, removed_from)
        removal = Rival(transaction.atomic(remove), pause_after="project_members")

        response = confirm_during(removal, Rival(confirm(scene, guest, asset)), waits_for="project_members")

        assert removal.result.status_code == status.HTTP_204_NO_CONTENT
        assert response.status_code == status.HTTP_403_FORBIDDEN
        assert_not_confirmed(asset, metadata_task)

    def test_uploader_without_workspace_membership_is_refused(self, scene, guest, metadata_task):
        """The project membership stays active, so only the check after the workspace lock refuses this."""
        asset = upload(scene, guest)
        ending = direct_write(WorkspaceMember, workspace_member(scene, guest).pk, is_active=False)

        response = confirm_during(ending, Rival(confirm(scene, guest, asset)), waits_for="workspace_members")

        assert ProjectMember.objects.get(project=scene.project, member=guest).is_active is True
        assert response.status_code == status.HTTP_403_FORBIDDEN
        assert_not_confirmed(asset, metadata_task)


@pytest.mark.parametrize("pause_after", CONFIRM_LOCKS[1:])
def test_confirmation_and_a_removal_that_waits_for_it_both_complete(scene, guest, metadata_task, pause_after):
    """The removal must wait for the project row, even before confirmation locks the workspace row."""
    asset = upload(scene, guest)
    confirming = Rival(confirm(scene, guest, asset), pause_after=pause_after)
    removal = Rival(remove_member(scene, guest))
    with rivals(confirming, removal):
        assert confirming.locked == CONFIRM_LOCKS[: CONFIRM_LOCKS.index(pause_after) + 1]
        removal.start()
        wait_until_blocked_by(confirming, removal)
        metadata_task.delay.assert_not_called()

    for rival in (confirming, removal):
        assert rival.result.status_code == status.HTTP_204_NO_CONTENT
    assert confirming.locked == CONFIRM_LOCKS
    assert FileAsset.objects.get(pk=asset.pk).is_uploaded is True
    assert ProjectMember.objects.get(project=scene.project, member=guest).is_active is False
    metadata_task.delay.assert_called_once_with(asset_id=str(asset.id))
    assert metadata_task.in_transaction == [False]


class TestCoverIsLinkedWhileItsFileIsBeingConfirmed:
    """Linking a cover checks the foreign key, which must not wait for the lock on the file."""

    @pytest.fixture
    def cover(self, scene):
        return upload(scene, scene.admin, FileAsset.EntityTypeContext.PROJECT_COVER)

    def link(self, scene, cover):
        return Rival(lambda: Project.objects.filter(pk=scene.project.pk).update(cover_image_asset=cover))

    def test_link_commits_while_the_confirmation_holds_its_locks(self, scene, cover, metadata_task):
        confirming = Rival(confirm(scene, scene.admin, cover), pause_after="workspace_members")
        linking = self.link(scene, cover)
        with rivals(confirming, linking):
            assert confirming.locked == CONFIRM_LOCKS
            linking.start()
            linking.join(LIMIT / 2)

            assert not linking.is_alive()
            assert confirming.is_alive() and not confirming.go.is_set()
            assert Project.objects.get(pk=scene.project.pk).cover_image_asset_id == cover.id
        assert confirming.result.status_code == status.HTTP_204_NO_CONTENT

    def test_with_for_update_the_link_waits_for_the_confirmation(self, scene, cover, metadata_task):
        """Shows the wait only. No deadlock is produced here."""
        confirming = Rival(confirm(scene, scene.admin, cover), pause_after="workspace_members", rewrite=with_for_update)
        linking = self.link(scene, cover)
        with rivals(confirming, linking):
            linking.start()
            wait_until_blocked_by(confirming, linking)
            assert linking.is_alive()
        assert confirming.result.status_code == status.HTTP_204_NO_CONTENT
