/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type TDraggable = { element: Element; getInitialData: () => Record<string, unknown> };
type TDropTarget = {
  element: Element;
  canDrop: (args: { source: { data: Record<string, unknown> } }) => boolean;
  onDrop: (args: {
    source: { data: Record<string, unknown> };
    location: { current: { input: { clientY: number } } };
  }) => void;
};

const app = vi.hoisted(() => {
  let workspaceSlug = "old-workspace";
  let userId = "user-a";
  const store = {
    scope: { userId: "user-a", workspaceSlug: "old-workspace" } as
      | { userId: string; workspaceSlug: string }
      | undefined,
    snapshot: { revision: "1", entries: [{ id: "private-entry", kind: "text", text: "Old workspace secret" }] } as
      | {
          revision: string;
          entries: Array<
            | { id: string; kind: "text"; text: string }
            | {
                id: string;
                kind: "work_item";
                issue: { id: string; title: string; identifier: string; project_id: string };
              }
            | { id: string; kind: "work_item"; unavailable: true }
          >;
        }
      | undefined,
    isLoading: false,
    isMutating: false,
    error: false,
    accessDenied: false,
    contextVersion: 0,
    projectionVersion: 0,
    refreshEpoch: 0,
    setScope: vi.fn((scope: { userId: string; workspaceSlug: string } | undefined) => {
      if (store.scope?.userId === scope?.userId && store.scope?.workspaceSlug === scope?.workspaceSlug) return;
      store.scope = scope;
      store.contextVersion += 1;
      store.projectionVersion += 1;
      store.snapshot = undefined;
      store.isLoading = true;
      store.accessDenied = false;
    }),
    isScopeCurrent: vi.fn(
      (scope: { userId: string; workspaceSlug: string } | undefined) =>
        !!scope && store.scope?.userId === scope.userId && store.scope?.workspaceSlug === scope.workspaceSlug
    ),
    refresh: vi.fn(async () => {
      store.snapshot ??= { revision: "1", entries: [] };
      store.isLoading = false;
      store.error = false;
    }),
    search: vi.fn(
      async (_query: string) => [] as Array<{ id: string; title: string; identifier: string; project_id: string }>
    ),
    addWorkItem: vi.fn(async (_issueId: string): Promise<void> => Promise.resolve()),
    addText: vi.fn(async (_text: string) => undefined),
    reorder: vi.fn(async (_entryIds: string[]) => {}),
    removeEntry: vi.fn(async (_entryId: string) => {}),
  };
  return {
    store,
    draggables: new Map<Element, TDraggable>(),
    dropTargets: new Map<Element, TDropTarget>(),
    user: {
      get id() {
        return userId;
      },
    },
    workspaceSlug: () => workspaceSlug,
    setUserId: (value: string) => {
      userId = value;
    },
    setWorkspaceSlug: (value: string) => {
      workspaceSlug = value;
    },
  };
});

vi.mock("next/navigation", () => ({ useParams: () => ({ workspaceSlug: app.workspaceSlug() }) }));
vi.mock("mobx-react", () => ({ observer: (component: unknown) => component }));
vi.mock("@/hooks/store/user", () => ({ useUser: () => ({ data: app.user, isAuthenticated: true }) }));
vi.mock("@/hooks/store/use-current-work", () => ({ useCurrentWork: () => app.store }));
vi.mock("@atlaskit/pragmatic-drag-and-drop/combine", () => ({ combine: () => () => undefined }));
vi.mock("@atlaskit/pragmatic-drag-and-drop/element/adapter", () => ({
  draggable: (config: TDraggable) => {
    app.draggables.set(config.element, config);
    return () => undefined;
  },
  dropTargetForElements: (config: TDropTarget) => {
    app.dropTargets.set(config.element, config);
    return () => undefined;
  },
}));
vi.mock("@makeplane/propel/components/icon", () => ({ Icon: () => null }));
vi.mock("@makeplane/propel/icons", () => ({ DeleteOutline: () => null }));
vi.mock("@makeplane/propel/components/menu", () => ({
  Menu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MenuTrigger: ({ render }: { render: ReactNode }) => (
    <span
      onClick={(event) => {
        const menu = event.currentTarget.parentElement?.querySelector<HTMLElement>('[role="menu"]');
        menu?.removeAttribute("hidden");
      }}
    >
      {render}
    </span>
  ),
  MenuContent: ({ children }: { children: ReactNode }) => (
    <div role="menu" hidden>
      {children}
    </div>
  ),
  MenuItem: ({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) => (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={(event) => {
        onClick();
        event.currentTarget.closest('[role="menu"]')?.setAttribute("hidden", "");
      }}
    >
      {label}
    </button>
  ),
}));
vi.mock("@makeplane/propel/components/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="current-work-dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));
import { CurrentWorkSidebarSection, currentWorkTextError } from "../current-work";

function DestinationCommitProbe({ onCommit }: { onCommit: (text: string) => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const destination = app.workspaceSlug();
  const userId = app.user.id;
  useLayoutEffect(() => {
    if (destination === "new-workspace" || userId === "user-b") onCommit(rootRef.current?.textContent ?? "");
  }, [destination, onCommit, userId]);
  return (
    <div ref={rootRef}>
      <CurrentWorkSidebarSection />
    </div>
  );
}

function CurrentWorkCommitProbe({ onCommit }: { onCommit: (text: string) => void }) {
  useLayoutEffect(() => {
    onCommit(document.querySelector('[data-testid="current-work-dialog"]')?.textContent ?? "");
  });
  return <CurrentWorkSidebarSection />;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  app.draggables.clear();
  app.dropTargets.clear();
  app.setWorkspaceSlug("old-workspace");
  app.setUserId("user-a");
  app.store.scope = { userId: "user-a", workspaceSlug: "old-workspace" };
  app.store.snapshot = {
    revision: "1",
    entries: [{ id: "private-entry", kind: "text", text: "Old workspace secret" }],
  };
  app.store.isLoading = false;
  app.store.isMutating = false;
  app.store.error = false;
  app.store.accessDenied = false;
  app.store.contextVersion = 0;
  app.store.projectionVersion = 0;
  app.store.refreshEpoch = 0;
  app.store.setScope.mockClear();
  app.store.refresh.mockReset().mockImplementation(async () => {
    app.store.snapshot ??= { revision: "1", entries: [] };
    app.store.isLoading = false;
    app.store.error = false;
  });
  app.store.search.mockReset().mockResolvedValue([]);
  app.store.addWorkItem.mockReset().mockResolvedValue(undefined);
  app.store.addText.mockReset().mockResolvedValue(undefined);
  app.store.reorder.mockReset().mockResolvedValue(undefined);
  app.store.removeEntry.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Current Work scope rendering", () => {
  it("blocks picker opening during a mutation and shows one pending status for an add", async () => {
    const issue = { id: "issue-1", title: "Current issue", identifier: "ACME-1", project_id: "project-1" };
    const pendingAdd = deferred<void>();
    app.store.snapshot = { revision: "1", entries: [] };
    app.store.search.mockResolvedValueOnce([issue]);
    app.store.addWorkItem.mockImplementationOnce(() => {
      app.store.isMutating = true;
      return pendingAdd.promise.then(() => {
        app.store.isMutating = false;
        app.store.snapshot = { revision: "2", entries: [{ id: "linked-entry", kind: "work_item", issue }] };
      });
    });
    const view = render(<CurrentWorkSidebarSection />);

    const addButton = screen.getByRole("button", { name: "Add to Current Work" });
    app.store.isMutating = true;
    view.rerender(<CurrentWorkSidebarSection />);
    expect(addButton).toBeDisabled();
    fireEvent.click(addButton);
    expect(screen.queryByRole("combobox", { name: "Search by title or work item identifier" })).not.toBeInTheDocument();

    app.store.isMutating = false;
    view.rerender(<CurrentWorkSidebarSection />);
    fireEvent.click(addButton);
    const input = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    fireEvent.change(input, { target: { value: issue.title } });
    await waitFor(() => expect(screen.getByRole("option")).toHaveTextContent(issue.title));
    fireEvent.click(screen.getByRole("option"));
    view.rerender(<CurrentWorkSidebarSection />);

    expect(addButton).toBeDisabled();
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getAllByText("Adding to Current Work…", { exact: true })).toHaveLength(1);

    await act(async () => pendingAdd.resolve());
    view.rerender(<CurrentWorkSidebarSection />);
    expect(addButton).toBeEnabled();
    expect(screen.getAllByRole("link", { name: /Current issue/ })).toHaveLength(1);
  });

  it("shows loading and retry states without presenting a stale snapshot as ready", async () => {
    const refresh = deferred<void>();
    app.store.snapshot = {
      revision: "1",
      entries: [{ id: "private-entry", kind: "text", text: "Old workspace secret" }],
    };
    app.store.isLoading = true;
    app.store.refresh.mockImplementation(() => {
      app.store.isLoading = true;
      app.store.error = false;
      return refresh.promise;
    });
    const view = render(<CurrentWorkSidebarSection />);

    const section = screen.getByRole("region", { name: "Current Work" });
    const addButton = screen.getByRole("button", { name: "Add to Current Work" });
    expect(screen.getByText("Loading Current Work…")).toBeInTheDocument();
    expect(screen.queryByText("Old workspace secret")).not.toBeInTheDocument();
    expect(addButton).toBeDisabled();

    app.store.isLoading = false;
    app.store.error = true;
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.getByRole("button", { name: "Current Work unavailable. Retry" })).toBeInTheDocument();
    expect(screen.queryByText("Old workspace secret")).not.toBeInTheDocument();
    expect(addButton).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Current Work unavailable. Retry" }));
    expect(app.store.refresh).toHaveBeenCalledTimes(2);
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.getByText("Loading Current Work…")).toBeInTheDocument();
    await act(async () => refresh.resolve());
    app.store.snapshot = { revision: "2", entries: [] };
    app.store.isLoading = false;
    app.store.error = false;
    view.rerender(<CurrentWorkSidebarSection />);

    expect(section).toHaveAttribute("aria-busy", "false");
    expect(screen.getByText("Add a work item or a text entry")).toBeInTheDocument();
    expect(addButton).toBeEnabled();
  });

  it("hides the prior workspace snapshot in the first destination commit and renders without randomUUID", async () => {
    const randomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID");
    Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: undefined });
    let destinationCommit = "";
    const onCommit = (text: string) => {
      destinationCommit = text;
    };

    try {
      const view = render(<DestinationCommitProbe onCommit={onCommit} />);
      expect(screen.getByText("Old workspace secret")).toBeInTheDocument();

      app.setWorkspaceSlug("new-workspace");
      view.rerender(<DestinationCommitProbe onCommit={onCommit} />);

      expect(destinationCommit).not.toContain("Old workspace secret");
      await waitFor(() =>
        expect(app.store.setScope).toHaveBeenCalledWith({ userId: "user-a", workspaceSlug: "new-workspace" })
      );
      expect(screen.queryByText("Old workspace secret")).not.toBeInTheDocument();
    } finally {
      if (randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", randomUUID);
      else delete (globalThis.crypto as { randomUUID?: () => string }).randomUUID;
    }
  });

  it("hides the prior account snapshot in the first destination commit", async () => {
    let destinationCommit = "";
    const onCommit = (text: string) => {
      destinationCommit = text;
    };
    const view = render(<DestinationCommitProbe onCommit={onCommit} />);
    expect(screen.getByText("Old workspace secret")).toBeInTheDocument();

    app.setUserId("user-b");
    view.rerender(<DestinationCommitProbe onCommit={onCommit} />);

    expect(destinationCommit).not.toContain("Old workspace secret");
    await waitFor(() =>
      expect(app.store.setScope).toHaveBeenCalledWith({ userId: "user-b", workspaceSlug: "old-workspace" })
    );
    expect(screen.queryByText("Old workspace secret")).not.toBeInTheDocument();
  });

  it("does not let an old mutation callback close a destination dialog", async () => {
    const oldMutation = deferred<void>();
    app.store.addWorkItem.mockReturnValueOnce(oldMutation.promise);
    app.store.search.mockImplementation(async (query: string) => [
      { id: query, title: query, identifier: "CW-1", project_id: "project-1" },
    ]);
    const view = render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    const input = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    fireEvent.change(input, { target: { value: "old result" } });
    await waitFor(() => expect(screen.getByRole("option")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("option"));

    app.setWorkspaceSlug("new-workspace");
    view.rerender(<CurrentWorkSidebarSection />);
    await waitFor(() =>
      expect(app.store.isScopeCurrent({ userId: "user-a", workspaceSlug: "new-workspace" })).toBe(true)
    );
    await waitFor(() => expect(app.store.snapshot).toEqual({ revision: "1", entries: [] }));
    view.rerender(<CurrentWorkSidebarSection />);
    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    const destinationInput = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    fireEvent.change(destinationInput, { target: { value: "destination query" } });

    await act(async () => oldMutation.resolve());

    expect(screen.getByRole("combobox", { name: "Search by title or work item identifier" })).toHaveValue(
      "destination query"
    );
  });

  it("does not render delayed search results from the previous workspace", async () => {
    const oldSearch = deferred<Array<{ id: string; title: string; identifier: string; project_id: string }>>();
    const newSearch = deferred<Array<{ id: string; title: string; identifier: string; project_id: string }>>();
    app.store.search.mockReturnValueOnce(oldSearch.promise).mockReturnValueOnce(newSearch.promise);
    const view = render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "old query" },
    });
    await waitFor(() => expect(app.store.search).toHaveBeenCalledTimes(1));

    app.setWorkspaceSlug("new-workspace");
    view.rerender(<CurrentWorkSidebarSection />);
    await waitFor(() =>
      expect(app.store.isScopeCurrent({ userId: "user-a", workspaceSlug: "new-workspace" })).toBe(true)
    );
    await waitFor(() => expect(app.store.snapshot).toEqual({ revision: "1", entries: [] }));
    view.rerender(<CurrentWorkSidebarSection />);
    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "new query" },
    });
    await waitFor(() => expect(app.store.search).toHaveBeenCalledTimes(2));

    await act(async () => {
      newSearch.resolve([{ id: "new-result", title: "New result", identifier: "CW-2", project_id: "project-1" }]);
      oldSearch.resolve([
        { id: "old-result", title: "Private old result", identifier: "CW-1", project_id: "project-1" },
      ]);
    });

    expect(screen.getByRole("option")).toHaveTextContent("New result");
    expect(screen.queryByText("Private old result")).not.toBeInTheDocument();
  });

  it("clears an open picker when source access is denied", async () => {
    app.store.search.mockResolvedValue([
      { id: "revoked-issue", title: "Revoked private title", identifier: "CW-3", project_id: "project-1" },
    ]);
    const view = render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "revoked" },
    });
    await waitFor(() => expect(screen.getByText("Revoked private title")).toBeInTheDocument());

    app.store.accessDenied = true;
    app.store.contextVersion += 1;
    app.store.snapshot = undefined;
    view.rerender(<CurrentWorkSidebarSection />);

    expect(screen.queryByText("Revoked private title")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Search by title or work item identifier" })).not.toBeInTheDocument();
  });

  it("hides an open picker before permission revalidation results resolve", async () => {
    const delayedSearch = deferred<Array<{ id: string; title: string; identifier: string; project_id: string }>>();
    app.store.search.mockReturnValueOnce(delayedSearch.promise);
    const view = render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "private item" },
    });
    await waitFor(() => expect(app.store.search).toHaveBeenCalledTimes(1));

    app.store.contextVersion += 1;
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.queryByRole("combobox", { name: "Search by title or work item identifier" })).not.toBeInTheDocument();

    delayedSearch.resolve([
      { id: "revoked-issue", title: "Private result after refresh", identifier: "CW-4", project_id: "project-1" },
    ]);
    await act(async () => delayedSearch.promise);
    expect(screen.queryByText("Private result after refresh")).not.toBeInTheDocument();
  });

  it("hides a mounted picker while an ordinary GET settles and rejects a stale result/error after redaction", async () => {
    const issue = { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" };
    app.store.snapshot = {
      revision: "2",
      entries: [{ id: "linked-entry", kind: "work_item", issue }],
    };
    const delayedSearch = deferred<Array<{ id: string; title: string; identifier: string; project_id: string }>>();
    const pendingRefresh = deferred<void>();
    app.store.search
      .mockResolvedValueOnce([issue])
      .mockReturnValueOnce(delayedSearch.promise)
      .mockResolvedValueOnce([]);
    const view = render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    const input = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    fireEvent.change(input, { target: { value: "Private title" } });
    await waitFor(() => expect(screen.getByRole("option")).toHaveTextContent("Private title"));

    fireEvent.change(input, { target: { value: "Private title refreshed" } });
    await waitFor(() => expect(app.store.search).toHaveBeenCalledTimes(2));
    app.store.refresh.mockClear().mockImplementationOnce(() => {
      app.store.isLoading = true;
      app.store.error = false;
      return pendingRefresh.promise;
    });
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(app.store.refresh).toHaveBeenCalledTimes(1));
    view.rerender(<CurrentWorkSidebarSection />);

    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("dialog", { name: "Add to Current Work" })).not.toBeInTheDocument();
    expect(screen.queryByText("Private title")).not.toBeInTheDocument();

    app.store.snapshot = {
      revision: "3",
      entries: [{ id: "linked-entry", kind: "work_item", unavailable: true }],
    };
    app.store.isLoading = false;
    app.store.projectionVersion += 1;
    await act(async () => pendingRefresh.resolve());
    view.rerender(<CurrentWorkSidebarSection />);

    await waitFor(() => expect(app.store.search).toHaveBeenCalledTimes(3));
    const refreshedInput = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    expect(refreshedInput).toHaveValue("Private title refreshed");
    expect(screen.getByText("Work item unavailable", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("No work items found.", { exact: true })).toBeInTheDocument();

    await act(async () => {
      delayedSearch.reject(new Error("stale picker result failed"));
      await delayedSearch.promise.catch(() => undefined);
    });

    expect(screen.queryByText("Private title")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Search failed\. Retry$/ })).not.toBeInTheDocument();
  });

  it("never commits a search-only hit after refresh when the linked projection is unchanged", async () => {
    const issue = { id: "issue-1", title: "Search only private hit", identifier: "ACME-1", project_id: "project-1" };
    app.store.search.mockResolvedValueOnce([issue]);
    const committedDialogs: string[] = [];
    const onCommit = (text: string) => committedDialogs.push(text);
    const view = render(<CurrentWorkCommitProbe onCommit={onCommit} />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "search only" },
    });
    await waitFor(() => expect(screen.getByRole("option")).toHaveTextContent("Search only private hit"));

    app.store.isLoading = true;
    app.store.refreshEpoch += 1;
    view.rerender(<CurrentWorkCommitProbe onCommit={onCommit} />);
    expect(screen.queryByRole("option")).not.toBeInTheDocument();

    app.store.isLoading = false;
    view.rerender(<CurrentWorkCommitProbe onCommit={onCommit} />);

    expect(committedDialogs.at(-1)).not.toContain("Search only private hit");
    expect(screen.queryByRole("option", { name: /Search only private hit/ })).not.toBeInTheDocument();
  });

  it("shows the retry control when the current search request fails", async () => {
    app.store.search.mockRejectedValueOnce(new Error("search failed"));
    render(<CurrentWorkSidebarSection />);

    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
      target: { value: "current query" },
    });

    expect(await screen.findByRole("button", { name: /^Search failed\. Retry$/ })).toBeVisible();
    expect(screen.queryByText("No work items found.", { exact: true })).not.toBeInTheDocument();
  });

  it("requires an explicit keyboard selection and scrolls the active result into view", async () => {
    const results = Array.from({ length: 12 }, (_, index) => ({
      id: `issue-${index}`,
      title: `Issue result ${index}`,
      identifier: `CW-${index + 1}`,
      project_id: "project-1",
    }));
    app.store.search.mockResolvedValue(results);
    const scrollIntoView = vi.fn();
    const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });

    try {
      render(<CurrentWorkSidebarSection />);
      fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
      const input = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
      fireEvent.change(input, { target: { value: "Issue result" } });
      await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(12));

      fireEvent.keyDown(input, { key: "Enter" });
      expect(app.store.addWorkItem).not.toHaveBeenCalled();
      expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "false");

      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(input).toHaveAttribute("aria-activedescendant", "current-work-option-issue-0");
      expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
      expect(screen.getAllByRole("option")[0].tagName).toBe("LI");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(app.store.addWorkItem).toHaveBeenCalledWith("issue-0"));
    } finally {
      if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDescriptor);
      else delete (HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView;
    }
  });

  it("reorders the snapshot through keyboard movement and keeps focus on the moved row", async () => {
    const pendingReorder = deferred<void>();
    app.store.snapshot = {
      revision: "2",
      entries: [
        { id: "first-entry", kind: "text", text: "First" },
        { id: "second-entry", kind: "text", text: "Second" },
      ],
    };
    app.store.reorder.mockImplementationOnce((entryIds: string[]) => {
      app.store.isMutating = true;
      const entries = app.store.snapshot?.entries ?? [];
      app.store.snapshot = {
        revision: "2",
        entries: entryIds.flatMap((entryId) => entries.filter((entry) => entry.id === entryId)),
      };
      return pendingReorder.promise.then(() => {
        if (app.store.snapshot) app.store.snapshot = { ...app.store.snapshot, revision: "3" };
        app.store.isMutating = false;
      });
    });
    const view = render(<CurrentWorkSidebarSection />);

    const dragHandle = screen.getByRole("button", { name: "Drag First to reorder" });
    dragHandle.focus();
    fireEvent.keyDown(dragHandle, { key: " " });
    expect(dragHandle).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(dragHandle, { key: "ArrowDown" });

    expect(app.store.reorder).toHaveBeenCalledTimes(1);
    expect(app.store.reorder).toHaveBeenCalledWith(["second-entry", "first-entry"]);
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    expect(Array.from(document.querySelectorAll('[id^="current-work-entry-"]'), (row) => row.id)).toEqual([
      "current-work-entry-second-entry",
      "current-work-entry-first-entry",
    ]);
    expect(screen.getByRole("button", { name: "Drag First to reorder" })).toBeDisabled();
    await act(async () => pendingReorder.resolve());
    view.rerender(<CurrentWorkSidebarSection />);
    expect(Array.from(document.querySelectorAll('[id^="current-work-entry-"]'), (row) => row.id)).toEqual([
      "current-work-entry-second-entry",
      "current-work-entry-first-entry",
    ]);
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "false");
    expect(dragHandle).toHaveFocus();
    fireEvent.keyDown(dragHandle, { key: " " });
    expect(dragHandle).toHaveAttribute("aria-pressed", "false");
  });

  it.each([
    ["first", "last", "above", ["middle", "first", "last"]],
    ["first", "last", "below", ["middle", "last", "first"]],
    ["last", "first", "above", ["last", "first", "middle"]],
    ["last", "first", "below", ["first", "last", "middle"]],
  ] as const)(
    "dropping the %s row on the %s row, %s its middle, saves that order",
    (source, target, half, expected) => {
      const ids = {
        first: "240a5a6a-7a7a-4e4e-9b9b-000000000001",
        middle: "240a5a6a-7a7a-4e4e-9b9b-000000000002",
        last: "240a5a6a-7a7a-4e4e-9b9b-000000000003",
      };
      app.store.snapshot = {
        revision: "1",
        entries: (["first", "middle", "last"] as const).map((name) => ({ id: ids[name], kind: "text", text: name })),
      };
      render(<CurrentWorkSidebarSection />);
      const row = (name: keyof typeof ids) => document.getElementById(`current-work-entry-${ids[name]}`)!;
      vi.spyOn(row(target), "getBoundingClientRect").mockReturnValue({ top: 100, height: 20 } as DOMRect);
      const dragged = { data: app.draggables.get(row(source))!.getInitialData() };
      const dropTarget = app.dropTargets.get(row(target))!;

      expect(dropTarget.canDrop({ source: dragged })).toBe(true);
      dropTarget.onDrop({
        source: dragged,
        location: { current: { input: { clientY: half === "above" ? 105 : 115 } } },
      });

      expect(app.store.reorder).toHaveBeenCalledExactlyOnceWith(expected.map((name) => ids[name]));
    }
  );

  it("uses the row menu to reorder and does not steal focus after the user moves it", async () => {
    const pendingReorder = deferred<void>();
    app.store.snapshot = {
      revision: "2",
      entries: [
        { id: "first-entry", kind: "text", text: "First" },
        { id: "second-entry", kind: "text", text: "Second" },
        { id: "third-entry", kind: "text", text: "Third" },
      ],
    };
    app.store.reorder.mockImplementationOnce((entryIds: string[]) => {
      app.store.isMutating = true;
      const entries = app.store.snapshot?.entries ?? [];
      app.store.snapshot = {
        revision: "2",
        entries: entryIds.flatMap((entryId) => entries.filter((entry) => entry.id === entryId)),
      };
      return pendingReorder.promise.then(() => {
        if (app.store.snapshot) app.store.snapshot = { ...app.store.snapshot, revision: "3" };
        app.store.isMutating = false;
      });
    });
    const view = render(<CurrentWorkSidebarSection />);

    const secondRow = document.getElementById("current-work-entry-second-entry");
    expect(secondRow).not.toBeNull();
    fireEvent.click(within(secondRow!).getByRole("button", { name: "More actions" }));
    fireEvent.click(within(secondRow!).getByRole("menuitem", { name: "Move down" }));
    expect(within(secondRow!).queryByRole("menuitem", { name: "Move down" })).not.toBeInTheDocument();

    expect(app.store.reorder).toHaveBeenCalledTimes(1);
    expect(app.store.reorder).toHaveBeenCalledWith(["first-entry", "third-entry", "second-entry"]);
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Drag Second to reorder" })).toBeDisabled();
    expect(Array.from(document.querySelectorAll('[id^="current-work-entry-"]'), (row) => row.id)).toEqual([
      "current-work-entry-first-entry",
      "current-work-entry-third-entry",
      "current-work-entry-second-entry",
    ]);

    const currentWorkToggle = screen.getByRole("button", { name: "Current Work" });
    currentWorkToggle.focus();
    await act(async () => pendingReorder.resolve());
    view.rerender(<CurrentWorkSidebarSection />);

    expect(Array.from(document.querySelectorAll('[id^="current-work-entry-"]'), (row) => row.id)).toEqual([
      "current-work-entry-first-entry",
      "current-work-entry-third-entry",
      "current-work-entry-second-entry",
    ]);
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "false");
    expect(currentWorkToggle).toHaveFocus();
  });

  it("clears a title-bearing keyboard announcement when a linked row is redacted", () => {
    app.store.snapshot = {
      revision: "2",
      entries: [
        {
          id: "linked-entry",
          kind: "work_item",
          issue: { id: "issue-1", title: "Private title", identifier: "ACME-1", project_id: "project-1" },
        },
      ],
    };
    const view = render(<CurrentWorkSidebarSection />);
    const dragHandle = screen.getByRole("button", { name: "Drag ACME-1 Private title to reorder" });
    dragHandle.focus();
    fireEvent.keyDown(dragHandle, { key: " " });

    const row = document.getElementById("current-work-entry-linked-entry");
    expect(dragHandle).toHaveAttribute("aria-pressed", "true");
    expect(row?.querySelector('[role="status"]')).toHaveTextContent("Private title");

    app.store.snapshot = {
      revision: "3",
      entries: [{ id: "linked-entry", kind: "work_item", unavailable: true }],
    };
    app.store.projectionVersion += 1;
    view.rerender(<CurrentWorkSidebarSection />);

    const redactedHandle = screen.getByRole("button", { name: "Drag Work item unavailable to reorder" });
    expect(redactedHandle).toHaveAttribute("aria-pressed", "false");
    expect(redactedHandle).toHaveFocus();
    expect(row?.querySelector('[role="status"]')).toBeEmptyDOMElement();
  });

  it("does not wait for a later list update to restore focus after a failed removal", async () => {
    const pendingRemoval = deferred<void>();
    app.store.snapshot = {
      revision: "2",
      entries: [
        { id: "first-entry", kind: "text", text: "First" },
        { id: "second-entry", kind: "text", text: "Second" },
      ],
    };
    app.store.removeEntry.mockImplementationOnce((entryId: string) => {
      const snapshot = app.store.snapshot;
      if (snapshot) {
        app.store.isMutating = true;
        app.store.snapshot = {
          revision: snapshot.revision,
          entries: snapshot.entries.filter((entry) => entry.id !== entryId),
        };
      }
      return pendingRemoval.promise.catch((error: unknown) => {
        app.store.isLoading = true;
        app.store.isMutating = false;
        throw error;
      });
    });
    const view = render(<CurrentWorkSidebarSection />);

    const removeButton = screen.getByRole("button", { name: "Remove First from Current Work" });
    removeButton.focus();
    fireEvent.click(removeButton);

    expect(app.store.removeEntry).toHaveBeenCalledTimes(1);
    expect(app.store.removeEntry).toHaveBeenCalledWith("first-entry");
    view.rerender(<CurrentWorkSidebarSection />);
    expect(screen.queryByText("First")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    await act(async () => pendingRemoval.reject(new Error("stale revision")));
    view.rerender(<CurrentWorkSidebarSection />);

    expect(screen.queryByRole("button", { name: "Drag Second to reorder" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "true");
    app.store.snapshot = {
      revision: "2",
      entries: [
        { id: "first-entry", kind: "text", text: "First" },
        { id: "second-entry", kind: "text", text: "Second" },
      ],
    };
    app.store.isLoading = false;
    view.rerender(<CurrentWorkSidebarSection />);

    expect(screen.getByText("First")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Current Work" })).toHaveAttribute("aria-busy", "false");
    expect(document.getElementById("current-work-entry-first-entry")).not.toHaveFocus();
  });

  it.each(["first\u2028second", "\u2029private item"])(
    "shows text validation instead of sending invalid Unicode line breaks to search: %j",
    async (query) => {
      render(<CurrentWorkSidebarSection />);
      fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
      fireEvent.change(screen.getByRole("combobox", { name: "Search by title or work item identifier" }), {
        target: { value: query },
      });

      expect(await screen.findByRole("alert")).toHaveTextContent("single line");
      expect(app.store.search).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Add as text" })).not.toBeInTheDocument();
    }
  );

  it("rejects newline characters at the text validation boundary", () => {
    expect(currentWorkTextError("first\nsecond")).toBe("single_line");
  });

  it("matches JavaScript trim and code-point counting for the Unicode text boundary", () => {
    expect(currentWorkTextError("\uFEFF" + "𐐀".repeat(160))).toBeUndefined();
    expect(currentWorkTextError("𐐀".repeat(161))).toBe("max_length");
  });

  it("does not offer text fallback for a query until that exact query has settled", async () => {
    render(<CurrentWorkSidebarSection />);
    fireEvent.click(screen.getByRole("button", { name: "Add to Current Work" }));
    const input = screen.getByRole("combobox", { name: "Search by title or work item identifier" });
    fireEvent.change(input, { target: { value: "first query" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Add as text" })).toBeInTheDocument());

    fireEvent.change(input, { target: { value: "second query" } });

    expect(screen.queryByRole("button", { name: "Add as text" })).not.toBeInTheDocument();
  });
});
