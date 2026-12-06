import type { EnvironmentId, PluginId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PauseCircleIcon, RotateCcwIcon, WrenchIcon } from "lucide-react";

import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { PluginIconGlyph } from "./pluginIcons";
import { PluginHostActionsMenu } from "./PluginHostActionsMenu";
import { PluginStatusBadge } from "./PluginStatusBadge";
import {
  pluginInstanceKey,
  useEnvironmentPluginCatalog,
  usePluginFramesSuspended,
  usePluginLayoutStore,
} from "./pluginLayoutStore";
import { PluginSandboxFrame } from "./PluginSandboxFrame";
import { usePluginCreatorBridge } from "./usePluginCreatorBridge";

export function PluginRightPanelSurface(props: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
}) {
  const gt = useGT();
  const suspended = usePluginFramesSuspended();
  const catalog = useEnvironmentPluginCatalog(props.environmentId);
  const plugin = catalog.plugins.find((entry) => entry.manifest.id === props.pluginId);
  const launchPluginCreator = usePluginCreatorBridge();
  const bumpReloadNonce = usePluginLayoutStore((s) => s.bumpReloadNonce);
  const key = pluginInstanceKey(props.environmentId, props.pluginId);
  const status = usePluginLayoutStore((s) => s.statusByKey[key]);
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });

  if (suspended) return null;

  if (!plugin || !plugin.manifest.enabled || plugin.manifest.placement !== "right-panel") {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
        <T>This plugin is unavailable or moved to another placement.</T>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/80 bg-muted/30 px-2.5">
        <PluginIconGlyph
          icon={plugin.manifest.icon}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {plugin.manifest.name}
        </span>
        <PluginStatusBadge status={status} />
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Reload ${{ name: plugin.manifest.name }}`}
          onClick={() => bumpReloadNonce(key)}
        >
          <RotateCcwIcon className="size-3.5" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Edit ${{ name: plugin.manifest.name }} with Plugin Creator`}
          onClick={() =>
            void launchPluginCreator({
              environmentId: props.environmentId,
              plugin,
              mode: "edit",
            })
          }
        >
          <WrenchIcon className="size-3.5" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Disable ${{ name: plugin.manifest.name }}`}
          onClick={() =>
            void upsertPlugin({
              environmentId: props.environmentId,
              input: { id: plugin.manifest.id, enabled: false },
            })
          }
        >
          <PauseCircleIcon className="size-3.5" />
        </Button>
        <PluginHostActionsMenu environmentId={props.environmentId} plugin={plugin} />
      </div>
      <div className="min-h-0 flex-1">
        <PluginSandboxFrame
          environmentId={props.environmentId}
          plugin={plugin}
          placement="right-panel"
        />
      </div>
    </div>
  );
}
