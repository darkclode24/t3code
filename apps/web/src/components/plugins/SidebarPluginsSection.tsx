import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, EnvironmentMachineKind, PluginSummary } from "@t3tools/contracts";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import {
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  SettingsIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { PluginIconGlyph } from "./pluginIcons";
import {
  pluginInstanceKey,
  sidebarPluginsCatalogsAtom,
  usePluginLayoutStore,
} from "./pluginLayoutStore";
import { PluginStatusBadgeForKey } from "./PluginStatusBadge";
import { usePluginCreatorBridge } from "./usePluginCreatorBridge";

const SIDEBAR_PLUGINS_EXPANDED_STORAGE_KEY = "t3code:sidebar-plugins-expanded:v1";

function SidebarPluginRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly plugin: PluginSummary;
  readonly multiEnvironment: boolean;
  readonly activePathname: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { shownTarget } = useShownThreadRouteTarget();
  const activeThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const launchPluginCreator = usePluginCreatorBridge();

  const canUpsert = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(pluginEnvironment.delete.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });
  const deletePlugin = useAtomCommand(pluginEnvironment.delete, { reportFailure: false });

  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const { id, name, icon, placement, enabled, defaultSize } = props.plugin.manifest;
  const key = pluginInstanceKey(props.environmentId, id);
  const rowId = `plugin:${key}`;
  const encodedPath = `/plugins/${encodeURIComponent(props.environmentId)}/${encodeURIComponent(id)}`;
  const rawPath = `/plugins/${props.environmentId}/${id}`;
  const isActive =
    enabled &&
    placement === "sidebar" &&
    (props.activePathname === encodedPath || props.activePathname === rawPath);

  const openEnabledPlugin = () => {
    if (isMobile) setOpenMobile(false);
    switch (placement) {
      case "sidebar":
        void navigate({
          to: "/plugins/$environmentId/$pluginId",
          params: { environmentId: props.environmentId, pluginId: id },
        });
        return;
      case "floating": {
        const layout = usePluginLayoutStore.getState();
        layout.setFloatingCollapsed(key, false, defaultSize);
        layout.bringFloatingToFront(key, defaultSize);
        return;
      }
      case "status-bar":
        usePluginLayoutStore.getState().setStatusPopoverOpenKey(key, null);
        return;
      case "right-panel":
        if (activeThreadRef !== null && activeThreadRef.environmentId === props.environmentId) {
          useRightPanelStore.getState().openPlugin(activeThreadRef, id);
        } else {
          toastManager.add({
            type: "info",
            title: gt`Open a thread on this environment`,
            description: gt`Right-panel plugins open beside an active thread on the same environment.`,
          });
        }
        return;
    }
  };

  const handleToggleEnabled = async (nextEnabled: boolean, openAfter = false) => {
    if (busy || !canUpsert) return;
    setBusy(true);
    const result = await upsertPlugin({
      environmentId: props.environmentId,
      input: { id, enabled: nextEnabled },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: nextEnabled ? gt`Failed to enable plugin` : gt`Failed to disable plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (!nextEnabled) {
      const layout = usePluginLayoutStore.getState();
      if (layout.statusPopoverOpenKey === key) {
        layout.setStatusPopoverOpenKey(null);
      }
    } else if (openAfter) {
      openEnabledPlugin();
    }
  };

  const handleRowClick = () => {
    if (enabled) {
      openEnabledPlugin();
    } else {
      void handleToggleEnabled(true, true);
    }
  };

  const handleDelete = async () => {
    if (busy || !canDelete) return;
    const message = `${gt`Delete "${{ name }}"?`}\n${gt`This removes the plugin and its saved state.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await deletePlugin({
      environmentId: props.environmentId,
      input: { pluginId: id },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    const layout = usePluginLayoutStore.getState();
    if (layout.statusPopoverOpenKey === key) {
      layout.setStatusPopoverOpenKey(null);
    }
  };

  return (
    <li className="group/plugin-row relative list-none">
      <button
        type="button"
        data-sidebar-row={rowId}
        data-sidebar-parent="section:plugins"
        aria-current={isActive ? "page" : undefined}
        disabled={busy || (!enabled && !canUpsert)}
        onClick={handleRowClick}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-8 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          isActive
            ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
            : "text-sidebar-foreground/90 hover:bg-sidebar-row-hover",
          !enabled && "opacity-60",
        )}
      >
        <PluginIconGlyph icon={icon} aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {enabled ? (
          <PluginStatusBadgeForKey pluginKey={key} compact />
        ) : (
          <span className="shrink-0 text-xs text-sidebar-muted-foreground">
            <T>Off</T>
          </span>
        )}
        {props.multiEnvironment ? (
          <SharedTooltipTrigger
            render={
              <span
                role="img"
                aria-label={props.environmentLabel}
                className="inline-flex shrink-0 items-center"
              />
            }
            side="right"
            label={props.environmentLabel}
          >
            <EnvironmentMachineIcon
              aria-hidden
              kind={props.machineKind}
              className="size-3.5 shrink-0 text-icon-muted"
            />
          </SharedTooltipTrigger>
        ) : null}
      </button>
      <span
        className={cn(
          "absolute inset-y-0 right-1 flex items-center transition-opacity focus-within:opacity-100 group-hover/plugin-row:opacity-100 pointer-coarse:opacity-100",
          menuOpen ? "opacity-100" : "opacity-0",
        )}
      >
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Plugin actions for ${{ name }}`}
              />
            }
          >
            <MoreHorizontalIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end" sideOffset={4} className="min-w-44">
            <MenuItem
              disabled={!canUpsert || busy}
              onClick={() => void handleToggleEnabled(!enabled)}
            >
              {enabled ? (
                <>
                  <PauseCircleIcon className="size-3.5" />
                  <T>Disable</T>
                </>
              ) : (
                <>
                  <PlayCircleIcon className="size-3.5" />
                  <T>Enable</T>
                </>
              )}
            </MenuItem>
            <MenuItem
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                void launchPluginCreator({
                  environmentId: props.environmentId,
                  plugin: props.plugin,
                  mode: "edit",
                });
              }}
            >
              <WrenchIcon className="size-3.5" />
              <T>Edit</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              variant="destructive"
              disabled={!canDelete || busy}
              onClick={() => void handleDelete()}
            >
              <Trash2Icon className="size-3.5" />
              <T context="verb, delete the plugin">Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}

export function SidebarPluginsSection() {
  const gt = useGT();
  const { entries, multiEnvironment, capableEnvironmentIds } = useAtomValue(
    sidebarPluginsCatalogsAtom,
  );
  const [expanded, setExpanded] = useLocalStorage(
    SIDEBAR_PLUGINS_EXPANDED_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const activePathname = useLocation({ select: (location) => location.pathname });

  if (capableEnvironmentIds.length === 0) return null;

  const activeCount = entries.filter((entry) => entry.plugin.manifest.enabled).length;
  const countLabel =
    activeCount === entries.length ? `${entries.length}` : `${activeCount}/${entries.length}`;

  return (
    <li className="list-none pb-1" data-testid="sidebar-plugins-section">
      <div className="flex items-center gap-0.5 pr-1">
        <div className="min-w-0 flex-1">
          <CollapsibleSectionHeader
            data-sidebar-row="section:plugins"
            expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            tone="muted"
            accessory={<span className="font-normal tabular-nums">{countLabel}</span>}
          >
            <T>Plugins</T>
          </CollapsibleSectionHeader>
        </div>
        <SharedTooltipTrigger
          render={
            <Button
              data-sidebar-action-for="section:plugins"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Plugin settings`}
              render={<Link to="/settings/plugins" />}
            />
          }
          label={
            <>
              <T>Plugin settings</T>
            </>
          }
        >
          <SettingsIcon aria-hidden />
        </SharedTooltipTrigger>
      </div>
      {expanded ? (
        entries.length > 0 ? (
          <ul role="presentation" aria-label={gt`Sidebar plugins`} className="flex flex-col gap-px">
            {entries.map((entry) => (
              <SidebarPluginRow
                key={pluginInstanceKey(entry.environmentId, entry.plugin.manifest.id)}
                environmentId={entry.environmentId}
                environmentLabel={entry.environmentLabel}
                machineKind={entry.machineKind}
                plugin={entry.plugin}
                multiEnvironment={multiEnvironment}
                activePathname={activePathname}
              />
            ))}
          </ul>
        ) : (
          <p className="px-(--sidebar-row-content-inset) py-1 text-xs text-sidebar-muted-foreground">
            <T>No plugins installed</T>
          </p>
        )
      ) : null}
    </li>
  );
}
