import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PluginSummary } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, GripVerticalIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useNativeTitlebarHeight } from "~/lib/windowControlsOverlay";
import { m } from "~/i18n/messages";
import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { PluginIconGlyph } from "./pluginIcons";
import { PluginHostActionsMenu } from "./PluginHostActionsMenu";
import {
  type DockSide,
  type FloatingColumnAnchor,
  type FloatingPluginLayout,
  pluginInstanceKey,
  usePluginLayoutStore,
} from "./pluginLayoutStore";
import { PluginSandboxFrame } from "./PluginSandboxFrame";
import { PluginStatusBadgeForKey } from "./PluginStatusBadge";

const WIDGET_HEADER_HEIGHT = 32;
const VIEWPORT_MARGIN = 8;
const DEFAULT_BOTTOM_OFFSET = 84;
const DEFAULT_RIGHT_OFFSET = 16;
const STACK_STEP_PX = 24;
const DOCK_GAP_PX = 12;
const SNAP_DISTANCE_PX = 64;
const MIN_DOCKED_BODY_HEIGHT = 160;
const MAX_DOCKED_BODY_HEIGHT = 800;

interface DragSession {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly originX: number;
  readonly originY: number;
}

interface ResizeSession {
  readonly pointerId: number;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly originWidth: number;
  readonly originHeight: number;
}

interface DockedWidgetSlot {
  readonly key: string;
  readonly side: DockSide;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly maxBodyHeight: number;
  readonly outerHeight: number;
}

interface ActiveDragPreview {
  readonly key: string;
  readonly fromDocked: boolean;
  readonly fromSide: DockSide | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly outerHeight: number;
}

interface ActiveResizePreview {
  readonly key: string;
  readonly height: number;
}

interface SnapTarget {
  readonly side: DockSide;
  readonly anchor: FloatingColumnAnchor;
  readonly insertIndex: number;
  readonly lineY: number;
}

function clampDockedBodyHeight(height: number): number {
  return Math.round(Math.min(MAX_DOCKED_BODY_HEIGHT, Math.max(MIN_DOCKED_BODY_HEIGHT, height)));
}

function clampWidgetRect(options: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly minY: number;
}) {
  const maxWidth = Math.max(220, options.viewportWidth - VIEWPORT_MARGIN * 2);
  const maxHeight = Math.max(
    160,
    options.viewportHeight - options.minY - WIDGET_HEADER_HEIGHT - VIEWPORT_MARGIN,
  );
  const width = Math.min(Math.max(220, options.width), Math.min(900, maxWidth));
  const height = Math.min(Math.max(160, options.height), Math.min(800, maxHeight));
  const maxX = Math.max(VIEWPORT_MARGIN, options.viewportWidth - width - VIEWPORT_MARGIN);
  const maxY = Math.max(
    options.minY,
    options.viewportHeight - WIDGET_HEADER_HEIGHT - VIEWPORT_MARGIN,
  );
  return {
    x: Math.round(Math.min(maxX, Math.max(VIEWPORT_MARGIN, options.x))),
    y: Math.round(Math.min(maxY, Math.max(options.minY, options.y))),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function prefersDockedLayout(saved: FloatingPluginLayout | undefined): boolean {
  if (saved?.docked !== undefined) return saved.docked;
  return saved?.x === undefined && saved?.y === undefined;
}

function resolveLockedDockSide(saved: FloatingPluginLayout | undefined): DockSide | null {
  if (!prefersDockedLayout(saved)) return null;
  return saved?.dockSide ?? "right";
}

function resolveEffectiveDockSide(
  saved: FloatingPluginLayout | undefined,
  leftColumnAnchor: FloatingColumnAnchor | null,
  rightColumnAnchor: FloatingColumnAnchor | null,
): DockSide | null {
  const lockedSide = resolveLockedDockSide(saved);
  if (lockedSide === null) return null;
  if (lockedSide === "left") {
    return leftColumnAnchor !== null ? "left" : null;
  }
  return rightColumnAnchor !== null ? "right" : null;
}

function resolveDefaultLayout(
  saved: FloatingPluginLayout | undefined,
  plugin: PluginSummary,
  index: number,
  viewport: { readonly width: number; readonly height: number },
  minY: number,
  dockedSlot: DockedWidgetSlot | undefined,
) {
  if (dockedSlot !== undefined) {
    return {
      x: dockedSlot.x,
      y: dockedSlot.y,
      width: dockedSlot.width,
      height: dockedSlot.height,
      collapsed: saved?.collapsed ?? false,
      zOrder: saved?.zOrder ?? 1,
      docked: true as const,
      dockSide: dockedSlot.side,
    };
  }
  const baseWidth = saved?.width ?? plugin.manifest.defaultSize?.width ?? 280;
  const baseHeight = saved?.height ?? plugin.manifest.defaultSize?.height ?? 220;
  const defaultX = viewport.width - baseWidth - (DEFAULT_RIGHT_OFFSET + index * STACK_STEP_PX);
  const defaultY =
    viewport.height -
    (baseHeight + WIDGET_HEADER_HEIGHT) -
    (DEFAULT_BOTTOM_OFFSET + index * STACK_STEP_PX);
  const clamped = clampWidgetRect({
    x: saved?.x ?? defaultX,
    y: saved?.y ?? defaultY,
    width: baseWidth,
    height: baseHeight,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    minY,
  });
  return {
    ...clamped,
    collapsed: saved?.collapsed ?? false,
    zOrder: saved?.zOrder ?? 1,
    docked: false as const,
    dockSide: null,
  };
}

function computeSnapTargetForColumn(
  side: DockSide,
  anchor: FloatingColumnAnchor | null,
  dockedSlots: ReadonlyArray<DockedWidgetSlot>,
  drag: ActiveDragPreview | null,
): SnapTarget | null {
  if (anchor === null || drag === null) return null;
  const horizontalDelta = Math.abs(drag.x - anchor.left);
  const dragCenterX = drag.x + drag.width / 2;
  const overlapsColumn =
    drag.x + drag.width >= anchor.left + 60 &&
    drag.x <= anchor.left + anchor.width + SNAP_DISTANCE_PX;
  const inSnapColumn =
    horizontalDelta <= SNAP_DISTANCE_PX ||
    overlapsColumn ||
    (dragCenterX >= anchor.left - 24 &&
      dragCenterX <= anchor.left + anchor.width + SNAP_DISTANCE_PX);
  if (!inSnapColumn) return null;

  const otherSlots = dockedSlots.filter((slot) => slot.key !== drag.key);
  const dragCenterY = drag.y + drag.outerHeight / 2;
  let insertIndex = 0;
  for (const slot of otherSlots) {
    if (dragCenterY > slot.y + slot.outerHeight / 2) {
      insertIndex += 1;
    }
  }

  let lineY = anchor.startY;
  if (otherSlots.length > 0) {
    if (insertIndex === 0) {
      lineY = otherSlots[0]!.y - DOCK_GAP_PX / 2;
    } else if (insertIndex >= otherSlots.length) {
      const last = otherSlots[otherSlots.length - 1]!;
      lineY = last.y + last.outerHeight + DOCK_GAP_PX / 2;
    } else {
      const prev = otherSlots[insertIndex - 1]!;
      const next = otherSlots[insertIndex]!;
      lineY = Math.round((prev.y + prev.outerHeight + next.y) / 2);
    }
  }
  lineY = Math.min(anchor.columnBottom, Math.max(anchor.startY, lineY));

  return { side, anchor, insertIndex, lineY };
}

function computeSnapTarget(
  leftAnchor: FloatingColumnAnchor | null,
  leftSlots: ReadonlyArray<DockedWidgetSlot>,
  rightAnchor: FloatingColumnAnchor | null,
  rightSlots: ReadonlyArray<DockedWidgetSlot>,
  drag: ActiveDragPreview | null,
): SnapTarget | null {
  if (drag === null) return null;
  const leftTarget = computeSnapTargetForColumn("left", leftAnchor, leftSlots, drag);
  const rightTarget = computeSnapTargetForColumn("right", rightAnchor, rightSlots, drag);
  if (leftTarget !== null && rightTarget !== null) {
    const dragCenterX = drag.x + drag.width / 2;
    const leftDist = Math.abs(dragCenterX - (leftTarget.anchor.left + leftTarget.anchor.width / 2));
    const rightDist = Math.abs(
      dragCenterX - (rightTarget.anchor.left + rightTarget.anchor.width / 2),
    );
    return leftDist <= rightDist ? leftTarget : rightTarget;
  }
  return leftTarget ?? rightTarget;
}

function buildDockedSlotsForColumn(options: {
  readonly side: DockSide;
  readonly anchor: FloatingColumnAnchor | null;
  readonly entries: ReadonlyArray<{ readonly plugin: PluginSummary; readonly key: string }>;
  readonly floatingByKey: Readonly<Record<string, FloatingPluginLayout>>;
  readonly activeResize: ActiveResizePreview | null;
}): Array<DockedWidgetSlot> {
  if (options.anchor === null) return [];
  const slots: Array<DockedWidgetSlot> = [];
  const desiredOuterHeights = options.entries.map((entry) => {
    const saved = options.floatingByKey[entry.key];
    const collapsed = saved?.collapsed ?? false;
    if (collapsed) return WIDGET_HEADER_HEIGHT;
    const desiredBody = clampDockedBodyHeight(
      saved?.height ?? entry.plugin.manifest.defaultSize?.height ?? 220,
    );
    return desiredBody + WIDGET_HEADER_HEIGHT;
  });

  let cursorY = options.anchor.startY;
  for (let i = 0; i < options.entries.length; i += 1) {
    const entry = options.entries[i]!;
    const saved = options.floatingByKey[entry.key];
    const collapsed = saved?.collapsed ?? false;

    let belowReservedHeight = 0;
    for (let j = i + 1; j < options.entries.length; j += 1) {
      belowReservedHeight += desiredOuterHeights[j]! + DOCK_GAP_PX;
    }

    const availableForBody =
      options.anchor.columnBottom - cursorY - WIDGET_HEADER_HEIGHT - belowReservedHeight;
    const maxBodyHeight = clampDockedBodyHeight(Math.max(MIN_DOCKED_BODY_HEIGHT, availableForBody));

    const rawHeight =
      options.activeResize?.key === entry.key
        ? options.activeResize.height
        : (saved?.height ?? entry.plugin.manifest.defaultSize?.height ?? 220);
    const bodyHeight = Math.min(maxBodyHeight, clampDockedBodyHeight(rawHeight));
    const outerHeight = collapsed ? WIDGET_HEADER_HEIGHT : bodyHeight + WIDGET_HEADER_HEIGHT;
    slots.push({
      key: entry.key,
      side: options.side,
      x: options.anchor.left,
      y: cursorY,
      width: options.anchor.width,
      height: bodyHeight,
      maxBodyHeight,
      outerHeight,
    });
    cursorY += outerHeight + DOCK_GAP_PX;
  }
  return slots;
}

function FloatingWidgetCard(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly index: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly minY: number;
  readonly leftColumnAnchor: FloatingColumnAnchor | null;
  readonly rightColumnAnchor: FloatingColumnAnchor | null;
  readonly dockedSlot: DockedWidgetSlot | undefined;
  readonly leftDockedSlots: ReadonlyArray<DockedWidgetSlot>;
  readonly rightDockedSlots: ReadonlyArray<DockedWidgetSlot>;
  readonly orderedLeftDockedKeys: ReadonlyArray<string>;
  readonly orderedRightDockedKeys: ReadonlyArray<string>;
  readonly suppressDockTransition: boolean;
  readonly topZOrder: number;
  readonly onDragPreviewChange: (preview: ActiveDragPreview | null) => void;
  readonly onResizePreviewChange: (preview: ActiveResizePreview | null) => void;
}) {
  const gt = useGT();
  const key = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);
  const savedLayout = usePluginLayoutStore((s) => s.floatingByKey[key]);
  const setPosition = usePluginLayoutStore((s) => s.setFloatingPosition);
  const setDocked = usePluginLayoutStore((s) => s.setFloatingDocked);
  const reorderDocked = usePluginLayoutStore((s) => s.reorderDockedFloating);
  const setSize = usePluginLayoutStore((s) => s.setFloatingSize);
  const setCollapsed = usePluginLayoutStore((s) => s.setFloatingCollapsed);
  const bringToFront = usePluginLayoutStore((s) => s.bringFloatingToFront);
  const canMutate = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });

  const hasAnyColumnAnchor = props.rightColumnAnchor !== null || props.leftColumnAnchor !== null;
  const lockedDockSide = resolveLockedDockSide(savedLayout);
  const autoHiddenByDetailsCard = lockedDockSide !== null && props.dockedSlot === undefined;

  const resolved = resolveDefaultLayout(
    savedLayout,
    props.plugin,
    props.index,
    props.viewport,
    props.minY,
    props.dockedSlot,
  );

  const [dragOffset, setDragOffset] = useState<{ readonly dx: number; readonly dy: number } | null>(
    null,
  );
  const [resizeDelta, setResizeDelta] = useState<{
    readonly dw: number;
    readonly dh: number;
  } | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const resizeSessionRef = useRef<ResizeSession | null>(null);

  const isDragging = dragOffset !== null;
  const activeRect = resolved.docked
    ? {
        x: isDragging
          ? Math.round(
              Math.min(
                Math.max(VIEWPORT_MARGIN, props.viewport.width - resolved.width - VIEWPORT_MARGIN),
                Math.max(VIEWPORT_MARGIN, resolved.x + (dragOffset?.dx ?? 0)),
              ),
            )
          : resolved.x,
        y: isDragging
          ? Math.round(
              Math.min(
                Math.max(
                  props.minY,
                  props.viewport.height - WIDGET_HEADER_HEIGHT - VIEWPORT_MARGIN,
                ),
                Math.max(props.minY, resolved.y + (dragOffset?.dy ?? 0)),
              ),
            )
          : resolved.y,
        width: resolved.width,
        height: resolved.height,
      }
    : clampWidgetRect({
        x: resolved.x + (dragOffset?.dx ?? 0),
        y: resolved.y + (dragOffset?.dy ?? 0),
        width: resolved.width + (resizeDelta?.dw ?? 0),
        height: resolved.height + (resizeDelta?.dh ?? 0),
        viewportWidth: props.viewport.width,
        viewportHeight: props.viewport.height,
        minY: props.minY,
      });

  const outerHeight = resolved.collapsed
    ? WIDGET_HEADER_HEIGHT
    : activeRect.height + WIDGET_HEADER_HEIGHT;

  const commitDrag = (dx: number, dy: number) => {
    const session = dragSessionRef.current;
    dragSessionRef.current = null;
    setDragOffset(null);
    props.onDragPreviewChange(null);
    if (session === null) return;

    const rawX = session.originX + dx;
    const rawY = session.originY + dy;
    const snap = computeSnapTarget(
      props.leftColumnAnchor,
      props.leftDockedSlots,
      props.rightColumnAnchor,
      props.rightDockedSlots,
      {
        key,
        fromDocked: resolved.docked,
        fromSide: resolved.dockSide,
        x: rawX,
        y: rawY,
        width: resolved.width,
        outerHeight,
      },
    );

    if (snap !== null) {
      const targetOrderedKeys =
        snap.side === "left" ? props.orderedLeftDockedKeys : props.orderedRightDockedKeys;
      if (resolved.docked && resolved.dockSide === snap.side) {
        reorderDocked(targetOrderedKeys, key, snap.insertIndex);
      } else {
        setDocked(key, true, {
          dockSide: snap.side,
          insertIndex: snap.insertIndex,
          orderedDockedKeys: targetOrderedKeys,
          defaultSize: props.plugin.manifest.defaultSize,
        });
      }
      return;
    }

    const candidate = clampWidgetRect({
      x: rawX,
      y: rawY,
      width: resolved.width,
      height: resolved.height,
      viewportWidth: props.viewport.width,
      viewportHeight: props.viewport.height,
      minY: props.minY,
    });

    if (resolved.docked) {
      setDocked(key, false, {
        x: candidate.x,
        y: candidate.y,
        defaultSize: props.plugin.manifest.defaultSize,
      });
    } else {
      setPosition(key, candidate.x, candidate.y, props.plugin.manifest.defaultSize);
    }
  };

  const commitResize = (dw: number, dh: number) => {
    const session = resizeSessionRef.current;
    resizeSessionRef.current = null;
    setResizeDelta(null);
    props.onResizePreviewChange(null);
    if (session === null) return;
    if (resolved.docked) {
      const maxHeight = props.dockedSlot?.maxBodyHeight ?? MAX_DOCKED_BODY_HEIGHT;
      const nextHeight = Math.min(maxHeight, clampDockedBodyHeight(session.originHeight + dh));
      setSize(key, session.originWidth, nextHeight, props.plugin.manifest.defaultSize);
      return;
    }
    const next = clampWidgetRect({
      x: resolved.x,
      y: resolved.y,
      width: session.originWidth + dw,
      height: session.originHeight + dh,
      viewportWidth: props.viewport.width,
      viewportHeight: props.viewport.height,
      minY: props.minY,
    });
    setSize(key, next.width, next.height, props.plugin.manifest.defaultSize);
  };

  const isInteracting = isDragging || resizeDelta !== null;
  const cancelSessions = useStableCallback(() => {
    if (dragSessionRef.current !== null && dragOffset !== null) {
      commitDrag(dragOffset.dx, dragOffset.dy);
    } else {
      dragSessionRef.current = null;
      setDragOffset(null);
      props.onDragPreviewChange(null);
    }
    if (resizeSessionRef.current !== null && resizeDelta !== null) {
      commitResize(resizeDelta.dw, resizeDelta.dh);
    } else {
      resizeSessionRef.current = null;
      setResizeDelta(null);
      props.onResizePreviewChange(null);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels active drag/resize session cleanly if window loses focus
  useEffect(() => {
    if (!isInteracting) return;
    window.addEventListener("blur", cancelSessions);
    return () => window.removeEventListener("blur", cancelSessions);
  }, [cancelSessions, isInteracting]);

  const handleCloseWidget = async () => {
    const res = await upsertPlugin({
      environmentId: props.environmentId,
      input: {
        id: props.plugin.manifest.id,
        enabled: false,
      },
    });
    if (res._tag === "Failure") {
      const err = squashAtomCommandFailure(res);
      toastManager.add({
        type: "error",
        title: gt`Failed to close widget`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
    }
  };

  const isHiddenByDetailsCard = autoHiddenByDetailsCard;
  const hiddenSlideClass =
    lockedDockSide === "left"
      ? "opacity-0 -translate-x-2 scale-[0.98]"
      : "opacity-0 translate-x-2 scale-[0.98]";
  const hiddenX =
    lockedDockSide === "left"
      ? 12
      : Math.max(VIEWPORT_MARGIN, props.viewport.width - resolved.width - 12);
  const hiddenY = Math.max(props.minY, lockedDockSide === "left" ? 60 : 160);

  return (
    <section
      aria-label={props.plugin.manifest.name}
      aria-hidden={isHiddenByDetailsCard || undefined}
      inert={isHiddenByDetailsCard || undefined}
      data-plugin-floating-card={props.plugin.manifest.id}
      data-plugin-docked={resolved.docked ? "true" : "false"}
      data-plugin-dock-side={resolved.docked ? resolved.dockSide : (lockedDockSide ?? undefined)}
      data-plugin-hidden={isHiddenByDetailsCard ? "true" : "false"}
      style={
        isHiddenByDetailsCard
          ? { left: hiddenX, top: hiddenY, width: resolved.width, zIndex: -1 }
          : {
              left: activeRect.x,
              top: activeRect.y,
              width: activeRect.width,
              zIndex: isDragging ? props.topZOrder + 10 : resolved.zOrder,
            }
      }
      onPointerDown={() => {
        if (!isHiddenByDetailsCard) {
          bringToFront(key, props.plugin.manifest.defaultSize);
        }
      }}
      className={cn(
        "fixed flex flex-col overflow-hidden dropdown-glass isolate contain-paint",
        resolved.docked || lockedDockSide !== null ? "rounded-2xl" : "rounded-xl shadow-lg",
        isHiddenByDetailsCard
          ? cn("pointer-events-none", hiddenSlideClass)
          : "pointer-events-auto opacity-100 translate-x-0 scale-100",
        !isInteracting && !props.suppressDockTransition
          ? resolved.docked
            ? "transition-[top,opacity,transform] duration-200 ease-out motion-reduce:transition-none"
            : "transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
          : "",
        !isHiddenByDetailsCard && isDragging && "opacity-90 shadow-2xl ring-1 ring-primary/40",
      )}
    >
      <div
        role="toolbar"
        aria-label={gt`Drag floating widget`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          if (
            event.target instanceof HTMLElement &&
            event.target.closest("button, [role='menuitem']")
          ) {
            return;
          }
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic pointer events have no active pointer to capture.
          }
          dragSessionRef.current = {
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            originX: resolved.x,
            originY: resolved.y,
          };
          setDragOffset({ dx: 0, dy: 0 });
          if (hasAnyColumnAnchor) {
            props.onDragPreviewChange({
              key,
              fromDocked: resolved.docked,
              fromSide: resolved.dockSide,
              x: resolved.x,
              y: resolved.y,
              width: resolved.width,
              outerHeight,
            });
          }
        }}
        onPointerMove={(event) => {
          const session = dragSessionRef.current;
          if (session === null || session.pointerId !== event.pointerId) return;
          const dx = event.clientX - session.startClientX;
          const dy = event.clientY - session.startClientY;
          setDragOffset({ dx, dy });
          if (hasAnyColumnAnchor) {
            props.onDragPreviewChange({
              key,
              fromDocked: resolved.docked,
              fromSide: resolved.dockSide,
              x: session.originX + dx,
              y: session.originY + dy,
              width: resolved.width,
              outerHeight,
            });
          }
        }}
        onPointerUp={(event) => {
          const session = dragSessionRef.current;
          if (session === null || session.pointerId !== event.pointerId) return;
          commitDrag(event.clientX - session.startClientX, event.clientY - session.startClientY);
        }}
        onLostPointerCapture={() => {
          if (dragSessionRef.current !== null) {
            commitDrag(dragOffset?.dx ?? 0, dragOffset?.dy ?? 0);
          }
        }}
        className="flex h-8 shrink-0 cursor-grab items-center gap-1.5 border-b border-border/65 px-3 select-none active:cursor-grabbing [-webkit-app-region:no-drag]"
      >
        <GripVerticalIcon aria-hidden className="size-3 shrink-0 text-muted-foreground/55" />
        <PluginIconGlyph
          icon={props.plugin.manifest.icon}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {props.plugin.manifest.name}
        </span>
        <PluginStatusBadgeForKey pluginKey={key} className="max-w-28 shrink" />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={
            resolved.collapsed
              ? gt`Expand ${{ name: props.plugin.manifest.name }}`
              : gt`Collapse ${{ name: props.plugin.manifest.name }}`
          }
          onClick={() => setCollapsed(key, !resolved.collapsed, props.plugin.manifest.defaultSize)}
        >
          {resolved.collapsed ? (
            <ChevronUpIcon className="size-3.5" />
          ) : (
            <ChevronDownIcon className="size-3.5" />
          )}
        </Button>
        <PluginHostActionsMenu environmentId={props.environmentId} plugin={props.plugin} />
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={!canMutate}
          aria-label={gt`Disable ${{ name: props.plugin.manifest.name }}`}
          onClick={() => void handleCloseWidget()}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>

      {/* When collapsed or hidden by details card, keep panel dimensions in an inert wrapper so running timers stay live. */}
      <div
        className={cn(
          "relative w-full",
          resolved.collapsed || isHiddenByDetailsCard
            ? "pointer-events-none invisible h-0 overflow-hidden"
            : "",
        )}
        style={
          resolved.collapsed || isHiddenByDetailsCard ? undefined : { height: activeRect.height }
        }
      >
        <div
          style={{
            height: activeRect.height,
            ...(isHiddenByDetailsCard ? { width: resolved.width } : {}),
          }}
          inert={resolved.collapsed || isHiddenByDetailsCard || undefined}
          aria-hidden={resolved.collapsed || isHiddenByDetailsCard || undefined}
          className="relative w-full"
        >
          <PluginSandboxFrame
            environmentId={props.environmentId}
            plugin={props.plugin}
            placement="floating"
          />
          {isInteracting ? (
            <div aria-hidden className="absolute inset-0 z-10 bg-transparent" />
          ) : null}
        </div>
        {!resolved.collapsed ? (
          <div
            role="presentation"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              try {
                event.currentTarget.setPointerCapture(event.pointerId);
              } catch {
                // Synthetic pointer events have no active pointer to capture.
              }
              resizeSessionRef.current = {
                pointerId: event.pointerId,
                startClientX: event.clientX,
                startClientY: event.clientY,
                originWidth: resolved.width,
                originHeight: resolved.height,
              };
              setResizeDelta({ dw: 0, dh: 0 });
              if (resolved.docked) {
                props.onResizePreviewChange({ key, height: resolved.height });
              }
            }}
            onPointerMove={(event) => {
              const session = resizeSessionRef.current;
              if (session === null || session.pointerId !== event.pointerId) return;
              const dw = resolved.docked ? 0 : event.clientX - session.startClientX;
              const dh = event.clientY - session.startClientY;
              setResizeDelta({ dw, dh });
              if (resolved.docked) {
                const maxHeight = props.dockedSlot?.maxBodyHeight ?? MAX_DOCKED_BODY_HEIGHT;
                props.onResizePreviewChange({
                  key,
                  height: Math.min(maxHeight, clampDockedBodyHeight(session.originHeight + dh)),
                });
              }
            }}
            onPointerUp={(event) => {
              const session = resizeSessionRef.current;
              if (session === null || session.pointerId !== event.pointerId) return;
              commitResize(
                resolved.docked ? 0 : event.clientX - session.startClientX,
                event.clientY - session.startClientY,
              );
            }}
            onLostPointerCapture={() => {
              if (resizeSessionRef.current !== null) {
                commitResize(resizeDelta?.dw ?? 0, resizeDelta?.dh ?? 0);
              }
            }}
            className={
              resolved.docked
                ? "absolute inset-x-3 bottom-0 z-20 h-2 cursor-ns-resize"
                : "absolute right-0 bottom-0 z-20 size-3.5 cursor-nwse-resize"
            }
          />
        ) : null}
      </div>
    </section>
  );
}

export function PluginFloatingWidgets(props: {
  readonly environmentId: EnvironmentId;
  readonly plugins: ReadonlyArray<PluginSummary>;
}) {
  const nativeTitlebarHeight = useNativeTitlebarHeight();
  const minY = Math.max(VIEWPORT_MARGIN, nativeTitlebarHeight);
  const leftColumnAnchor = usePluginLayoutStore((s) => s.leftColumnAnchor);
  const rightColumnAnchor = usePluginLayoutStore((s) => s.rightColumnAnchor);
  const floatingByKey = usePluginLayoutStore((s) => s.floatingByKey);
  const dockedOrder = usePluginLayoutStore((s) => s.dockedOrder);
  const topZOrder = usePluginLayoutStore((s) => s.topZOrder);
  const [dragPreview, setDragPreview] = useState<ActiveDragPreview | null>(null);
  const [activeResize, setActiveResize] = useState<ActiveResizePreview | null>(null);
  const [viewport, setViewport] = useState(() =>
    typeof window === "undefined"
      ? { width: 1280, height: 800 }
      : { width: window.innerWidth, height: window.innerHeight },
  );

  const hasPlugins = props.plugins.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks viewport resizes to keep floating plugin widgets within bounds
  useEffect(() => {
    if (!hasPlugins || typeof document === "undefined") return;
    const update = () =>
      setViewport((prev) =>
        prev.width === window.innerWidth && prev.height === window.innerHeight
          ? prev
          : { width: window.innerWidth, height: window.innerHeight },
      );
    update();
    return observeResize(document.documentElement, update);
  }, [hasPlugins]);

  const sortByDockedOrder = <T extends { readonly key: string; readonly index: number }>(
    entries: ReadonlyArray<T>,
  ) =>
    entries.toSorted((left, right) => {
      const leftIdx = dockedOrder.indexOf(left.key);
      const rightIdx = dockedOrder.indexOf(right.key);
      if (leftIdx !== -1 && rightIdx !== -1) return leftIdx - rightIdx;
      if (leftIdx !== -1) return -1;
      if (rightIdx !== -1) return 1;
      return left.index - right.index;
    });

  const indexedPlugins = props.plugins.map((plugin, index) => ({
    plugin,
    index,
    key: pluginInstanceKey(props.environmentId, plugin.manifest.id),
  }));

  const leftEntries = sortByDockedOrder(
    indexedPlugins.filter(
      (entry) =>
        resolveEffectiveDockSide(floatingByKey[entry.key], leftColumnAnchor, rightColumnAnchor) ===
        "left",
    ),
  );
  const rightEntries = sortByDockedOrder(
    indexedPlugins.filter(
      (entry) =>
        resolveEffectiveDockSide(floatingByKey[entry.key], leftColumnAnchor, rightColumnAnchor) ===
        "right",
    ),
  );

  const leftDockedSlots = buildDockedSlotsForColumn({
    side: "left",
    anchor: leftColumnAnchor,
    entries: leftEntries,
    floatingByKey,
    activeResize,
  });
  const rightDockedSlots = buildDockedSlotsForColumn({
    side: "right",
    anchor: rightColumnAnchor,
    entries: rightEntries,
    floatingByKey,
    activeResize,
  });

  const dockedSlotByKey = new Map<string, DockedWidgetSlot>();
  for (const slot of leftDockedSlots) {
    dockedSlotByKey.set(slot.key, slot);
  }
  for (const slot of rightDockedSlots) {
    dockedSlotByKey.set(slot.key, slot);
  }

  if (props.plugins.length === 0) return null;

  const orderedLeftDockedKeys = leftDockedSlots.map((slot) => slot.key);
  const orderedRightDockedKeys = rightDockedSlots.map((slot) => slot.key);
  const snapTarget = computeSnapTarget(
    leftColumnAnchor,
    leftDockedSlots,
    rightColumnAnchor,
    rightDockedSlots,
    dragPreview,
  );
  const suppressDockTransition = activeResize !== null || dragPreview !== null;
  const showSnapBox =
    dragPreview !== null &&
    snapTarget !== null &&
    (!dragPreview.fromDocked || dragPreview.fromSide !== snapTarget.side);

  return (
    <>
      {snapTarget !== null ? (
        <>
          {showSnapBox ? (
            <div
              aria-hidden
              data-plugin-snap-preview={snapTarget.side}
              style={{
                left: snapTarget.anchor.left,
                top: Math.max(snapTarget.anchor.columnTop, snapTarget.lineY + 2),
                width: snapTarget.anchor.width,
                height: Math.min(dragPreview.outerHeight, 260),
                zIndex: topZOrder + 5,
              }}
              className="pointer-events-none fixed rounded-2xl border-2 border-dashed border-primary/60 bg-primary/8"
            />
          ) : null}
          <div
            aria-hidden
            data-plugin-drop-indicator={snapTarget.side}
            style={{
              left: snapTarget.anchor.left + 8,
              top: snapTarget.lineY - 1,
              width: Math.max(24, snapTarget.anchor.width - 16),
              zIndex: topZOrder + 15,
            }}
            className="pointer-events-none fixed h-0.5 rounded-full bg-primary shadow-sm"
          />
        </>
      ) : null}
      {props.plugins.map((plugin, index) => {
        const key = pluginInstanceKey(props.environmentId, plugin.manifest.id);
        return (
          <FloatingWidgetCard
            key={key}
            environmentId={props.environmentId}
            plugin={plugin}
            index={index}
            viewport={viewport}
            minY={minY}
            leftColumnAnchor={leftColumnAnchor}
            rightColumnAnchor={rightColumnAnchor}
            dockedSlot={dockedSlotByKey.get(key)}
            leftDockedSlots={leftDockedSlots}
            rightDockedSlots={rightDockedSlots}
            orderedLeftDockedKeys={orderedLeftDockedKeys}
            orderedRightDockedKeys={orderedRightDockedKeys}
            suppressDockTransition={suppressDockTransition}
            topZOrder={topZOrder}
            onDragPreviewChange={setDragPreview}
            onResizePreviewChange={setActiveResize}
          />
        );
      })}
    </>
  );
}
