/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TCurrentWorkDragSource =
  | { kind: "work_item"; issueId: string; workspaceSlug: string }
  | { kind: "entry"; entryId: string; workspaceSlug: string; listInstanceId: string };

export function isCurrentWorkEntrySource(data: Record<string, unknown> | undefined): boolean {
  const value = data?.currentWorkSource;
  return !!value && typeof value === "object" && (value as Record<string, unknown>).kind === "entry";
}

export function readCurrentWorkDragSource(
  data: Record<string, unknown> | undefined,
  workspaceSlug: string,
  listInstanceId?: string
): TCurrentWorkDragSource | undefined {
  const value = data?.currentWorkSource;
  if (!value || typeof value !== "object") return undefined;
  const marker = value as Record<string, unknown>;
  if (marker.workspaceSlug !== workspaceSlug) return undefined;
  if (marker.kind === "work_item" && typeof marker.issueId === "string" && UUID_PATTERN.test(marker.issueId)) {
    return { kind: "work_item", issueId: marker.issueId, workspaceSlug };
  }
  if (
    marker.kind === "entry" &&
    typeof marker.entryId === "string" &&
    UUID_PATTERN.test(marker.entryId) &&
    typeof marker.listInstanceId === "string" &&
    marker.listInstanceId === listInstanceId
  ) {
    return { kind: "entry", entryId: marker.entryId, workspaceSlug, listInstanceId: marker.listInstanceId };
  }
  return undefined;
}
