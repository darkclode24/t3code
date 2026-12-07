import {
  PLUGIN_ASSETS_MAX_COUNT,
  PLUGIN_ASSETS_MAX_TOTAL_BYTES,
  PLUGIN_ASSET_MAX_BYTES,
  PLUGIN_ASSET_READ_URL_TTL_MS,
  PLUGIN_ERROR_MAX_BYTES,
  PLUGIN_HTML_MAX_BYTES,
  PLUGIN_MAX_COUNT,
  PLUGIN_STATE_MAX_BYTES,
  POMODORO_STARTER_PLUGIN_ID,
  PluginAssetId,
  PluginBundle,
  PluginCatalogSnapshot,
  PluginErrorReport,
  PluginId,
  PluginManifest,
  PluginOperationError,
  PluginStateBlob,
  PluginStateRecord,
  PluginSummary,
  PluginsCreateAssetUploadUrlInput,
  PluginsCreateAssetUploadUrlResult,
  PluginsDeleteAssetInput,
  PluginsDeleteAssetResult,
  PluginsGetAssetUrlInput,
  PluginsGetAssetUrlResult,
  PluginsSetStateResult,
  PluginsUpsertInput,
  type PluginDegradedEntry,
  normalizePluginAssetMimeType,
  pluginAssetExtensionForMimeType,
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

import { issuePluginAssetReadUrl } from "../assets/AssetAccess.ts";
import type * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import {
  deletePluginAssetFile,
  findPluginAsset,
  inspectPluginAssetQuota,
  issuePluginAssetUploadToken,
  removeAllPluginAssetFiles,
} from "./PluginAssetStorage.ts";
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
const RATE_BUCKET_PRUNE_THRESHOLD = 256;
const HYDRATION_CONCURRENCY = 8;
const PLUGIN_NAME_MAX_LENGTH = 64;
const PLUGIN_DESCRIPTION_MAX_LENGTH = 256;

const decodePluginId = Schema.decodeUnknownSync(PluginId);
const decodePluginAssetId = Schema.decodeUnknownSync(PluginAssetId);
const decodePluginBundleJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginBundle));
const decodePluginStateJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginStateRecord));
const decodePluginCatalogJson = Schema.decodeUnknownSync(Schema.fromJsonString(PluginCatalogFile));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function compareIsoStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeErrorMessage(raw: string): string {
  // Strip ASCII control characters except tab/newline so untrusted plugin output stays safe in UI/MCP.
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  if (
    cleaned.length * 3 <= PLUGIN_ERROR_MAX_BYTES ||
    (cleaned.length <= PLUGIN_ERROR_MAX_BYTES &&
      pluginUtf8ByteLength(cleaned) <= PLUGIN_ERROR_MAX_BYTES)
  ) {
    return cleaned;
  }
  const limit = PLUGIN_ERROR_MAX_BYTES - 3;
  let bytes = 0;
  let end = 0;
  while (end < cleaned.length) {
    const code = cleaned.charCodeAt(end);
    let cpLen = 1;
    let cpBytes: number;
    if (code <= 0x7f) {
      cpBytes = 1;
    } else if (code <= 0x7ff) {
      cpBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = end + 1 < cleaned.length ? cleaned.charCodeAt(end + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cpLen = 2;
        cpBytes = 4;
      } else {
        cpBytes = 3;
      }
    } else {
      cpBytes = 3;
    }
    if (bytes + cpBytes > limit) break;
    bytes += cpBytes;
    end += cpLen;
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
  let timestamps = buckets.get(key);
  if (timestamps === undefined) {
    if (buckets.size >= RATE_BUCKET_PRUNE_THRESHOLD) {
      for (const [bucketKey, entries] of buckets) {
        if (entries.length === 0 || entries[entries.length - 1]! <= cutoff) {
          buckets.delete(bucketKey);
        }
      }
    }
    timestamps = [nowMs];
    buckets.set(key, timestamps);
    return true;
  }
  let drop = 0;
  while (drop < timestamps.length && timestamps[drop]! <= cutoff) {
    drop += 1;
  }
  if (drop > 0) {
    timestamps.splice(0, drop);
  }
  if (timestamps.length >= maxCount) {
    return false;
  }
  timestamps.push(nowMs);
  return true;
}

function deleteBucketsByPrefix(buckets: Map<string, number[]>, prefix: string): void {
  for (const key of buckets.keys()) {
    if (key.startsWith(prefix)) {
      buckets.delete(key);
    }
  }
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
    readonly readSummary: (
      pluginId: PluginId,
    ) => Effect.Effect<PluginSummary, PluginOperationError>;
    readonly readState: (
      pluginId: PluginId,
    ) => Effect.Effect<PluginStateRecord, PluginOperationError>;
    readonly upsert: {
      (input: PluginsUpsertInput): Effect.Effect<PluginSummary, PluginOperationError>;
      <E, R>(
        input: PluginsUpsertInput,
        guard: PluginMutationGuard<E, R>,
      ): Effect.Effect<PluginSummary, PluginOperationError | E, R>;
    };
    readonly delete: {
      (pluginId: PluginId): Effect.Effect<{ readonly deleted: boolean }, PluginOperationError>;
      <E, R>(
        pluginId: PluginId,
        guard: PluginMutationGuard<E, R>,
      ): Effect.Effect<{ readonly deleted: boolean }, PluginOperationError | E, R>;
    };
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
    readonly createAssetUploadUrl: (
      input: PluginsCreateAssetUploadUrlInput,
    ) => Effect.Effect<
      PluginsCreateAssetUploadUrlResult,
      PluginOperationError,
      AssetSigner.AssetSigner
    >;
    readonly getAsset: (
      input: PluginsGetAssetUrlInput,
    ) => Effect.Effect<PluginsGetAssetUrlResult, PluginOperationError, AssetSigner.AssetSigner>;
    readonly deleteAsset: (
      input: PluginsDeleteAssetInput,
    ) => Effect.Effect<PluginsDeleteAssetResult, PluginOperationError>;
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
  let cachedSnapshot: PluginCatalogSnapshot | null = null;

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

  const validatePluginAssetId = (
    rawId: string,
  ): Effect.Effect<PluginAssetId, PluginOperationError> =>
    Effect.try({
      try: () => decodePluginAssetId(rawId),
      catch: () =>
        new PluginOperationError({
          code: "invalid_input",
          message: `Invalid plugin asset id '${rawId}'. Expected lowercase alphanumeric slug.`,
        }),
    });

  const provideStorageDeps = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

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
    if (cachedSnapshot !== null) {
      return cachedSnapshot;
    }
    const plugins: Array<PluginSummary> = [];
    for (const bundle of bundles.values()) {
      plugins.push(summaryFor(bundle));
    }
    plugins.sort((a, b) => compareIsoStrings(a.manifest.createdAt, b.manifest.createdAt));
    const degraded = Array.from(degradedEntries.values());
    cachedSnapshot = {
      plugins,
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

  const persistCatalogRaw = () =>
    catalogCorrupt
      ? Effect.void
      : writeAtomically(catalogPath, `${encodeUnknownJson(catalogState)}\n`);

  const persistBundleRaw = (bundle: PluginBundle) =>
    writeAtomically(bundleFilePath(bundle.manifest.id), `${encodeUnknownJson(bundle)}\n`);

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

  const persistStateJsonRaw = (pluginId: PluginId, contents: string) =>
    writeAtomically(stateFilePath(pluginId), contents);

  const persistStateJson = Effect.fn("PluginService.persistState")(function* (
    pluginId: PluginId,
    contents: string,
  ) {
    yield* persistStateJsonRaw(pluginId, contents).pipe(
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
    yield* persistStateJsonRaw(manifest.id, `${encodeUnknownJson(stateRecord)}\n`);
    bundles.set(manifest.id, bundle);
    states.set(manifest.id, stateRecord);
    lastErrors.delete(manifest.id);
    degradedEntries.delete(`bundles/p-${manifest.id}.json`);
    degradedEntries.delete(`state/p-${manifest.id}.json`);
    cachedSnapshot = null;
    return bundle;
  });

  // Startup hydration: validate files concurrently, keep corrupt files untouched, and seed Pomodoro once.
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

  const readDirOrEmpty = (dir: string) =>
    fs.readDirectory(dir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([] as string[]),
      ),
    );
  const [bundleFiles, stateFiles] = yield* Effect.all([
    readDirOrEmpty(bundlesDir),
    readDirOrEmpty(stateDir),
  ]);

  yield* Effect.forEach(
    bundleFiles,
    (entry) =>
      Effect.gen(function* () {
        const match = BUNDLE_FILE_PATTERN.exec(entry);
        if (!match) {
          degradedEntries.set(`bundles/${entry}`, {
            fileName: `bundles/${entry}`,
            reason: "Unexpected file name in plugin bundles directory.",
          });
          return;
        }
        const filePluginId = match[1]!;
        const raw = yield* fs.readFileString(path.join(bundlesDir, entry)).pipe(Effect.result);
        if (raw._tag === "Failure") {
          degradedEntries.set(`bundles/${entry}`, {
            fileName: `bundles/${entry}`,
            reason: "Could not read plugin bundle file.",
          });
          return;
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
          return;
        }
        bundles.set(decoded.success.manifest.id, decoded.success);
      }),
    { concurrency: HYDRATION_CONCURRENCY, discard: true },
  );

  yield* Effect.forEach(
    stateFiles,
    (entry) =>
      Effect.gen(function* () {
        const match = BUNDLE_FILE_PATTERN.exec(entry);
        if (!match) {
          degradedEntries.set(`state/${entry}`, {
            fileName: `state/${entry}`,
            reason: "Unexpected file name in plugin state directory.",
          });
          return;
        }
        const filePluginId = decodePluginId(match[1]!);
        const raw = yield* fs.readFileString(path.join(stateDir, entry)).pipe(Effect.result);
        if (raw._tag === "Failure") {
          degradedEntries.set(`state/${entry}`, {
            fileName: `state/${entry}`,
            reason: "Could not read plugin state file.",
          });
          return;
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
          return;
        }
        const bundle = bundles.get(filePluginId);
        if (bundle && decoded.success.installationId === bundle.manifest.installationId) {
          states.set(filePluginId, decoded.success);
        }
      }),
    { concurrency: HYDRATION_CONCURRENCY, discard: true },
  );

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
          Stream.fromSubscription(subscription).pipe(Stream.map(snapshotSync)),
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

  const readSummary: PluginService["Service"]["readSummary"] = Effect.fn(
    "PluginService.readSummary",
  )(function* (rawId) {
    const pluginId = yield* validatePluginId(rawId);
    const bundle = bundles.get(pluginId);
    if (!bundle) {
      return yield* new PluginOperationError({
        code: "not_found",
        message: `Plugin '${pluginId}' was not found.`,
      });
    }
    return summaryFor(bundle);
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

  const upsertImpl = Effect.fn("PluginService.upsert")(function* <E, R>(
    input: PluginsUpsertInput,
    guard: PluginMutationGuard<E, R>,
  ) {
    const pluginId = yield* validatePluginId(input.id);
    if (input.name !== undefined) {
      const trimmedName = input.name.trim();
      if (trimmedName.length === 0 || trimmedName.length > PLUGIN_NAME_MAX_LENGTH) {
        return yield* new PluginOperationError({
          code: "invalid_input",
          message: `Plugin name must be 1-${PLUGIN_NAME_MAX_LENGTH} characters.`,
        });
      }
    }
    if (
      input.description !== undefined &&
      input.description.length > PLUGIN_DESCRIPTION_MAX_LENGTH
    ) {
      return yield* new PluginOperationError({
        code: "invalid_input",
        message: `Plugin description exceeds ${PLUGIN_DESCRIPTION_MAX_LENGTH} characters.`,
      });
    }
    if (input.html !== undefined && pluginUtf8ByteLength(input.html) > PLUGIN_HTML_MAX_BYTES) {
      return yield* new PluginOperationError({
        code: "invalid_input",
        message: `Plugin HTML exceeds ${PLUGIN_HTML_MAX_BYTES} bytes.`,
      });
    }
    return yield* catalogLock.withPermits(1)(
      getPluginLock(pluginId).withPermits(1)(
        Effect.gen(function* () {
          if (guard?.beforeCommit) {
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
          if (!existing) {
            const installationId = yield* random.uuidV4();
            const manifest: PluginManifest = {
              id: pluginId,
              installationId,
              name: input.name?.trim() ?? pluginId,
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
            const nextState: PluginStateRecord = {
              installationId,
              revision: 0,
              state: {},
            };
            yield* persistBundle(nextBundle);
            yield* persistStateJson(pluginId, `${encodeUnknownJson(nextState)}\n`);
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
              name: input.name?.trim() ?? existing.manifest.name,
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

  const upsert: PluginService["Service"]["upsert"] = (<E = never, R = never>(
    input: PluginsUpsertInput,
    guard?: PluginMutationGuard<E, R>,
  ) => upsertImpl(input, guard ?? {})) as PluginService["Service"]["upsert"];

  const removeImpl = Effect.fn("PluginService.delete")(function* <E, R>(
    rawId: PluginId,
    guard: PluginMutationGuard<E, R>,
  ) {
    const pluginId = yield* validatePluginId(rawId);
    return yield* catalogLock.withPermits(1)(
      getPluginLock(pluginId).withPermits(1)(
        Effect.gen(function* () {
          if (guard?.beforeCommit) {
            yield* guard.beforeCommit;
          }
          const existed = bundles.has(pluginId);
          yield* removeFileIfPresent(bundleFilePath(pluginId));
          yield* removeFileIfPresent(stateFilePath(pluginId));
          yield* provideStorageDeps(removeAllPluginAssetFiles(pluginId)).pipe(
            Effect.mapError(
              () =>
                new PluginOperationError({
                  code: "storage_error",
                  message: `Failed to remove plugin assets for '${pluginId}'.`,
                }),
            ),
          );
          bundles.delete(pluginId);
          states.delete(pluginId);
          lastErrors.delete(pluginId);
          pluginLocks.delete(pluginId);
          deleteBucketsByPrefix(stateWriteBuckets, `${pluginId}:`);
          deleteBucketsByPrefix(errorReportBuckets, `${pluginId}:`);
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

  const remove: PluginService["Service"]["delete"] = (<E = never, R = never>(
    rawId: PluginId,
    guard?: PluginMutationGuard<E, R>,
  ) => removeImpl(rawId, guard ?? {})) as PluginService["Service"]["delete"];

  const setState: PluginService["Service"]["setState"] = Effect.fn("PluginService.setState")(
    function* (input) {
      const pluginId = yield* validatePluginId(input.pluginId);
      const encodedState = yield* encodeUnknownJsonEffect(input.state).pipe(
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
          // Reuse already-serialized state JSON so large state blobs are not stringified twice.
          const persistedJson = `{"installationId":${encodeUnknownJson(nextRecord.installationId)},"revision":${nextRevision},"state":${encodedState}}\n`;
          yield* persistStateJson(pluginId, persistedJson);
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

  const createAssetUploadUrl: PluginService["Service"]["createAssetUploadUrl"] = Effect.fn(
    "PluginService.createAssetUploadUrl",
  )(function* (input) {
    const pluginId = yield* validatePluginId(input.pluginId);
    const mimeType = normalizePluginAssetMimeType(input.mimeType);
    const extension = mimeType === null ? null : pluginAssetExtensionForMimeType(mimeType);
    if (mimeType === null || extension === null) {
      return yield* new PluginOperationError({
        code: "invalid_input",
        message: `Unsupported plugin asset MIME type '${input.mimeType}'.`,
      });
    }
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 1) {
      return yield* new PluginOperationError({
        code: "invalid_input",
        message: "Plugin asset size must be a positive integer.",
      });
    }
    if (input.sizeBytes > PLUGIN_ASSET_MAX_BYTES) {
      return yield* new PluginOperationError({
        code: "limit_exceeded",
        message: `Plugin asset exceeds ${PLUGIN_ASSET_MAX_BYTES} bytes.`,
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

        const quota = yield* provideStorageDeps(inspectPluginAssetQuota(pluginId)).pipe(
          Effect.mapError(
            () =>
              new PluginOperationError({
                code: "storage_error",
                message: `Failed to inspect plugin asset storage for '${pluginId}'.`,
              }),
          ),
        );
        if (quota.count >= PLUGIN_ASSETS_MAX_COUNT) {
          return yield* new PluginOperationError({
            code: "limit_exceeded",
            message: `Maximum of ${PLUGIN_ASSETS_MAX_COUNT} assets reached for plugin '${pluginId}'.`,
          });
        }
        if (quota.totalBytes + input.sizeBytes > PLUGIN_ASSETS_MAX_TOTAL_BYTES) {
          return yield* new PluginOperationError({
            code: "limit_exceeded",
            message: `Plugin '${pluginId}' assets would exceed ${PLUGIN_ASSETS_MAX_TOTAL_BYTES} bytes.`,
          });
        }

        const assetId = PluginAssetId.make((yield* random.uuidV4()).toLowerCase());
        const upload = yield* issuePluginAssetUploadToken({
          pluginId,
          installationId: bundle.manifest.installationId,
          assetId,
          extension,
          mimeType,
          sizeBytes: input.sizeBytes,
        }).pipe(
          Effect.mapError(
            () =>
              new PluginOperationError({
                code: "storage_error",
                message: `Failed to sign plugin asset upload URL for '${pluginId}'.`,
              }),
          ),
        );
        const read = yield* issuePluginAssetReadUrl({
          pluginId,
          assetId,
          extension,
          mimeType,
          ttlMs: PLUGIN_ASSET_READ_URL_TTL_MS,
        }).pipe(
          Effect.mapError(
            () =>
              new PluginOperationError({
                code: "storage_error",
                message: `Failed to sign plugin asset read URL for '${pluginId}'.`,
              }),
          ),
        );

        return {
          assetId,
          uploadRelativeUrl: upload.relativeUrl,
          readRelativeUrl: read.relativeUrl,
          mimeType,
          sizeBytes: input.sizeBytes,
          uploadExpiresAt: upload.expiresAt,
          readExpiresAt: read.expiresAt,
        };
      }),
    );
  });

  const getAsset: PluginService["Service"]["getAsset"] = Effect.fn("PluginService.getAsset")(
    function* (input) {
      const pluginId = yield* validatePluginId(input.pluginId);
      const assetId = yield* validatePluginAssetId(input.assetId);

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

          const found = yield* provideStorageDeps(findPluginAsset(pluginId, assetId)).pipe(
            Effect.mapError(
              () =>
                new PluginOperationError({
                  code: "storage_error",
                  message: `Failed to inspect plugin asset '${assetId}'.`,
                }),
            ),
          );
          if (found === null) {
            return yield* new PluginOperationError({
              code: "not_found",
              message: `Plugin asset '${assetId}' was not found.`,
            });
          }

          const read = yield* issuePluginAssetReadUrl({
            pluginId,
            assetId: found.assetId,
            extension: found.extension,
            mimeType: found.mimeType,
            ttlMs: PLUGIN_ASSET_READ_URL_TTL_MS,
          }).pipe(
            Effect.mapError(
              () =>
                new PluginOperationError({
                  code: "storage_error",
                  message: `Failed to sign plugin asset read URL for '${assetId}'.`,
                }),
            ),
          );

          return {
            assetId: found.assetId,
            relativeUrl: read.relativeUrl,
            mimeType: found.mimeType,
            sizeBytes: found.sizeBytes,
            expiresAt: read.expiresAt,
          };
        }),
      );
    },
  );

  const deleteAsset: PluginService["Service"]["deleteAsset"] = Effect.fn(
    "PluginService.deleteAsset",
  )(function* (input) {
    const pluginId = yield* validatePluginId(input.pluginId);
    const assetId = yield* validatePluginAssetId(input.assetId);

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

        const deleted = yield* provideStorageDeps(deletePluginAssetFile(pluginId, assetId)).pipe(
          Effect.mapError(
            () =>
              new PluginOperationError({
                code: "storage_error",
                message: `Failed to delete plugin asset '${assetId}'.`,
              }),
          ),
        );
        return { deleted };
      }),
    );
  });

  return PluginService.of({
    list,
    subscribe,
    read,
    readSummary,
    readState,
    upsert,
    delete: remove,
    setState,
    reportError,
    createAssetUploadUrl,
    getAsset,
    deleteAsset,
  });
});

export const layer = Layer.effect(PluginService, make);
