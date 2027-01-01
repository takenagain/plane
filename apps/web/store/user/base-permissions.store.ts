/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { unset, set } from "lodash-es";
import { action, makeObservable, observable, runInAction, observableRef } from "mobx";
import { computedFn } from "mobx-utils";
// plane imports
import type { TUserPermissions, TUserPermissionsLevel } from "@plane/constants";
import {
  EUserPermissions,
  EUserPermissionsLevel,
  WORKSPACE_SIDEBAR_DYNAMIC_NAVIGATION_ITEMS_LINKS,
} from "@plane/constants";
import type { EUserProjectRoles, IUserProjectsRole, IWorkspaceMemberMe, TProjectMembership } from "@plane/types";
import { EUserWorkspaceRoles } from "@plane/types";
// plane web imports
import { WorkspaceService } from "@/services/workspace.service";
import type { RootStore } from "@/store/root.store";
// services
import projectMemberService from "@/services/project/project-member.service";
import userService from "@/services/user.service";

// derived services
const workspaceService = new WorkspaceService();

type ETempUserRole = TUserPermissions | EUserWorkspaceRoles | EUserProjectRoles; // TODO: Remove this once we have migrated user permissions to enums to plane constants package

export interface IBaseUserPermissionStore {
  loader: boolean;
  activateWorkspacePermissionScope: (workspaceSlug: string, requestOwner: string) => void;
  clearWorkspacePermissionScope: (workspaceSlug?: string, requestOwner?: string) => void;
  getPermissionRequestOwner: (workspaceSlug: string) => string | undefined;
  settleWorkspacePermissionScope: (workspaceSlug: string, requestOwner: string) => void;
  // observables
  workspaceUserInfo: Record<string, IWorkspaceMemberMe>; // workspaceSlug -> IWorkspaceMemberMe
  projectUserInfo: Record<string, Record<string, TProjectMembership>>; // workspaceSlug -> projectId -> TProjectMembership
  workspaceProjectsPermissions: Record<string, IUserProjectsRole>; // workspaceSlug -> IUserProjectsRole
  // computed helpers
  workspaceInfoBySlug: (workspaceSlug: string) => IWorkspaceMemberMe | undefined;
  getWorkspaceRoleByWorkspaceSlug: (workspaceSlug: string) => TUserPermissions | EUserWorkspaceRoles | undefined;
  getProjectRolesByWorkspaceSlug: (workspaceSlug: string) => IUserProjectsRole;
  getProjectRoleByWorkspaceSlugAndProjectId: (
    workspaceSlug: string,
    projectId?: string
  ) => EUserPermissions | undefined;
  fetchWorkspaceLevelProjectEntities: (workspaceSlug: string, projectId: string) => void;
  allowPermissions: (
    allowPermissions: ETempUserRole[],
    level: TUserPermissionsLevel,
    workspaceSlug?: string,
    projectId?: string,
    onPermissionAllowed?: () => boolean
  ) => boolean;
  // actions
  fetchUserWorkspaceInfo: (workspaceSlug: string, requestOwner: string) => Promise<IWorkspaceMemberMe>;
  leaveWorkspace: (workspaceSlug: string) => Promise<void>;
  fetchUserProjectInfo: (workspaceSlug: string, projectId: string, requestOwner: string) => Promise<TProjectMembership>;
  fetchUserProjectPermissions: (workspaceSlug: string, requestOwner: string) => Promise<IUserProjectsRole>;
  joinProject: (workspaceSlug: string, projectId: string) => Promise<void>;
  leaveProject: (workspaceSlug: string, projectId: string) => Promise<void>;
  beginCurrentProjectRoleUpdate: (workspaceSlug: string, projectId: string) => TProjectPermissionMutation | undefined;
  publishCurrentProjectRoleUpdate: (
    workspaceSlug: string,
    projectId: string,
    request: TProjectPermissionMutation,
    role: EUserProjectRoles
  ) => boolean;
  settleCurrentProjectRoleUpdate: (
    workspaceSlug: string,
    projectId: string,
    request: TProjectPermissionMutation,
    success: boolean,
    confirmedRole?: TProjectMembership["role"]
  ) => void;
  getProjectCreationGeneration: (workspaceSlug: string, requestOwner: string | undefined) => number | undefined;
  publishCreatedProjectRole: (
    workspaceSlug: string,
    projectId: string,
    requestOwner: string | undefined,
    deletionGeneration: number,
    role: TProjectMembership["role"] | null | undefined
  ) => boolean;
  removeDeletedProjectRole: (workspaceSlug: string, projectId: string, requestOwner: string | undefined) => boolean;
  hasPageAccess: (workspaceSlug: string, key: string) => boolean;
}

export interface TProjectPermissionMutation {
  owner: string;
  requestId: number;
  previousWorkspaceRole: EUserPermissions | undefined;
  previousProjectRole: TProjectMembership["role"] | undefined;
}

/**
 * @description This store is used to handle permission layer for the currently logged user.
 * It manages workspace and project level permissions, roles and access control.
 */
export class BaseUserPermissionStore implements IBaseUserPermissionStore {
  loader: boolean = false;
  // constants
  workspaceUserInfo: Record<string, IWorkspaceMemberMe> = {};
  projectUserInfo: Record<string, Record<string, TProjectMembership>> = {};
  workspaceProjectsPermissions: Record<string, IUserProjectsRole> = {};
  private activePermissionScopeKey: string | undefined;
  private projectDataGenerations: Record<string, Record<string, number>> = {};
  private projectReadGenerations: Record<string, Record<string, number>> = {};
  private projectMutationGenerations: Record<string, Record<string, number>> = {};
  private projectMutationPending: Record<string, Record<string, number>> = {};
  private projectMutationRequests: Record<string, Record<string, Set<string>>> = {};
  private projectRoleUpdateBaselines: Record<
    string,
    Record<string, { workspaceRole: EUserPermissions | undefined; projectRole: TProjectMembership["role"] | undefined }>
  > = {};
  private projectRoleUpdateBaselineGenerations: Record<string, Record<string, number>> = {};
  private workspaceProjectRoleRequestGenerations: Record<string, number> = {};
  private workspaceMemberRequestGenerations: Record<string, number> = {};
  private workspaceProjectDeletionGenerations: Record<string, number> = {};
  // observables

  constructor(protected store: RootStore) {
    makeObservable<this, "activePermissionScopeKey">(this, {
      // observables
      loader: observableRef,
      workspaceUserInfo: observable,
      projectUserInfo: observable,
      workspaceProjectsPermissions: observable,
      activePermissionScopeKey: observable,
      // computed
      // actions
      fetchUserWorkspaceInfo: action,
      leaveWorkspace: action,
      activateWorkspacePermissionScope: action,
      clearWorkspacePermissionScope: action,
      settleWorkspacePermissionScope: action,
      fetchUserProjectInfo: action,
      fetchUserProjectPermissions: action,
      joinProject: action,
      leaveProject: action,
      beginCurrentProjectRoleUpdate: action,
      publishCurrentProjectRoleUpdate: action,
      settleCurrentProjectRoleUpdate: action,
      publishCreatedProjectRole: action,
      removeDeletedProjectRole: action,
      getProjectCreationGeneration: action,
    });
  }

  // computed helpers
  /**
   * @description Returns the current workspace information
   * @param { string } workspaceSlug
   * @returns { IWorkspaceMemberMe | undefined }
   */
  workspaceInfoBySlug = computedFn((workspaceSlug: string): IWorkspaceMemberMe | undefined => {
    if (!workspaceSlug) return undefined;
    return this.workspaceUserInfo[workspaceSlug] || undefined;
  });

  /**
   * @description Returns the workspace role by slug
   * @param { string } workspaceSlug
   * @returns { TUserPermissions | EUserWorkspaceRoles | undefined }
   */
  getWorkspaceRoleByWorkspaceSlug = computedFn(
    (workspaceSlug: string): TUserPermissions | EUserWorkspaceRoles | undefined => {
      if (!workspaceSlug) return undefined;
      return this.workspaceUserInfo[workspaceSlug]?.role as TUserPermissions | EUserWorkspaceRoles | undefined;
    }
  );

  /**
   * @description Returns the project membership permission
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { EUserPermissions | undefined }
   */
  protected getProjectRole = computedFn((workspaceSlug: string, projectId?: string): EUserPermissions | undefined => {
    if (!workspaceSlug || !projectId) return undefined;
    const projectRole = this.workspaceProjectsPermissions?.[workspaceSlug]?.[projectId];
    if (!projectRole) return undefined;
    const workspaceRole = this.workspaceUserInfo?.[workspaceSlug]?.role;
    if (workspaceRole === EUserWorkspaceRoles.ADMIN) return EUserPermissions.ADMIN;
    else return projectRole;
  });

  /**
   * @description Returns the project permissions by workspace slug
   * @param { string } workspaceSlug
   * @returns { IUserProjectsRole }
   */
  getProjectRolesByWorkspaceSlug = computedFn((workspaceSlug: string): IUserProjectsRole => {
    const projectPermissions = this.workspaceProjectsPermissions[workspaceSlug] || {};
    return Object.keys(projectPermissions).reduce((acc, projectId) => {
      const projectRole = this.getProjectRoleByWorkspaceSlugAndProjectId(workspaceSlug, projectId);
      if (projectRole) {
        acc[projectId] = projectRole;
      }
      return acc;
    }, {} as IUserProjectsRole);
  });

  /**
   * @description Returns the current project permissions
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { EUserPermissions | undefined }
   */
  getProjectRoleByWorkspaceSlugAndProjectId = computedFn(
    (workspaceSlug: string, projectId?: string): EUserPermissions | undefined =>
      this.getProjectRole(workspaceSlug, projectId)
  );

  /**
   * @description Fetches project-level entities that are not automatically loaded by the project wrapper.
   * This is used when joining a project to ensure all necessary workspace-level project data is available.
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { Promise<void> }
   */
  fetchWorkspaceLevelProjectEntities = (workspaceSlug: string, projectId: string): void => {
    void this.store.projectRoot.project.fetchProjectDetails(workspaceSlug, projectId);
  };

  /**
   * @description Returns whether the user has the permission to access a page
   * @param { string } page
   * @returns { boolean }
   */
  hasPageAccess = computedFn((workspaceSlug: string, key: string): boolean => {
    if (!workspaceSlug || !key) return false;
    const settings = WORKSPACE_SIDEBAR_DYNAMIC_NAVIGATION_ITEMS_LINKS.find((item) => item.key === key);
    if (settings) {
      return this.allowPermissions(settings.access, EUserPermissionsLevel.WORKSPACE, workspaceSlug);
    }
    return false;
  });

  // action helpers
  /**
   * @description Returns whether the user has the permission to perform an action
   * @param { TUserPermissions[] } allowPermissions
   * @param { TUserPermissionsLevel } level
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @param { () => boolean } onPermissionAllowed
   * @returns { boolean }
   */
  allowPermissions = (
    allowPermissions: ETempUserRole[],
    level: TUserPermissionsLevel,
    workspaceSlug?: string,
    projectId?: string,
    onPermissionAllowed?: () => boolean
  ): boolean => {
    const { workspaceSlug: currentWorkspaceSlug, projectId: currentProjectId } = this.store.router;
    if (!workspaceSlug) workspaceSlug = currentWorkspaceSlug;
    if (!projectId) projectId = currentProjectId;

    let currentUserRole: TUserPermissions | undefined = undefined;

    if (level === EUserPermissionsLevel.WORKSPACE) {
      currentUserRole = (workspaceSlug && this.getWorkspaceRoleByWorkspaceSlug(workspaceSlug)) as
        | EUserPermissions
        | undefined;
    }

    if (level === EUserPermissionsLevel.PROJECT) {
      currentUserRole = (workspaceSlug &&
        projectId &&
        this.getProjectRoleByWorkspaceSlugAndProjectId(workspaceSlug, projectId)) as EUserPermissions | undefined;
    }

    if (typeof currentUserRole === "string") {
      currentUserRole = parseInt(currentUserRole);
    }

    if (currentUserRole && typeof currentUserRole === "number" && allowPermissions.includes(currentUserRole)) {
      if (onPermissionAllowed) {
        return onPermissionAllowed();
      } else {
        return true;
      }
    }

    return false;
  };

  // actions
  activateWorkspacePermissionScope = (workspaceSlug: string, requestOwner: string): void => {
    const requestKey = this.permissionRequestKey(workspaceSlug, requestOwner);
    if (this.activePermissionScopeKey === requestKey) return;
    this.activePermissionScopeKey = requestKey;
    this.invalidateWorkspaceProjectReads(workspaceSlug);
    // The maps are keyed by slug for existing consumers. Clear them when the
    // authenticated owner changes so a previous account's role cannot render
    // while the new scoped reads are settling.
    unset(this.workspaceUserInfo, workspaceSlug);
    unset(this.projectUserInfo, workspaceSlug);
    unset(this.workspaceProjectsPermissions, workspaceSlug);
    this.loader = true;
  };

  settleWorkspacePermissionScope = (workspaceSlug: string, requestOwner: string): void => {
    if (this.ownsPermissionRequest(workspaceSlug, requestOwner)) this.loader = false;
  };

  clearWorkspacePermissionScope = (workspaceSlug?: string, requestOwner?: string): void => {
    if (workspaceSlug && requestOwner && !this.ownsPermissionRequest(workspaceSlug, requestOwner)) return;
    this.activePermissionScopeKey = undefined;
    this.loader = false;
  };

  getPermissionRequestOwner = (workspaceSlug: string): string | undefined => {
    if (!this.activePermissionScopeKey?.startsWith(`${workspaceSlug}\u0000`)) return undefined;
    return this.activePermissionScopeKey.slice(workspaceSlug.length + 1);
  };

  private permissionRequestKey(workspaceSlug: string, requestOwner: string): string {
    return `${workspaceSlug}\u0000${requestOwner}`;
  }

  private ownsPermissionRequest(workspaceSlug: string, requestOwner: string): boolean {
    return this.activePermissionScopeKey === this.permissionRequestKey(workspaceSlug, requestOwner);
  }

  private projectGeneration(map: Record<string, Record<string, number>>, workspaceSlug: string, projectId: string) {
    return map[workspaceSlug]?.[projectId] ?? 0;
  }

  private bumpProjectGeneration(map: Record<string, Record<string, number>>, workspaceSlug: string, projectId: string) {
    const next = this.projectGeneration(map, workspaceSlug, projectId) + 1;
    set(map, [workspaceSlug, projectId], next);
    return next;
  }

  private projectMutationRequestKey(owner: string, requestId: number): string {
    return `${owner}\u0000${requestId}`;
  }

  private beginProjectMutation(workspaceSlug: string, projectId: string, owner: string): number {
    const requestId = this.bumpProjectGeneration(this.projectMutationGenerations, workspaceSlug, projectId);
    this.bumpProjectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
    const requests = (this.projectMutationRequests[workspaceSlug] ??= {});
    const projectRequests = (requests[projectId] ??= new Set<string>());
    projectRequests.add(this.projectMutationRequestKey(owner, requestId));
    set(this.projectMutationPending, [workspaceSlug, projectId], projectRequests.size);
    return requestId;
  }

  private finishProjectMutation(workspaceSlug: string, projectId: string, owner: string, requestId: number): boolean {
    const projectRequests = this.projectMutationRequests[workspaceSlug]?.[projectId];
    const wasPending = projectRequests?.delete(this.projectMutationRequestKey(owner, requestId)) ?? false;
    if (wasPending) {
      const pending = projectRequests?.size ?? 0;
      if (pending > 0) set(this.projectMutationPending, [workspaceSlug, projectId], pending);
      else unset(this.projectMutationPending, [workspaceSlug, projectId]);
      if (this.ownsPermissionRequest(workspaceSlug, owner)) {
        this.bumpProjectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
      }
    }
    return (
      wasPending &&
      this.ownsPermissionRequest(workspaceSlug, owner) &&
      this.projectGeneration(this.projectMutationGenerations, workspaceSlug, projectId) === requestId
    );
  }

  private invalidateWorkspaceProjectReads(workspaceSlug: string) {
    this.workspaceMemberRequestGenerations[workspaceSlug] =
      (this.workspaceMemberRequestGenerations[workspaceSlug] ?? 0) + 1;
    this.workspaceProjectRoleRequestGenerations[workspaceSlug] =
      (this.workspaceProjectRoleRequestGenerations[workspaceSlug] ?? 0) + 1;
    const projectIds = new Set([
      ...Object.keys(this.projectDataGenerations[workspaceSlug] ?? {}),
      ...Object.keys(this.projectReadGenerations[workspaceSlug] ?? {}),
      ...Object.keys(this.projectMutationGenerations[workspaceSlug] ?? {}),
      ...Object.keys(this.workspaceProjectsPermissions[workspaceSlug] ?? {}),
    ]);
    projectIds.forEach((projectId) => {
      this.bumpProjectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
      this.bumpProjectGeneration(this.projectMutationGenerations, workspaceSlug, projectId);
      unset(this.projectMutationPending, [workspaceSlug, projectId]);
      unset(this.projectRoleUpdateBaselines, [workspaceSlug, projectId]);
      unset(this.projectRoleUpdateBaselineGenerations, [workspaceSlug, projectId]);
    });
    this.projectMutationRequests[workspaceSlug] = {};
  }

  /**
   * @description Fetches the user's workspace information
   * @param { string } workspaceSlug
   * @returns { Promise<IWorkspaceMemberMe | undefined> }
   */
  fetchUserWorkspaceInfo = async (workspaceSlug: string, requestOwner: string): Promise<IWorkspaceMemberMe> => {
    const requestGeneration = (this.workspaceMemberRequestGenerations[workspaceSlug] ?? 0) + 1;
    this.workspaceMemberRequestGenerations[workspaceSlug] = requestGeneration;
    try {
      const response = await workspaceService.workspaceMemberMe(workspaceSlug);
      if (
        response &&
        this.ownsPermissionRequest(workspaceSlug, requestOwner) &&
        requestGeneration === this.workspaceMemberRequestGenerations[workspaceSlug]
      ) {
        runInAction(() => {
          set(this.workspaceUserInfo, [workspaceSlug], response);
        });
      }
      return response;
    } catch (error) {
      if (this.ownsPermissionRequest(workspaceSlug, requestOwner)) {
        console.error("Error fetching user workspace information", error);
      }
      throw error;
    }
  };

  /**
   * @description Leaves a workspace
   * @param { string } workspaceSlug
   * @returns { Promise<void | undefined> }
   */
  leaveWorkspace = async (workspaceSlug: string): Promise<void> => {
    const requestOwner = this.getPermissionRequestOwner(workspaceSlug);
    this.workspaceMemberRequestGenerations[workspaceSlug] =
      (this.workspaceMemberRequestGenerations[workspaceSlug] ?? 0) + 1;
    try {
      await userService.leaveWorkspace(workspaceSlug);
      if (!requestOwner || !this.ownsPermissionRequest(workspaceSlug, requestOwner)) return;
      this.invalidateWorkspaceProjectReads(workspaceSlug);
      runInAction(() => {
        unset(this.workspaceUserInfo, workspaceSlug);
        unset(this.projectUserInfo, workspaceSlug);
        unset(this.workspaceProjectsPermissions, workspaceSlug);
      });
    } catch (error) {
      console.error("Error user leaving the workspace", error);
      throw error;
    }
  };

  /**
   * @description Fetches the user's project information
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { Promise<TProjectMembership | undefined> }
   */
  fetchUserProjectInfo = async (
    workspaceSlug: string,
    projectId: string,
    requestOwner: string
  ): Promise<TProjectMembership> => {
    const workspaceRoleRequestGeneration = this.workspaceProjectRoleRequestGenerations[workspaceSlug] ?? 0;
    const dataGeneration = this.projectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
    const readGeneration = this.bumpProjectGeneration(this.projectReadGenerations, workspaceSlug, projectId);
    try {
      const response = await projectMemberService.projectMemberMe(workspaceSlug, projectId);
      if (
        response &&
        this.ownsPermissionRequest(workspaceSlug, requestOwner) &&
        workspaceRoleRequestGeneration === (this.workspaceProjectRoleRequestGenerations[workspaceSlug] ?? 0) &&
        dataGeneration === this.projectGeneration(this.projectDataGenerations, workspaceSlug, projectId) &&
        readGeneration === this.projectGeneration(this.projectReadGenerations, workspaceSlug, projectId) &&
        this.projectGeneration(this.projectMutationPending, workspaceSlug, projectId) === 0
      ) {
        runInAction(() => {
          set(this.projectUserInfo, [workspaceSlug, projectId], response);
          set(this.workspaceProjectsPermissions, [workspaceSlug, projectId], response.role);
        });
      }
      return response;
    } catch (error) {
      if (this.ownsPermissionRequest(workspaceSlug, requestOwner)) {
        console.error("Error fetching user project information", error);
      }
      throw error;
    }
  };

  /**
   * @description Fetches the user's project permissions
   * @param { string } workspaceSlug
   * @returns { Promise<IUserProjectsRole | undefined> }
   */
  fetchUserProjectPermissions = async (workspaceSlug: string, requestOwner: string): Promise<IUserProjectsRole> => {
    const requestGeneration = (this.workspaceProjectRoleRequestGenerations[workspaceSlug] ?? 0) + 1;
    this.workspaceProjectRoleRequestGenerations[workspaceSlug] = requestGeneration;
    const dataGenerationsAtStart = { ...this.projectDataGenerations[workspaceSlug] };
    const readGenerationsAtStart = { ...this.projectReadGenerations[workspaceSlug] };
    try {
      const response = await workspaceService.getWorkspaceUserProjectsRole(workspaceSlug);
      if (
        this.ownsPermissionRequest(workspaceSlug, requestOwner) &&
        requestGeneration === this.workspaceProjectRoleRequestGenerations[workspaceSlug]
      ) {
        runInAction(() => {
          const current = this.workspaceProjectsPermissions[workspaceSlug] ?? {};
          const projectIds = new Set([...Object.keys(current), ...Object.keys(response)]);
          const next: IUserProjectsRole = {};
          const currentProjectInfo = this.projectUserInfo[workspaceSlug] ?? {};
          const nextProjectInfo = { ...currentProjectInfo };
          projectIds.forEach((projectId) => {
            const dataGenerationAtStart = dataGenerationsAtStart[projectId] ?? 0;
            const readGenerationAtStart = readGenerationsAtStart[projectId] ?? 0;
            const hasNewerProjectRead =
              readGenerationAtStart !== this.projectGeneration(this.projectReadGenerations, workspaceSlug, projectId);
            const hasProjectMutation =
              this.projectGeneration(this.projectMutationPending, workspaceSlug, projectId) > 0;
            const hasNewerProjectWrite =
              dataGenerationAtStart !== this.projectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
            if (hasNewerProjectRead || hasProjectMutation || hasNewerProjectWrite) {
              const currentRole = current[projectId];
              if (currentRole !== undefined) next[projectId] = currentRole;
              return;
            }
            const role = response[projectId];
            if (role !== undefined) {
              next[projectId] = role;
              const membership = currentProjectInfo[projectId];
              if (membership) nextProjectInfo[projectId] = { ...membership, role };
            } else {
              delete nextProjectInfo[projectId];
            }
          });
          set(this.workspaceProjectsPermissions, [workspaceSlug], next);
          set(this.projectUserInfo, [workspaceSlug], nextProjectInfo);
        });
      }
      return response;
    } catch (error) {
      if (this.ownsPermissionRequest(workspaceSlug, requestOwner)) {
        console.error("Error fetching user project permissions", error);
      }
      throw error;
    }
  };

  /**
   * @description Joins a project
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { Promise<void> }
   */
  joinProject = async (workspaceSlug: string, projectId: string): Promise<void> => {
    const requestOwner = this.getPermissionRequestOwner(workspaceSlug);
    if (!requestOwner) return;
    const requestId = this.beginProjectMutation(workspaceSlug, projectId, requestOwner);
    try {
      const response = await userService.joinProject(workspaceSlug, [projectId]);
      const ownsMutation = this.finishProjectMutation(workspaceSlug, projectId, requestOwner, requestId);
      if (response && ownsMutation && this.ownsPermissionRequest(workspaceSlug, requestOwner)) {
        await this.fetchUserProjectInfo(workspaceSlug, projectId, requestOwner);
        if (!this.ownsPermissionRequest(workspaceSlug, requestOwner)) return;
        void this.fetchWorkspaceLevelProjectEntities(workspaceSlug, projectId);
      }
    } catch (error) {
      this.finishProjectMutation(workspaceSlug, projectId, requestOwner, requestId);
      if (this.ownsPermissionRequest(workspaceSlug, requestOwner))
        console.error("Error user joining the project", error);
      throw error;
    }
  };

  /**
   * @description Leaves a project
   * @param { string } workspaceSlug
   * @param { string } projectId
   * @returns { Promise<void> }
   */
  leaveProject = async (workspaceSlug: string, projectId: string): Promise<void> => {
    const requestOwner = this.getPermissionRequestOwner(workspaceSlug);
    if (!requestOwner) return;
    const requestId = this.beginProjectMutation(workspaceSlug, projectId, requestOwner);
    try {
      await userService.leaveProject(workspaceSlug, projectId);
      const ownsMutation = this.finishProjectMutation(workspaceSlug, projectId, requestOwner, requestId);
      if (ownsMutation && this.ownsPermissionRequest(workspaceSlug, requestOwner)) {
        runInAction(() => {
          // Confirmed leave is a membership boundary, not another role edit.
          // Earlier editor baselines and completions must no longer publish.
          this.bumpProjectGeneration(this.projectReadGenerations, workspaceSlug, projectId);
          this.bumpProjectGeneration(this.projectMutationGenerations, workspaceSlug, projectId);
          unset(this.projectMutationPending, [workspaceSlug, projectId]);
          delete this.projectMutationRequests[workspaceSlug]?.[projectId];
          unset(this.projectRoleUpdateBaselines, [workspaceSlug, projectId]);
          unset(this.projectRoleUpdateBaselineGenerations, [workspaceSlug, projectId]);
          unset(this.workspaceProjectsPermissions, [workspaceSlug, projectId]);
          unset(this.projectUserInfo, [workspaceSlug, projectId]);
          unset(this.store.projectRoot.project.projectMap, [projectId]);
        });
      }
    } catch (error) {
      this.finishProjectMutation(workspaceSlug, projectId, requestOwner, requestId);
      if (this.ownsPermissionRequest(workspaceSlug, requestOwner))
        console.error("Error user leaving the project", error);
      throw error;
    }
  };

  beginCurrentProjectRoleUpdate = (
    workspaceSlug: string,
    projectId: string
  ): TProjectPermissionMutation | undefined => {
    const owner = this.getPermissionRequestOwner(workspaceSlug);
    if (!owner) return undefined;
    let baseline = this.projectRoleUpdateBaselines[workspaceSlug]?.[projectId];
    if (!baseline) {
      baseline = {
        workspaceRole: this.workspaceProjectsPermissions[workspaceSlug]?.[projectId],
        projectRole: this.projectUserInfo[workspaceSlug]?.[projectId]?.role,
      };
      set(this.projectRoleUpdateBaselines, [workspaceSlug, projectId], baseline);
    }
    return {
      owner,
      requestId: this.beginProjectMutation(workspaceSlug, projectId, owner),
      previousWorkspaceRole: baseline.workspaceRole,
      previousProjectRole: baseline.projectRole,
    };
  };

  publishCurrentProjectRoleUpdate = (
    workspaceSlug: string,
    projectId: string,
    request: TProjectPermissionMutation,
    role: EUserProjectRoles
  ): boolean => {
    if (
      !this.ownsPermissionRequest(workspaceSlug, request.owner) ||
      this.projectGeneration(this.projectMutationGenerations, workspaceSlug, projectId) !== request.requestId
    ) {
      return false;
    }
    set(this.workspaceProjectsPermissions, [workspaceSlug, projectId], role);
    set(this.projectUserInfo, [workspaceSlug, projectId, "role"], role);
    return true;
  };

  settleCurrentProjectRoleUpdate = (
    workspaceSlug: string,
    projectId: string,
    request: TProjectPermissionMutation,
    success: boolean,
    confirmedRole?: TProjectMembership["role"]
  ): void => {
    const projectRequests = this.projectMutationRequests[workspaceSlug]?.[projectId];
    const wasPending = projectRequests?.has(this.projectMutationRequestKey(request.owner, request.requestId)) ?? false;
    if (!wasPending) return;
    const confirmedGeneration = this.projectRoleUpdateBaselineGenerations[workspaceSlug]?.[projectId] ?? 0;
    if (
      success &&
      confirmedRole !== undefined &&
      request.requestId >= confirmedGeneration &&
      this.ownsPermissionRequest(workspaceSlug, request.owner)
    ) {
      set(this.projectRoleUpdateBaselines, [workspaceSlug, projectId], {
        workspaceRole: confirmedRole as EUserPermissions | undefined,
        projectRole: confirmedRole,
      });
      set(this.projectRoleUpdateBaselineGenerations, [workspaceSlug, projectId], request.requestId);
    }
    this.finishProjectMutation(workspaceSlug, projectId, request.owner, request.requestId);
    const hasPendingMutation = (this.projectMutationPending[workspaceSlug]?.[projectId] ?? 0) > 0;
    if (hasPendingMutation) return;
    const ownsWorkspace = this.ownsPermissionRequest(workspaceSlug, request.owner);
    const baseline = this.projectRoleUpdateBaselines[workspaceSlug]?.[projectId];
    unset(this.projectRoleUpdateBaselines, [workspaceSlug, projectId]);
    unset(this.projectRoleUpdateBaselineGenerations, [workspaceSlug, projectId]);
    if (!ownsWorkspace) return;
    const workspaceRole = baseline?.workspaceRole ?? request.previousWorkspaceRole;
    const projectRole = baseline?.projectRole ?? request.previousProjectRole;
    if (workspaceRole === undefined) unset(this.workspaceProjectsPermissions, [workspaceSlug, projectId]);
    else set(this.workspaceProjectsPermissions, [workspaceSlug, projectId], workspaceRole);
    if (projectRole === undefined) unset(this.projectUserInfo, [workspaceSlug, projectId, "role"]);
    else set(this.projectUserInfo, [workspaceSlug, projectId, "role"], projectRole);
  };

  publishCreatedProjectRole = (
    workspaceSlug: string,
    projectId: string,
    requestOwner: string | undefined,
    deletionGeneration: number,
    role: TProjectMembership["role"] | null | undefined
  ): boolean => {
    if (
      !requestOwner ||
      !this.ownsPermissionRequest(workspaceSlug, requestOwner) ||
      deletionGeneration !== (this.workspaceProjectDeletionGenerations[workspaceSlug] ?? 0)
    )
      return false;
    this.bumpProjectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
    if (role !== null && role !== undefined) set(this.workspaceProjectsPermissions, [workspaceSlug, projectId], role);
    return true;
  };

  removeDeletedProjectRole = (workspaceSlug: string, projectId: string, requestOwner: string | undefined): boolean => {
    if (!requestOwner || !this.ownsPermissionRequest(workspaceSlug, requestOwner)) return false;
    this.workspaceProjectDeletionGenerations[workspaceSlug] =
      (this.workspaceProjectDeletionGenerations[workspaceSlug] ?? 0) + 1;
    this.bumpProjectGeneration(this.projectDataGenerations, workspaceSlug, projectId);
    this.bumpProjectGeneration(this.projectReadGenerations, workspaceSlug, projectId);
    this.bumpProjectGeneration(this.projectMutationGenerations, workspaceSlug, projectId);
    unset(this.projectMutationPending, [workspaceSlug, projectId]);
    delete this.projectMutationRequests[workspaceSlug]?.[projectId];
    unset(this.projectRoleUpdateBaselines, [workspaceSlug, projectId]);
    unset(this.projectRoleUpdateBaselineGenerations, [workspaceSlug, projectId]);
    unset(this.workspaceProjectsPermissions, [workspaceSlug, projectId]);
    unset(this.projectUserInfo, [workspaceSlug, projectId]);
    return true;
  };

  getProjectCreationGeneration = (workspaceSlug: string, requestOwner: string | undefined): number | undefined => {
    if (!requestOwner || !this.ownsPermissionRequest(workspaceSlug, requestOwner)) return undefined;
    return this.workspaceProjectDeletionGenerations[workspaceSlug] ?? 0;
  };
}

// Aliases so consumers can keep using UserPermissionStore / IUserPermissionStore
export type IUserPermissionStore = IBaseUserPermissionStore;
export { BaseUserPermissionStore as UserPermissionStore };
