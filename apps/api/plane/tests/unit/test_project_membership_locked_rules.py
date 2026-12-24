# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Membership permission rules decided on locked rows; standalone unittest, no Django/DB imports.

Adding project members and accepting a project invitation each combine two guarantees: the role rules
(integer roles, one entry per member, no change to an equal or higher role, a returning member gets the
invitation's role) and the lock order of these endpoints (workspace, project, project members, workspace members).
The real method bodies run here against in-memory rows. A row can differ between a plain read and a locked
read, as it does when another request commits while this one waits, so a rule that reads an unlocked row fails.

These tests do not replace the PostgreSQL contract tests: they cannot show that a lock really blocks.
"""

import ast
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
import unittest
import uuid


VIEWS = Path(__file__).resolve().parents[2] / "app/views/project"
ADMIN, MEMBER, GUEST = 20, 15, 5
ACTOR, TARGET, OTHER = (str(uuid.UUID(int=n)) for n in (0xA1, 0xB2, 0xC3))


class Row(SimpleNamespace):
    def save(self, update_fields=None):
        self.table.log.append(("write", self.table.name))
        self.saved = update_fields


class Values(list):
    def first(self):
        return self[0] if self else None


class Query:
    def __init__(self, table, locked=False, conditions=(), strength=None):
        self.table, self.locked, self.conditions, self.strength = table, locked, conditions, strength

    def _next(self, **changes):
        kept = {"locked": self.locked, "conditions": self.conditions, "strength": self.strength}
        return Query(self.table, **{**kept, **changes})

    def select_for_update(self, of=(), no_key=False):
        return self._next(locked=True, strength="no key update" if no_key else "update")

    def filter(self, **conditions):
        return self._next(conditions=(*self.conditions, *conditions.items()))

    def only(self, *fields):
        return self

    order_by = values = only

    def annotate(self, **fields):
        return []

    def _matches(self, row):
        for key, wanted in self.conditions:
            if key == "workspace__slug":
                continue
            if key.endswith("__in"):
                field = key.removesuffix("__in")
                if str(getattr(row, "id" if field == "pk" else field)) not in {str(value) for value in wanted}:
                    return False
                continue
            if key == "member":
                key, wanted = "member_id", wanted.id
            if str(getattr(row, "id" if key == "pk" else key)) != str(wanted):
                return False
        return True

    def __iter__(self):
        self.table.log.append(("lock" if self.locked else "read", self.table.name))
        if self.locked:
            self.table.strengths.add(self.strength)
        rows = self.table.rows if self.locked or self.table.stale is None else self.table.stale
        return iter([row for row in rows if self._matches(row)])

    def first(self):
        return next(iter(self), None)

    def exists(self):
        return self.first() is not None

    def values_list(self, field, flat):
        return Values(getattr(row, field) for row in self)

    def get(self, **conditions):
        row = self.filter(**conditions).first()
        if row is None:
            raise LookupError(self.table.name)
        return row


class Table:
    """A model class with an `objects` manager over plain rows. `stale` is what an unlocked read still sees."""

    def __init__(self, name, log):
        self.name, self.log, self.rows, self.stale, self.strengths = name, log, [], None, set()
        self.objects = self

    def __call__(self, **fields):
        return Row(table=self, **{"id": uuid.uuid4(), "is_active": True, **fields})

    def __getattr__(self, name):
        return getattr(Query(self), name)

    def add(self, **fields):
        self.rows.append(self(**fields))
        return self.rows[-1]

    def create(self, member=None, **fields):
        self.log.append(("write", self.name))
        return self.add(**({"member_id": member.id} if member else {}), **fields)

    def bulk_update(self, rows, fields, batch_size=None):
        self.log.append(("write", self.name))

    def bulk_create(self, rows, batch_size=None, ignore_conflicts=False):
        self.log.append(("write", self.name))
        present = {str(row.member_id) for row in self.rows if hasattr(row, "member_id")}
        self.rows.extend(row for row in rows if str(getattr(row, "member_id", row.id)) not in present)


def actual_method(filename, class_name, method_name, namespace):
    """Compile one method from the shipped source, without its decorators, into the given namespace."""
    tree = ast.parse((VIEWS / filename).read_text())
    owner = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == class_name)
    method = next(node for node in owner.body if isinstance(node, ast.FunctionDef) and node.name == method_name)
    method.decorator_list = []
    exec(compile(ast.Module(body=[method], type_ignores=[]), f"actual-{method_name}", "exec"), namespace)
    return namespace[method_name]


class MembershipCase(unittest.TestCase):
    def setUp(self):
        self.log = []
        names = (
            "Workspace",
            "Project",
            "ProjectMember",
            "WorkspaceMember",
            "ProjectMemberInvite",
            "ProjectUserProperty",
            "WorkspaceMemberInvite",
        )
        self.tables = {name: Table(name, self.log) for name in names}
        self.members, self.workspace_members = self.tables["ProjectMember"], self.tables["WorkspaceMember"]
        self.tables["Workspace"].add(id="workspace")
        self.tables["Project"].add(id="project", workspace_id="workspace")
        codes = {"200_OK": 200, "201_CREATED": 201, "204_NO_CONTENT": 204, "400_BAD_REQUEST": 400}
        codes |= {"401_UNAUTHORIZED": 401, "403_FORBIDDEN": 403, "404_NOT_FOUND": 404}
        self.namespace = {
            **self.tables,
            "uuid": uuid,
            "ROLE": SimpleNamespace(
                ADMIN=SimpleNamespace(value=ADMIN),
                MEMBER=SimpleNamespace(value=MEMBER),
                GUEST=SimpleNamespace(value=GUEST),
            ),
            "Min": lambda field: field,
            "Response": lambda data=None, status=None: SimpleNamespace(data=data, status_code=status),
            "status": SimpleNamespace(**{f"HTTP_{name}": code for name, code in codes.items()}),
            "transaction": SimpleNamespace(atomic=nullcontext, on_commit=lambda callback: None),
            "timezone": SimpleNamespace(now=lambda: "now"),
            "base_host": lambda request, is_app: "host",
            "project_add_user_email": None,
            "ProjectMemberRoleSerializer": lambda rows, many: SimpleNamespace(data=[]),
        }
        self.user = SimpleNamespace(id=ACTOR, email="person@example.com", is_authenticated=True)

    def member(self, member_id, project_role=None, workspace_role=MEMBER, active=True, workspace_active=True):
        scope = {"workspace_id": "workspace", "member_id": member_id}
        if workspace_role is not None:
            self.workspace_members.add(role=workspace_role, is_active=workspace_active, **scope)
        if project_role is not None:
            self.members.add(role=project_role, project_id="project", is_active=active, **scope)

    def row(self, table, member_id):
        return next((row for row in table.rows if row.member_id == member_id), None)

    def assert_nothing_written(self):
        self.assertEqual([entry for entry in self.log if entry[0] == "write"], [])

    def assert_lock_order(self, *names):
        self.assertEqual([name for kind, name in self.log if kind == "lock"], list(names))
        # Foreign keys point at the parent rows: a stronger lock would block their checks at commit.
        for name in set(names):
            parent = name in {"Workspace", "Project"}
            self.assertEqual(self.tables[name].strengths, {"no key update" if parent else "update"}, name)


class AddProjectMembersTests(MembershipCase):
    def add(self, *members):
        create = actual_method("member.py", "ProjectMemberViewSet", "create", self.namespace)
        return create(None, SimpleNamespace(data={"members": list(members)}, user=self.user), "slug", "project")

    def test_role_must_be_one_of_the_three_integers(self):
        self.member(ACTOR, ADMIN)
        self.member(TARGET, workspace_role=GUEST)
        for role in ("20", 20.0, True, 7, None, [20]):
            with self.subTest(role=role):
                self.assertEqual(self.add({"member_id": TARGET, "role": role}).status_code, 400)
        self.assertIsNone(self.row(self.members, TARGET))
        self.assert_nothing_written()

    def test_member_listed_twice_is_refused_in_any_spelling(self):
        self.member(ACTOR, ADMIN)
        self.member(TARGET, workspace_role=MEMBER)
        for second in (TARGET, TARGET.upper(), TARGET.replace("-", ""), f"{{{TARGET}}}"):
            with self.subTest(second=second):
                response = self.add({"member_id": TARGET, "role": GUEST}, {"member_id": second, "role": MEMBER})
                self.assertEqual(response.status_code, 400)
        self.assert_nothing_written()

    def test_malformed_entries_are_refused(self):
        self.member(ACTOR, ADMIN)
        for entry in ("text", None, {}, {"member_id": "not-an-id", "role": GUEST}):
            with self.subTest(entry=entry):
                self.assertEqual(self.add(entry).status_code, 400)
        self.assertEqual(self.add().status_code, 400)
        self.assert_nothing_written()

    def test_equal_role_is_protected_from_a_project_admin(self):
        self.member(ACTOR, ADMIN)
        self.member(TARGET, ADMIN)
        self.member(OTHER, MEMBER)
        response = self.add({"member_id": OTHER, "role": GUEST}, {"member_id": TARGET, "role": GUEST})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.row(self.members, TARGET).role, ADMIN)
        self.assert_nothing_written()

    def test_removed_member_with_an_equal_role_can_be_added_back(self):
        # Protection of an equal role is for active members only: there is no access left to take away.
        self.member(ACTOR, ADMIN)
        self.member(TARGET, ADMIN, active=False)
        self.assertEqual(self.add({"member_id": TARGET, "role": GUEST}).status_code, 201)
        target = self.row(self.members, TARGET)
        self.assertEqual((target.role, target.is_active), (GUEST, True))

    def test_requester_demoted_in_the_project_while_waiting_is_refused(self):
        # The decorator accepted a project admin; the locked rows show an ordinary member or guest.
        self.member(TARGET, workspace_role=MEMBER)
        for role in (MEMBER, GUEST):
            with self.subTest(role=role):
                self.member(ACTOR, role)
                self.assertEqual(self.add({"member_id": TARGET, "role": GUEST}).status_code, 403)
                for table in (self.members, self.workspace_members):
                    table.rows = [row for row in table.rows if row.member_id != ACTOR]
        self.assertIsNone(self.row(self.members, TARGET))
        self.assert_nothing_written()

    def test_workspace_admin_may_change_an_equal_role(self):
        self.member(ACTOR, ADMIN, workspace_role=ADMIN)
        self.member(TARGET, ADMIN)
        self.assertEqual(self.add({"member_id": TARGET, "role": GUEST}).status_code, 201)
        self.assertEqual(self.row(self.members, TARGET).role, GUEST)

    def test_role_rules_use_the_locked_rows(self):
        # The requester was a workspace admin when the request arrived and lost that role while it waited.
        self.member(ACTOR, ADMIN, workspace_role=ADMIN)
        self.member(TARGET, ADMIN)
        self.workspace_members.stale = [Row(**vars(row)) for row in self.workspace_members.rows]
        self.row(self.workspace_members, ACTOR).role = MEMBER
        self.assertEqual(self.add({"member_id": TARGET, "role": GUEST}).status_code, 400)
        self.assertEqual(self.row(self.members, TARGET).role, ADMIN)
        self.assert_nothing_written()

    def test_requester_removed_while_waiting_is_refused(self):
        self.member(TARGET, workspace_role=MEMBER)
        for state in ({"active": False}, {"workspace_active": False}):
            with self.subTest(state=state):
                self.member(ACTOR, ADMIN, **state)
                self.assertEqual(self.add({"member_id": TARGET, "role": MEMBER}).status_code, 403)
                for table in (self.members, self.workspace_members):
                    table.rows = [row for row in table.rows if row.member_id != ACTOR]
        self.assert_nothing_written()

    def test_workspace_role_limits_the_project_role(self):
        self.member(ACTOR, ADMIN)
        self.member(TARGET, workspace_role=GUEST)
        self.member(OTHER, workspace_role=ADMIN)
        removed = str(uuid.UUID(int=8))
        self.member(removed, workspace_role=MEMBER, workspace_active=False)
        self.assertEqual(self.add({"member_id": TARGET, "role": ADMIN}).status_code, 400)
        self.assertEqual(self.add({"member_id": OTHER, "role": GUEST}).status_code, 400)
        self.assertEqual(self.add({"member_id": str(uuid.UUID(int=9)), "role": GUEST}).status_code, 404)
        self.assertEqual(self.add({"member_id": removed, "role": GUEST}).status_code, 404)
        self.assert_nothing_written()

    def test_valid_members_are_added_with_their_own_roles_after_the_locks(self):
        self.member(ACTOR, ADMIN)
        self.member(TARGET, workspace_role=MEMBER)
        self.member(OTHER, GUEST, active=False)
        response = self.add({"member_id": TARGET.upper()}, {"member_id": OTHER, "role": MEMBER})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(self.row(self.members, TARGET).role, GUEST)
        returned = self.row(self.members, OTHER)
        self.assertEqual((returned.role, returned.is_active), (MEMBER, True))
        self.assert_lock_order("Project", "ProjectMember", "WorkspaceMember")
        first_write = next(index for index, entry in enumerate(self.log) if entry[0] == "write")
        self.assertNotIn("lock", [kind for kind, _ in self.log[first_write:]])


class AcceptProjectInvitationTests(MembershipCase):
    def accept(self, role, token="token", locked_token="token", responded_at=None, accepted=True):
        invites = self.tables["ProjectMemberInvite"]
        scope = {"project_id": "project", "workspace_id": "workspace", "email": self.user.email}
        invites.rows = [invites(id="invite", role=role, token=locked_token, responded_at=responded_at, **scope)]
        invites.stale = [invites(id="invite", role=role, token=token, responded_at=None, **scope)]
        post = actual_method("invite.py", "ProjectJoinEndpoint", "post", self.namespace)
        request = SimpleNamespace(data={"token": token, "accepted": accepted}, user=self.user)
        return post(None, request, "slug", "project", "invite")

    def workspace_state(self):
        row = self.row(self.workspace_members, ACTOR)
        return row.role, row.is_active

    def test_returning_member_gets_the_invitation_role_capped_at_member(self):
        for old, invited, expected in ((ADMIN, GUEST, GUEST), (ADMIN, ADMIN, MEMBER), (GUEST, MEMBER, MEMBER)):
            with self.subTest(old=old, invited=invited):
                self.members.rows, self.workspace_members.rows = [], []
                self.member(ACTOR, ADMIN, workspace_role=old, active=False, workspace_active=False)
                self.assertEqual(self.accept(invited).status_code, 200)
                self.assertEqual(self.workspace_state(), (expected, True))
                self.assertIn("role", self.row(self.workspace_members, ACTOR).saved)
                self.assertEqual(self.row(self.members, ACTOR).role, invited)

    def test_active_member_keeps_the_workspace_role(self):
        for role in (ADMIN, MEMBER, GUEST):
            with self.subTest(role=role):
                self.members.rows, self.workspace_members.rows = [], []
                self.log.clear()
                self.member(ACTOR, workspace_role=role)
                self.assertEqual(self.accept(GUEST).status_code, 200)
                self.assertEqual(self.workspace_state(), (role, True))
                self.assertNotIn(("write", "WorkspaceMember"), self.log)

    def test_new_person_joins_the_workspace_capped_at_member(self):
        self.assertEqual(self.accept(ADMIN).status_code, 200)
        self.assertEqual(self.workspace_state(), (MEMBER, True))

    def test_locks_follow_the_shared_order_with_the_workspace_member_last(self):
        self.member(ACTOR, workspace_role=MEMBER)
        self.accept(MEMBER)
        self.assert_lock_order("Workspace", "Project", "ProjectMemberInvite", "ProjectMember", "WorkspaceMember")

    def test_invitation_answered_while_waiting_is_not_applied_again(self):
        # The first read still saw an open invitation; the locked row was answered by another request.
        self.member(ACTOR, workspace_role=MEMBER, workspace_active=False)
        self.assertEqual(self.accept(ADMIN, responded_at="earlier").status_code, 400)
        self.assertEqual(self.workspace_state(), (MEMBER, False))
        self.assertIsNone(self.row(self.members, ACTOR))
        self.assert_nothing_written()

    def test_accepted_must_be_a_real_boolean(self):
        for accepted in ("false", "true", 1, 0, None, [], {}):
            with self.subTest(accepted=accepted):
                self.assertEqual(self.accept(MEMBER, accepted=accepted).status_code, 400)
        self.assertEqual(self.members.rows + self.workspace_members.rows, [])
        self.assert_nothing_written()

    def test_invitation_replaced_while_waiting_is_refused(self):
        self.assertEqual(self.accept(ADMIN, locked_token="replaced").status_code, 403)
        self.assert_nothing_written()


class AcceptWorkspaceInvitationsByEmailTests(MembershipCase):
    def test_answered_invitation_is_skipped_and_still_answers_204(self):
        # It was still open at the first read and had been answered once this request held the row.
        invites = self.tables["WorkspaceMemberInvite"]
        row = {"id": "invite", "workspace_id": "workspace", "email": self.user.email, "role": ADMIN}
        invites.rows, invites.stale = [invites(responded_at="earlier", **row)], [invites(responded_at=None, **row)]
        self.namespace["can_claim_invites_by_email"] = lambda user: True
        create = actual_method("../workspace/invite.py", "UserWorkspaceInvitationsViewSet", "create", self.namespace)
        response = create(None, SimpleNamespace(data={"invitations": ["invite"]}, user=self.user))
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.workspace_members.rows, [])
        self.assert_nothing_written()
        self.assertEqual([name for kind, name in self.log if kind == "lock"], ["WorkspaceMemberInvite"])


if __name__ == "__main__":
    unittest.main()
