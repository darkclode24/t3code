import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PLUGIN_HTML_MAX_BYTES,
  PLUGIN_MAX_COUNT,
  PLUGIN_STATE_MAX_BYTES,
  POMODORO_STARTER_PLUGIN_ID,
  PluginId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as PluginService from "./PluginService.ts";

const makeLayer = (baseDir: string) =>
  PluginService.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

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
});
