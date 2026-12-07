import {
  clampedPositiveInt,
  NonNegativeInt,
  OrchestratorMcpFailure,
  PluginDefaultSize,
  PluginDegradedEntry,
  PluginErrorReport,
  PluginIcon,
  PluginId,
  PluginPlacement,
  PluginSummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as PluginService from "../../../plugins/PluginService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PluginToolAction = Schema.Literals(["list", "read", "upsert", "toggle", "delete"]);

const PluginToolDescription = [
  "Manage live HTML window plugins on this environment.",
  "Actions: list, read, upsert (create/update; html required on create), toggle (enabled/placement), delete.",
  "Authoring rules for html (<= 256 KiB self-contained document): use T3 theme CSS vars (--background, --foreground, --card, --primary, --muted, --accent, --border, --radius, --font-sans, --font-mono).",
  "SDK (window.t3Plugin): getState(key?), await setState(patchOrKey, value?), await deleteState(key), onStateChange(cb), await saveAsset(fileOrBlob, opts?), await getAssetUrl(assetId), await deleteAsset(assetId), toast({title,description?,type?}), setStatus({text,until?,tone?}|null), getTheme(), onThemeChange(cb), placement.",
  "For images, video, and audio, persist binary media via saveAsset()/getAssetUrl()/deleteAsset() and store only {assetId,name,mimeType} references in setState().",
  "Await setState() confirmation before showing completion toasts. Forbidden: localStorage, document.cookie, alert/confirm, external CDNs, infinite CSS animations, or idle requestAnimationFrame loops.",
].join(" ");

const UntrustedPluginErrorResult = Schema.Struct({
  ...PluginErrorReport.fields,
  untrustedRuntimeOutput: Schema.Boolean,
});

const PluginTool = Tool.make("t3_plugin", {
  description: PluginToolDescription,
  parameters: Schema.Struct({
    action: PluginToolAction,
    pluginId: Schema.optionalKey(PluginId),
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    placement: Schema.optionalKey(PluginPlacement),
    icon: Schema.optionalKey(PluginIcon),
    defaultSize: Schema.optionalKey(PluginDefaultSize),
    enabled: Schema.optionalKey(Schema.Boolean),
    html: Schema.optionalKey(Schema.String),
    offset: Schema.optionalKey(NonNegativeInt),
    limit: Schema.optionalKey(clampedPositiveInt(32_000)),
    includeState: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    plugins: Schema.optionalKey(Schema.Array(PluginSummary)),
    degraded: Schema.optionalKey(Schema.Array(PluginDegradedEntry)),
    plugin: Schema.optionalKey(PluginSummary),
    deleted: Schema.optionalKey(Schema.Boolean),
    installationId: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(NonNegativeInt),
    totalBytes: Schema.optionalKey(NonNegativeInt),
    nextOffset: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
    htmlChunk: Schema.optionalKey(Schema.String),
    lastError: Schema.optionalKey(UntrustedPluginErrorResult),
    state: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    stateRevision: Schema.optionalKey(NonNegativeInt),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    PluginService.PluginService,
  ],
}).annotate(Tool.Destructive, true);

export const PluginToolkit = Toolkit.make(PluginTool);
