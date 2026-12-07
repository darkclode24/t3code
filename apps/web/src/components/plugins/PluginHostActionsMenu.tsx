import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type PluginPlacement, type PluginSummary } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  AppWindowIcon,
  MoreHorizontalIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PauseCircleIcon,
  PinIcon,
  RotateCcwIcon,
  WrenchIcon,
} from "lucide-react";

import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { m } from "~/i18n/messages";
import { useRightPanelStore } from "~/rightPanelStore";
import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";
import { pluginInstanceKey, usePluginLayoutStore } from "./pluginLayoutStore";
import { usePluginCreatorBridge } from "./usePluginCreatorBridge";

const PLACEMENT_OPTIONS: ReadonlyArray<{
  readonly value: PluginPlacement;
  readonly label: string;
  readonly icon: typeof AppWindowIcon;
}> = [
  { value: "floating", label: msg("Floating widget"), icon: AppWindowIcon },
  { value: "status-bar", label: msg("Status bar pill"), icon: PinIcon },
  { value: "right-panel", label: msg("Right panel tab"), icon: PanelRightIcon },
  { value: "sidebar", label: msg("Sidebar page"), icon: PanelLeftIcon },
];

export function PluginHostActionsMenu(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly onBeforeNavigate?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { shownTarget } = useShownThreadRouteTarget();
  const activeThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const launchPluginCreator = usePluginCreatorBridge();
  const bumpReloadNonce = usePluginLayoutStore((s) => s.bumpReloadNonce);
  const setStatusPopoverOpenKey = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);

  const canMutate = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });
  const pluginKey = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);

  const handleMovePlacement = async (nextPlacement: PluginPlacement) => {
    if (nextPlacement === props.plugin.manifest.placement) return;
    const res = await upsertPlugin({
      environmentId: props.environmentId,
      input: {
        id: props.plugin.manifest.id,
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
    if (props.plugin.manifest.placement === "status-bar") {
      setStatusPopoverOpenKey(null);
    }
    if (nextPlacement === "floating") {
      usePluginLayoutStore.getState().setFloatingDocked(pluginKey, true, {
        defaultSize: props.plugin.manifest.defaultSize,
      });
    }
    if (
      nextPlacement === "right-panel" &&
      activeThreadRef !== null &&
      activeThreadRef.environmentId === props.environmentId
    ) {
      useRightPanelStore.getState().openPlugin(activeThreadRef, props.plugin.manifest.id);
    }
    if (nextPlacement === "sidebar") {
      props.onBeforeNavigate?.();
      void navigate({
        to: "/plugins/$environmentId/$pluginId",
        params: {
          environmentId: props.environmentId,
          pluginId: props.plugin.manifest.id,
        },
      });
    }
  };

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
    setStatusPopoverOpenKey(null);
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Plugin actions for ${{ name: props.plugin.manifest.name }}`}
          />
        }
      >
        <MoreHorizontalIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end" sideOffset={6} className="min-w-48">
        <MenuGroup>
          <MenuGroupLabel>
            <T>Move to</T>
          </MenuGroupLabel>
          {PLACEMENT_OPTIONS.map((option) => {
            const Icon = option.icon;
            const current = option.value === props.plugin.manifest.placement;
            return (
              <MenuItem
                key={option.value}
                disabled={!canMutate || current}
                onClick={() => void handleMovePlacement(option.value)}
              >
                <Icon className="size-3.5" />
                <span>{messages(option.label)}</span>
              </MenuItem>
            );
          })}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem onClick={() => bumpReloadNonce(pluginKey)}>
          <RotateCcwIcon className="size-3.5" />
          <T>Reload</T>
        </MenuItem>
        <MenuItem
          onClick={() => {
            props.onBeforeNavigate?.();
            void launchPluginCreator({
              environmentId: props.environmentId,
              plugin: props.plugin,
              mode: "edit",
            });
          }}
        >
          <WrenchIcon className="size-3.5" />
          <T>Edit with Plugin Creator</T>
        </MenuItem>
        <MenuSeparator />
        <MenuItem disabled={!canMutate} onClick={() => void handleDisable()}>
          <PauseCircleIcon className="size-3.5" />
          <T>Disable</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
