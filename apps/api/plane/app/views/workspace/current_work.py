# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import re
import unicodedata
from uuid import UUID

from django.db import IntegrityError, transaction
from django.db.models import Case, IntegerField, Q, When
from django.db.models.functions import Lower
from rest_framework import status
from rest_framework.response import Response

from plane.app.permissions import ROLE
from plane.app.views.base import BaseAPIView
from plane.db.models import (
    CurrentWorkEntry,
    CurrentWorkList,
    Issue,
    Project,
    ProjectMember,
    Workspace,
    WorkspaceMember,
)

MAX_ENTRIES = 50
MAX_TEXT_LENGTH = 160
UUID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
JS_TRIM = re.compile(
    r"^[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+|[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\uFEFF]+$"
)


def _parse_uuid(value):
    if not isinstance(value, str) or not UUID_PATTERN.fullmatch(value):
        return None
    try:
        return UUID(value)
    except ValueError:
        return None


def _revision(value):
    if not isinstance(value, str) or not re.fullmatch(r"0|[1-9][0-9]{0,18}", value):
        return None
    return int(value)


def _valid_text(value):
    if not isinstance(value, str):
        return None
    if any(unicodedata.category(char) in {"Cc", "Cs", "Zl", "Zp"} for char in value):
        return None
    value = JS_TRIM.sub("", value)
    if not value or len(value) > MAX_TEXT_LENGTH:
        return None
    return value


class CurrentWorkBaseEndpoint(BaseAPIView):
    # Primary-DB lock protocol:
    # - List reads and writes lock the owner's CurrentWorkList before reading entries.
    # - Then collect every linked issue in that projection plus the submitted candidate,
    #   locking issues by UUID, projects by UUID, ProjectMembers by (project_id, id),
    #   and the actor's WorkspaceMember last. No source/ACL lock is acquired afterward.
    # - Search has no list lock, but locks its full ranked candidate source set using the
    #   same issue/project/ProjectMember/WorkspaceMember order and re-ranks under those locks.
    # - Workspace guest downgrade, removal, and leave lock all affected ProjectMembers
    #   by (project_id, id) before WorkspaceMember. Membership writers resolve workspace
    #   IDs before row locks and restrict row locks to their base table. Current Work
    #   also applies the workspace-guest eligibility rule itself, so a pre-existing
    #   ProjectMember role write race cannot elevate a workspace guest's visibility.
    # The first-list savepoint path locks the winning list before it enters this protocol.
    #
    # Lock strength:
    # - Lists, issues, projects and workspaces are foreign-key parents. Every insert of a
    #   child row checks them at commit with FOR KEY SHARE, outside any order used here,
    #   and FOR UPDATE would block that check. They are locked FOR NO KEY UPDATE: it still
    #   excludes itself and every update or delete of the row, but not the check. The
    #   stronger lock never protected a decision against an unlocked insert either: the
    #   check runs only after that insert was decided and written.
    # - ProjectMember, WorkspaceMember and invitation rows stay FOR UPDATE. No foreign key
    #   references them, so no check waits for them. Deleting a workspace invitation also
    #   changes its unique key, which needs FOR UPDATE; taking it first avoids an upgrade.
    #
    # Scope: this covers the endpoints here and the membership, invitation and project
    # creation endpoints that take these locks. It is not a rule for the whole API. Account
    # deactivation, invitations applied at sign-in and other writers decide without these
    # locks. Their updates of a locked row still wait for it, but what they read before, and
    # rows they insert, are not serialized with the endpoints here.
    #
    # Reads lock too: opening the list locks up to 50 issues with their projects and the
    # reader's memberships, a search up to 20 issues, until the response is built. Other
    # locked readers and writers of those rows wait; plain reads and new child rows do not.
    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "private, no-store"
        return response

    def _error(self, message, status_code, error_code=None):
        body = {"error": message}
        if error_code:
            body["error_code"] = error_code
        return Response(body, status=status_code)

    def _scope(self):
        workspace = Workspace.objects.filter(slug=self.workspace_slug, deleted_at__isnull=True).first()
        if workspace is None:
            return None
        # Read membership without locking it here. Mutations acquire all affected issue, project, and
        # project-member locks before the workspace-member lock, matching workspace membership changes.
        if not WorkspaceMember.objects.filter(
            workspace=workspace,
            member=self.request.user,
            is_active=True,
            deleted_at__isnull=True,
        ).exists():
            return None
        return workspace

    def _authorized_issues(self, workspace):
        # Cost: the role condition joins every member row of the workspace. When a project
        # shows everything to guests, or the reader created the issue, each issue comes back
        # once per workspace member; callers drop the duplicates (id map, or distinct()).
        return Issue.issue_objects.filter(
            Q(workspace_id=workspace.id)
            & Q(
                workspace_id__in=WorkspaceMember.objects.filter(
                    workspace=workspace,
                    member=self.request.user,
                    is_active=True,
                    deleted_at__isnull=True,
                ).values("workspace_id")
            )
            & Q(project__workspace_id=workspace.id)
            & Q(project__deleted_at__isnull=True)
            & Q(project__archived_at__isnull=True)
            & Q(project__project_projectmember__member=self.request.user)
            & Q(project__project_projectmember__workspace_id=workspace.id)
            & Q(project__project_projectmember__is_active=True)
            & Q(project__project_projectmember__deleted_at__isnull=True)
            & (
                Q(
                    workspace__workspace_member__member=self.request.user,
                    workspace__workspace_member__is_active=True,
                    workspace__workspace_member__deleted_at__isnull=True,
                    workspace__workspace_member__role__gt=ROLE.GUEST.value,
                )
                & Q(project__project_projectmember__role__gt=ROLE.GUEST.value)
                | Q(project__guest_view_all_features=True)
                | Q(created_by_id=self.request.user.id)
            )
        )

    def _lock_workspace_membership(self, workspace):
        # Lock after every affected project membership row. Workspace member role changes,
        # removal, and leave use the same project-member-then-workspace-member order.
        return (
            WorkspaceMember.objects.select_for_update()
            .filter(
                workspace=workspace,
                member=self.request.user,
                is_active=True,
                deleted_at__isnull=True,
            )
            .first()
        )

    def _lock_authorized_issues(self, workspace, issue_ids):
        # Callers lock a list (when applicable) before this complete source set. Every
        # source path then locks all issue rows by UUID, project rows by UUID, project
        # membership rows by (project_id, id), and workspace membership last. This
        # prevents a projection from taking a lower-ranked source/ACL lock after a
        # candidate lock, and matches workspace membership downgrade/removal/leave.
        issue_ids = sorted({str(issue_id) for issue_id in issue_ids})
        issues = list(
            self._authorized_issues(workspace)
            .filter(id__in=issue_ids)
            .order_by("id")
            .select_related("project")
            .select_for_update(of=("self",), no_key=True)
        )
        project_ids = sorted({issue.project_id for issue in issues}, key=str)
        projects = {
            project.id: project
            for project in Project.objects.select_for_update(no_key=True)
            .filter(
                id__in=project_ids,
                workspace=workspace,
                deleted_at__isnull=True,
                archived_at__isnull=True,
            )
            .order_by("id")
        }
        memberships = {
            membership.project_id: membership
            for membership in ProjectMember.objects.select_for_update()
            .filter(
                project_id__in=project_ids,
                workspace=workspace,
                member=self.request.user,
                is_active=True,
                deleted_at__isnull=True,
            )
            .order_by("project_id", "id")
        }
        workspace_member = self._lock_workspace_membership(workspace)
        if workspace_member is None:
            return {}, None

        authorized = {}
        for issue in issues:
            project = projects.get(issue.project_id)
            membership = memberships.get(issue.project_id)
            if project is None or membership is None:
                continue
            if (
                (workspace_member.role <= ROLE.GUEST.value or membership.role <= ROLE.GUEST.value)
                and not project.guest_view_all_features
                and issue.created_by_id != self.request.user.id
            ):
                continue
            issue.project = project
            authorized[str(issue.id)] = issue
        return authorized, workspace_member

    def _list_rows(self, work_list):
        if work_list is None:
            return []
        return list(work_list.entries.order_by("position", "id"))

    def _lock_list_projection(self, workspace, work_list, extra_issue_ids=()):
        rows = self._list_rows(work_list)
        issue_ids = [row.issue_id for row in rows if row.kind == CurrentWorkEntry.WORK_ITEM and row.issue_id]
        issue_ids.extend(extra_issue_ids)
        issues, workspace_member = self._lock_authorized_issues(workspace, issue_ids)
        return rows, issues, workspace_member

    def _snapshot(self, work_list, rows, issues):
        if work_list is None:
            return {"revision": "0", "entries": []}

        entries = []
        for row in rows:
            if row.kind == CurrentWorkEntry.TEXT:
                entries.append({"id": str(row.id), "kind": "text", "text": row.text})
                continue
            issue = issues.get(str(row.issue_id))
            if issue is None:
                entries.append({"id": str(row.id), "kind": "work_item", "unavailable": True})
            else:
                entries.append(
                    {
                        "id": str(row.id),
                        "kind": "work_item",
                        "issue": {
                            "id": str(issue.id),
                            "title": issue.name,
                            "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
                            "project_id": str(issue.project_id),
                        },
                    }
                )
        return {"revision": str(work_list.revision), "entries": entries}

    def _load_list(self, workspace, lock=False):
        query = CurrentWorkList.objects.filter(owner=self.request.user, workspace=workspace)
        if lock:
            query = query.select_for_update(no_key=True)
        return query.first()

    def _get_or_create_locked_list(self, workspace):
        work_list = self._load_list(workspace, lock=True)
        if work_list:
            return work_list, False
        created = False
        try:
            # A savepoint lets a concurrent first mutation win without aborting
            # the outer transaction, then the winner is locked below.
            with transaction.atomic():
                work_list = CurrentWorkList.objects.create(owner=self.request.user, workspace=workspace)
                created = True
        except IntegrityError:
            pass
        if created:
            return work_list, True
        return self._load_list(workspace, lock=True), False

    def _bad_payload(self):
        return self._error("The payload is not valid", status.HTTP_400_BAD_REQUEST)


class CurrentWorkListEndpoint(CurrentWorkBaseEndpoint):
    def get(self, request, slug):
        workspace = self._scope()
        if workspace is None:
            return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        with transaction.atomic():
            workspace = self._scope()
            if workspace is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            work_list = self._load_list(workspace, lock=True)
            rows, issues, workspace_member = self._lock_list_projection(workspace, work_list)
            if workspace_member is None or self._scope() is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            snapshot = self._snapshot(work_list, rows, issues)
        return Response(snapshot)


class CurrentWorkSearchEndpoint(CurrentWorkBaseEndpoint):
    def post(self, request, slug):
        if not isinstance(request.data, dict) or set(request.data) != {"query"}:
            return self._bad_payload()
        query = _valid_text(request.data["query"])
        if query is None:
            return self._bad_payload()
        workspace = self._scope()
        if workspace is None:
            return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)

        identifier_match = re.fullmatch(r"(.+)-([0-9]+)", query)
        exact_identifier = Q(project__identifier__iexact=query, sequence_id=-1)
        full_identifier = None
        if identifier_match:
            full_identifier = Q(
                project__identifier__iexact=identifier_match.group(1), sequence_id=int(identifier_match.group(2))
            )
            exact_identifier = full_identifier

        def ranked_matches():
            authorized_issues = self._authorized_issues(workspace)
            matched = authorized_issues.filter(Q(name__icontains=query) | Q(project__identifier__icontains=query))
            if full_identifier is not None:
                matched = matched | authorized_issues.filter(full_identifier)
            return list(
                matched.annotate(
                    exact_rank=Case(When(exact_identifier, then=0), default=1, output_field=IntegerField()),
                    title_order=Lower("name"),
                )
                .select_related("project")
                .order_by("exact_rank", "title_order", "id")
                .distinct()[:20]
            )

        rows = None
        for _ in range(3):
            retry_projection = False
            with transaction.atomic():
                candidates = ranked_matches()
                candidate_ids = [str(issue.id) for issue in candidates]
                visible_issues, workspace_member = self._lock_authorized_issues(workspace, candidate_ids)
                if workspace_member is None or self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)

                # Re-run matching, rank, and the 20-row cap after the complete
                # source/ACL lock set has settled. If a concurrent rename, key
                # change, or permission update changed the selected set, release
                # this transaction and retry from a fresh candidate query.
                settled_candidates = ranked_matches()
                settled_ids = [str(issue.id) for issue in settled_candidates]
                if set(settled_ids) != set(candidate_ids) or any(
                    issue_id not in visible_issues for issue_id in settled_ids
                ):
                    retry_projection = True
                else:
                    rows = [visible_issues[issue_id] for issue_id in settled_ids]
            if not retry_projection:
                break
        if rows is None:
            return self._error("Search changed; retry", status.HTTP_409_CONFLICT, "search_changed")
        return Response(
            [
                {
                    "id": str(issue.id),
                    "title": issue.name,
                    "identifier": f"{issue.project.identifier}-{issue.sequence_id}",
                    "project_id": str(issue.project_id),
                }
                for issue in rows
            ]
        )


class CurrentWorkEntryCreateEndpoint(CurrentWorkBaseEndpoint):
    def post(self, request, slug):
        data = request.data
        if not isinstance(data, dict):
            return self._bad_payload()
        kind = data.get("kind")
        expected = _revision(data.get("expected_revision"))
        request_id = _parse_uuid(data.get("request_id"))
        if expected is None or request_id is None:
            return self._bad_payload()

        issue = None
        text = None
        if kind == CurrentWorkEntry.WORK_ITEM and set(data) == {"kind", "issue_id", "request_id", "expected_revision"}:
            issue_id = _parse_uuid(data["issue_id"])
            if issue_id is None:
                return self._bad_payload()
        elif kind == CurrentWorkEntry.TEXT and set(data) == {"kind", "text", "request_id", "expected_revision"}:
            text = _valid_text(data["text"])
            if text is None:
                return self._bad_payload()
            issue_id = None
        else:
            return self._bad_payload()

        workspace = self._scope()
        if workspace is None:
            return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        if kind == CurrentWorkEntry.WORK_ITEM:
            issue = self._authorized_issues(workspace).filter(id=issue_id).select_related("project").first()
            if issue is None:
                return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)

        with transaction.atomic():
            workspace = self._scope()
            if workspace is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            work_list, created = self._get_or_create_locked_list(workspace)
            if work_list is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            if self._scope() is None:
                if created:
                    transaction.set_rollback(True)
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            rows, visible_issues, workspace_member = self._lock_list_projection(
                workspace,
                work_list,
                (issue_id,) if kind == CurrentWorkEntry.WORK_ITEM else (),
            )
            scope_available = self._scope() is not None
            if not scope_available or workspace_member is None:
                if created:
                    transaction.set_rollback(True)
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)

            if kind == CurrentWorkEntry.WORK_ITEM:
                # Eligibility is rechecked under the complete list projection
                # lock set so a picker result cannot outlive a revocation.
                issue = visible_issues.get(str(issue_id))
                if issue is None:
                    if created:
                        transaction.set_rollback(True)
                    return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)
            revision = work_list.revision
            if expected != revision:
                if created:
                    transaction.set_rollback(True)
                return self._error("Current Work changed", status.HTTP_409_CONFLICT, "stale_revision")

            existing_request = work_list.entries.filter(request_id=request_id).first()
            if existing_request:
                same_request = (
                    existing_request.kind == kind
                    and existing_request.issue_id == (issue.id if issue else None)
                    and existing_request.text == text
                )
                if same_request:
                    response = self._snapshot(work_list, rows, visible_issues)
                    if self._scope() is None:
                        return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                    return Response(response, status=status.HTTP_200_OK)
                return self._error("Request ID already used", status.HTTP_409_CONFLICT, "request_id_conflict")

            if issue and work_list.entries.filter(issue_id=issue.id, kind=CurrentWorkEntry.WORK_ITEM).exists():
                response = self._snapshot(work_list, rows, visible_issues)
                if self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                return Response(response, status=status.HTTP_200_OK)
            count = work_list.entries.count()
            if count >= MAX_ENTRIES:
                return self._error("Current Work is full", status.HTTP_409_CONFLICT, "list_full")

            entry = CurrentWorkEntry.objects.create(
                list=work_list,
                kind=kind,
                issue=issue,
                text=text,
                position=count,
                request_id=request_id,
            )
            work_list.revision += 1
            work_list.save(update_fields=("revision", "updated_at"))
            response = self._snapshot(work_list, [*rows, entry], visible_issues)
            if self._scope() is None:
                transaction.set_rollback(True)
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        return Response(response, status=status.HTTP_201_CREATED)


class CurrentWorkOrderEndpoint(CurrentWorkBaseEndpoint):
    def patch(self, request, slug):
        data = request.data
        if not isinstance(data, dict) or set(data) != {"entry_ids", "expected_revision"}:
            return self._bad_payload()
        revision = _revision(data["expected_revision"])
        entry_ids = data["entry_ids"]
        if revision is None or not isinstance(entry_ids, list) or len(entry_ids) > MAX_ENTRIES:
            return self._bad_payload()
        parsed_ids = [_parse_uuid(entry_id) for entry_id in entry_ids]
        if any(entry_id is None for entry_id in parsed_ids):
            return self._bad_payload()
        if len(set(parsed_ids)) != len(parsed_ids):
            return self._bad_payload()
        workspace = self._scope()
        if workspace is None:
            return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)

        with transaction.atomic():
            workspace = self._scope()
            if workspace is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            work_list = self._load_list(workspace, lock=True)
            if work_list is None:
                workspace_member = self._lock_workspace_membership(workspace)
                if workspace_member is None or self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)
            if self._scope() is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            if revision != work_list.revision:
                return self._error("Current Work changed", status.HTTP_409_CONFLICT, "stale_revision")
            rows = self._list_rows(work_list)
            if set(parsed_ids) != {row.id for row in rows}:
                return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)
            rows, visible_issues, workspace_member = self._lock_list_projection(workspace, work_list)
            if workspace_member is None or self._scope() is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            by_id = {row.id: row for row in rows}
            ordered = [by_id[entry_id] for entry_id in parsed_ids]
            if [row.id for row in rows] == parsed_ids:
                response = self._snapshot(work_list, rows, visible_issues)
                if self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                return Response(response)
            for position, row in enumerate(ordered):
                row.position = position
            CurrentWorkEntry.objects.bulk_update(ordered, ("position",))
            work_list.revision += 1
            work_list.save(update_fields=("revision", "updated_at"))
            response = self._snapshot(work_list, ordered, visible_issues)
            if self._scope() is None:
                transaction.set_rollback(True)
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        return Response(response)


class CurrentWorkEntryDetailEndpoint(CurrentWorkBaseEndpoint):
    def delete(self, request, slug, entry_id):
        expected = _revision(request.headers.get("X-Current-Work-Revision"))
        if expected is None:
            return self._bad_payload()
        entry_id = _parse_uuid(entry_id)
        if entry_id is None:
            return self._bad_payload()
        workspace = self._scope()
        if workspace is None:
            return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        with transaction.atomic():
            workspace = self._scope()
            if workspace is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            work_list = self._load_list(workspace, lock=True)
            if work_list is None:
                workspace_member = self._lock_workspace_membership(workspace)
                if workspace_member is None or self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)
            if self._scope() is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            rows = self._list_rows(work_list)
            entry = next((row for row in rows if row.id == entry_id), None)
            if entry is None:
                rows, visible_issues, workspace_member = self._lock_list_projection(workspace, work_list)
                if workspace_member is None or self._scope() is None:
                    return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
                return self._error("Entry unavailable", status.HTTP_404_NOT_FOUND)
            if expected != work_list.revision:
                return self._error("Current Work changed", status.HTTP_409_CONFLICT, "stale_revision")
            rows, visible_issues, workspace_member = self._lock_list_projection(workspace, work_list)
            if workspace_member is None or self._scope() is None:
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
            entry.delete(soft=False)
            remaining = [row for row in rows if row.id != entry_id]
            for position, row in enumerate(remaining):
                row.position = position
            if remaining:
                CurrentWorkEntry.objects.bulk_update(remaining, ("position",))
            work_list.revision += 1
            work_list.save(update_fields=("revision", "updated_at"))
            response = self._snapshot(work_list, remaining, visible_issues)
            if self._scope() is None:
                transaction.set_rollback(True)
                return self._error("Workspace unavailable", status.HTTP_403_FORBIDDEN)
        return Response(response)
