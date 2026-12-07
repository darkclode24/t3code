import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { pluginUtf8ByteLength } from "./plugins.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const BOT_INSTRUCTIONS_MAX_BYTES = 16 * 1024;
export const BOT_MAX_COUNT = 100;
export const BOT_SKILLS_MAX_COUNT = 20;

export function botUtf8ByteLength(value: string): number {
  return pluginUtf8ByteLength(value);
}

export const BotId = Schema.String.check(Schema.isPattern(BOT_ID_PATTERN)).pipe(
  Schema.brand("BotId"),
);
export type BotId = typeof BotId.Type;

export const PLUGIN_CREATOR_BOT_ID = BotId.make("plugin-creator");
export const BOT_STARTER_KEY_PLUGIN_CREATOR = "plugin-creator" as const;

const BOT_ICON_KEYS = [
  "bot",
  "puzzle",
  "code",
  "terminal",
  "search",
  "shield",
  "wrench",
  "book-open",
  "flask-conical",
  "cpu",
  "layers",
  "zap",
] as const;

export const BotIcon = Schema.Literals(BOT_ICON_KEYS);
export type BotIcon = typeof BotIcon.Type;

const BOT_COLOR_KEYS = ["blue", "emerald", "amber", "rose", "violet", "cyan", "slate"] as const;

export const BotColor = Schema.Literals(BOT_COLOR_KEYS);
export type BotColor = typeof BotColor.Type;

export const BotStarterKey = Schema.Literal(BOT_STARTER_KEY_PLUGIN_CREATOR);
export type BotStarterKey = typeof BotStarterKey.Type;

export const BotInstructions = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      value.length * 3 <= BOT_INSTRUCTIONS_MAX_BYTES ||
      (value.length <= BOT_INSTRUCTIONS_MAX_BYTES &&
        botUtf8ByteLength(value) <= BOT_INSTRUCTIONS_MAX_BYTES) ||
      `Bot instructions exceed ${BOT_INSTRUCTIONS_MAX_BYTES} bytes.`,
  ),
);

export const BotSkill = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
});
export type BotSkill = typeof BotSkill.Type;

export const BotSkillSource = Schema.Literals(["bot", "agents", "provider"]);
export type BotSkillSource = typeof BotSkillSource.Type;

export const DiscoverableBotSkill = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  source: BotSkillSource,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type DiscoverableBotSkill = typeof DiscoverableBotSkill.Type;

export const BotsListSkillsResult = Schema.Struct({
  skills: Schema.Array(DiscoverableBotSkill),
});
export type BotsListSkillsResult = typeof BotsListSkillsResult.Type;

export const BotSummary = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  description: Schema.String.check(Schema.isMaxLength(200)),
  icon: BotIcon,
  color: BotColor,
  starterKey: Schema.optionalKey(BotStarterKey),
  defaultProviderInstanceId: Schema.optionalKey(ProviderInstanceId),
  defaultModel: Schema.optionalKey(TrimmedNonEmptyString),
  defaultReasoningLevel: Schema.optionalKey(TrimmedNonEmptyString),
  defaultProjectId: Schema.optionalKey(ProjectId),
  skillCount: Schema.optionalKey(NonNegativeInt),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotSummary = typeof BotSummary.Type;

export const BotDefinition = Schema.Struct({
  ...BotSummary.fields,
  instructions: BotInstructions,
  skills: Schema.optionalKey(
    Schema.Array(BotSkill).check(Schema.isMaxLength(BOT_SKILLS_MAX_COUNT)),
  ),
});
export type BotDefinition = typeof BotDefinition.Type;

export const BotRevision = Schema.Struct({
  revisionId: TrimmedNonEmptyString,
  botId: BotId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  icon: BotIcon,
  color: BotColor,
  instructions: BotInstructions,
  skills: Schema.optionalKey(
    Schema.Array(BotSkill).check(Schema.isMaxLength(BOT_SKILLS_MAX_COUNT)),
  ),
  formattedInstructions: Schema.String,
  createdAt: IsoDateTime,
});
export type BotRevision = typeof BotRevision.Type;

export const ThreadBotBinding = Schema.Struct({
  botId: BotId,
  revisionId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  icon: BotIcon,
  color: BotColor,
});
export type ThreadBotBinding = typeof ThreadBotBinding.Type;

export const BotDegradedEntry = Schema.Struct({
  fileName: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type BotDegradedEntry = typeof BotDegradedEntry.Type;

export const BotCatalogSnapshot = Schema.Struct({
  bots: Schema.Array(BotSummary),
  pluginCreatorDeleted: Schema.Boolean,
  degraded: Schema.optionalKey(Schema.Array(BotDegradedEntry)),
});
export type BotCatalogSnapshot = typeof BotCatalogSnapshot.Type;

export const BotsReadInput = Schema.Struct({
  botId: BotId,
});
export type BotsReadInput = typeof BotsReadInput.Type;

export const BotsUpsertInput = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
  description: Schema.String.check(Schema.isMaxLength(200)),
  icon: BotIcon,
  color: BotColor,
  instructions: BotInstructions,
  defaultProviderInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  defaultModel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  defaultReasoningLevel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  defaultProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  skills: Schema.optionalKey(
    Schema.Array(BotSkill).check(Schema.isMaxLength(BOT_SKILLS_MAX_COUNT)),
  ),
});
export type BotsUpsertInput = typeof BotsUpsertInput.Type;

export const BotsUpsertResult = Schema.Struct({
  bot: BotSummary,
});
export type BotsUpsertResult = typeof BotsUpsertResult.Type;

export const BotsDeleteInput = Schema.Struct({
  botId: BotId,
});
export type BotsDeleteInput = typeof BotsDeleteInput.Type;

export const BotsDeleteResult = Schema.Struct({
  deleted: Schema.Boolean,
});
export type BotsDeleteResult = typeof BotsDeleteResult.Type;

export const BotsRestoreStarterResult = Schema.Struct({
  bot: BotSummary,
});
export type BotsRestoreStarterResult = typeof BotsRestoreStarterResult.Type;

export const BotOperationErrorCode = Schema.Literals([
  "not_found",
  "invalid_input",
  "reserved_id",
  "already_exists",
  "limit_exceeded",
  "instructions_too_large",
  "not_available",
  "storage_error",
]);
export type BotOperationErrorCode = typeof BotOperationErrorCode.Type;

export class BotOperationError extends Schema.TaggedError<BotOperationError>()(
  "BotOperationError",
  {
    message: Schema.String,
    code: Schema.optionalKey(BotOperationErrorCode),
  },
) {}
