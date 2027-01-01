# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""When ``ProjectViewSet.create`` queues the "project created" activity.

The real method runs inside Django's real ``transaction`` module on an in-memory SQLite connection, so begin, commit,
rollback and ``on_commit`` are not imitated. The models are stand-ins that write one row to that connection. This shows
the order of commit and dispatch. It does not show that a worker on another PostgreSQL connection can read the project;
``test_project_app.py`` has that test and it needs the database.
"""

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from django.db import transaction
from django.db.utils import ConnectionHandler

from plane.app.views.project import base


@pytest.fixture
def sqlite(django_db_blocker, monkeypatch):
    with django_db_blocker.unblock():
        connection = ConnectionHandler({"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}})[
            "default"
        ]
        monkeypatch.setattr(transaction, "get_connection", lambda using=None: connection)
        with connection.cursor() as cursor:
            cursor.execute("CREATE TABLE created (id text)")
        yield connection
        connection.close()


@pytest.fixture
def creation(sqlite, monkeypatch):
    """The view's collaborators, with what the queued task would have seen in ``dispatched``."""

    def rows():
        with sqlite.cursor() as cursor:
            return cursor.execute("SELECT count(*) FROM created").fetchone()[0]

    def insert():
        with sqlite.cursor() as cursor:
            cursor.execute("INSERT INTO created VALUES ('project-id')")

    state = SimpleNamespace(rows=rows, dispatched=[], valid=True, role=20)

    def delay(**payload):
        state.dispatched.append({"open_transaction": sqlite.in_atomic_block, "rows": rows(), **payload})

    serializer = MagicMock(validated_data={}, data={"id": "project-id", "project_lead": None}, errors={"name": ["x"]})
    serializer.is_valid.side_effect = lambda: state.valid
    serializer.save.side_effect = insert
    workspace_members = MagicMock()
    workspace_members.objects.select_for_update.return_value.filter.return_value.order_by.side_effect = lambda *_: [
        SimpleNamespace(member_id="user-id", is_active=True, role=state.role)
    ]
    for name in ("Workspace", "ProjectMember", "State", "ProjectListSerializer"):
        monkeypatch.setattr(base, name, MagicMock())
    monkeypatch.setattr(base, "WorkspaceMember", workspace_members)
    monkeypatch.setattr(base, "ProjectSerializer", lambda **_: serializer)
    monkeypatch.setattr(base, "base_host", lambda **_: "https://plane.example")
    state.activity = MagicMock()
    state.activity.delay.side_effect = delay
    monkeypatch.setattr(base, "model_activity", state.activity)

    view = base.ProjectViewSet()
    view.get_queryset = MagicMock()
    view.get_queryset.return_value.filter.return_value.first.return_value = SimpleNamespace(id="project-id")
    request = SimpleNamespace(data={"name": "New"}, user=SimpleNamespace(id="user-id"))
    # Skip only the permission decorator; @transaction.atomic is part of what is tested.
    state.create = lambda: base.ProjectViewSet.create.__wrapped__(view, request, slug="acme")
    return state


@pytest.mark.unit
class TestProjectCreateActivity:
    def test_nothing_is_queued_before_the_commit(self, creation):
        with transaction.atomic():
            assert creation.create().status_code == 201
            assert creation.rows() == 1
            assert creation.dispatched == []
        assert len(creation.dispatched) == 1

    def test_commit_queues_one_activity_after_the_transaction_has_ended(self, creation):
        assert creation.create().status_code == 201
        assert creation.dispatched == [
            {
                "open_transaction": False,
                "rows": 1,
                "model_name": "project",
                "model_id": "project-id",
                "requested_data": {"name": "New"},
                "current_instance": None,
                "actor_id": "user-id",
                "slug": "acme",
                "origin": "https://plane.example",
            }
        ]

    def test_failure_while_creating_rolls_back_and_queues_nothing(self, creation, monkeypatch):
        monkeypatch.setattr(base.State.objects, "bulk_create", MagicMock(side_effect=RuntimeError("states failed")))
        with pytest.raises(RuntimeError, match="states failed"):
            creation.create()
        assert creation.rows() == 0
        assert creation.dispatched == []

    def test_later_rollback_of_a_finished_creation_queues_nothing(self, creation):
        with pytest.raises(RuntimeError, match="later"), transaction.atomic():
            assert creation.create().status_code == 201
            raise RuntimeError("later")
        assert creation.rows() == 0
        assert creation.dispatched == []

    @pytest.mark.parametrize(("change", "code"), [({"valid": False}, 400), ({"role": 5}, 403)])
    def test_refused_request_queues_nothing(self, creation, change, code):
        vars(creation).update(change)
        assert creation.create().status_code == code
        assert creation.rows() == 0
        assert creation.dispatched == []

    def test_broker_failure_does_not_undo_or_fail_the_creation(self, creation):
        creation.activity.delay.side_effect = ConnectionError("broker down")
        assert creation.create().status_code == 201
        assert creation.rows() == 1
        creation.activity.delay.assert_called_once()
