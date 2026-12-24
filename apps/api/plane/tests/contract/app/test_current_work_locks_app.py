# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Row locks of Current Work and the membership endpoints on separate PostgreSQL connections.

Every rival runs in its own thread, so it has its own connection and transaction and really commits. A rival can stop
right after one of its own row locks. The test then waits until PostgreSQL itself reports who blocks whom, so no
assertion depends on a sleep.

Foreign keys are checked at commit with FOR KEY SHARE, which waits for FOR UPDATE but not for FOR NO KEY UPDATE. The
tests named ``with_for_update`` run the same rivals with the stronger lock put back, to show that the scenario can
detect the problem at all.

Not covered here: adding members through the public API, whether a worker on its own connection sees a new project, and
a deadlock caused by an ordinary issue, comment or activity. For those writes the control only shows that they wait.

Every connection has a lock and a statement time limit, and a rival that is still running fails its test. Neither can
end a thread that hangs outside PostgreSQL, so give the whole run a limit too, and count reaching it as a failure:
``timeout -k 30 600 pytest plane/tests/contract/app/test_current_work_locks_app.py``. Accepting an invitation clears the
cache, so the run needs a disposable Valkey as well as a disposable PostgreSQL.
"""

import re
import threading
import time
from contextlib import contextmanager
from uuid import uuid4

import psycopg
import pytest
from django.db import DatabaseError, connection, connections, transaction
from django.db.backends.signals import connection_created
from rest_framework import status
from rest_framework.test import APIClient

from plane.db.models import (
    CurrentWorkEntry,
    CurrentWorkList,
    Issue,
    IssueActivity,
    IssueComment,
    Project,
    ProjectMember,
    User,
    WorkspaceMember,
    WorkspaceMemberInvite,
)

ADMIN, MEMBER, GUEST = 20, 15, 5
# Seconds. PostgreSQL looks for a deadlock after ``deadlock_timeout``, one second by default. The time limits come much
# later, so they cannot cancel a request that PostgreSQL would have reported as a deadlock. The lock limit is the one
# that also covers the foreign-key checks inside COMMIT.
LOCK_TIMEOUT, STATEMENT_TIMEOUT = 10, 15
# How long a test waits for a thread.
LIMIT = 20

pytestmark = [pytest.mark.contract, pytest.mark.django_db(transaction=True)]


@pytest.fixture(autouse=True)
def _no_tasks(mock_celery):
    """Tasks are not part of these races."""


def set_time_limits(connection, **_):
    # Outside a transaction, because a rollback would undo SET.
    with connection.cursor() as cursor:
        cursor.execute(f"SET lock_timeout = '{LOCK_TIMEOUT}s'")
        cursor.execute(f"SET statement_timeout = '{STATEMENT_TIMEOUT}s'")


@contextmanager
def time_limits():
    """Limit the current connection and every connection that any thread opens meanwhile."""
    connection_created.connect(set_time_limits)
    try:
        if connection.connection is None:
            connection.ensure_connection()
        else:
            set_time_limits(connection)
        yield
    finally:
        connection_created.disconnect(set_time_limits)


def fail_if_a_rival_is_running():
    if running := [thread for thread in threading.enumerate() if isinstance(thread, Rival)]:
        pytest.fail(f"still running and may hold locks: {running}")


@pytest.fixture(autouse=True)
def _limited(transactional_db):
    # Django closes the connection after it has emptied the tables, so the limits also cover that and then end.
    fail_if_a_rival_is_running()
    with time_limits():
        yield
    fail_if_a_rival_is_running()


class UnsupportedLock(AssertionError):
    """A locking statement whose locked table ``locked_table`` cannot tell."""


def locked_table(sql):
    """The table whose rows a statement locks, or None if it locks none.

    A table that is only read, in a subquery or a join, must not count. PostgreSQL names the locked table in ``OF``.
    Without ``OF`` it locks every table of the query, so that is accepted only for a query on a single table.
    """
    clauses = re.findall(r"\bFOR (?:NO KEY )?UPDATE\b", sql)
    if not clauses:
        return None
    end = re.search(r' FOR (?:NO KEY )?UPDATE(?: OF "(\w+)")?(?: NOWAIT| SKIP LOCKED)?$', sql)
    if end and len(clauses) == 1:
        if (table := end[1]) and f' FROM "{table}" ' in sql:
            return table
        only = re.search(r' FROM "(\w+)" (?:WHERE|ORDER BY|LIMIT|FOR) ', sql)
        if not end[1] and only and len(re.findall(r"\b(?:FROM|JOIN)\b", sql)) == 1:
            return only[1]
    raise UnsupportedLock(sql)


def is_row_lock(sql, table):
    return locked_table(sql) == table


def with_for_update(sql):
    return sql.replace(" FOR NO KEY UPDATE", " FOR UPDATE")


class Rival(threading.Thread):
    """One request or write on its own connection, optionally stopping after its row lock on ``pause_after``."""

    def __init__(self, action, pause_after=None, rewrite=None):
        super().__init__(daemon=True)
        self.action, self.pause_after, self.rewrite = action, pause_after, rewrite
        self.paused, self.go = threading.Event(), threading.Event()
        self.pid = self.result = self.error = self.unsupported = None
        self.database_errors = []
        # Tables in the order of the lock statements: all of them, and those that had run at the pause.
        self.locked, self.held = [], None

    def _around_statement(self, execute, sql, params, many, context):
        if self.rewrite:
            sql = self.rewrite(sql)
        try:
            table = locked_table(sql)
            pause = self.pause_after and self.held is None and is_row_lock(sql, self.pause_after)
        except UnsupportedLock as error:
            # The view would turn this into an ordinary error response, so keep it for the test.
            self.unsupported = error
            raise
        try:
            result = execute(sql, params, many, context)
        except DatabaseError as error:
            self.database_errors.append(error)
            raise
        if table:
            self.locked.append(table)
        if pause:
            self.held = list(self.locked)
            self.pid = context["connection"].connection.info.backend_pid
            self.paused.set()
            self.go.wait(LIMIT)
        return result

    def run(self):
        own_connection = connections["default"]
        commit = own_connection._commit

        def recording_commit():
            # A foreign-key check fails inside COMMIT, which statement wrappers do not see.
            try:
                return commit()
            except DatabaseError as error:
                self.database_errors.append(error)
                raise

        own_connection._commit = recording_commit
        try:
            with own_connection.execute_wrapper(self._around_statement):
                self.result = self.action()
        except Exception as error:
            self.error = error
        finally:
            connections.close_all()
            # Whoever waits for a pause that never came need not wait for the limit.
            self.paused.set()

    def _failed_with(self, *errors):
        return any(isinstance(error.__cause__, errors) for error in self.database_errors)

    @property
    def deadlocked(self):
        return self._failed_with(psycopg.errors.DeadlockDetected)

    @property
    def timed_out(self):
        return self._failed_with(psycopg.errors.LockNotAvailable, psycopg.errors.QueryCanceled)


@contextmanager
def rivals(*threads):
    """Release and join every thread, also when an assertion fails, so no lock outlives the test."""
    try:
        yield
    finally:
        for thread in threads:
            thread.go.set()
        for thread in threads:
            if thread.ident is not None:
                thread.join(LIMIT)
        # Also when the test has already failed: its own error stays visible as the context of this one.
        fail_if_a_rival_is_running()
        for thread in threads:
            assert thread.unsupported is None, f"cannot tell which table this locks: {thread.unsupported}"
            assert not thread.timed_out, f"reached a time limit: {thread.database_errors!r}"


def start_and_pause(rival):
    rival.start()
    assert rival.paused.wait(LIMIT) and rival.held, f"never reached its lock: {rival.result!r} {rival.error!r}"


def wait_until_blocked_by(rival):
    """Wait until PostgreSQL reports a session of this database that waits for the rival."""
    deadline = time.monotonic() + LIMIT
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT count(*) FROM pg_stat_activity"
                " WHERE datname = current_database() AND %s = ANY(pg_blocking_pids(pid))",
                [rival.pid],
            )
            if cursor.fetchone()[0]:
                return
        time.sleep(0.02)
    pytest.fail("nothing waits for the paused rival")


def finish(first, second):
    first.go.set()
    second.go.set()
    first.join(LIMIT)
    second.join(LIMIT)
    assert not first.is_alive() and not second.is_alive()


def client_for(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def make_user(name):
    return User.objects.create(email=f"{name}@example.com", username=f"{name}-{uuid4().hex[:8]}")


class Scene:
    """A workspace with one project and four people; ``admin`` owns both."""

    def __init__(self, workspace, admin):
        self.workspace, self.admin = workspace, admin
        self.base = f"/api/workspaces/{workspace.slug}"
        self.project = Project.objects.create(name="Lock project", identifier="LCK", workspace=workspace)
        ProjectMember.objects.create(project=self.project, member=admin, role=ADMIN)
        self.newcomer, self.leaver, self.reader, self.invitee = map(
            make_user, ("newcomer", "leaver", "reader", "invitee")
        )
        self.workspace_member = {
            user: WorkspaceMember.objects.create(workspace=workspace, member=user, role=MEMBER)
            for user in (self.newcomer, self.leaver, self.reader)
        }
        for user in (self.leaver, self.reader):
            ProjectMember.objects.create(project=self.project, member=user, role=MEMBER)
        # Was a member before; accepting the invitation reactivates the workspace row.
        WorkspaceMember.objects.create(workspace=workspace, member=self.invitee, role=MEMBER, is_active=False)
        ProjectMember.objects.create(project=self.project, member=self.invitee, role=MEMBER, is_active=False)
        self.invitation = WorkspaceMemberInvite.objects.create(
            workspace=workspace, email=self.invitee.email, token="lock-test-token", role=MEMBER
        )
        self.issue = Issue.objects.create(name="Lock issue", project=self.project, workspace=workspace)

    # Requests. Each returns a function, because the client call must happen inside the rival's thread.
    def add_member(self, user):
        url = f"{self.base}/projects/{self.project.id}/members/"
        body = {"members": [{"member_id": str(user.id), "role": MEMBER}]}
        return lambda: client_for(self.admin).post(url, body, format="json")

    def remove(self, user):
        url = f"{self.base}/members/{self.workspace_member[user].pk}/"
        return lambda: client_for(self.admin).delete(url)

    def demote(self, user):
        url = f"{self.base}/members/{self.workspace_member[user].pk}/"
        return lambda: client_for(self.admin).patch(url, {"role": GUEST}, format="json")

    def accept_invitation(self):
        url = f"{self.base}/invitations/{self.invitation.pk}/join/"
        body = {"token": self.invitation.token, "accepted": True}
        return lambda: client_for(self.invitee).post(url, body, format="json")

    def add_current_work(self, user):
        body = {
            "kind": "work_item",
            "issue_id": str(self.issue.id),
            "request_id": str(uuid4()),
            "expected_revision": "0",
        }
        return lambda: client_for(user).post(f"{self.base}/current-work/entries/", body, format="json")

    def rival_action(self, name):
        return {
            "removal": lambda: self.remove(self.leaver),
            "demotion": lambda: self.demote(self.leaver),
            "invitation": self.accept_invitation,
        }[name]()

    def assert_rival_applied(self, name, response):
        assert response.status_code == (status.HTTP_204_NO_CONTENT if name == "removal" else status.HTTP_200_OK)
        user = self.invitee if name == "invitation" else self.leaver
        member = WorkspaceMember.objects.get(workspace=self.workspace, member=user)
        project_member = ProjectMember.objects.get(project=self.project, member=user)
        assert {
            "removal": (member.is_active, project_member.is_active) == (False, False),
            "demotion": (member.role, project_member.role) == (GUEST, GUEST),
            "invitation": member.is_active,
        }[name]


@pytest.fixture
def scene(workspace, create_user):
    return Scene(workspace, create_user)


WORKSPACE_WIDE = ("removal", "demotion", "invitation")
# What the first Current Work entry must hold when it is stopped after its last row lock.
CURRENT_WORK_LOCKS = ["current_work_lists", "issues", "projects", "project_members", "workspace_members"]


def test_every_connection_has_time_limits_far_above_the_deadlock_check():
    def limits():
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT name, setting::int FROM pg_settings"
                " WHERE name IN ('deadlock_timeout', 'lock_timeout', 'statement_timeout')"
            )
            return dict(cursor.fetchall())

    rival = Rival(limits)
    with rivals(rival):
        rival.start()
        rival.join(LIMIT)
    for found in (limits(), rival.result):
        assert (found["lock_timeout"], found["statement_timeout"]) == (LOCK_TIMEOUT * 1000, STATEMENT_TIMEOUT * 1000)
        assert found["deadlock_timeout"] * 5 <= found["lock_timeout"]


def cross(scene, project_side, other):
    """``project_side`` holds the project and its members. ``other`` then holds the workspace and waits for the project.

    When ``project_side`` commits, its new row is checked against the workspace that ``other`` holds.
    """
    with rivals(project_side, other):
        start_and_pause(project_side)
        other.start()
        wait_until_blocked_by(project_side)
        finish(project_side, other)
    for rival in (project_side, other):
        assert rival.error is None


@pytest.mark.parametrize("other", WORKSPACE_WIDE)
class TestMemberAdditionAgainstWorkspaceWideChange:
    def test_both_complete(self, scene, other):
        adding = Rival(scene.add_member(scene.newcomer), pause_after="workspace_members")
        changing = Rival(scene.rival_action(other))

        cross(scene, adding, changing)

        assert adding.database_errors == changing.database_errors == []
        assert adding.result.status_code == status.HTTP_201_CREATED
        assert ProjectMember.objects.filter(project=scene.project, member=scene.newcomer, is_active=True).exists()
        scene.assert_rival_applied(other, changing.result)

    def test_with_for_update_one_of_them_is_cancelled(self, scene, other):
        adding = Rival(scene.add_member(scene.newcomer), pause_after="workspace_members", rewrite=with_for_update)
        changing = Rival(scene.rival_action(other), rewrite=with_for_update)

        cross(scene, adding, changing)

        assert sorted([adding.deadlocked, changing.deadlocked]) == [False, True]


@pytest.mark.parametrize("other", WORKSPACE_WIDE)
class TestFirstCurrentWorkEntryAgainstWorkspaceWideChange:
    def test_both_complete(self, scene, other):
        inserting = Rival(scene.add_current_work(scene.reader), pause_after="workspace_members")
        changing = Rival(scene.rival_action(other))

        cross(scene, inserting, changing)
        assert inserting.held == CURRENT_WORK_LOCKS

        assert inserting.database_errors == changing.database_errors == []
        assert inserting.result.status_code == status.HTTP_201_CREATED
        work_list = CurrentWorkList.objects.get(owner=scene.reader, workspace=scene.workspace)
        assert list(work_list.entries.values_list("issue_id", flat=True)) == [scene.issue.id]
        scene.assert_rival_applied(other, changing.result)

    def test_with_for_update_one_of_them_is_cancelled(self, scene, other):
        inserting = Rival(
            scene.add_current_work(scene.reader), pause_after="workspace_members", rewrite=with_for_update
        )
        changing = Rival(scene.rival_action(other), rewrite=with_for_update)

        cross(scene, inserting, changing)
        assert inserting.held == CURRENT_WORK_LOCKS

        assert sorted([inserting.deadlocked, changing.deadlocked]) == [False, True]


def new_issue(scene):
    return Issue.objects.create(name="Ordinary issue", project=scene.project, workspace=scene.workspace)


def new_comment(scene):
    return IssueComment.objects.create(
        issue=scene.issue, project=scene.project, workspace=scene.workspace, actor=scene.admin, comment_html="<p>x</p>"
    )


def new_activity(scene):
    return IssueActivity.objects.create(
        issue=scene.issue, project=scene.project, workspace=scene.workspace, actor=scene.admin, comment="changed"
    )


@pytest.mark.parametrize("create", [new_issue, new_comment, new_activity])
class TestOrdinaryChildRowsDuringWorkspaceWideRemoval:
    def writer(self, scene, create):
        def write():
            with transaction.atomic():
                return create(scene)

        return Rival(write)

    # After the workspace row only, and after the last lock, when all projects are held too.
    @pytest.mark.parametrize("held", ["workspaces", "workspace_members"])
    def test_child_row_commits_while_the_removal_still_holds_its_locks(self, scene, create, held):
        removal = Rival(scene.remove(scene.leaver), pause_after=held)
        writer = self.writer(scene, create)
        with rivals(removal, writer):
            start_and_pause(removal)
            writer.start()
            writer.join(LIMIT / 2)

            assert not writer.is_alive()
            assert removal.is_alive() and not removal.go.is_set()
            assert writer.error is None and writer.database_errors == []
            assert type(writer.result).objects.filter(pk=writer.result.pk).exists()
        assert removal.result.status_code == status.HTTP_204_NO_CONTENT

    def test_with_for_update_the_child_row_waits_for_the_removal(self, scene, create):
        """Shows the wait only. No deadlock is produced here."""
        removal = Rival(scene.remove(scene.leaver), pause_after="workspaces", rewrite=with_for_update)
        writer = self.writer(scene, create)
        with rivals(removal, writer):
            start_and_pause(removal)
            writer.start()
            wait_until_blocked_by(removal)
            assert writer.is_alive()

    def test_child_row_commits_while_current_work_holds_its_source(self, scene, create):
        reading = Rival(scene.add_current_work(scene.reader), pause_after="workspace_members")
        writer = self.writer(scene, create)
        with rivals(reading, writer):
            start_and_pause(reading)
            assert reading.held == CURRENT_WORK_LOCKS
            writer.start()
            writer.join(LIMIT / 2)

            assert not writer.is_alive()
            assert reading.is_alive() and not reading.go.is_set()
            assert writer.error is None and writer.database_errors == []
        assert reading.result.status_code == status.HTTP_201_CREATED


class TestLocksStillDecideMembershipRaces:
    """The weaker lock must still exclude the other holders of the same rows."""

    def test_removed_person_cannot_be_added_by_a_request_that_waited(self, scene):
        removal = Rival(scene.remove(scene.leaver), pause_after="workspace_members")
        adding = Rival(scene.add_member(scene.leaver))
        with rivals(removal, adding):
            start_and_pause(removal)
            adding.start()
            wait_until_blocked_by(removal)
            finish(removal, adding)

        assert removal.result.status_code == status.HTTP_204_NO_CONTENT
        assert adding.result.status_code == status.HTTP_404_NOT_FOUND
        assert not ProjectMember.objects.filter(member=scene.leaver, is_active=True).exists()

    def test_removal_sees_the_project_whose_creation_it_waited_for(self, scene):
        body = {"name": "Created meanwhile", "identifier": "NEW", "project_lead": str(scene.leaver.id)}
        creating = Rival(
            lambda: client_for(scene.admin).post(f"{scene.base}/projects/", body, format="json"),
            pause_after="workspaces",
        )
        removal = Rival(scene.remove(scene.leaver))
        with rivals(creating, removal):
            start_and_pause(creating)
            removal.start()
            wait_until_blocked_by(creating)
            finish(creating, removal)

        assert creating.result.status_code == status.HTTP_201_CREATED
        assert removal.result.status_code == status.HTTP_204_NO_CONTENT
        memberships = ProjectMember.objects.filter(member=scene.leaver)
        assert memberships.filter(project_id=creating.result.data["id"]).exists()
        assert not memberships.filter(is_active=True).exists()

    def test_current_work_read_that_waited_for_a_demotion_hides_the_title(self, scene):
        work_list = CurrentWorkList.objects.create(owner=scene.leaver, workspace=scene.workspace)
        entry = CurrentWorkEntry.objects.create(
            list=work_list, kind="work_item", issue=scene.issue, position=0, request_id=uuid4()
        )
        demotion = Rival(scene.demote(scene.leaver), pause_after="workspace_members")
        reading = Rival(lambda: client_for(scene.leaver).get(f"{scene.base}/current-work/"))
        with rivals(demotion, reading):
            start_and_pause(demotion)
            reading.start()
            wait_until_blocked_by(demotion)
            finish(demotion, reading)

        assert demotion.result.status_code == status.HTTP_200_OK
        assert reading.result.json()["entries"] == [{"id": str(entry.id), "kind": "work_item", "unavailable": True}]
