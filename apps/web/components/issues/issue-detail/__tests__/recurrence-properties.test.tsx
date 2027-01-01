/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { act, render, screen } from "@testing-library/react";
import { observable, runInAction } from "mobx";
import { expect, it, vi } from "vitest";
import type { TIssue } from "@plane/types";
import { IssueRecurrenceProperties } from "../recurrence-properties";

it("shows cleared recurrence and restores it on rollback without reopening the sidebar", () => {
  const schedule = { target_date: "2027-01-03", recurrence_pattern: "monthly", recurrence_max_occurrences: 3 };
  const issue = observable({ ...schedule }) as TIssue;
  const updateIssue = vi.fn();
  render(<IssueRecurrenceProperties issue={issue} disabled={false} updateIssue={updateIssue} />);

  expect(screen.getByText("Monthly")).toBeInTheDocument();
  expect(screen.getByRole("spinbutton")).toHaveValue(3);

  act(() => {
    runInAction(() => {
      issue.target_date = null;
      issue.recurrence_pattern = null;
      issue.recurrence_max_occurrences = null;
    });
  });

  expect(screen.queryByText("Monthly")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "None" })).toBeDisabled();
  expect(screen.getByRole("spinbutton")).toBeDisabled();
  expect(screen.getByRole("spinbutton")).toHaveValue(null);

  act(() => {
    runInAction(() => Object.assign(issue, schedule));
  });
  expect(screen.getByText("Monthly")).toBeInTheDocument();
  expect(screen.getByRole("spinbutton")).toBeEnabled();
  expect(screen.getByRole("spinbutton")).toHaveValue(3);
  expect(updateIssue).not.toHaveBeenCalled();
});
