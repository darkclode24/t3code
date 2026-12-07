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
  type FloatingPluginLayout,
  type FloatingRightColumnAnchor,
  pluginInstanceKey,
  registerDockWheelHandler,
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
const SCROLLBAR_MIN_THUMB_PX = 28;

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
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly outerHeight: number;
}

interface ActiveDragPreview {
  readonly key: string;
  readonly fromDocked: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly outerHeight: number;
}

interface ActiveResizePreview {
  readonly key: string;
  readonly height: number;
}

interface ScrollbarDragSession {
  readonly pointerId: number;
  readonly startClientY: number;
  readonly originScrollTop: number;
}

interface SnapTarget {
  readonly insertIndex: number;
  readonly lineY: number;
}

function clampDockedBodyHeight(height: number): number {
  return Math.round(Math.min(MAX_DOCKED_BODY_HEIGHT, Math.max(MIN_DOCKED_BODY_HEIGHT, height)));
}

function normalizeWheelDeltaY(deltaY: number, deltaMode: number, pageHeight: number): number {
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * Math.max(1, pageHeight);
  return deltaY;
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

function isWidgetDocked(
  saved: FloatingPluginLayout | undefined,
  anchor: FloatingRightColumnAnchor | null,
): boolean {
  if (anchor === null) return false;
  return prefersDockedLayout(saved);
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
      docked: true,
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
    docked: false,
  };
}

function computeSnapTarget(
  anchor: FloatingRightColumnAnchor | null,
  dockedSlots: ReadonlyArray<DockedWidgetSlot>,
  drag: ActiveDragPreview | null,
  effectiveScrollTop: number,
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
    const slotVisibleY = slot.y - effectiveScrollTop;
    if (dragCenterY > slotVisibleY + slot.outerHeight / 2) {
      insertIndex += 1;
    }
  }

  let lineY = anchor.startY;
  if (otherSlots.length > 0) {
    if (insertIndex === 0) {
      lineY = otherSlots[0]!.y - effectiveScrollTop - DOCK_GAP_PX / 2;
    } else if (insertIndex >= otherSlots.length) {
      const last = otherSlots[otherSlots.length - 1]!;
      lineY = last.y - effectiveScrollTop + last.outerHeight + DOCK_GAP_PX / 2;
    } else {
      const prev = otherSlots[insertIndex - 1]!;
      const next = otherSlots[insertIndex]!;
      lineY = Math.round(
        (prev.y - effectiveScrollTop + prev.outerHeight + (next.y - effectiveScrollTop)) / 2,
      );
    }
  }
  lineY = Math.min(anchor.columnBottom, Math.max(anchor.startY, lineY));

  return { insertIndex, lineY };
}

function FloatingWidgetCard(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly index: number;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly minY: number;
  readonly rightColumnAnchor: FloatingRightColumnAnchor | null;
  readonly dockedSlot: DockedWidgetSlot | undefined;
  readonly dockedSlots: ReadonlyArray<DockedWidgetSlot>;
  readonly orderedDockedKeys: ReadonlyArray<string>;
  readonly effectiveScrollTop: number;
  readonly suppressDockTransition: boolean;
  readonly topZOrder: number;
  readonly onDragPreviewChange: (preview: ActiveDragPreview | null) => void;
  readonly onResizePreviewChange: (preview: ActiveResizePreview | null) => void;
  readonly onDockWheel: (deltaY: number, deltaMode: number) => boolean;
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

  const wantsDocked = prefersDockedLayout(savedLayout);
  const autoHiddenByDetailsCard = wantsDocked && props.rightColumnAnchor === null;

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
  const visibleDockedY = resolved.y - props.effectiveScrollTop;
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
                Math.max(props.minY, visibleDockedY + (dragOffset?.dy ?? 0)),
              ),
            )
          : visibleDockedY,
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
      props.rightColumnAnchor,
      props.dockedSlots,
      {
        key,
        fromDocked: resolved.docked,
        x: rawX,
        y: rawY,
        width: resolved.width,
        outerHeight,
      },
      props.effectiveScrollTop,
    );

    if (snap !== null) {
      if (resolved.docked) {
        reorderDocked(props.orderedDockedKeys, key, snap.insertIndex);
      } else {
        setDocked(key, true, {
          insertIndex: snap.insertIndex,
          orderedDockedKeys: props.orderedDockedKeys,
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
      const nextHeight = clampDockedBodyHeight(session.originHeight + dh);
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

  const handleCardHostWheel = useStableCallback((deltaY: number, deltaMode: number) => {
    if (resolved.docked && !autoHiddenByDetailsCard) {
      props.onDockWheel(deltaY, deltaMode);
    }
  });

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
  const dockAnchor =
    !isHiddenByDetailsCard && resolved.docked && !isDragging ? props.rightColumnAnchor : null;
  const isClippedOut =
    dockAnchor !== null &&
    (activeRect.y + outerHeight <= dockAnchor.startY || activeRect.y >= dockAnchor.columnBottom);
  const topClip = dockAnchor !== null ? Math.max(0, dockAnchor.startY - activeRect.y) : 0;
  const bottomClip =
    dockAnchor !== null ? Math.max(0, activeRect.y + outerHeight - dockAnchor.columnBottom) : 0;
  const clipPath =
    !isClippedOut && (topClip > 0 || bottomClip > 0)
      ? `inset(${topClip}px 0px ${bottomClip}px 0px round 16px)`
      : undefined;

  return (
    <section
      aria-label={props.plugin.manifest.name}
      aria-hidden={isHiddenByDetailsCard || isClippedOut || undefined}
      inert={isHiddenByDetailsCard || isClippedOut || undefined}
      data-plugin-floating-card={props.plugin.manifest.id}
      data-plugin-docked={resolved.docked ? "true" : "false"}
      data-plugin-hidden={isHiddenByDetailsCard ? "true" : "false"}
      style={
        isHiddenByDetailsCard
          ? { left: 0, top: 0, width: 0, height: 0, zIndex: -1 }
          : {
              left: activeRect.x,
              top: activeRect.y,
              width: activeRect.width,
              zIndex: isDragging ? props.topZOrder + 10 : resolved.zOrder,
              ...(clipPath ? { clipPath } : {}),
            }
      }
      onPointerDown={() => {
        if (!isHiddenByDetailsCard && !isClippedOut) {
          bringToFront(key, props.plugin.manifest.defaultSize);
        }
      }}
      onWheel={(event) => {
        if (!resolved.docked || isHiddenByDetailsCard) return;
        if (props.onDockWheel(event.deltaY, event.deltaMode)) {
          event.preventDefault();
        }
      }}
      className={cn(
        "fixed flex flex-col overflow-hidden",
        isHiddenByDetailsCard || isClippedOut
          ? "pointer-events-none invisible"
          : "pointer-events-auto",
        !isHiddenByDetailsCard &&
          (resolved.docked
            ? "dropdown-glass isolate contain-paint rounded-2xl"
            : "dropdown-glass isolate contain-paint rounded-xl shadow-lg"),
        !isHiddenByDetailsCard &&
          !isClippedOut &&
          resolved.docked &&
          !isInteracting &&
          !props.suppressDockTransition &&
          "transition-[top] duration-150 ease-out motion-reduce:transition-none",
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
          const originY = resolved.docked ? visibleDockedY : resolved.y;
          dragSessionRef.current = {
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            originX: resolved.x,
            originY,
          };
          setDragOffset({ dx: 0, dy: 0 });
          if (props.rightColumnAnchor !== null) {
            props.onDragPreviewChange({
              key,
              fromDocked: resolved.docked,
              x: resolved.x,
              y: originY,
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
          if (props.rightColumnAnchor !== null) {
            props.onDragPreviewChange({
              key,
              fromDocked: resolved.docked,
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
            onHostWheel={handleCardHostWheel}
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
                props.onResizePreviewChange({
                  key,
                  height: clampDockedBodyHeight(session.originHeight + dh),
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
  const rightColumnAnchor = usePluginLayoutStore((s) => s.rightColumnAnchor);
  const floatingByKey = usePluginLayoutStore((s) => s.floatingByKey);
  const dockedOrder = usePluginLayoutStore((s) => s.dockedOrder);
  const topZOrder = usePluginLayoutStore((s) => s.topZOrder);
  const [dragPreview, setDragPreview] = useState<ActiveDragPreview | null>(null);
  const [activeResize, setActiveResize] = useState<ActiveResizePreview | null>(null);
  const [dockScrollTop, setDockScrollTop] = useState(0);
  const scrollbarDragRef = useRef<ScrollbarDragSession | null>(null);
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

  const dockedEntries =
    rightColumnAnchor === null
      ? []
      : props.plugins
          .map((plugin, index) => ({
            plugin,
            index,
            key: pluginInstanceKey(props.environmentId, plugin.manifest.id),
          }))
          .filter((entry) => isWidgetDocked(floatingByKey[entry.key], rightColumnAnchor))
          .toSorted((left, right) => {
            const leftIdx = dockedOrder.indexOf(left.key);
            const rightIdx = dockedOrder.indexOf(right.key);
            if (leftIdx !== -1 && rightIdx !== -1) return leftIdx - rightIdx;
            if (leftIdx !== -1) return -1;
            if (rightIdx !== -1) return 1;
            return left.index - right.index;
          });

  const dockedSlots: Array<DockedWidgetSlot> = [];
  const dockedSlotByKey = new Map<string, DockedWidgetSlot>();
  let totalDockedHeight = 0;
  if (rightColumnAnchor !== null) {
    let cursorY = rightColumnAnchor.startY;
    for (const entry of dockedEntries) {
      const saved = floatingByKey[entry.key];
      const rawHeight =
        activeResize?.key === entry.key
          ? activeResize.height
          : (saved?.height ?? entry.plugin.manifest.defaultSize?.height ?? 220);
      const bodyHeight = clampDockedBodyHeight(rawHeight);
      const collapsed = saved?.collapsed ?? false;
      const outerHeight = collapsed ? WIDGET_HEADER_HEIGHT : bodyHeight + WIDGET_HEADER_HEIGHT;
      const slot: DockedWidgetSlot = {
        key: entry.key,
        x: rightColumnAnchor.left,
        y: cursorY,
        width: rightColumnAnchor.width,
        height: bodyHeight,
        outerHeight,
      };
      dockedSlots.push(slot);
      dockedSlotByKey.set(entry.key, slot);
      cursorY += outerHeight + DOCK_GAP_PX;
    }
    if (dockedSlots.length > 0) {
      totalDockedHeight = cursorY - rightColumnAnchor.startY - DOCK_GAP_PX;
    }
  }

  const availableDockHeight =
    rightColumnAnchor === null
      ? 0
      : Math.max(0, rightColumnAnchor.columnBottom - rightColumnAnchor.startY);
  const maxScrollTop = Math.max(0, totalDockedHeight - availableDockHeight);
  const effectiveScrollTop = Math.min(dockScrollTop, maxScrollTop);

  const handleDockWheel = useStableCallback((deltaY: number, deltaMode: number): boolean => {
    if (maxScrollTop <= 0 || !Number.isFinite(deltaY) || deltaY === 0) return false;
    const pixelDelta = normalizeWheelDeltaY(deltaY, deltaMode, availableDockHeight);
    setDockScrollTop((prev) => {
      const current = Math.min(prev, maxScrollTop);
      return Math.min(maxScrollTop, Math.max(0, Math.round(current + pixelDelta)));
    });
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers dock wheel handler so ThreadDetailsCard can chain unconsumed wheel events
  useEffect(() => {
    if (!hasPlugins || rightColumnAnchor === null) return;
    return registerDockWheelHandler(handleDockWheel);
  }, [handleDockWheel, hasPlugins, rightColumnAnchor]);

  if (props.plugins.length === 0) return null;

  const orderedDockedKeys = dockedSlots.map((slot) => slot.key);
  const snapTarget = computeSnapTarget(
    rightColumnAnchor,
    dockedSlots,
    dragPreview,
    effectiveScrollTop,
  );
  const suppressDockTransition = activeResize !== null || dragPreview !== null;
  const thumbHeight =
    totalDockedHeight > 0
      ? Math.max(
          SCROLLBAR_MIN_THUMB_PX,
          Math.round((availableDockHeight / totalDockedHeight) * availableDockHeight),
        )
      : SCROLLBAR_MIN_THUMB_PX;
  const maxThumbOffset = Math.max(0, availableDockHeight - thumbHeight);
  const thumbTop =
    maxScrollTop > 0 ? Math.round((effectiveScrollTop / maxScrollTop) * maxThumbOffset) : 0;

  return (
    <>
      {rightColumnAnchor !== null && dockedSlots.length > 0 && availableDockHeight > 0 ? (
        <div
          aria-hidden
          data-plugin-dock-scroll-area
          style={{
            left: rightColumnAnchor.left,
            top: rightColumnAnchor.startY,
            width: rightColumnAnchor.width,
            height: availableDockHeight,
            zIndex: 0,
          }}
          onWheel={(event) => {
            if (handleDockWheel(event.deltaY, event.deltaMode)) {
              event.preventDefault();
            }
          }}
          className="fixed bg-transparent"
        />
      ) : null}
      {rightColumnAnchor !== null && snapTarget !== null ? (
        <>
          {dragPreview !== null && !dragPreview.fromDocked ? (
            <div
              aria-hidden
              data-plugin-snap-preview
              style={{
                left: rightColumnAnchor.left,
                top: Math.max(rightColumnAnchor.columnTop, snapTarget.lineY + 2),
                width: rightColumnAnchor.width,
                height: Math.min(dragPreview.outerHeight, 260),
                zIndex: topZOrder + 5,
              }}
              className="pointer-events-none fixed rounded-2xl border-2 border-dashed border-primary/60 bg-primary/8"
            />
          ) : null}
          <div
            aria-hidden
            data-plugin-drop-indicator
            style={{
              left: rightColumnAnchor.left + 8,
              top: snapTarget.lineY - 1,
              width: Math.max(24, rightColumnAnchor.width - 16),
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
            rightColumnAnchor={rightColumnAnchor}
            dockedSlot={dockedSlotByKey.get(key)}
            dockedSlots={dockedSlots}
            orderedDockedKeys={orderedDockedKeys}
            effectiveScrollTop={effectiveScrollTop}
            suppressDockTransition={suppressDockTransition}
            topZOrder={topZOrder}
            onDragPreviewChange={setDragPreview}
            onResizePreviewChange={setActiveResize}
            onDockWheel={handleDockWheel}
          />
        );
      })}
      {rightColumnAnchor !== null && maxScrollTop > 0 && availableDockHeight > 0 ? (
        <div
          aria-hidden
          data-plugin-dock-scrollbar
          style={{
            left: Math.min(
              viewport.width - 8,
              rightColumnAnchor.left + rightColumnAnchor.width + 2,
            ),
            top: rightColumnAnchor.startY,
            height: availableDockHeight,
            zIndex: topZOrder + 20,
          }}
          onWheel={(event) => {
            if (handleDockWheel(event.deltaY, event.deltaMode)) {
              event.preventDefault();
            }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || event.target !== event.currentTarget) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const clickY = event.clientY - rect.top - thumbHeight / 2;
            const ratio =
              maxThumbOffset > 0 ? Math.min(1, Math.max(0, clickY / maxThumbOffset)) : 0;
            setDockScrollTop(Math.round(ratio * maxScrollTop));
          }}
          className="fixed w-1.5 select-none"
        >
          <div
            data-plugin-dock-scrollbar-thumb
            style={{
              top: thumbTop,
              height: thumbHeight,
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              try {
                event.currentTarget.setPointerCapture(event.pointerId);
              } catch {
                // Synthetic pointer events have no active pointer to capture.
              }
              scrollbarDragRef.current = {
                pointerId: event.pointerId,
                startClientY: event.clientY,
                originScrollTop: effectiveScrollTop,
              };
            }}
            onPointerMove={(event) => {
              const session = scrollbarDragRef.current;
              if (session === null || session.pointerId !== event.pointerId) return;
              if (maxThumbOffset <= 0) return;
              const dy = event.clientY - session.startClientY;
              const nextScrollTop = Math.round(
                session.originScrollTop + (dy / maxThumbOffset) * maxScrollTop,
              );
              setDockScrollTop(Math.min(maxScrollTop, Math.max(0, nextScrollTop)));
            }}
            onPointerUp={(event) => {
              const session = scrollbarDragRef.current;
              if (session === null || session.pointerId !== event.pointerId) return;
              scrollbarDragRef.current = null;
            }}
            onLostPointerCapture={() => {
              scrollbarDragRef.current = null;
            }}
            className="absolute inset-x-0 rounded-full bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/50"
          />
        </div>
      ) : null}
    </>
  );
}
