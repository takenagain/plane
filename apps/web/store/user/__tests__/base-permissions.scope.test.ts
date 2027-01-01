/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const services = vi.hoisted(() => ({
  projectMemberMe: vi.fn(),
  workspaceMemberMe: vi.fn(),
  workspaceProjectRoles: vi.fn(),
  joinProject: vi.fn(),
  leaveProject: vi.fn(),
  leaveWorkspace: vi.fn(),
  fetchProjectDetails: vi.fn(),
}));

vi.mock("@/services/project/project-member.service", () => ({
  default: { projectMemberMe: services.projectMemberMe },
}));
vi.mock("@/services/workspace.service", () => ({
  WorkspaceService: class {
    workspaceMemberMe = services.workspaceMemberMe;
    getWorkspaceUserProjectsRole = services.workspaceProjectRoles;
  },
}));
vi.mock("@/services/user.service", () => ({
  default: {
    joinProject: services.joinProject,
    leaveProject: services.leaveProject,
    leaveWorkspace: services.leaveWorkspace,
  },
}));

import type { RootStore } from "@/store/root.store";
import { BaseUserPermissionStore } from "../base-permissions.store";
import { EUserProjectRoles } from "@plane/types";
import type { TProjectMembership } from "@plane/types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function createStore() {
  const rootStore = {
    projectRoot: { project: { fetchProjectDetails: services.fetchProjectDetails } },
  } as unknown as RootStore;
  return new BaseUserPermissionStore(rootStore);
}

beforeEach(() => {
  services.projectMemberMe.mockReset();
  services.workspaceMemberMe.mockReset();
  services.workspaceProjectRoles.mockReset();
  services.joinProject.mockReset();
  services.leaveProject.mockReset();
  services.leaveWorkspace.mockReset();
  services.fetchProjectDetails.mockReset();
});

describe("workspace-owned project permission publication", () => {
  it("shows no role of the previous account once another account owns the workspace", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceUserInfo.acme = { role: 20 } as never;
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    expect(store.getProjectRoleByWorkspaceSlugAndProjectId("acme", "project-1")).toBe(20);

    store.activateWorkspacePermissionScope("acme", "user-b:mount-1");

    // Checked before any answer for the new account arrives.
    expect(store.getProjectRoleByWorkspaceSlugAndProjectId("acme", "project-1")).toBeUndefined();
    expect(store.getProjectRolesByWorkspaceSlug("acme")).toEqual({});
    expect(store.getWorkspaceRoleByWorkspaceSlug("acme")).toBeUndefined();
    expect(store.projectUserInfo.acme).toBeUndefined();
  });

  it("ignores a project-me response and teardown from a previous mount owner", async () => {
    const store = createStore();
    const pending = deferred<TProjectMembership>();
    services.projectMemberMe.mockReturnValueOnce(pending.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const request = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-1");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-2");
    store.clearWorkspacePermissionScope("acme", "user-a:mount-1");
    pending.resolve({ role: 15 } as TProjectMembership);
    await request;

    expect(store.getPermissionRequestOwner("acme")).toBe("user-a:mount-2");
    expect(store.projectUserInfo.acme).toBeUndefined();
    expect(store.workspaceProjectsPermissions.acme).toBeUndefined();
  });

  it("does not publish a stale project join or start its entity fetch after owner teardown", async () => {
    const store = createStore();
    const pending = deferred<unknown>();
    services.joinProject.mockReturnValueOnce(pending.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const request = store.joinProject("acme", "project-1");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-2");
    pending.resolve({ ok: true });
    await request;

    expect(store.workspaceProjectsPermissions.acme).toBeUndefined();
    expect(services.fetchProjectDetails).not.toHaveBeenCalled();
  });

  it("does not let a stale project leave clear the next owner's shared map", async () => {
    const store = createStore();
    const pending = deferred<void>();
    services.leaveProject.mockReturnValueOnce(pending.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const request = store.leaveProject("acme", "project-1");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-2");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };
    pending.resolve();
    await request;

    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-1": 20 });
    expect(store.projectUserInfo.acme).toEqual({ "project-1": { role: 20 } });
  });

  it("does not let an old join completion invalidate a new owner's project-me read", async () => {
    const store = createStore();
    const oldJoin = deferred<unknown>();
    const newProjectMe = deferred<TProjectMembership>();
    services.joinProject.mockReturnValueOnce(oldJoin.promise);
    services.projectMemberMe.mockReturnValueOnce(newProjectMe.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const join = store.joinProject("acme", "project-1");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-2");
    const projectMe = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-2");
    oldJoin.resolve({ ok: true });
    await join;
    newProjectMe.resolve({ role: 15 } as TProjectMembership);
    await projectMe;

    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(15);
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(15);
    expect(services.fetchProjectDetails).not.toHaveBeenCalled();
  });

  it("keeps project-me and workspace-role reads behind a same-owner join transition", async () => {
    const store = createStore();
    const projectMe = deferred<TProjectMembership>();
    const workspaceRoles = deferred<Record<string, number>>();
    services.projectMemberMe
      .mockReturnValueOnce(projectMe.promise)
      .mockResolvedValueOnce({ role: 15 } as TProjectMembership);
    services.workspaceProjectRoles.mockReturnValueOnce(workspaceRoles.promise);
    services.joinProject.mockResolvedValueOnce({ ok: true });
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceUserInfo.acme = { role: 15 } as never;

    const projectMeRequest = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-1");
    const workspaceRoleRequest = store.fetchUserProjectPermissions("acme", "user-a:mount-1");
    const join = store.joinProject("acme", "project-1");
    projectMe.resolve({ role: 20 } as TProjectMembership);
    workspaceRoles.resolve({ "project-1": 20 });
    await Promise.all([projectMeRequest, workspaceRoleRequest]);
    await join;

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(15);
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(15);
    expect(services.fetchProjectDetails).toHaveBeenCalledWith("acme", "project-1");
  });

  it("does not let a workspace role response restore project access after leave", async () => {
    const store = createStore();
    const workspaceRoles = deferred<Record<string, number>>();
    services.workspaceProjectRoles.mockReturnValueOnce(workspaceRoles.promise);
    services.leaveProject.mockResolvedValueOnce(undefined);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const roleFetch = store.fetchUserProjectPermissions("acme", "user-a:mount-1");
    await store.leaveProject("acme", "project-1");
    workspaceRoles.resolve({ "project-1": 20 });
    await roleFetch;

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
  });

  it("does not repopulate roles from a same-owner project-me response after completed leave", async () => {
    const store = createStore();
    const pending = deferred<TProjectMembership>();
    services.projectMemberMe.mockReturnValueOnce(pending.promise);
    services.leaveProject.mockResolvedValueOnce(undefined);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const projectMe = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-1");
    await store.leaveProject("acme", "project-1");
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    pending.resolve({ role: 20 } as TProjectMembership);
    await projectMe;

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
  });

  it("does not let an old workspace leave clear new A maps after A-to-B-to-A", async () => {
    const store = createStore();
    const pending = deferred<void>();
    services.leaveWorkspace.mockReturnValueOnce(pending.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceUserInfo.acme = { role: 20 } as never;

    const leave = store.leaveWorkspace("acme");
    store.activateWorkspacePermissionScope("other", "user-b:mount-2");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-3");
    store.workspaceUserInfo.acme = { role: 15 } as never;
    store.workspaceProjectsPermissions.acme = { "project-new": 15 };
    store.projectUserInfo.acme = { "project-new": { role: 15 } as TProjectMembership };

    pending.resolve();
    await leave;

    expect(store.workspaceUserInfo.acme).toEqual({ role: 15 });
    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-new": 15 });
    expect(store.projectUserInfo.acme).toEqual({ "project-new": { role: 15 } });
  });

  it("restores the role baseline only for the current failed editor request", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const first = store.beginCurrentProjectRoleUpdate("acme", "project-1");
    expect(first).toBeDefined();
    expect(store.publishCurrentProjectRoleUpdate("acme", "project-1", first!, EUserProjectRoles.GUEST)).toBe(true);
    const second = store.beginCurrentProjectRoleUpdate("acme", "project-1");
    expect(second).toBeDefined();
    expect(store.publishCurrentProjectRoleUpdate("acme", "project-1", second!, EUserProjectRoles.MEMBER)).toBe(true);

    store.settleCurrentProjectRoleUpdate("acme", "project-1", first!, false);
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(15);
    store.settleCurrentProjectRoleUpdate("acme", "project-1", second!, false);

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(20);
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(20);
  });

  it("merges workspace roles without replacing a project-me request that started later", async () => {
    const store = createStore();
    const roles = deferred<Record<string, number>>();
    const projectMe = deferred<TProjectMembership>();
    services.workspaceProjectRoles.mockReturnValueOnce(roles.promise);
    services.projectMemberMe.mockReturnValueOnce(projectMe.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const roleFetch = store.fetchUserProjectPermissions("acme", "user-a:mount-1");
    const projectFetch = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-1");
    roles.resolve({ "project-1": 5, "project-2": 15 });
    await roleFetch;
    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-2": 15 });
    projectMe.resolve({ role: 20 } as TProjectMembership);
    await projectFetch;

    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-1": 20, "project-2": 15 });
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(20);
  });

  it("does not publish project creation into a scope that changed while the request was pending", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    const creationGeneration = store.getProjectCreationGeneration("acme", "user-a:mount-1");

    expect(store.publishCreatedProjectRole("acme", "project-1", "user-a:mount-1", creationGeneration!, 15)).toBe(true);
    store.activateWorkspacePermissionScope("other", "user-b:mount-2");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-3");

    expect(store.publishCreatedProjectRole("acme", "project-stale", "user-a:mount-1", creationGeneration!, 15)).toBe(
      false
    );
    expect(store.workspaceProjectsPermissions.acme?.["project-stale"]).toBeUndefined();
  });

  it("does not republish project-me data after the same owner deletes that project", async () => {
    const store = createStore();
    const pending = deferred<TProjectMembership>();
    services.projectMemberMe.mockReturnValueOnce(pending.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const projectMe = store.fetchUserProjectInfo("acme", "project-1", "user-a:mount-1");
    expect(store.removeDeletedProjectRole("acme", "project-1", "user-a:mount-1")).toBe(true);
    pending.resolve({ role: 20 } as TProjectMembership);
    await projectMe;

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
  });

  it("does not let a project deletion from an old owner clear the next owner's role", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.activateWorkspacePermissionScope("other", "user-b:mount-2");
    store.activateWorkspacePermissionScope("acme", "user-a:mount-3");
    store.workspaceProjectsPermissions.acme = { "project-1": 15 };

    expect(store.removeDeletedProjectRole("acme", "project-1", "user-a:mount-1")).toBe(false);
    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-1": 15 });
  });

  it("orders same-owner workspace-me responses and blocks a pending response after leave", async () => {
    const store = createStore();
    const oldRead = deferred<{ role: number }>();
    const newRead = deferred<{ role: number }>();
    services.workspaceMemberMe.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");

    const oldRequest = store.fetchUserWorkspaceInfo("acme", "user-a:mount-1");
    const newRequest = store.fetchUserWorkspaceInfo("acme", "user-a:mount-1");
    newRead.resolve({ role: 20 });
    await newRequest;
    oldRead.resolve({ role: 15 });
    await oldRequest;
    expect(store.workspaceUserInfo.acme?.role).toBe(20);

    const lateRead = deferred<{ role: number }>();
    services.workspaceMemberMe.mockReturnValueOnce(lateRead.promise);
    services.leaveWorkspace.mockResolvedValueOnce(undefined);
    const pending = store.fetchUserWorkspaceInfo("acme", "user-a:mount-1");
    await store.leaveWorkspace("acme");
    lateRead.resolve({ role: 20 });
    await pending;
    expect(store.workspaceUserInfo.acme).toBeUndefined();
  });

  it("reconciles project membership info when the whole-workspace response removes a project", async () => {
    const store = createStore();
    services.workspaceProjectRoles.mockResolvedValueOnce({ "project-2": 20 });
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 15, "project-2": 15 };
    store.projectUserInfo.acme = {
      "project-1": { role: 15 } as TProjectMembership,
      "project-2": { role: 15 } as TProjectMembership,
    };

    await store.fetchUserProjectPermissions("acme", "user-a:mount-1");

    expect(store.workspaceProjectsPermissions.acme).toEqual({ "project-2": 20 });
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-2"]?.role).toBe(20);
  });

  it("publishes the server project role returned after joining instead of inferring workspace role", async () => {
    const store = createStore();
    services.joinProject.mockResolvedValueOnce({ ok: true });
    services.projectMemberMe.mockResolvedValueOnce({ role: EUserProjectRoles.GUEST } as TProjectMembership);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceUserInfo.acme = { role: 20 } as never;

    await store.joinProject("acme", "project-1");

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(EUserProjectRoles.GUEST);
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(EUserProjectRoles.GUEST);
  });

  it("settles overlapping role edits against the latest confirmed server role", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const committedGuest = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", committedGuest, EUserProjectRoles.GUEST);
    const rejectedMember = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", rejectedMember, EUserProjectRoles.MEMBER);

    store.settleCurrentProjectRoleUpdate("acme", "project-1", committedGuest, true, EUserProjectRoles.GUEST);
    store.settleCurrentProjectRoleUpdate("acme", "project-1", rejectedMember, false);

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(EUserProjectRoles.GUEST);
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(EUserProjectRoles.GUEST);
  });

  it("keeps the newer confirmed role when an older role response settles last", () => {
    const store = createStore();
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };

    const older = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", older, EUserProjectRoles.GUEST);
    const newer = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", newer, EUserProjectRoles.MEMBER);

    store.settleCurrentProjectRoleUpdate("acme", "project-1", newer, true, EUserProjectRoles.MEMBER);
    store.settleCurrentProjectRoleUpdate("acme", "project-1", older, true, EUserProjectRoles.GUEST);

    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBe(EUserProjectRoles.MEMBER);
    expect(store.projectUserInfo.acme?.["project-1"]?.role).toBe(EUserProjectRoles.MEMBER);
  });

  it("invalidates pending join/editor rollback and buffered project creation on deletion", async () => {
    const store = createStore();
    const pendingJoin = deferred<unknown>();
    const pendingLeave = deferred<void>();
    services.joinProject.mockReturnValueOnce(pendingJoin.promise);
    services.leaveProject.mockReturnValueOnce(pendingLeave.promise);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };
    const creationGeneration = store.getProjectCreationGeneration("acme", "user-a:mount-1");

    const join = store.joinProject("acme", "project-1");
    const leave = store.leaveProject("acme", "project-1");
    const editor = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", editor, EUserProjectRoles.GUEST);
    expect(store.removeDeletedProjectRole("acme", "project-1", "user-a:mount-1")).toBe(true);
    store.settleCurrentProjectRoleUpdate("acme", "project-1", editor, false);
    pendingJoin.resolve({ ok: true });
    pendingLeave.resolve();
    await join;
    await leave;

    expect(store.publishCreatedProjectRole("acme", "project-1", "user-a:mount-1", creationGeneration!, 20)).toBe(false);
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
    expect(services.fetchProjectDetails).not.toHaveBeenCalled();
  });
  it.each([
    ["leave", false],
    ["leave", true],
    ["removal", false],
    ["removal", true],
  ] as const)("does not settle an older editor across successful %s (success=%s)", async (boundary, success) => {
    const store = createStore();
    services.leaveProject.mockResolvedValueOnce(undefined);
    store.activateWorkspacePermissionScope("acme", "user-a:mount-1");
    store.workspaceProjectsPermissions.acme = { "project-1": 20 };
    store.projectUserInfo.acme = { "project-1": { role: 20 } as TProjectMembership };
    const editor = store.beginCurrentProjectRoleUpdate("acme", "project-1")!;
    store.publishCurrentProjectRoleUpdate("acme", "project-1", editor, EUserProjectRoles.GUEST);
    if (boundary === "leave") await store.leaveProject("acme", "project-1");
    else expect(store.removeDeletedProjectRole("acme", "project-1", "user-a:mount-1")).toBe(true);
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    store.settleCurrentProjectRoleUpdate("acme", "project-1", editor, success, EUserProjectRoles.GUEST);
    expect(store.workspaceProjectsPermissions.acme?.["project-1"]).toBeUndefined();
    expect(store.projectUserInfo.acme?.["project-1"]).toBeUndefined();
  });
});
