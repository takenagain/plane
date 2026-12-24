# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from uuid import uuid4

import pytest
from django.db import IntegrityError, transaction

from plane.bgtasks.deletion_task import soft_delete_related_objects
from plane.db.models import CurrentWorkEntry, CurrentWorkList, Issue, Project, ProjectMember


@pytest.mark.contract
class TestCurrentWorkModels:
    @pytest.mark.django_db
    def test_list_and_entry_constraints_are_enforced(self, workspace, create_user):
        work_list = CurrentWorkList.objects.create(owner=create_user, workspace=workspace)

        with pytest.raises(IntegrityError):
            with transaction.atomic():
                CurrentWorkList.objects.create(owner=create_user, workspace=workspace)

        with pytest.raises(IntegrityError):
            with transaction.atomic():
                CurrentWorkEntry.objects.create(
                    list=work_list,
                    kind=CurrentWorkEntry.TEXT,
                    text="",
                    position=0,
                    request_id=uuid4(),
                )

    @pytest.mark.django_db
    def test_issue_soft_delete_detaches_source_and_keeps_entry(self, workspace, create_user):
        project = Project.objects.create(name="Current Work", identifier="CW", workspace=workspace)
        ProjectMember.objects.create(project=project, member=create_user, role=20)
        issue = Issue.objects.create(name="Keep entry", project=project, workspace=workspace)
        work_list = CurrentWorkList.objects.create(owner=create_user, workspace=workspace)
        entry = CurrentWorkEntry.objects.create(
            list=work_list,
            kind=CurrentWorkEntry.WORK_ITEM,
            issue=issue,
            position=0,
            request_id=uuid4(),
        )

        issue.delete()
        soft_delete_related_objects.run("db", "issue", issue.id)

        entry.refresh_from_db()
        assert entry.issue_id is None
        assert entry.deleted_at is None
