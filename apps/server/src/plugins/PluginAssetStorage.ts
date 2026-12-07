import {
  PLUGIN_ASSETS_MAX_COUNT,
  PLUGIN_ASSETS_MAX_TOTAL_BYTES,
  PLUGIN_ASSET_MAX_BYTES,
  PLUGIN_ASSET_MIME_EXTENSIONS,
  PLUGIN_ASSET_UPLOAD_URL_TTL_MS,
  PluginAssetId,
  PluginId,
  normalizePluginAssetMimeType,
  pluginAssetExtensionForMimeType,
  pluginAssetMimeTypeForExtension,
  type PluginAssetMimeType,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerConfig from "../config.ts";

export const PLUGIN_ASSET_UPLOAD_ROUTE_PREFIX = "/api/plugins/assets/upload";

const PLUGIN_ASSET_SAFE_EXTENSION_PATTERN = /^\.[a-z0-9]{1,8}$/;
const PLUGIN_ASSET_FILENAME_PATTERN = /^([a-z0-9][a-z0-9-]{0,62})(\.[a-z0-9]{1,8})$/;
const PLUGIN_ASSET_EXTENSIONS = Object.values(PLUGIN_ASSET_MIME_EXTENSIONS);

const PluginAssetUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("plugin-asset-upload"),
  pluginId: PluginId,
  installationId: Schema.String,
  assetId: PluginAssetId,
  extension: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type PluginAssetUploadClaims = typeof PluginAssetUploadClaims.Type;

const pluginAssetUploadClaimsJson = Schema.fromJsonString(PluginAssetUploadClaims);
const decodePluginAssetUploadClaims = Schema.decodeUnknownOption(pluginAssetUploadClaimsJson);
const encodePluginAssetUploadClaims = Schema.encodeSync(pluginAssetUploadClaimsJson);

function decodeUploadClaims(encodedPayload: string): PluginAssetUploadClaims | null {
  try {
    return Option.getOrNull(decodePluginAssetUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export function pluginAssetsDirectory(
  path: Path.Path,
  stateDir: string,
  pluginId: PluginId,
): string {
  return path.resolve(stateDir, "plugins", "assets", `p-${pluginId}`);
}

export function resolvePluginAssetFilePath(
  path: Path.Path,
  stateDir: string,
  pluginId: PluginId,
  assetId: PluginAssetId,
  extension: string,
): string | null {
  if (!PLUGIN_ASSET_SAFE_EXTENSION_PATTERN.test(extension)) {
    return null;
  }
  const dir = pluginAssetsDirectory(path, stateDir, pluginId);
  const filePath = path.resolve(dir, `${assetId}${extension}`);
  const relative = path.relative(dir, filePath);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    return null;
  }
  return filePath;
}

export interface StoredPluginAssetEntry {
  readonly assetId: PluginAssetId;
  readonly extension: string;
  readonly mimeType: PluginAssetMimeType;
  readonly sizeBytes: number;
  readonly filePath: string;
}

export const inspectPluginAssetQuota = Effect.fn("PluginAssetStorage.inspectQuota")(function* (
  pluginId: PluginId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = pluginAssetsDirectory(path, config.stateDir, pluginId);
  const entries = yield* fs.readDirectory(dir).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([] as Array<string>),
    ),
  );
  let count = 0;
  let totalBytes = 0;
  for (const entry of entries) {
    const match = PLUGIN_ASSET_FILENAME_PATTERN.exec(entry);
    if (!match) continue;
    const extension = match[2]!;
    if (pluginAssetMimeTypeForExtension(extension) === null) continue;
    const info = yield* fs.stat(path.join(dir, entry)).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isNone(info) || info.value.type !== "File") continue;
    count += 1;
    totalBytes += Number(info.value.size);
  }
  return { count, totalBytes };
});

export const findPluginAsset = Effect.fn("PluginAssetStorage.find")(function* (
  pluginId: PluginId,
  assetId: PluginAssetId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const extension of PLUGIN_ASSET_EXTENSIONS) {
    const filePath = resolvePluginAssetFilePath(
      path,
      config.stateDir,
      pluginId,
      assetId,
      extension,
    );
    if (filePath === null) continue;
    const info = yield* fs.stat(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );
    if (Option.isSome(info) && info.value.type === "File") {
      const mimeType = pluginAssetMimeTypeForExtension(extension);
      if (mimeType !== null) {
        const entry: StoredPluginAssetEntry = {
          assetId,
          extension,
          mimeType,
          sizeBytes: Number(info.value.size),
          filePath,
        };
        return entry;
      }
    }
  }
  return null;
});

export const deletePluginAssetFile = Effect.fn("PluginAssetStorage.deleteFile")(function* (
  pluginId: PluginId,
  assetId: PluginAssetId,
) {
  const found = yield* findPluginAsset(pluginId, assetId);
  if (found === null) {
    return false;
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.remove(found.filePath).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
});

export const removeAllPluginAssetFiles = Effect.fn("PluginAssetStorage.removeAll")(function* (
  pluginId: PluginId,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = pluginAssetsDirectory(path, config.stateDir, pluginId);
  yield* fs.remove(dir, { recursive: true, force: true }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.void,
    ),
  );
});

export const issuePluginAssetUploadToken = Effect.fn("PluginAssetStorage.issueUploadToken")(
  function* (input: {
    readonly pluginId: PluginId;
    readonly installationId: string;
    readonly assetId: PluginAssetId;
    readonly extension: string;
    readonly mimeType: PluginAssetMimeType;
    readonly sizeBytes: number;
  }) {
    const expiresAt = (yield* Clock.currentTimeMillis) + PLUGIN_ASSET_UPLOAD_URL_TTL_MS;
    const encodedPayload = base64UrlEncode(
      encodePluginAssetUploadClaims({
        version: 1,
        kind: "plugin-asset-upload",
        pluginId: input.pluginId,
        installationId: input.installationId,
        assetId: input.assetId,
        extension: input.extension,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        expiresAt,
      }),
    );
    const signer = yield* AssetSigner.AssetSigner;
    const signature = yield* signer.sign(encodedPayload);
    return {
      relativeUrl: `${PLUGIN_ASSET_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
      expiresAt,
    };
  },
);

export const validatePluginAssetUploadToken = Effect.fn("PluginAssetStorage.validateUploadToken")(
  function* (token: string) {
    const [encodedPayload, signature, unexpectedSegment] = token.split(".");
    if (!encodedPayload || !signature || unexpectedSegment) {
      return null;
    }

    const signer = yield* AssetSigner.AssetSigner;
    const verified = yield* signer.verify(encodedPayload, signature).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Failed to load the plugin asset upload signing key.", { cause }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (!verified) {
      return null;
    }

    const claims = decodeUploadClaims(encodedPayload);
    if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) {
      return null;
    }

    const normalizedMime = normalizePluginAssetMimeType(claims.mimeType);
    const expectedExtension =
      normalizedMime === null ? null : pluginAssetExtensionForMimeType(normalizedMime);
    if (
      normalizedMime === null ||
      expectedExtension === null ||
      claims.extension !== expectedExtension ||
      !Number.isInteger(claims.sizeBytes) ||
      claims.sizeBytes < 1 ||
      claims.sizeBytes > PLUGIN_ASSET_MAX_BYTES
    ) {
      return null;
    }

    return claims;
  },
);

export type StorePluginAssetUploadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly detail: string };

export const storePluginAssetUpload = Effect.fn("PluginAssetStorage.storeUpload")(function* (
  claims: PluginAssetUploadClaims,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
) {
  if (body instanceof Uint8Array && body.byteLength !== claims.sizeBytes) {
    return {
      ok: false,
      status: 400,
      detail: `Body was ${body.byteLength} bytes, expected ${claims.sizeBytes}.`,
    } satisfies StorePluginAssetUploadResult;
  }

  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  const finalPath = resolvePluginAssetFilePath(
    path,
    config.stateDir,
    claims.pluginId,
    claims.assetId,
    claims.extension,
  );
  if (finalPath === null) {
    return {
      ok: false,
      status: 400,
      detail: "Invalid plugin asset path.",
    } satisfies StorePluginAssetUploadResult;
  }

  const quota = yield* inspectPluginAssetQuota(claims.pluginId).pipe(
    Effect.orElseSucceed(() => ({ count: 0, totalBytes: 0 })),
  );
  if (quota.count >= PLUGIN_ASSETS_MAX_COUNT) {
    return {
      ok: false,
      status: 413,
      detail: `Maximum of ${PLUGIN_ASSETS_MAX_COUNT} plugin assets reached.`,
    } satisfies StorePluginAssetUploadResult;
  }
  if (quota.totalBytes + claims.sizeBytes > PLUGIN_ASSETS_MAX_TOTAL_BYTES) {
    return {
      ok: false,
      status: 413,
      detail: `Plugin assets exceed ${PLUGIN_ASSETS_MAX_TOTAL_BYTES} bytes.`,
    } satisfies StorePluginAssetUploadResult;
  }

  const partId = yield* random.uuidV4();
  const partPath = `${finalPath}.${partId}.part`;
  const bodyStream = body instanceof Uint8Array ? Stream.make(body) : body;
  let receivedBytes = 0;
  let overflowed = false;

  return yield* Effect.gen(function* () {
    yield* fs.makeDirectory(path.dirname(finalPath), { recursive: true });
    yield* Stream.run(
      bodyStream.pipe(
        Stream.takeWhile((chunk) => {
          receivedBytes += chunk.byteLength;
          if (receivedBytes > claims.sizeBytes) {
            overflowed = true;
            return false;
          }
          return true;
        }),
      ),
      fs.sink(partPath),
    );
    if (overflowed || receivedBytes !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StorePluginAssetUploadResult;
    }
    yield* fs.rename(partPath, finalPath);
    return { ok: true } satisfies StorePluginAssetUploadResult;
  }).pipe(
    Effect.catch((cause) =>
      Effect.logError("Failed to persist plugin asset upload.", {
        pluginId: claims.pluginId,
        assetId: claims.assetId,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail: "Failed to persist plugin asset upload.",
        } satisfies StorePluginAssetUploadResult),
      ),
    ),
    Effect.ensuring(
      fs.remove(partPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  );
});
