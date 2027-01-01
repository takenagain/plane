# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Where the PostgreSQL lock tests stop a request, and the time limits of their connections.

``test_current_work_locks_app.py`` stops a request after its lock on one table. These tests run its scene, its thread
and the real endpoints on a temporary SQLite file. Django renders the row locks as it does for PostgreSQL. They are
recorded and then removed, because SQLite has none. So this shows which statement a request stops after, not that
PostgreSQL blocks, times out or reports a deadlock.
"""

import re
import sqlite3
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import UUID, uuid4

import pytest
from django.apps import apps
from django.db import connection, connections
from django.db.backends.sqlite3.base import SQLiteCursorWrapper
from django.db.backends.sqlite3.features import DatabaseFeatures
from django.db.utils import OperationalError

from plane.app.views.workspace.current_work import CurrentWorkBaseEndpoint
from plane.db.models import CurrentWorkEntry, CurrentWorkList, User, Workspace, WorkspaceMember
from plane.tests.contract.app import test_current_work_locks_app as lock_tests
from plane.tests.contract.app.test_current_work_locks_app import (
    ADMIN,
    CURRENT_WORK_LOCKS,
    Rival,
    Scene,
    UnsupportedLock,
    locked_table,
    rivals,
    start_and_pause,
    with_for_update,
)

pytestmark = pytest.mark.unit

REMOVAL_LOCKS = ["workspaces", "projects", "project_members", "workspace_members"]


class FileConnection(sqlite3.Connection):
    info = SimpleNamespace(backend_pid=1)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.create_function("pg_advisory_xact_lock", 1, lambda key: None)


@pytest.fixture
def sqlite(tmp_path, monkeypatch, django_db_blocker):
    """A temporary SQLite file as the default database of every thread, with the SET statements each connection got."""
    options = {"factory": FileConnection}
    settings = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": tmp_path / "db", "OPTIONS": options}}
    for name in ("has_select_for_update", "has_select_for_update_of", "has_select_for_no_key_update"):
        monkeypatch.setattr(DatabaseFeatures, name, True)
    execute, limits = SQLiteCursorWrapper.execute, []

    def execute_without_locks(cursor, sql, params=None):
        if sql.startswith("SET "):
            limits.append((threading.current_thread().name, id(cursor.connection), sql))
            return cursor
        return execute(cursor, re.sub(r' FOR (NO KEY )?UPDATE( OF "\w+")?$', "", sql), params)

    monkeypatch.setattr(SQLiteCursorWrapper, "execute", execute_without_locks)
    original = connections["default"]
    monkeypatch.setitem(connections.settings, "default", connections.configure_settings(settings)["default"])
    with django_db_blocker.unblock():
        connections["default"] = connections.create_connection("default")
        try:
            yield limits
        finally:
            connection.close()
            connections["default"] = original


@pytest.fixture
def scene(sqlite, mock_celery, monkeypatch):
    # The invitation clears cached answers. That needs Redis and is not part of a lock.
    monkeypatch.setattr("plane.utils.cache.cache", MagicMock())
    with connection.cursor() as cursor:
        cursor.execute("PRAGMA foreign_keys = OFF")
    with connection.schema_editor() as editor:
        for table, model in {m._meta.db_table: m for m in apps.get_models() if m._meta.managed}.items():
            sql, params = editor.table_sql(model)
            editor.execute(re.sub(r"\[\d*\]", "", sql), params or None)
        editor.deferred_sql.clear()
    admin = User.objects.create(email="admin@example.com", username="admin")
    workspace = Workspace.objects.create(name="Acme", owner=admin, slug="acme")
    WorkspaceMember.objects.create(workspace=workspace, member=admin, role=ADMIN)
    return Scene(workspace, admin)


def stop(rival):
    with rivals(rival):
        start_and_pause(rival)
        assert rival.is_alive() and rival.result is None
    assert rival.error is None
    return rival


def create_project(scene):
    body = {"name": "New", "identifier": "NEW", "project_lead": str(scene.leaver.id)}
    return lambda: lock_tests.client_for(scene.admin).post(f"{scene.base}/projects/", body, format="json")


def read_list(scene):
    work_list = CurrentWorkList.objects.create(owner=scene.leaver, workspace=scene.workspace)
    CurrentWorkEntry.objects.create(list=work_list, kind="work_item", issue=scene.issue, position=0, request_id=uuid4())
    return lambda: lock_tests.client_for(scene.leaver).get(f"{scene.base}/current-work/")


# Request, table to stop after, locks held then, answer after going on.
REQUESTS = {
    "first entry": (lambda s: s.add_current_work(s.reader), "workspace_members", CURRENT_WORK_LOCKS, 201),
    "member addition": (lambda s: s.add_member(s.newcomer), "workspace_members", REMOVAL_LOCKS[1:], 201),
    "removal": (lambda s: s.remove(s.leaver), "workspace_members", REMOVAL_LOCKS, 204),
    "removal, workspace only": (lambda s: s.remove(s.leaver), "workspaces", REMOVAL_LOCKS[:1], 204),
    "demotion": (lambda s: s.demote(s.leaver), "workspace_members", REMOVAL_LOCKS, 200),
    "project creation": (create_project, "workspaces", REMOVAL_LOCKS[:1], 201),
    # These two run as the waiting side only, but their locks must be readable too.
    "invitation": (
        lambda s: s.accept_invitation(),
        "workspace_members",
        ["workspace_member_invites", *REMOVAL_LOCKS],
        200,
    ),
    "list read": (read_list, "workspace_members", CURRENT_WORK_LOCKS, 200),
}


class TestPause:
    @pytest.mark.parametrize("rewrite", [None, with_for_update])
    @pytest.mark.parametrize("name", REQUESTS)
    def test_request_stops_after_the_intended_lock(self, scene, name, rewrite):
        request, pause_after, held, status_code = REQUESTS[name]
        rival = stop(Rival(request(scene), pause_after=pause_after, rewrite=rewrite))
        assert rival.held == held
        assert rival.result.status_code == status_code

    def test_matching_any_from_stops_current_work_before_the_project_and_the_members(self, scene, monkeypatch):
        """The earlier rule. It took the member subquery of the work item lock for a lock on the members."""
        monkeypatch.setattr(lock_tests, "is_row_lock", lambda sql, table: f'FROM "{table}"' in sql and " UPDATE" in sql)
        rival = stop(Rival(scene.add_current_work(scene.reader), pause_after="workspace_members"))
        assert rival.held == CURRENT_WORK_LOCKS[:2]

    def test_lock_that_cannot_be_read_fails_the_test_and_names_the_statement(self, scene):
        rival = Rival(
            scene.remove(scene.leaver),
            pause_after="workspace_members",
            rewrite=lambda sql: sql.replace('OF "projects"', 'OF "projects", "workspaces"'),
        )
        with pytest.raises(AssertionError, match='cannot tell which table this locks: .* OF "projects", "workspaces"'):
            stop(rival)
        assert rival.held is None


class TestLockedTable:
    def test_postgresql_statement_of_the_work_item_lock(self, monkeypatch):
        # Rendered by the configured PostgreSQL backend, without a connection.
        monkeypatch.setattr(connection, "get_autocommit", lambda: False)
        endpoint = CurrentWorkBaseEndpoint()
        endpoint.request = SimpleNamespace(user=User(id=UUID(int=1)))
        issues = endpoint._authorized_issues(Workspace(id=UUID(int=2))).select_for_update(of=("self",), no_key=True)
        assert connection.vendor == "postgresql"
        assert 'FROM "workspace_members"' in str(issues.query)
        assert locked_table(str(issues.query)) == "issues"

    @pytest.mark.parametrize(
        ("sql", "table"),
        [
            ('SELECT 1 FROM "a" WHERE x = 1', None),
            ('SELECT 1 FROM "a" WHERE x = 1 FOR UPDATE', "a"),
            ('SELECT 1 FROM "a" ORDER BY x LIMIT 1 FOR NO KEY UPDATE SKIP LOCKED', "a"),
            ('SELECT 1 FROM "a" INNER JOIN "b" ON (y) WHERE x IN (SELECT 1 FROM "c" U0) FOR UPDATE OF "a"', "a"),
        ],
    )
    def test_supported_statements(self, sql, table):
        assert locked_table(sql) == table

    @pytest.mark.parametrize(
        "sql",
        [
            'SELECT 1 FROM "a" INNER JOIN "b" ON (y) WHERE x = 1 FOR UPDATE',
            'SELECT 1 FROM "a", "b" WHERE x = 1 FOR UPDATE',
            'SELECT 1 FROM "a" WHERE x IN (SELECT 1 FROM "b") FOR UPDATE',
            'SELECT 1 FROM "a" INNER JOIN "b" ON (y) WHERE x = 1 FOR UPDATE OF "a", "b"',
            'SELECT 1 FROM "a" INNER JOIN "b" ON (y) WHERE x = 1 FOR UPDATE OF "b"',
            'SELECT 1 FROM "a" T1 WHERE x = 1 FOR UPDATE OF "T1"',
            'SELECT 1 FROM "a" WHERE x IN (SELECT 1 FROM "b" WHERE y = 1 FOR UPDATE)',
        ],
    )
    def test_other_statements_are_refused(self, sql):
        with pytest.raises(UnsupportedLock):
            locked_table(sql)


class TestLimits:
    def test_every_connection_gets_both_limits(self, sqlite):
        def use_connection():
            with connection.cursor() as cursor:
                cursor.execute("SELECT 1")

        def use_two_connections():
            use_connection()
            connection.close()
            use_connection()

        use_connection()
        assert sqlite == []
        with lock_tests.time_limits():
            use_two_connections()
            rival = Rival(use_two_connections)
            with rivals(rival):
                rival.start()
        connection.close()
        use_connection()

        both = ["SET lock_timeout = '10s'", "SET statement_timeout = '15s'"]
        assert [sql for thread, _, sql in sqlite if thread == rival.name] == both * 2
        assert [sql for thread, _, sql in sqlite if thread != rival.name] == both * 2
        assert rival.error is None

    @pytest.mark.parametrize(
        ("code", "deadlocked", "timed_out"),
        [("40P01", True, False), ("55P03", False, True), ("57014", False, True), ("23503", False, False)],
    )
    def test_time_limit_is_never_counted_as_a_deadlock(self, code, deadlocked, timed_out):
        error = OperationalError()
        error.__cause__ = lock_tests.psycopg.errors.lookup(code)()
        rival = Rival(None)
        rival.database_errors.append(error)
        assert (rival.deadlocked, rival.timed_out) == (deadlocked, timed_out)
        if timed_out:
            with pytest.raises(AssertionError, match="reached a time limit"), rivals(rival):
                pass

    @pytest.mark.parametrize("outcome", ["passes", "fails"])
    def test_rival_that_does_not_end_fails_the_test(self, monkeypatch, django_db_blocker, outcome):
        monkeypatch.setattr(lock_tests, "LIMIT", 0.1)
        release = threading.Event()
        rival = Rival(release.wait)
        with django_db_blocker.unblock():
            try:
                with pytest.raises(pytest.fail.Exception, match="still running and may hold locks"), rivals(rival):
                    rival.start()
                    assert outcome == "passes"
                with pytest.raises(pytest.fail.Exception, match="still running"):
                    lock_tests.fail_if_a_rival_is_running()
            finally:
                release.set()
                rival.join(5)
        lock_tests.fail_if_a_rival_is_running()
