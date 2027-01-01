# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Contract tests for who may confirm an upload on the external-API ``GenericAssetEndpoint``.

``patch`` follows the web app's rule (``can_modify_asset``): the uploader, or an
admin of the entity the asset belongs to. It only marks the asset as uploaded.
A restricted guest may confirm their own attachment while it is bound to nothing,
but gains no read access by that, and none to work items hidden from them.

Changes by another request while a confirmation runs are tested in ``test_generic_asset_confirm_locks``.
"""

from unittest import mock
from uuid import uuid4

import pytest
from django.db import transaction
from django.utils import timezone
from rest_framework import status

from plane.db.models import (
    FileAsset,
    Issue,
    IssueComment,
    Page,
    Project,
    ProjectMember,
    ProjectPage,
    WorkspaceMember,
)
from plane.tests.factories import UserFactory


def asset_detail_url(slug, asset_id):
    return f"/api/v1/workspaces/{slug}/assets/{asset_id}/"


@pytest.fixture
def guest_project(db, workspace, create_user):
    """A project the token holder is a guest of, in a workspace they are a guest of."""
    WorkspaceMember.objects.filter(workspace=workspace, member=create_user).update(role=5)
    project = Project.objects.create(name="Guest Project", identifier="GST", workspace=workspace)
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=5, is_active=True)
    return project


def _attachment(workspace, project, creator, is_uploaded):
    asset = FileAsset(
        attributes={"name": "file.pdf", "type": "application/pdf", "size": 1024},
        asset=f"{workspace.id}/{uuid4().hex}-file.pdf",
        size=1024,
        workspace=workspace,
        project=project,
        entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
        is_uploaded=is_uploaded,
        # Pre-populated so the handler does not enqueue the metadata task
        storage_metadata={"size": 1024},
    )
    # Outside a request BaseModel.save() clears created_by unless it is passed here
    asset.save(created_by_id=creator.id)
    return asset


def _hidden_issue(workspace, project):
    issue = Issue(name="Someone else's work item", project=project, workspace=workspace)
    issue.save(created_by_id=UserFactory().id)
    return issue


def _confirm(client, workspace, asset, /, **body):
    return client.patch(asset_detail_url(workspace.slug, asset.id), {"is_uploaded": True, **body}, format="json")


def _assert_refused(response, asset):
    assert response.status_code == status.HTTP_403_FORBIDDEN, getattr(response, "data", None)
    asset.refresh_from_db()
    assert asset.is_uploaded is False


@pytest.mark.contract
class TestGenericAssetPatchScope:
    @pytest.mark.django_db
    def test_patch_denied_for_asset_the_caller_cannot_modify(self, api_key_client, workspace, guest_project):
        asset = _attachment(workspace, guest_project, UserFactory(), is_uploaded=True)

        response = api_key_client.patch(
            asset_detail_url(workspace.slug, asset.id), {"is_uploaded": False}, format="json"
        )

        assert response.status_code == status.HTTP_403_FORBIDDEN, getattr(response, "data", None)
        asset.refresh_from_db()
        assert asset.is_uploaded is True

    @pytest.mark.django_db
    def test_uploader_can_confirm_own_upload(self, api_key_client, workspace, guest_project):
        """The upload-then-confirm flow keeps working for a caller who is only a guest."""
        payload = {"name": "upload.png", "type": "image/png", "size": 16, "project_id": str(guest_project.id)}
        with mock.patch("plane.api.views.asset.S3Storage", autospec=True) as mock_storage:
            mock_storage.return_value.generate_presigned_post.return_value = {"url": "https://x"}
            created = api_key_client.post(f"/api/v1/workspaces/{workspace.slug}/assets/", payload, format="json")
        assert created.status_code == status.HTTP_200_OK, getattr(created, "data", None)
        asset = FileAsset.objects.get(id=created.data["asset_id"])
        assert asset.is_uploaded is False

        with mock.patch("plane.api.views.asset.get_asset_object_metadata"):
            response = api_key_client.patch(
                asset_detail_url(workspace.slug, asset.id), {"is_uploaded": True}, format="json"
            )

        assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
        asset.refresh_from_db()
        assert asset.is_uploaded is True

    @pytest.mark.django_db
    def test_uploader_cannot_confirm_on_a_work_item_hidden_from_them(
        self, api_key_client, workspace, guest_project, create_user
    ):
        issue = Issue(name="Someone else's work item", project=guest_project, workspace=workspace)
        issue.save(created_by_id=UserFactory().id)
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        FileAsset.objects.filter(pk=asset.pk).update(issue=issue)

        response = api_key_client.patch(
            asset_detail_url(workspace.slug, asset.id), {"is_uploaded": True}, format="json"
        )

        assert response.status_code == status.HTTP_403_FORBIDDEN, getattr(response, "data", None)
        asset.refresh_from_db()
        assert asset.is_uploaded is False

    @pytest.mark.django_db
    def test_uploader_removed_from_the_project_cannot_confirm(
        self, api_key_client, workspace, guest_project, create_user
    ):
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        ProjectMember.objects.filter(project=guest_project, member=create_user).update(is_active=False)

        response = api_key_client.patch(
            asset_detail_url(workspace.slug, asset.id), {"is_uploaded": True}, format="json"
        )

        assert response.status_code == status.HTTP_403_FORBIDDEN, getattr(response, "data", None)
        asset.refresh_from_db()
        assert asset.is_uploaded is False

    @pytest.mark.django_db
    def test_confirming_gives_a_restricted_guest_no_read_access(
        self, api_key_client, workspace, guest_project, create_user
    ):
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        url = asset_detail_url(workspace.slug, asset.id)

        assert api_key_client.patch(url, {"is_uploaded": True}, format="json").status_code == status.HTTP_204_NO_CONTENT
        with mock.patch("plane.api.views.asset.S3Storage", autospec=True) as mock_storage:
            response = api_key_client.get(url)

        assert response.status_code == status.HTTP_403_FORBIDDEN, getattr(response, "data", None)
        mock_storage.return_value.generate_presigned_url.assert_not_called()

    @pytest.mark.django_db
    def test_patch_does_not_unset_is_uploaded(self, api_key_client, workspace, guest_project, create_user):
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=True)

        response = api_key_client.patch(
            asset_detail_url(workspace.slug, asset.id), {"is_uploaded": False}, format="json"
        )

        assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
        asset.refresh_from_db()
        assert asset.is_uploaded is True

    @pytest.mark.django_db
    @pytest.mark.parametrize("bound_to", ["comment", "page"])
    def test_uploader_cannot_confirm_on_a_comment_or_page_hidden_from_them(
        self, api_key_client, workspace, guest_project, create_user, bound_to
    ):
        if bound_to == "comment":
            bound = IssueComment.objects.create(
                issue=_hidden_issue(workspace, guest_project), project=guest_project, comment_html="<p>x</p>"
            )
        else:
            # Public, so only the guest rule hides it
            bound = Page.objects.create(
                name="Page", workspace=workspace, owned_by=UserFactory(), access=Page.PUBLIC_ACCESS
            )
            ProjectPage.objects.create(workspace=workspace, project=guest_project, page=bound)
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        FileAsset.objects.filter(pk=asset.pk).update(**{bound_to: bound})

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    def test_uploader_cannot_confirm_an_unattached_file_of_another_type(
        self, api_key_client, workspace, guest_project, create_user
    ):
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        FileAsset.objects.filter(pk=asset.pk).update(entity_type=FileAsset.EntityTypeContext.ISSUE_DESCRIPTION)

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    @pytest.mark.parametrize("uploader", ["someone_else", "nobody"])
    def test_guest_cannot_confirm_an_unattached_file_they_did_not_upload(
        self, api_key_client, workspace, guest_project, uploader
    ):
        asset = _attachment(workspace, guest_project, UserFactory(), is_uploaded=False)
        if uploader == "nobody":
            FileAsset.objects.filter(pk=asset.pk).update(created_by=None)

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    @pytest.mark.parametrize("uploader", ["someone_else", "nobody"])
    def test_workspace_admin_who_is_a_project_guest_cannot_confirm_a_file_they_did_not_upload(
        self, api_key_client, workspace, guest_project, create_user, uploader
    ):
        """``can_modify_asset`` treats this caller as an admin, but as a restricted guest they may not read the file."""
        WorkspaceMember.objects.filter(workspace=workspace, member=create_user).update(role=20)
        asset = _attachment(workspace, guest_project, UserFactory(), is_uploaded=False)
        if uploader == "nobody":
            FileAsset.objects.filter(pk=asset.pk).update(created_by=None)

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    def test_member_cannot_confirm_a_readable_file_they_did_not_upload(
        self, api_key_client, workspace, guest_project, create_user
    ):
        """A member may read the file, so only ``can_modify_asset`` refuses this."""
        for model in (WorkspaceMember, ProjectMember):
            model.objects.filter(workspace=workspace, member=create_user).update(role=15)
        asset = _attachment(workspace, guest_project, UserFactory(), is_uploaded=False)

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    @pytest.mark.parametrize(
        "model, ended",
        [
            (WorkspaceMember, {"is_active": False}),
            (WorkspaceMember, {"deleted_at": timezone.now}),
            (ProjectMember, {"deleted_at": timezone.now}),
        ],
        ids=["workspace_revoked", "workspace_deleted", "project_deleted"],
    )
    def test_uploader_whose_membership_ended_cannot_confirm(
        self, api_key_client, workspace, guest_project, create_user, model, ended
    ):
        """Only the named row ends; the other membership stays active."""
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        changes = {field: value() if callable(value) else value for field, value in ended.items()}
        assert model.objects.filter(workspace=workspace, member=create_user).update(**changes) == 1

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)

    @pytest.mark.django_db
    def test_confirming_changes_only_is_uploaded(self, api_key_client, workspace, guest_project, create_user):
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        row = FileAsset.all_objects.filter(pk=asset.pk).values()
        before = row.get()
        other = UserFactory()
        other_project = Project.objects.create(name="Other project", identifier="OTH", workspace=workspace)
        issue = _hidden_issue(workspace, guest_project)

        response = _confirm(
            api_key_client,
            workspace,
            asset,
            created_by=str(other.id),
            created_by_id=str(other.id),
            user=str(other.id),
            entity_type=FileAsset.EntityTypeContext.PROJECT_COVER,
            entity_identifier=str(issue.id),
            issue=str(issue.id),
            issue_id=str(issue.id),
            workspace=str(uuid4()),
            workspace_id=str(uuid4()),
            project=str(other_project.id),
            project_id=str(other_project.id),
            is_deleted=True,
            attributes={"name": "other.svg", "type": "image/svg+xml"},
            storage_metadata={},
        )

        assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
        assert row.get() == {**before, "is_uploaded": True}


@pytest.mark.contract
@pytest.mark.django_db(transaction=True)
class TestGenericAssetMetadataTask:
    """The metadata task is queued by a committed confirmation only.

    ``transaction=True``, so commits are real. An outer transaction in the test holds the commit back.
    """

    @pytest.fixture
    def asset(self, workspace, guest_project, create_user):
        """The guest's own new upload, which has no storage metadata yet."""
        asset = _attachment(workspace, guest_project, create_user, is_uploaded=False)
        FileAsset.objects.filter(pk=asset.pk).update(storage_metadata={})
        return asset

    @pytest.fixture
    def metadata_task(self):
        with mock.patch("plane.api.views.asset.get_asset_object_metadata") as task:
            yield task

    def test_queued_once_and_only_after_the_commit(self, api_key_client, workspace, asset, metadata_task):
        with transaction.atomic():
            response = _confirm(api_key_client, workspace, asset)
            assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
            metadata_task.delay.assert_not_called()

        metadata_task.delay.assert_called_once_with(asset_id=str(asset.id))
        asset.refresh_from_db()
        assert asset.is_uploaded is True

    def test_not_queued_when_the_confirmation_rolls_back(self, api_key_client, workspace, asset, metadata_task):
        with transaction.atomic():
            response = _confirm(api_key_client, workspace, asset)
            assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
            transaction.set_rollback(True)

        metadata_task.delay.assert_not_called()
        asset.refresh_from_db()
        assert asset.is_uploaded is False

    def test_not_queued_when_the_save_fails(self, api_key_client, workspace, asset, metadata_task):
        with mock.patch.object(FileAsset, "save", side_effect=RuntimeError("private detail")):
            response = _confirm(api_key_client, workspace, asset)

        assert response.status_code == status.HTTP_500_INTERNAL_SERVER_ERROR
        assert response.data == {"error": "Something went wrong please try again later"}
        metadata_task.delay.assert_not_called()
        asset.refresh_from_db()
        assert asset.is_uploaded is False

    def test_not_queued_when_the_confirmation_is_refused(
        self, api_key_client, workspace, guest_project, asset, metadata_task
    ):
        FileAsset.objects.filter(pk=asset.pk).update(issue=_hidden_issue(workspace, guest_project))

        _assert_refused(_confirm(api_key_client, workspace, asset), asset)
        metadata_task.delay.assert_not_called()

    def test_confirmation_stands_when_the_task_cannot_be_queued(self, api_key_client, workspace, asset, metadata_task):
        error = metadata_task.delay.side_effect = RuntimeError("broker unavailable")

        with mock.patch("plane.api.views.asset.log_exception") as mock_log:
            response = _confirm(api_key_client, workspace, asset)

        assert response.status_code == status.HTTP_204_NO_CONTENT, getattr(response, "data", None)
        metadata_task.delay.assert_called_once_with(asset_id=str(asset.id))
        mock_log.assert_called_once_with(error)
        asset.refresh_from_db()
        assert asset.is_uploaded is True
