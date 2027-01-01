/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { action, makeObservable, observable, runInAction } from "mobx";
import { v4 as uuidv4 } from "uuid";
import { CurrentWorkService } from "@/services/current-work.service";
import type {
  TCurrentWorkCreateInput,
  TCurrentWorkEntry,
  TCurrentWorkIssue,
  TCurrentWorkSnapshot,
} from "@/services/current-work.service";

export type TCurrentWorkScope = { userId: string; workspaceSlug: string };

type TPendingCreate = { requestId: string; revision: string };
const EDGE_TRIM =
  /^[\u0020\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+|[\u0020\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]+$/g;

export function normalizeCurrentWorkText(value: string): string {
  return value.replace(EDGE_TRIM, "");
}

function responseStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { status?: unknown; response?: { status?: unknown } };
  const status = value.response?.status ?? value.status;
  return typeof status === "number" ? status : undefined;
}

function responseErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { data?: { error_code?: unknown }; response?: { data?: { error_code?: unknown } } };
  const code = value.response?.data?.error_code ?? value.data?.error_code;
  return typeof code === "string" ? code : undefined;
}

export interface ICurrentWorkStore {
  snapshot: TCurrentWorkSnapshot | undefined;
  isLoading: boolean;
  isMutating: boolean;
  error: boolean;
  accessDenied: boolean;
  contextVersion: number;
  projectionVersion: number;
  refreshEpoch: number;
  isScopeCurrent: (scope: TCurrentWorkScope | undefined) => boolean;
  setScope: (scope: TCurrentWorkScope | undefined) => void;
  refresh: () => Promise<void>;
  refreshAfterPermissionChange: (scope: TCurrentWorkScope, expectedContextVersion: number) => Promise<void>;
  search: (query: string, signal: AbortSignal) => Promise<TCurrentWorkIssue[]>;
  addWorkItem: (issueId: string) => Promise<void>;
  addText: (text: string) => Promise<void>;
  reorder: (entryIds: string[]) => Promise<void>;
  removeEntry: (entryId: string) => Promise<void>;
}

export class CurrentWorkStore implements ICurrentWorkStore {
  snapshot: TCurrentWorkSnapshot | undefined = undefined;
  isLoading = false;
  isMutating = false;
  error = false;
  accessDenied = false;
  contextVersion = 0;
  projectionVersion = 0;
  refreshEpoch = 0;
  private scope: TCurrentWorkScope | undefined;
  private confirmedSnapshot: TCurrentWorkSnapshot | undefined;
  private confirmedReadGeneration = 0;
  private refreshGeneration = 0;
  private permissionGeneration = 0;
  private operationGeneration = 0;
  private activeMutationId: number | undefined;
  private activeMutationRefreshSuperseded = false;
  private pendingRefresh: { key: string; promise: Promise<void> } | undefined;
  private pendingCreates = new Map<string, TPendingCreate>();
  private service = new CurrentWorkService();

  constructor() {
    makeObservable(this, {
      snapshot: observable,
      isLoading: observable,
      isMutating: observable,
      error: observable,
      accessDenied: observable,
      contextVersion: observable,
      projectionVersion: observable,
      refreshEpoch: observable,
      setScope: action,
      refresh: action,
    });
  }

  setScope = (scope: TCurrentWorkScope | undefined) => {
    const same = scope?.userId === this.scope?.userId && scope?.workspaceSlug === this.scope?.workspaceSlug;
    if (same) return;
    this.scope = scope;
    this.confirmedSnapshot = undefined;
    this.confirmedReadGeneration = 0;
    this.contextVersion += 1;
    this.projectionVersion += 1;
    this.refreshEpoch += 1;
    this.refreshGeneration += 1;
    this.permissionGeneration += 1;
    this.operationGeneration += 1;
    this.activeMutationId = undefined;
    this.activeMutationRefreshSuperseded = false;
    this.pendingRefresh = undefined;
    this.pendingCreates.clear();
    this.snapshot = undefined;
    this.isLoading = false;
    this.isMutating = false;
    this.error = false;
    this.accessDenied = false;
  };

  isScopeCurrent = (scope: TCurrentWorkScope | undefined) =>
    !!scope && this.scope?.userId === scope.userId && this.scope?.workspaceSlug === scope.workspaceSlug;

  private denyAccess(contextVersion: number) {
    if (contextVersion !== this.contextVersion) return;
    runInAction(() => {
      this.contextVersion += 1;
      this.refreshGeneration += 1;
      this.permissionGeneration += 1;
      this.operationGeneration += 1;
      this.activeMutationId = undefined;
      this.confirmedSnapshot = undefined;
      this.confirmedReadGeneration = 0;
      this.activeMutationRefreshSuperseded = false;
      this.pendingRefresh = undefined;
      this.pendingCreates.clear();
      this.snapshot = undefined;
      this.isLoading = false;
      this.isMutating = false;
      this.error = true;
      this.accessDenied = true;
    });
  }

  private currentScope() {
    if (!this.scope) throw new Error("Current Work is unavailable");
    return { scope: this.scope, contextVersion: this.contextVersion };
  }

  private linkedProjectionChanged(previous: TCurrentWorkSnapshot | undefined, next: TCurrentWorkSnapshot): boolean {
    if (!previous) return false;
    const previousEntries = new Map(
      previous.entries.filter((entry) => entry.kind === "work_item").map((entry) => [entry.id, entry])
    );
    const nextEntries = new Map(
      next.entries.filter((entry) => entry.kind === "work_item").map((entry) => [entry.id, entry])
    );
    if (previousEntries.size !== nextEntries.size) return true;
    for (const entry of next.entries) {
      if (entry.kind !== "work_item") continue;
      const oldEntry = previousEntries.get(entry.id);
      if (!oldEntry) return true;
      const oldIssue = "issue" in oldEntry ? oldEntry.issue : undefined;
      const newIssue = "issue" in entry ? entry.issue : undefined;
      if (
        oldIssue?.id !== newIssue?.id ||
        oldIssue?.title !== newIssue?.title ||
        oldIssue?.identifier !== newIssue?.identifier ||
        oldIssue?.project_id !== newIssue?.project_id
      ) {
        return true;
      }
    }
    return false;
  }

  private publishSnapshot(snapshot: TCurrentWorkSnapshot) {
    if (this.linkedProjectionChanged(this.snapshot, snapshot)) this.projectionVersion += 1;
    this.snapshot = snapshot;
  }

  private preserveLatestProjection(
    snapshot: TCurrentWorkSnapshot,
    latest: TCurrentWorkSnapshot | undefined,
    redactOnly = false
  ): TCurrentWorkSnapshot {
    if (!latest) return snapshot;
    const latestEntries = new Map(
      latest.entries.filter((entry) => entry.kind === "work_item").map((entry) => [entry.id, entry])
    );
    return {
      ...snapshot,
      entries: snapshot.entries.map((entry) => {
        if (entry.kind !== "work_item") return entry;
        const confirmedEntry = latestEntries.get(entry.id);
        if (!confirmedEntry) return { id: entry.id, kind: "work_item", unavailable: true };
        if ("issue" in confirmedEntry) return redactOnly ? entry : { ...entry, issue: confirmedEntry.issue };
        return { id: entry.id, kind: "work_item", unavailable: true };
      }),
    };
  }

  refresh = () => {
    const { scope } = this.currentScope();
    const refreshKey = `${scope.userId}:${scope.workspaceSlug}`;
    if (this.pendingRefresh?.key === refreshKey) return this.pendingRefresh.promise;

    if (this.isMutating) this.activeMutationRefreshSuperseded = true;
    const contextVersion = this.contextVersion;
    const refreshGeneration = ++this.refreshGeneration;
    this.refreshEpoch += 1;
    this.isLoading = true;
    this.error = false;
    this.accessDenied = false;
    let resolveRefresh!: () => void;
    let rejectRefresh!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveRefresh = resolve;
      rejectRefresh = reject;
    });
    this.pendingRefresh = { key: refreshKey, promise };
    void (async () => {
      try {
        const snapshot = await this.service.getList(scope.workspaceSlug);
        runInAction(() => {
          if (contextVersion === this.contextVersion && refreshGeneration === this.refreshGeneration) {
            // A read started before commit may arrive after the write result.
            // It may redact, but cannot restore or replace newer source metadata.
            const settledSnapshot =
              this.confirmedSnapshot && BigInt(snapshot.revision) < BigInt(this.confirmedSnapshot.revision)
                ? this.preserveLatestProjection(this.confirmedSnapshot, snapshot, true)
                : snapshot;
            this.confirmedSnapshot = settledSnapshot;
            this.confirmedReadGeneration += 1;
            this.publishSnapshot(settledSnapshot);
            this.error = false;
            this.accessDenied = false;
          }
        });
        resolveRefresh();
      } catch (error) {
        if (
          (responseStatus(error) === 401 || responseStatus(error) === 403) &&
          contextVersion === this.contextVersion &&
          refreshGeneration === this.refreshGeneration
        ) {
          this.denyAccess(contextVersion);
        } else {
          runInAction(() => {
            if (contextVersion === this.contextVersion && refreshGeneration === this.refreshGeneration) {
              this.error = true;
            }
          });
        }
        rejectRefresh(error);
      } finally {
        runInAction(() => {
          if (contextVersion === this.contextVersion && refreshGeneration === this.refreshGeneration)
            this.isLoading = false;
        });
        if (this.pendingRefresh?.promise === promise) this.pendingRefresh = undefined;
      }
    })();
    return promise;
  };

  refreshAfterPermissionChange = async (scope: TCurrentWorkScope, expectedContextVersion: number) => {
    if (!this.isScopeCurrent(scope) || expectedContextVersion !== this.contextVersion) return;
    runInAction(() => {
      this.contextVersion += 1;
      this.refreshGeneration += 1;
      this.permissionGeneration += 1;
      this.operationGeneration += 1;
      this.activeMutationId = undefined;
      this.confirmedSnapshot = undefined;
      this.confirmedReadGeneration = 0;
      this.activeMutationRefreshSuperseded = false;
      this.pendingRefresh = undefined;
      this.pendingCreates.clear();
      this.snapshot = undefined;
      this.isLoading = false;
      this.isMutating = false;
      this.error = false;
      this.accessDenied = false;
    });
    await this.refresh();
  };

  search = async (query: string, signal: AbortSignal) => {
    const { scope, contextVersion } = this.currentScope();
    const refreshGeneration = this.refreshGeneration;
    const permissionGeneration = this.permissionGeneration;
    const projectionVersion = this.projectionVersion;
    try {
      const results = await this.service.search(scope.workspaceSlug, query, signal);
      if (
        contextVersion !== this.contextVersion ||
        permissionGeneration !== this.permissionGeneration ||
        refreshGeneration !== this.refreshGeneration ||
        projectionVersion !== this.projectionVersion ||
        signal.aborted ||
        this.accessDenied
      )
        return [];
      return results;
    } catch (error) {
      if (
        (responseStatus(error) === 401 || responseStatus(error) === 403) &&
        contextVersion === this.contextVersion &&
        permissionGeneration === this.permissionGeneration &&
        refreshGeneration === this.refreshGeneration &&
        projectionVersion === this.projectionVersion &&
        !signal.aborted
      )
        this.denyAccess(contextVersion);
      throw error;
    }
  };

  private async mutate(
    run: (
      scope: TCurrentWorkScope,
      contextVersion: number,
      snapshot: TCurrentWorkSnapshot
    ) => Promise<TCurrentWorkSnapshot>,
    optimistic?: (snapshot: TCurrentWorkSnapshot) => TCurrentWorkSnapshot
  ) {
    const { scope, contextVersion } = this.currentScope();
    if (this.isMutating) throw new Error("A Current Work update is already in progress");
    this.refreshGeneration += 1;
    let publicationRefreshGeneration = this.refreshGeneration;
    this.pendingRefresh = undefined;
    const operationId = ++this.operationGeneration;
    this.activeMutationId = operationId;
    this.activeMutationRefreshSuperseded = false;
    runInAction(() => {
      this.isMutating = true;
      this.isLoading = false;
    });
    let mutationReadGeneration = this.confirmedReadGeneration;
    try {
      const snapshot = this.snapshot ?? (await this.service.getList(scope.workspaceSlug));
      if (contextVersion !== this.contextVersion || operationId !== this.activeMutationId) {
        throw new Error("Current Work scope changed");
      }
      if (!this.snapshot) {
        this.confirmedSnapshot = snapshot;
        this.confirmedReadGeneration += 1;
      } else if (!this.confirmedSnapshot) {
        // Retain the last published projection as a recovery point if an
        // instance was populated before confirmed-read tracking began.
        this.confirmedSnapshot = snapshot;
      }
      mutationReadGeneration = this.confirmedReadGeneration;
      if (optimistic) {
        runInAction(() => {
          if (contextVersion === this.contextVersion && operationId === this.activeMutationId) {
            this.snapshot = optimistic(snapshot);
          }
        });
      }
      const result = await run(scope, contextVersion, snapshot);
      if (contextVersion !== this.contextVersion || operationId !== this.activeMutationId) {
        throw new Error("Current Work update was superseded");
      }
      let publishResult = result;
      let projectionNeedsReconcile = false;
      if (
        this.confirmedReadGeneration > mutationReadGeneration &&
        this.confirmedSnapshot &&
        this.linkedProjectionChanged(this.confirmedSnapshot, result)
      ) {
        const recheckGeneration = ++this.refreshGeneration;
        publicationRefreshGeneration = recheckGeneration;
        const recheckPermissionGeneration = this.permissionGeneration;
        this.refreshEpoch += 1;
        this.pendingRefresh = undefined;
        try {
          publishResult = await this.service.getList(scope.workspaceSlug);
          if (contextVersion !== this.contextVersion || operationId !== this.activeMutationId) {
            throw new Error("Current Work update was superseded");
          }
          if (
            recheckGeneration === this.refreshGeneration &&
            recheckPermissionGeneration === this.permissionGeneration
          ) {
            this.confirmedSnapshot = publishResult;
            this.confirmedReadGeneration += 1;
          } else {
            publishResult = this.preserveLatestProjection(result, this.confirmedSnapshot);
            projectionNeedsReconcile = true;
          }
        } catch (recheckError) {
          const recheckStillOwnsRead =
            contextVersion === this.contextVersion &&
            operationId === this.activeMutationId &&
            this.permissionGeneration === recheckPermissionGeneration;
          if (
            (responseStatus(recheckError) === 401 || responseStatus(recheckError) === 403) &&
            recheckStillOwnsRead &&
            this.refreshGeneration === recheckGeneration
          ) {
            this.denyAccess(contextVersion);
            throw recheckError;
          }
          if (!recheckStillOwnsRead || this.refreshGeneration !== recheckGeneration) {
            publishResult = this.preserveLatestProjection(result, this.confirmedSnapshot);
            projectionNeedsReconcile = true;
          } else {
            // A later confirmed projection is an authorization observation. If a
            // post-write read cannot settle the disagreement, preserve its redaction.
            publishResult = this.preserveLatestProjection(result, this.confirmedSnapshot);
            projectionNeedsReconcile = true;
          }
        }
      }
      if (contextVersion !== this.contextVersion || operationId !== this.activeMutationId) {
        throw new Error("Current Work update was superseded");
      }
      runInAction(() => {
        const ownsRefreshPublication = this.refreshGeneration === publicationRefreshGeneration;
        const hasNewerConfirmedRead =
          this.confirmedReadGeneration > mutationReadGeneration &&
          this.confirmedSnapshot !== undefined &&
          BigInt(this.confirmedSnapshot.revision) >= BigInt(publishResult.revision);
        const settledSnapshot = hasNewerConfirmedRead ? this.confirmedSnapshot! : publishResult;
        this.confirmedSnapshot = settledSnapshot;
        this.publishSnapshot(settledSnapshot);
        if (ownsRefreshPublication) {
          this.refreshGeneration += 1;
          this.pendingRefresh = undefined;
          this.isLoading = false;
          this.error = projectionNeedsReconcile;
          this.accessDenied = false;
        }
      });
    } catch (error) {
      if (contextVersion !== this.contextVersion || operationId !== this.activeMutationId) {
        throw error;
      }
      if (responseStatus(error) === 401 || responseStatus(error) === 403) {
        if (this.confirmedReadGeneration > mutationReadGeneration && this.confirmedSnapshot) {
          runInAction(() => {
            this.publishSnapshot(this.confirmedSnapshot!);
            this.error = true;
          });
          throw error;
        }
        this.denyAccess(contextVersion);
        throw error;
      }
      const reconciliationGeneration = ++this.refreshGeneration;
      this.pendingRefresh = undefined;
      const reconciliationPermissionGeneration = this.permissionGeneration;
      const ownsReconciliation = () =>
        contextVersion === this.contextVersion &&
        reconciliationGeneration === this.refreshGeneration &&
        reconciliationPermissionGeneration === this.permissionGeneration &&
        operationId === this.activeMutationId;
      runInAction(() => {
        if (ownsReconciliation()) {
          this.isLoading = true;
          this.error = false;
        }
      });
      try {
        const current = await this.service.getList(scope.workspaceSlug);
        runInAction(() => {
          if (ownsReconciliation()) {
            this.confirmedSnapshot = current;
            this.confirmedReadGeneration += 1;
            this.publishSnapshot(current);
            this.error = false;
            this.accessDenied = false;
          }
        });
      } catch (reconciliationError) {
        if (responseStatus(reconciliationError) === 401 || responseStatus(reconciliationError) === 403) {
          if (ownsReconciliation()) this.denyAccess(contextVersion);
        } else {
          runInAction(() => {
            if (ownsReconciliation()) {
              this.snapshot = this.confirmedSnapshot;
              this.error = true;
            }
          });
        }
      } finally {
        runInAction(() => {
          if (ownsReconciliation()) this.isLoading = false;
        });
      }
      throw error;
    } finally {
      runInAction(() => {
        if (operationId === this.activeMutationId) {
          this.isMutating = false;
          if (
            this.isScopeCurrent(scope) &&
            contextVersion !== this.contextVersion &&
            !this.accessDenied &&
            !this.pendingRefresh
          ) {
            void this.refresh().catch(() => undefined);
          }
        }
      });
    }
  }

  private async createEntry(kind: "text" | "work_item", value: string) {
    const { scope, contextVersion } = this.currentScope();
    const submittedValue = kind === "text" ? normalizeCurrentWorkText(value) : value;
    const key = `${scope.userId}:${scope.workspaceSlug}:${kind}:${submittedValue}`;
    const permissionGeneration = this.permissionGeneration;
    let request: TPendingCreate | undefined;
    const mutation = this.mutate((activeScope, _contextVersion, snapshot) => {
      const pending = this.pendingCreates.get(key);
      request = pending ?? {
        requestId: uuidv4(),
        revision: snapshot.revision,
      };
      this.pendingCreates.set(key, request);
      const data: TCurrentWorkCreateInput =
        kind === "text"
          ? { kind, text: submittedValue, request_id: request.requestId, expected_revision: request.revision }
          : { kind, issue_id: submittedValue, request_id: request.requestId, expected_revision: request.revision };
      return this.service.createEntry(activeScope.workspaceSlug, data);
    });
    const operationId = this.activeMutationId;
    try {
      await mutation;
      if (request && this.pendingCreates.get(key)?.requestId === request.requestId) this.pendingCreates.delete(key);
    } catch (error) {
      const status = responseStatus(error);
      const pending = this.pendingCreates.get(key);
      if (pending && request?.requestId === pending.requestId) {
        if (status === 409 && responseErrorCode(error) === "stale_revision" && this.snapshot) {
          request.revision = this.snapshot.revision;
        } else if (status === 404 && kind === "work_item") {
          const currentOperation =
            operationId !== undefined &&
            this.activeMutationId === operationId &&
            this.operationGeneration === operationId &&
            this.contextVersion === contextVersion &&
            this.permissionGeneration === permissionGeneration &&
            !this.activeMutationRefreshSuperseded &&
            this.isScopeCurrent(scope);
          if (currentOperation) {
            this.invalidateCurrentScope();
            void this.refresh().catch(() => undefined);
          }
        } else if (status !== undefined && status < 500) {
          this.pendingCreates.delete(key);
        }
      }
      throw error;
    }
  }

  private invalidateCurrentScope() {
    runInAction(() => {
      this.contextVersion += 1;
      this.refreshGeneration += 1;
      this.permissionGeneration += 1;
      this.operationGeneration += 1;
      this.activeMutationId = undefined;
      this.activeMutationRefreshSuperseded = false;
      this.confirmedSnapshot = undefined;
      this.confirmedReadGeneration = 0;
      this.pendingRefresh = undefined;
      this.pendingCreates.clear();
      this.snapshot = undefined;
      this.isLoading = false;
      this.isMutating = false;
      this.error = false;
      this.accessDenied = false;
    });
  }

  addText = async (text: string) => this.createEntry("text", text);
  addWorkItem = async (issueId: string) => this.createEntry("work_item", issueId);

  reorder = async (entryIds: string[]) =>
    this.mutate(
      (scope, _generation, snapshot) => this.service.reorder(scope.workspaceSlug, entryIds, snapshot.revision),
      (snapshot) => {
        const entriesById = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
        if (entryIds.length !== snapshot.entries.length || entryIds.some((entryId) => !entriesById.has(entryId))) {
          return snapshot;
        }
        return { ...snapshot, entries: entryIds.map((entryId) => entriesById.get(entryId)!) };
      }
    );

  removeEntry = async (entryId: string) =>
    this.mutate(
      (scope, _generation, snapshot) => this.service.removeEntry(scope.workspaceSlug, entryId, snapshot.revision),
      (snapshot) => ({ ...snapshot, entries: snapshot.entries.filter((entry) => entry.id !== entryId) })
    );
}

export type { TCurrentWorkEntry };
