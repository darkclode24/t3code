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
import { formatBotThreadInstructions } from "./botThreadInstructions.ts";
import { makePluginCreatorStarterBot } from "./pluginCreatorStarter.ts";

const BotCatalogFile = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  seededStarters: Schema.Array(BotId),
  bots: Schema.Array(BotDefinition),
});
type BotCatalogFile = typeof BotCatalogFile.Type;

const REVISION_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;
const RevisionId = Schema.String.check(Schema.isPattern(REVISION_ID_PATTERN));

const decodeBotId = Schema.decodeUnknownSync(BotId);
const decodeRevisionId = Schema.decodeUnknownSync(RevisionId);
const decodeBotCatalogJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotCatalogFile));
const encodeBotCatalogJson = Schema.encodeSync(Schema.fromJsonString(BotCatalogFile));
const decodeBotRevisionJson = Schema.decodeUnknownSync(Schema.fromJsonString(BotRevision));
const encodeBotRevisionJson = Schema.encodeSync(Schema.fromJsonString(BotRevision));
const decodeBotDefinitionEffect = Schema.decodeUnknownEffect(BotDefinition);
const isBotOperationError = Schema.is(BotOperationError);

function toBotSummary(bot: BotDefinition): BotSummary {
  const { instructions: _instructions, ...summary } = bot;
  return summary;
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
}

export class BotsCatalogService extends Context.Service<
  BotsCatalogService,
  {
    readonly list: () => Effect.Effect<BotCatalogSnapshot, BotOperationError>;
    readonly subscribe: () => Stream.Stream<BotCatalogSnapshot, BotOperationError>;
    readonly read: (botId: BotId) => Effect.Effect<BotDefinition, BotOperationError>;
    readonly upsert: (input: BotsUpsertInput) => Effect.Effect<BotSummary, BotOperationError>;
    readonly upsertGuarded: <E, R>(
      input: BotsUpsertInput,
      guard: BotMutationGuard<E, R>,
    ) => Effect.Effect<BotSummary, BotOperationError | E, R>;
    readonly create: (input: BotCreateInput) => Effect.Effect<BotSummary, BotOperationError>;
    readonly createGuarded: <E, R>(
      input: BotCreateInput,
      guard: BotMutationGuard<E, R>,
    ) => Effect.Effect<BotSummary, BotOperationError | E, R>;
    readonly update: (input: BotUpdateInput) => Effect.Effect<BotSummary, BotOperationError>;
    readonly updateGuarded: <E, R>(
      input: BotUpdateInput,
      guard: BotMutationGuard<E, R>,
    ) => Effect.Effect<BotSummary, BotOperationError | E, R>;
    readonly delete: (
      botId: BotId,
    ) => Effect.Effect<{ readonly deleted: boolean }, BotOperationError>;
    readonly deleteGuarded: <E, R>(
      botId: BotId,
      guard: BotMutationGuard<E, R>,
    ) => Effect.Effect<{ readonly deleted: boolean }, BotOperationError | E, R>;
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
  const degradedEntries = new Map<string, BotDegradedEntry>();
  let seededStarters: BotId[] = [];
  let catalogCorrupt = false;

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
    const summaries = Array.from(bots.values())
      .map(toBotSummary)
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
    const pluginCreatorDeleted =
      seededStarters.includes(PLUGIN_CREATOR_BOT_ID) && !bots.has(PLUGIN_CREATOR_BOT_ID);
    const degraded = Array.from(degradedEntries.values());
    return {
      bots: summaries,
      pluginCreatorDeleted,
      ...(degraded.length > 0 ? { degraded } : {}),
    };
  };

  const publishChange = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

  const writeAtomically = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const persistCatalogRaw = () => {
    const payload: BotCatalogFile = {
      schemaVersion: 1,
      seededStarters,
      bots: Array.from(bots.values()),
    };
    return writeAtomically(catalogPath, `${encodeBotCatalogJson(payload)}\n`);
  };

  const persistCatalog = Effect.fn("BotsCatalogService.persistCatalog")(function* () {
    if (catalogCorrupt) {
      return yield* new BotOperationError({
        code: "storage_error",
        message: "Bot catalog file on disk is corrupt; refusing to overwrite.",
      });
    }
    yield* persistCatalogRaw().pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: "Failed to persist bots catalog.",
          }),
      ),
    );
  });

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
    yield* persistCatalogRaw();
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
        seededStarters.push(PLUGIN_CREATOR_BOT_ID);
        bots.set(starter.id, starter);
        yield* persistCatalogRaw();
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
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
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

  const upsertGuarded: BotsCatalogService["Service"]["upsertGuarded"] = Effect.fn(
    "BotsCatalogService.upsert",
  )(function* <E, R>(input: BotsUpsertInput, guard: BotMutationGuard<E, R>) {
    const botId = yield* validateBotId(input.id);
    yield* validateInstructionsSize(input.instructions);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard.beforeCommit) {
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
        const resolvedDefaultProvider =
          input.defaultProviderInstanceId === undefined
            ? existing?.defaultProviderInstanceId
            : input.defaultProviderInstanceId === null
              ? undefined
              : input.defaultProviderInstanceId;
        const resolvedDefaultModel =
          input.defaultModel === undefined
            ? existing?.defaultModel
            : input.defaultModel === null
              ? undefined
              : input.defaultModel;
        const resolvedDefaultReasoningLevel =
          input.defaultReasoningLevel === undefined
            ? existing?.defaultReasoningLevel
            : input.defaultReasoningLevel === null
              ? undefined
              : input.defaultReasoningLevel;
        const resolvedDefaultProject =
          input.defaultProjectId === undefined
            ? existing?.defaultProjectId
            : input.defaultProjectId === null
              ? undefined
              : input.defaultProjectId;
        const nextBot: BotDefinition = {
          id: botId,
          name: input.name,
          description: input.description,
          icon: input.icon,
          color: input.color,
          ...(existing?.starterKey !== undefined ? { starterKey: existing.starterKey } : {}),
          ...(resolvedDefaultProvider !== undefined
            ? { defaultProviderInstanceId: resolvedDefaultProvider }
            : {}),
          ...(resolvedDefaultModel !== undefined ? { defaultModel: resolvedDefaultModel } : {}),
          ...(resolvedDefaultReasoningLevel !== undefined
            ? { defaultReasoningLevel: resolvedDefaultReasoningLevel }
            : {}),
          ...(resolvedDefaultProject !== undefined
            ? { defaultProjectId: resolvedDefaultProject }
            : {}),
          instructions: input.instructions,
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
        };
        bots.set(botId, nextBot);
        yield* persistCatalog();
        yield* publishChange;
        return toBotSummary(nextBot);
      }),
    );
  });

  const upsert: BotsCatalogService["Service"]["upsert"] = Effect.fn("BotsCatalogService.upsert")(
    function* (input: BotsUpsertInput) {
      return yield* upsertGuarded<never, never>(input, {});
    },
  );

  const createGuarded: BotsCatalogService["Service"]["createGuarded"] = Effect.fn(
    "BotsCatalogService.create",
  )(function* <E, R>(input: BotCreateInput, guard: BotMutationGuard<E, R>) {
    const botId = yield* validateBotId(input.id);
    yield* validateInstructionsSize(input.instructions);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard.beforeCommit) {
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
        const validated = yield* decodeBotDefinitionEffect({
          id: botId,
          name: input.name,
          description: input.description,
          icon: input.icon,
          color: input.color,
          ...(input.defaultProviderInstanceId !== undefined
            ? { defaultProviderInstanceId: input.defaultProviderInstanceId }
            : {}),
          ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel } : {}),
          ...(input.defaultReasoningLevel !== undefined
            ? { defaultReasoningLevel: input.defaultReasoningLevel }
            : {}),
          ...(input.defaultProjectId !== undefined
            ? { defaultProjectId: input.defaultProjectId }
            : {}),
          instructions: input.instructions,
          createdAt: nowIso,
          updatedAt: nowIso,
        }).pipe(
          Effect.mapError(
            () =>
              new BotOperationError({
                code: "invalid_input",
                message: "Invalid bot fields.",
              }),
          ),
        );
        bots.set(botId, validated);
        yield* persistCatalog();
        yield* publishChange;
        return toBotSummary(validated);
      }),
    );
  });

  const create: BotsCatalogService["Service"]["create"] = Effect.fn("BotsCatalogService.create")(
    function* (input: BotCreateInput) {
      return yield* createGuarded<never, never>(input, {});
    },
  );

  const updateGuarded: BotsCatalogService["Service"]["updateGuarded"] = Effect.fn(
    "BotsCatalogService.update",
  )(function* <E, R>(input: BotUpdateInput, guard: BotMutationGuard<E, R>) {
    const botId = yield* validateBotId(input.id);
    if (input.instructions !== undefined) {
      yield* validateInstructionsSize(input.instructions);
    }
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard.beforeCommit) {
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
        const resolvedDefaultProvider =
          input.defaultProviderInstanceId === undefined
            ? existing.defaultProviderInstanceId
            : input.defaultProviderInstanceId === null
              ? undefined
              : input.defaultProviderInstanceId;
        const resolvedDefaultModel =
          input.defaultModel === undefined
            ? existing.defaultModel
            : input.defaultModel === null
              ? undefined
              : input.defaultModel;
        const resolvedDefaultReasoningLevel =
          input.defaultReasoningLevel === undefined
            ? existing.defaultReasoningLevel
            : input.defaultReasoningLevel === null
              ? undefined
              : input.defaultReasoningLevel;
        const resolvedDefaultProject =
          input.defaultProjectId === undefined
            ? existing.defaultProjectId
            : input.defaultProjectId === null
              ? undefined
              : input.defaultProjectId;
        const nextBot = yield* decodeBotDefinitionEffect({
          id: botId,
          name: input.name ?? existing.name,
          description: input.description ?? existing.description,
          icon: input.icon ?? existing.icon,
          color: input.color ?? existing.color,
          ...(existing.starterKey !== undefined ? { starterKey: existing.starterKey } : {}),
          ...(resolvedDefaultProvider !== undefined
            ? { defaultProviderInstanceId: resolvedDefaultProvider }
            : {}),
          ...(resolvedDefaultModel !== undefined ? { defaultModel: resolvedDefaultModel } : {}),
          ...(resolvedDefaultReasoningLevel !== undefined
            ? { defaultReasoningLevel: resolvedDefaultReasoningLevel }
            : {}),
          ...(resolvedDefaultProject !== undefined
            ? { defaultProjectId: resolvedDefaultProject }
            : {}),
          instructions: input.instructions ?? existing.instructions,
          createdAt: existing.createdAt,
          updatedAt: nowIso,
        }).pipe(
          Effect.mapError(
            () =>
              new BotOperationError({
                code: "invalid_input",
                message: "Invalid bot update fields.",
              }),
          ),
        );
        bots.set(botId, nextBot);
        yield* persistCatalog();
        yield* publishChange;
        return toBotSummary(nextBot);
      }),
    );
  });

  const update: BotsCatalogService["Service"]["update"] = Effect.fn("BotsCatalogService.update")(
    function* (input: BotUpdateInput) {
      return yield* updateGuarded<never, never>(input, {});
    },
  );

  const deleteGuarded: BotsCatalogService["Service"]["deleteGuarded"] = Effect.fn(
    "BotsCatalogService.delete",
  )(function* <E, R>(rawId: BotId, guard: BotMutationGuard<E, R>) {
    const botId = yield* validateBotId(rawId);
    return yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (guard.beforeCommit) {
          yield* guard.beforeCommit;
        }
        const deleted = bots.delete(botId);
        if (deleted) {
          yield* persistCatalog();
          yield* publishChange;
        }
        return { deleted };
      }),
    );
  });

  const remove: BotsCatalogService["Service"]["delete"] = Effect.fn("BotsCatalogService.delete")(
    function* (rawId: BotId) {
      return yield* deleteGuarded<never, never>(rawId, {});
    },
  );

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
        if (!seededStarters.includes(PLUGIN_CREATOR_BOT_ID)) {
          seededStarters.push(PLUGIN_CREATOR_BOT_ID);
        }
        bots.set(PLUGIN_CREATOR_BOT_ID, starter);
        yield* persistCatalog();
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
    const revision: BotRevision = {
      revisionId,
      botId: bot.id,
      name: bot.name,
      icon: bot.icon,
      color: bot.color,
      instructions: bot.instructions,
      formattedInstructions: formatBotThreadInstructions({
        botName: bot.name,
        instructions: bot.instructions,
      }),
      createdAt: nowIso,
    };
    yield* writeAtomically(
      revisionFilePath(revisionId),
      `${encodeBotRevisionJson(revision)}\n`,
    ).pipe(
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: `Failed to persist bot revision for '${botId}'.`,
          }),
      ),
    );
    return revision;
  });

  const readRevision: BotsCatalogService["Service"]["readRevision"] = Effect.fn(
    "BotsCatalogService.readRevision",
  )(function* (rawRevisionId) {
    const revisionId = yield* Effect.try({
      try: () => decodeRevisionId(rawRevisionId.toLowerCase()),
      catch: () =>
        new BotOperationError({
          code: "invalid_input",
          message: `Invalid bot revision id '${rawRevisionId}'.`,
        }),
    });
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
    return yield* Effect.try({
      try: () => decodeBotRevisionJson(raw),
      catch: () =>
        new BotOperationError({
          code: "storage_error",
          message: `Bot revision '${revisionId}' on disk is corrupt.`,
        }),
    });
  });

  return BotsCatalogService.of({
    list,
    subscribe,
    read,
    upsert,
    upsertGuarded,
    create,
    createGuarded,
    update,
    updateGuarded,
    delete: remove,
    deleteGuarded,
    restoreStarter,
    createRevision,
    readRevision,
  });
});

export const layer = Layer.effect(BotsCatalogService, make);
