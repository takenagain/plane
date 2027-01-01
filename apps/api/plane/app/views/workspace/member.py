# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Django imports
from django.db import transaction
from django.db.models import Count, Q, OuterRef, Subquery, IntegerField
from django.utils import timezone
from django.db.models.functions import Coalesce

# Third party modules
from rest_framework import status
from rest_framework.response import Response

from plane.app.permissions import WorkspaceEntityPermission, allow_permission, ROLE

# Module imports
from plane.app.serializers import (
    ProjectMemberRoleSerializer,
    WorkspaceMemberAdminSerializer,
    WorkspaceMemberMeSerializer,
    WorkSpaceMemberSerializer,
)
from plane.app.views.base import BaseAPIView
from plane.db.models import Project, ProjectMember, Workspace, WorkspaceMember, DraftIssue
from plane.utils.cache import invalidate_cache

from .. import BaseViewSet


def is_sole_admin_of_any_project(slug, user_id):
    """Whether the user is the only member, and an admin, of a project in the workspace."""
    return (
        Project.objects.annotate(
            total_members=Count("project_projectmember"),
            member_with_role=Count(
                "project_projectmember",
                filter=Q(project_projectmember__member_id=user_id, project_projectmember__role=20),
            ),
        )
        .filter(total_members=1, member_with_role=1, workspace__slug=slug)
        .exists()
    )


def _lock_workspace_projects(workspace_id):
    # Project creation takes this same workspace gate before it inserts a
    # Project and the creator's ProjectMember. The gate makes the project list
    # below stable against a new project appearing after removal's scan.
    # FOR NO KEY UPDATE keeps the gate exclusive between those writers without
    # blocking the foreign-key checks of ordinary new issues, comments or
    # activity in the workspace, which would otherwise wait or deadlock here.
    Workspace.objects.select_for_update(of=("self",), no_key=True).get(pk=workspace_id)
    list(
        Project.objects.select_for_update(of=("self",), no_key=True)
        .filter(workspace_id=workspace_id)
        .order_by("id")
        .values_list("id", flat=True)
    )


# Guests only get id/member/role; the web app also reads is_active (suspended state) and created_at (join date).
NON_GUEST_FIELDS = ("id", "member", "role", "is_active", "created_at")


class WorkSpaceMemberViewSet(BaseViewSet):
    serializer_class = WorkspaceMemberAdminSerializer
    model = WorkspaceMember

    search_fields = ["member__display_name", "member__first_name"]
    use_read_replica = True

    def get_queryset(self):
        return self.filter_queryset(
            super()
            .get_queryset()
            .filter(workspace__slug=self.kwargs.get("slug"))
            .select_related("member", "member__avatar_asset")
        )

    @allow_permission(allowed_roles=[ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST], level="WORKSPACE")
    def list(self, request, slug):
        workspace_member = WorkspaceMember.objects.get(member=request.user, workspace__slug=slug, is_active=True)

        # Get all active workspace members
        workspace_members = self.get_queryset()
        if workspace_member.role > 5:
            serializer = WorkspaceMemberAdminSerializer(workspace_members, fields=NON_GUEST_FIELDS, many=True)
        else:
            serializer = WorkSpaceMemberSerializer(workspace_members, fields=("id", "member", "role"), many=True)
        return Response(serializer.data, status=status.HTTP_200_OK)

    @allow_permission(allowed_roles=[ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST], level="WORKSPACE")
    def retrieve(self, request, slug, pk):
        workspace_member = WorkspaceMember.objects.get(member=request.user, workspace__slug=slug, is_active=True)

        try:
            # Get the specific workspace member by pk
            member = self.get_queryset().get(pk=pk)
        except WorkspaceMember.DoesNotExist:
            return Response(
                {"error": "Workspace member not found"},
                status=status.HTTP_404_NOT_FOUND,
            )

        if workspace_member.role > ROLE.GUEST.value:
            serializer = WorkspaceMemberAdminSerializer(member, fields=NON_GUEST_FIELDS)
        else:
            serializer = WorkSpaceMemberSerializer(member, fields=("id", "member", "role"))
        return Response(serializer.data, status=status.HTTP_200_OK)

    @allow_permission(allowed_roles=[ROLE.ADMIN], level="WORKSPACE")
    def partial_update(self, request, slug, pk):
        workspace_member = WorkspaceMember.objects.select_related("member", "member__avatar_asset").get(
            pk=pk, workspace__slug=slug, member__is_bot=False, is_active=True
        )
        if request.user.id == workspace_member.member_id:
            return Response(
                {"error": "You cannot update your own role"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # SECURITY: only ``role`` is writable here. Passing other keys through let an
        # admin move a member row into another workspace via ``workspace``.
        if not isinstance(request.data, dict) or set(request.data) != {"role"}:
            return Response(
                {"error": "Only the role of a workspace member can be updated"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        serializer = WorkSpaceMemberSerializer(workspace_member, data=request.data, partial=True)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
        role = serializer.validated_data["role"]

        # A guest can't hold any other project role, so demoting downgrades every project membership.
        is_guest = role == ROLE.GUEST.value

        with transaction.atomic():
            # Current Work source checks lock ProjectMember rows in project/id
            # order before locking WorkspaceMember. Keep the bulk downgrade in
            # that same order so the two do not wait for each other in a cycle.
            if is_guest:
                _lock_workspace_projects(workspace_member.workspace_id)
                project_members = list(
                    ProjectMember.objects.select_for_update(of=("self",))
                    .filter(workspace_id=workspace_member.workspace_id, member_id=workspace_member.member_id)
                    .order_by("project_id", "member_id", "id")
                )

            # Lock requester and target workspace-members after all target
            # ProjectMembers. Re-evaluate authorization and sole-admin state
            # after any competing membership writer has settled.
            locked_members = {
                member.member_id: member
                for member in WorkspaceMember.objects.select_for_update(of=("self",))
                .filter(
                    workspace_id=workspace_member.workspace_id,
                    member_id__in=(workspace_member.member_id, request.user.id),
                )
                .order_by("id")
            }
            workspace_member = locked_members.get(workspace_member.member_id)
            requesting_workspace_member = locked_members.get(request.user.id)
            if (
                workspace_member is None
                or not workspace_member.is_active
                or requesting_workspace_member is None
                or not requesting_workspace_member.is_active
                or requesting_workspace_member.role != ROLE.ADMIN.value
            ):
                transaction.set_rollback(True)
                return Response({"error": "Workspace member unavailable"}, status=status.HTTP_404_NOT_FOUND)
            if is_guest and is_sole_admin_of_any_project(slug, workspace_member.member_id):
                transaction.set_rollback(True)
                return Response(
                    {
                        "error": "User is a part of some projects where they are the only admin, they should either leave that project or promote another user to admin."  # noqa: E501
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if is_guest:
                for project_member in project_members:
                    project_member.role = ROLE.GUEST.value
                    project_member.updated_at = timezone.now()
                if project_members:
                    ProjectMember.objects.bulk_update(project_members, ("role", "updated_at"))
            workspace_member.role = role
            # Write only these columns so a concurrent removal or view_props save isn't reverted.
            workspace_member.save(update_fields=["role", "updated_at", "updated_by"])

        return Response(WorkSpaceMemberSerializer(workspace_member).data, status=status.HTTP_200_OK)

    @allow_permission(allowed_roles=[ROLE.ADMIN], level="WORKSPACE")
    def destroy(self, request, slug, pk):
        # Check the user role who is deleting the user
        workspace_member = WorkspaceMember.objects.get(
            workspace__slug=slug, pk=pk, member__is_bot=False, is_active=True
        )

        # check requesting user role
        requesting_workspace_member = WorkspaceMember.objects.get(
            workspace__slug=slug, member=request.user, is_active=True
        )

        if str(workspace_member.id) == str(requesting_workspace_member.id):
            return Response(
                {"error": "You cannot remove yourself from the workspace. Please use leave workspace"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if requesting_workspace_member.role < workspace_member.role:
            return Response(
                {"error": "You cannot remove a user having role higher than you"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if is_sole_admin_of_any_project(slug, workspace_member.member_id):
            return Response(
                {
                    "error": "User is a part of some projects where they are the only admin, they should either leave that project or promote another user to admin."  # noqa: E501
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            _lock_workspace_projects(workspace_member.workspace_id)
            project_members = list(
                ProjectMember.objects.select_for_update(of=("self",))
                .filter(
                    workspace_id=workspace_member.workspace_id,
                    member_id=workspace_member.member_id,
                )
                .order_by("project_id", "member_id", "id")
            )

            locked_members = {
                member.member_id: member
                for member in WorkspaceMember.objects.select_for_update(of=("self",))
                .filter(
                    workspace_id=workspace_member.workspace_id,
                    member_id__in=(workspace_member.member_id, request.user.id),
                )
                .order_by("id")
            }
            workspace_member = locked_members.get(workspace_member.member_id)
            requesting_workspace_member = locked_members.get(request.user.id)
            if (
                workspace_member is None
                or not workspace_member.is_active
                or requesting_workspace_member is None
                or not requesting_workspace_member.is_active
                or requesting_workspace_member.role != ROLE.ADMIN.value
            ):
                transaction.set_rollback(True)
                return Response({"error": "Workspace member unavailable"}, status=status.HTTP_404_NOT_FOUND)
            if requesting_workspace_member.pk == workspace_member.pk:
                transaction.set_rollback(True)
                return Response(
                    {"error": "You cannot remove yourself from the workspace. Please use leave workspace"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if requesting_workspace_member.role < workspace_member.role:
                transaction.set_rollback(True)
                return Response(
                    {"error": "You cannot remove a user having role higher than you"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if is_sole_admin_of_any_project(slug, workspace_member.member_id):
                transaction.set_rollback(True)
                return Response(
                    {
                        "error": "User is a part of some projects where they are the only admin, they should either leave that project or promote another user to admin."  # noqa: E501
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            active_project_members = [project_member for project_member in project_members if project_member.is_active]
            for project_member in active_project_members:
                project_member.is_active = False
                project_member.updated_at = timezone.now()
            if active_project_members:
                ProjectMember.objects.bulk_update(active_project_members, ("is_active", "updated_at"))

            workspace_member.is_active = False
            workspace_member.save()
        return Response(status=status.HTTP_204_NO_CONTENT)

    @allow_permission(allowed_roles=[ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST], level="WORKSPACE")
    @invalidate_cache(
        path="/api/workspaces/:slug/members/",
        url_params=True,
        user=False,
        multiple=True,
    )
    @invalidate_cache(path="/api/users/me/settings/")
    @invalidate_cache(path="api/users/me/workspaces/", user=False, multiple=True)
    def leave(self, request, slug):
        workspace_member = WorkspaceMember.objects.get(workspace__slug=slug, member=request.user, is_active=True)

        # Check if the leaving user is the only admin of the workspace
        if (
            workspace_member.role == 20
            and not WorkspaceMember.objects.filter(workspace__slug=slug, role=20, is_active=True).count() > 1
        ):
            return Response(
                {
                    "error": "You cannot leave the workspace as you are the only admin of the workspace you will have to either delete the workspace or promote another user to admin."  # noqa: E501
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        if is_sole_admin_of_any_project(slug, request.user.id):
            return Response(
                {
                    "error": "You are a part of some projects where you are the only admin, you should either leave the project or promote another user to admin."  # noqa: E501
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            _lock_workspace_projects(workspace_member.workspace_id)
            project_members = list(
                ProjectMember.objects.select_for_update(of=("self",))
                .filter(
                    workspace_id=workspace_member.workspace_id,
                    member_id=workspace_member.member_id,
                )
                .order_by("project_id", "member_id", "id")
            )

            # Include the actor and every active workspace admin in stable ID
            # order so leave/admin-count checks observe committed membership
            # changes after the ProjectMember wait.
            locked_members = list(
                WorkspaceMember.objects.select_for_update(of=("self",))
                .filter(workspace_id=workspace_member.workspace_id, is_active=True)
                .filter(Q(pk=workspace_member.pk) | Q(role=ROLE.ADMIN.value))
                .order_by("id")
            )
            locked_by_id = {member.pk: member for member in locked_members}
            workspace_member = locked_by_id.get(workspace_member.pk)
            if workspace_member is None:
                transaction.set_rollback(True)
                return Response({"error": "Workspace member unavailable"}, status=status.HTTP_404_NOT_FOUND)
            if (
                workspace_member.role == ROLE.ADMIN.value
                and sum(member.role == ROLE.ADMIN.value for member in locked_members) <= 1
            ):
                transaction.set_rollback(True)
                return Response(
                    {
                        "error": "You cannot leave the workspace as you are the only admin of the workspace you will have to either delete the workspace or promote another user to admin."  # noqa: E501
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if is_sole_admin_of_any_project(slug, workspace_member.member_id):
                transaction.set_rollback(True)
                return Response(
                    {
                        "error": "You are a part of some projects where you are the only admin, they should either leave the project or promote another user to admin."  # noqa: E501
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            active_project_members = [project_member for project_member in project_members if project_member.is_active]
            for project_member in active_project_members:
                project_member.is_active = False
                project_member.updated_at = timezone.now()
            if active_project_members:
                ProjectMember.objects.bulk_update(active_project_members, ("is_active", "updated_at"))

            workspace_member.is_active = False
            workspace_member.save()
        return Response(status=status.HTTP_204_NO_CONTENT)


class WorkspaceMemberUserViewsEndpoint(BaseAPIView):
    def post(self, request, slug):
        workspace_member = WorkspaceMember.objects.get(workspace__slug=slug, member=request.user, is_active=True)
        workspace_member.view_props = request.data.get("view_props", {})
        workspace_member.save(update_fields=["view_props", "updated_at", "updated_by"])

        return Response(status=status.HTTP_204_NO_CONTENT)


class WorkspaceMemberUserEndpoint(BaseAPIView):
    use_read_replica = True

    def get(self, request, slug):
        draft_issue_count = (
            DraftIssue.objects.filter(created_by=request.user, workspace_id=OuterRef("workspace_id"))
            .values("workspace_id")
            .annotate(count=Count("id"))
            .values("count")
        )

        workspace_member = (
            WorkspaceMember.objects.filter(member=request.user, workspace__slug=slug, is_active=True)
            .annotate(draft_issue_count=Coalesce(Subquery(draft_issue_count, output_field=IntegerField()), 0))
            .first()
        )
        serializer = WorkspaceMemberMeSerializer(workspace_member)
        return Response(serializer.data, status=status.HTTP_200_OK)


class WorkspaceProjectMemberEndpoint(BaseAPIView):
    serializer_class = ProjectMemberRoleSerializer
    model = ProjectMember

    permission_classes = [WorkspaceEntityPermission]

    def get(self, request, slug):
        # Fetch all project IDs where the user is involved
        project_ids = (
            ProjectMember.objects.filter(member=request.user, is_active=True)
            .values_list("project_id", flat=True)
            .distinct()
        )

        # Get all the project members in which the user is involved
        project_members = ProjectMember.objects.filter(
            workspace__slug=slug, project_id__in=project_ids, is_active=True
        ).select_related("project", "member", "workspace")
        project_members = ProjectMemberRoleSerializer(project_members, many=True).data

        project_members_dict = dict()

        # Construct a dictionary with project_id as key and project_members as value
        for project_member in project_members:
            project_id = project_member.pop("project")
            if str(project_id) not in project_members_dict:
                project_members_dict[str(project_id)] = []
            project_members_dict[str(project_id)].append(project_member)

        return Response(project_members_dict, status=status.HTTP_200_OK)
