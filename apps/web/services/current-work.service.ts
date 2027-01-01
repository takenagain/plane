/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { API_BASE_URL } from "@plane/constants";
import { APIService } from "@/services/api.service";

export type TCurrentWorkIssue = { id: string; title: string; identifier: string; project_id: string };
export type TCurrentWorkEntry =
  | { id: string; kind: "text"; text: string }
  | { id: string; kind: "work_item"; unavailable: true }
  | { id: string; kind: "work_item"; issue: TCurrentWorkIssue };
export type TCurrentWorkRevision = string;
export type TCurrentWorkSnapshot = { revision: TCurrentWorkRevision; entries: TCurrentWorkEntry[] };
export type TCurrentWorkCreateInput =
  | { kind: "text"; text: string; request_id: string; expected_revision: string }
  | { kind: "work_item"; issue_id: string; request_id: string; expected_revision: string };

export class CurrentWorkService extends APIService {
  constructor() {
    super(API_BASE_URL);
  }

  async getList(slug: string, signal?: AbortSignal): Promise<TCurrentWorkSnapshot> {
    return (await this.get(`/api/workspaces/${slug}/current-work/`, {}, { signal })).data;
  }

  async search(slug: string, query: string, signal?: AbortSignal): Promise<TCurrentWorkIssue[]> {
    return (await this.post(`/api/workspaces/${slug}/current-work/search/`, { query }, { signal })).data;
  }

  async createEntry(slug: string, data: TCurrentWorkCreateInput): Promise<TCurrentWorkSnapshot> {
    return (await this.post(`/api/workspaces/${slug}/current-work/entries/`, data)).data;
  }

  async reorder(slug: string, entryIds: string[], revision: string): Promise<TCurrentWorkSnapshot> {
    return (
      await this.patch(`/api/workspaces/${slug}/current-work/order/`, {
        entry_ids: entryIds,
        expected_revision: revision,
      })
    ).data;
  }

  async removeEntry(slug: string, entryId: string, revision: string): Promise<TCurrentWorkSnapshot> {
    return (
      await this.delete(`/api/workspaces/${slug}/current-work/entries/${entryId}/`, undefined, {
        headers: { "X-Current-Work-Revision": revision },
      })
    ).data;
  }
}
