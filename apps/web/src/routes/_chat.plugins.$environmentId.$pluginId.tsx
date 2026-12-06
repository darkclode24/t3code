import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, PluginId, type PluginIcon, type PluginPlacement } from "@t3tools/contracts";
import { createFileRoute, Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertCircleIcon,
  PauseCircleIcon,
  PuzzleIcon,
  RotateCcwIcon,
  SettingsIcon,
  WrenchIcon,
  type LucideProps,
} from "lucide-react";

import { PLUGIN_ICON_COMPONENTS } from "../components/plugins/pluginIcons";
import {
  pluginInstanceKey,
  useEnvironmentPluginCatalog,
  useLivePluginsEnvironments,
  usePluginFramesSuspended,
  usePluginLayoutStore,
} from "../components/plugins/pluginLayoutStore";
import { PluginSandboxFrame } from "../components/plugins/PluginSandboxFrame";
import { PluginStatusBadge } from "../components/plugins/PluginStatusBadge";
import { PluginStatusPills } from "../components/plugins/PluginStatusPills";
import { usePluginCreatorBridge } from "../components/plugins/usePluginCreatorBridge";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { SidebarInset } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { isElectron } from "../env";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { m } from "../i18n/messages";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useRightPanelStore } from "../rightPanelStore";
import { pluginEnvironment } from "../state/plugins";
import { useAtomCommand } from "../state/use-atom-command";

const isEnvironmentId = Schema.is(EnvironmentId);
const isPluginId = Schema.is(PluginId);

const PLACEMENT_OPTIONS: ReadonlyArray<{
  readonly value: PluginPlacement;
  readonly label: string;
}> = [
  { value: "floating", label: msg("Floating widget") },
  { value: "status-bar", label: msg("Status bar pill") },
  { value: "right-panel", label: msg("Right panel tab") },
  { value: "sidebar", label: msg("Sidebar page") },
];

const PLACEMENT_LABEL_BY_VALUE: Readonly<Record<PluginPlacement, string>> = {
  floating: msg("Floating widget"),
  "status-bar": msg("Status bar pill"),
  "right-panel": msg("Right panel tab"),
  sidebar: msg("Sidebar page"),
};

function PluginIconGlyph({ icon, ...props }: LucideProps & { readonly icon: PluginIcon }) {
  const Icon = PLUGIN_ICON_COMPONENTS[icon] ?? PLUGIN_ICON_COMPONENTS.puzzle;
  return <Icon {...props} />;
}

function SidebarPluginPage() {
  const params = Route.useParams();
  const gt = useGT();
  const messages = useMessages();
  const suspended = usePluginFramesSuspended();
  const capableEnvironmentIds = useLivePluginsEnvironments();
  const { shownTarget } = useShownThreadRouteTarget();
  const activeThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;

  const validEnvironmentId = isEnvironmentId(params.environmentId)
    ? EnvironmentId.make(params.environmentId)
    : null;
  const validPluginId = isPluginId(params.pluginId) ? PluginId.make(params.pluginId) : null;
  const isCapable =
    validEnvironmentId !== null && capableEnvironmentIds.includes(validEnvironmentId);

  const catalog = useEnvironmentPluginCatalog(isCapable ? validEnvironmentId : null);
  const plugin =
    validPluginId !== null
      ? (catalog.plugins.find((entry) => entry.manifest.id === validPluginId) ?? null)
      : null;

  const targetEnvId = validEnvironmentId ?? EnvironmentId.make("invalid");
  const targetPluginId = validPluginId ?? PluginId.make("invalid");
  const pluginKey = pluginInstanceKey(targetEnvId, targetPluginId);
  const status = usePluginLayoutStore((s) =>
    validEnvironmentId !== null && validPluginId !== null ? s.statusByKey[pluginKey] : undefined,
  );
  const bumpReloadNonce = usePluginLayoutStore((s) => s.bumpReloadNonce);
  const launchPluginCreator = usePluginCreatorBridge();
  const canMutate = useAtomValue(pluginEnvironment.upsert.permissionAtom(targetEnvId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });

  const titleText = plugin?.manifest.name ?? params.pluginId;

  const handleMovePlacement = async (nextPlacement: PluginPlacement) => {
    if (
      validEnvironmentId === null ||
      plugin === null ||
      nextPlacement === plugin.manifest.placement
    ) {
      return;
    }
    const res = await upsertPlugin({
      environmentId: validEnvironmentId,
      input: {
        id: plugin.manifest.id,
        placement: nextPlacement,
      },
    });
    if (res._tag === "Failure") {
      const err = squashAtomCommandFailure(res);
      toastManager.add({
        type: "error",
        title: gt`Failed to move plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (
      nextPlacement === "right-panel" &&
      activeThreadRef !== null &&
      activeThreadRef.environmentId === validEnvironmentId
    ) {
      useRightPanelStore.getState().openPlugin(activeThreadRef, plugin.manifest.id);
    }
  };

  const handleEnable = async () => {
    if (validEnvironmentId === null || plugin === null) return;
    const res = await upsertPlugin({
      environmentId: validEnvironmentId,
      input: {
        id: plugin.manifest.id,
        enabled: true,
      },
    });
    if (res._tag === "Failure") {
      const err = squashAtomCommandFailure(res);
      toastManager.add({
        type: "error",
        title: gt`Failed to enable plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
    }
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("plugin", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <PluginIconGlyph
              icon={plugin?.manifest.icon ?? "puzzle"}
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
            <WorkspaceBreadcrumb ariaLabel={gt`Plugin breadcrumb`} className="min-w-0 flex-1">
              <WorkspaceBreadcrumbItem current className="min-w-0">
                <h1 className="min-w-0">
                  <WorkspaceBreadcrumbText>{titleText}</WorkspaceBreadcrumbText>
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            <PluginStatusBadge status={status} />
          </div>
          <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
            <PluginStatusPills />
            {plugin !== null && validEnvironmentId !== null ? (
              <>
                <Select
                  value={plugin.manifest.placement}
                  disabled={!canMutate}
                  onValueChange={(value) => {
                    if (value !== null) {
                      void handleMovePlacement(value as PluginPlacement);
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-auto min-w-36"
                    aria-label={gt`Plugin placement`}
                  >
                    <SelectValue>
                      {messages(PLACEMENT_LABEL_BY_VALUE[plugin.manifest.placement])}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {PLACEMENT_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {messages(option.label)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={gt`Reload ${{ name: plugin.manifest.name }}`}
                  onClick={() => bumpReloadNonce(pluginKey)}
                >
                  <RotateCcwIcon />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={gt`Edit ${{ name: plugin.manifest.name }} with Plugin Creator`}
                  onClick={() =>
                    void launchPluginCreator({
                      environmentId: validEnvironmentId,
                      plugin,
                      mode: "edit",
                    })
                  }
                >
                  <WrenchIcon />
                  <span className="hidden sm:inline">
                    <T>Edit with Plugin Creator</T>
                  </span>
                </Button>
              </>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              aria-label={gt`Plugin settings`}
              render={<Link to="/settings/plugins" />}
            >
              <SettingsIcon />
              <span className="hidden sm:inline">
                <T>Settings</T>
              </span>
            </Button>
          </div>
        </WorkspacePageHeader>
        <div className="flex min-h-0 flex-1 flex-col">
          {suspended ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <PauseCircleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>Plugins are paused while Settings is open.</T>
              </p>
            </div>
          ) : validEnvironmentId === null || validPluginId === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <AlertCircleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>This plugin URL is invalid or no longer exists.</T>
              </p>
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <SettingsIcon />
                <T>Open plugin settings</T>
              </Button>
            </div>
          ) : !isCapable ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <AlertCircleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>This environment is disconnected or does not support live plugins right now.</T>
              </p>
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <SettingsIcon />
                <T>Open plugin settings</T>
              </Button>
            </div>
          ) : !catalog.hasInitialSnapshot && catalog.isPending ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
              <T>Loading plugin…</T>
            </div>
          ) : plugin === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <AlertCircleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>
                  Plugin <Var>{params.pluginId}</Var> was not found on this environment.
                </T>
              </p>
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <SettingsIcon />
                <T>Open plugin settings</T>
              </Button>
            </div>
          ) : !plugin.manifest.enabled ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <PauseCircleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>
                  <Var>{plugin.manifest.name}</Var> is currently disabled.
                </T>
              </p>
              <div className="flex items-center gap-2">
                {canMutate ? (
                  <Button size="sm" onClick={() => void handleEnable()}>
                    <T>Enable plugin</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                  <SettingsIcon />
                  <T>Open plugin settings</T>
                </Button>
              </div>
            </div>
          ) : plugin.manifest.placement !== "sidebar" ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <PuzzleIcon className="size-5 text-muted-foreground" />
              <p>
                <T>
                  <Var>{plugin.manifest.name}</Var> moved to{" "}
                  <Var>{messages(PLACEMENT_LABEL_BY_VALUE[plugin.manifest.placement])}</Var>.
                </T>
              </p>
              <div className="flex items-center gap-2">
                {canMutate ? (
                  <Button size="sm" onClick={() => void handleMovePlacement("sidebar")}>
                    <T>Move back to sidebar</T>
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                  <SettingsIcon />
                  <T>Open plugin settings</T>
                </Button>
              </div>
            </div>
          ) : (
            <PluginSandboxFrame
              environmentId={validEnvironmentId}
              plugin={plugin}
              placement="sidebar"
              className="h-full w-full flex-1"
            />
          )}
        </div>
      </div>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/plugins/$environmentId/$pluginId")({
  component: SidebarPluginPage,
});
