"""
Wiki pages keep the parent field that upstream removed from project pages. Archiving a wiki
page archives its descendants, and a parent loop does not make that recurse forever.
"""

import pytest
from rest_framework import status

from plane.db.models import Page, Project, ProjectMember, ProjectPage


def _wiki_url(slug, page_id, suffix=""):
    return f"/api/workspaces/{slug}/wiki-pages/{page_id}/{suffix}"


def _wiki_page(workspace, owner, parent=None):
    return Page.objects.create(workspace=workspace, owned_by=owner, name="Wiki", is_global=True, parent=parent)


@pytest.mark.contract
@pytest.mark.django_db
class TestWikiPageNesting:
    def test_parent_is_writable_and_returned(self, session_client, workspace, create_user):
        root, child = _wiki_page(workspace, create_user), _wiki_page(workspace, create_user)
        response = session_client.patch(_wiki_url(workspace.slug, child.id), {"parent": str(root.id)}, format="json")
        assert response.status_code == status.HTTP_200_OK, response.data
        assert str(response.data["parent"]) == str(root.id)
        child.refresh_from_db()
        assert child.parent_id == root.id

    def test_archive_cascades_and_survives_a_loop(self, session_client, workspace, create_user):
        root = _wiki_page(workspace, create_user)
        child = _wiki_page(workspace, create_user, parent=root)
        Page.objects.filter(pk=root.pk).update(parent=child)

        response = session_client.post(_wiki_url(workspace.slug, root.id, "archive/"))
        assert response.status_code == status.HTTP_200_OK, response.data
        root.refresh_from_db()
        child.refresh_from_db()
        assert root.archived_at is not None
        assert child.archived_at is not None

    def test_deleting_a_project_page_detaches_legacy_children(self, session_client, workspace, create_user):
        project = Project.objects.create(name="Pages", identifier="PG", workspace=workspace)
        ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
        parent = Page.objects.create(workspace=workspace, owned_by=create_user, name="Parent", archived_at="2026-01-01")
        child = Page.objects.create(workspace=workspace, owned_by=create_user, name="Child", parent=parent)
        for page in (parent, child):
            ProjectPage.objects.create(workspace=workspace, project=project, page=page)

        response = session_client.delete(f"/api/workspaces/{workspace.slug}/projects/{project.id}/pages/{parent.id}/")
        assert response.status_code == status.HTTP_204_NO_CONTENT
        child.refresh_from_db()
        assert child.parent_id is None
        assert child.deleted_at is None
