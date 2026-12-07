import { useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  type EnvironmentMachineKind,
  type PluginCatalogSnapshot,
  type PluginDefaultSize,
  type PluginId,
  type PluginSummary,
} from "@t3tools/contracts";
import {
  PLUGIN_STATUS_TEXT_MAX_CHARS,
  type PluginRuntimeStatus,
} from "@t3tools/shared/pluginSandbox";
import { useMatches } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { resolveStorage } from "~/lib/storage";
import { environmentPresentations, environmentSummaries } from "~/state/presentation";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { pluginEnvironment } from "~/state/plugins";
import { useEnvironmentQuery } from "~/state/query";
import { isAppModalPage } from "../sidebar/mainAppLocation";

const PLUGIN_LAYOUT_STORAGE_KEY = "t3code:plugin-layout:v1";
const PLUGIN_LAYOUT_STORAGE_VERSION = 2;
const DEFAULT_WIDGET_WIDTH = 280;
const DEFAULT_WIDGET_HEIGHT = 220;
const MIN_WIDGET_WIDTH = 220;
const MAX_WIDGET_WIDTH = 900;
const MIN_WIDGET_HEIGHT = 160;
const MAX_WIDGET_HEIGHT = 800;

export type DockSide = "left" | "right";

export interface FloatingPluginLayout {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly width: number;
  readonly height: number;
  readonly collapsed: boolean;
  readonly zOrder: number;
  readonly docked?: boolean | undefined;
  readonly dockSide?: DockSide | undefined;
}

export interface FloatingColumnAnchor {
  readonly left: number;
  readonly width: number;
  readonly columnTop: number;
  readonly startY: number;
  readonly columnBottom: number;
}

export type FloatingRightColumnAnchor = FloatingColumnAnchor;

export function pluginInstanceKey(environmentId: EnvironmentId, pluginId: PluginId): string {
  return `${environmentId}:${pluginId}`;
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

function parseFloatingLayoutEntry(raw: unknown): FloatingPluginLayout | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const width = clampFinite(record.width, MIN_WIDGET_WIDTH, MAX_WIDGET_WIDTH, DEFAULT_WIDGET_WIDTH);
  const height = clampFinite(
    record.height,
    MIN_WIDGET_HEIGHT,
    MAX_WIDGET_HEIGHT,
    DEFAULT_WIDGET_HEIGHT,
  );
  const x =
    typeof record.x === "number" && Number.isFinite(record.x) ? Math.round(record.x) : undefined;
  const y =
    typeof record.y === "number" && Number.isFinite(record.y) ? Math.round(record.y) : undefined;
  const collapsed = record.collapsed === true;
  const zOrder =
    typeof record.zOrder === "number" && Number.isFinite(record.zOrder)
      ? Math.max(1, Math.round(record.zOrder))
      : 1;
  const docked = typeof record.docked === "boolean" ? record.docked : undefined;
  const dockSide =
    record.dockSide === "left" || record.dockSide === "right" ? record.dockSide : undefined;
  return {
    ...(x === undefined ? {} : { x }),
    ...(y === undefined ? {} : { y }),
    width,
    height,
    collapsed,
    zOrder,
    ...(docked === undefined ? {} : { docked }),
    ...(dockSide === undefined ? {} : { dockSide }),
  };
}

function migratePersistedPluginLayoutState(
  persistedState: unknown,
  version = PLUGIN_LAYOUT_STORAGE_VERSION,
): {
  floatingByKey: Record<string, FloatingPluginLayout>;
  dockedOrder: ReadonlyArray<string>;
  topZOrder: number;
} {
  if (typeof persistedState !== "object" || persistedState === null) {
    return { floatingByKey: {}, dockedOrder: [], topZOrder: 1 };
  }
  const record = persistedState as Record<string, unknown>;
  const rawFloating =
    typeof record.floatingByKey === "object" && record.floatingByKey !== null
      ? (record.floatingByKey as Record<string, unknown>)
      : {};
  const floatingByKey: Record<string, FloatingPluginLayout> = {};
  let maxZ = 1;
  for (const [key, entry] of Object.entries(rawFloating)) {
    const parsed = parseFloatingLayoutEntry(entry);
    if (parsed !== null) {
      if (version < 2 && parsed.docked === undefined) {
        const { x: _x, y: _y, ...rest } = parsed;
        floatingByKey[key] = { ...rest, docked: true };
      } else {
        floatingByKey[key] = parsed;
      }
      if (parsed.zOrder > maxZ) maxZ = parsed.zOrder;
    }
  }
  const dockedOrder = Array.isArray(record.dockedOrder)
    ? Array.from(
        new Set(record.dockedOrder.filter((item): item is string => typeof item === "string")),
      )
    : [];
  return { floatingByKey, dockedOrder, topZOrder: maxZ };
}

function defaultFloatingLayout(defaultSize?: PluginDefaultSize): FloatingPluginLayout {
  return {
    width: clampFinite(
      defaultSize?.width,
      MIN_WIDGET_WIDTH,
      MAX_WIDGET_WIDTH,
      DEFAULT_WIDGET_WIDTH,
    ),
    height: clampFinite(
      defaultSize?.height,
      MIN_WIDGET_HEIGHT,
      MAX_WIDGET_HEIGHT,
      DEFAULT_WIDGET_HEIGHT,
    ),
    collapsed: false,
    zOrder: 1,
  };
}

export interface StatusPopoverAnchor {
  readonly top: number;
  readonly right: number;
}

interface PluginLayoutStoreState {
  floatingByKey: Record<string, FloatingPluginLayout>;
  dockedOrder: ReadonlyArray<string>;
  topZOrder: number;
  rightColumnAnchor: FloatingColumnAnchor | null;
  leftColumnAnchor: FloatingColumnAnchor | null;
  statusByKey: Record<string, PluginRuntimeStatus>;
  reloadNonceByKey: Record<string, number>;
  statusPopoverOpenKey: string | null;
  statusPopoverAnchor: StatusPopoverAnchor | null;

  setRightColumnAnchor: (anchor: FloatingColumnAnchor | null) => void;
  setLeftColumnAnchor: (anchor: FloatingColumnAnchor | null) => void;
  setFloatingPosition: (key: string, x: number, y: number, defaultSize?: PluginDefaultSize) => void;
  setFloatingDocked: (
    key: string,
    docked: boolean,
    options?: {
      readonly dockSide?: DockSide | undefined;
      readonly x?: number | undefined;
      readonly y?: number | undefined;
      readonly insertIndex?: number | undefined;
      readonly orderedDockedKeys?: ReadonlyArray<string> | undefined;
      readonly defaultSize?: PluginDefaultSize | undefined;
    },
  ) => void;
  reorderDockedFloating: (
    orderedDockedKeys: ReadonlyArray<string>,
    activeKey: string,
    insertIndex: number,
  ) => void;
  setFloatingSize: (
    key: string,
    width: number,
    height: number,
    defaultSize?: PluginDefaultSize,
  ) => void;
  setFloatingCollapsed: (key: string, collapsed: boolean, defaultSize?: PluginDefaultSize) => void;
  bringFloatingToFront: (key: string, defaultSize?: PluginDefaultSize) => void;
  setRuntimeStatus: (key: string, status: PluginRuntimeStatus | null) => void;
  bumpReloadNonce: (key: string) => void;
  setStatusPopoverOpenKey: (key: string | null, anchor?: StatusPopoverAnchor | null) => void;
  toggleStatusPopoverKey: (key: string, anchor?: StatusPopoverAnchor | null) => void;
}

export const usePluginLayoutStore = create<PluginLayoutStoreState>()(
  persist(
    (set) => ({
      floatingByKey: {},
      dockedOrder: [],
      topZOrder: 1,
      rightColumnAnchor: null,
      leftColumnAnchor: null,
      statusByKey: {},
      reloadNonceByKey: {},
      statusPopoverOpenKey: null,
      statusPopoverAnchor: null,

      setRightColumnAnchor: (anchor) =>
        set((state) => {
          const prev = state.rightColumnAnchor;
          if (
            prev === anchor ||
            (prev !== null &&
              anchor !== null &&
              prev.left === anchor.left &&
              prev.width === anchor.width &&
              prev.columnTop === anchor.columnTop &&
              prev.startY === anchor.startY &&
              prev.columnBottom === anchor.columnBottom)
          ) {
            return state;
          }
          return { rightColumnAnchor: anchor };
        }),

      setLeftColumnAnchor: (anchor) =>
        set((state) => {
          const prev = state.leftColumnAnchor;
          if (
            prev === anchor ||
            (prev !== null &&
              anchor !== null &&
              prev.left === anchor.left &&
              prev.width === anchor.width &&
              prev.columnTop === anchor.columnTop &&
              prev.startY === anchor.startY &&
              prev.columnBottom === anchor.columnBottom)
          ) {
            return state;
          }
          return { leftColumnAnchor: anchor };
        }),

      setFloatingPosition: (key, x, y, defaultSize) =>
        set((state) => {
          const current = state.floatingByKey[key] ?? defaultFloatingLayout(defaultSize);
          return {
            floatingByKey: {
              ...state.floatingByKey,
              [key]: { ...current, x: Math.round(x), y: Math.round(y), docked: false },
            },
          };
        }),

      setFloatingDocked: (key, docked, options) =>
        set((state) => {
          const current = state.floatingByKey[key] ?? defaultFloatingLayout(options?.defaultSize);
          const { dockSide: _prevSide, ...currentWithoutSide } = current;
          const nextSide: DockSide | undefined = docked
            ? (options?.dockSide ?? current.dockSide ?? "right")
            : undefined;
          const nextEntry: FloatingPluginLayout = {
            ...currentWithoutSide,
            docked,
            ...(nextSide !== undefined ? { dockSide: nextSide } : {}),
            ...(options?.x !== undefined ? { x: Math.round(options.x) } : {}),
            ...(options?.y !== undefined ? { y: Math.round(options.y) } : {}),
          };
          let nextOrder = state.dockedOrder.filter((item) => item !== key);
          if (docked) {
            const baseKeys = (options?.orderedDockedKeys ?? state.dockedOrder).filter(
              (item) => item !== key,
            );
            const targetIdx =
              options?.insertIndex !== undefined
                ? Math.max(0, Math.min(baseKeys.length, options.insertIndex))
                : baseKeys.length;
            const merged = [...baseKeys];
            merged.splice(targetIdx, 0, key);
            // Keep any off-screen/other-environment keys already persisted in dockedOrder.
            const mergedSet = new Set(merged);
            nextOrder = [...merged, ...nextOrder.filter((item) => !mergedSet.has(item))];
          }
          return {
            floatingByKey: {
              ...state.floatingByKey,
              [key]: nextEntry,
            },
            dockedOrder: nextOrder,
          };
        }),

      reorderDockedFloating: (orderedDockedKeys, activeKey, insertIndex) =>
        set((state) => {
          const remaining = orderedDockedKeys.filter((item) => item !== activeKey);
          const clampedIndex = Math.max(0, Math.min(remaining.length, insertIndex));
          const reordered = [...remaining];
          reordered.splice(clampedIndex, 0, activeKey);
          const reorderedSet = new Set(reordered);
          const preserved = state.dockedOrder.filter((item) => !reorderedSet.has(item));
          const nextOrder = [...reordered, ...preserved];
          if (
            nextOrder.length === state.dockedOrder.length &&
            nextOrder.every((item, idx) => item === state.dockedOrder[idx])
          ) {
            return state;
          }
          return { dockedOrder: nextOrder };
        }),

      setFloatingSize: (key, width, height, defaultSize) =>
        set((state) => {
          const current = state.floatingByKey[key] ?? defaultFloatingLayout(defaultSize);
          return {
            floatingByKey: {
              ...state.floatingByKey,
              [key]: {
                ...current,
                width: clampFinite(width, MIN_WIDGET_WIDTH, MAX_WIDGET_WIDTH, DEFAULT_WIDGET_WIDTH),
                height: clampFinite(
                  height,
                  MIN_WIDGET_HEIGHT,
                  MAX_WIDGET_HEIGHT,
                  DEFAULT_WIDGET_HEIGHT,
                ),
              },
            },
          };
        }),

      setFloatingCollapsed: (key, collapsed, defaultSize) =>
        set((state) => {
          const current = state.floatingByKey[key] ?? defaultFloatingLayout(defaultSize);
          return {
            floatingByKey: {
              ...state.floatingByKey,
              [key]: { ...current, collapsed },
            },
          };
        }),

      bringFloatingToFront: (key, defaultSize) =>
        set((state) => {
          const nextZ = state.topZOrder + 1;
          const current = state.floatingByKey[key] ?? defaultFloatingLayout(defaultSize);
          if (current.zOrder === state.topZOrder && key in state.floatingByKey) return state;
          return {
            topZOrder: nextZ,
            floatingByKey: {
              ...state.floatingByKey,
              [key]: { ...current, zOrder: nextZ },
            },
          };
        }),

      setRuntimeStatus: (key, status) =>
        set((state) => {
          if (status === null) {
            if (!(key in state.statusByKey)) return state;
            const next = { ...state.statusByKey };
            delete next[key];
            return { statusByKey: next };
          }
          const sanitized: PluginRuntimeStatus = {
            text: status.text.trim().slice(0, PLUGIN_STATUS_TEXT_MAX_CHARS),
            ...(status.until !== undefined && Number.isFinite(status.until)
              ? { until: status.until }
              : {}),
            ...(status.tone !== undefined ? { tone: status.tone } : {}),
          };
          const prev = state.statusByKey[key];
          if (
            prev !== undefined &&
            prev.text === sanitized.text &&
            prev.until === sanitized.until &&
            prev.tone === sanitized.tone
          ) {
            return state;
          }
          return {
            statusByKey: {
              ...state.statusByKey,
              [key]: sanitized,
            },
          };
        }),

      bumpReloadNonce: (key) =>
        set((state) => ({
          reloadNonceByKey: {
            ...state.reloadNonceByKey,
            [key]: (state.reloadNonceByKey[key] ?? 0) + 1,
          },
        })),

      setStatusPopoverOpenKey: (key, anchor = null) =>
        set((state) =>
          state.statusPopoverOpenKey === key &&
          state.statusPopoverAnchor?.top === anchor?.top &&
          state.statusPopoverAnchor?.right === anchor?.right
            ? state
            : { statusPopoverOpenKey: key, statusPopoverAnchor: key === null ? null : anchor },
        ),

      toggleStatusPopoverKey: (key, anchor = null) =>
        set((state) =>
          state.statusPopoverOpenKey === key
            ? { statusPopoverOpenKey: null, statusPopoverAnchor: null }
            : { statusPopoverOpenKey: key, statusPopoverAnchor: anchor },
        ),
    }),
    {
      name: PLUGIN_LAYOUT_STORAGE_KEY,
      version: PLUGIN_LAYOUT_STORAGE_VERSION,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      migrate: (persisted, version) => migratePersistedPluginLayoutState(persisted, version),
      partialize: (state) => ({
        floatingByKey: state.floatingByKey,
        dockedOrder: state.dockedOrder,
        topZOrder: state.topZOrder,
      }),
    },
  ),
);

const tickerListeners = new Set<() => void>();
let tickerNowMs = Date.now();
let tickerIntervalId: ReturnType<typeof setInterval> | null = null;
let tickerVisibilityBound = false;

const noopSubscribe = () => () => undefined;

function emitTickerTick(): void {
  tickerNowMs = Date.now();
  for (const cb of tickerListeners) cb();
}

function startTickerInterval(): void {
  if (tickerIntervalId !== null || tickerListeners.size === 0) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  tickerNowMs = Date.now();
  tickerIntervalId = setInterval(emitTickerTick, 1_000);
}

function stopTickerInterval(): void {
  if (tickerIntervalId !== null) {
    clearInterval(tickerIntervalId);
    tickerIntervalId = null;
  }
}

function handleTickerVisibilityChange(): void {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "hidden") {
    stopTickerInterval();
  } else if (tickerListeners.size > 0) {
    emitTickerTick();
    startTickerInterval();
  }
}

function subscribeSharedTicker(listener: () => void): () => void {
  tickerListeners.add(listener);
  if (typeof document !== "undefined" && !tickerVisibilityBound) {
    tickerVisibilityBound = true;
    document.addEventListener("visibilitychange", handleTickerVisibilityChange);
  }
  startTickerInterval();
  return () => {
    tickerListeners.delete(listener);
    if (tickerListeners.size === 0) {
      stopTickerInterval();
      if (typeof document !== "undefined" && tickerVisibilityBound) {
        tickerVisibilityBound = false;
        document.removeEventListener("visibilitychange", handleTickerVisibilityChange);
      }
    }
  };
}

function getSharedTickerSnapshot(): number {
  return tickerNowMs;
}

export function usePluginCountdownTick(active: boolean): number {
  // Subscribe only while at least one visible status badge uses a countdown deadline.
  const [fallbackNow] = useState(() => Date.now());
  const getFallback = () => fallbackNow;
  return useSyncExternalStore(
    active ? subscribeSharedTicker : noopSubscribe,
    active ? getSharedTickerSnapshot : getFallback,
    getFallback,
  );
}

export function formatPluginCountdown(untilMs: number, nowMs: number): string {
  const remainingSec = Math.max(0, Math.ceil((untilMs - nowMs) / 1_000));
  const hours = Math.floor(remainingSec / 3600);
  const mins = Math.floor((remainingSec % 3600) / 60);
  const secs = remainingSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatPluginStatusLabel(
  status: PluginRuntimeStatus,
  nowMs: number,
  compact = false,
): string {
  const countdown = status.until !== undefined ? formatPluginCountdown(status.until, nowMs) : "";
  if (compact && countdown) return countdown;
  if (status.text && countdown) return `${status.text} ${countdown}`;
  return status.text || countdown;
}

export const livePluginsEnvironmentIdsAtom = Atom.make((get) => {
  const connectedIds = get(environmentSummaries.connectedEnvironmentIdsAtom);
  const configs = get(environmentPresentations.serverConfigsAtom);
  return connectedIds.filter(
    (id) => configs.get(id)?.environment.capabilities.livePlugins === true,
  );
}).pipe(Atom.withLabel("web-plugins:capable-environment-ids"));

export interface EnvironmentPluginCatalogState {
  readonly environmentId: EnvironmentId | null;
  readonly plugins: ReadonlyArray<PluginSummary>;
  readonly degraded: NonNullable<PluginCatalogSnapshot["degraded"]>;
  readonly hasInitialSnapshot: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

const EMPTY_PLUGINS: ReadonlyArray<PluginSummary> = [];
const EMPTY_DEGRADED: NonNullable<PluginCatalogSnapshot["degraded"]> = [];

export const sidebarPluginsCatalogsAtom = Atom.make((get) => {
  const capableIds = get(livePluginsEnvironmentIdsAtom);
  const summaries = get(environmentSummaries.environmentsAtom);
  const labels = new Map(summaries.map((s) => [s.environmentId, s.environmentLabel] as const));
  const machines = get(environmentSummaries.machineByIdAtom);
  const entries: Array<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly machineKind: EnvironmentMachineKind;
    readonly plugin: PluginSummary;
  }> = [];
  for (const environmentId of capableIds) {
    const result = get(pluginEnvironment.catalog({ environmentId, input: {} }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    if (snapshot === null) continue;
    const environmentLabel = labels.get(environmentId) ?? environmentId;
    const machineKind = machines.get(environmentId) ?? "server";
    for (const plugin of snapshot.plugins) {
      entries.push({ environmentId, environmentLabel, machineKind, plugin });
    }
  }
  entries.sort((a, b) => Number(b.plugin.manifest.enabled) - Number(a.plugin.manifest.enabled));
  return {
    entries,
    multiEnvironment: capableIds.length > 1,
    capableEnvironmentIds: capableIds,
  };
}).pipe(Atom.withLabel("web-plugins:sidebar-entries"));

export const allLivePluginCatalogEntriesAtom = Atom.make((get) => {
  const capableIds = get(livePluginsEnvironmentIdsAtom);
  const summaries = get(environmentSummaries.environmentsAtom);
  const labels = new Map(summaries.map((s) => [s.environmentId, s.environmentLabel] as const));
  const entries: Array<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly plugin: PluginSummary;
  }> = [];
  for (const environmentId of capableIds) {
    const result = get(pluginEnvironment.catalog({ environmentId, input: {} }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    if (snapshot === null) continue;
    const environmentLabel = labels.get(environmentId) ?? environmentId;
    for (const plugin of snapshot.plugins) {
      entries.push({ environmentId, environmentLabel, plugin });
    }
  }
  return entries;
}).pipe(Atom.withLabel("web-plugins:all-catalog-entries"));

export function useLivePluginsEnvironments(): ReadonlyArray<EnvironmentId> {
  return useAtomValue(livePluginsEnvironmentIdsAtom);
}

/**
 * Resolves the single active overlay environment for floating widgets and status pills:
 * active thread's environment (if livePlugins-capable) -> primary environment (if capable) ->
 * first connected livePlugins-capable environment.
 */
export function useActiveOverlayEnvironmentId(): EnvironmentId | null {
  const { shownTarget } = useShownThreadRouteTarget();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const capableIds = useLivePluginsEnvironments();
  const routeEnvironmentId = useMatches({
    select: (matches) => {
      for (let i = matches.length - 1; i >= 0; i--) {
        const params = matches[i]?.params as { readonly environmentId?: string } | undefined;
        const trimmed =
          typeof params?.environmentId === "string" ? params.environmentId.trim() : "";
        if (trimmed.length > 0) {
          return EnvironmentId.make(trimmed);
        }
      }
      return null;
    },
  });

  if (shownTarget?.kind === "server" && capableIds.includes(shownTarget.threadRef.environmentId)) {
    return shownTarget.threadRef.environmentId;
  }
  if (routeEnvironmentId !== null && capableIds.includes(routeEnvironmentId)) {
    return routeEnvironmentId;
  }
  if (primaryEnvironmentId !== null && capableIds.includes(primaryEnvironmentId)) {
    return primaryEnvironmentId;
  }
  return capableIds[0] ?? null;
}

export function useEnvironmentPluginCatalog(
  environmentId: EnvironmentId | null,
): EnvironmentPluginCatalogState {
  const capableIds = useLivePluginsEnvironments();
  const capable = environmentId !== null && capableIds.includes(environmentId);
  const query = useEnvironmentQuery(
    capable ? pluginEnvironment.catalog({ environmentId, input: {} }) : null,
  );
  return {
    environmentId,
    plugins: query.data?.plugins ?? EMPTY_PLUGINS,
    degraded: query.data?.degraded ?? EMPTY_DEGRADED,
    hasInitialSnapshot: query.isSuccess || query.data !== null,
    isPending: capable && query.isPending,
    error: query.error,
  };
}

export function usePluginFramesSuspended(): boolean {
  return useMatches({
    select: (matches) =>
      matches.some(
        (match) => isAppModalPage(match.pathname) && match.pathname.startsWith("/settings"),
      ),
  });
}

export function useStatusPopoverEscapeHandler(active: boolean) {
  const setStatusPopoverOpenKey = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes any open status-bar plugin popover on window Escape
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setStatusPopoverOpenKey(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, setStatusPopoverOpenKey]);
}
