import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  PluginIcon,
  PluginSummary,
} from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import type { LucideProps } from "lucide-react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { PLUGIN_ICON_COMPONENTS } from "./pluginIcons";
import {
  pluginInstanceKey,
  sidebarPluginsCatalogsAtom,
  usePluginLayoutStore,
} from "./pluginLayoutStore";
import { PluginStatusBadge } from "./PluginStatusBadge";

const SIDEBAR_PLUGINS_EXPANDED_STORAGE_KEY = "t3code:sidebar-plugins-expanded:v1";

function PluginIconGlyph({ icon, ...props }: LucideProps & { readonly icon: PluginIcon }) {
  const Icon = PLUGIN_ICON_COMPONENTS[icon] ?? PLUGIN_ICON_COMPONENTS.puzzle;
  return <Icon {...props} />;
}

function SidebarPluginRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly plugin: PluginSummary;
  readonly multiEnvironment: boolean;
  readonly activePathname: string;
}) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const key = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);
  const status = usePluginLayoutStore((s) => s.statusByKey[key]);
  const encodedPath = `/plugins/${encodeURIComponent(props.environmentId)}/${encodeURIComponent(props.plugin.manifest.id)}`;
  const rawPath = `/plugins/${props.environmentId}/${props.plugin.manifest.id}`;
  const isActive = props.activePathname === encodedPath || props.activePathname === rawPath;

  const handleOpen = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/plugins/$environmentId/$pluginId",
      params: {
        environmentId: props.environmentId,
        pluginId: props.plugin.manifest.id,
      },
    });
  };

  return (
    <li className="list-none">
      <button
        type="button"
        data-sidebar-row={`plugin:${key}`}
        data-sidebar-parent="section:plugins"
        aria-current={isActive ? "page" : undefined}
        onClick={handleOpen}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isActive
            ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
            : "text-sidebar-foreground/90 hover:bg-sidebar-row-hover",
        )}
      >
        <PluginIconGlyph
          icon={props.plugin.manifest.icon}
          aria-hidden
          className="size-4 shrink-0 text-icon-muted"
        />
        <span className="min-w-0 flex-1 truncate">{props.plugin.manifest.name}</span>
        <PluginStatusBadge status={status} compact />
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
    </li>
  );
}

export function SidebarPluginsSection() {
  const gt = useGT();
  const { entries, multiEnvironment } = useAtomValue(sidebarPluginsCatalogsAtom);
  const [expanded, setExpanded] = useLocalStorage(
    SIDEBAR_PLUGINS_EXPANDED_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const activePathname = useLocation({ select: (location) => location.pathname });

  if (entries.length === 0) return null;

  return (
    <li className="list-none pb-1" data-testid="sidebar-plugins-section">
      <CollapsibleSectionHeader
        data-sidebar-row="section:plugins"
        expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        tone="muted"
        accessory={<span className="font-normal tabular-nums">{entries.length}</span>}
      >
        <T>Plugins</T>
      </CollapsibleSectionHeader>
      {expanded ? (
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
      ) : null}
    </li>
  );
}
