/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const services = vi.hoisted(() => ({ updateProjectMember: vi.fn() }));

vi.mock("@/services/project", () => ({
  ProjectMemberService: class {
    updateProjectMember = services.updateProjectMember;
  },
  ProjectService: class {
    getProject = vi.fn();
  },
}));

import { EUserProjectRoles } from "@plane/types";
import type { RootStore } from "@/store/root.store";
import { BaseProjectMemberStore } from "../base-project-member.store";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("project member role editor permission publication", () => {
  beforeEach(() => services.updateProjectMember.mockReset());

  it("rolls a failed newer edit back to an older successful server role", async () => {
    const firstResponse = deferred<unknown>();
    const secondResponse = deferred<unknown>();
    services.updateProjectMember.mockReturnValueOnce(firstResponse.promise).mockReturnValueOnce(secondResponse.promise);
    const user = { data: { id: "current-user" } };
    const permission = {
      beginCurrentProjectRoleUpdate: vi.fn(),
      publishCurrentProjectRoleUpdate: vi.fn(),
      settleCurrentProjectRoleUpdate: vi.fn(),
    };
    const rootStore = {
      router: {},
      user: { ...user, permission },
      projectRoot: { project: { projectMap: {} } },
    } as unknown as RootStore;
    const store = new BaseProjectMemberStore(
      { memberMap: { "current-user": { id: "current-user", display_name: "Current" } } } as never,
      rootStore
    );
    store.projectMemberMap = {
      "project-1": {
        "current-user": {
          id: "member-1",
          member: "current-user",
          role: EUserProjectRoles.ADMIN,
          original_role: EUserProjectRoles.ADMIN,
        } as never,
      },
    };

    const first = store.updateMemberRole("acme", "project-1", "current-user", EUserProjectRoles.GUEST);
    const second = store.updateMemberRole("acme", "project-1", "current-user", EUserProjectRoles.MEMBER);
    firstResponse.resolve({ role: EUserProjectRoles.GUEST, original_role: EUserProjectRoles.GUEST });
    await first;
    secondResponse.reject(new Error("newer edit failed"));
    await expect(second).rejects.toThrow("newer edit failed");

    expect(store.projectMemberMap["project-1"]?.["current-user"]?.role).toBe(EUserProjectRoles.GUEST);
  });

  it("keeps the newer confirmed member role when an older success arrives last", async () => {
    const firstResponse = deferred<unknown>();
    const secondResponse = deferred<unknown>();
    services.updateProjectMember.mockReturnValueOnce(firstResponse.promise).mockReturnValueOnce(secondResponse.promise);
    const permission = {
      beginCurrentProjectRoleUpdate: vi.fn(),
      publishCurrentProjectRoleUpdate: vi.fn(),
      settleCurrentProjectRoleUpdate: vi.fn(),
    };
    const rootStore = {
      router: {},
      user: { data: { id: "current-user" }, permission },
      projectRoot: { project: { projectMap: {} } },
    } as unknown as RootStore;
    const store = new BaseProjectMemberStore(
      { memberMap: { "current-user": { id: "current-user", display_name: "Current" } } } as never,
      rootStore
    );
    store.projectMemberMap = {
      "project-1": {
        "current-user": {
          id: "member-1",
          member: "current-user",
          role: EUserProjectRoles.ADMIN,
          original_role: EUserProjectRoles.ADMIN,
        } as never,
      },
    };

    const older = store.updateMemberRole("acme", "project-1", "current-user", EUserProjectRoles.GUEST);
    const newer = store.updateMemberRole("acme", "project-1", "current-user", EUserProjectRoles.MEMBER);
    secondResponse.resolve({ role: EUserProjectRoles.MEMBER, original_role: EUserProjectRoles.MEMBER });
    await newer;
    firstResponse.resolve({ role: EUserProjectRoles.GUEST, original_role: EUserProjectRoles.GUEST });
    await older;

    expect(store.projectMemberMap["project-1"]?.["current-user"]?.role).toBe(EUserProjectRoles.MEMBER);
    expect(store.projectMemberMap["project-1"]?.["current-user"]?.original_role).toBe(EUserProjectRoles.MEMBER);
  });

  it("does not let a previous actor roll back the next actor local member map", async () => {
    const response = deferred<unknown>();
    services.updateProjectMember.mockReturnValueOnce(response.promise);
    const user = { data: { id: "actor-a" }, permission: {} };
    const rootStore = {
      router: {},
      user,
      projectRoot: { project: { projectMap: {} } },
    } as unknown as RootStore;
    const store = new BaseProjectMemberStore(
      { memberMap: { "target-user": { id: "target-user", display_name: "Target" } } } as never,
      rootStore
    );
    store.projectMemberMap = {
      "project-1": {
        "target-user": { id: "member-1", member: "target-user", role: EUserProjectRoles.ADMIN } as never,
      },
    };

    const update = store.updateMemberRole("acme", "project-1", "target-user", EUserProjectRoles.GUEST);
    user.data.id = "actor-b";
    store.projectMemberMap["project-1"]["target-user"]!.role = EUserProjectRoles.MEMBER;
    response.reject(new Error("old actor request failed"));
    await expect(update).rejects.toThrow("old actor request failed");

    expect(store.projectMemberMap["project-1"]?.["target-user"]?.role).toBe(EUserProjectRoles.MEMBER);
  });

  it("does not write the current user's shared role when editing another member", async () => {
    services.updateProjectMember.mockResolvedValue({ role: EUserProjectRoles.ADMIN });
    const permission = {
      beginCurrentProjectRoleUpdate: vi.fn(),
      publishCurrentProjectRoleUpdate: vi.fn(),
      settleCurrentProjectRoleUpdate: vi.fn(),
    };
    const rootStore = {
      router: {},
      user: { data: { id: "current-user" }, permission },
      projectRoot: { project: { projectMap: {} } },
    } as unknown as RootStore;
    const store = new BaseProjectMemberStore(
      { memberMap: { "other-user": { id: "other-user", display_name: "Other" } } } as never,
      rootStore
    );
    store.projectMemberMap = {
      "project-1": {
        "other-user": { id: "member-1", member: "other-user", role: EUserProjectRoles.MEMBER } as never,
      },
    };

    await store.updateMemberRole("acme", "project-1", "other-user", EUserProjectRoles.ADMIN);

    expect(permission.beginCurrentProjectRoleUpdate).not.toHaveBeenCalled();
    expect(permission.publishCurrentProjectRoleUpdate).not.toHaveBeenCalled();
    expect(permission.settleCurrentProjectRoleUpdate).not.toHaveBeenCalled();
    expect(store.projectMemberMap["project-1"]?.["other-user"]?.role).toBe(EUserProjectRoles.ADMIN);
  });
});
