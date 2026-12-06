import {
  PLUGIN_ERROR_MAX_BYTES,
  PLUGIN_HTML_MAX_BYTES,
  PLUGIN_MAX_COUNT,
  PLUGIN_STATE_MAX_BYTES,
  POMODORO_STARTER_PLUGIN_ID,
  PluginBundle,
  PluginCatalogSnapshot,
  PluginErrorReport,
  PluginId,
  PluginManifest,
  PluginOperationError,
  PluginStateBlob,
  PluginStateRecord,
  PluginSummary,
  PluginsSetStateResult,
  PluginsUpsertInput,
  type PluginDegradedEntry,
  pluginUtf8ByteLength,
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
import { POMODORO_STARTER_HTML, makePomodoroStarterManifest } from "./pomodoroStarter.ts";

const PluginCatalogFile = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  seededStarters: Schema.Array(PluginId),
});
type PluginCatalogFile = typeof PluginCatalogFile.Type;

const BUNDLE_FILE_PATTERN = /^p-([a-z0-9][a-z0-9-]{0,62})\.json$/;
const STATE_WRITE_RATE_LIMIT_MAX = 60;
const STATE_WRITE_RATE_LIMIT_WINDOW_MS = 10_000;
const ERROR_REPORT_RATE_LIMIT_MAX = 5;
const ERROR_REPORT_RATE_LIMIT_WINDOW_MS = 10_000;

const decodePluginId = Schema.decodeUnknownSync(PluginId);
const decodePluginBundleJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginBundle));
const decodePluginStateJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginStateRecord));
const decodePluginCatalogJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginCatalogFile));
const encodePluginBundleJson = Schema.encodeSync(Schema.fromJsonString(PluginBundle));
const encodePluginStateJson = Schema.encodeSync(Schema.fromJsonString(PluginStateRecord));
const encodePluginStateBlobEffect = Schema.encodeEffect(Schema.fromJsonString(PluginStateBlob));
const encodePluginCatalogJson = Schema.encodeSync(Schema.fromJsonString(PluginCatalogFile));

function sanitizeErrorMessage(raw: string): string {
  // Strip ASCII control characters except tab/newline so untrusted plugin output stays safe in UI/MCP.
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  if (pluginUtf8ByteLength(cleaned) <= PLUGIN_ERROR_MAX_BYTES) {
    return cleaned;
  }
  let end = cleaned.length;
  while (end > 0 && pluginUtf8ByteLength(cleaned.slice(0, end)) > PLUGIN_ERROR_MAX_BYTES - 3) {
    end -= 1;
  }
  return `${cleaned.slice(0, end)}...`;
}

function consumeRateSlot(
  buckets: Map<string, number[]>,
  key: string,
  nowMs: number,
  windowMs: number,
  maxCount: number,
): boolean {
  const cutoff = nowMs - windowMs;
  const existing = buckets.get(key) ?? [];
  const recent = existing.filter((timestamp) => timestamp > cutoff);
  if (recent.length >= maxCount) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(nowMs);
  buckets.set(key, recent);
  return true;
}

export interface PluginMutationGuard<E = never, R = never> {
  readonly beforeCommit?: Effect.Effect<void, E, R> | undefined;
}

export class PluginService extends Context.Service<
  PluginService,
  {
    readonly list: () => Effect.Effect<PluginCatalogSnapshot, PluginOperationError>;
    readonly subscribe: () => Stream.Stream<PluginCatalogSnapshot, PluginOperationError>;
    readonly read: (pluginId: PluginId) => Effect.Effect<PluginBundle, PluginOperationError>;
    readonly readState: (
      pluginId: PluginId,
    ) => Effect.Effect<PluginStateRecord, PluginOperationError>;
    readonly upsert: (
      input: PluginsUpsertInput,
    ) => Effect.Effect<PluginSummary, PluginOperationError>;
    readonly upsertGuarded: <E, R>(
      input: PluginsUpsertInput,
      guard: PluginMutationGuard<E, R>,
    ) => Effect.Effect<PluginSummary, PluginOperationError | E, R>;
    readonly delete: (
      pluginId: PluginId,
    ) => Effect.Effect<{ readonly deleted: boolean }, PluginOperationError>;
    readonly deleteGuarded: <E, R>(
      pluginId: PluginId,
      guard: PluginMutationGuard<E, R>,
    ) => Effect.Effect<{ readonly deleted: boolean }, PluginOperationError | E, R>;
    readonly setState: (input: {
      readonly pluginId: PluginId;
      readonly installationId: string;
      readonly state: PluginStateBlob;
      readonly expectedRevision?: number | undefined;
    }) => Effect.Effect<PluginsSetStateResult, PluginOperationError>;
    readonly reportError: (input: {
      readonly pluginId: PluginId;
      readonly installationId: string;
      readonly version: number;
      readonly message: string;
      readonly callerKey?: string | undefined;
    }) => Effect.Effect<{ readonly recorded: boolean }, PluginOperationError>;
    readonly resetPomodoroStarter: () => Effect.Effect<PluginSummary, PluginOperationError>;
  }
>()("t3/plugins/PluginService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const pluginsRootDir = path.join(config.stateDir, "plugins");
  const catalogPath = path.join(pluginsRootDir, "catalog.json");
  const bundlesDir = path.join(pluginsRootDir, "bundles");
  const stateDir = path.join(pluginsRootDir, "state");

  const bundleFilePath = (pluginId: PluginId) => path.join(bundlesDir, `p-${pluginId}.json`);
  const stateFilePath = (pluginId: PluginId) => path.join(stateDir, `p-${pluginId}.json`);

  const bundles = new Map<PluginId, PluginBundle>();
  const states = new Map<PluginId, PluginStateRecord>();
  const lastErrors = new Map<PluginId, PluginErrorReport>();
  const degradedEntries = new Map<string, PluginDegradedEntry>();
  let catalogState: PluginCatalogFile = {
    schemaVersion: 1,
    seededStarters: [],
  };
  let catalogCorrupt = false;

  const catalogLock = yield* Semaphore.make(1);
  const pluginLocks = new Map<PluginId, Semaphore.Semaphore>();
  const getPluginLock = (pluginId: PluginId) => {
    let lock = pluginLocks.get(pluginId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      pluginLocks.set(pluginId, lock);
    }
    return lock;
  };

  const stateWriteBuckets = new Map<string, number[]>();
  const errorReportBuckets = new Map<string, number[]>();
  const changesPubSub = yield* PubSub.sliding<void>(1);

  const validatePluginId = (rawId: string): Effect.Effect<PluginId, PluginOperationError> =>
    Effect.try({
      try: () => decodePluginId(rawId),
      catch: () =>
        new PluginOperationError({
          code: "invalid_input",
          message: `Invalid plugin id '${rawId}'. Expected lowercase alphanumeric slug.`,
        }),
    });

  const summaryFor = (bundle: PluginBundle): PluginSummary => {
    const stateRecord = states.get(bundle.manifest.id);
    const lastError = lastErrors.get(bundle.manifest.id);
    const matchesLiveInstall =
      stateRecord !== undefined && stateRecord.installationId === bundle.manifest.installationId;
    const errorMatchesLiveInstall =
      lastError !== undefined && lastError.installationId === bundle.manifest.installationId;
    return {
      manifest: bundle.manifest,
      stateRevision: matchesLiveInstall ? stateRecord.revision : 0,
      ...(errorMatchesLiveInstall ? { lastError } : {}),
    };
  };

  const snapshotSync = (): PluginCatalogSnapshot => {
    const plugins = Array.from(bundles.values())
      .map(summaryFor)
      .toSorted((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
    const degraded = Array.from(degradedEntries.values());
    return {
      plugins,
      ...(degraded.length > 0 ? { degraded } : {}),
    };
  };

  const publishChange = PubSub.publish(changesPubSub, undefined).pipe(Effect.asVoid);

  const writeAtomically = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const persistCatalogRaw = () =>
    catalogCorrupt
      ? Effect.void
      : writeAtomically(catalogPath, `${encodePluginCatalogJson(catalogState)}\n`);

  const persistCatalog = Effect.fn("PluginService.persistCatalog")(function* () {
    yield* persistCatalogRaw().pipe(
      Effect.mapError(
        () =>
          new PluginOperationError({
            code: "storage_error",
            message: "Failed to persist plugin catalog.",
          }),
      ),
    );
  });

  const persistBundleRaw = (bundle: PluginBundle) =>
    writeAtomically(bundleFilePath(bundle.manifest.id), `${encodePluginBundleJson(bundle)}\n`);

  const persistBundle = Effect.fn("PluginService.persistBundle")(function* (bundle: PluginBundle) {
    yield* persistBundleRaw(bundle).pipe(
      Effect.mapError(
        () =>
          new PluginOperationError({
            code: "storage_error",
            message: `Failed to persist plugin bundle '${bundle.manifest.id}'.`,
          }),
      ),
    );
  });

  const persistStateRaw = (pluginId: PluginId, stateRecord: PluginStateRecord) =>
    writeAtomically(stateFilePath(pluginId), `${encodePluginStateJson(stateRecord)}\n`);

  const persistState = Effect.fn("PluginService.persistState")(function* (
    pluginId: PluginId,
    stateRecord: PluginStateRecord,
  ) {
    yield* persistStateRaw(pluginId, stateRecord).pipe(
      Effect.mapError(
        () =>
          new PluginOperationError({
            code: "storage_error",
            message: `Failed to persist plugin state '${pluginId}'.`,
          }),
      ),
    );
  });

  const removeFileIfPresent = (filePath: string) =>
    fs.remove(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.mapError(
        () =>
          new PluginOperationError({
            code: "storage_error",
            message: `Failed to remove plugin file '${filePath}'.`,
          }),
      ),
    );

  const writeStarterPomodoroRaw = Effect.fn("PluginService.writeStarterPomodoro")(function* () {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const installationId = yield* random.uuidV4();
    const manifest = makePomodoroStarterManifest(installationId, nowIso);
    const bundle: PluginBundle = {
      manifest,
      html: POMODORO_STARTER_HTML,
    };
    const stateRecord: PluginStateRecord = {
      installationId,
      revision: 0,
      state: {},
    };
    yield* persistBundleRaw(bundle);
    yield* persistStateRaw(manifest.id, stateRecord);
    bundles.set(manifest.id, bundle);
    states.set(manifest.id, stateRecord);
    lastErrors.delete(manifest.id);
    degradedEntries.delete(`bundles/p-${manifest.id}.json`);
    degradedEntries.delete(`state/p-${manifest.id}.json`);
    return bundle;
  });

  const writeStarterPomodoro = () =>
    writeStarterPomodoroRaw().pipe(
      Effect.mapError(
        () =>
          new PluginOperationError({
            code: "storage_error",
            message: "Failed to persist Pomodoro starter plugin.",
          }),
      ),
    );

  // Startup hydration: validate files, keep corrupt files untouched, and seed Pomodoro once.
  yield* fs.makeDirectory(bundlesDir, { recursive: true });
  yield* fs.makeDirectory(stateDir, { recursive: true });

  const catalogContentOpt = yield* fs.readFileString(catalogPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );

  let shouldSeedPomodoro = false;
  if (catalogContentOpt._tag === "None") {
    catalogState = {
      schemaVersion: 1,
      seededStarters: [POMODORO_STARTER_PLUGIN_ID],
    };
    shouldSeedPomodoro = true;
  } else {
    const parsedCatalog = yield* Effect.try({
      try: () => decodePluginCatalogJson(catalogContentOpt.value),
      catch: () => "invalid_catalog" as const,
    }).pipe(Effect.result);
    if (parsedCatalog._tag === "Failure") {
      catalogCorrupt = true;
      degradedEntries.set("catalog.json", {
        fileName: "catalog.json",
        reason: "Corrupt plugin catalog file; left untouched on disk.",
      });
    } else {
      catalogState = parsedCatalog.success;
      if (!catalogState.seededStarters.includes(POMODORO_STARTER_PLUGIN_ID)) {
        catalogState = {
          ...catalogState,
          seededStarters: [...catalogState.seededStarters, POMODORO_STARTER_PLUGIN_ID],
        };
        shouldSeedPomodoro = true;
      }
    }
  }

  const bundleFiles = yield* fs.readDirectory(bundlesDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as string[]),
    ),
  );
  for (const entry of bundleFiles) {
    const match = BUNDLE_FILE_PATTERN.exec(entry);
    if (!match) {
      degradedEntries.set(`bundles/${entry}`, {
        fileName: `bundles/${entry}`,
        reason: "Unexpected file name in plugin bundles directory.",
      });
      continue;
    }
    const filePluginId = match[1]!;
    const raw = yield* fs.readFileString(path.join(bundlesDir, entry)).pipe(Effect.result);
    if (raw._tag === "Failure") {
      degradedEntries.set(`bundles/${entry}`, {
        fileName: `bundles/${entry}`,
        reason: "Could not read plugin bundle file.",
      });
      continue;
    }
    const decoded = yield* Effect.try({
      try: () => decodePluginBundleJson(raw.success),
      catch: () => "invalid_bundle" as const,
    }).pipe(Effect.result);
    if (decoded._tag === "Failure" || decoded.success.manifest.id !== filePluginId) {
      degradedEntries.set(`bundles/${entry}`, {
        fileName: `bundles/${entry}`,
        reason: "Corrupt or mismatched plugin bundle file; left untouched on disk.",
      });
      continue;
    }
    bundles.set(decoded.success.manifest.id, decoded.success);
  }

  const stateFiles = yield* fs.readDirectory(stateDir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as string[]),
    ),
  );
  for (const entry of stateFiles) {
    const match = BUNDLE_FILE_PATTERN.exec(entry);
    if (!match) {
      degradedEntries.set(`state/${entry}`, {
        fileName: `state/${entry}`,
        reason: "Unexpected file name in plugin state directory.",
      });
      continue;
    }
    const filePluginId = decodePluginId(match[1]!);
    const raw = yield* fs.readFileString(path.join(stateDir, entry)).pipe(Effect.result);
    if (raw._tag === "Failure") {
      degradedEntries.set(`state/${entry}`, {
        fileName: `state/${entry}`,
        reason: "Could not read plugin state file.",
      });
      continue;
    }
    const decoded = yield* Effect.try({
      try: () => decodePluginStateJson(raw.success),
      catch: () => "invalid_state" as const,
    }).pipe(Effect.result);
    if (decoded._tag === "Failure") {
      degradedEntries.set(`state/${entry}`, {
        fileName: `state/${entry}`,
        reason: "Corrupt plugin state file; left untouched on disk.",
      });
      continue;
    }
    const bundle = bundles.get(filePluginId);
    if (bundle && decoded.success.installationId === bundle.manifest.installationId) {
      states.set(filePluginId, decoded.success);
    }
  }

  for (const [pluginId, bundle] of bundles) {
    if (!states.has(pluginId)) {
      states.set(pluginId, {
        installationId: bundle.manifest.installationId,
        revision: 0,
        state: {},
      });
    }
  }

  if (shouldSeedPomodoro && !catalogCorrupt) {
    if (!bundles.has(POMODORO_STARTER_PLUGIN_ID)) {
      yield* writeStarterPomodoroRaw();
    }
    yield* persistCatalogRaw();
  }

  const list: PluginService["Service"]["list"] = Effect.fn("PluginService.list")(function* () {
    return yield* Effect.sync(snapshotSync);
  });

  const subscribe: PluginService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading initial snapshot so concurrent updates are never missed.
        const subscription = yield* PubSub.subscribe(changesPubSub);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  const read: PluginService["Service"]["read"] = Effect.fn("PluginService.read")(function* (rawId) {
    const pluginId = yield* validatePluginId(rawId);
    const bundle = bundles.get(pluginId);
    if (!bundle) {
      return yield* new PluginOperationError({
        code: "not_found",
        message: `Plugin '${pluginId}' was not found.`,
      });
    }
    return bundle;
  });

  const readState: PluginService["Service"]["readState"] = Effect.fn("PluginService.readState")(
    function* (rawId) {
      const pluginId = yield* validatePluginId(rawId);
      const bundle = bundles.get(pluginId);
      if (!bundle) {
        return yield* new PluginOperationError({
          code: "not_found",
          message: `Plugin '${pluginId}' was not found.`,
        });
      }
      const existing = states.get(pluginId);
      if (existing && existing.installationId === bundle.manifest.installationId) {
        return existing;
      }
      return {
        installationId: bundle.manifest.installationId,
        revision: 0,
        state: {},
      };
    },
  );

  const upsertGuarded: PluginService["Service"]["upsertGuarded"] = Effect.fn(
    "PluginService.upsert",
  )(function* <E, R>(input: PluginsUpsertInput, guard: PluginMutationGuard<E, R>) {
    const pluginId = yield* validatePluginId(input.id);
    if (input.html !== undefined && pluginUtf8ByteLength(input.html) > PLUGIN_HTML_MAX_BYTES) {
      return yield* new PluginOperationError({
        code: "invalid_input",
        message: `Plugin HTML exceeds ${PLUGIN_HTML_MAX_BYTES} bytes.`,
      });
    }
    return yield* catalogLock.withPermits(1)(
      getPluginLock(pluginId).withPermits(1)(
        Effect.gen(function* () {
          if (guard.beforeCommit) {
            yield* guard.beforeCommit;
          }
          const existing = bundles.get(pluginId);
          if (!existing && bundles.size >= PLUGIN_MAX_COUNT) {
            return yield* new PluginOperationError({
              code: "limit_exceeded",
              message: `Maximum of ${PLUGIN_MAX_COUNT} installed plugins reached.`,
            });
          }
          if (!existing && input.html === undefined) {
            return yield* new PluginOperationError({
              code: "invalid_input",
              message: `Plugin '${pluginId}' requires html when creating a new plugin.`,
            });
          }
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          let nextBundle: PluginBundle;
          let nextState: PluginStateRecord;
          if (!existing) {
            const installationId = yield* random.uuidV4();
            const manifest: PluginManifest = {
              id: pluginId,
              installationId,
              name: input.name ?? pluginId,
              description: input.description ?? "",
              icon: input.icon ?? "puzzle",
              placement: input.placement ?? "floating",
              enabled: input.enabled ?? true,
              version: 1,
              ...(input.defaultSize !== undefined && input.defaultSize !== null
                ? { defaultSize: input.defaultSize }
                : {}),
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            nextBundle = {
              manifest,
              html: input.html!,
            };
            nextState = {
              installationId,
              revision: 0,
              state: {},
            };
            yield* persistBundle(nextBundle);
            yield* persistState(pluginId, nextState);
            bundles.set(pluginId, nextBundle);
            states.set(pluginId, nextState);
            lastErrors.delete(pluginId);
          } else {
            const resolvedDefaultSize =
              input.defaultSize === undefined
                ? existing.manifest.defaultSize
                : input.defaultSize === null
                  ? undefined
                  : input.defaultSize;
            const manifest: PluginManifest = {
              id: pluginId,
              installationId: existing.manifest.installationId,
              name: input.name ?? existing.manifest.name,
              description: input.description ?? existing.manifest.description,
              icon: input.icon ?? existing.manifest.icon,
              placement: input.placement ?? existing.manifest.placement,
              enabled: input.enabled ?? existing.manifest.enabled,
              version: existing.manifest.version + 1,
              ...(resolvedDefaultSize !== undefined ? { defaultSize: resolvedDefaultSize } : {}),
              createdAt: existing.manifest.createdAt,
              updatedAt: nowIso,
            };
            nextBundle = {
              manifest,
              html: input.html ?? existing.html,
            };
            yield* persistBundle(nextBundle);
            bundles.set(pluginId, nextBundle);
            if (!states.has(pluginId)) {
              states.set(pluginId, {
                installationId: manifest.installationId,
                revision: 0,
                state: {},
              });
            }
          }
          degradedEntries.delete(`bundles/p-${pluginId}.json`);
          yield* publishChange;
          return summaryFor(nextBundle);
        }),
      ),
    );
  });

  const upsert: PluginService["Service"]["upsert"] = Effect.fn("PluginService.upsert")(function* (
    input: PluginsUpsertInput,
  ) {
    return yield* upsertGuarded<never, never>(input, {});
  });

  const deleteGuarded: PluginService["Service"]["deleteGuarded"] = Effect.fn(
    "PluginService.delete",
  )(function* <E, R>(rawId: PluginId, guard: PluginMutationGuard<E, R>) {
    const pluginId = yield* validatePluginId(rawId);
    return yield* catalogLock.withPermits(1)(
      getPluginLock(pluginId).withPermits(1)(
        Effect.gen(function* () {
          if (guard.beforeCommit) {
            yield* guard.beforeCommit;
          }
          const existed = bundles.has(pluginId);
          yield* removeFileIfPresent(bundleFilePath(pluginId));
          yield* removeFileIfPresent(stateFilePath(pluginId));
          bundles.delete(pluginId);
          states.delete(pluginId);
          lastErrors.delete(pluginId);
          degradedEntries.delete(`bundles/p-${pluginId}.json`);
          degradedEntries.delete(`state/p-${pluginId}.json`);
          if (existed) {
            yield* publishChange;
          }
          return { deleted: existed };
        }),
      ),
    );
  });

  const remove: PluginService["Service"]["delete"] = Effect.fn("PluginService.delete")(function* (
    rawId: PluginId,
  ) {
    return yield* deleteGuarded<never, never>(rawId, {});
  });

  const setState: PluginService["Service"]["setState"] = Effect.fn("PluginService.setState")(
    function* (input) {
      const pluginId = yield* validatePluginId(input.pluginId);
      const encodedState = yield* encodePluginStateBlobEffect(input.state).pipe(
        Effect.mapError(
          () =>
            new PluginOperationError({
              code: "invalid_input",
              message: "Plugin state must be JSON serializable.",
            }),
        ),
      );
      if (pluginUtf8ByteLength(encodedState) > PLUGIN_STATE_MAX_BYTES) {
        return yield* new PluginOperationError({
          code: "invalid_input",
          message: `Plugin state exceeds ${PLUGIN_STATE_MAX_BYTES} bytes.`,
        });
      }

      return yield* getPluginLock(pluginId).withPermits(1)(
        Effect.gen(function* () {
          const bundle = bundles.get(pluginId);
          if (!bundle) {
            return yield* new PluginOperationError({
              code: "not_found",
              message: `Plugin '${pluginId}' was not found.`,
            });
          }
          if (input.installationId !== bundle.manifest.installationId) {
            return yield* new PluginOperationError({
              code: "stale_installation",
              message: `Plugin installation '${input.installationId}' is no longer active.`,
            });
          }

          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          if (
            !consumeRateSlot(
              stateWriteBuckets,
              `${pluginId}:${bundle.manifest.installationId}`,
              nowMs,
              STATE_WRITE_RATE_LIMIT_WINDOW_MS,
              STATE_WRITE_RATE_LIMIT_MAX,
            )
          ) {
            return yield* new PluginOperationError({
              code: "rate_limited",
              message: `Plugin '${pluginId}' exceeded state write rate limit.`,
            });
          }

          const currentState = states.get(pluginId) ?? {
            installationId: bundle.manifest.installationId,
            revision: 0,
            state: {},
          };
          const currentRevision =
            currentState.installationId === bundle.manifest.installationId
              ? currentState.revision
              : 0;
          const currentBlob =
            currentState.installationId === bundle.manifest.installationId
              ? currentState.state
              : {};

          if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
            return {
              ok: false as const,
              conflict: true as const,
              state: currentBlob,
              revision: currentRevision,
            };
          }

          const nextRevision = currentRevision + 1;
          const nextRecord: PluginStateRecord = {
            installationId: bundle.manifest.installationId,
            revision: nextRevision,
            state: input.state,
          };
          yield* persistState(pluginId, nextRecord);
          states.set(pluginId, nextRecord);
          degradedEntries.delete(`state/p-${pluginId}.json`);
          yield* publishChange;
          return {
            ok: true as const,
            revision: nextRevision,
          };
        }),
      );
    },
  );

  const reportError: PluginService["Service"]["reportError"] = Effect.fn(
    "PluginService.reportError",
  )(function* (input) {
    const pluginId = yield* validatePluginId(input.pluginId);
    const bundle = bundles.get(pluginId);
    if (!bundle || bundle.manifest.installationId !== input.installationId) {
      return { recorded: false };
    }
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const bucketKey = `${pluginId}:${input.callerKey ?? "default"}`;
    if (
      !consumeRateSlot(
        errorReportBuckets,
        bucketKey,
        nowMs,
        ERROR_REPORT_RATE_LIMIT_WINDOW_MS,
        ERROR_REPORT_RATE_LIMIT_MAX,
      )
    ) {
      return { recorded: false };
    }
    const report: PluginErrorReport = {
      installationId: input.installationId,
      version: input.version,
      message: sanitizeErrorMessage(input.message),
      timestamp: DateTime.formatIso(now),
    };
    lastErrors.set(pluginId, report);
    yield* publishChange;
    return { recorded: true };
  });

  const resetPomodoroStarter: PluginService["Service"]["resetPomodoroStarter"] = Effect.fn(
    "PluginService.resetPomodoroStarter",
  )(function* () {
    return yield* catalogLock.withPermits(1)(
      getPluginLock(POMODORO_STARTER_PLUGIN_ID).withPermits(1)(
        Effect.gen(function* () {
          if (!bundles.has(POMODORO_STARTER_PLUGIN_ID) && bundles.size >= PLUGIN_MAX_COUNT) {
            return yield* new PluginOperationError({
              code: "limit_exceeded",
              message: `Maximum of ${PLUGIN_MAX_COUNT} installed plugins reached.`,
            });
          }
          const bundle = yield* writeStarterPomodoro();
          if (!catalogCorrupt) {
            if (!catalogState.seededStarters.includes(POMODORO_STARTER_PLUGIN_ID)) {
              catalogState = {
                ...catalogState,
                seededStarters: [...catalogState.seededStarters, POMODORO_STARTER_PLUGIN_ID],
              };
            }
            yield* persistCatalog();
          }
          yield* publishChange;
          return summaryFor(bundle);
        }),
      ),
    );
  });

  return PluginService.of({
    list,
    subscribe,
    read,
    readState,
    upsert,
    upsertGuarded,
    delete: remove,
    deleteGuarded,
    setState,
    reportError,
    resetPomodoroStarter,
  });
});

export const layer = Layer.effect(PluginService, make);
