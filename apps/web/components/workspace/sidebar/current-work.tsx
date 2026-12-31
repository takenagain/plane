/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/* oxlint-disable jsx-a11y/no-noninteractive-element-to-interactive-role -- WAI combobox listbox options keep focus on the input and use aria-activedescendant. */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { observer } from "mobx-react";
import { useParams } from "next/navigation";
import { v4 as uuidv4 } from "uuid";
import { dropTargetForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { Dialog, DialogContent, DialogTitle } from "@makeplane/propel/components/dialog";
import { useTranslation } from "@plane/i18n";
import { useCurrentWork } from "@/hooks/store/use-current-work";
import { useUser } from "@/hooks/store/user";
import { normalizeCurrentWorkText } from "@/store/current-work.store";
import type { TCurrentWorkIssue } from "@/services/current-work.service";
import { readCurrentWorkDragSource } from "./current-work.dnd";
import { CurrentWorkEntryRow } from "./current-work-entry";

const MAX_TEXT_LENGTH = 160;

type TRemovalFocus = { scopeKey: string; contextVersion: number; focusGeneration: number };

export function currentWorkTextError(value: string) {
  if (/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value)) return "single_line";
  const text = value.trim();
  if (!text) return undefined;
  if (Array.from(text).length > MAX_TEXT_LENGTH) return "max_length";
  return undefined;
}

export const CurrentWorkSidebarSection = observer(function CurrentWorkSidebarSection() {
  const { t } = useTranslation();
  const params = useParams();
  const workspaceSlug = params.workspaceSlug?.toString();
  const { data: user, isAuthenticated } = useUser();
  const store = useCurrentWork();
  const [expanded, setExpanded] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogContext, setDialogContext] = useState<{ scopeKey: string; contextVersion: number }>();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TCurrentWorkIssue[]>([]);
  const [resultsContext, setResultsContext] = useState<string>();
  const [searchState, setSearchState] = useState<"idle" | "loading" | "ready" | "error" | "invalid">("idle");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [message, setMessage] = useState("");
  const [submitError, setSubmitError] = useState(false);
  const [pendingAdd, setPendingAdd] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
  const [isTailDropTarget, setIsTailDropTarget] = useState(false);
  const listInstanceId = useMemo(
    () => `current-work-${user?.id ?? "guest"}-${workspaceSlug ?? ""}-${uuidv4()}`,
    [user?.id, workspaceSlug]
  );
  const plusRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchGeneration = useRef(0);
  const dialogGeneration = useRef(0);
  const pendingAddGeneration = useRef(0);
  const focusGeneration = useRef(0);
  const [pendingFocusRestore, setPendingFocusRestore] = useState<TRemovalFocus & { entryId: string }>();
  const [pendingAddFocus, setPendingAddFocus] = useState<TRemovalFocus>();
  const queryRef = useRef(query);
  queryRef.current = query;
  const requestedScope = isAuthenticated && user?.id && workspaceSlug ? { userId: user.id, workspaceSlug } : undefined;
  const scopeKey = requestedScope ? JSON.stringify([requestedScope.userId, requestedScope.workspaceSlug]) : undefined;
  const activeScopeKey = useRef(scopeKey);
  activeScopeKey.current = scopeKey;
  const currentScopeOwned = !!requestedScope && store.isScopeCurrent(requestedScope);
  const currentScopeReady =
    currentScopeOwned && !store.accessDenied && store.snapshot !== undefined && !store.isLoading && !store.error;
  const sectionLoading = !!requestedScope && (!currentScopeOwned || (store.isLoading && !store.accessDenied));
  const sectionRetryable = !!requestedScope && currentScopeOwned && store.error;
  const dialogReady =
    currentScopeReady &&
    dialogOpen &&
    dialogContext?.scopeKey === scopeKey &&
    dialogContext?.contextVersion === store.contextVersion;
  const contextForQuery = scopeKey
    ? `${scopeKey}\u0000${store.contextVersion}\u0000${store.projectionVersion}\u0000${store.refreshEpoch}\u0000${query}`
    : undefined;
  const visibleResults = dialogReady && !pendingAdd && contextForQuery === resultsContext ? results : [];
  const queryReady = dialogReady && !pendingAdd && contextForQuery === resultsContext && searchState === "ready";
  const textError = currentWorkTextError(query);
  const textErrorMessage =
    textError === "single_line"
      ? t("sidebar.current_work.text_error_single_line")
      : textError === "max_length"
        ? t("sidebar.current_work.text_error_max_length", { maxLength: MAX_TEXT_LENGTH })
        : undefined;

  const focusEntry = (entryId: string) => {
    document.getElementById(`current-work-entry-${entryId}`)?.focus();
  };

  const isCurrentContext = useCallback(
    (expectedScopeKey: string, expectedContextVersion: number, expectedDialogGeneration?: number) =>
      activeScopeKey.current === expectedScopeKey &&
      store.contextVersion === expectedContextVersion &&
      !store.accessDenied &&
      (expectedDialogGeneration === undefined || dialogGeneration.current === expectedDialogGeneration),
    [store]
  );

  useEffect(() => {
    if (!workspaceSlug || !user?.id || !isAuthenticated) {
      store.setScope(undefined);
      return;
    }
    store.setScope({ userId: user.id, workspaceSlug });
    void store.refresh().catch(() => undefined);
  }, [isAuthenticated, store, user?.id, workspaceSlug]);

  useEffect(() => {
    dialogGeneration.current += 1;
    pendingAddGeneration.current += 1;
    setDialogOpen(false);
    setDialogContext(undefined);
    setQuery("");
    setResults([]);
    setResultsContext(undefined);
    setActiveIndex(-1);
    setSearchState("idle");
    setSubmitError(false);
    setPendingAdd(false);
  }, [isAuthenticated, store.contextVersion, user?.id, workspaceSlug]);

  useEffect(() => {
    if (!workspaceSlug || !user?.id || !isAuthenticated) return;
    const refresh = () => void store.refresh().catch(() => undefined);
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [isAuthenticated, store, user?.id, workspaceSlug]);

  useEffect(() => {
    const onFocusIn = () => {
      focusGeneration.current += 1;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  useEffect(() => {
    if (!store.projectionVersion) return;
    setResults([]);
    setResultsContext(undefined);
    setActiveIndex(-1);
    setMessage("");
  }, [store.projectionVersion]);

  useLayoutEffect(() => {
    if (!pendingFocusRestore) return;
    // Reconciliation has already settled. A later refresh must not inherit this focus request.
    setPendingFocusRestore(undefined);
    if (
      !currentScopeReady ||
      store.isMutating ||
      !expanded ||
      dialogOpen ||
      pendingFocusRestore.scopeKey !== scopeKey ||
      pendingFocusRestore.contextVersion !== store.contextVersion ||
      pendingFocusRestore.focusGeneration !== focusGeneration.current
    ) {
      return;
    }
    const active = document.activeElement;
    if (active === document.body || rootRef.current?.contains(active)) focusEntry(pendingFocusRestore.entryId);
  }, [currentScopeReady, dialogOpen, expanded, pendingFocusRestore, scopeKey, store.contextVersion, store.isMutating]);

  useLayoutEffect(() => {
    if (!pendingAddFocus) return;
    if (
      pendingAddFocus.scopeKey !== scopeKey ||
      pendingAddFocus.contextVersion !== store.contextVersion ||
      pendingAddFocus.focusGeneration !== focusGeneration.current ||
      !expanded ||
      dialogOpen
    ) {
      setPendingAddFocus(undefined);
      return;
    }
    const add = plusRef.current;
    if (!currentScopeReady || store.isMutating || !add || add.disabled) return;
    setPendingAddFocus(undefined);
    const active = document.activeElement;
    if (store.snapshot?.entries.length === 0 && (active === document.body || rootRef.current?.contains(active))) {
      add.focus();
    }
  }, [
    currentScopeReady,
    dialogOpen,
    expanded,
    pendingAddFocus,
    scopeKey,
    store.contextVersion,
    store.isMutating,
    store.snapshot,
  ]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element || !workspaceSlug || !scopeKey || !currentScopeReady) return;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    return dropTargetForElements({
      element,
      canDrop: ({ source }) =>
        isCurrentContext(expectedScopeKey, expectedContextVersion) &&
        !store.isMutating &&
        readCurrentWorkDragSource(source.data, workspaceSlug)?.kind === "work_item",
      onDragEnter: () => {
        if (isCurrentContext(expectedScopeKey, expectedContextVersion) && !store.isMutating) {
          setMessage(t("sidebar.current_work.drop_to_add"));
        }
      },
      onDragLeave: () => {
        if (isCurrentContext(expectedScopeKey, expectedContextVersion)) setMessage("");
      },
      onDrop: ({ source }) => {
        if (!isCurrentContext(expectedScopeKey, expectedContextVersion) || store.isMutating) return;
        const marker = readCurrentWorkDragSource(source.data, workspaceSlug);
        if (marker?.kind !== "work_item") return;
        setExpanded(true);
        const operationId = ++pendingAddGeneration.current;
        setPendingAdd(true);
        void store
          .addWorkItem(marker.issueId)
          .then(
            () => {
              if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
                const updatedEntries = store.snapshot?.entries ?? [];
                const position =
                  updatedEntries.findIndex((entry) => "issue" in entry && entry.issue.id === marker.issueId) + 1;
                setMessage(
                  `${t("sidebar.current_work.work_item_added")} ${t("sidebar.current_work.entry_moved", {
                    position: position || updatedEntries.length,
                    count: updatedEntries.length,
                  })}`
                );
              }
            },
            () => {
              if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
                setMessage(t("sidebar.current_work.work_item_add_error"));
              }
            }
          )
          .finally(() => {
            if (operationId === pendingAddGeneration.current) setPendingAdd(false);
          });
      },
    });
  }, [currentScopeReady, isCurrentContext, scopeKey, store, store.contextVersion, t, workspaceSlug]);

  const currentIssueIds = useMemo(
    () =>
      new Set(
        (currentScopeReady ? (store.snapshot?.entries ?? []) : []).flatMap((entry) =>
          "issue" in entry ? [entry.issue.id] : []
        )
      ),
    [currentScopeReady, store.snapshot?.entries]
  );

  const runSearch = useCallback(
    async (
      searchText: string,
      signal?: AbortSignal,
      expectedScopeKey = scopeKey,
      expectedContextVersion = store.contextVersion,
      expectedDialogGeneration = dialogGeneration.current,
      expectedProjectionVersion = store.projectionVersion,
      expectedRefreshEpoch = store.refreshEpoch
    ) => {
      if (!expectedScopeKey || !requestedScope || !store.isScopeCurrent(requestedScope) || store.accessDenied) return;
      if (!searchText.trim()) {
        searchGeneration.current += 1;
        setResults([]);
        setResultsContext(undefined);
        setSearchState("idle");
        return;
      }
      if (currentWorkTextError(searchText)) {
        searchGeneration.current += 1;
        setResults([]);
        setResultsContext(undefined);
        setSearchState("invalid");
        return;
      }
      const generation = ++searchGeneration.current;
      setSearchState("loading");
      try {
        const found = await store.search(searchText, signal ?? new AbortController().signal);
        if (
          generation !== searchGeneration.current ||
          queryRef.current !== searchText ||
          signal?.aborted ||
          store.projectionVersion !== expectedProjectionVersion ||
          store.refreshEpoch !== expectedRefreshEpoch ||
          !isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)
        ) {
          return;
        }
        setResults(found);
        setResultsContext(
          `${expectedScopeKey}\u0000${expectedContextVersion}\u0000${expectedProjectionVersion}\u0000${expectedRefreshEpoch}\u0000${searchText}`
        );
        setActiveIndex(-1);
        setSearchState("ready");
      } catch {
        if (
          signal?.aborted ||
          generation !== searchGeneration.current ||
          queryRef.current !== searchText ||
          store.projectionVersion !== expectedProjectionVersion ||
          store.refreshEpoch !== expectedRefreshEpoch ||
          !isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)
        ) {
          return;
        }
        setSearchState("error");
      }
    },
    [
      isCurrentContext,
      requestedScope?.userId,
      requestedScope?.workspaceSlug,
      scopeKey,
      store,
      store.contextVersion,
      store.projectionVersion,
      store.refreshEpoch,
    ]
  );

  useEffect(() => {
    if (!dialogReady || !scopeKey) return;
    if (textError) {
      setResults([]);
      setResultsContext(undefined);
      setSearchState("invalid");
      return;
    }
    const controller = new AbortController();
    const expectedContextVersion = store.contextVersion;
    const expectedDialogGeneration = dialogGeneration.current;
    setResults([]);
    setResultsContext(undefined);
    setSearchState(query.trim() ? "loading" : "idle");
    const timeout = window.setTimeout(
      () =>
        void runSearch(
          query,
          controller.signal,
          scopeKey,
          expectedContextVersion,
          expectedDialogGeneration,
          store.projectionVersion,
          store.refreshEpoch
        ),
      250
    );
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [
    dialogReady,
    query,
    runSearch,
    scopeKey,
    store.contextVersion,
    store.projectionVersion,
    store.refreshEpoch,
    textError,
  ]);

  useEffect(() => {
    if (activeIndex < 0) return;
    const activeOption = visibleResults[activeIndex];
    if (activeOption) {
      document.getElementById(`current-work-option-${activeOption.id}`)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeIndex, visibleResults]);

  const closeDialog = (
    expectedScopeKey = scopeKey,
    expectedContextVersion = store.contextVersion,
    expectedDialogGeneration = dialogGeneration.current
  ) => {
    if (!expectedScopeKey || !isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)) {
      return;
    }
    dialogGeneration.current += 1;
    setDialogOpen(false);
    setDialogContext(undefined);
    setQuery("");
    setResults([]);
    setResultsContext(undefined);
    setSearchState("idle");
    setSubmitError(false);
    window.setTimeout(() => {
      if (activeScopeKey.current === expectedScopeKey && store.contextVersion === expectedContextVersion) {
        plusRef.current?.focus();
      }
    }, 0);
  };

  const addIssue = async (issueId: string) => {
    if (!scopeKey || !dialogReady || store.isMutating || searchState !== "ready" || resultsContext !== contextForQuery)
      return;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    const expectedDialogGeneration = dialogGeneration.current;
    const operationId = ++pendingAddGeneration.current;
    const selectedIssue = visibleResults.find((issue) => issue.id === issueId);
    if (!selectedIssue) return;
    setPendingAdd(true);
    try {
      await store.addWorkItem(issueId);
      if (!isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)) return;
      const updatedEntries = store.snapshot?.entries ?? [];
      const position = updatedEntries.findIndex((entry) => "issue" in entry && entry.issue.id === issueId) + 1;
      setMessage(
        `${t("sidebar.current_work.work_item_added")} ${t("sidebar.current_work.entry_moved", {
          position: position || updatedEntries.length,
          count: updatedEntries.length,
        })}`
      );
      closeDialog(expectedScopeKey, expectedContextVersion, expectedDialogGeneration);
    } catch {
      if (isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)) setSubmitError(true);
    } finally {
      if (operationId === pendingAddGeneration.current) setPendingAdd(false);
    }
  };

  const addText = async () => {
    if (!scopeKey || !dialogReady || textError || store.isMutating || !queryReady || !query.trim()) return;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    const expectedDialogGeneration = dialogGeneration.current;
    const operationId = ++pendingAddGeneration.current;
    const text = query;
    setPendingAdd(true);
    try {
      await store.addText(text);
      if (!isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)) return;
      const updatedEntries = store.snapshot?.entries ?? [];
      const normalizedText = normalizeCurrentWorkText(text);
      let position = updatedEntries.length;
      for (let index = updatedEntries.length - 1; index >= 0; index -= 1) {
        const entry = updatedEntries[index];
        if (entry?.kind === "text" && entry.text === normalizedText) {
          position = index + 1;
          break;
        }
      }
      setMessage(
        `${t("sidebar.current_work.text_added")} ${t("sidebar.current_work.entry_moved", {
          position: position || updatedEntries.length,
          count: updatedEntries.length,
        })}`
      );
      closeDialog(expectedScopeKey, expectedContextVersion, expectedDialogGeneration);
    } catch {
      if (isCurrentContext(expectedScopeKey, expectedContextVersion, expectedDialogGeneration)) setSubmitError(true);
    } finally {
      if (operationId === pendingAddGeneration.current) setPendingAdd(false);
    }
  };

  const moveEntry = async (entryId: string, delta: -1 | 1): Promise<boolean> => {
    if (!scopeKey || !currentScopeReady) return false;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    const entries = store.snapshot?.entries ?? [];
    const index = entries.findIndex((entry) => entry.id === entryId);
    const nextIndex = index + delta;
    if (index < 0 || nextIndex < 0 || nextIndex >= entries.length) return false;
    const next = entries.map((entry) => entry.id);
    [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
    const expectedFocusGeneration = focusGeneration.current;
    const mutation = store.reorder(next);
    try {
      await mutation;
      if (!isCurrentContext(expectedScopeKey, expectedContextVersion)) return false;
      setMessage(t("sidebar.current_work.entry_moved", { position: nextIndex + 1, count: entries.length }));
      return focusGeneration.current === expectedFocusGeneration;
    } catch {
      if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
        setMessage(t("sidebar.current_work.reorder_error"));
        return focusGeneration.current === expectedFocusGeneration;
      }
      return false;
    }
  };

  const removeEntry = async (entryId: string, index: number, restoreFocus = false) => {
    if (!scopeKey || !currentScopeReady) return;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    const nextEntries = (store.snapshot?.entries ?? []).filter((entry) => entry.id !== entryId);
    const focusTarget = nextEntries[index] ?? nextEntries[index - 1];
    const active = document.activeElement;
    // A touch activation can leave focus on the body without ever focusing the remove button.
    const keepFocus = restoreFocus || !!rootRef.current?.contains(active) || (!focusTarget && active === document.body);
    const mutation = store.removeEntry(entryId);
    if (keepFocus && focusTarget) focusEntry(focusTarget.id);
    const focus = { scopeKey, contextVersion: expectedContextVersion, focusGeneration: focusGeneration.current };
    try {
      await mutation;
      if (!isCurrentContext(expectedScopeKey, expectedContextVersion)) return;
      setMessage(t("sidebar.current_work.entry_removed"));
      if (keepFocus && focusGeneration.current === focus.focusGeneration) {
        // Add stays disabled until the removal settles and React commits the empty list.
        if (!focusTarget) setPendingAddFocus(focus);
        else if (rootRef.current?.contains(document.activeElement)) focusEntry(focusTarget.id);
      }
    } catch {
      if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
        setMessage(t("sidebar.current_work.update_error"));
        if (keepFocus) setPendingFocusRestore({ ...focus, entryId });
      }
    }
  };

  const reorderFromDrop = useCallback(
    (sourceId: string, targetId: string, after: boolean) => {
      if (!scopeKey || !currentScopeReady || store.isMutating) return;
      const expectedScopeKey = scopeKey;
      const expectedContextVersion = store.contextVersion;
      const next = (store.snapshot?.entries ?? []).map((entry) => entry.id);
      const sourceIndex = next.indexOf(sourceId);
      if (sourceIndex < 0 || !next.includes(targetId)) return;
      next.splice(sourceIndex, 1);
      const targetIndex = next.indexOf(targetId);
      next.splice(targetIndex + (after ? 1 : 0), 0, sourceId);
      const keepFocus = !!rootRef.current?.contains(document.activeElement);
      const expectedFocusGeneration = focusGeneration.current;
      const mutation = store.reorder(next);
      if (keepFocus) focusEntry(sourceId);
      void mutation.then(
        () => {
          if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
            if (
              keepFocus &&
              focusGeneration.current === expectedFocusGeneration &&
              rootRef.current?.contains(document.activeElement)
            )
              focusEntry(sourceId);
            setMessage(
              t("sidebar.current_work.entry_moved", { position: next.indexOf(sourceId) + 1, count: next.length })
            );
          }
        },
        () => {
          if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
            if (
              keepFocus &&
              focusGeneration.current === expectedFocusGeneration &&
              rootRef.current?.contains(document.activeElement)
            )
              focusEntry(sourceId);
            setMessage(t("sidebar.current_work.reorder_error"));
          }
        }
      );
    },
    [
      currentScopeReady,
      isCurrentContext,
      scopeKey,
      store,
      store.contextVersion,
      store.isMutating,
      store.snapshot?.entries,
      t,
    ]
  );

  const reorderToEnd = useCallback(
    (entryId: string) => {
      if (!scopeKey || !currentScopeReady || store.isMutating) return;
      const expectedScopeKey = scopeKey;
      const expectedContextVersion = store.contextVersion;
      const next = (store.snapshot?.entries ?? []).map((entry) => entry.id);
      const sourceIndex = next.indexOf(entryId);
      if (sourceIndex < 0 || sourceIndex === next.length - 1) return;
      next.splice(sourceIndex, 1);
      next.push(entryId);
      const keepFocus = !!rootRef.current?.contains(document.activeElement);
      const expectedFocusGeneration = focusGeneration.current;
      const mutation = store.reorder(next);
      if (keepFocus) focusEntry(entryId);
      void mutation.then(
        () => {
          if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
            if (
              keepFocus &&
              focusGeneration.current === expectedFocusGeneration &&
              rootRef.current?.contains(document.activeElement)
            )
              focusEntry(entryId);
            setMessage(t("sidebar.current_work.entry_moved", { position: next.length, count: next.length }));
          }
        },
        () => {
          if (isCurrentContext(expectedScopeKey, expectedContextVersion)) {
            if (
              keepFocus &&
              focusGeneration.current === expectedFocusGeneration &&
              rootRef.current?.contains(document.activeElement)
            )
              focusEntry(entryId);
            setMessage(t("sidebar.current_work.reorder_error"));
          }
        }
      );
    },
    [
      currentScopeReady,
      isCurrentContext,
      scopeKey,
      store,
      store.contextVersion,
      store.isMutating,
      store.snapshot?.entries,
      t,
    ]
  );

  useEffect(() => {
    const element = tailRef.current;
    if (!element || !workspaceSlug || !scopeKey || !currentScopeReady || !expanded) return;
    const expectedScopeKey = scopeKey;
    const expectedContextVersion = store.contextVersion;
    const cleanup = dropTargetForElements({
      element,
      canDrop: ({ source }) => {
        const marker = readCurrentWorkDragSource(source.data, workspaceSlug, listInstanceId);
        return (
          isCurrentContext(expectedScopeKey, expectedContextVersion) && !store.isMutating && marker?.kind === "entry"
        );
      },
      onDragEnter: () => {
        if (isCurrentContext(expectedScopeKey, expectedContextVersion) && !store.isMutating) setIsTailDropTarget(true);
      },
      onDragLeave: () => setIsTailDropTarget(false),
      onDrop: ({ source }) => {
        setIsTailDropTarget(false);
        if (!isCurrentContext(expectedScopeKey, expectedContextVersion) || store.isMutating) return;
        const marker = readCurrentWorkDragSource(source.data, workspaceSlug, listInstanceId);
        if (marker?.kind === "entry") reorderToEnd(marker.entryId);
      },
    });
    return () => {
      cleanup();
      setIsTailDropTarget(false);
    };
  }, [
    currentScopeReady,
    isCurrentContext,
    listInstanceId,
    reorderToEnd,
    expanded,
    scopeKey,
    store,
    store.contextVersion,
    workspaceSlug,
  ]);

  const entries = currentScopeReady ? (store.snapshot?.entries ?? []) : [];
  const openDialog = () => {
    if (!currentScopeReady || !scopeKey || store.isMutating) return;
    dialogGeneration.current += 1;
    const expectedDialogGeneration = dialogGeneration.current;
    const expectedContextVersion = store.contextVersion;
    setDialogContext({ scopeKey, contextVersion: expectedContextVersion });
    setQuery("");
    setResults([]);
    setResultsContext(undefined);
    setSearchState("idle");
    setActiveIndex(-1);
    setSearchState("idle");
    setSubmitError(false);
    setDialogOpen(true);
    window.setTimeout(() => {
      if (isCurrentContext(scopeKey, expectedContextVersion, expectedDialogGeneration)) inputRef.current?.focus();
    }, 0);
  };

  return (
    <section
      ref={rootRef}
      aria-label={t("sidebar.current_work.title")}
      aria-busy={sectionLoading || (currentScopeReady && store.isMutating)}
      className="flex flex-col gap-1"
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="current-work-list"
          className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-left text-body-sm-medium text-primary hover:bg-surface-2"
          onClick={() => setExpanded((value) => !value)}
        >
          <span aria-hidden="true" className="inline-flex size-4 items-center justify-center">
            {expanded ? "⌄" : "›"}
          </span>
          <span className="truncate">{t("sidebar.current_work.title")}</span>
        </button>
        {requestedScope && (
          <button
            ref={plusRef}
            type="button"
            aria-label={t("sidebar.current_work.add")}
            disabled={!currentScopeReady || store.isMutating}
            className="flex size-7 items-center justify-center rounded text-secondary hover:bg-surface-2 hover:text-primary focus-visible:outline focus-visible:outline-2 disabled:cursor-wait"
            onClick={openDialog}
          >
            <span aria-hidden="true" className="text-lg leading-none">
              +
            </span>
          </button>
        )}
      </div>
      {expanded && (
        <div id="current-work-list" className="flex flex-col gap-1 pl-4">
          {sectionLoading && (
            <p className="px-2 py-1 text-body-xs-regular text-tertiary">{t("sidebar.current_work.loading")}</p>
          )}
          {sectionRetryable && (
            <button
              type="button"
              className="px-2 py-1 text-left text-body-xs-regular text-tertiary"
              onClick={() => void store.refresh().catch(() => undefined)}
            >
              {t("sidebar.current_work.unavailable_retry")}
            </button>
          )}
          {currentScopeReady && entries.length === 0 && (
            <p className="px-2 py-1 text-body-xs-regular text-tertiary">{t("sidebar.current_work.empty")}</p>
          )}
          {entries.map((entry, index) => (
            <CurrentWorkEntryRow
              key={entry.id}
              entry={entry}
              index={index}
              count={entries.length}
              workspaceSlug={workspaceSlug ?? ""}
              listInstanceId={listInstanceId}
              projectionVersion={store.projectionVersion}
              isMutating={currentScopeReady && store.isMutating}
              onMove={moveEntry}
              onRemove={(entryId, entryIndex, restoreFocus) => void removeEntry(entryId, entryIndex, restoreFocus)}
              onDropReorder={reorderFromDrop}
            />
          ))}
          {currentScopeReady && pendingAdd && (
            <p className="px-2 py-1 text-body-xs-regular text-tertiary">{t("sidebar.current_work.adding")}</p>
          )}
          <div
            ref={tailRef}
            aria-hidden="true"
            className={`h-2 rounded ${isTailDropTarget ? "bg-accent-primary/30" : ""}`}
          />
          <p role="status" aria-live="polite" className="sr-only">
            {message}
          </p>
        </div>
      )}

      <Dialog
        open={dialogReady}
        onOpenChange={(open) => {
          if (!scopeKey || !currentScopeReady) return;
          if (open) openDialog();
          else closeDialog(scopeKey, store.contextVersion, dialogGeneration.current);
        }}
      >
        <DialogContent size="md" aria-label={t("sidebar.current_work.add")}>
          <div className="sr-only">
            <DialogTitle>{t("sidebar.current_work.add")}</DialogTitle>
          </div>
          <div className="flex flex-col gap-3">
            <label htmlFor="current-work-search" className="text-body-sm-medium text-primary">
              {t("sidebar.current_work.search_label")}
            </label>
            <input
              ref={inputRef}
              id="current-work-search"
              role="combobox"
              aria-label={t("sidebar.current_work.search_aria")}
              aria-autocomplete="list"
              aria-expanded={visibleResults.length > 0}
              aria-controls="current-work-results"
              aria-activedescendant={
                activeIndex >= 0 && visibleResults[activeIndex]
                  ? `current-work-option-${visibleResults[activeIndex].id}`
                  : undefined
              }
              aria-invalid={!!textError}
              aria-describedby="current-work-query-hint"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setResults([]);
                setResultsContext(undefined);
                setSearchState("idle");
                setActiveIndex(-1);
                setSubmitError(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" && visibleResults.length) {
                  event.preventDefault();
                  setActiveIndex((index) => Math.min(index < 0 ? 0 : index + 1, visibleResults.length - 1));
                } else if (event.key === "ArrowUp" && visibleResults.length) {
                  event.preventDefault();
                  setActiveIndex((index) => (index < 0 ? visibleResults.length - 1 : Math.max(index - 1, 0)));
                } else if (event.key === "Enter" && activeIndex >= 0 && visibleResults[activeIndex]) {
                  event.preventDefault();
                  if (!currentIssueIds.has(visibleResults[activeIndex].id)) {
                    void addIssue(visibleResults[activeIndex].id);
                  }
                }
              }}
              className="h-10 rounded border border-subtle bg-surface-1 px-3 text-body-sm-regular text-primary outline-none focus:border-strong"
            />
            {currentScopeReady && dialogOpen && searchState === "loading" && (
              <p role="status" className="text-body-xs-regular text-tertiary">
                {t("sidebar.current_work.searching")}
              </p>
            )}
            {currentScopeReady && dialogOpen && searchState === "error" && (
              <button
                type="button"
                className="text-left text-body-xs-regular text-tertiary underline"
                onClick={() => void runSearch(query)}
              >
                {t("sidebar.current_work.search_retry")}
              </button>
            )}
            {currentScopeReady && dialogOpen && searchState === "invalid" && (
              <p id="current-work-query-hint" role="alert" className="text-danger text-body-xs-regular">
                {textErrorMessage}
              </p>
            )}
            {currentScopeReady && dialogOpen && searchState !== "invalid" && (
              <p id="current-work-query-hint" className="text-body-xs-regular text-tertiary">
                {t("sidebar.current_work.character_count", {
                  count: Array.from(query.trim()).length,
                  maxLength: MAX_TEXT_LENGTH,
                })}
              </p>
            )}
            {currentScopeReady && dialogOpen && store.isMutating && !pendingAdd && (
              <p role="status" className="text-body-xs-regular text-tertiary">
                {t("sidebar.current_work.adding")}
              </p>
            )}
            {currentScopeReady && dialogOpen && queryReady && visibleResults.length === 0 && query.trim() && (
              <div className="flex flex-col gap-2">
                <p className="text-body-xs-regular text-tertiary">{t("sidebar.current_work.no_results")}</p>
                <button
                  type="button"
                  disabled={!!textError || store.isMutating || !queryReady}
                  className="self-start rounded bg-accent-primary px-3 py-2 text-body-xs-medium text-on-color"
                  onClick={() => void addText()}
                >
                  {t("sidebar.current_work.add_as_text")}
                </button>
              </div>
            )}
            {visibleResults.length > 0 && (
              <ul
                id="current-work-results"
                role="listbox"
                aria-label={t("sidebar.current_work.search_results")}
                className="max-h-72 overflow-y-auto"
              >
                {visibleResults.map((issue, index) => {
                  const alreadyAdded = currentIssueIds.has(issue.id);
                  return (
                    <li
                      key={issue.id}
                      id={`current-work-option-${issue.id}`}
                      role="option"
                      aria-selected={activeIndex === index}
                      aria-disabled={alreadyAdded || store.isMutating}
                      className={`flex cursor-pointer items-center justify-between rounded px-3 py-2 text-body-sm-regular aria-disabled:cursor-not-allowed aria-disabled:text-tertiary ${activeIndex === index ? "bg-surface-2" : ""}`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (!alreadyAdded && !store.isMutating) void addIssue(issue.id);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium">{issue.identifier}</span> {issue.title}
                      </span>
                      {alreadyAdded && (
                        <span className="ml-2 shrink-0 text-body-xs-regular text-tertiary">
                          {t("sidebar.current_work.already_added")}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {submitError && (
              <p role="alert" className="text-danger text-body-xs-regular">
                {t("sidebar.current_work.add_error")}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </section>
  );
});
