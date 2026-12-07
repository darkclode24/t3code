import type { EnvironmentId, PluginId, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { useRightPanelStore } from "~/rightPanelStore";
import { PluginFloatingWidgets } from "./PluginFloatingWidgets";
import { PluginStatusPopoverHost } from "./PluginStatusPills";
import {
  useActiveOverlayEnvironmentId,
  useEnvironmentPluginCatalog,
  usePluginFramesSuspended,
  usePluginLayoutStore,
} from "./pluginLayoutStore";

export function PluginOverlayHost(props: { readonly hidden: boolean }) {
  const suspended = usePluginFramesSuspended();
  const environmentId = useActiveOverlayEnvironmentId();
  const catalog = useEnvironmentPluginCatalog(environmentId);
  const { shownTarget } = useShownThreadRouteTarget();
  const activeThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const setStatusPopoverOpenKey = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);

  const seenByEnvRef = useRef<Map<EnvironmentId, Set<PluginId>>>(new Map());

  // Reconcile persisted/stale right-panel plugin tabs and auto-open newly created right-panel plugins.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs plugins.subscribe snapshots with right-panel tab store
  useEffect(() => {
    if (environmentId === null || !catalog.hasInitialSnapshot) return;
    const enabledRightPanelIds = catalog.plugins
      .filter((plugin) => plugin.manifest.enabled && plugin.manifest.placement === "right-panel")
      .map((plugin) => plugin.manifest.id);

    if (activeThreadRef !== null && activeThreadRef.environmentId === environmentId) {
      useRightPanelStore.getState().reconcilePluginSurfaces(activeThreadRef, enabledRightPanelIds);
    }

    const seen = seenByEnvRef.current.get(environmentId);
    const currentAllIds = new Set(catalog.plugins.map((plugin) => plugin.manifest.id));
    if (seen === undefined) {
      seenByEnvRef.current.set(environmentId, currentAllIds);
      return;
    }

    for (const plugin of catalog.plugins) {
      if (
        !seen.has(plugin.manifest.id) &&
        plugin.manifest.enabled &&
        plugin.manifest.placement === "right-panel" &&
        activeThreadRef !== null &&
        activeThreadRef.environmentId === environmentId
      ) {
        useRightPanelStore
          .getState()
          .openPlugin(activeThreadRef as ScopedThreadRef, plugin.manifest.id, true);
      }
    }
    seenByEnvRef.current.set(environmentId, currentAllIds);
  }, [activeThreadRef, catalog.hasInitialSnapshot, catalog.plugins, environmentId]);

  // Close status popover if suspended or modal page opens.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes overlay status popover when modals or settings open
  useEffect(() => {
    if (suspended || props.hidden) {
      setStatusPopoverOpenKey(null);
    }
  }, [props.hidden, setStatusPopoverOpenKey, suspended]);

  if (suspended || environmentId === null) {
    return null;
  }

  const floatingPlugins = catalog.plugins.filter(
    (plugin) => plugin.manifest.enabled && plugin.manifest.placement === "floating",
  );
  const statusBarPlugins = catalog.plugins.filter(
    (plugin) => plugin.manifest.enabled && plugin.manifest.placement === "status-bar",
  );

  return (
    <>
      <div
        inert={props.hidden || undefined}
        className="pointer-events-none fixed inset-0 z-[47] isolate"
      >
        <PluginFloatingWidgets environmentId={environmentId} plugins={floatingPlugins} />
      </div>
      <div
        inert={props.hidden || undefined}
        className="pointer-events-none fixed inset-0 z-[48] isolate"
      >
        <PluginStatusPopoverHost environmentId={environmentId} plugins={statusBarPlugins} />
      </div>
    </>
  );
}
