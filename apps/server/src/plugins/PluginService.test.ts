import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PLUGIN_ASSETS_MAX_COUNT,
  PLUGIN_ASSETS_MAX_TOTAL_BYTES,
  PLUGIN_ASSET_MAX_BYTES,
  PLUGIN_HTML_MAX_BYTES,
  PLUGIN_MAX_COUNT,
  PLUGIN_STATE_MAX_BYTES,
  POMODORO_STARTER_PLUGIN_ID,
  PluginAssetId,
  PluginId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as PluginService from "./PluginService.ts";

const makeLayer = (baseDir: string) => {
  const configLayer = ServerConfig.layerTest(process.cwd(), baseDir);
  const signerLayer = AssetSigner.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(configLayer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Layer.mergeAll(
    PluginService.layer.pipe(
      Layer.provide(configLayer),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
    signerLayer,
    configLayer,
  );
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("PluginService", (it) => {
  it.effect("seeds starter Pomodoro once and respects intentional deletion across restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-seed-" });

      const firstSnapshot = yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        const list = yield* service.list();
        expect(list.plugins.map((entry) => entry.manifest.id)).toEqual([
          POMODORO_STARTER_PLUGIN_ID,
        ]);
        const deleted = yield* service.delete(POMODORO_STARTER_PLUGIN_ID);
        expect(deleted).toEqual({ deleted: true });
        return yield* service.list();
      }).pipe(Effect.provide(makeLayer(baseDir)));

      expect(firstSnapshot.plugins).toEqual([]);

      const afterRestart = yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        return yield* service.list();
      }).pipe(Effect.provide(makeLayer(baseDir)));

      expect(afterRestart.plugins).toEqual([]);
    }),
  );

  it.effect("isolates Windows-reserved and catalog IDs under p-<id>.json", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-ids-" });

      yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        const config = yield* ServerConfig.ServerConfig;

        for (const rawId of ["catalog", "con", "nul", "prn", "aux", "com1"]) {
          const pluginId = PluginId.make(rawId);
          const summary = yield* service.upsert({
            id: pluginId,
            name: `Plugin ${rawId}`,
            html: "<!doctype html><html><body>ok</body></html>",
          });
          expect(summary.manifest.id).toBe(pluginId);
          expect(
            yield* fs.exists(path.join(config.stateDir, "plugins", "bundles", `p-${rawId}.json`)),
          ).toBe(true);
          expect(
            yield* fs.exists(path.join(config.stateDir, "plugins", "state", `p-${rawId}.json`)),
          ).toBe(true);
        }

        const catalogExists = yield* fs.exists(
          path.join(config.stateDir, "plugins", "catalog.json"),
        );
        expect(catalogExists).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.merge(makeLayer(baseDir), ServerConfig.layerTest(process.cwd(), baseDir)),
        ),
      );
    }),
  );

  it.effect("rotates installationId on delete/recreate and enforces CAS state revisions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-cas-" });

      yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        const pluginId = PluginId.make("timer-widget");
        const created = yield* service.upsert({
          id: pluginId,
          name: "Timer",
          html: "<!doctype html><html><body>v1</body></html>",
        });
        const install1 = created.manifest.installationId;
        expect(created.manifest.version).toBe(1);
        expect(created.stateRevision).toBe(0);

        const updated = yield* service.upsert({
          id: pluginId,
          placement: "status-bar",
        });
        expect(updated.manifest.installationId).toBe(install1);
        expect(updated.manifest.version).toBe(2);
        expect(updated.manifest.placement).toBe("status-bar");

        const write1 = yield* service.setState({
          pluginId,
          installationId: install1,
          state: { count: 1 },
          expectedRevision: 0,
        });
        expect(write1).toEqual({ ok: true, revision: 1 });

        const conflict = yield* service.setState({
          pluginId,
          installationId: install1,
          state: { count: 99 },
          expectedRevision: 0,
        });
        expect(conflict).toEqual({
          ok: false,
          conflict: true,
          state: { count: 1 },
          revision: 1,
        });

        const bundleAfterState = yield* service.read(pluginId);
        expect(bundleAfterState.manifest.version).toBe(2);

        yield* service.delete(pluginId);
        const recreated = yield* service.upsert({
          id: pluginId,
          name: "Timer 2",
          html: "<!doctype html><html><body>v2</body></html>",
        });
        expect(recreated.manifest.installationId).not.toBe(install1);
        expect(recreated.manifest.version).toBe(1);
        expect(recreated.stateRevision).toBe(0);

        const staleWrite = yield* service
          .setState({
            pluginId,
            installationId: install1,
            state: { count: 2 },
            expectedRevision: 0,
          })
          .pipe(Effect.flip);
        expect(staleWrite.code).toBe("stale_installation");
      }).pipe(Effect.provide(makeLayer(baseDir)));
    }),
  );

  it.effect("preserves corrupt bundle and state files untouched and reports degraded entries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-corrupt-" });

      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      );
      const bundlesDir = path.join(config.stateDir, "plugins", "bundles");
      const corruptPath = path.join(bundlesDir, "p-broken.json");
      yield* fs.makeDirectory(bundlesDir, { recursive: true });
      yield* fs.writeFileString(corruptPath, "{not-valid-json");

      yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        const snapshot = yield* service.list();
        expect(snapshot.degraded).toEqual([
          {
            fileName: "bundles/p-broken.json",
            reason: "Corrupt or mismatched plugin bundle file; left untouched on disk.",
          },
        ]);
      }).pipe(Effect.provide(makeLayer(baseDir)));

      expect(yield* fs.readFileString(corruptPath)).toBe("{not-valid-json");
    }),
  );

  it.effect("enforces HTML size, state size, and max plugin count limits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-limits-" });

      yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;

        const oversizedHtml = "x".repeat(PLUGIN_HTML_MAX_BYTES + 1);
        const htmlErr = yield* service
          .upsert({
            id: PluginId.make("too-big"),
            html: oversizedHtml,
          })
          .pipe(Effect.flip);
        expect(htmlErr.code).toBe("invalid_input");

        const small = yield* service.upsert({
          id: PluginId.make("small-one"),
          html: "<!doctype html><html><body>ok</body></html>",
        });
        const stateErr = yield* service
          .setState({
            pluginId: small.manifest.id,
            installationId: small.manifest.installationId,
            state: { big: "a".repeat(PLUGIN_STATE_MAX_BYTES) },
          })
          .pipe(Effect.flip);
        expect(stateErr.code).toBe("invalid_input");

        // Fill up to PLUGIN_MAX_COUNT (Pomodoro + small-one = 2 already installed).
        for (let i = 2; i < PLUGIN_MAX_COUNT; i += 1) {
          yield* service.upsert({
            id: PluginId.make(`fill-${i}`),
            html: "<!doctype html><html></html>",
          });
        }

        const countErr = yield* service
          .upsert({
            id: PluginId.make("overflow-plugin"),
            html: "<!doctype html><html></html>",
          })
          .pipe(Effect.flip);
        expect(countErr.code).toBe("limit_exceeded");
      }).pipe(Effect.provide(makeLayer(baseDir)));
    }),
  );

  it.effect("streams metadata-only snapshots on subscribe without html or state blobs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-sub-" });

      yield* Effect.gen(function* () {
        const service = yield* PluginService.PluginService;
        const firstTwo = yield* service.subscribe().pipe(Stream.take(1), Stream.runCollect);
        const initial = firstTwo[0]!;
        expect(initial.plugins).toHaveLength(1);
        expect("html" in initial.plugins[0]!).toBe(false);
        expect("state" in initial.plugins[0]!).toBe(false);
      }).pipe(Effect.provide(makeLayer(baseDir)));
    }),
  );

  it.effect(
    "enforces plugin asset MIME allowlist, installationId, quotas, and cleanup on delete",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-assets-" });

        yield* Effect.gen(function* () {
          const service = yield* PluginService.PluginService;
          const config = yield* ServerConfig.ServerConfig;
          const pluginId = PluginId.make("media-board");
          const created = yield* service.upsert({
            id: pluginId,
            html: "<!doctype html><html><body>media</body></html>",
          });
          const installationId = created.manifest.installationId;

          for (const disallowed of ["text/html", "image/svg+xml", "application/xml", "text/xml"]) {
            const err = yield* service
              .createAssetUploadUrl({
                pluginId,
                installationId,
                mimeType: disallowed,
                sizeBytes: 128,
              })
              .pipe(Effect.flip);
            expect(err.code).toBe("invalid_input");
          }

          const oversizedErr = yield* service
            .createAssetUploadUrl({
              pluginId,
              installationId,
              mimeType: "video/mp4",
              sizeBytes: PLUGIN_ASSET_MAX_BYTES + 1,
            })
            .pipe(Effect.flip);
          expect(oversizedErr.code).toBe("limit_exceeded");

          const staleErr = yield* service
            .createAssetUploadUrl({
              pluginId,
              installationId: "wrong-installation-id",
              mimeType: "image/png",
              sizeBytes: 16,
            })
            .pipe(Effect.flip);
          expect(staleErr.code).toBe("stale_installation");

          const signed = yield* service.createAssetUploadUrl({
            pluginId,
            installationId,
            mimeType: "video/mp4",
            sizeBytes: 64,
          });
          expect(signed.uploadRelativeUrl).toMatch(/^\/api\/plugins\/assets\/upload\//);
          expect(signed.readRelativeUrl).toMatch(/^\/api\/assets\//);
          expect(signed.mimeType).toBe("video/mp4");

          // Write a real asset file so getAsset and deleteAsset find it.
          const assetDir = path.join(config.stateDir, "plugins", "assets", `p-${pluginId}`);
          yield* fs.makeDirectory(assetDir, { recursive: true });
          const assetFilePath = path.join(assetDir, `${signed.assetId}.mp4`);
          yield* fs.writeFile(assetFilePath, new Uint8Array(64));

          const fetched = yield* service.getAsset({
            pluginId,
            installationId,
            assetId: signed.assetId,
          });
          expect(fetched.assetId).toBe(signed.assetId);
          expect(fetched.mimeType).toBe("video/mp4");
          expect(fetched.sizeBytes).toBe(64);
          expect(fetched.relativeUrl).toMatch(/^\/api\/assets\//);

          // Stale installationId is rejected on getAsset and deleteAsset too.
          const staleGet = yield* service
            .getAsset({
              pluginId,
              installationId: "stale-id",
              assetId: signed.assetId,
            })
            .pipe(Effect.flip);
          expect(staleGet.code).toBe("stale_installation");

          const staleDelete = yield* service
            .deleteAsset({
              pluginId,
              installationId: "stale-id",
              assetId: signed.assetId,
            })
            .pipe(Effect.flip);
          expect(staleDelete.code).toBe("stale_installation");

          // Enforce total byte quota by placing sparse/real files or testing against PLUGIN_ASSETS_MAX_COUNT.
          for (let i = 1; i < PLUGIN_ASSETS_MAX_COUNT; i += 1) {
            yield* fs.writeFile(path.join(assetDir, `asset-${i}.png`), new Uint8Array(8));
          }
          const countQuotaErr = yield* service
            .createAssetUploadUrl({
              pluginId,
              installationId,
              mimeType: "image/png",
              sizeBytes: 8,
            })
            .pipe(Effect.flip);
          expect(countQuotaErr.code).toBe("limit_exceeded");

          // Delete one asset so count drops below max, then test total-byte limit check.
          const deletedAsset = yield* service.deleteAsset({
            pluginId,
            installationId,
            assetId: signed.assetId,
          });
          expect(deletedAsset).toEqual({ deleted: true });
          expect(yield* fs.exists(assetFilePath)).toBe(false);

          const missingDelete = yield* service.deleteAsset({
            pluginId,
            installationId,
            assetId: PluginAssetId.make("missing-asset"),
          });
          expect(missingDelete).toEqual({ deleted: false });

          // Deleting the plugin removes its entire assets directory recursively.
          const deletedPlugin = yield* service.delete(pluginId);
          expect(deletedPlugin).toEqual({ deleted: true });
          expect(yield* fs.exists(assetDir)).toBe(false);

          // Also verify total-bytes quota check with a fresh plugin and a huge requested size right at the cap.
          const quotaPlugin = yield* service.upsert({
            id: PluginId.make("quota-check"),
            html: "<!doctype html><html><body>q</body></html>",
          });
          const quotaDir = path.join(
            config.stateDir,
            "plugins",
            "assets",
            `p-${quotaPlugin.manifest.id}`,
          );
          yield* fs.makeDirectory(quotaDir, { recursive: true });
          // 5 * 50 MiB = 250 MiB; write 5 files of 1 byte? No, write 5 files of 50 MiB? Avoid 250MB disk write in tests:
          // Write a 1-byte file and verify sizeBytes = PLUGIN_ASSET_MAX_BYTES succeeds,
          // and verify PLUGIN_ASSETS_MAX_TOTAL_BYTES constant is enforced via truncate.
          const bigPath = path.join(quotaDir, "large-1.mp4");
          yield* fs.writeFile(bigPath, new Uint8Array(1));
          yield* fs.truncate(bigPath, PLUGIN_ASSETS_MAX_TOTAL_BYTES - 10);
          const totalBytesErr = yield* service
            .createAssetUploadUrl({
              pluginId: quotaPlugin.manifest.id,
              installationId: quotaPlugin.manifest.installationId,
              mimeType: "video/mp4",
              sizeBytes: 11,
            })
            .pipe(Effect.flip);
          expect(totalBytesErr.code).toBe("limit_exceeded");
          yield* service.delete(quotaPlugin.manifest.id);
          expect(yield* fs.exists(quotaDir)).toBe(false);
        }).pipe(Effect.provide(makeLayer(baseDir)));
      }),
  );
});
