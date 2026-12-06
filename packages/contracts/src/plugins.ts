import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PLUGIN_MAX_COUNT = 50;
export const PLUGIN_HTML_MAX_BYTES = 256 * 1024;
export const PLUGIN_STATE_MAX_BYTES = 64 * 1024;
export const PLUGIN_ERROR_MAX_BYTES = 2 * 1024;
const PLUGIN_DEFAULT_WIDTH_MIN = 220;
const PLUGIN_DEFAULT_WIDTH_MAX = 900;
const PLUGIN_DEFAULT_HEIGHT_MIN = 160;
const PLUGIN_DEFAULT_HEIGHT_MAX = 800;

const nodeBufferCtor = (
  globalThis as {
    readonly Buffer?: { readonly byteLength?: (input: string, encoding: string) => number };
  }
).Buffer;
const nodeUtf8ByteLength =
  typeof nodeBufferCtor?.byteLength === "function" ? nodeBufferCtor.byteLength : null;

export function pluginUtf8ByteLength(value: string): number {
  if (nodeUtf8ByteLength !== null) {
    return nodeUtf8ByteLength(value, "utf8");
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export const PluginId = Schema.String.check(Schema.isPattern(PLUGIN_ID_PATTERN)).pipe(
  Schema.brand("PluginId"),
);
export type PluginId = typeof PluginId.Type;

export const POMODORO_STARTER_PLUGIN_ID = PluginId.make("pomodoro-timer");

export const PluginPlacement = Schema.Literals([
  "floating",
  "status-bar",
  "right-panel",
  "sidebar",
]);
export type PluginPlacement = typeof PluginPlacement.Type;

const PLUGIN_ICON_KEYS = [
  "puzzle",
  "timer",
  "clock",
  "gauge",
  "activity",
  "terminal",
  "code",
  "layers",
  "wrench",
  "check-square",
  "calendar",
  "file-text",
  "compass",
  "cpu",
  "globe",
  "bookmark",
  "bell",
  "zap",
] as const;

export const PluginIcon = Schema.Literals(PLUGIN_ICON_KEYS);
export type PluginIcon = typeof PluginIcon.Type;

export const PluginDefaultSize = Schema.Struct({
  width: Schema.Int.check(
    Schema.isBetween({ minimum: PLUGIN_DEFAULT_WIDTH_MIN, maximum: PLUGIN_DEFAULT_WIDTH_MAX }),
  ),
  height: Schema.Int.check(
    Schema.isBetween({ minimum: PLUGIN_DEFAULT_HEIGHT_MIN, maximum: PLUGIN_DEFAULT_HEIGHT_MAX }),
  ),
});
export type PluginDefaultSize = typeof PluginDefaultSize.Type;

export const PluginHtml = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      value.length * 3 <= PLUGIN_HTML_MAX_BYTES ||
      (value.length <= PLUGIN_HTML_MAX_BYTES &&
        pluginUtf8ByteLength(value) <= PLUGIN_HTML_MAX_BYTES) ||
      `Plugin HTML exceeds ${PLUGIN_HTML_MAX_BYTES} bytes.`,
  ),
);

export const PluginManifest = Schema.Struct({
  id: PluginId,
  installationId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  description: Schema.String.check(Schema.isMaxLength(256)),
  icon: PluginIcon,
  placement: PluginPlacement,
  enabled: Schema.Boolean,
  version: PositiveInt,
  defaultSize: Schema.optionalKey(PluginDefaultSize),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PluginManifest = typeof PluginManifest.Type;

export const PluginBundle = Schema.Struct({
  manifest: PluginManifest,
  html: PluginHtml,
});
export type PluginBundle = typeof PluginBundle.Type;

export const PluginStateBlob = Schema.Record(Schema.String, Schema.Json);
export type PluginStateBlob = typeof PluginStateBlob.Type;

export const PluginStateRecord = Schema.Struct({
  installationId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  state: PluginStateBlob,
});
export type PluginStateRecord = typeof PluginStateRecord.Type;

export const PluginErrorReport = Schema.Struct({
  installationId: TrimmedNonEmptyString,
  version: PositiveInt,
  message: Schema.String.check(
    Schema.makeFilter(
      (value: string) =>
        pluginUtf8ByteLength(value) <= PLUGIN_ERROR_MAX_BYTES ||
        `Plugin error message exceeds ${PLUGIN_ERROR_MAX_BYTES} bytes.`,
    ),
  ),
  timestamp: IsoDateTime,
});
export type PluginErrorReport = typeof PluginErrorReport.Type;

export const PluginSummary = Schema.Struct({
  manifest: PluginManifest,
  stateRevision: NonNegativeInt,
  lastError: Schema.optionalKey(PluginErrorReport),
});
export type PluginSummary = typeof PluginSummary.Type;

export const PluginDegradedEntry = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type PluginDegradedEntry = typeof PluginDegradedEntry.Type;

export const PluginCatalogSnapshot = Schema.Struct({
  plugins: Schema.Array(PluginSummary),
  degraded: Schema.optionalKey(Schema.Array(PluginDegradedEntry)),
});
export type PluginCatalogSnapshot = typeof PluginCatalogSnapshot.Type;

export const PluginsReadInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginsReadInput = typeof PluginsReadInput.Type;

export const PluginsReadStateInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginsReadStateInput = typeof PluginsReadStateInput.Type;

export const PluginsUpsertInput = Schema.Struct({
  id: PluginId,
  name: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  icon: Schema.optionalKey(PluginIcon),
  placement: Schema.optionalKey(PluginPlacement),
  enabled: Schema.optionalKey(Schema.Boolean),
  defaultSize: Schema.optionalKey(Schema.NullOr(PluginDefaultSize)),
  html: Schema.optionalKey(PluginHtml),
});
export type PluginsUpsertInput = typeof PluginsUpsertInput.Type;

export const PluginsUpsertResult = Schema.Struct({
  summary: PluginSummary,
});
export type PluginsUpsertResult = typeof PluginsUpsertResult.Type;

export const PluginsDeleteInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginsDeleteInput = typeof PluginsDeleteInput.Type;

export const PluginsDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type PluginsDeleteResult = typeof PluginsDeleteResult.Type;

export const PluginsSetStateInput = Schema.Struct({
  pluginId: PluginId,
  installationId: TrimmedNonEmptyString,
  state: PluginStateBlob,
  expectedRevision: Schema.optionalKey(NonNegativeInt),
});
export type PluginsSetStateInput = typeof PluginsSetStateInput.Type;

export const PluginsSetStateResult = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    revision: NonNegativeInt,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    conflict: Schema.Literal(true),
    state: PluginStateBlob,
    revision: NonNegativeInt,
  }),
]);
export type PluginsSetStateResult = typeof PluginsSetStateResult.Type;

export const PluginsReportErrorInput = Schema.Struct({
  pluginId: PluginId,
  installationId: TrimmedNonEmptyString,
  version: PositiveInt,
  message: Schema.String,
});
export type PluginsReportErrorInput = typeof PluginsReportErrorInput.Type;

export const PluginsReportErrorResult = Schema.Struct({
  recorded: Schema.Boolean,
});
export type PluginsReportErrorResult = typeof PluginsReportErrorResult.Type;

export const PluginOperationErrorCode = Schema.Literals([
  "not_found",
  "invalid_input",
  "limit_exceeded",
  "stale_installation",
  "rate_limited",
  "storage_error",
]);
export type PluginOperationErrorCode = typeof PluginOperationErrorCode.Type;

export class PluginOperationError extends Schema.TaggedError<PluginOperationError>()(
  "PluginOperationError",
  {
    message: Schema.String,
    code: Schema.optionalKey(PluginOperationErrorCode),
  },
) {}
