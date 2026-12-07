import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_STARTER_KEY_PLUGIN_CREATOR,
  PLUGIN_CREATOR_BOT_ID,
  type EnvironmentId,
  type PluginSummary,
  type ProjectId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT } from "gt-react";
import { useContext } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { randomUUID } from "~/lib/utils";
import { botEnvironment } from "~/state/bots";
import { readProjects } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { resolveBotLaunchProjectId } from "../bots/botPresentation";
import { toastManager } from "../ui/toast";

function buildPluginCreatorPrompt(options: {
  readonly plugin: PluginSummary;
  readonly mode: "edit" | "fix";
  readonly errorMessage?: string | undefined;
}): string {
  const { plugin, mode, errorMessage } = options;
  const activeError = errorMessage ?? plugin.lastError?.message;
  if (mode === "fix") {
    return [
      `Fix live window plugin \`${plugin.manifest.id}\` ("${plugin.manifest.name}", placement: \`${plugin.manifest.placement}\`, version ${plugin.manifest.version}).`,
      activeError ? `Observed error: ${activeError}` : null,
      `Call \`t3_plugin(action="read", pluginId="${plugin.manifest.id}", includeState=true)\` first, inspect \`lastError\` and the source HTML, fix the issue, and update it with \`t3_plugin(action="upsert", ...)\`.`,
    ]
      .filter((line): line is string => line !== null)
      .join("\n\n");
  }
  return [
    `Inspect and help me update live window plugin \`${plugin.manifest.id}\` ("${plugin.manifest.name}", placement: \`${plugin.manifest.placement}\`, version ${plugin.manifest.version}).`,
    `Call \`t3_plugin(action="read", pluginId="${plugin.manifest.id}", includeState=true)\` first so you have its current HTML and state, then ask or apply updates via \`t3_plugin(action="upsert", ...)\`.`,
  ].join("\n\n");
}

export interface LaunchPluginCreatorInput {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly mode: "edit" | "fix";
  readonly errorMessage?: string | undefined;
}

export function usePluginCreatorBridge() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const navigate = useNavigate();
  const { activeThread, handleNewThread } = useHandleNewThread();
  const readBot = useAtomCommand(botEnvironment.read, { reportFailure: false });
  const launchBot = useAtomCommand(botEnvironment.launch, { reportFailure: false });
  const restoreStarter = useAtomCommand(botEnvironment.restoreStarter, { reportFailure: false });

  return useStableCallback(async (input: LaunchPluginCreatorInput) => {
    const prompt = buildPluginCreatorPrompt(input);
    const serverConfigs = registry.get(environmentServerConfigsAtom);
    const config = serverConfigs.get(input.environmentId);
    const botsSupported = config?.environment.capabilities.bots === true;
    const resolvedProjectId: ProjectId | undefined = resolveBotLaunchProjectId({
      environmentId: input.environmentId,
      activeThreadEnvironmentId: activeThread?.environmentId,
      activeThreadProjectId: activeThread?.projectId,
      projects: readProjects(),
    });

    const launchStandardFallback = async () => {
      if (resolvedProjectId === undefined) {
        toastManager.add({
          type: "info",
          title: gt`No project available on this environment`,
          description: gt`Add a project on this environment to open a thread for "${input.plugin.manifest.name}".`,
        });
        return;
      }
      await handleNewThread(scopeProjectRef(input.environmentId, resolvedProjectId), { prompt });
    };

    if (!botsSupported) {
      await launchStandardFallback();
      return;
    }

    const catalogResult = registry.get(
      botEnvironment.catalog({ environmentId: input.environmentId, input: {} }),
    );
    const catalogSnapshot = AsyncResult.getOrElse(catalogResult, () => null);
    let starterBot = catalogSnapshot?.bots.find(
      (candidate) =>
        candidate.id === PLUGIN_CREATOR_BOT_ID &&
        candidate.starterKey === BOT_STARTER_KEY_PLUGIN_CREATOR,
    );

    if (starterBot === undefined) {
      const readRes = await readBot({
        environmentId: input.environmentId,
        input: { botId: PLUGIN_CREATOR_BOT_ID },
      });
      if (
        readRes._tag === "Success" &&
        readRes.value.starterKey === BOT_STARTER_KEY_PLUGIN_CREATOR
      ) {
        starterBot = readRes.value;
      }
    }

    if (starterBot === undefined) {
      const shouldRestore = await requestConfirmDialog(
        m(
          msg`The Plugin Creator starter bot was deleted on this environment. Restore it to edit "${{ name: input.plugin.manifest.name }}"?`,
        ),
      );
      if (shouldRestore === true) {
        const restored = await restoreStarter({
          environmentId: input.environmentId,
          input: {},
        });
        if (restored._tag === "Success") {
          starterBot = restored.value.bot;
        } else {
          const err = squashAtomCommandFailure(restored);
          toastManager.add({
            type: "error",
            title: gt`Could not restore Plugin Creator`,
            description: thrownErrorMessage(err, m) ?? undefined,
          });
        }
      }
      if (starterBot === undefined) {
        await launchStandardFallback();
        return;
      }
    }

    const launchRes = await launchBot({
      environmentId: input.environmentId,
      input: {
        botId: starterBot.id,
        launchRequestId: randomUUID(),
        ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
        initialMessage: { text: prompt },
      },
    });
    if (launchRes._tag === "Failure") {
      const err = squashAtomCommandFailure(launchRes);
      toastManager.add({
        type: "error",
        title: gt`Failed to launch Plugin Creator`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }

    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(input.environmentId, launchRes.value.threadId)),
    });
  });
}
