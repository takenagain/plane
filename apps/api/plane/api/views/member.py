# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Third Party imports
from rest_framework.response import Response
from rest_framework import status
from django.db import transaction
from drf_spectacular.utils import (
    extend_schema,
    OpenApiResponse,
    OpenApiRequest,
)

# Module imports
from .base import BaseAPIView
from plane.api.serializers import (
    UserLiteSerializer,
    ProjectMemberSerializer,
    WorkspaceMemberLiteAPISerializer,
    ProjectMemberLiteAPISerializer,
)
from plane.api.serializers.user import is_workspace_guest
from plane.db.models import User, Workspace, WorkspaceMember, Project, ProjectMember
from plane.utils.permissions import ProjectMemberPermission, WorkSpaceAdminPermission, ProjectAdminPermission, ROLE
from plane.utils.openapi import (
    WORKSPACE_SLUG_PARAMETER,
    PROJECT_ID_PARAMETER,
    CURSOR_PARAMETER,
    PER_PAGE_PARAMETER,
    UNAUTHORIZED_RESPONSE,
    FORBIDDEN_RESPONSE,
    WORKSPACE_NOT_FOUND_RESPONSE,
    PROJECT_NOT_FOUND_RESPONSE,
    WORKSPACE_MEMBER_EXAMPLE,
    PROJECT_MEMBER_EXAMPLE,
    create_paginated_response,
)


def _lock_project_member_write_rows(slug, project_id, member_ids):
    project = (
        Project.objects.select_for_update(of=("self",), no_key=True).filter(pk=project_id, workspace__slug=slug).first()
    )
    if project is None:
        return None, {}, {}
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


def _can_manage_project_members(project_member, workspace_member):
    return bool(
        project_member
        and project_member.is_active
        and workspace_member
        and workspace_member.is_active
        and (project_member.role == ROLE.ADMIN.value or workspace_member.role == ROLE.ADMIN.value)
    )


def member_fields(request, slug, serializer_class):
    """Fields of a member serializer the caller may see: workspace guests do not get
    email addresses, as in the web app's workspace member list."""
    fields = list(serializer_class.Meta.fields)
    if is_workspace_guest(request.user, slug):
        fields = [field for field in fields if field != "email"]
    return fields


class WorkspaceMemberAPIEndpoint(BaseAPIView):
    permission_classes = [WorkSpaceAdminPermission]
    use_read_replica = True

    @extend_schema(
        operation_id="get_workspace_members",
        summary="List workspace members",
        description="Retrieve all users who are members of the specified workspace.",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER],
        responses={
            200: OpenApiResponse(
                description="List of workspace members with their roles",
                response={
                    "type": "array",
                    "items": {
                        "allOf": [
                            {"$ref": "#/components/schemas/UserLite"},
                            {
                                "type": "object",
                                "properties": {
                                    "role": {
                                        "type": "integer",
                                        "description": "Member role in the workspace",
                                    }
                                },
                            },
                        ]
                    },
                },
                examples=[WORKSPACE_MEMBER_EXAMPLE],
            ),
            401: UNAUTHORIZED_RESPONSE,
            403: FORBIDDEN_RESPONSE,
            404: WORKSPACE_NOT_FOUND_RESPONSE,
        },
    )
    # Get all the users that are present inside the workspace
    def get(self, request, slug):
        """List workspace members

        Retrieve all users who are members of the specified workspace.
        Returns user profiles with their respective workspace roles and permissions.
        """
        # Check if the workspace exists
        if not Workspace.objects.filter(slug=slug).exists():
            return Response(
                {"error": "Provided workspace does not exist"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        workspace_members = WorkspaceMember.objects.filter(workspace__slug=slug).select_related("member")

        # Get all the users with their roles
        users_with_roles = []
        for workspace_member in workspace_members:
            user_data = UserLiteSerializer(workspace_member.member, context={"request": request}).data
            user_data["role"] = workspace_member.role
            users_with_roles.append(user_data)

        return Response(users_with_roles, status=status.HTTP_200_OK)


class ProjectMemberListCreateAPIEndpoint(BaseAPIView):
    permission_classes = [ProjectMemberPermission]
    use_read_replica = True

    def get_permissions(self):
        if self.request.method == "GET":
            return [ProjectMemberPermission()]
        return [ProjectAdminPermission()]

    @extend_schema(
        operation_id="get_project_members",
        summary="List project members",
        description="Retrieve all users who are members of the specified project.",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER],
        responses={
            200: OpenApiResponse(
                description="List of project members with their roles",
                response=UserLiteSerializer,
                examples=[PROJECT_MEMBER_EXAMPLE],
            ),
            401: UNAUTHORIZED_RESPONSE,
            403: FORBIDDEN_RESPONSE,
            404: PROJECT_NOT_FOUND_RESPONSE,
        },
    )
    # Get all the users that are present inside the workspace
    def get(self, request, slug, project_id):
        """List project members

        Retrieve all users who are members of the specified project.
        Returns user profiles with their project-specific roles and access levels.
        """
        # Check if the workspace exists
        if not Workspace.objects.filter(slug=slug).exists():
            return Response(
                {"error": "Provided workspace does not exist"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Get the workspace members that are present inside the workspace
        project_members = ProjectMember.objects.filter(
            project_id=project_id, workspace__slug=slug, is_active=True
        ).values_list("member_id", flat=True)

        # Get all the users that are present inside the workspace
        users = UserLiteSerializer(
            User.objects.filter(id__in=project_members),
            many=True,
            fields=member_fields(request, slug, UserLiteSerializer),
            context={"request": request},
        ).data
        return Response(users, status=status.HTTP_200_OK)

    @extend_schema(
        operation_id="create_project_member",
        summary="Create project member",
        description="Create a new project member",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER],
        responses={201: OpenApiResponse(description="Project member created", response=ProjectMemberSerializer)},
        request=OpenApiRequest(request=ProjectMemberSerializer),
    )
    def post(self, request, slug, project_id):
        preliminary = ProjectMemberSerializer(data=request.data, context={"slug": slug})
        preliminary.is_valid(raise_exception=True)
        target_member_id = str(preliminary.validated_data["member"].id)
        member_ids = {target_member_id, str(request.user.id)}
        with transaction.atomic():
            project, project_members, workspace_members = _lock_project_member_write_rows(slug, project_id, member_ids)
            if project is None:
                return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
            if not _can_manage_project_members(
                project_members.get(str(request.user.id)), workspace_members.get(str(request.user.id))
            ):
                return Response(
                    {"error": "You do not have permission to add project members"},
                    status=status.HTTP_403_FORBIDDEN,
                )
            target_workspace_member = workspace_members.get(target_member_id)
            if not target_workspace_member or not target_workspace_member.is_active:
                return Response({"member": ["Member not found in workspace"]}, status=status.HTTP_400_BAD_REQUEST)
            serializer = ProjectMemberSerializer(data=request.data, context={"slug": slug})
            serializer.is_valid(raise_exception=True)
            if str(serializer.validated_data["member"].id) != target_member_id:
                return Response({"member": ["Member not found in workspace"]}, status=status.HTTP_400_BAD_REQUEST)
            project_member = serializer.save(
                project_id=project.id,
                workspace_id=project.workspace_id,
                created_by=request.user,
                updated_by=request.user,
            )
            return Response(ProjectMemberSerializer(project_member).data, status=status.HTTP_201_CREATED)


# API endpoint to get and update a project member
class ProjectMemberDetailAPIEndpoint(ProjectMemberListCreateAPIEndpoint):
    @extend_schema(
        operation_id="get_project_member",
        summary="Get project member",
        description="Retrieve a project member by ID.",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER],
        responses={
            200: OpenApiResponse(description="Project member", response=ProjectMemberSerializer),
            401: UNAUTHORIZED_RESPONSE,
            403: FORBIDDEN_RESPONSE,
            404: PROJECT_NOT_FOUND_RESPONSE,
        },
    )
    # Get a project member by ID
    def get(self, request, slug, project_id, pk):
        """Get project member

        Retrieve a project member by ID.
        Returns a project member with their project-specific roles and access levels.
        """
        # Check if the workspace exists
        if not Workspace.objects.filter(slug=slug).exists():
            return Response(
                {"error": "Provided workspace does not exist"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Get the workspace members that are present inside the workspace
        project_members = ProjectMember.objects.get(project_id=project_id, workspace__slug=slug, pk=pk)
        user = User.objects.get(id=project_members.member_id)
        user = UserLiteSerializer(
            user, fields=member_fields(request, slug, UserLiteSerializer), context={"request": request}
        ).data
        return Response(user, status=status.HTTP_200_OK)

    @extend_schema(
        operation_id="update_project_member",
        summary="Update project member",
        description="Update a project member",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER],
        responses={
            200: OpenApiResponse(description="Project member updated", response=ProjectMemberSerializer),
            404: OpenApiResponse(description="Project member not found, or no longer active in the project"),
        },
        request=OpenApiRequest(request=ProjectMemberSerializer),
    )
    def patch(self, request, slug, project_id, pk):
        initial_target = ProjectMember.objects.filter(project_id=project_id, workspace__slug=slug, pk=pk).first()
        if initial_target is None:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        preliminary = ProjectMemberSerializer(initial_target, data=request.data, partial=True, context={"slug": slug})
        preliminary.is_valid(raise_exception=True)
        target_member_id = str(initial_target.member_id)
        requested_member_id = str(preliminary.validated_data.get("member", initial_target.member).id)
        member_ids = {target_member_id, requested_member_id, str(request.user.id)}
        with transaction.atomic():
            project, project_members, workspace_members = _lock_project_member_write_rows(slug, project_id, member_ids)
            project_member = project_members.get(target_member_id)
            requester_project_member = project_members.get(str(request.user.id))
            requester_workspace_member = workspace_members.get(str(request.user.id))
            if project is None or not project_member or str(project_member.id) != str(pk):
                return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
            # The role of a removed member cannot be changed here. This endpoint never reactivated one either.
            if not project_member.is_active:
                return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
            if not _can_manage_project_members(requester_project_member, requester_workspace_member):
                return Response(
                    {"error": "You do not have permission to update project members"},
                    status=status.HTTP_403_FORBIDDEN,
                )
            requested_workspace_member = workspace_members.get(requested_member_id)
            if not requested_workspace_member or not requested_workspace_member.is_active:
                return Response({"member": ["Member not found in workspace"]}, status=status.HTTP_400_BAD_REQUEST)
            serializer = ProjectMemberSerializer(
                project_member, data=request.data, partial=True, context={"slug": slug}
            )
            serializer.is_valid(raise_exception=True)
            if str(serializer.validated_data.get("member", project_member.member).id) != requested_member_id:
                return Response({"member": ["Member not found in workspace"]}, status=status.HTTP_400_BAD_REQUEST)
            fields = list(serializer.validated_data)
            for field, value in serializer.validated_data.items():
                setattr(project_member, field, value)
            project_member.updated_by = request.user
            project_member.save(update_fields=[*fields, "updated_by", "updated_at"])
            return Response(
                ProjectMemberSerializer(project_member, context={"slug": slug}).data,
                status=status.HTTP_200_OK,
            )

    @extend_schema(
        operation_id="delete_project_member",
        summary="Delete project member",
        description="Delete a project member",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER],
        responses={204: OpenApiResponse(description="Project member deleted")},
    )
    def delete(self, request, slug, project_id, pk):
        target_member_id = (
            ProjectMember.objects.filter(project_id=project_id, workspace__slug=slug, pk=pk)
            .values_list("member_id", flat=True)
            .first()
        )
        if target_member_id is None:
            return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
        with transaction.atomic():
            project, project_members, workspace_members = _lock_project_member_write_rows(
                slug, project_id, {str(target_member_id), str(request.user.id)}
            )
            project_member = project_members.get(str(target_member_id))
            requester_project_member = project_members.get(str(request.user.id))
            requester_workspace_member = workspace_members.get(str(request.user.id))
            if project is None or not project_member or str(project_member.id) != str(pk):
                return Response({"error": "Project member not found"}, status=status.HTTP_404_NOT_FOUND)
            if not _can_manage_project_members(requester_project_member, requester_workspace_member):
                return Response(
                    {"error": "You do not have permission to delete project members"},
                    status=status.HTTP_403_FORBIDDEN,
                )
            project_member.is_active = False
            project_member.updated_by = request.user
            project_member.save(update_fields=["is_active", "updated_by", "updated_at"])
            return Response(status=status.HTTP_204_NO_CONTENT)


class WorkspaceMemberLiteAPIEndpoint(BaseAPIView):
    """Workspace members (lite) list endpoint."""

    permission_classes = [WorkSpaceAdminPermission]
    use_read_replica = True

    @extend_schema(
        operation_id="get_workspace_members_lite",
        summary="List workspace members (lite)",
        description="Retrieve a paginated, lightweight list of workspace members for pickers and directories.",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, CURSOR_PARAMETER, PER_PAGE_PARAMETER],
        responses={
            200: create_paginated_response(
                WorkspaceMemberLiteAPISerializer,
                "PaginatedWorkspaceMemberLite",
                "Paginated list of workspace members with minimal fields",
                "Paginated Workspace Members (Lite)",
            ),
            401: UNAUTHORIZED_RESPONSE,
            403: FORBIDDEN_RESPONSE,
            404: WORKSPACE_NOT_FOUND_RESPONSE,
        },
    )
    def get(self, request, slug):
        """List workspace members (lite)

        Retrieve a paginated, lightweight list of workspace members, optimized for
        pickers and directories.
        """
        # Check if the workspace exists
        if not Workspace.objects.filter(slug=slug).exists():
            return Response(
                {"error": "Provided workspace does not exist"},
                status=status.HTTP_404_NOT_FOUND,
            )

        workspace_members = (
            WorkspaceMember.objects.filter(workspace__slug=slug).select_related("member").order_by("-created_at")
        )
        return self.paginate(
            request=request,
            queryset=workspace_members,
            on_results=lambda members: WorkspaceMemberLiteAPISerializer(members, many=True).data,
        )


class ProjectMemberLiteAPIEndpoint(BaseAPIView):
    """Project members (lite) list endpoint."""

    permission_classes = [ProjectMemberPermission]
    use_read_replica = True

    @extend_schema(
        operation_id="get_project_members_lite",
        summary="List project members (lite)",
        description="Retrieve a paginated, lightweight list of project members for pickers and directories.",
        tags=["Members"],
        parameters=[WORKSPACE_SLUG_PARAMETER, PROJECT_ID_PARAMETER, CURSOR_PARAMETER, PER_PAGE_PARAMETER],
        responses={
            200: create_paginated_response(
                ProjectMemberLiteAPISerializer,
                "PaginatedProjectMemberLite",
                "Paginated list of project members with minimal fields",
                "Paginated Project Members (Lite)",
            ),
            401: UNAUTHORIZED_RESPONSE,
            403: FORBIDDEN_RESPONSE,
            404: PROJECT_NOT_FOUND_RESPONSE,
        },
    )
    def get(self, request, slug, project_id):
        """List project members (lite)

        Retrieve a paginated, lightweight list of project members, optimized for
        pickers and directories.
        """
        # Check if the workspace exists
        if not Workspace.objects.filter(slug=slug).exists():
            return Response(
                {"error": "Provided workspace does not exist"},
                status=status.HTTP_404_NOT_FOUND,
            )

        if not Project.objects.filter(id=project_id, workspace__slug=slug).exists():
            return Response(
                {"error": "Provided project does not exist"},
                status=status.HTTP_404_NOT_FOUND,
            )

        project_members = (
            ProjectMember.objects.filter(project_id=project_id, workspace__slug=slug)
            .select_related("member")
            .order_by("-created_at")
        )
        return self.paginate(
            request=request,
            queryset=project_members,
            on_results=lambda members: (
                ProjectMemberLiteAPISerializer(
                    members, many=True, fields=member_fields(request, slug, ProjectMemberLiteAPISerializer)
                ).data
            ),
        )
