# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.conf import settings
from django.db import models
from django.db.models import Q

from .base import BaseModel


class CurrentWorkList(BaseModel):
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="current_work_lists")
    workspace = models.ForeignKey("db.Workspace", on_delete=models.CASCADE, related_name="current_work_lists")
    revision = models.PositiveBigIntegerField(default=0)

    class Meta:
        db_table = "current_work_lists"
        constraints = [
            models.UniqueConstraint(fields=("owner", "workspace"), name="current_work_list_owner_workspace_uniq"),
            models.CheckConstraint(condition=Q(revision__gte=0), name="current_work_list_revision_nonnegative"),
        ]


class CurrentWorkEntry(BaseModel):
    WORK_ITEM = "work_item"
    TEXT = "text"
    KIND_CHOICES = ((WORK_ITEM, "Work item"), (TEXT, "Text"))

    list = models.ForeignKey(CurrentWorkList, on_delete=models.CASCADE, related_name="entries")
    kind = models.CharField(max_length=16, choices=KIND_CHOICES)
    issue = models.ForeignKey(
        "db.Issue", on_delete=models.SET_NULL, null=True, blank=True, related_name="current_work_entries"
    )
    text = models.CharField(max_length=160, null=True, blank=True)
    position = models.PositiveIntegerField()
    request_id = models.UUIDField()

    class Meta:
        db_table = "current_work_entries"
        ordering = ("position", "id")
        constraints = [
            models.UniqueConstraint(
                fields=("list", "position"),
                name="current_work_entry_list_position_uniq",
                deferrable=models.Deferrable.DEFERRED,
            ),
            models.UniqueConstraint(fields=("list", "request_id"), name="current_work_entry_list_request_uniq"),
            models.UniqueConstraint(
                fields=("list", "issue"),
                condition=Q(issue__isnull=False),
                name="current_work_entry_list_issue_uniq",
            ),
            models.CheckConstraint(condition=Q(position__gte=0), name="current_work_entry_position_nonnegative"),
            models.CheckConstraint(
                condition=(Q(kind="text", issue__isnull=True, text__isnull=False) & ~Q(text=""))
                | Q(kind="work_item", text__isnull=True),
                name="current_work_entry_kind_shape",
            ),
        ]
