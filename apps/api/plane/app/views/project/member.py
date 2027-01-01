# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Third Party imports
import uuid

from rest_framework.response import Response
from rest_framework import status
from django.db import transaction
from django.db.models import Min

# Module imports
from .base import BaseViewSet, BaseAPIView
from plane.app.serializers import (
    ProjectMemberSerializer,
    ProjectMemberAdminSerializer,
    ProjectMemberRoleSerializer,
    ProjectMemberPreferenceSerializer,
)

from plane.app.permissions import WorkspaceUserPermission

from plane.db.models import Project, ProjectMember, ProjectUserProperty, WorkspaceMember
from plane.bgtasks.project_add_user_email_task import project_add_user_email
from plane.utils.host import base_host
from plane.app.permissions.base import allow_permission, ROLE

# Personal fields of a membership row, only returned to the member who owns it
PERSONAL_MEMBER_FIELDS = ("preferences", "view_props", "default_props")


def _without_personal_fields(data, project_member, user):
    if project_member.member_id != user.id:
        for field in PERSONAL_MEMBER_FIELDS:
            data.pop(field, None)
    return data


def _lock_project_membership_rows(slug, project_id, member_ids):
    project = Project.objects.select_for_update(of=("self",), no_key=True).get(pk=project_id, workspace__slug=slug)
    project_members = list(
        ProjectMember.objects.select_for_update(of=("self",))
        .filter(project_id=project_id, member_id__in=member_ids)
        .order_by("project_id", "member_id", "id")
    )
    workspace_members = list(
        WorkspaceMember.objects.select_for_update(of=("self",))
        .filter(workspace_id=project.workspace_id, member_id__in=member_ids)
        .order_by("id")
    )
    return (
        project,
        {str(member.member_id): member for member in project_members},
        {str(member.member_id): member for member in workspace_members},
    )


class ProjectMemberViewSet(BaseViewSet):
    serializer_class = ProjectMemberAdminSerializer
    model = ProjectMember

    search_fields = ["member__display_name", "member__first_name"]

    def get_queryset(self):
        return self.filter_queryset(
            super()
            .get_queryset()
            .filter(workspace__slug=self.kwargs.get("slug"))
            .filter(project_id=self.kwargs.get("project_id"))
            .filter(member__is_bot=False)
            .filter()
            .select_related("project")
            .select_related("member")
            .select_related("workspace", "workspace__owner")
        )

    @allow_permission([ROLE.ADMIN])
    @transaction.atomic
    def create(self, request, slug, project_id):
        # Get the list of members to be added to the project and their roles i.e. the user_id and the role
        members = request.data.get("members", [])

        # Check if the members array is empty
        if not len(members):
            return Response(
                {"error": "At least one member is required"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # One entry per member, each with a real integer role: the checks below compare integers, and
        # bulk_create / bulk_update skip model validation, so a string "20" or a repeated member_id
        # would otherwise reach the database unchecked. This needs no database row, so it runs before
        # any lock is taken, and every query below uses the normalized IDs.
        valid_roles = {ROLE.ADMIN.value, ROLE.MEMBER.value, ROLE.GUEST.value}
        member_roles = {}
        for member in members:
            if not isinstance(member, dict):
                return Response({"error": "Invalid member"}, status=status.HTTP_400_BAD_REQUEST)
            try:
                member_id = str(uuid.UUID(str(member.get("member_id"))))
            except ValueError:
                return Response({"error": "Invalid member_id"}, status=status.HTTP_400_BAD_REQUEST)
            role = member.get("role", ROLE.GUEST.value)
            if type(role) is not int or role not in valid_roles:
                return Response({"error": "Invalid role"}, status=status.HTTP_400_BAD_REQUEST)
            if member_id in member_roles:
                return Response({"error": "Each member can only be added once"}, status=status.HTTP_400_BAD_REQUEST)
            member_roles[member_id] = role

        # get the project
        # Serialize inserts too: a missing ProjectMember row has no row lock
        # for Current Work, workspace membership, or invitation paths to share.
        # The project row is the common parent lock for this target's membership
        # creation, and follows Current Work's project-before-ProjectMember order.
        # FOR NO KEY UPDATE is enough: these writers all lock the row explicitly.
        project = Project.objects.select_for_update(of=("self",), no_key=True).get(pk=project_id, workspace__slug=slug)

        locked_member_ids = [*member_roles, str(request.user.id)]
        # Keep the shared membership transition ordered with Current Work and
        # workspace removal/restoration: existing ProjectMember rows first,
        # then WorkspaceMember rows, and hold both through the writes below.
        locked_project_members = {
            str(project_member.member_id): project_member
            for project_member in ProjectMember.objects.select_for_update(of=("self",))
            .filter(project_id=project_id, member_id__in=locked_member_ids)
            .order_by("project_id", "member_id", "id")
        }
        locked_workspace_members = {
            str(workspace_member.member_id): workspace_member
            for workspace_member in WorkspaceMember.objects.select_for_update(of=("self",))
            .filter(workspace_id=project.workspace_id, member_id__in=locked_member_ids)
            .order_by("id")
        }

        # The decorator authorized before the lock wait. Recheck the caller's
        # active project/workspace role against these locked rows before writes.
        requesting_project_member = locked_project_members.get(str(request.user.id))
        requesting_workspace_member = locked_workspace_members.get(str(request.user.id))
        if (
            not requesting_project_member
            or not requesting_project_member.is_active
            or not requesting_workspace_member
            or not requesting_workspace_member.is_active
            or (
                requesting_project_member.role != ROLE.ADMIN.value
                and requesting_workspace_member.role != ROLE.ADMIN.value
            )
        ):
            return Response(
                {"error": "You do not have permission to add project members"}, status=status.HTTP_403_FORBIDDEN
            )

        # Validate each requested role against the target's current locked workspace role.
        for member_id, role in member_roles.items():
            target_workspace_member = locked_workspace_members.get(member_id)
            if not target_workspace_member or not target_workspace_member.is_active:
                return Response({"error": "Workspace member not found"}, status=status.HTTP_404_NOT_FOUND)
            if target_workspace_member.role in [20] and role in [5, 15]:
                return Response(
                    {"error": "You cannot add a user with role lower than the workspace role"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if target_workspace_member.role in [5] and role in [15, 20]:
                return Response(
                    {"error": "You cannot add a user with role higher than the workspace role"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        # Like partial_update: an active member whose role is equal to or higher than the requester's
        # can't have it changed here, unless the requester is a workspace admin
        is_workspace_admin = requesting_workspace_member.role == ROLE.ADMIN.value

        # Update roles in the members array based on the member_roles dictionary and set is_active to True
        existing_project_members = []
        for member_id, new_role in member_roles.items():
            project_member = locked_project_members.get(member_id)
            if project_member is None:
                continue
            if (
                not is_workspace_admin
                and project_member.is_active
                and project_member.role != new_role
                and project_member.role >= requesting_project_member.role
            ):
                return Response(
                    {"error": "You cannot update the role of a member with a role equal to or higher than your own"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            project_member.role = new_role
            project_member.is_active = True
            existing_project_members.append(project_member)

        # Update the roles of the existing members
        if existing_project_members:
            ProjectMember.objects.bulk_update(existing_project_members, ["is_active", "role"], batch_size=100)

        bulk_project_members = []
        bulk_issue_props = []

        # Get the minimum sort_order for each member in the workspace
        member_sort_orders = (
            ProjectUserProperty.objects.filter(
                workspace__slug=slug,
                user_id__in=member_roles,
            )
            .values("user_id")
            .annotate(min_sort_order=Min("sort_order"))
        )
        # Convert to dictionary for easy lookup: {user_id: min_sort_order}
        sort_order_map = {str(item["user_id"]): item["min_sort_order"] for item in member_sort_orders}

        # Loop through requested members
        for member_id, role in member_roles.items():
            # Get the minimum sort_order for this member, or use default
            min_sort_order = sort_order_map.get(member_id)
            # Create a new project member
            bulk_project_members.append(
                ProjectMember(
                    member_id=member_id,
                    role=role,
                    project_id=project_id,
                    workspace_id=project.workspace_id,
                )
            )
            # Create a new issue property
            bulk_issue_props.append(
                ProjectUserProperty(
                    user_id=member_id,
                    project_id=project_id,
                    workspace_id=project.workspace_id,
                    sort_order=(min_sort_order - 10000 if min_sort_order is not None else 65535),
                )
            )

        # Bulk create the project members and issue properties
        project_members = ProjectMember.objects.bulk_create(bulk_project_members, batch_size=10, ignore_conflicts=True)

        _ = ProjectUserProperty.objects.bulk_create(bulk_issue_props, batch_size=10, ignore_conflicts=True)

        project_members = ProjectMember.objects.filter(
            project_id=project_id,
            member_id__in=member_roles,
        )
        # Send emails to notify the users
        app_host = base_host(request=request, is_app=True)
        requesting_user_id = request.user.id
        for project_member in project_members:
            transaction.on_commit(
                lambda project_member_id=project_member.id: project_add_user_email.delay(
                    app_host,
                    project_member_id,
                    requesting_user_id,
                )
            )
        # Serialize the project members
        serializer = ProjectMemberRoleSerializer(project_members, many=True)
        # Return the serialized data
        return Response(serializer.data, status=status.HTTP_201_CREATED)

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def list(self, request, slug, project_id):
        # Get the list of project members for the project
        project_members = ProjectMember.objects.filter(
            project_id=project_id,
            workspace__slug=slug,
            member__is_bot=False,
            is_active=True,
            member__member_workspace__workspace__slug=slug,
            member__member_workspace__is_active=True,
        ).select_related("project", "member", "workspace")

        serializer = ProjectMemberRoleSerializer(
            project_members, fields=("id", "member", "role", "original_role", "created_at"), many=True
        )
        return Response(serializer.data, status=status.HTTP_200_OK)

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def retrieve(self, request, slug, project_id, pk):
        requesting_project_member = ProjectMember.objects.get(
            project_id=project_id,
            workspace__slug=slug,
            member=request.user,
            is_active=True,
        )

        project_member = (
            ProjectMember.objects.filter(
                pk=pk,
                project_id=project_id,
                workspace__slug=slug,
                member__is_bot=False,
                is_active=True,
            )
            .select_related("project", "member", "workspace")
            .first()
        )

        if not project_member:
            return Response(
                {"error": "Project member not found"},
                status=status.HTTP_404_NOT_FOUND,
            )

        if requesting_project_member.role > ROLE.GUEST.value:
            serializer = ProjectMemberAdminSerializer(project_member)
        else:
            serializer = ProjectMemberRoleSerializer(
                project_member, fields=("id", "member", "role", "original_role", "created_at")
            )

        return Response(
            _without_personal_fields(serializer.data, project_member, request.user), status=status.HTTP_200_OK
        )

    # Only project admins (or workspace admins in the project) may edit membership rows
    @allow_permission([ROLE.ADMIN])
    @transaction.atomic
    def partial_update(self, request, slug, project_id, pk):
        target_member_id = (
            ProjectMember.objects.filter(pk=pk, workspace__slug=slug, project_id=project_id)
            .values_list("member_id", flat=True)
            .first()
        )
        if target_member_id is None:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        _, project_members, workspace_members = _lock_project_membership_rows(
            slug, project_id, {str(target_member_id), str(request.user.id)}
        )
        project_member = project_members.get(str(target_member_id))
        requested_project_member = project_members.get(str(request.user.id))
        target_workspace_member = workspace_members.get(str(target_member_id))
        requester_workspace_member = workspace_members.get(str(request.user.id))
        if not project_member or str(project_member.id) != str(pk) or not project_member.is_active:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        if (
            not requested_project_member
            or not requested_project_member.is_active
            or not requester_workspace_member
            or not requester_workspace_member.is_active
        ):
            return Response(
                {"error": "You do not have permission to update project members"}, status=status.HTTP_403_FORBIDDEN
            )
        if not target_workspace_member or not target_workspace_member.is_active:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        requester_workspace_role = requester_workspace_member.role
        is_workspace_admin = requester_workspace_role == ROLE.ADMIN.value
        if not is_workspace_admin and requested_project_member.role < ROLE.ADMIN.value:
            return Response(
                {"error": "You do not have permission to update project members"}, status=status.HTTP_403_FORBIDDEN
            )

        # Personal fields can only be changed by the member who owns them
        if project_member.member_id != request.user.id and any(f in request.data for f in PERSONAL_MEMBER_FIELDS):
            return Response(
                {"error": "You cannot update another member's personal settings"},
                status=status.HTTP_403_FORBIDDEN,
            )

        # Fetch the target's workspace role (used to cap the new project role)
        target_workspace_role = target_workspace_member.role

        # Check if the user is not editing their own role if they are not an admin
        if request.user.id == project_member.member_id and not is_workspace_admin:
            return Response(
                {"error": "You cannot update your own role"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Check while updating user roles
        if "role" in request.data:
            # Only Admins can modify roles
            if requested_project_member.role < ROLE.ADMIN.value and not is_workspace_admin:
                return Response(
                    {"error": "You do not have permission to update roles"},
                    status=status.HTTP_403_FORBIDDEN,
                )

            # Cannot modify a member whose role is equal to or higher than your own
            if project_member.role >= requested_project_member.role and not is_workspace_admin:
                return Response(
                    {"error": "You cannot update the role of a member with a role equal to or higher than your own"},
                    status=status.HTTP_403_FORBIDDEN,
                )

            new_role = int(request.data.get("role"))

            # Cannot assign a role equal to or higher than your own
            if new_role >= requested_project_member.role and not is_workspace_admin:
                return Response(
                    {"error": "You cannot assign a role equal to or higher than your own"},
                    status=status.HTTP_403_FORBIDDEN,
                )

            # Cannot assign a role higher than the target's workspace role
            if target_workspace_role in [5] and new_role in [15, 20]:
                return Response(
                    {"error": "You cannot add a user with role higher than the workspace role"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        # Guard privileged `is_active` mutations (member (de)activation). These are NOT
        # covered by the role block above, so without this check a GUEST could PATCH
        # {"is_active": false} while omitting "role" to deactivate any member — including
        # admins — and take over the project. Mirror the role block and destroy(): only a
        # project admin (or workspace admin) may (de)activate a member, and never one whose
        # role is equal to or higher than the requester's own.
        if "is_active" in request.data:
            if requested_project_member.role < ROLE.ADMIN.value and not is_workspace_admin:
                return Response(
                    {"error": "You do not have permission to update member status"},
                    status=status.HTTP_403_FORBIDDEN,
                )

            if project_member.role >= requested_project_member.role and not is_workspace_admin:
                return Response(
                    {"error": "You cannot update the status of a member with a role equal to or higher than your own"},
                    status=status.HTTP_403_FORBIDDEN,
                )

        serializer = ProjectMemberSerializer(project_member, data=request.data, partial=True)

        if serializer.is_valid():
            serializer.save()
            return Response(
                _without_personal_fields(serializer.data, project_member, request.user), status=status.HTTP_200_OK
            )
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    @allow_permission([ROLE.ADMIN])
    @transaction.atomic
    def destroy(self, request, slug, project_id, pk):
        target_member_id = (
            ProjectMember.objects.filter(pk=pk, workspace__slug=slug, project_id=project_id, member__is_bot=False)
            .values_list("member_id", flat=True)
            .first()
        )
        if target_member_id is None:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        _, project_members, workspace_members = _lock_project_membership_rows(
            slug, project_id, {str(target_member_id), str(request.user.id)}
        )
        project_member = project_members.get(str(target_member_id))
        requesting_project_member = project_members.get(str(request.user.id))
        requester_workspace_member = workspace_members.get(str(request.user.id))
        if not project_member or str(project_member.id) != str(pk) or not project_member.is_active:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        if (
            not requesting_project_member
            or not requesting_project_member.is_active
            or not requester_workspace_member
            or not requester_workspace_member.is_active
        ):
            return Response(
                {"error": "You do not have permission to remove project members"}, status=status.HTTP_403_FORBIDDEN
            )
        if requester_workspace_member.role != ROLE.ADMIN.value and requesting_project_member.role < ROLE.ADMIN.value:
            return Response(
                {"error": "You do not have permission to remove project members"}, status=status.HTTP_403_FORBIDDEN
            )
        # User cannot remove himself
        if str(project_member.id) == str(requesting_project_member.id):
            return Response(
                {"error": "You cannot remove yourself from the workspace. Please use leave workspace"},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # User cannot deactivate higher role
        if requesting_project_member.role < project_member.role:
            return Response(
                {"error": "You cannot remove a user having role higher than you"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        project_member.is_active = False
        project_member.save(update_fields=["is_active", "updated_at", "updated_by"])
        return Response(status=status.HTTP_204_NO_CONTENT)

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    @transaction.atomic
    def leave(self, request, slug, project_id):
        project = Project.objects.select_for_update(of=("self",), no_key=True).get(pk=project_id, workspace__slug=slug)
        project_members = list(
            ProjectMember.objects.select_for_update(of=("self",))
            .filter(workspace_id=project.workspace_id, project_id=project_id)
            .order_by("project_id", "id")
        )
        project_member = next(
            (
                member
                for member in project_members
                if str(member.member_id) == str(request.user.id) and member.is_active
            ),
            None,
        )
        workspace_member = (
            WorkspaceMember.objects.select_for_update(of=("self",))
            .filter(workspace_id=project.workspace_id, member=request.user, is_active=True)
            .first()
        )
        if not project_member or not workspace_member:
            return Response({"error": "You do not have an active project membership"}, status=status.HTTP_403_FORBIDDEN)

        # Check if the leaving user is the only admin of the project
        if (
            project_member.role == 20
            and sum(1 for member in project_members if member.is_active and member.role == ROLE.ADMIN.value) <= 1
        ):
            return Response(
                {
                    "error": "You cannot leave the project as your the only admin of the project you will have to either delete the project or create an another admin"  # noqa: E501
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Deactivate the user
        project_member.is_active = False
        project_member.save(update_fields=["is_active", "updated_at", "updated_by"])
        return Response(status=status.HTTP_204_NO_CONTENT)


class ProjectMemberUserEndpoint(BaseAPIView):
    def get(self, request, slug, project_id):
        project_member = ProjectMember.objects.get(
            project_id=project_id,
            workspace__slug=slug,
            member=request.user,
            is_active=True,
        )
        serializer = ProjectMemberSerializer(project_member)

        return Response(serializer.data, status=status.HTTP_200_OK)


class UserProjectRolesEndpoint(BaseAPIView):
    permission_classes = [WorkspaceUserPermission]
    use_read_replica = True

    def get(self, request, slug):
        project_members = ProjectMember.objects.filter(
            workspace__slug=slug,
            member_id=request.user.id,
            is_active=True,
            member__member_workspace__workspace__slug=slug,
            member__member_workspace__is_active=True,
        ).values("project_id", "role")

        project_members = {str(member["project_id"]): member["role"] for member in project_members}
        return Response(project_members, status=status.HTTP_200_OK)


class ProjectMemberPreferenceEndpoint(BaseAPIView):
    def get_queryset(self, slug, project_id, member_id):
        return ProjectMember.objects.get(
            project_id=project_id,
            member_id=member_id,
            workspace__slug=slug,
        )

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def patch(self, request, slug, project_id, member_id):
        # Preferences are personal: a member may only modify their own.
        if str(member_id) != str(request.user.id):
            return Response(
                {"error": "You cannot access another member's preferences."},
                status=status.HTTP_403_FORBIDDEN,
            )
        project_member = self.get_queryset(slug, project_id, member_id)

        serializer = ProjectMemberPreferenceSerializer(project_member, {"preferences": request.data}, partial=True)

        if serializer.is_valid():
            project_member.preferences = serializer.validated_data["preferences"]
            project_member.updated_by = request.user
            project_member.save(update_fields=["preferences", "updated_by", "updated_at"])
            return Response({"preferences": project_member.preferences}, status=status.HTTP_200_OK)
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    @allow_permission([ROLE.ADMIN, ROLE.MEMBER, ROLE.GUEST])
    def get(self, request, slug, project_id, member_id):
        # Preferences are personal: a member may only read their own.
        if str(member_id) != str(request.user.id):
            return Response(
                {"error": "You cannot access another member's preferences."},
                status=status.HTTP_403_FORBIDDEN,
            )
        project_member = self.get_queryset(slug, project_id, member_id)

        serializer = ProjectMemberPreferenceSerializer(project_member)

        return Response(serializer.data, status=status.HTTP_200_OK)
