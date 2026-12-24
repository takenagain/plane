# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from uuid import uuid4

import pytest
from rest_framework.test import APIClient
from rest_framework import status

from plane.app.views.workspace.current_work import CurrentWorkEntryCreateEndpoint
from plane.db.models import (
    CurrentWorkEntry,
    CurrentWorkList,
    Issue,
    Project,
    ProjectMember,
    User,
    Workspace,
    WorkspaceMember,
)


@pytest.mark.contract
class TestCurrentWorkApp:
    @pytest.mark.django_db
    def test_empty_list_is_private_and_does_not_create_a_row(self, session_client, workspace, create_user):
        response = session_client.get(f"/api/workspaces/{workspace.slug}/current-work/")

        assert response.status_code == status.HTTP_200_OK
        assert response.json() == {"revision": "0", "entries": []}
        assert response["Cache-Control"] == "private, no-store"
        assert not CurrentWorkList.objects.filter(owner=create_user, workspace=workspace).exists()

    @pytest.mark.django_db
    def test_text_entry_is_persisted_in_order_and_removed_without_affecting_issues(
        self, session_client, workspace, create_user
    ):
        project = Project.objects.create(name="Current Work", identifier="CW", workspace=workspace)
        ProjectMember.objects.create(project=project, member=create_user, role=20)
        issue = Issue.objects.create(name="Keep this issue", project=project, workspace=workspace)
        create = session_client.post(
            f"/api/workspaces/{workspace.slug}/current-work/entries/",
            {
                "kind": "text",
                "text": "  Release checklist  ",
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )

        assert create.status_code == status.HTTP_201_CREATED
        assert create["Cache-Control"] == "private, no-store"
        entry = create.json()["entries"][0]
        assert entry == {"id": entry["id"], "kind": "text", "text": "Release checklist"}

        remove = session_client.delete(
            f"/api/workspaces/{workspace.slug}/current-work/entries/{entry['id']}/",
            HTTP_X_CURRENT_WORK_REVISION="1",
        )

        assert remove.status_code == status.HTTP_200_OK
        assert remove.json() == {"revision": "2", "entries": []}
        assert Issue.objects.filter(pk=issue.pk).exists()
        assert CurrentWorkEntry.objects.filter(pk=entry["id"]).count() == 0

    @pytest.mark.django_db
    def test_foreign_entry_id_is_indistinguishable_from_missing_entry(self, session_client, workspace, create_user):
        CurrentWorkList.objects.create(owner=create_user, workspace=workspace)
        missing = session_client.delete(
            f"/api/workspaces/{workspace.slug}/current-work/entries/{uuid4()}/",
            HTTP_X_CURRENT_WORK_REVISION="0",
        )
        assert missing.status_code == status.HTTP_404_NOT_FOUND
        assert missing["Cache-Control"] == "private, no-store"

    @pytest.mark.django_db
    def test_search_add_duplicate_revocation_redaction_and_list_only_removal(
        self, session_client, workspace, create_user
    ):
        project = Project.objects.create(name="Current Work", identifier="CW", workspace=workspace)
        membership = ProjectMember.objects.create(project=project, member=create_user, role=20)
        issue = Issue.objects.create(name="Review permissions", project=project, workspace=workspace)
        base = f"/api/workspaces/{workspace.slug}/current-work"

        search = session_client.post(f"{base}/search/", {"query": "CW-1"}, format="json")
        assert search.status_code == status.HTTP_200_OK
        assert search.json() == [
            {
                "id": str(issue.id),
                "title": "Review permissions",
                "identifier": f"CW-{issue.sequence_id}",
                "project_id": str(project.id),
            }
        ]

        create = session_client.post(
            f"{base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )
        assert create.status_code == status.HTTP_201_CREATED
        entry_id = create.json()["entries"][0]["id"]
        duplicate = session_client.post(
            f"{base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "1",
            },
            format="json",
        )
        assert duplicate.status_code == status.HTTP_200_OK
        assert duplicate.json()["revision"] == "1"
        assert len(duplicate.json()["entries"]) == 1

        membership.is_active = False
        membership.save(update_fields=["is_active"])
        snapshot = session_client.get(f"{base}/")
        assert snapshot.status_code == status.HTTP_200_OK
        assert snapshot.json() == {
            "revision": "1",
            "entries": [{"id": entry_id, "kind": "work_item", "unavailable": True}],
        }
        assert session_client.post(f"{base}/search/", {"query": "Review permissions"}, format="json").json() == []

        remove = session_client.delete(f"{base}/entries/{entry_id}/", HTTP_X_CURRENT_WORK_REVISION="1")
        assert remove.status_code == status.HTTP_200_OK
        assert Issue.objects.filter(pk=issue.pk).exists()

    @pytest.mark.django_db
    def test_create_replay_checks_revision_before_request_id(self, session_client, workspace):
        base = f"/api/workspaces/{workspace.slug}/current-work"
        request_id = str(uuid4())
        payload = {
            "kind": "text",
            "text": "Release handoff",
            "request_id": request_id,
            "expected_revision": "0",
        }

        first = session_client.post(f"{base}/entries/", payload, format="json")
        retry = session_client.post(f"{base}/entries/", payload, format="json")

        assert first.status_code == status.HTTP_201_CREATED
        assert retry.status_code == status.HTTP_409_CONFLICT
        assert retry.json() == {"error": "Current Work changed", "error_code": "stale_revision"}

        replay = session_client.post(
            f"{base}/entries/",
            {**payload, "expected_revision": first.json()["revision"]},
            format="json",
        )
        assert replay.status_code == status.HTTP_200_OK
        assert replay.json() == first.json()

        conflicting_reuse = session_client.post(
            f"{base}/entries/",
            {**payload, "text": "Different content", "expected_revision": first.json()["revision"]},
            format="json",
        )
        assert conflicting_reuse.status_code == status.HTTP_409_CONFLICT
        assert conflicting_reuse.json() == {
            "error": "Request ID already used",
            "error_code": "request_id_conflict",
        }

    @pytest.mark.django_db
    def test_rejected_linked_add_does_not_create_an_empty_owner_list(
        self, session_client, workspace, create_user, monkeypatch
    ):
        project = Project.objects.create(name="Current Work", identifier="CW", workspace=workspace)
        ProjectMember.objects.create(project=project, member=create_user, role=20)
        issue = Issue.objects.create(name="Permission changes during add", project=project, workspace=workspace)
        monkeypatch.setattr(CurrentWorkEntryCreateEndpoint, "_lock_authorized_issues", lambda *_args: ({}, object()))

        response = session_client.post(
            f"/api/workspaces/{workspace.slug}/current-work/entries/",
            {
                "kind": "work_item",
                "issue_id": str(issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert not CurrentWorkList.objects.filter(owner=create_user, workspace=workspace).exists()

    @pytest.mark.django_db
    def test_text_rejects_unicode_line_and_paragraph_separators(self, session_client, workspace, create_user):
        base = f"/api/workspaces/{workspace.slug}/current-work/entries/"
        for separator in ("\u2028", "\u2029"):
            response = session_client.post(
                base,
                {
                    "kind": "text",
                    "text": f"first{separator}second",
                    "request_id": str(uuid4()),
                    "expected_revision": "0",
                },
                format="json",
            )
            assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert not CurrentWorkList.objects.filter(owner=create_user, workspace=workspace).exists()

    @pytest.mark.django_db
    def test_guest_issue_search_requires_elevated_workspace_and_project_roles(
        self, session_client, workspace, create_user
    ):
        guest = User.objects.create(email=f"guest-{uuid4().hex[:8]}@plane.so", username=f"guest_{uuid4().hex[:8]}")
        WorkspaceMember.objects.create(workspace=workspace, member=guest, role=5)
        project = Project.objects.create(name="Guest current work", identifier="GCW", workspace=workspace)
        membership = ProjectMember.objects.create(project=project, member=guest, role=5)
        own_issue = Issue.objects.create(name="Guest's own work item", project=project, workspace=workspace)
        other_issue = Issue.objects.create(name="Another person's work item", project=project, workspace=workspace)
        Issue.objects.filter(id=own_issue.id).update(created_by_id=guest.id)
        Issue.objects.filter(id=other_issue.id).update(created_by_id=create_user.id)
        own_issue.refresh_from_db()
        assert membership.workspace_id == workspace.id
        assert own_issue.created_by_id == guest.id
        assert Issue.issue_objects.filter(id=own_issue.id).exists()
        guest_client = APIClient()
        guest_client.force_authenticate(user=guest)
        search_url = f"/api/workspaces/{workspace.slug}/current-work/search/"

        restricted = guest_client.post(search_url, {"query": "work item"}, format="json")
        assert restricted.status_code == status.HTTP_200_OK
        assert [entry["id"] for entry in restricted.json()] == [str(own_issue.id)]

        project.guest_view_all_features = True
        project.save(update_fields=["guest_view_all_features"])
        allowed = guest_client.post(search_url, {"query": "work item"}, format="json")
        assert {entry["id"] for entry in allowed.json()} == {str(own_issue.id), str(other_issue.id)}

        guest_base = f"/api/workspaces/{workspace.slug}/current-work"
        feature_add = guest_client.post(
            f"{guest_base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(other_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )
        assert feature_add.status_code == status.HTTP_201_CREATED
        assert feature_add.json()["entries"][0]["issue"]["id"] == str(other_issue.id)
        feature_duplicate = guest_client.post(
            f"{guest_base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(other_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "1",
            },
            format="json",
        )
        assert feature_duplicate.status_code == status.HTTP_200_OK
        assert feature_duplicate.json() == feature_add.json()

        project.guest_view_all_features = False
        project.save(update_fields=["guest_view_all_features"])
        membership.role = 20
        membership.save(update_fields=["role"])
        still_restricted = guest_client.post(search_url, {"query": "work item"}, format="json")
        assert [entry["id"] for entry in still_restricted.json()] == [str(own_issue.id)]
        own_add = guest_client.post(
            f"{guest_base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(own_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "1",
            },
            format="json",
        )
        assert own_add.status_code == status.HTTP_201_CREATED
        own_duplicate = guest_client.post(
            f"{guest_base}/entries/",
            {
                "kind": "work_item",
                "issue_id": str(own_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "2",
            },
            format="json",
        )
        assert own_duplicate.status_code == status.HTTP_200_OK
        assert own_duplicate.json() == own_add.json()
        guest_snapshot = guest_client.get(f"{guest_base}/")
        assert guest_snapshot.status_code == status.HTTP_200_OK
        assert guest_snapshot.json()["entries"] == [
            {
                "id": feature_add.json()["entries"][0]["id"],
                "kind": "work_item",
                "unavailable": True,
            },
            {
                "id": own_add.json()["entries"][1]["id"],
                "kind": "work_item",
                "issue": {
                    "id": str(own_issue.id),
                    "title": own_issue.name,
                    "identifier": f"{project.identifier}-{own_issue.sequence_id}",
                    "project_id": str(project.id),
                },
            },
        ]

        workspace_member = User.objects.create(
            email=f"workspace-member-{uuid4().hex[:8]}@plane.so", username=f"workspace_member_{uuid4().hex[:8]}"
        )
        WorkspaceMember.objects.create(workspace=workspace, member=workspace_member, role=15)
        ProjectMember.objects.create(project=project, member=workspace_member, role=5)
        member_own_issue = Issue.objects.create(name="Member's own work item", project=project, workspace=workspace)
        member_other_issue = Issue.objects.create(
            name="Member restricted work item", project=project, workspace=workspace
        )
        Issue.objects.filter(id=member_own_issue.id).update(created_by_id=workspace_member.id)
        Issue.objects.filter(id=member_other_issue.id).update(created_by_id=create_user.id)
        member_client = APIClient()
        member_client.force_authenticate(user=workspace_member)
        member_search = member_client.post(search_url, {"query": "work item"}, format="json")
        assert member_search.status_code == status.HTTP_200_OK
        assert [entry["id"] for entry in member_search.json()] == [str(member_own_issue.id)]

        member_list = CurrentWorkList.objects.create(owner=workspace_member, workspace=workspace)
        hidden_entry = CurrentWorkEntry.objects.create(
            list=member_list,
            kind=CurrentWorkEntry.WORK_ITEM,
            issue=member_other_issue,
            position=0,
            request_id=uuid4(),
        )

        member_base = f"/api/workspaces/{workspace.slug}/current-work"
        member_add_payload = {
            "kind": "work_item",
            "issue_id": str(member_own_issue.id),
            "request_id": str(uuid4()),
            "expected_revision": "0",
        }
        member_add = member_client.post(f"{member_base}/entries/", member_add_payload, format="json")
        assert member_add.status_code == status.HTTP_201_CREATED
        # The older link keeps its position, but shows nothing of the hidden work item.
        assert [entry.get("issue", {}).get("id") for entry in member_add.json()["entries"]] == [
            None,
            str(member_own_issue.id),
        ]

        member_duplicate = member_client.post(
            f"{member_base}/entries/",
            {**member_add_payload, "request_id": str(uuid4()), "expected_revision": "1"},
            format="json",
        )
        assert member_duplicate.status_code == status.HTTP_200_OK
        assert member_duplicate.json() == member_add.json()

        rejected_member_add = member_client.post(
            f"{member_base}/entries/",
            {
                **member_add_payload,
                "issue_id": str(member_other_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "1",
            },
            format="json",
        )
        assert rejected_member_add.status_code == status.HTTP_404_NOT_FOUND
        assert rejected_member_add.json() == {"error": "Entry unavailable"}
        assert CurrentWorkList.objects.get(owner=workspace_member, workspace=workspace).revision == 1

        # Candidate search, add/duplicate, and locked list hydration share the
        # same two-role rule; an old link remains present only as unavailable.
        hydrated = member_client.get(f"/api/workspaces/{workspace.slug}/current-work/")
        assert hydrated.status_code == status.HTTP_200_OK
        assert hydrated.json()["entries"] == [
            {
                "id": str(hidden_entry.id),
                "kind": "work_item",
                "unavailable": True,
            },
            {
                "id": member_add.json()["entries"][1]["id"],
                "kind": "work_item",
                "issue": {
                    "id": str(member_own_issue.id),
                    "title": member_own_issue.name,
                    "identifier": f"{project.identifier}-{member_own_issue.sequence_id}",
                    "project_id": str(project.id),
                },
            },
        ]

    @pytest.mark.django_db
    def test_text_length_limit_and_entry_capacity_are_enforced(self, session_client, workspace, create_user):
        base = f"/api/workspaces/{workspace.slug}/current-work"
        too_long = session_client.post(
            f"{base}/entries/",
            {
                "kind": "text",
                "text": "x" * 161,
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )
        assert too_long.status_code == status.HTTP_400_BAD_REQUEST

        work_list = CurrentWorkList.objects.create(owner=create_user, workspace=workspace, revision=50)
        CurrentWorkEntry.objects.bulk_create(
            [
                CurrentWorkEntry(
                    list=work_list,
                    kind=CurrentWorkEntry.TEXT,
                    text=f"Entry {index}",
                    position=index,
                    request_id=uuid4(),
                )
                for index in range(50)
            ]
        )
        full = session_client.post(
            f"{base}/entries/",
            {
                "kind": "text",
                "text": "One too many",
                "request_id": str(uuid4()),
                "expected_revision": "50",
            },
            format="json",
        )
        assert full.status_code == status.HTTP_409_CONFLICT
        assert full.json() == {"error": "Current Work is full", "error_code": "list_full"}
        assert work_list.entries.count() == 50

    @pytest.mark.django_db
    def test_payload_is_strict_and_reorder_stale_error_is_uniform(self, session_client, workspace, create_user):
        base = f"/api/workspaces/{workspace.slug}/current-work"
        invalid = session_client.post(
            f"{base}/entries/",
            {
                "kind": "text",
                "text": "ok",
                "request_id": str(uuid4()),
                "expected_revision": "0",
                "owner_id": str(create_user.id),
            },
            format="json",
        )
        assert invalid.status_code == status.HTTP_400_BAD_REQUEST
        assert invalid["Cache-Control"] == "private, no-store"

        CurrentWorkList.objects.create(owner=create_user, workspace=workspace, revision=3)
        first = session_client.patch(f"{base}/order/", {"entry_ids": [], "expected_revision": "2"}, format="json")
        second = session_client.patch(
            f"{base}/order/", {"entry_ids": [str(uuid4())], "expected_revision": "2"}, format="json"
        )
        assert first.status_code == second.status_code == status.HTTP_409_CONFLICT
        assert first.json() == second.json() == {"error": "Current Work changed", "error_code": "stale_revision"}

    @pytest.mark.django_db
    def test_private_lists_are_isolated_by_user_and_workspace(self, session_client, workspace, create_user):
        other_user = User.objects.create(
            email=f"other-{uuid4().hex[:8]}@plane.so",
            username=f"other_{uuid4().hex[:8]}",
        )
        other_workspace = Workspace.objects.create(
            name="Other workspace", owner=create_user, slug=f"other-{uuid4().hex[:8]}"
        )
        WorkspaceMember.objects.create(workspace=other_workspace, member=create_user, role=20)
        WorkspaceMember.objects.create(workspace=workspace, member=other_user, role=20)
        CurrentWorkList.objects.create(owner=create_user, workspace=workspace)
        foreign_list = CurrentWorkList.objects.create(owner=other_user, workspace=workspace)
        foreign_entry = CurrentWorkEntry.objects.create(
            list=foreign_list,
            kind=CurrentWorkEntry.TEXT,
            text="private to another account",
            position=0,
            request_id=uuid4(),
        )
        foreign_project = Project.objects.create(name="Other", identifier="OTH", workspace=other_workspace)
        ProjectMember.objects.create(project=foreign_project, member=create_user, role=20)
        foreign_issue = Issue.objects.create(
            name="Foreign work item", project=foreign_project, workspace=other_workspace
        )

        other_client = APIClient()
        other_client.force_authenticate(user=other_user)
        other_snapshot = other_client.get(f"/api/workspaces/{workspace.slug}/current-work/")
        assert other_snapshot.status_code == status.HTTP_200_OK
        assert other_snapshot.json() == {
            "revision": "0",
            "entries": [
                {
                    "id": str(foreign_entry.id),
                    "kind": "text",
                    "text": "private to another account",
                }
            ],
        }

        own_snapshot = session_client.get(f"/api/workspaces/{workspace.slug}/current-work/")
        assert own_snapshot.status_code == status.HTTP_200_OK
        assert own_snapshot.json() == {"revision": "0", "entries": []}
        search = session_client.post(
            f"/api/workspaces/{workspace.slug}/current-work/search/",
            {"query": "Foreign work item"},
            format="json",
        )
        assert search.json() == []
        foreign_add = session_client.post(
            f"/api/workspaces/{workspace.slug}/current-work/entries/",
            {
                "kind": "work_item",
                "issue_id": str(foreign_issue.id),
                "request_id": str(uuid4()),
                "expected_revision": "0",
            },
            format="json",
        )
        assert foreign_add.status_code == status.HTTP_404_NOT_FOUND
        foreign_remove = session_client.delete(
            f"/api/workspaces/{workspace.slug}/current-work/entries/{foreign_entry.id}/",
            HTTP_X_CURRENT_WORK_REVISION="0",
        )
        absent_remove = session_client.delete(
            f"/api/workspaces/{workspace.slug}/current-work/entries/{uuid4()}/",
            HTTP_X_CURRENT_WORK_REVISION="0",
        )
        assert foreign_remove.status_code == absent_remove.status_code == status.HTTP_404_NOT_FOUND
        assert foreign_remove.json() == absent_remove.json() == {"error": "Entry unavailable"}
        assert foreign_entry.deleted_at is None

    @pytest.mark.django_db
    def test_inactive_workspace_membership_is_denied(self, session_client, workspace, create_user):
        WorkspaceMember.objects.filter(workspace=workspace, member=create_user).update(is_active=False)

        response = session_client.get(f"/api/workspaces/{workspace.slug}/current-work/")

        assert response.status_code == status.HTTP_403_FORBIDDEN
        assert response.json() == {"error": "Workspace unavailable"}
        assert response["Cache-Control"] == "private, no-store"
