/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const services = vi.hoisted(() => ({ createProject: vi.fn(), deleteProject: vi.fn() }));

vi.mock("@/services/issue", () => ({
  IssueLabelService: vi.fn(),
  IssueService: vi.fn(),
}));
vi.mock("@/services/project", () => ({
  ProjectService: class {
    createProject = services.createProject;
    deleteProject = services.deleteProject;
  },
  ProjectArchiveService: vi.fn(),
  ProjectStateService: vi.fn(),
}));

import type { TProject } from "@plane/types";
import type { CoreRootStore } from "../../root.store";
import { ProjectStore } from "../project.store";

describe("project deletion ownership", () => {
  beforeEach(() => {
    services.createProject.mockReset();
    services.deleteProject.mockReset().mockResolvedValue(undefined);
  });

  it("keeps another owner's project and favorite when a delete response settles late", async () => {
    const permission = {
      getPermissionRequestOwner: vi.fn().mockReturnValue("owner-a"),
      removeDeletedProjectRole: vi.fn().mockReturnValue(false),
    };
    const favorite = {
      entityMap: { "project-1": { entity_identifier: "project-1" } },
      removeFavoriteFromStore: vi.fn(),
    };
    const store = new ProjectStore({ user: { permission }, favorite } as unknown as CoreRootStore);
    const project = { id: "project-1", workspace: "workspace-1" } as TProject;
    store.projectMap = { "project-1": project };

    await store.deleteProject("acme", "project-1");

    expect(store.projectMap["project-1"]).toEqual(project);
    expect(favorite.entityMap["project-1"]).toBeDefined();
    expect(favorite.removeFavoriteFromStore).not.toHaveBeenCalled();
    expect(permission.removeDeletedProjectRole).toHaveBeenCalledWith("acme", "project-1", "owner-a");
  });

  it("removes the current owner's project and favorite after confirmed deletion", async () => {
    const permission = {
      getPermissionRequestOwner: vi.fn().mockReturnValue("owner-a"),
      removeDeletedProjectRole: vi.fn().mockReturnValue(true),
    };
    const favorite = {
      entityMap: { "project-1": { entity_identifier: "project-1" } },
      removeFavoriteFromStore: vi.fn(),
    };
    const store = new ProjectStore({ user: { permission }, favorite } as unknown as CoreRootStore);
    store.projectMap = { "project-1": { id: "project-1", workspace: "workspace-1" } as TProject };

    await store.deleteProject("acme", "project-1");

    expect(store.projectMap["project-1"]).toBeUndefined();
    expect(favorite.removeFavoriteFromStore).toHaveBeenCalledWith("project-1");
  });

  it("does not publish a buffered create after the workspace deletion generation advances", async () => {
    let deletionGeneration = 0;
    let resolveCreate!: (project: TProject) => void;
    const createResponse = new Promise<TProject>((resolve) => {
      resolveCreate = resolve;
    });
    services.createProject.mockReturnValueOnce(createResponse);
    const permission = {
      getPermissionRequestOwner: vi.fn().mockReturnValue("owner-a"),
      getProjectCreationGeneration: vi.fn(() => deletionGeneration),
      publishCreatedProjectRole: vi.fn(
        (_slug: string, _id: string, _owner: string | undefined, generation: number) =>
          generation === deletionGeneration
      ),
    };
    const store = new ProjectStore({ user: { permission } } as unknown as CoreRootStore);
    const create = store.createProject("acme", { name: "Pending project" });
    deletionGeneration += 1;

    resolveCreate({ id: "project-1", workspace: "workspace-1", member_role: 20 } as TProject);
    await create;

    expect(permission.publishCreatedProjectRole).toHaveBeenCalledWith("acme", "project-1", "owner-a", 0, 20);
    expect(store.projectMap["project-1"]).toBeUndefined();
  });
});
