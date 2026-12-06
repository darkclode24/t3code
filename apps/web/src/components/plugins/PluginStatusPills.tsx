import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PluginSummary } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { PluginIconGlyph } from "./pluginIcons";
import { PluginHostActionsMenu } from "./PluginHostActionsMenu";
import { PluginStatusBadge } from "./PluginStatusBadge";
import {
  formatPluginStatusLabel,
  pluginInstanceKey,
  useActiveOverlayEnvironmentId,
  useEnvironmentPluginCatalog,
  usePluginCountdownTick,
  usePluginFramesSuspended,
  usePluginLayoutStore,
  useStatusPopoverEscapeHandler,
} from "./pluginLayoutStore";
import { PluginSandboxFrame } from "./PluginSandboxFrame";

const MAX_VISIBLE_STATUS_PILLS = 2;

function StatusPillButton(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const key = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);
  const status = usePluginLayoutStore((s) => s.statusByKey[key]);
  const openKey = usePluginLayoutStore((s) => s.statusPopoverOpenKey);
  const togglePopover = usePluginLayoutStore((s) => s.toggleStatusPopoverKey);
  const isOpen = openKey === key;
  const hasCountdown = status?.until !== undefined;
  const nowMs = usePluginCountdownTick(hasCountdown);
  const fullStatus = status ? formatPluginStatusLabel(status, nowMs, false) : "";
  const compactStatus = status ? formatPluginStatusLabel(status, nowMs, true) : "";

  return (
    <Button
      size="sm"
      variant={isOpen ? "secondary" : "outline"}
      aria-expanded={isOpen}
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        togglePopover(key, { top: Math.round(rect.bottom), right: Math.round(rect.right) });
      }}
      className="max-w-40 [-webkit-app-region:no-drag]"
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 tabular-nums">
        <PluginIconGlyph icon={props.plugin.manifest.icon} className="size-3.5 shrink-0" />
        {fullStatus ? (
          <>
            <span className="hidden truncate lg:inline">{fullStatus}</span>
            <span className="truncate lg:hidden">{compactStatus || fullStatus}</span>
          </>
        ) : (
          <span className="hidden truncate lg:inline">{props.plugin.manifest.name}</span>
        )}
      </span>
    </Button>
  );
}

export function PluginStatusPills() {
  const gt = useGT();
  const suspended = usePluginFramesSuspended();
  const environmentId = useActiveOverlayEnvironmentId();
  const catalog = useEnvironmentPluginCatalog(suspended ? null : environmentId);
  const togglePopover = usePluginLayoutStore((s) => s.toggleStatusPopoverKey);

  if (suspended || environmentId === null) return null;
  const statusPlugins = catalog.plugins.filter(
    (plugin) => plugin.manifest.enabled && plugin.manifest.placement === "status-bar",
  );
  if (statusPlugins.length === 0) return null;

  const visible = statusPlugins.slice(0, MAX_VISIBLE_STATUS_PILLS);
  const overflow = statusPlugins.slice(MAX_VISIBLE_STATUS_PILLS);

  return (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      {visible.map((plugin) => (
        <StatusPillButton
          key={pluginInstanceKey(environmentId, plugin.manifest.id)}
          environmentId={environmentId}
          plugin={plugin}
        />
      ))}
      {overflow.length > 0 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`More status bar plugins`}
                className="[-webkit-app-region:no-drag]"
              />
            }
          >
            <span className="tabular-nums">+{overflow.length}</span>
          </MenuTrigger>
          <MenuPopup align="end" sideOffset={6}>
            {overflow.map((plugin) => {
              const key = pluginInstanceKey(environmentId, plugin.manifest.id);
              return (
                <MenuItem key={key} onClick={() => togglePopover(key, null)}>
                  <PluginIconGlyph icon={plugin.manifest.icon} className="size-3.5" />
                  <span className="truncate">{plugin.manifest.name}</span>
                </MenuItem>
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}

function StatusPopoverPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const gt = useGT();
  const key = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);
  const openKey = usePluginLayoutStore((s) => s.statusPopoverOpenKey);
  const anchor = usePluginLayoutStore((s) => s.statusPopoverAnchor);
  const status = usePluginLayoutStore((s) => s.statusByKey[key]);
  const setPopoverOpen = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);
  const canMutate = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });
  const isOpen = openKey === key;

  const panelWidth = Math.min(Math.max(260, props.plugin.manifest.defaultSize?.width ?? 320), 640);
  const panelHeight = Math.min(
    Math.max(180, props.plugin.manifest.defaultSize?.height ?? 260),
    560,
  );
  const viewportWidth = typeof window === "undefined" ? 1280 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 800 : window.innerHeight;
  const top = Math.max(
    8,
    Math.min((anchor?.top ?? 48) + 6, viewportHeight - (panelHeight + 32) - 12),
  );
  const rightOffset = anchor
    ? Math.max(8, Math.min(viewportWidth - panelWidth - 8, viewportWidth - anchor.right))
    : 16;

  const handleDisable = async () => {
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
        title: gt`Failed to disable plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    setPopoverOpen(null);
  };

  return (
    <div
      style={
        isOpen
          ? { top, right: rightOffset, width: panelWidth, height: panelHeight + 32 }
          : undefined
      }
      className={cn(
        isOpen
          ? "pointer-events-auto fixed flex flex-col overflow-hidden rounded-lg border border-border bg-card shadow-lg"
          : "pointer-events-none invisible fixed top-0 left-0 h-0 w-0 overflow-hidden",
      )}
    >
      {isOpen ? (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/80 bg-muted/40 px-2">
          <PluginIconGlyph
            icon={props.plugin.manifest.icon}
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {props.plugin.manifest.name}
          </span>
          <PluginStatusBadge status={status} />
          <PluginHostActionsMenu environmentId={props.environmentId} plugin={props.plugin} />
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={!canMutate}
            aria-label={gt`Disable ${{ name: props.plugin.manifest.name }}`}
            onClick={() => void handleDisable()}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
      <div
        style={{ width: panelWidth, height: panelHeight }}
        inert={!isOpen || undefined}
        aria-hidden={!isOpen || undefined}
        className="min-h-0 flex-1"
      >
        <PluginSandboxFrame
          environmentId={props.environmentId}
          plugin={props.plugin}
          placement="status-bar"
        />
      </div>
    </div>
  );
}

export function PluginStatusPopoverHost(props: {
  readonly environmentId: EnvironmentId;
  readonly plugins: ReadonlyArray<PluginSummary>;
}) {
  const openKey = usePluginLayoutStore((s) => s.statusPopoverOpenKey);
  const setPopoverOpen = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);
  const hasOpenPopover =
    openKey !== null &&
    props.plugins.some(
      (plugin) => pluginInstanceKey(props.environmentId, plugin.manifest.id) === openKey,
    );
  useStatusPopoverEscapeHandler(hasOpenPopover);

  if (props.plugins.length === 0) return null;

  return (
    <>
      {hasOpenPopover ? (
        <div
          aria-hidden
          onPointerDown={() => setPopoverOpen(null)}
          className="pointer-events-auto fixed inset-0 bg-transparent"
        />
      ) : null}
      {props.plugins.map((plugin) => (
        <StatusPopoverPanel
          key={pluginInstanceKey(props.environmentId, plugin.manifest.id)}
          environmentId={props.environmentId}
          plugin={plugin}
        />
      ))}
    </>
  );
}
