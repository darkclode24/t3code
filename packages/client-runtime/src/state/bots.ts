import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createBotEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    catalog: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:bots:catalog",
      tag: WS_METHODS.botsSubscribe,
    }),
    definitionQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:bots:read",
      tag: WS_METHODS.botsRead,
    }),
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:bots:read",
      tag: WS_METHODS.botsRead,
    }),
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:bots:upsert",
      tag: WS_METHODS.botsUpsert,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:bots:delete",
      tag: WS_METHODS.botsDelete,
    }),
    restoreStarter: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:bots:restore-starter",
      tag: WS_METHODS.botsRestoreStarter,
    }),
    launch: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:bots:launch",
      tag: WS_METHODS.botsLaunch,
    }),
  };
}
