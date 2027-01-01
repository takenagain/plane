/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it, vi } from "vitest";
import type { TIssue } from "@plane/types";
import { IssueStore } from "../../issue.store";
import type { IProjectIssuesFilter } from "../../project/filter.store";
import { ProjectIssues } from "../../project/issue.store";
import type { IIssueRootStore } from "../../root.store";

vi.mock("@/lib/store-context", () => ({ store: {}, rootStore: {} }));
vi.mock("@/services/issue", () => ({
  IssueService: class {
    patchIssue = vi.fn();
  },
  IssueArchiveService: vi.fn(),
}));
vi.mock("@/services/cycle.service", () => ({ CycleService: vi.fn() }));
vi.mock("@/services/module.service", () => ({ ModuleService: vi.fn() }));

function setup(overrides: Partial<TIssue> = {}) {
  const issues = new IssueStore();
  const original = {
    id: "item",
    start_date: "2027-01-01",
    target_date: "2027-01-03",
    recurrence_pattern: "monthly",
    recurrence_max_occurrences: 3,
    recurrence_next_run_at: "2027-02-03T00:00:00Z",
    recurrence_generated_count: 1,
    recurrence_last_run_at: "2026-12-03T00:00:00Z",
    state_id: "todo",
    ...overrides,
  } as TIssue;
  issues.issuesMap.item = original;
  const store = new ProjectIssues({ issues, rootStore: {} } as unknown as IIssueRootStore, {} as IProjectIssuesFilter);
  vi.spyOn(store, "fetchParentStats").mockResolvedValue(undefined);
  const patch = vi.mocked(store.issueService.patchIssue);
  return { store, patch, original, issue: issues.issuesMap.item };
}

describe("clearing a recurring work item due date", () => {
  it.each([null, 3])("clears the schedule in one patch with limit %s", async (limit) => {
    const { store, patch, original, issue } = setup({ recurrence_max_occurrences: limit });
    const input = Object.freeze({ target_date: null });
    const cleared = { target_date: null, recurrence_pattern: null, recurrence_max_occurrences: null };

    const update = store.updateIssue("workspace", "project", "item", input);

    expect(patch).toHaveBeenCalledExactlyOnceWith("workspace", "project", "item", cleared);
    expect(issue).toMatchObject({ ...original, ...cleared, recurrence_next_run_at: null });
    await update;
    expect(issue).toMatchObject({ ...original, ...cleared, recurrence_next_run_at: null });
  });

  it("restores the date and schedule when the update fails", async () => {
    const { store, patch, original, issue } = setup();
    patch.mockRejectedValueOnce(new Error("forbidden"));

    const update = store.updateIssue("workspace", "project", "item", { target_date: null });

    await expect(update).rejects.toThrow("forbidden");
    expect(issue).toMatchObject(original);
  });

  it.each([{ target_date: "2027-01-04" }, { start_date: null }, { priority: "high" }] as const)(
    "preserves recurrence on %o",
    async (input) => {
      const { store, patch, original, issue } = setup();
      await store.updateIssue("workspace", "project", "item", input);
      expect(patch).toHaveBeenCalledExactlyOnceWith("workspace", "project", "item", input);
      expect(issue).toMatchObject({ ...original, ...input });
    }
  );

  it("retains other changes when clearing a date range", async () => {
    const { store, patch, issue } = setup({ recurrence_pattern: "weekly" });
    const dates = { start_date: null, target_date: null };
    await store.updateIssue("workspace", "project", "item", dates);
    const cleared = { ...dates, recurrence_pattern: null, recurrence_max_occurrences: null };
    expect(patch).toHaveBeenCalledExactlyOnceWith("workspace", "project", "item", cleared);
    expect(issue).toMatchObject({ ...cleared, recurrence_next_run_at: null });
  });

  it("leaves local-only date updates to their own sync operation", async () => {
    const { store, patch, original, issue } = setup();
    await store.issueUpdate("workspace", "project", "item", { target_date: null }, false);
    expect(patch).not.toHaveBeenCalled();
    expect(issue).toMatchObject({ ...original, target_date: null });
  });

  it("keeps ordinary due date clears date-only", async () => {
    const { store, patch } = setup({
      recurrence_pattern: null,
      recurrence_max_occurrences: null,
      recurrence_next_run_at: null,
    });
    await store.updateIssue("workspace", "project", "item", { target_date: null });
    expect(patch).toHaveBeenCalledExactlyOnceWith("workspace", "project", "item", { target_date: null });
  });
});
