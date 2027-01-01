/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import { readCurrentWorkDragSource } from "../current-work.dnd";

const issueId = "240a5a6a-7a7a-4e4e-9b9b-123456789abc";
const entryId = "240a5a6a-7a7a-4e4e-9b9b-123456789abd";

describe("readCurrentWorkDragSource", () => {
  it("accepts a same workspace work item marker", () => {
    expect(
      readCurrentWorkDragSource({ currentWorkSource: { kind: "work_item", issueId, workspaceSlug: "acme" } }, "acme")
    ).toEqual({ kind: "work_item", issueId, workspaceSlug: "acme" });
  });

  it("accepts reorder only for the mounted list instance", () => {
    const payload = { currentWorkSource: { kind: "entry", entryId, workspaceSlug: "acme", listInstanceId: "list-a" } };
    expect(readCurrentWorkDragSource(payload, "acme", "list-a")).toEqual({
      kind: "entry",
      entryId,
      workspaceSlug: "acme",
      listInstanceId: "list-a",
    });
    expect(readCurrentWorkDragSource(payload, "acme", "list-b")).toBeUndefined();
  });

  it.each([
    undefined,
    { currentWorkSource: { kind: "project", issueId, workspaceSlug: "acme" } },
    { currentWorkSource: { kind: "work_item", issueId: "not-a-uuid", workspaceSlug: "acme" } },
    { currentWorkSource: { kind: "work_item", issueId, workspaceSlug: "other" } },
    { text: "https://example.com" },
  ])("rejects malformed or external payloads %#", (payload) => {
    expect(readCurrentWorkDragSource(payload as Record<string, unknown> | undefined, "acme", "list-a")).toBeUndefined();
  });
});
