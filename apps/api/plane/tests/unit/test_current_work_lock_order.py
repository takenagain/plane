# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Static lock-protocol regression; standalone unittest, no Django/DB imports."""

import ast
from pathlib import Path
import unittest


PLANE = Path(__file__).resolve().parents[2]
WRITERS = {
    "api/views/member.py": 1,
    "api/views/project.py": 1,
    "app/views/project/base.py": 1,
    "app/views/project/member.py": 2,
    "app/views/workspace/member.py": 3,
    "app/views/workspace/invite.py": 1,
}


# Rows other tables reference. A foreign-key check takes FOR KEY SHARE on them at commit, so FOR UPDATE would block
# every new child row; test_current_work_lock_strength.py checks this split against the real models.
PARENT_ROWS = {"CurrentWorkList", "Issue", "Workspace", "Project"}
UNREFERENCED_ROWS = {"WorkspaceMemberInvite", "ProjectMemberInvite", "ProjectMember", "WorkspaceMember"}
# The order in which the endpoints below take these locks, first to last. No endpoint takes all of them, and this
# says nothing about code that is not listed in LOCKING.
RANK = {
    "CurrentWorkList": 0,
    "WorkspaceMemberInvite": 0,
    "Issue": 1,
    "Workspace": 2,
    "Project": 3,
    "ProjectMemberInvite": 4,
    "ProjectMember": 5,
    "WorkspaceMember": 6,
}
# Function or method -> locks in source order, with the locking helpers it calls filled in.
LOCKING = {
    "api/views/member.py": {"_lock_project_member_write_rows": "Project ProjectMember WorkspaceMember"},
    "api/views/project.py": {"post": "Workspace WorkspaceMember"},
    "app/views/project/base.py": {"create": "Workspace WorkspaceMember"},
    "app/views/project/invite.py": {
        "create": "Workspace Project ProjectMember WorkspaceMember",
        "post": "Workspace Project ProjectMemberInvite ProjectMember WorkspaceMember",
    },
    "app/views/project/member.py": {
        "_lock_project_membership_rows": "Project ProjectMember WorkspaceMember",
        "create": "Project ProjectMember WorkspaceMember",
        "leave": "Project ProjectMember WorkspaceMember",
    },
    "app/views/workspace/current_work.py": {
        "_lock_workspace_membership": "WorkspaceMember",
        "_lock_authorized_issues": "Issue Project ProjectMember WorkspaceMember",
        "_load_list": "CurrentWorkList",
    },
    "app/views/workspace/member.py": {
        "_lock_workspace_projects": "Workspace Project",
        "partial_update": "Workspace Project ProjectMember WorkspaceMember",
        "destroy": "Workspace Project ProjectMember WorkspaceMember",
        "leave": "Workspace Project ProjectMember WorkspaceMember",
    },
    "app/views/workspace/invite.py": {
        "post": "WorkspaceMemberInvite Workspace Project ProjectMember WorkspaceMember",
        "create": "WorkspaceMemberInvite Workspace Project ProjectMember WorkspaceMember",
    },
}


def locked_model(call):
    """The model whose rows a ``select_for_update`` call locks."""
    node = call.func.value
    while isinstance(node, (ast.Call, ast.Attribute)):
        if isinstance(node, ast.Attribute) and node.attr in {"objects", "issue_objects"}:
            return node.value.id
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr.startswith("_"):
            return {"_authorized_issues": "Issue"}[node.func.attr]
        node = node.func if isinstance(node, ast.Call) else node.value
    return {"query": "CurrentWorkList"}[node.id]


def row_locks(path):
    """Per function: ``(line, model, no_key)`` of each lock and each call to a locking helper of the same file."""
    functions = {n.name: n for n in ast.walk(ast.parse(path.read_text())) if isinstance(n, ast.FunctionDef)}
    found = {}
    for function in [n for n in ast.walk(ast.parse(path.read_text())) if isinstance(n, ast.FunctionDef)]:
        for call in [n for n in ast.walk(function) if isinstance(n, ast.Call)]:
            name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
            if name == "select_for_update":
                strength = {k.arg: ast.literal_eval(k.value) for k in call.keywords}.get("no_key", False)
                found.setdefault(function.name, []).append((call.end_lineno, locked_model(call), strength))
            elif name in {"_lock_workspace_projects", "_lock_workspace_membership"} and name in functions:
                found.setdefault(function.name, []).append((call.end_lineno, name, None))
    return {name: sorted(locks, key=lambda lock: lock[0]) for name, locks in found.items()}


def workspace_lock_orders(path):
    orders = []
    for node in ast.walk(ast.parse(path.read_text())):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        if node.func.attr != "order_by":
            continue
        chain = node.func.value
        methods = []
        while isinstance(chain, ast.Call) and isinstance(chain.func, ast.Attribute):
            methods.append(chain.func.attr)
            chain = chain.func.value
        if (
            isinstance(chain, ast.Attribute)
            and isinstance(chain.value, ast.Name)
            and chain.value.id == "WorkspaceMember"
            and "select_for_update" in methods
        ):
            orders.append((node.lineno, tuple(ast.literal_eval(arg) for arg in node.args)))
    return orders


class WorkspaceMemberOrderTests(unittest.TestCase):
    def test_shared_rows_have_one_acquisition_order(self):
        # Two admins: user UUID order is the reverse of membership-row UUID
        # order. Opposite sequences permit each writer to hold the other's next
        # row. Compare actual query ordering, not a reimplemented helper.
        rows = [
            {"workspace_id": "w", "member_id": "user-a", "id": "row-z"},
            {"workspace_id": "w", "member_id": "user-z", "id": "row-a"},
        ]
        expected = ["row-a", "row-z"]
        for name, expected_count in WRITERS.items():
            orders = workspace_lock_orders(PLANE / name)
            self.assertEqual(len(orders), expected_count, name)
            for line, fields in orders:
                with self.subTest(path=name, line=line, fields=fields):
                    acquired = sorted(rows, key=lambda row: tuple(row[field] for field in fields))
                    self.assertEqual([row["id"] for row in acquired], expected)


class RowLockTests(unittest.TestCase):
    def test_parent_rows_are_locked_without_blocking_foreign_key_checks(self):
        for name in LOCKING:
            for function, locks in row_locks(PLANE / name).items():
                for line, model, no_key in locks:
                    if no_key is None:
                        continue
                    with self.subTest(path=name, function=function, line=line, model=model):
                        self.assertIn(model, PARENT_ROWS | UNREFERENCED_ROWS)
                        self.assertEqual(no_key, model in PARENT_ROWS)

    def test_each_listed_function_takes_its_locks_in_one_direction(self):
        for name, expected in LOCKING.items():
            found = row_locks(PLANE / name)
            for function, models in expected.items():
                with self.subTest(path=name, function=function):
                    taken = []
                    for _, model, no_key in found[function]:
                        taken += expected[model].split() if no_key is None else [model]
                    self.assertEqual(taken, models.split())
                    self.assertEqual(taken, sorted(taken, key=RANK.get))

    def test_no_other_function_of_these_files_locks_rows(self):
        # Delegating functions are covered through the helper they call.
        for name, expected in LOCKING.items():
            direct = {f for f, locks in row_locks(PLANE / name).items() if any(k is not None for _, _, k in locks)}
            self.assertEqual(direct - set(expected), set(), name)


class CurrentWorkDeleteProjectionTests(unittest.TestCase):
    """Execute the endpoint and serializer AST with inert public model boundaries.

    No Django configuration, HTTP request, database or retained application state.
    Separate query instances model the real projection reload; hard deletion
    clears the original object's PK, as Django's Collector does.
    """

    def scenario(self, *, revision="7", entry="target", member=True, scope=True):
        from contextlib import nullcontext
        from types import SimpleNamespace
        from uuid import UUID
        import re

        source = ast.parse((PLANE / "app/views/workspace/current_work.py").read_text())
        base = next(n for n in source.body if isinstance(n, ast.ClassDef) and n.name == "CurrentWorkBaseEndpoint")
        endpoint = next(
            n for n in source.body if isinstance(n, ast.ClassDef) and n.name == "CurrentWorkEntryDetailEndpoint"
        )
        methods = [
            next(n for n in base.body if isinstance(n, ast.FunctionDef) and n.name == "_snapshot"),
            next(n for n in endpoint.body if isinstance(n, ast.FunctionDef) and n.name == "delete"),
        ]
        functions = [
            n for n in source.body if isinstance(n, ast.FunctionDef) and n.name in {"_revision", "_parse_uuid"}
        ]
        ids = [UUID(int=i) for i in range(1, 5)]
        events = []

        class Row:
            def __init__(self, pk, kind="text", text="public text", issue_id=None):
                self.id, self.kind, self.text, self.issue_id = pk, kind, text, issue_id
                self.position = -1

            def delete(self, *, soft):
                self_outer.assertFalse(soft)
                events.append("delete")
                self.id = None

        self_outer = self
        loaded = [Row(pk) for pk in ids]
        projected = [
            Row(ids[0], text="before"),
            Row(ids[1], text="target"),
            Row(ids[2], "work_item", issue_id=UUID(int=20)),
            Row(ids[3], "work_item", issue_id=UUID(int=21)),
        ]
        self.assertTrue(all(a is not b for a, b in zip(loaded, projected)))
        updated = []
        namespace = {
            "UUID": UUID,
            "re": re,
            "UUID_PATTERN": re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"),
            "transaction": SimpleNamespace(
                atomic=nullcontext, set_rollback=lambda flag: events.append(("rollback", flag))
            ),
            "status": SimpleNamespace(HTTP_403_FORBIDDEN=403, HTTP_404_NOT_FOUND=404, HTTP_409_CONFLICT=409),
            "Response": lambda data: SimpleNamespace(data=data, status_code=200),
            "CurrentWorkEntry": SimpleNamespace(
                TEXT="text",
                objects=SimpleNamespace(
                    bulk_update=lambda rows, fields: updated.extend((row.id, row.position) for row in rows)
                ),
            ),
        }
        cls = ast.ClassDef(name="ActualEndpoint", bases=[], keywords=[], body=methods, decorator_list=[])
        module = ast.fix_missing_locations(ast.Module(body=[*functions, cls], type_ignores=[]))
        exec(compile(module, "actual-current-work-delete", "exec"), namespace)
        view = namespace["ActualEndpoint"]()
        work_list = SimpleNamespace(revision=7, save=lambda **kw: events.append(("save", kw)))
        view._scope = lambda: object() if scope else None
        view._load_list = lambda workspace, lock: work_list
        view._list_rows = lambda _: loaded
        issue = SimpleNamespace(
            id=UUID(int=20),
            name="Public linked item",
            project_id=UUID(int=30),
            project=SimpleNamespace(identifier="PUB"),
            sequence_id=3,
        )

        def projection(*_):
            events.append("locked-projection")
            return projected, {str(issue.id): issue}, object() if member else None

        view._lock_list_projection = projection
        view._error = lambda message, code, *extra: SimpleNamespace(status_code=code, data={"error": message})
        view._bad_payload = lambda: SimpleNamespace(status_code=400, data={})
        request = SimpleNamespace(headers={"X-Current-Work-Revision": revision})
        target = str(ids[1]) if entry == "target" else entry
        result = view.delete(request, "public-workspace", target)
        return result, loaded, projected, work_list, events, updated, ids

    def test_delete_response_excludes_immutable_uuid_after_distinct_projection_reload(self):
        result, loaded, projected, work_list, events, updated, ids = self.scenario()
        self.assertIsNone(loaded[1].id)
        self.assertEqual(projected[1].id, ids[1])
        self.assertEqual(result.status_code, 200)
        self.assertEqual(
            result.data,
            {
                "revision": "8",
                "entries": [
                    {"id": str(ids[0]), "kind": "text", "text": "before"},
                    {
                        "id": str(ids[2]),
                        "kind": "work_item",
                        "issue": {
                            "id": str(__import__("uuid").UUID(int=20)),
                            "title": "Public linked item",
                            "identifier": "PUB-3",
                            "project_id": str(__import__("uuid").UUID(int=30)),
                        },
                    },
                    {"id": str(ids[3]), "kind": "work_item", "unavailable": True},
                ],
            },
        )
        self.assertEqual(updated, [(ids[0], 0), (ids[2], 1), (ids[3], 2)])
        self.assertEqual(work_list.revision, 8)
        self.assertLess(events.index("locked-projection"), events.index("delete"))
        self.assertEqual(events.count("delete"), 1)

    def test_refused_revision_identity_or_membership_never_deletes_or_saves(self):
        for kwargs, code in [
            ({"revision": "6"}, 409),
            ({"revision": "bad"}, 400),
            ({"entry": "bad"}, 400),
            ({"member": False}, 403),
            ({"scope": False}, 403),
        ]:
            with self.subTest(kwargs=kwargs):
                result, loaded, _, work_list, events, updated, _ = self.scenario(**kwargs)
                self.assertEqual(result.status_code, code)
                self.assertTrue(all(row.id is not None for row in loaded))
                self.assertNotIn("delete", events)
                self.assertFalse(any(isinstance(e, tuple) and e[0] == "save" for e in events))
                self.assertEqual(updated, [])
                self.assertEqual(work_list.revision, 7)


if __name__ == "__main__":
    unittest.main()
