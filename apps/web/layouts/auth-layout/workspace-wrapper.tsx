/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { observer } from "mobx-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import useSWR from "swr";
// ui
import { LogOutOutline } from "@makeplane/propel/icons";
import { EUserPermissions, EUserPermissionsLevel } from "@plane/constants";
import { Button } from "@makeplane/propel/components/button";
import { EmptyStateDetailed } from "@plane/blocks/empty-state";
import { PlaneLogo } from "@plane/blocks/icons";
import { setToast } from "@plane/blocks/toast";
import { Tooltip } from "@makeplane/propel/components/tooltip";
// components
import { LogoSpinner } from "@/components/common/logo-spinner";
// constants
import {
  WORKSPACE_MEMBERS,
  WORKSPACE_PARTIAL_PROJECTS,
  WORKSPACE_MEMBER_ME_INFORMATION,
  WORKSPACE_PROJECTS_ROLES_INFORMATION,
  WORKSPACE_FAVORITE,
  WORKSPACE_STATES,
  WORKSPACE_SIDEBAR_PREFERENCES,
  WORKSPACE_PROJECT_NAVIGATION_PREFERENCES,
} from "@plane/constants";
// hooks
import { useFavorite } from "@/hooks/store/use-favorite";
import { useMember } from "@/hooks/store/use-member";
import { useProject } from "@/hooks/store/use-project";
import { useProjectState } from "@/hooks/store/use-project-state";
import { useWorkspace } from "@/hooks/store/use-workspace";
import { useCurrentWork } from "@/hooks/store/use-current-work";
import { useUser, useUserPermissions } from "@/hooks/store/user";
import { usePlatformOS } from "@/hooks/use-platform-os";

interface IWorkspaceAuthWrapper {
  children: ReactNode;
  isLoading?: boolean;
}

let nextPermissionScopeGeneration = 0;

export const WorkspaceAuthWrapper = observer(function WorkspaceAuthWrapper(props: IWorkspaceAuthWrapper) {
  const { children, isLoading: isParentLoading = false } = props;
  // router params
  const { workspaceSlug } = useParams();
  // store hooks
  const { signOut, data: currentUser } = useUser();
  const currentWork = useCurrentWork();
  const { fetchPartialProjects } = useProject();
  const { fetchFavorite } = useFavorite();
  const {
    workspace: { fetchWorkspaceMembers },
  } = useMember();
  const { workspaces, fetchSidebarNavigationPreferences, fetchProjectNavigationPreferences } = useWorkspace();
  const { isMobile } = usePlatformOS();
  const {
    loader,
    workspaceInfoBySlug,
    activateWorkspacePermissionScope,
    clearWorkspacePermissionScope,
    settleWorkspacePermissionScope,
    fetchUserWorkspaceInfo,
    fetchUserProjectPermissions,
    allowPermissions,
  } = useUserPermissions();
  const { fetchWorkspaceStates } = useProjectState();
  const currentWorkContextVersion = currentWork.contextVersion;
  const permissionScopeKey =
    currentUser?.id && workspaceSlug ? JSON.stringify([currentUser.id, workspaceSlug.toString()]) : undefined;
  const permissionScopeGeneration = useRef<{ key: string | undefined; generation: number } | undefined>(undefined);
  if (!permissionScopeGeneration.current || permissionScopeGeneration.current.key !== permissionScopeKey) {
    permissionScopeGeneration.current = {
      key: permissionScopeKey,
      generation: ++nextPermissionScopeGeneration,
    };
  }
  const permissionGeneration = permissionScopeGeneration.current.generation;
  const lastPermissionRefresh = useRef<{
    generation: number;
    workspaceData: unknown;
    workspaceError: unknown;
    projectData: unknown;
    projectError: unknown;
  }>({
    generation: -1,
    workspaceData: undefined,
    workspaceError: undefined,
    projectData: undefined,
    projectError: undefined,
  });
  // derived values
  const canPerformWorkspaceMemberActions = allowPermissions(
    [EUserPermissions.ADMIN, EUserPermissions.MEMBER],
    EUserPermissionsLevel.WORKSPACE
  );
  const allWorkspaces = workspaces ? Object.values(workspaces) : undefined;
  const currentWorkspace =
    (allWorkspaces && allWorkspaces.find((workspace) => workspace?.slug === workspaceSlug)) || undefined;
  const hasCurrentWorkspace = !!currentWorkspace;
  const currentWorkspaceInfo = workspaceSlug && workspaceInfoBySlug(workspaceSlug.toString());
  const permissionRequestOwner = currentUser?.id ? `${currentUser.id}:${permissionGeneration}` : undefined;

  useLayoutEffect(() => {
    const slug = workspaceSlug?.toString();
    if (!slug || !currentUser?.id || !hasCurrentWorkspace || !permissionRequestOwner) {
      clearWorkspacePermissionScope();
      return;
    }
    activateWorkspacePermissionScope(slug, permissionRequestOwner);
    return () => clearWorkspacePermissionScope(slug, permissionRequestOwner);
  }, [
    activateWorkspacePermissionScope,
    clearWorkspacePermissionScope,
    currentUser?.id,
    hasCurrentWorkspace,
    permissionRequestOwner,
    workspaceSlug,
  ]);

  // fetching user workspace information
  const workspaceMemberInfo = useSWR(
    workspaceSlug && currentWorkspace && currentUser?.id
      ? [WORKSPACE_MEMBER_ME_INFORMATION(workspaceSlug.toString()), currentUser.id, permissionGeneration]
      : null,
    workspaceSlug && currentWorkspace && permissionRequestOwner
      ? () => fetchUserWorkspaceInfo(workspaceSlug.toString(), permissionRequestOwner)
      : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );
  const projectRoleInfo = useSWR(
    workspaceSlug && currentWorkspace && currentUser?.id
      ? [WORKSPACE_PROJECTS_ROLES_INFORMATION(workspaceSlug.toString()), currentUser.id, permissionGeneration]
      : null,
    workspaceSlug && currentWorkspace && permissionRequestOwner
      ? () => fetchUserProjectPermissions(workspaceSlug.toString(), permissionRequestOwner)
      : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );

  useEffect(() => {
    const slug = workspaceSlug?.toString();
    if (!slug || !currentUser?.id || !currentWorkspace || workspaceMemberInfo.isLoading || projectRoleInfo.isLoading) {
      return;
    }
    if (permissionRequestOwner) settleWorkspacePermissionScope(slug, permissionRequestOwner);
    const expectedScope = { userId: currentUser.id, workspaceSlug: slug };
    if (!currentWork.isScopeCurrent(expectedScope)) return;
    const previous = lastPermissionRefresh.current;
    if (
      previous?.generation === permissionGeneration &&
      previous.workspaceData === workspaceMemberInfo.data &&
      previous.workspaceError === workspaceMemberInfo.error &&
      previous.projectData === projectRoleInfo.data &&
      previous.projectError === projectRoleInfo.error
    ) {
      return;
    }
    lastPermissionRefresh.current = {
      generation: permissionGeneration,
      workspaceData: workspaceMemberInfo.data,
      workspaceError: workspaceMemberInfo.error,
      projectData: projectRoleInfo.data,
      projectError: projectRoleInfo.error,
    };
    void currentWork.refreshAfterPermissionChange(expectedScope, currentWorkContextVersion).catch(() => undefined);
  }, [
    currentUser?.id,
    currentWorkContextVersion,
    currentWork,
    permissionGeneration,
    permissionRequestOwner,
    settleWorkspacePermissionScope,
    projectRoleInfo.data,
    projectRoleInfo.error,
    projectRoleInfo.isLoading,
    workspaceMemberInfo.data,
    workspaceMemberInfo.error,
    workspaceMemberInfo.isLoading,
    workspaceSlug,
    currentWorkspace,
  ]);

  // fetching workspace projects
  useSWR(
    workspaceSlug && currentWorkspace ? WORKSPACE_PARTIAL_PROJECTS(workspaceSlug.toString()) : null,
    workspaceSlug && currentWorkspace ? () => fetchPartialProjects(workspaceSlug.toString()) : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );
  // fetch workspace members
  useSWR(
    workspaceSlug && currentWorkspace ? WORKSPACE_MEMBERS(workspaceSlug.toString()) : null,
    workspaceSlug && currentWorkspace ? () => fetchWorkspaceMembers(workspaceSlug.toString()) : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );
  // fetch workspace favorite
  useSWR(
    workspaceSlug && currentWorkspace && canPerformWorkspaceMemberActions
      ? WORKSPACE_FAVORITE(workspaceSlug.toString())
      : null,
    workspaceSlug && currentWorkspace && canPerformWorkspaceMemberActions
      ? () => fetchFavorite(workspaceSlug.toString())
      : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );
  // fetch workspace states
  useSWR(
    workspaceSlug ? WORKSPACE_STATES(workspaceSlug.toString()) : null,
    workspaceSlug ? () => fetchWorkspaceStates(workspaceSlug.toString()) : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );

  // fetch workspace sidebar preferences
  useSWR(
    workspaceSlug ? WORKSPACE_SIDEBAR_PREFERENCES(workspaceSlug.toString()) : null,
    workspaceSlug ? () => fetchSidebarNavigationPreferences(workspaceSlug.toString()) : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );

  // fetch workspace project navigation preferences
  useSWR(
    workspaceSlug ? WORKSPACE_PROJECT_NAVIGATION_PREFERENCES(workspaceSlug.toString()) : null,
    workspaceSlug ? () => fetchProjectNavigationPreferences(workspaceSlug.toString()) : null,
    { revalidateIfStale: false, revalidateOnFocus: false }
  );

  const handleSignOut = async () => {
    await signOut().catch(() =>
      setToast({
        type: "error",
        title: "Error!",
        message: "Failed to sign out. Please try again.",
      })
    );
  };

  // if list of workspaces are not there then we have to render the spinner
  if (isParentLoading || allWorkspaces === undefined || loader) {
    return (
      <div className="grid h-full place-items-center rounded-lg border border-subtle p-4">
        <div className="flex flex-col items-center gap-3 text-center">
          <LogoSpinner />
        </div>
      </div>
    );
  }

  // if workspaces are there and we are trying to access the workspace that we are not part of then show the existing workspaces
  if (currentWorkspace === undefined && !currentWorkspaceInfo) {
    return (
      <div className="relative flex h-full w-full flex-col items-center justify-center bg-surface-2">
        <div className="relative container mx-auto flex h-full w-full flex-col overflow-hidden overflow-y-auto px-5 py-14 md:px-0">
          <div className="relative flex flex-shrink-0 items-center justify-between gap-4">
            <div className="z-10 flex-shrink-0 bg-surface-2 py-4">
              <PlaneLogo className="h-9 w-auto text-primary" />
            </div>
            <div className="relative flex items-center gap-2">
              <div className="text-body-xs-medium">{currentUser?.email}</div>
              <Tooltip label="Sign out" alignOffset={8} disabled={isMobile}>
                <button
                  type="button"
                  aria-label="Sign out"
                  className="relative flex h-6 w-6 flex-shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-sm hover:bg-layer-1"
                  onClick={() => void handleSignOut()}
                >
                  <LogOutOutline width={14} height={14} />
                </button>
              </Tooltip>
            </div>
          </div>
          <div className="relative flex h-full w-full flex-grow flex-col items-center justify-center">
            <EmptyStateDetailed
              align="center"
              assetKey="invalid-link"
              assetClassName="size-40"
              title="Workspace not found"
              description="No workspace found with the URL. It may not exist or you lack authorization to view it."
              customButton={
                <div className="flex flex-col gap-4 sm:flex-row">
                  {allWorkspaces.length > 0 ? (
                    <>
                      <Button
                        variant="primary"
                        size="lg"
                        stretch="auto"
                        label="Go Home"
                        nativeButton={false}
                        render={<Link href="/" />}
                      />
                      <Button
                        variant="secondary"
                        size="lg"
                        stretch="auto"
                        label="Visit Profile"
                        nativeButton={false}
                        render={<Link href="/settings/profile/general/" />}
                      />
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      size="lg"
                      stretch="auto"
                      label="Create new workspace"
                      nativeButton={false}
                      render={<Link href="/create-workspace/" />}
                    />
                  )}
                </div>
              }
            />
          </div>

          <div className="absolute top-0 bottom-0 left-4 w-0 bg-layer-1 md:w-0.5" />
        </div>
      </div>
    );
  }

  // while user does not have access to view that workspace
  if (currentWorkspaceInfo === undefined) {
    return (
      <div className={`h-screen w-full overflow-hidden bg-surface-1`}>
        <div className="grid h-full place-items-center p-4">
          <div className="space-y-8 text-center">
            <div className="space-y-2">
              <h3 className="text-h6-semibold">Not Authorized!</h3>
              <p className="mx-auto w-1/2 text-body-xs-regular text-secondary">
                You{"'"}re not a member of this workspace. Please contact the workspace admin to get an invitation or
                check your pending invitations.
              </p>
            </div>
            <div className="flex items-center justify-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                stretch="auto"
                label="Check pending invites"
                nativeButton={false}
                render={<Link href="/invitations" />}
              />
              <Button
                variant="primary"
                size="sm"
                stretch="auto"
                label="Create new workspace"
                nativeButton={false}
                render={<Link href="/create-workspace" />}
              />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
});
