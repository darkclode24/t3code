import {
  BOT_INSTRUCTIONS_MAX_BYTES,
  BOT_MAX_COUNT,
  BOT_STARTER_KEY_PLUGIN_CREATOR,
  BotCatalogSnapshot,
  BotDefinition,
  BotId,
  BotOperationError,
  BotRevision,
  BotSummary,
  BotsUpsertInput,
  PLUGIN_CREATOR_BOT_ID,
  type BotColor,
  type BotDegradedEntry,
  type BotIcon,
  type BotSkill,
  type ProjectId,
  type ProviderInstanceId,
  botUtf8ByteLength,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerConfig from "../config.ts";
import { normalizeBotSkills, type RawBotSkillInput } from "./botSkills.ts";
import { formatBotThreadInstructions } from "./botThreadInstructions.ts";
import { makePluginCreatorStarterBot } from "./pluginCreatorStarter.ts";

const BotCatalogFile = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  seededStarters: Schema.Array(BotId),
  bots: Schema.Array(BotDefinition),
});
type BotCatalogFile = typeof BotCatalogFile.Type;

const REVISION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;
const REVISION_CACHE_MAX_ENTRIES = 256;
const RevisionId = Schema.String.check(Schema.isPattern(REVISION_ID_PATTERN));

const decodeBotId = Schema.decodeUnknownSync(BotId);
const decodeRevisionId = Schema.decodeUnknownSync(RevisionId);
const decodeBotCatalogJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotCatalogFile));
const decodeBotRevisionJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotRevision));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeBotDefinitionEffect = Schema.decodeUnknownEffect(BotDefinition);
const isBotOperationError = Schema.is(BotOperationError);

function compareIsoStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toBotSummary(bot: BotDefinition): BotSummary {
  const { instructions: _instructions, skills, skillCount: _skillCount, ...summary } = bot;
  return {
    ...summary,
    ...(skills !== undefined && skills.length > 0 ? { skillCount: skills.length } : {}),
  };
}

function resolveOptionalDefault<T>(
  incoming: T | null | undefined,
  existing: T | undefined,
): T | undefined {
  if (incoming === undefined) return existing;
  return incoming === null ? undefined : incoming;
}

function rememberRevision(cache: Map<string, BotRevision>, revision: BotRevision): void {
  cache.delete(revision.revisionId);
  cache.set(revision.revisionId, revision);
  if (cache.size > REVISION_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
}

export interface BotMutationGuard<E = never, R = never> {
  readonly beforeCommit?: Effect.Effect<void, E, R> | undefined;
}

export interface BotCreateInput {
  readonly id: BotId;
  readonly name: string;
  readonly description: string;
  readonly icon: BotIcon;
  readonly color: BotColor;
  readonly instructions: string;
  readonly defaultProviderInstanceId?: ProviderInstanceId | undefined;
  readonly defaultModel?: string | undefined;
  readonly defaultReasoningLevel?: string | undefined;
  readonly defaultProjectId?: ProjectId | undefined;
  readonly skills?: ReadonlyArray<RawBotSkillInput> | undefined;
}

export interface BotUpdateInput {
  readonly id: BotId;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly icon?: BotIcon | undefined;
  readonly color?: BotColor | undefined;
  readonly instructions?: string | undefined;
  readonly defaultProviderInstanceId?: ProviderInstanceId | null | undefined;
  readonly defaultModel?: string | null | undefined;
  readonly defaultReasoningLevel?: string | null | undefined;
  readonly defaultProjectId?: ProjectId | null | undefined;
  readonly skills?: ReadonlyArray<RawBotSkillInput> | undefined;
}

export class BotsCatalogService extends Context.Service<
  BotsCatalogService,
  {
    readonly list: () => Effect.Effect<BotCatalogSnapshot, BotOperationError>;
    readonly subscribe: () => Stream.Stream<BotCatalogSnapshot, BotOperationError>;
    readonly read: (botId: BotId) => Effect.Effect<BotDefinition, BotOperationError>;
    readonly upsert: {
      (input: BotsUpsertInput): Effect.Effect<BotSummary, BotOperationError>;
      <E, R>(
        input: BotsUpsertInput,
        guard: BotMutationGuard<E, R>,
      ): Effect.Effect<BotSummary, BotOperationError | E, R>;
    };
    readonly create: {
      (input: BotCreateInput): Effect.Effect<BotSummary, BotOperationError>;
      <E, R>(
        input: BotCreateInput,
        guard: BotMutationGuard<E, R>,
      ): Effect.Effect<BotSummary, BotOperationError | E, R>;
    };
    readonly update: {
      (input: BotUpdateInput): Effect.Effect<BotSummary, BotOperationError>;
      <E, R>(
        input: BotUpdateInput,
        guard: BotMutationGuard<E, R>,
      ): Effect.Effect<BotSummary, BotOperationError | E, R>;
    };
    readonly delete: {
      (botId: BotId): Effect.Effect<{ readonly deleted: boolean }, BotOperationError>;
      <E, R>(
        botId: BotId,
        guard: BotMutationGuard<E, R>,
      ): Effect.Effect<{ readonly deleted: boolean }, BotOperationError | E, R>;
    };
    readonly restoreStarter: () => Effect.Effect<BotSummary, BotOperationError>;
    readonly createRevision: (botId: BotId) => Effect.Effect<BotRevision, BotOperationError>;
    readonly readRevision: (revisionId: string) => Effect.Effect<BotRevision, BotOperationError>;
  }
>()("t3/bots/BotsCatalogService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const botsRootDir = path.join(config.stateDir, "bots");
  const catalogPath = path.join(botsRootDir, "catalog.json");
  const revisionsDir = path.join(botsRootDir, "revisions");
  const revisionFilePath = (revisionId: string) => path.join(revisionsDir, `r-${revisionId}.json`);

  const bots = new Map<BotId, BotDefinition>();
  const revisionCache = new Map<string, BotRevision>();
  const degradedEntries = new Map<string, BotDegradedEntry>();
  let seededStarters: BotId[] = [];
  let catalogCorrupt = false;
  let cachedSnapshot: BotCatalogSnapshot | null = null;

  const catalogLock = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.sliding<void>(1);

  const validateBotId = (rawId: string): Effect.Effect<BotId, BotOperationError> =>
    Effect.try({
      try: () => decodeBotId(rawId),
      catch: () =>
        new BotOperationError({
          code: "invalid_input",
          message: `Invalid bot id '${rawId}'. Expected lowercase alphanumeric slug.`,
        }),
    });

  const validateInstructionsSize = (
    instructions: string,
  ): Effect.Effect<void, BotOperationError> => {
    if (botUtf8ByteLength(instructions) > BOT_INSTRUCTIONS_MAX_BYTES) {
      return Effect.fail(
        new BotOperationError({
          code: "instructions_too_large",
          message: `Bot instructions exceed ${BOT_INSTRUCTIONS_MAX_BYTES} UTF-8 bytes.`,
        }),
      );
    }
    return Effect.void;
  };

  const snapshotSync = (): BotCatalogSnapshot => {
    if (cachedSnapshot !== null) {
      return cachedSnapshot;
    }
    const summaries: Array<BotSummary> = [];
    for (const bot of bots.values()) {
      summaries.push(toBotSummary(bot));
    }
    summaries.sort((a, b) => compareIsoStrings(a.createdAt, b.createdAt));
    const pluginCreatorDeleted =
      seededStarters.includes(PLUGIN_CREATOR_BOT_ID) && !bots.has(PLUGIN_CREATOR_BOT_ID);
    const degraded = Array.from(degradedEntries.values());
    cachedSnapshot = {
      bots: summaries,
      pluginCreatorDeleted,
      ...(degraded.length > 0 ? { degraded } : {}),
    };
    return cachedSnapshot;
  };

  const publishChange = Effect.suspend(() => {
    cachedSnapshot = null;
    return PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);
  });

  const writeAtomically = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const normalizeSkillsInput = (
    rawSkills: ReadonlyArray<RawBotSkillInput> | undefined,
  ): Effect.Effect<ReadonlyArray<BotSkill> | undefined, BotOperationError> =>
    rawSkills === undefined
      ? Effect.undefined
      : normalizeBotSkills(rawSkills).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );

  const persistCatalogPayloadRaw = (payload: BotCatalogFile) =>
    writeAtomically(catalogPath, `${encodeUnknownJson(payload)}\n`);

  const persistCatalogPayload = Effect.fn("BotsCatalogService.persistCatalog")(function* (
    payload: BotCatalogFile,
  ) {
    if (catalogCorrupt) {
      return yield* new BotOperationError({
        code: "storage_error",
        message: "Bot catalog file on disk is corrupt; refusing to overwrite.",
      });
    }
    yield* persistCatalogPayloadRaw(payload).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: "Failed to persist bots catalog.",
          }),
      ),
    );
  });

  const buildCandidatePayload = (
    nextBot?: BotDefinition,
    deletedBotId?: BotId,
    nextSeededStarters: ReadonlyArray<BotId> = seededStarters,
  ): BotCatalogFile => {
    const nextBots: Array<BotDefinition> = [];
    let replaced = false;
    for (const [id, bot] of bots) {
      if (deletedBotId !== undefined && id === deletedBotId) continue;
      if (nextBot !== undefined && id === nextBot.id) {
        nextBots.push(nextBot);
        replaced = true;
      } else {
        nextBots.push(bot);
      }
    }
    if (nextBot !== undefined && !replaced) {
      nextBots.push(nextBot);
    }
    return {
      schemaVersion: 1,
      seededStarters: nextSeededStarters,
      bots: nextBots,
    };
  };

  const buildBotCandidate = (input: {
    readonly id: BotId;
    readonly existing?: BotDefinition | undefined;
    readonly name: string;
    readonly description: string;
    readonly icon: BotIcon;
    readonly color: BotColor;
    readonly instructions: string;
    readonly defaultProviderInstanceId?: ProviderInstanceId | null | undefined;
    readonly defaultModel?: string | null | undefined;
    readonly defaultReasoningLevel?: string | null | undefined;
    readonly defaultProjectId?: ProjectId | null | undefined;
    readonly skills?: ReadonlyArray<BotSkill> | undefined;
    readonly nowIso: string;
  }): BotDefinition => {
    const defaultProviderInstanceId = resolveOptionalDefault(
      input.defaultProviderInstanceId,
      input.existing?.defaultProviderInstanceId,
    );
    const defaultModel = resolveOptionalDefault(input.defaultModel, input.existing?.defaultModel);
    const defaultReasoningLevel = resolveOptionalDefault(
      input.defaultReasoningLevel,
      input.existing?.defaultReasoningLevel,
    );
    const defaultProjectId = resolveOptionalDefault(
      input.defaultProjectId,
      input.existing?.defaultProjectId,
    );
    const resolvedSkills = input.skills !== undefined ? input.skills : input.existing?.skills;
    const skills =
      resolvedSkills !== undefined && resolvedSkills.length > 0 ? resolvedSkills : undefined;
    return {
      id: input.id,
      name: input.name,
      description: input.description,
      icon: input.icon,
      color: input.color,
      ...(input.existing?.starterKey !== undefined
        ? { starterKey: input.existing.starterKey }
        : {}),
      ...(defaultProviderInstanceId !== undefined ? { defaultProviderInstanceId } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
      ...(defaultProjectId !== undefined ? { defaultProjectId } : {}),
      ...(skills !== undefined ? { skills } : {}),
      instructions: input.instructions,
      createdAt: input.existing?.createdAt ?? input.nowIso,
      updatedAt: input.nowIso,
    };
  };

  // Startup hydration: validate catalog.json, leave corrupt file untouched, and seed Plugin Creator once.
  yield* fs.makeDirectory(revisionsDir, { recursive: true });

  const catalogContentOpt = yield* fs.readFileString(catalogPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );

  if (catalogContentOpt._tag === "None") {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const starter = makePluginCreatorStarterBot(nowIso);
    seededStarters = [PLUGIN_CREATOR_BOT_ID];
    bots.set(starter.id, starter);
    yield* persistCatalogPayloadRaw(buildCandidatePayload());
  } else {
    const parsed = yield* Effect.try({
      try: () => decodeBotCatalogJson(catalogContentOpt.value),
      catch: () => "invalid_catalog" as const,
    }).pipe(Effect.result);
    if (parsed._tag === "Failure") {
      catalogCorrupt = true;
      degradedEntries.set("catalog.json", {
        fileName: "catalog.json",
        reason: "Corrupt bot catalog file; left untouched on disk.",
      });
    } else {
      seededStarters = [...parsed.success.seededStarters];
      for (const bot of parsed.success.bots) {
        bots.set(bot.id, bot);
      }
      if (!seededStarters.includes(PLUGIN_CREATOR_BOT_ID) && !bots.has(PLUGIN_CREATOR_BOT_ID)) {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const starter = makePluginCreatorStarterBot(nowIso);
        const nextSeeded = [...seededStarters, PLUGIN_CREATOR_BOT_ID];
        yield* persistCatalogPayloadRaw(buildCandidatePayload(starter, undefined, nextSeeded));
        seededStarters = nextSeeded;
        bots.set(starter.id, starter);
      }
    }
  }

  const list: BotsCatalogService["Service"]["list"] = Effect.fn("BotsCatalogService.list")(
    function* () {
      return yield* Effect.sync(snapshotSync);
    },
  );

  const subscribe: BotsCatalogService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading initial snapshot so concurrent updates are buffered.
        const subscription = yield* PubSub.subscribe(changesPubSub);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.map(snapshotSync)),
        );
      }),
    );

  const read: BotsCatalogService["Service"]["read"] = Effect.fn("BotsCatalogService.read")(
    function* (rawId) {
      const botId = yield* validateBotId(rawId);
      const bot = bots.get(botId);
      if (!bot) {
        return yield* new BotOperationError({
          code: "not_found",
          message: `Bot '${botId}' was not found.`,
        });
      }
      return bot;
    },
  );

  const upsertImpl = Effect.fn("BotsCatalogService.upsert")(function* <E, R>(
    input: BotsUpsertInput,
    guard: BotMutationGuard<E, R>,
  ) {
    const botId = yield* validateBotId(input.id);
    yield* validateInstructionsSize(input.instructions);
    const normalizedSkills = yield* normalizeSkillsInput(input.skills);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard?.beforeCommit) {
          yield* guard.beforeCommit;
        }
        const existing = bots.get(botId);
        if (!existing && botId === PLUGIN_CREATOR_BOT_ID) {
          return yield* new BotOperationError({
            code: "reserved_id",
            message: "The 'plugin-creator' starter id is reserved; use restoreStarter instead.",
          });
        }
        if (!existing && bots.size >= BOT_MAX_COUNT) {
          return yield* new BotOperationError({
            code: "limit_exceeded",
            message: `Maximum of ${BOT_MAX_COUNT} bots reached.`,
          });
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const nextBot = buildBotCandidate({
          id: botId,
          existing,
          name: input.name,
          description: input.description,
          icon: input.icon,
          color: input.color,
          instructions: input.instructions,
          defaultProviderInstanceId: input.defaultProviderInstanceId,
          defaultModel: input.defaultModel,
          defaultReasoningLevel: input.defaultReasoningLevel,
          defaultProjectId: input.defaultProjectId,
          skills: normalizedSkills,
          nowIso,
        });
        yield* persistCatalogPayload(buildCandidatePayload(nextBot));
        bots.set(botId, nextBot);
        yield* publishChange;
        return toBotSummary(nextBot);
      }),
    );
  });

  const upsert: BotsCatalogService["Service"]["upsert"] = (<E = never, R = never>(
    input: BotsUpsertInput,
    guard?: BotMutationGuard<E, R>,
  ) => upsertImpl(input, guard ?? {})) as BotsCatalogService["Service"]["upsert"];

  const createImpl = Effect.fn("BotsCatalogService.create")(function* <E, R>(
    input: BotCreateInput,
    guard: BotMutationGuard<E, R>,
  ) {
    const botId = yield* validateBotId(input.id);
    yield* validateInstructionsSize(input.instructions);
    const normalizedSkills = yield* normalizeSkillsInput(input.skills);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard?.beforeCommit) {
          yield* guard.beforeCommit;
        }
        if (botId === PLUGIN_CREATOR_BOT_ID) {
          return yield* new BotOperationError({
            code: "reserved_id",
            message: "The 'plugin-creator' starter id is reserved and cannot be created.",
          });
        }
        if (bots.has(botId)) {
          return yield* new BotOperationError({
            code: "already_exists",
            message: `Bot '${botId}' already exists.`,
          });
        }
        if (bots.size >= BOT_MAX_COUNT) {
          return yield* new BotOperationError({
            code: "limit_exceeded",
            message: `Maximum of ${BOT_MAX_COUNT} bots reached.`,
          });
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const validated = yield* decodeBotDefinitionEffect(
          buildBotCandidate({
            id: botId,
            name: input.name,
            description: input.description,
            icon: input.icon,
            color: input.color,
            instructions: input.instructions,
            defaultProviderInstanceId: input.defaultProviderInstanceId,
            defaultModel: input.defaultModel,
            defaultReasoningLevel: input.defaultReasoningLevel,
            defaultProjectId: input.defaultProjectId,
            skills: normalizedSkills,
            nowIso,
          }),
        ).pipe(
          Effect.mapError(
            () =>
              new BotOperationError({
                code: "invalid_input",
                message: "Invalid bot fields.",
              }),
          ),
        );
        yield* persistCatalogPayload(buildCandidatePayload(validated));
        bots.set(botId, validated);
        yield* publishChange;
        return toBotSummary(validated);
      }),
    );
  });

  const create: BotsCatalogService["Service"]["create"] = (<E = never, R = never>(
    input: BotCreateInput,
    guard?: BotMutationGuard<E, R>,
  ) => createImpl(input, guard ?? {})) as BotsCatalogService["Service"]["create"];

  const updateImpl = Effect.fn("BotsCatalogService.update")(function* <E, R>(
    input: BotUpdateInput,
    guard: BotMutationGuard<E, R>,
  ) {
    const botId = yield* validateBotId(input.id);
    if (input.instructions !== undefined) {
      yield* validateInstructionsSize(input.instructions);
    }
    const normalizedSkills = yield* normalizeSkillsInput(input.skills);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard?.beforeCommit) {
          yield* guard.beforeCommit;
        }
        const existing = bots.get(botId);
        if (!existing) {
          return yield* new BotOperationError({
            code: "not_found",
            message: `Bot '${botId}' was not found.`,
          });
        }
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const nextBot = yield* decodeBotDefinitionEffect(
          buildBotCandidate({
            id: botId,
            existing,
            name: input.name ?? existing.name,
            description: input.description ?? existing.description,
            icon: input.icon ?? existing.icon,
            color: input.color ?? existing.color,
            instructions: input.instructions ?? existing.instructions,
            defaultProviderInstanceId: input.defaultProviderInstanceId,
            defaultModel: input.defaultModel,
            defaultReasoningLevel: input.defaultReasoningLevel,
            defaultProjectId: input.defaultProjectId,
            skills: normalizedSkills,
            nowIso,
          }),
        ).pipe(
          Effect.mapError(
            () =>
              new BotOperationError({
                code: "invalid_input",
                message: "Invalid bot update fields.",
              }),
          ),
        );
        yield* persistCatalogPayload(buildCandidatePayload(nextBot));
        bots.set(botId, nextBot);
        yield* publishChange;
        return toBotSummary(nextBot);
      }),
    );
  });

  const update: BotsCatalogService["Service"]["update"] = (<E = never, R = never>(
    input: BotUpdateInput,
    guard?: BotMutationGuard<E, R>,
  ) => updateImpl(input, guard ?? {})) as BotsCatalogService["Service"]["update"];

  const removeImpl = Effect.fn("BotsCatalogService.delete")(function* <E, R>(
    rawId: BotId,
    guard: BotMutationGuard<E, R>,
  ) {
    const botId = yield* validateBotId(rawId);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard?.beforeCommit) {
          yield* guard.beforeCommit;
        }
        if (!bots.has(botId)) {
          return { deleted: false };
        }
        yield* persistCatalogPayload(buildCandidatePayload(undefined, botId));
        bots.delete(botId);
        yield* publishChange;
        return { deleted: true };
      }),
    );
  });

  const remove: BotsCatalogService["Service"]["delete"] = (<E = never, R = never>(
    rawId: BotId,
    guard?: BotMutationGuard<E, R>,
  ) => removeImpl(rawId, guard ?? {})) as BotsCatalogService["Service"]["delete"];

  const restoreStarter: BotsCatalogService["Service"]["restoreStarter"] = Effect.fn(
    "BotsCatalogService.restoreStarter",
  )(function* () {
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const existing = bots.get(PLUGIN_CREATOR_BOT_ID);
        if (existing) {
          return toBotSummary({
            ...existing,
            starterKey: BOT_STARTER_KEY_PLUGIN_CREATOR,
          });
        }
        const starter = makePluginCreatorStarterBot(nowIso);
        const nextSeeded = seededStarters.includes(PLUGIN_CREATOR_BOT_ID)
          ? seededStarters
          : [...seededStarters, PLUGIN_CREATOR_BOT_ID];
        yield* persistCatalogPayload(buildCandidatePayload(starter, undefined, nextSeeded));
        seededStarters = nextSeeded;
        bots.set(PLUGIN_CREATOR_BOT_ID, starter);
        yield* publishChange;
        return toBotSummary(starter);
      }),
    );
  });

  const createRevision: BotsCatalogService["Service"]["createRevision"] = Effect.fn(
    "BotsCatalogService.createRevision",
  )(function* (rawId) {
    const botId = yield* validateBotId(rawId);
    const bot = bots.get(botId);
    if (!bot) {
      return yield* new BotOperationError({
        code: "not_found",
        message: `Bot '${botId}' was not found.`,
      });
    }
    const revisionId = (yield* random.uuidV4()).toLowerCase();
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const skills = bot.skills !== undefined && bot.skills.length > 0 ? bot.skills : undefined;
    const revision: BotRevision = {
      revisionId,
      botId: bot.id,
      name: bot.name,
      icon: bot.icon,
      color: bot.color,
      instructions: bot.instructions,
      ...(skills !== undefined ? { skills } : {}),
      formattedInstructions: formatBotThreadInstructions({
        botName: bot.name,
        instructions: bot.instructions,
        ...(skills !== undefined ? { skills } : {}),
      }),
      createdAt: nowIso,
    };
    yield* writeAtomically(revisionFilePath(revisionId), `${encodeUnknownJson(revision)}\n`).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: `Failed to persist bot revision for '${botId}'.`,
          }),
      ),
    );
    rememberRevision(revisionCache, revision);
    return revision;
  });

  const readRevision: BotsCatalogService["Service"]["readRevision"] = Effect.fn(
    "BotsCatalogService.readRevision",
  )(function* (rawRevisionId) {
    const directHit = revisionCache.get(rawRevisionId);
    if (directHit !== undefined) {
      return directHit;
    }
    const revisionId = yield* Effect.try({
      try: () => decodeRevisionId(rawRevisionId.toLowerCase()),
      catch: () =>
        new BotOperationError({
          code: "invalid_input",
          message: `Invalid bot revision id '${rawRevisionId}'.`,
        }),
    });
    const cached = revisionCache.get(revisionId);
    if (cached !== undefined) {
      return cached;
    }
    const raw = yield* fs.readFileString(revisionFilePath(revisionId)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.fail(
            new BotOperationError({
              code: "not_found",
              message: `Bot revision '${revisionId}' was not found.`,
            }),
          ),
      ),
      Effect.mapError((error) =>
        isBotOperationError(error)
          ? error
          : new BotOperationError({
              code: "storage_error",
              message: `Failed to read bot revision '${revisionId}'.`,
            }),
      ),
    );
    const decoded = yield* Effect.try({
      try: () => decodeBotRevisionJson(raw),
      catch: () =>
        new BotOperationError({
          code: "storage_error",
          message: `Bot revision '${revisionId}' on disk is corrupt.`,
        }),
    });
    rememberRevision(revisionCache, decoded);
    return decoded;
  });

  return BotsCatalogService.of({
    list,
    subscribe,
    read,
    upsert,
    create,
    update,
    delete: remove,
    restoreStarter,
    createRevision,
    readRevision,
  });
});

export const layer = Layer.effect(BotsCatalogService, make);
