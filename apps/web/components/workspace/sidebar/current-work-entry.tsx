/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useEffect, useRef, useState } from "react";
import { combine } from "@atlaskit/pragmatic-drag-and-drop/combine";
import { draggable, dropTargetForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { Icon } from "@makeplane/propel/components/icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@makeplane/propel/components/menu";
import { DeleteOutline } from "@makeplane/propel/icons";
import { useTranslation } from "@plane/i18n";
import type { TCurrentWorkEntry } from "@/services/current-work.service";
import { readCurrentWorkDragSource } from "./current-work.dnd";

type Props = {
  entry: TCurrentWorkEntry;
  index: number;
  count: number;
  workspaceSlug: string;
  listInstanceId: string;
  projectionVersion: number;
  isMutating: boolean;
  onMove: (entryId: string, delta: -1 | 1) => Promise<boolean>;
  onRemove: (entryId: string, index: number, restoreFocus?: boolean) => void;
  onDropReorder: (sourceId: string, targetId: string, after: boolean) => void;
};

export function CurrentWorkEntryRow(props: Props) {
  const {
    entry,
    index,
    count,
    workspaceSlug,
    listInstanceId,
    projectionVersion,
    isMutating,
    onMove,
    onRemove,
    onDropReorder,
  } = props;
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const dragHandleRef = useRef<HTMLButtonElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [keyboardLiftedState, setKeyboardLiftedState] = useState<
    { entryId: string; projectionVersion: number } | undefined
  >();
  const [dropPosition, setDropPosition] = useState<"before" | "after">();
  const title =
    entry.kind === "text"
      ? entry.text
      : "issue" in entry
        ? `${entry.issue.identifier} ${entry.issue.title}`
        : t("sidebar.current_work.unavailable_item");
  const itemHref =
    entry.kind === "work_item" && "issue" in entry
      ? `/${workspaceSlug}/projects/${entry.issue.project_id}/issues/${entry.issue.id}`
      : undefined;
  const keyboardLifted =
    keyboardLiftedState?.entryId === entry.id && keyboardLiftedState.projectionVersion === projectionVersion;
  const setKeyboardLifted = (lifted: boolean) => {
    setKeyboardLiftedState(lifted ? { entryId: entry.id, projectionVersion } : undefined);
  };
  const keyboardMessage = keyboardLifted ? t("sidebar.current_work.drag_entry", { entry: title }) : "";

  useEffect(() => {
    const element = rowRef.current;
    const dragHandle = dragHandleRef.current;
    if (!element || !dragHandle) return;
    const cleanup = combine(
      draggable({
        element,
        dragHandle,
        canDrag: () => !isMutating,
        getInitialData: () => ({
          currentWorkSource: { kind: "entry", entryId: entry.id, workspaceSlug, listInstanceId },
        }),
        onDragStart: () => setIsDragging(true),
        onDrop: () => setIsDragging(false),
      }),
      dropTargetForElements({
        element,
        canDrop: ({ source }) => {
          if (isMutating) return false;
          const marker = readCurrentWorkDragSource(source.data, workspaceSlug, listInstanceId);
          return marker?.kind === "entry" && marker.entryId !== entry.id;
        },
        onDrag: ({ location }) => {
          const input = location.current.input;
          if (!input) return;
          const bounds = element.getBoundingClientRect();
          setDropPosition(input.clientY > bounds.top + bounds.height / 2 ? "after" : "before");
        },
        onDragLeave: () => setDropPosition(undefined),
        onDrop: ({ source, location }) => {
          setDropPosition(undefined);
          if (isMutating) return;
          const marker = readCurrentWorkDragSource(source.data, workspaceSlug, listInstanceId);
          const input = location.current.input;
          if (marker?.kind !== "entry" || !input) return;
          const bounds = element.getBoundingClientRect();
          onDropReorder(marker.entryId, entry.id, input.clientY > bounds.top + bounds.height / 2);
        },
      })
    );
    return () => {
      cleanup();
      setIsDragging(false);
      setDropPosition(undefined);
    };
  }, [entry.id, isMutating, listInstanceId, onDropReorder, workspaceSlug]);

  useEffect(() => {
    if (!keyboardLifted || !isMutating) return;
    // While a move is saved the disabled handle has no focus, so Escape goes to the page.
    const dropOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setKeyboardLiftedState(undefined);
    };
    document.addEventListener("keydown", dropOnEscape, true);
    return () => document.removeEventListener("keydown", dropOnEscape, true);
  }, [isMutating, keyboardLifted]);

  return (
    <div
      ref={rowRef}
      id={`current-work-entry-${entry.id}`}
      tabIndex={-1}
      className={`group relative flex min-w-0 items-center gap-1 rounded px-1 py-1 text-body-xs-regular focus-within:bg-surface-2 hover:bg-surface-2 ${dropPosition === "before" ? "before:absolute before:-top-0.5 before:right-0 before:left-0 before:h-0.5 before:bg-accent-primary" : ""} ${dropPosition === "after" ? "after:absolute after:right-0 after:-bottom-0.5 after:left-0 after:h-0.5 after:bg-accent-primary" : ""} ${isDragging ? "opacity-40" : ""}`}
    >
      <button
        ref={dragHandleRef}
        type="button"
        aria-label={t("sidebar.current_work.drag_entry", { entry: title })}
        aria-pressed={keyboardLifted}
        disabled={isMutating}
        className="cursor-grab rounded px-0.5 text-tertiary hover:text-primary focus-visible:outline focus-visible:outline-2 disabled:cursor-wait"
        onKeyDown={(event) => {
          if (isMutating) return;
          if ((event.key === " " || event.key === "Enter") && !keyboardLifted) {
            event.preventDefault();
            setKeyboardLifted(true);
          } else if ((event.key === " " || event.key === "Enter") && keyboardLifted) {
            event.preventDefault();
            setKeyboardLifted(false);
          } else if (event.key === "Escape" && keyboardLifted) {
            event.preventDefault();
            setKeyboardLifted(false);
          } else if (keyboardLifted && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            const delta = event.key === "ArrowUp" ? -1 : 1;
            if ((delta < 0 && index === 0) || (delta > 0 && index === count - 1)) return;
            void onMove(entry.id, delta).then((keepFocus) => {
              if (keepFocus) dragHandleRef.current?.focus();
              else setKeyboardLifted(false);
            });
          }
        }}
        onBlur={() => {
          // Saving a move disables the handle, and that alone takes focus from it.
          if (!isMutating) setKeyboardLifted(false);
        }}
      >
        ⠿
      </button>
      {itemHref ? (
        <a href={itemHref} className="min-w-0 flex-1 truncate text-secondary hover:text-primary" title={title}>
          {title}
        </a>
      ) : (
        <span
          className={`min-w-0 flex-1 truncate ${entry.kind === "text" ? "text-secondary" : "text-tertiary italic"}`}
          title={title}
        >
          {title}
        </span>
      )}
      <button
        type="button"
        aria-label={t("sidebar.current_work.remove_entry", { entry: title })}
        title={t("sidebar.current_work.remove")}
        disabled={isMutating}
        className="flex size-7 items-center justify-center rounded text-tertiary opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-primary focus:opacity-100 [@media(pointer:coarse)]:opacity-100"
        onClick={() => onRemove(entry.id, index)}
      >
        <Icon icon={DeleteOutline} />
      </button>
      <Menu>
        <MenuTrigger
          render={
            <button
              type="button"
              aria-label={t("aria_labels.common.more_actions")}
              disabled={isMutating}
              className="flex size-7 items-center justify-center rounded text-tertiary opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-primary focus:opacity-100 [@media(pointer:coarse)]:opacity-100"
            >
              ⋯
            </button>
          }
        />
        <MenuContent side="bottom" align="end">
          <MenuItem
            disabled={index === 0 || isMutating}
            label={t("sidebar.current_work.move_up")}
            onClick={() => {
              void onMove(entry.id, -1).then((keepFocus) => {
                if (keepFocus) dragHandleRef.current?.focus();
              });
            }}
          />
          <MenuItem
            disabled={index === count - 1 || isMutating}
            label={t("sidebar.current_work.move_down")}
            onClick={() => {
              void onMove(entry.id, 1).then((keepFocus) => {
                if (keepFocus) dragHandleRef.current?.focus();
              });
            }}
          />
          <MenuItem
            disabled={isMutating}
            label={t("sidebar.current_work.remove")}
            onClick={() => onRemove(entry.id, index, true)}
          />
        </MenuContent>
      </Menu>
      <p role="status" aria-live="polite" className="sr-only">
        {keyboardMessage}
      </p>
    </div>
  );
}
