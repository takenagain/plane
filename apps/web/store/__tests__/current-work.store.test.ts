/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CurrentWorkStore } from "../current-work.store";
import type { CurrentWorkService } from "@/services/current-work.service";
import type { TCurrentWorkIssue, TCurrentWorkSnapshot } from "@/services/current-work.service";

const empty: TCurrentWorkSnapshot = { revision: "0", entries: [] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function setup() {
  const store = new CurrentWorkStore();
  const service = (store as unknown as { service: CurrentWorkService }).service;
  return { store, service };
}

afterEach(() => vi.restoreAllMocks());

describe("CurrentWorkStore", () => {
  it("clears private data when the user or workspace scope changes", () => {
    const { store } = setup();
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [] };

    store.setScope({ userId: "user-b", workspaceSlug: "acme" });

    expect(store.snapshot).toBeUndefined();
  });

  it("ignores a list response from an obsolete scope", async () => {
    const { store, service } = setup();
    const response = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "getList").mockReturnValue(response.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    const refresh = store.refresh();
    store.setScope({ userId: "user-b", workspaceSlug: "acme" });
    response.resolve({ revision: "1", entries: [{ id: "secret", kind: "text", text: "Private" }] });

    await refresh;

    expect(store.snapshot).toBeUndefined();
  });

  it("does not return search results that arrive after access is denied", async () => {
    const { store, service } = setup();
    const searchResponse = deferred<TCurrentWorkIssue[]>();
    vi.spyOn(service, "search").mockReturnValue(searchResponse.promise);
    vi.spyOn(service, "getList").mockRejectedValue({ status: 403 });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [{ id: "private", kind: "text", text: "Private note" }] };

    const search = store.search("Private", new AbortController().signal);
    await expect(store.refresh()).rejects.toMatchObject({ status: 403 });
    searchResponse.resolve([{ id: "issue-secret", title: "Private issue", identifier: "ACME-1", project_id: "p1" }]);

    await expect(search).resolves.toEqual([]);
    expect(store.snapshot).toBeUndefined();
    expect(store.accessDenied).toBe(true);
  });

  it("does not let a pre-denial mutation response replace a redacted snapshot", async () => {
    const { store, service } = setup();
    const mutationResponse = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(mutationResponse.promise);
    vi.spyOn(service, "getList").mockRejectedValue({ status: 403 });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [] };

    const add = store.addText("Must be cleared");
    await expect(store.refresh()).rejects.toMatchObject({ status: 403 });
    mutationResponse.resolve({
      revision: "4",
      entries: [{ id: "private", kind: "text", text: "Must be cleared" }],
    });

    await expect(add).rejects.toThrow("superseded");
    expect(store.snapshot).toBeUndefined();
    expect(store.accessDenied).toBe(true);
  });

  it("invalidates private scope and pending search when reconciliation GET is denied", async () => {
    const { store, service } = setup();
    const searchResponse = deferred<TCurrentWorkIssue[]>();
    vi.spyOn(service, "search").mockReturnValue(searchResponse.promise);
    vi.spyOn(service, "createEntry").mockRejectedValue(new Error("server response was lost"));
    vi.spyOn(service, "getList").mockRejectedValue({ status: 403 });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [{ id: "private", kind: "text", text: "Private note" }] };

    const search = store.search("Private", new AbortController().signal);
    await expect(store.addText("Pending private note")).rejects.toThrow("server response was lost");

    expect(store.snapshot).toBeUndefined();
    expect(store.accessDenied).toBe(true);
    searchResponse.resolve([{ id: "private-issue", title: "Private issue", identifier: "ACME-1", project_id: "p1" }]);
    await expect(search).resolves.toEqual([]);
  });

  it("does not coalesce permission revalidation with a pre-change GET or retain private data on failure", async () => {
    const { store, service } = setup();
    const preChange = deferred<TCurrentWorkSnapshot>();
    const postChange = deferred<TCurrentWorkSnapshot>();
    const getList = vi
      .spyOn(service, "getList")
      .mockReturnValueOnce(preChange.promise)
      .mockReturnValueOnce(postChange.promise);
    const privateSnapshot: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [{ id: "private", kind: "text", text: "Old private title" }],
    };
    const scope = { userId: "user-a", workspaceSlug: "acme" };
    store.setScope(scope);
    store.snapshot = privateSnapshot;

    const oldRefresh = store.refresh();
    const permissionRefresh = store.refreshAfterPermissionChange(scope, store.contextVersion);
    expect(getList).toHaveBeenCalledTimes(2);
    expect(store.snapshot).toBeUndefined();

    preChange.resolve(privateSnapshot);
    await oldRefresh;
    expect(store.snapshot).toBeUndefined();
    expect(store.isLoading).toBe(true);

    postChange.reject(new Error("permission check unavailable"));
    await expect(permissionRefresh).rejects.toThrow("permission check unavailable");
    expect(store.snapshot).toBeUndefined();
    expect(store.error).toBe(true);
    expect(store.isLoading).toBe(false);
  });

  it("invalidates a stale picker after a linked create is no longer eligible", async () => {
    const { store, service } = setup();
    vi.spyOn(service, "createEntry").mockRejectedValue({ status: 404 });
    vi.spyOn(service, "getList").mockResolvedValue({
      revision: "4",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;
    const previousContext = store.contextVersion;

    await expect(store.addWorkItem("issue-id")).rejects.toMatchObject({ status: 404 });
    await vi.waitFor(() => expect(store.isLoading).toBe(false));

    expect(store.snapshot).toEqual({
      revision: "4",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    });
    expect(store.contextVersion).toBeGreaterThan(previousContext);
    expect(store.accessDenied).toBe(false);
  });

  it("does not let a stale linked 404 replace a permission revalidation or clear a newer replay key", async () => {
    const { store, service } = setup();
    const oldCreate = deferred<TCurrentWorkSnapshot>();
    const permissionSnapshot = { revision: "4", entries: [] } satisfies TCurrentWorkSnapshot;
    const newCreate = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValueOnce(oldCreate.promise).mockReturnValueOnce(newCreate.promise);
    const getList = vi.spyOn(service, "getList").mockResolvedValue(permissionSnapshot);
    const scope = { userId: "user-a", workspaceSlug: "acme" };
    store.setScope(scope);
    store.snapshot = empty;

    const oldAdd = store.addWorkItem("issue-id");
    await store.refreshAfterPermissionChange(scope, store.contextVersion);
    const currentAdd = store.addWorkItem("issue-id");
    oldCreate.reject({ status: 404 });

    await expect(oldAdd).rejects.toMatchObject({ status: 404 });
    expect(store.isMutating).toBe(true);
    expect(store.snapshot).toEqual(permissionSnapshot);
    expect(getList).toHaveBeenCalledTimes(1);

    newCreate.resolve({
      revision: "5",
      entries: [{ id: "new-link", kind: "work_item", unavailable: true }],
    });
    await currentAdd;
    expect(store.snapshot?.revision).toBe("5");
  });

  it("keeps a stale linked 404 from invalidating a newer same-scope refresh and preserves its replay ID", async () => {
    const { store, service } = setup();
    const oldCreate = deferred<TCurrentWorkSnapshot>();
    const refreshResponse = deferred<TCurrentWorkSnapshot>();
    const reconciliationResponse = deferred<TCurrentWorkSnapshot>();
    const refreshedSnapshot = { revision: "6", entries: [] } satisfies TCurrentWorkSnapshot;
    const reconciledSnapshot = {
      revision: "7",
      entries: [{ id: "redacted-link", kind: "work_item", unavailable: true }],
    } satisfies TCurrentWorkSnapshot;
    const replaySnapshot = {
      revision: "8",
      entries: [{ id: "replayed-link", kind: "work_item", unavailable: true }],
    } satisfies TCurrentWorkSnapshot;
    const create = vi
      .spyOn(service, "createEntry")
      .mockReturnValueOnce(oldCreate.promise)
      .mockResolvedValueOnce(replaySnapshot);
    const getList = vi
      .spyOn(service, "getList")
      .mockReturnValueOnce(refreshResponse.promise)
      .mockReturnValueOnce(reconciliationResponse.promise);
    const scope = { userId: "user-a", workspaceSlug: "acme" };
    store.setScope(scope);
    store.snapshot = empty;
    const initialContext = store.contextVersion;

    const staleAdd = store.addWorkItem("issue-id");
    const newerRefresh = store.refresh();
    oldCreate.reject({ status: 404 });
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));

    expect(store.contextVersion).toBe(initialContext);
    expect(store.isLoading).toBe(true);
    expect(store.snapshot).toEqual(empty);
    expect(store.accessDenied).toBe(false);

    refreshResponse.resolve(refreshedSnapshot);
    await newerRefresh;
    expect(store.snapshot).toEqual(empty);
    expect(store.isLoading).toBe(true);

    reconciliationResponse.resolve(reconciledSnapshot);
    await expect(staleAdd).rejects.toMatchObject({ status: 404 });
    expect(store.snapshot).toEqual(reconciledSnapshot);
    expect(store.isLoading).toBe(false);
    expect(store.contextVersion).toBe(initialContext);

    await store.addWorkItem("issue-id");
    expect(create.mock.calls[1][1].request_id).toBe(create.mock.calls[0][1].request_id);
    expect(store.snapshot).toEqual(replaySnapshot);
  });

  it("revalidates search and mutation responses after project permissions refresh", async () => {
    const { store, service } = setup();
    const searchResponse = deferred<TCurrentWorkIssue[]>();
    const mutationResponse = deferred<TCurrentWorkSnapshot>();
    const redacted: TCurrentWorkSnapshot = {
      revision: "4",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const getList = vi.spyOn(service, "getList").mockResolvedValueOnce(redacted).mockResolvedValueOnce(redacted);
    vi.spyOn(service, "search").mockReturnValue(searchResponse.promise);
    vi.spyOn(service, "createEntry").mockReturnValue(mutationResponse.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [] };

    const search = store.search("Private title", new AbortController().signal);
    const add = store.addText("Private text");
    const scope = { userId: "user-a", workspaceSlug: "acme" };
    await store.refreshAfterPermissionChange(scope, store.contextVersion);
    expect(store.snapshot).toEqual(redacted);

    searchResponse.resolve([{ id: "private-issue", title: "Private title", identifier: "ACME-1", project_id: "p1" }]);
    mutationResponse.resolve({
      revision: "5",
      entries: [{ id: "private-text", kind: "text", text: "Private text" }],
    });
    await expect(search).resolves.toEqual([]);
    await expect(add).rejects.toThrow("superseded");
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(1));

    expect(store.snapshot).toEqual(redacted);
    expect(store.accessDenied).toBe(false);
  });

  it("does not let an obsolete rejected mutation invalidate the next scope refresh", async () => {
    const { store, service } = setup();
    const oldMutation = deferred<TCurrentWorkSnapshot>();
    const nextRefresh = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(oldMutation.promise);
    vi.spyOn(service, "getList").mockReturnValue(nextRefresh.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;

    const oldAdd = store.addText("Old scope");
    store.setScope({ userId: "user-b", workspaceSlug: "acme" });
    const refresh = store.refresh();
    oldMutation.reject(new Error("old scope failed"));
    await Promise.resolve();
    nextRefresh.resolve({ revision: "7", entries: [{ id: "new", kind: "text", text: "New scope" }] });
    await expect(oldAdd).rejects.toThrow("old scope failed");
    await refresh;

    expect(store.snapshot).toEqual({ revision: "7", entries: [{ id: "new", kind: "text", text: "New scope" }] });
  });

  it("creates request IDs without relying on secure-context crypto.randomUUID", async () => {
    const { store, service } = setup();
    const create = vi.spyOn(service, "createEntry").mockResolvedValue(empty);
    vi.spyOn(service, "getList").mockResolvedValue(empty);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;
    const randomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: undefined });

    try {
      await store.addText("Plain HTTP safe");
    } finally {
      if (randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", randomUUID);
      else delete (globalThis.crypto as { randomUUID?: () => string }).randomUUID;
    }

    expect(create.mock.calls[0]?.[1].request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });

  it("keeps the confirmed snapshot when an authorized refresh fails", async () => {
    const { store, service } = setup();
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "2", entries: [{ id: "confirmed", kind: "text", text: "Keep visible" }] };
    vi.spyOn(service, "getList").mockRejectedValue(new Error("temporary network failure"));

    await expect(store.refresh()).rejects.toThrow("temporary network failure");

    expect(store.snapshot).toEqual({
      revision: "2",
      entries: [{ id: "confirmed", kind: "text", text: "Keep visible" }],
    });
    expect(store.error).toBe(true);
    expect(store.accessDenied).toBe(false);
  });

  it("preserves the confirmed row after both a mutation and its reconciliation fail", async () => {
    const { store, service } = setup();
    const first = { id: "first", kind: "text", text: "Confirmed first" } as const;
    const second = { id: "second", kind: "text", text: "Confirmed second" } as const;
    const initial = { revision: "2", entries: [first, second] } satisfies TCurrentWorkSnapshot;
    vi.spyOn(service, "reorder").mockRejectedValue(new Error("write failed"));
    vi.spyOn(service, "getList").mockRejectedValue(new Error("reconcile failed"));
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = initial;

    await expect(store.reorder(["second", "first"])).rejects.toThrow("write failed");

    expect(store.snapshot).toEqual(initial);
    expect(store.error).toBe(true);
    expect(store.isMutating).toBe(false);
  });

  it("coalesces same-scope refreshes while one authorization check is pending", async () => {
    const { store, service } = setup();
    const response = deferred<TCurrentWorkSnapshot>();
    const getList = vi.spyOn(service, "getList").mockReturnValue(response.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });

    const firstRefresh = store.refresh();
    const secondRefresh = store.refresh();
    response.resolve({ revision: "2", entries: [] });
    await Promise.all([firstRefresh, secondRefresh]);

    expect(getList).toHaveBeenCalledTimes(1);
    expect(store.snapshot?.revision).toBe("2");
    expect(store.isLoading).toBe(false);
  });

  it("does not let an obsolete A-to-B-to-A operation clear the active mutation", async () => {
    const { store, service } = setup();
    const oldResponse = deferred<TCurrentWorkSnapshot>();
    const currentResponse = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry")
      .mockReturnValueOnce(oldResponse.promise)
      .mockReturnValueOnce(currentResponse.promise);
    vi.spyOn(service, "getList").mockResolvedValue(empty);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;

    const oldOperation = store.addText("Old A operation");
    store.setScope({ userId: "user-b", workspaceSlug: "acme" });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;
    const currentOperation = store.addText("New A operation");
    oldResponse.reject({ status: 403 });
    await expect(oldOperation).rejects.toMatchObject({ status: 403 });

    expect(store.isMutating).toBe(true);
    expect(store.accessDenied).toBe(false);
    currentResponse.resolve({ revision: "1", entries: [{ id: "new", kind: "text", text: "New A operation" }] });
    await currentOperation;
    expect(store.snapshot?.entries).toEqual([{ id: "new", kind: "text", text: "New A operation" }]);
  });

  it("ignores a late successful A-to-B-to-A completion without replacing the active snapshot", async () => {
    const { store, service } = setup();
    const oldResponse = deferred<TCurrentWorkSnapshot>();
    const currentResponse = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry")
      .mockReturnValueOnce(oldResponse.promise)
      .mockReturnValueOnce(currentResponse.promise);
    vi.spyOn(service, "getList").mockResolvedValue(empty);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;

    const oldOperation = store.addText("Old A result");
    store.setScope({ userId: "user-b", workspaceSlug: "acme" });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;
    const currentOperation = store.addText("Current A result");
    oldResponse.resolve({ revision: "1", entries: [{ id: "old", kind: "text", text: "Old A result" }] });
    await expect(oldOperation).rejects.toThrow("superseded");

    expect(store.isMutating).toBe(true);
    currentResponse.resolve({ revision: "1", entries: [{ id: "current", kind: "text", text: "Current A result" }] });
    await currentOperation;
    expect(store.snapshot?.entries).toEqual([{ id: "current", kind: "text", text: "Current A result" }]);
  });

  it("allows one mutation at a time and carries the confirmed revision", async () => {
    const { store, service } = setup();
    const response = deferred<TCurrentWorkSnapshot>();
    const create = vi.spyOn(service, "createEntry").mockReturnValue(response.promise);
    vi.spyOn(service, "getList").mockResolvedValue(empty);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "8", entries: [] };

    const first = store.addText("Release checklist");
    await expect(store.addText("Second entry")).rejects.toThrow("already in progress");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][1]).toMatchObject({
      kind: "text",
      text: "Release checklist",
      expected_revision: "8",
    });
    response.resolve({ revision: "9", entries: [{ id: "entry", kind: "text", text: "Release checklist" }] });
    await first;
    expect(store.snapshot?.revision).toBe("9");
  });

  it("reconciles a stale mutation but rejects it so the picker retains its draft", async () => {
    const { store, service } = setup();
    const fresh = { revision: "4", entries: [] } satisfies TCurrentWorkSnapshot;
    vi.spyOn(service, "getList").mockResolvedValueOnce(empty).mockResolvedValueOnce(fresh);
    vi.spyOn(service, "createEntry").mockRejectedValue({ status: 409, data: { error_code: "stale_revision" } });
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });

    await expect(store.addText("Keep this draft")).rejects.toMatchObject({ status: 409 });
    expect(store.snapshot).toEqual(fresh);
  });

  it("reuses a create request ID and revision after an ambiguous failure", async () => {
    const { store, service } = setup();
    const created = {
      revision: "1",
      entries: [{ id: "entry", kind: "text", text: "Retry this" }],
    } satisfies TCurrentWorkSnapshot;
    const create = vi
      .spyOn(service, "createEntry")
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(created);
    vi.spyOn(service, "getList").mockResolvedValue(empty);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;

    await expect(store.addText("\ufeff Retry this \u00a0")).rejects.toThrow("connection lost");
    await store.addText("Retry this");

    const firstRequest = create.mock.calls[0][1];
    const retriedRequest = create.mock.calls[1][1];
    expect(retriedRequest.request_id).toBe(firstRequest.request_id);
    expect(retriedRequest.expected_revision).toBe(firstRequest.expected_revision);
    expect(store.snapshot).toEqual(created);
  });

  it("keeps create replay identity across same-scope refresh and reconciles a post-commit lost response", async () => {
    const { store, service } = setup();
    const committed = {
      revision: "1",
      entries: [{ id: "entry", kind: "text", text: "Keep one entry" }],
    } satisfies TCurrentWorkSnapshot;
    const create = vi
      .spyOn(service, "createEntry")
      .mockRejectedValueOnce(new Error("connection lost after commit"))
      .mockRejectedValueOnce({ status: 409, data: { error_code: "stale_revision" } })
      .mockResolvedValueOnce(committed);
    const getList = vi.spyOn(service, "getList").mockResolvedValue(committed);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = empty;

    await expect(store.addText("Keep one entry")).rejects.toThrow("connection lost after commit");
    await store.refresh();
    await expect(store.addText("Keep one entry")).rejects.toMatchObject({ status: 409 });
    await store.addText("Keep one entry");

    const firstRequest = create.mock.calls[0][1];
    expect(create.mock.calls[1][1].request_id).toBe(firstRequest.request_id);
    expect(create.mock.calls[2][1].request_id).toBe(firstRequest.request_id);
    expect(create.mock.calls[2][1].expected_revision).toBe("1");
    expect(getList).toHaveBeenCalledTimes(3);
    expect(store.snapshot).toEqual(committed);
  });

  it("retries a stale create with the reconciled revision and same request ID", async () => {
    const { store, service } = setup();
    const fresh = { revision: "4", entries: [] } satisfies TCurrentWorkSnapshot;
    const create = vi
      .spyOn(service, "createEntry")
      .mockRejectedValueOnce({ response: { status: 409, data: { error_code: "stale_revision" } } })
      .mockResolvedValueOnce({ revision: "5", entries: [{ id: "entry", kind: "text", text: "Retry this" }] });
    vi.spyOn(service, "getList").mockResolvedValueOnce(fresh);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "3", entries: [] };

    await expect(store.addText("Retry this")).rejects.toMatchObject({ response: { status: 409 } });
    await store.addText("Retry this");

    expect(create.mock.calls[1][1].expected_revision).toBe("4");
    expect(create.mock.calls[1][1].request_id).toBe(create.mock.calls[0][1].request_id);
  });

  it("renders reorder and removal optimistically and reconciles a rejected removal", async () => {
    const { store, service } = setup();
    const first = { id: "first", kind: "text", text: "First" } as const;
    const second = { id: "second", kind: "text", text: "Second" } as const;
    const initial: TCurrentWorkSnapshot = { revision: "2", entries: [first, second] };
    const reordered: TCurrentWorkSnapshot = { revision: "3", entries: [second, first] };
    const reorderedResponse = deferred<TCurrentWorkSnapshot>();
    const reorder = vi.spyOn(service, "reorder").mockReturnValue(reorderedResponse.promise);
    const remove = vi.spyOn(service, "removeEntry").mockRejectedValue({ status: 409 });
    vi.spyOn(service, "getList").mockResolvedValue(reordered);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = initial;

    const reorderPromise = store.reorder(["second", "first"]);
    expect(store.snapshot?.entries.map((entry) => entry.id)).toEqual(["second", "first"]);
    reorderedResponse.resolve(reordered);
    await reorderPromise;

    const removal = store.removeEntry("second");
    expect(store.snapshot?.entries.map((entry) => entry.id)).toEqual(["first"]);
    await expect(removal).rejects.toMatchObject({ status: 409 });
    expect(reorder).toHaveBeenCalledWith("acme", ["second", "first"], "2");
    expect(store.snapshot).toEqual(reordered);
    expect(remove).toHaveBeenCalledWith("acme", "second", "3");
  });

  it("invalidates late picker results when an ordinary refresh redacts a linked row", async () => {
    const { store, service } = setup();
    const issue = {
      id: "issue-1",
      title: "Private title",
      identifier: "ACME-1",
      project_id: "project-1",
    };
    const oldSnapshot: TCurrentWorkSnapshot = {
      revision: "2",
      entries: [{ id: "entry-1", kind: "work_item", issue }],
    };
    const redactedSnapshot: TCurrentWorkSnapshot = {
      revision: "2",
      entries: [{ id: "entry-1", kind: "work_item", unavailable: true }],
    };
    const lateSearch = deferred<TCurrentWorkIssue[]>();
    vi.spyOn(service, "search").mockReturnValue(lateSearch.promise);
    vi.spyOn(service, "getList").mockResolvedValue(redactedSnapshot);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    const initialProjection = store.projectionVersion;
    store.snapshot = oldSnapshot;

    const search = store.search("Private title", new AbortController().signal);
    await store.refresh();
    expect(store.projectionVersion).toBe(initialProjection + 1);
    expect(store.snapshot).toEqual(redactedSnapshot);

    lateSearch.resolve([issue]);
    await expect(search).resolves.toEqual([]);
  });

  it("preserves a successful write while the overlapping GET retains denial ownership", async () => {
    const { store, service } = setup();
    const before: TCurrentWorkSnapshot = { revision: "1", entries: [] };
    const staleRead = deferred<TCurrentWorkSnapshot>();
    const freshRead = deferred<TCurrentWorkSnapshot>();
    const write = deferred<TCurrentWorkSnapshot>();
    const getList = vi
      .spyOn(service, "getList")
      .mockReturnValueOnce(staleRead.promise)
      .mockReturnValueOnce(freshRead.promise);
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = before;

    const add = store.addText("Committed text");
    const refresh = store.refresh();

    const committed: TCurrentWorkSnapshot = {
      revision: "2",
      entries: [{ id: "entry-1", kind: "text", text: "Committed text" }],
    };
    write.resolve(committed);
    await add;
    expect(store.snapshot).toEqual(committed);
    expect(store.isLoading).toBe(true);
    expect(store.isMutating).toBe(false);
    expect(store.error).toBe(false);
    expect(store.refresh()).toBe(refresh);
    expect(getList).toHaveBeenCalledTimes(1);
    staleRead.resolve(before);
    await refresh;
    expect(store.snapshot).toEqual(committed);

    const freshRefresh = store.refresh();
    expect(getList).toHaveBeenCalledTimes(2);
    freshRead.resolve(committed);
    await freshRefresh;
    expect(store.snapshot).toEqual(committed);
    expect(store.isLoading).toBe(false);
  });

  it("does not let a late same-revision write restore metadata after a confirmed GET redaction", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const visible: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [{ id: "linked", kind: "work_item", issue }],
    };
    const redacted: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const write = deferred<TCurrentWorkSnapshot>();
    const redactedAfterWrite: TCurrentWorkSnapshot = {
      revision: "4",
      entries: [
        { id: "linked", kind: "work_item", unavailable: true },
        { id: "note", kind: "text", text: "New note" },
      ],
    };
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    const getList = vi
      .spyOn(service, "getList")
      .mockResolvedValueOnce(redacted)
      .mockResolvedValueOnce(redactedAfterWrite);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = visible;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    expect(store.snapshot).toEqual(redacted);
    write.resolve({
      revision: "4",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await add;

    expect(getList).toHaveBeenCalledTimes(2);
    expect(store.snapshot).toEqual(redactedAfterWrite);
  });

  it("retains a newer redacted projection when write and reconciliation both fail", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const visible: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "Note" },
      ],
    };
    const redacted: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [
        { id: "linked", kind: "work_item", unavailable: true },
        { id: "note", kind: "text", text: "Note" },
      ],
    };
    const write = deferred<TCurrentWorkSnapshot>();
    const refreshRead = deferred<TCurrentWorkSnapshot>();
    const reconciliationRead = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "reorder").mockReturnValue(write.promise);
    const getList = vi
      .spyOn(service, "getList")
      .mockReturnValueOnce(refreshRead.promise)
      .mockReturnValueOnce(reconciliationRead.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = visible;

    const reorder = store.reorder(["note", "linked"]);
    await vi.waitFor(() => expect(service.reorder).toHaveBeenCalled());
    const refresh = store.refresh();
    refreshRead.resolve(redacted);
    await refresh;
    expect(store.snapshot).toEqual(redacted);
    write.reject(new Error("write failed"));
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));
    reconciliationRead.reject(new Error("reconcile failed"));
    await expect(reorder).rejects.toThrow("write failed");

    expect(getList).toHaveBeenCalledTimes(2);
    expect(store.snapshot).toEqual(redacted);
    expect(store.snapshot?.entries.some((entry) => entry.kind === "work_item" && "issue" in entry)).toBe(false);
    expect(store.error).toBe(true);
  });

  it("keeps a newer confirmed projection when a late mutation denial arrives", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const visible: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [{ id: "linked", kind: "work_item", issue }],
    };
    const redacted: TCurrentWorkSnapshot = {
      revision: "3",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const deniedWrite = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(deniedWrite.promise);
    const getList = vi.spyOn(service, "getList").mockResolvedValue(redacted);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = visible;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    expect(store.snapshot).toEqual(redacted);
    deniedWrite.reject({ status: 403 });
    await expect(add).rejects.toMatchObject({ status: 403 });

    expect(getList).toHaveBeenCalledTimes(1);
    expect(store.snapshot).toEqual(redacted);
    expect(store.snapshot?.entries.some((entry) => entry.kind === "work_item" && "issue" in entry)).toBe(false);
    expect(store.accessDenied).toBe(false);
    expect(store.error).toBe(true);
  });

  it("ignores an obsolete reconciliation denial after a newer GET settles", async () => {
    const { store, service } = setup();
    const oldEntry = { id: "entry-1", kind: "text", text: "Old" } as const;
    const initial: TCurrentWorkSnapshot = { revision: "1", entries: [oldEntry] };
    const current: TCurrentWorkSnapshot = {
      revision: "2",
      entries: [{ id: "entry-2", kind: "text", text: "Current" }],
    };
    const staleDenial = deferred<TCurrentWorkSnapshot>();
    const freshRead = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "reorder").mockRejectedValue(new Error("write response failed"));
    const getList = vi
      .spyOn(service, "getList")
      .mockReturnValueOnce(staleDenial.promise)
      .mockReturnValueOnce(freshRead.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = initial;

    const reorder = store.reorder(["entry-1"]);
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(1));
    const refresh = store.refresh();
    freshRead.resolve(current);
    await refresh;
    staleDenial.reject({ status: 403 });
    await expect(reorder).rejects.toThrow("write response failed");

    expect(store.snapshot).toEqual(current);
    expect(store.accessDenied).toBe(false);
    expect(store.isMutating).toBe(false);
  });

  it("does not publish a buffered disagreement read after a newer same-revision redaction", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const readable: TCurrentWorkSnapshot = { revision: "8", entries: [{ id: "linked", kind: "work_item", issue }] };
    const redacted: TCurrentWorkSnapshot = {
      revision: "8",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const write = deferred<TCurrentWorkSnapshot>();
    const bufferedRecheck = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    const getList = vi
      .spyOn(service, "getList")
      .mockResolvedValueOnce(redacted)
      .mockReturnValueOnce(bufferedRecheck.promise)
      .mockResolvedValueOnce(redacted);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = readable;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    expect(store.snapshot).toEqual(redacted);
    write.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));

    await store.refresh();
    expect(store.snapshot).toEqual(redacted);
    bufferedRecheck.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await add;

    expect(store.snapshot?.entries[0]).toEqual({ id: "linked", kind: "work_item", unavailable: true });
    expect(store.accessDenied).toBe(false);
  });

  it("does not deny a successful write when its buffered disagreement read is stale", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const readable: TCurrentWorkSnapshot = { revision: "8", entries: [{ id: "linked", kind: "work_item", issue }] };
    const redacted: TCurrentWorkSnapshot = {
      revision: "8",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const write = deferred<TCurrentWorkSnapshot>();
    const bufferedRecheck = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    const getList = vi
      .spyOn(service, "getList")
      .mockResolvedValueOnce(redacted)
      .mockReturnValueOnce(bufferedRecheck.promise)
      .mockResolvedValueOnce(redacted);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = readable;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    write.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));
    await store.refresh();
    expect(store.snapshot).toEqual(redacted);

    bufferedRecheck.reject({ status: 403 });
    await expect(add).resolves.toBeUndefined();
    expect(store.snapshot?.entries[0]).toEqual({ id: "linked", kind: "work_item", unavailable: true });
    expect(store.accessDenied).toBe(false);
  });

  it("keeps a newer confirmed revision and deletion when a superseded write recheck settles late", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const initial: TCurrentWorkSnapshot = { revision: "7", entries: [{ id: "linked", kind: "work_item", issue }] };
    const revisionNine: TCurrentWorkSnapshot = { revision: "9", entries: [] };
    const revisionTen: TCurrentWorkSnapshot = { revision: "10", entries: [] };
    const write = deferred<TCurrentWorkSnapshot>();
    const bufferedRecheck = deferred<TCurrentWorkSnapshot>();
    const getList = vi
      .spyOn(service, "getList")
      .mockResolvedValueOnce(revisionNine)
      .mockReturnValueOnce(bufferedRecheck.promise)
      .mockResolvedValueOnce(revisionTen);
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = initial;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    write.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));

    const latestRefresh = store.refresh();
    const latestSnapshot = { revision: "10", entries: [] } satisfies TCurrentWorkSnapshot;
    await latestRefresh;
    bufferedRecheck.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await add;

    expect(store.snapshot).toEqual(latestSnapshot);
    expect(store.snapshot?.revision).toBe("10");
  });

  it("does not let a superseded recheck consume a newer GET denial", async () => {
    const { store, service } = setup();
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    const initial: TCurrentWorkSnapshot = { revision: "7", entries: [{ id: "linked", kind: "work_item", issue }] };
    const redacted: TCurrentWorkSnapshot = {
      revision: "9",
      entries: [{ id: "linked", kind: "work_item", unavailable: true }],
    };
    const write = deferred<TCurrentWorkSnapshot>();
    const bufferedRecheck = deferred<TCurrentWorkSnapshot>();
    const newerDenial = deferred<TCurrentWorkSnapshot>();
    const getList = vi
      .spyOn(service, "getList")
      .mockResolvedValueOnce(redacted)
      .mockReturnValueOnce(bufferedRecheck.promise)
      .mockReturnValueOnce(newerDenial.promise);
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = initial;

    const add = store.addText("New note");
    await vi.waitFor(() => expect(service.createEntry).toHaveBeenCalled());
    await store.refresh();
    write.resolve({
      revision: "8",
      entries: [
        { id: "linked", kind: "work_item", issue },
        { id: "note", kind: "text", text: "New note" },
      ],
    });
    await vi.waitFor(() => expect(getList).toHaveBeenCalledTimes(2));
    const deniedRefresh = store.refresh();
    bufferedRecheck.reject({ status: 403 });
    await add;
    expect(store.snapshot).toEqual(redacted);
    newerDenial.reject({ status: 403 });
    await expect(deniedRefresh).rejects.toMatchObject({ status: 403 });

    expect(store.snapshot).toBeUndefined();
    expect(store.accessDenied).toBe(true);
  });

  it("ignores an obsolete aborted picker denial after a newer query succeeds", async () => {
    const { store, service } = setup();
    const oldSearch = deferred<TCurrentWorkIssue[]>();
    vi.spyOn(service, "search").mockReturnValueOnce(oldSearch.promise).mockResolvedValueOnce([]);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    const controller = new AbortController();
    const oldRequest = store.search("old", controller.signal);
    controller.abort();
    await expect(store.search("current", new AbortController().signal)).resolves.toEqual([]);
    oldSearch.reject({ status: 403 });
    await expect(oldRequest).rejects.toMatchObject({ status: 403 });

    expect(store.accessDenied).toBe(false);
    expect(store.snapshot).toBeUndefined();
  });
  it.each(["add", "remove", "reorder"] as const)(
    "keeps the committed %s after an intervening pre-commit text-only GET",
    async (operation) => {
      const { store, service } = setup();
      const before: TCurrentWorkSnapshot = {
        revision: "7",
        entries: [
          { id: "one", kind: "text", text: "One" },
          { id: "two", kind: "text", text: "Two" },
        ],
      };
      const committed: TCurrentWorkSnapshot = {
        revision: "8",
        entries:
          operation === "add"
            ? [...before.entries, { id: "three", kind: "text", text: "Three" }]
            : operation === "remove"
              ? [before.entries[1]]
              : before.entries.toReversed(),
      };
      const write = deferred<TCurrentWorkSnapshot>();
      vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
      vi.spyOn(service, "removeEntry").mockReturnValue(write.promise);
      vi.spyOn(service, "reorder").mockReturnValue(write.promise);
      vi.spyOn(service, "getList").mockResolvedValue(before);
      store.setScope({ userId: "user-a", workspaceSlug: "acme" });
      store.snapshot = before;
      const mutation =
        operation === "add"
          ? store.addText("Three")
          : operation === "remove"
            ? store.removeEntry("one")
            : store.reorder(["two", "one"]);
      await store.refresh();
      write.resolve(committed);
      await mutation;
      expect(store.snapshot).toEqual(committed);
      expect(store.error).toBe(false);
    }
  );

  it("keeps an ordinary post-dispatch GET denial authoritative after a successful text write", async () => {
    const { store, service } = setup();
    const write = deferred<TCurrentWorkSnapshot>();
    const read = deferred<TCurrentWorkSnapshot>();
    vi.spyOn(service, "createEntry").mockReturnValue(write.promise);
    vi.spyOn(service, "getList").mockReturnValue(read.promise);
    store.setScope({ userId: "user-a", workspaceSlug: "acme" });
    store.snapshot = { revision: "7", entries: [] };
    const add = store.addText("Committed");
    const refresh = store.refresh();
    write.resolve({ revision: "8", entries: [{ id: "note", kind: "text", text: "Committed" }] });
    await add;
    read.reject({ status: 403 });
    await expect(refresh).rejects.toMatchObject({ status: 403 });
    expect(store.snapshot).toBeUndefined();
    expect(store.accessDenied).toBe(true);
  });
  it.each([
    ["readable GET / redacted write", true, false],
    ["redacted GET / readable write", false, true],
    ["older readable GET / newer readable write", true, true],
  ] as const)(
    "keeps conservative projection after late lower-revision %s",
    async (_name, readReadable, writeReadable) => {
      const { store, service } = setup();
      const oldIssue = { id: "issue-1", title: "Old private title", identifier: "ACME-1", project_id: "project-1" };
      const currentIssue = { ...oldIssue, title: "Current title" };
      const before: TCurrentWorkSnapshot = {
        revision: "7",
        entries: [{ id: "linked", kind: "work_item", issue: oldIssue }],
      };
      const bufferedRead: TCurrentWorkSnapshot = {
        revision: "7",
        entries: [readReadable ? before.entries[0] : { id: "linked", kind: "work_item", unavailable: true }],
      };
      const committed: TCurrentWorkSnapshot = {
        revision: "8",
        entries: [
          writeReadable
            ? { id: "linked", kind: "work_item", issue: currentIssue }
            : { id: "linked", kind: "work_item", unavailable: true },
          { id: "note", kind: "text", text: "Committed note" },
        ],
      };
      const read = deferred<TCurrentWorkSnapshot>();
      const write = deferred<TCurrentWorkSnapshot>();
      vi.spyOn(service, "getList").mockReturnValueOnce(read.promise);
      vi.spyOn(service, "createEntry").mockReturnValueOnce(write.promise);
      store.setScope({ userId: "user-a", workspaceSlug: "acme" });
      store.snapshot = before;
      const add = store.addText("Committed note");
      const refresh = store.refresh();
      write.resolve(committed);
      await add;
      expect(store.snapshot).toEqual(committed);
      expect(store.isLoading).toBe(true);
      read.resolve(bufferedRead);
      await refresh;
      const expectedLinked =
        readReadable && writeReadable ? committed.entries[0] : { id: "linked", kind: "work_item", unavailable: true };
      expect(store.snapshot).toEqual({ ...committed, entries: [expectedLinked, committed.entries[1]] });
      if (!readReadable || !writeReadable) expect(store.snapshot?.entries[0]).not.toHaveProperty("issue");
      expect(store.isLoading).toBe(false);
      expect(store.error).toBe(false);
    }
  );

  it.each(["8", "9"])(
    "allows a fresh owning revision-%s observation to restore a redacted projection",
    async (revision) => {
      const { store, service } = setup();
      const issue = { id: "issue-1", title: "Restored title", identifier: "ACME-1", project_id: "project-1" };
      const redacted: TCurrentWorkSnapshot = {
        revision: "8",
        entries: [{ id: "linked", kind: "work_item", unavailable: true }],
      };
      const restored: TCurrentWorkSnapshot = { revision, entries: [{ id: "linked", kind: "work_item", issue }] };
      vi.spyOn(service, "getList").mockResolvedValueOnce(redacted).mockResolvedValueOnce(restored);
      store.setScope({ userId: "user-a", workspaceSlug: "acme" });
      await store.refresh();
      expect(store.snapshot).toEqual(redacted);
      await store.refresh();
      expect(store.snapshot).toEqual(restored);
    }
  );
});
