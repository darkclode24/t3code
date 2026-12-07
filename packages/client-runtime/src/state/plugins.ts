import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createPluginEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    catalog: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugins:catalog",
      tag: WS_METHODS.pluginsSubscribe,
    }),
    bundleQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:plugins:read",
      tag: WS_METHODS.pluginsRead,
    }),
    stateQuery: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:plugins:read-state",
      tag: WS_METHODS.pluginsReadState,
    }),
    read: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:read",
      tag: WS_METHODS.pluginsRead,
    }),
    readState: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:read-state",
      tag: WS_METHODS.pluginsReadState,
    }),
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:upsert",
      tag: WS_METHODS.pluginsUpsert,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:delete",
      tag: WS_METHODS.pluginsDelete,
    }),
    setState: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:set-state",
      tag: WS_METHODS.pluginsSetState,
    }),
    reportError: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:report-error",
      tag: WS_METHODS.pluginsReportError,
    }),
    createAssetUploadUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:create-asset-upload-url",
      tag: WS_METHODS.pluginsCreateAssetUploadUrl,
    }),
    getAssetUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:get-asset-url",
      tag: WS_METHODS.pluginsGetAssetUrl,
    }),
    deleteAsset: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:plugins:delete-asset",
      tag: WS_METHODS.pluginsDeleteAsset,
    }),
  };
}
