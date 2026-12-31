/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/* oxlint-disable no-await-in-loop -- each key is pressed after the move before it was saved. */

// The real section, row and store. Only the network service and the signed-in user are replaced, and the service answers when a test says so.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TCurrentWorkEntry, TCurrentWorkSnapshot } from "@/services/current-work.service";
import { CurrentWorkStore } from "@/store/current-work.store";
import { CurrentWorkSidebarSection } from "../current-work";

type TAnswer = { resolve: (snapshot: TCurrentWorkSnapshot) => void; reject: (error: unknown) => void };
const service = vi.hoisted(() => ({
  list: [] as TCurrentWorkEntry[],
  listError: undefined as unknown,
  calls: [] as string[][],
  answers: [] as TAnswer[],
  removals: [] as Array<TAnswer & { id: string }>,
  revision: 1,
}));
const app = vi.hoisted(() => ({ store: undefined as unknown }));
const identity = observable({ workspaceSlug: "acme", userId: "user" });
const snapshot = (): TCurrentWorkSnapshot => ({
  revision: String(service.revision),
  entries: service.list.map((entry) => ({ ...entry })),
});

vi.mock("@/services/current-work.service", () => ({
  CurrentWorkService: class {
    getList = async () => {
      if (service.listError) throw service.listError;
      return snapshot();
    };
    removeEntry = (_workspaceSlug: string, id: string) =>
      new Promise<TCurrentWorkSnapshot>((resolve, reject) => service.removals.push({ id, resolve, reject }));
    reorder = (_workspaceSlug: string, entryIds: string[]) => {
      service.calls.push(entryIds);
      return new Promise<TCurrentWorkSnapshot>((resolve, reject) => service.answers.push({ resolve, reject }));
    };
  },
}));
vi.mock("@/hooks/store/use-current-work", () => ({ useCurrentWork: () => app.store }));
vi.mock("@/hooks/store/user", () => ({ useUser: () => ({ data: { id: identity.userId }, isAuthenticated: true }) }));
vi.mock("next/navigation", () => ({ useParams: () => ({ workspaceSlug: identity.workspaceSlug }) }));

const text = (id: string): TCurrentWorkEntry => ({ id, kind: "text", text: `Note ${id}` });
const linked: TCurrentWorkEntry = {
  id: "x",
  kind: "work_item",
  issue: { id: "issue", title: "Private title", identifier: "CW-1", project_id: "project" },
};
const redacted: TCurrentWorkEntry = { id: "x", kind: "work_item", unavailable: true };

const store = () => app.store as CurrentWorkStore;
const handle = (id: string) => {
  const found = document.querySelector<HTMLButtonElement>(`[id="current-work-entry-${id}"] button[aria-pressed]`);
  if (!found) throw new Error(`No drag handle for ${id}`);
  return found;
};
const lifted = (id: string) => handle(id).getAttribute("aria-pressed");
const order = () =>
  Array.from(document.querySelectorAll('[id^="current-work-entry-"]'), (row) => row.id.split("-").at(-1)).join("");
const busy = () => document.querySelector("section")?.getAttribute("aria-busy");
const press = (id: string, key: string) => fireEvent.keyDown(handle(id), { key });

// A browser takes focus from a control that becomes disabled, and may or may not report a blur. happy-dom does neither, so a test plays it.
type TLeave = "blur" | "silent";
const loseFocusToDisabledHandle = (how: TLeave) => {
  // For a move down React puts the row itself at its new place, and that already took focus without an event.
  if (document.activeElement === document.body) return;
  const active = document.activeElement as HTMLButtonElement;
  expect(active.disabled).toBe(true);
  const hide = (event: Event) => event.stopImmediatePropagation();
  if (how === "silent") for (const type of ["blur", "focusout"]) window.addEventListener(type, hide, true);
  // happy-dom ignores blur() on a disabled control. Only the property is hidden, only for this call.
  Object.defineProperty(active, "disabled", { value: false, configurable: true });
  act(() => active.blur());
  delete (active as { disabled?: boolean }).disabled;
  for (const type of ["blur", "focusout"]) window.removeEventListener(type, hide, true);
  expect(document.activeElement).toBe(document.body);
};
const settle = async (outcome: "saved" | { status: number } = "saved") => {
  const answer = service.answers.shift();
  const entryIds = service.calls.at(-1);
  if (!answer || !entryIds) throw new Error("No move is waiting");
  await act(async () => {
    if (outcome === "saved") {
      service.list = entryIds.flatMap((id) => service.list.filter((entry) => entry.id === id));
      service.revision += 1;
      answer.resolve(snapshot());
    } else answer.reject(outcome);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  });
};
const start = async (...list: TCurrentWorkEntry[]) => {
  Object.assign(service, { list, listError: undefined, calls: [], answers: [], removals: [], revision: 1 });
  identity.workspaceSlug = "acme";
  identity.userId = "user";
  app.store = new CurrentWorkStore();
  const view = render(<CurrentWorkSidebarSection />);
  await vi.waitFor(() => expect([busy(), order()]).toEqual(["false", list.map((entry) => entry.id).join("")]));
  return view;
};
const lift = (id: string) => {
  act(() => handle(id).focus());
  press(id, " ");
  expect(lifted(id)).toBe("true");
};
const move = (id: string, key: "ArrowUp" | "ArrowDown", how: TLeave) => {
  press(id, key);
  expect([busy(), handle(id).disabled]).toEqual(["true", true]);
  loseFocusToDisabledHandle(how);
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const addButton = () => screen.getByRole("button", { name: "Add to Current Work" });
const removeButton = (id: string) => screen.getByRole("button", { name: `Remove Note ${id} from Current Work` });
const beginRemoval = (id: string, how: TLeave | "touch" = "silent") => {
  const button = removeButton(id);
  act(() => {
    if (how !== "touch") button.focus();
    fireEvent.click(button);
    if (how === "blur") button.blur();
  });
  expect(button).not.toBeInTheDocument();
  expect(addButton()).toBeDisabled();
};
const finishRemoval = async () => {
  const removal = service.removals.shift();
  if (!removal) throw new Error("No removal is waiting");
  await act(async () => {
    service.list = service.list.filter((entry) => entry.id !== removal.id);
    service.revision += 1;
    removal.resolve(snapshot());
  });
};

const rejectRemoval = async () => {
  const removal = service.removals.shift();
  if (!removal) throw new Error("No removal is waiting");
  await act(async () => removal.reject({ status: 409 }));
};

const refreshList = async () => {
  service.revision += 1;
  await act(async () => store().refresh());
};

describe("focus after Current Work removal", () => {
  it.each([
    { ids: ["a"], how: "blur" },
    { ids: ["a", "b"], how: "silent" },
  ] as const)("focuses the restored row after a rejected removal ($how, $ids)", async ({ ids, how }) => {
    await start(...ids.map(text));
    beginRemoval("a", how);
    await rejectRemoval();

    expect(order()).toBe(ids.join(""));
    expect(addButton()).toBeEnabled();
    expect(screen.getByText("Current Work could not be updated. Try again.")).toHaveAttribute("role", "status");
    const restored = document.getElementById("current-work-entry-a");
    expect(restored).toHaveFocus();

    act(() => restored?.blur());
    expect(document.body).toHaveFocus();
    await refreshList();
    expect(document.body).toHaveFocus();
  });

  it.each(["inside", "outside"])("keeps intervening %s focus when removal is rejected", async (where) => {
    await start(text("a"), text("b"));
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      beginRemoval("a");
      const target = where === "inside" ? screen.getByRole("button", { name: /^Current Work$/ }) : outside;
      act(() => target.focus());
      await rejectRemoval();
      expect(order()).toBe("ab");
      expect(target).toHaveFocus();
    } finally {
      outside.remove();
    }
  });

  it("does not defer rollback focus to a later refresh after reconciliation fails", async () => {
    await start(text("a"));
    beginRemoval("a");
    service.listError = { status: 500 };
    await rejectRemoval();
    expect(order()).toBe("");
    expect(document.body).toHaveFocus();

    service.listError = undefined;
    await refreshList();
    expect(order()).toBe("a");
    expect(document.body).toHaveFocus();
  });

  it("does not focus a matching row after a late rejection in a different account", async () => {
    await start(text("a"));
    beginRemoval("a");
    act(() => {
      identity.userId = "other";
    });
    await vi.waitFor(() => expect(order()).toBe("a"));
    await rejectRemoval();
    expect(addButton()).toBeEnabled();
    expect(document.body).toHaveFocus();
    expect(screen.queryByText("Current Work could not be updated. Try again.")).not.toBeInTheDocument();
  });

  it.each(["blur", "silent", "touch"] as const)("returns focus to enabled Add on final removal (%s)", async (how) => {
    await start(text("a"));
    beginRemoval("a", how);
    expect(addButton()).not.toHaveFocus();
    await finishRemoval();
    expect(order()).toBe("");
    expect(addButton()).toBeEnabled();
    expect(addButton()).toHaveFocus();
  });

  it.each([
    ["a", "b"],
    ["b", "a"],
  ])("focuses the remaining row when removing %s", async (removed, remaining) => {
    await start(text("a"), text("b"));
    beginRemoval(removed);
    await finishRemoval();
    expect(document.getElementById(`current-work-entry-${remaining}`)).toHaveFocus();
  });

  it.each(["inside", "outside"])("preserves intervening %s focus", async (where) => {
    await start(text("a"));
    const outside = document.createElement("button");
    document.body.append(outside);
    try {
      beginRemoval("a");
      const target = where === "inside" ? screen.getByRole("button", { name: /^Current Work$/ }) : outside;
      act(() => target.focus());
      await finishRemoval();
      expect(target).toHaveFocus();
    } finally {
      outside.remove();
    }
  });

  it.each(["workspace", "account", "role"])("discards a pending removal focus after %s changes", async (change) => {
    await start(text("a"));
    beginRemoval("a");
    service.list = [];
    if (change === "role") {
      await act(async () => {
        await store().refreshAfterPermissionChange({ userId: "user", workspaceSlug: "acme" }, store().contextVersion);
      });
    } else {
      act(() => {
        if (change === "workspace") identity.workspaceSlug = "other";
        else identity.userId = "other";
      });
    }
    await vi.waitFor(() => expect(addButton()).toBeEnabled());
    await finishRemoval();
    expect(addButton()).not.toHaveFocus();
  });
});

describe.each(["blur", "silent"] as TLeave[])("a lifted row, when the browser takes focus with a %s", (how) => {
  it("stays lifted while a move is saved and afterwards, and Space then drops it", async () => {
    await start(linked, text("t"));
    lift("t");
    move("t", "ArrowUp", how);
    expect([order(), lifted("t")]).toEqual(["tx", "true"]);
    await settle();
    expect([order(), busy(), lifted("t")]).toEqual(["tx", "false", "true"]);
    expect(document.activeElement).toBe(handle("t"));
    press("t", " ");
    expect(lifted("t")).toBe("false");
    press("t", "ArrowDown");
    expect(service.calls).toHaveLength(1);
  });

  it("takes several arrow keys, with focus on the moved row after each", async () => {
    await start(text("a"), text("b"), text("c"));
    lift("c");
    for (const [key, expected] of [
      ["ArrowUp", "acb"],
      ["ArrowUp", "cab"],
      ["ArrowDown", "acb"],
    ] as const) {
      move("c", key, how);
      await settle();
      expect([order(), lifted("c")]).toEqual([expected, "true"]);
      expect(document.activeElement).toBe(handle("c"));
    }
    press("c", "Enter");
    expect([service.calls.length, lifted("c")]).toEqual([3, "false"]);
  });

  // The disabled handle has lost focus, so a browser sends the key to the page. Before it takes focus away, the handle still gets it.
  const pressWhileSaving = (at: "page" | "handle", key: string) =>
    fireEvent.keyDown(at === "page" ? document.body : handle("t"), { key });

  it.each(["page", "handle"] as const)(
    "is put down by Escape at the %s while a move is saved, and the move still counts",
    async (at) => {
      await start(linked, text("t"));
      lift("t");
      move("t", "ArrowUp", how);
      pressWhileSaving(at, "Escape");
      expect([order(), busy(), lifted("t")]).toEqual(["tx", "true", "false"]);
      await settle();
      expect([order(), busy(), lifted("t")]).toEqual(["tx", "false", "false"]);
      expect(document.activeElement).toBe(handle("t"));
      press("t", "ArrowDown");
      expect(service.calls).toHaveLength(1);
      press("t", " ");
      expect(lifted("t")).toBe("true");
    }
  );

  it.each(["page", "handle"] as const)("ignores every other key at the %s while a move is saved", async (at) => {
    await start(text("a"), text("t"), text("c"));
    lift("t");
    move("t", "ArrowUp", how);
    for (const key of [" ", "Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "Delete", "x"]) {
      pressWhileSaving(at, key);
      expect([key, service.calls.length, order(), lifted("t")]).toEqual([key, 1, "tac", "true"]);
    }
    await settle();
    expect([service.calls.length, order(), lifted("t")]).toEqual([1, "tac", "true"]);
  });

  it("is put down by Escape, and the saved move stays", async () => {
    await start(linked, text("t"), text("u"));
    lift("t");
    move("t", "ArrowUp", how);
    await settle();
    press("t", "Escape");
    expect([order(), lifted("t"), service.calls.length]).toEqual(["txu", "false", 1]);
  });

  it("is put down when focus went to another control during the save, and focus stays there", async () => {
    await start(linked, text("t"));
    lift("t");
    move("t", "ArrowUp", how);
    const other = document.querySelector<HTMLButtonElement>('button[aria-controls="current-work-list"]')!;
    act(() => other.focus());
    await settle();
    expect(document.activeElement).toBe(other);
    expect(lifted("t")).toBe("false");
  });

  it.each([{ status: 500 }, { status: 409 }, { status: 0 }])(
    "is put down by a failed move, whose reload brings the old order back: %o",
    async (failure) => {
      await start(linked, text("t"));
      lift("t");
      move("t", "ArrowUp", how);
      await settle(failure);
      await vi.waitFor(() => expect([busy(), order()]).toEqual(["false", "xt"]));
      expect(lifted("t")).toBe("false");
    }
  );

  it("is gone when access is refused during the save", async () => {
    await start(linked, text("t"));
    lift("x");
    move("x", "ArrowDown", how);
    await settle({ status: 403 });
    expect(document.querySelector("button[aria-pressed]")).toBeNull();
    expect(document.body.textContent).not.toContain("Private title");
  });

  it("is put down when the saved answer hides its work item", async () => {
    await start(linked, text("t"));
    lift("x");
    move("x", "ArrowDown", how);
    service.list = [redacted, text("t")];
    await settle();
    expect([order(), lifted("x")]).toEqual(["tx", "false"]);
    expect(document.body.textContent).not.toContain("Private title");
    press("x", "ArrowUp");
    expect(service.calls).toHaveLength(1);
  });

  it("is put down when access is checked again during the save, and the late answer does not lift it", async () => {
    await start(linked, text("t"));
    lift("x");
    move("x", "ArrowDown", how);
    service.list = [redacted, text("t")];
    service.revision += 1;
    await act(async () => {
      await store().refreshAfterPermissionChange({ userId: "user", workspaceSlug: "acme" }, store().contextVersion);
    });
    await settle();
    await vi.waitFor(() => expect(busy()).toBe("false"));
    expect([lifted("x"), lifted("t")]).toEqual(["false", "false"]);
    expect(document.body.textContent).not.toContain("Private title");
  });

  it("is gone in another workspace, and the late answer does not lift it", async () => {
    await start(text("a"), text("b"));
    lift("a");
    move("a", "ArrowDown", how);
    act(() => {
      identity.workspaceSlug = "other";
    });
    await settle();
    await vi.waitFor(() => expect(busy()).toBe("false"));
    expect(document.querySelector('button[aria-pressed="true"]')).toBeNull();
  });
});

describe("a lifted row that is not being saved", () => {
  it("is put down when focus moves on", async () => {
    await start(text("a"), text("b"));
    lift("a");
    act(() => handle("b").focus());
    expect(lifted("a")).toBe("false");
  });

  it("is put down when its work item becomes hidden", async () => {
    await start(linked, text("t"));
    lift("x");
    service.list = [redacted, text("t")];
    service.revision += 1;
    await act(async () => store().refresh());
    expect(lifted("x")).toBe("false");
    expect(document.body.textContent).not.toContain("Private title");
  });

  it("is gone for another account", async () => {
    await start(text("a"), text("b"));
    lift("a");
    await act(async () => runInAction(() => store().setScope({ userId: "other", workspaceSlug: "acme" })));
    expect(document.querySelector('button[aria-pressed="true"]')).toBeNull();
  });

  it("does nothing at the end of the list and stays lifted", async () => {
    await start(text("a"), text("b"));
    lift("a");
    press("a", "ArrowUp");
    expect([service.calls.length, lifted("a")]).toEqual([0, "true"]);
  });
});
