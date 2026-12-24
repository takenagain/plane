/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// The layouts register their drag sources and drop targets with the drag library. These tests take the registered
// callbacks from the real components: every layout offers its own work items to Current Work, and none of them accepts a
// Current Work row, because such a row is not the work item and dropping it must not move, reschedule or delete one.
// They do not simulate a pointer; the browser suite covers a real drag.

import { cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

type TSource = { source: { data: Record<string, unknown>; element?: HTMLElement } };
type TDropTarget = { canDrop: (args: TSource) => boolean; onDrop: (args: Record<string, unknown>) => void };
type TDraggable = { canDrag: () => boolean; getInitialData: () => Record<string, unknown> };

const registered = vi.hoisted(() => ({ draggables: [] as unknown[], dropTargets: [] as unknown[] }));

vi.mock("next/navigation", () => ({ useParams: () => ({ workspaceSlug: "acme" }) }));
vi.mock("mobx-react", () => ({ observer: (component: unknown) => component }));
vi.mock("@atlaskit/pragmatic-drag-and-drop/element/adapter", () => ({
  draggable: (config: unknown) => {
    registered.draggables.push(config);
    return () => undefined;
  },
  dropTargetForElements: (config: unknown) => {
    registered.dropTargets.push(config);
    return () => undefined;
  },
}));
vi.mock("@plane/blocks/toast", () => ({ setToast: vi.fn() }));
vi.mock("@plane/blocks/spinner", () => ({ Spinner: () => null }));
vi.mock("@plane/blocks/common", () => ({ DropIndicator: () => null }));
vi.mock("@plane/blocks/layout", () => ({
  ControlLink: ({ children, ref }: { children: ReactNode; ref?: React.Ref<HTMLAnchorElement> }) => (
    <a ref={ref} href="#work-item">
      {children}
    </a>
  ),
  Row: ({ children, ref }: { children: ReactNode; ref?: React.Ref<HTMLDivElement> }) => <div ref={ref}>{children}</div>,
}));
vi.mock("@makeplane/propel/components/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/core/render-if-visible-HOC", () => ({ default: () => null }));
vi.mock("@/components/core/multiple-select", () => ({ MultipleSelectEntityAction: () => null }));
vi.mock("@/components/ui/loader/layouts/list-layout-loader", () => ({ ListLoaderItemRow: () => null }));
vi.mock("@/components/issues/issue-layouts/properties", () => ({ IssueProperties: () => null }));
vi.mock("@/components/issues/issue-layouts/properties/all-properties", () => ({ IssueProperties: () => null }));
vi.mock("@/components/issues/issue-detail/issue-identifier", () => ({ IssueIdentifier: () => null }));
vi.mock("@/components/issues/issue-layouts/calendar/issue-blocks", () => ({ CalendarIssueBlocks: () => null }));
vi.mock("@/components/issues/issue-layouts/calendar/issue-block", () => ({
  CalendarIssueBlock: ({ ref }: { ref?: React.Ref<HTMLAnchorElement> }) => (
    <a ref={ref} href="#work-item">
      Offered item
    </a>
  ),
}));
vi.mock("@/components/issues/issue-layouts/utils", () => ({
  HIGHLIGHT_CLASS: "highlight",
  HIGHLIGHT_WITH_LINE: "highlight-with-line",
  calculateIdentifierWidth: () => 0,
  getIssueBlockId: (issueId: string) => `block-${issueId}`,
  getSourceFromDropPayload: ({ source }: TSource) => ({ id: source.data.id }),
  highlightIssueOnDrop: vi.fn(),
  isIssueNew: () => false,
}));
vi.mock("@/hooks/store/use-app-theme", () => ({ useAppTheme: () => ({ sidebarCollapsed: false }) }));
vi.mock("@/hooks/store/use-kanban-view", () => ({
  useKanbanView: () => ({ isDragging: false, setIsDragging: vi.fn() }),
}));
vi.mock("@/hooks/store/use-project", () => ({ useProject: () => ({ getProjectIdentifierById: () => "ACME" }) }));
vi.mock("@/hooks/store/use-issue-detail", () => ({
  useIssueDetail: () => ({
    issue: { getIssueById: (id: string) => issuesMap[id] },
    getIsIssuePeeked: () => false,
    peekIssue: undefined,
    setPeekIssue: vi.fn(),
    subIssues: { subIssuesByIssueId: () => [], fetchSubIssues: vi.fn() },
  }),
}));
vi.mock("@/hooks/use-issue-peek-overview-redirection", () => ({ default: () => ({ handleRedirection: vi.fn() }) }));
vi.mock("@/hooks/use-list-row-properties-budget", () => ({
  useListRowPropertiesBudget: () => ({
    rowRef: () => undefined,
    leadingRef: { current: null },
    quickActionsRef: { current: null },
    budgetPx: 0,
  }),
}));
vi.mock("@/hooks/use-platform-os", () => ({ usePlatformOS: () => ({ isMobile: false }) }));

import { GanttDnDHOC } from "@/components/gantt-chart/sidebar/gantt-dnd-HOC";
import { CalendarDayTile } from "@/components/issues/issue-layouts/calendar/day-tile";
import { CalendarIssueBlockRoot } from "@/components/issues/issue-layouts/calendar/issue-block-root";
import { KanbanIssueBlock } from "@/components/issues/issue-layouts/kanban/block";
import { KanbanDeleteDropZone } from "@/components/issues/issue-layouts/kanban/kanban-delete-drop-zone";
import { IssueBlock } from "@/components/issues/issue-layouts/list/block";
import { IssueBlockRoot } from "@/components/issues/issue-layouts/list/block-root";
import { readCurrentWorkDragSource } from "@/components/workspace/sidebar/current-work.dnd";

const issueId = "240a5a6a-7a7a-4e4e-9b9b-123456789abc";
const otherIssueId = "240a5a6a-7a7a-4e4e-9b9b-123456789abd";
const workItem: TSource = { source: { data: { id: otherIssueId, type: "ISSUE", date: "2026-12-23" } } };
// The `id` is not part of a real row. It is here so that only the row marker can be the reason for a refusal.
const currentWorkRow: TSource = {
  source: {
    data: {
      id: otherIssueId,
      type: "ISSUE",
      date: "2026-12-23",
      currentWorkSource: { kind: "entry", entryId: otherIssueId, workspaceSlug: "acme", listInstanceId: "list-a" },
    },
  },
};

const issuesMap: Record<string, object> = {
  [issueId]: { id: issueId, name: "Offered item", project_id: "project-1", created_at: "x" },
};
const shared = {
  issueId,
  issuesMap: issuesMap as never,
  groupId: "group-1",
  updateIssue: undefined,
  quickActions: () => null,
  canEditProperties: () => true,
  displayProperties: undefined,
};
const listProps = {
  ...shared,
  nestingLevel: 0,
  selectionHelpers: { getIsEntitySelected: () => false, getIsEntityActive: () => false } as never,
};

const listRow = () => (
  <IssueBlock
    {...listProps}
    isExpanded={false}
    setExpanded={vi.fn()}
    isCurrentBlockDragging={false}
    setIsCurrentBlockDragging={vi.fn()}
    canDrag
  />
);
const listDropRow = () => <IssueBlockRoot {...listProps} containerRef={createRef()} isDragAllowed canDropOverIssue />;
const boardCard = () => (
  <KanbanIssueBlock {...shared} subGroupId="" draggableId="card" canDropOverIssue canDragIssuesInCurrentGrouping />
);
const timelineRow = (onDrop = vi.fn()) => (
  <GanttDnDHOC id={issueId} isLastChild={false} isDragEnabled workspaceSlug="acme" onDrop={onDrop}>
    {() => null}
  </GanttDnDHOC>
);
const calendarItem = () => (
  <CalendarIssueBlockRoot
    issueId={issueId}
    quickActions={() => null}
    isDragDisabled={false}
    canEditProperties={() => true}
  />
);
const calendarDay = (handleDragAndDrop = vi.fn(async () => undefined)) => (
  <CalendarDayTile
    issuesFilterStore={{} as never}
    date={{ date: new Date(2026, 11, 24), is_current_month: true } as never}
    issues={undefined}
    groupedIssueIds={{}}
    loadMoreIssues={vi.fn()}
    getPaginationData={() => undefined}
    getGroupIssueCount={() => undefined}
    quickActions={() => null}
    handleDragAndDrop={handleDragAndDrop}
    selectedDate={new Date(2026, 11, 24)}
    setSelectedDate={vi.fn()}
    canEditProperties={() => true}
  />
);

function onlyDropTarget(): TDropTarget {
  expect(registered.dropTargets).toHaveLength(1);
  return registered.dropTargets[0] as TDropTarget;
}

afterEach(() => {
  cleanup();
  registered.draggables.length = 0;
  registered.dropTargets.length = 0;
});

describe("work items offered to Current Work", () => {
  it.each([
    ["list row", listRow],
    ["board card", boardCard],
    ["timeline row", () => timelineRow()],
    ["calendar item", calendarItem],
  ])("%s can be dragged and is read as its own work item", (_name, element) => {
    render(element());
    expect(registered.draggables).toHaveLength(1);
    const source = registered.draggables[0] as TDraggable;
    expect(source.canDrag()).toBe(true);
    expect(readCurrentWorkDragSource(source.getInitialData(), "acme")).toEqual({
      kind: "work_item",
      issueId,
      workspaceSlug: "acme",
    });
    expect(readCurrentWorkDragSource(source.getInitialData(), "other-workspace")).toBeUndefined();
  });
});

describe("Current Work rows on the layouts", () => {
  it.each([
    ["list row", listDropRow],
    ["board card", boardCard],
    ["calendar day", () => calendarDay()],
    ["delete zone", () => <KanbanDeleteDropZone onRequestDelete={vi.fn()} />],
  ])("%s accepts a work item and refuses a Current Work row", (_name, element) => {
    render(element());
    expect(onlyDropTarget().canDrop(workItem)).toBe(true);
    expect(onlyDropTarget().canDrop(currentWorkRow)).toBe(false);
  });

  it("timeline row accepts only a timeline row", () => {
    render(timelineRow());
    const timelineItem = { source: { data: { ...workItem.source.data, dragInstanceId: "GANTT_REORDER" } } };
    expect(onlyDropTarget().canDrop(timelineItem)).toBe(true);
    expect(onlyDropTarget().canDrop(currentWorkRow)).toBe(false);
  });

  it("delete zone never asks to delete for a Current Work row that is dropped anyway", () => {
    const onRequestDelete = vi.fn();
    render(<KanbanDeleteDropZone onRequestDelete={onRequestDelete} />);
    onlyDropTarget().onDrop(currentWorkRow);
    expect(onRequestDelete).not.toHaveBeenCalled();
    onlyDropTarget().onDrop(workItem);
    expect(onRequestDelete).toHaveBeenCalledExactlyOnceWith(otherIssueId);
  });

  it("calendar day never reschedules for a Current Work row that is dropped anyway", () => {
    const handleDragAndDrop = vi.fn(async () => undefined);
    render(calendarDay(handleDragAndDrop));
    const self = { data: { date: "2026-12-24" } };
    onlyDropTarget().onDrop({ ...currentWorkRow, self });
    expect(handleDragAndDrop).not.toHaveBeenCalled();
    onlyDropTarget().onDrop({ ...workItem, self });
    expect(handleDragAndDrop).toHaveBeenCalledExactlyOnceWith(otherIssueId, undefined, "2026-12-23", "2026-12-24");
  });
});
