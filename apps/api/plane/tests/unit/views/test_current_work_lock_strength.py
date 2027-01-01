# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Which rows may be locked FOR UPDATE, checked against the real models and Django's PostgreSQL SQL. No connection."""

from types import SimpleNamespace
from uuid import UUID

import pytest
from django.db import connection

from plane.app.views.workspace.current_work import CurrentWorkBaseEndpoint
from plane.db.models import (
    CurrentWorkList,
    Issue,
    Project,
    ProjectMember,
    ProjectMemberInvite,
    User,
    Workspace,
    WorkspaceMember,
    WorkspaceMemberInvite,
)


def referencing_models(model):
    """Models with a database foreign key to ``model``."""
    return {
        relation.related_model.__name__
        for relation in model._meta.get_fields(include_hidden=True)
        if relation.auto_created and not relation.concrete and (relation.one_to_many or relation.one_to_one)
    }


@pytest.fixture
def in_transaction(monkeypatch):
    # Django refuses to render a row lock in autocommit mode; answer without opening a connection.
    monkeypatch.setattr(connection, "get_autocommit", lambda: False)


@pytest.mark.unit
class TestLockStrength:
    @pytest.mark.parametrize("model", [Workspace, Project, Issue, CurrentWorkList])
    def test_parent_rows_are_referenced(self, model):
        assert referencing_models(model)

    @pytest.mark.parametrize("model", [WorkspaceMember, ProjectMember, WorkspaceMemberInvite, ProjectMemberInvite])
    def test_rows_locked_for_update_have_no_foreign_key_that_would_wait(self, model):
        """If this fails, a new foreign key points at the table: lock its rows with ``no_key=True`` as well."""
        assert referencing_models(model) == set()

    def test_visible_issue_lock_is_rendered_for_no_key_update_of_the_issue_only(self, in_transaction):
        endpoint = CurrentWorkBaseEndpoint()
        endpoint.request = SimpleNamespace(user=User(id=UUID(int=1)))
        issues = endpoint._authorized_issues(Workspace(id=UUID(int=2))).select_for_update(of=("self",), no_key=True)
        assert str(issues.query).endswith(' FOR NO KEY UPDATE OF "issues"')
        parents = Project.objects.select_for_update(of=("self",), no_key=True).filter(workspace__slug="acme")
        assert str(parents.query).endswith(' FOR NO KEY UPDATE OF "projects"')
