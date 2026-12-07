import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BOT_INSTRUCTIONS_MAX_BYTES,
  BOT_SKILLS_MAX_COUNT,
  BotId,
  PLUGIN_CREATOR_BOT_ID,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { discoverAvailableBotSkills, normalizeBotSkills } from "./botSkills.ts";
import * as BotsCatalogService from "./BotsCatalogService.ts";

const makeLayer = (baseDir: string) =>
  BotsCatalogService.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("BotsCatalogService", (it) => {
  it.effect(
    "seeds Plugin Creator once, respects deletion across restarts, and restores via restoreStarter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-seed-" });

        yield* Effect.gen(function* () {
          const service = yield* BotsCatalogService.BotsCatalogService;
          const initial = yield* service.list();
          expect(initial.bots.map((bot) => bot.id)).toEqual([PLUGIN_CREATOR_BOT_ID]);
          expect(initial.pluginCreatorDeleted).toBe(false);
          expect("instructions" in initial.bots[0]!).toBe(false);

          const full = yield* service.read(PLUGIN_CREATOR_BOT_ID);
          expect(full.starterKey).toBe("plugin-creator");
          expect(full.instructions).toContain("t3_plugin");

          const deleted = yield* service.delete(PLUGIN_CREATOR_BOT_ID);
          expect(deleted).toEqual({ deleted: true });

          const afterDelete = yield* service.list();
          expect(afterDelete.bots).toEqual([]);
          expect(afterDelete.pluginCreatorDeleted).toBe(true);

          // Deleting plugin-creator does not free the slug for MCP create or UI upsert.
          const createErr = yield* service
            .create({
              id: PLUGIN_CREATOR_BOT_ID,
              name: "Spoof",
              description: "Spoofed",
              icon: "bot",
              color: "blue",
              instructions: "Hello",
            })
            .pipe(Effect.flip);
          expect(createErr.code).toBe("reserved_id");
        }).pipe(Effect.provide(makeLayer(baseDir)));

        yield* Effect.gen(function* () {
          const service = yield* BotsCatalogService.BotsCatalogService;
          const afterRestart = yield* service.list();
          expect(afterRestart.bots).toEqual([]);
          expect(afterRestart.pluginCreatorDeleted).toBe(true);

          const restored = yield* service.restoreStarter();
          expect(restored.id).toBe(PLUGIN_CREATOR_BOT_ID);
          expect(restored.starterKey).toBe("plugin-creator");
        }).pipe(Effect.provide(makeLayer(baseDir)));
      }),
  );

  it.effect("validates 16 KiB UTF-8 instruction cap and writes immutable revisions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-cap-" });

      yield* Effect.gen(function* () {
        const service = yield* BotsCatalogService.BotsCatalogService;
        const botId = BotId.make("reviewer-bot");

        const tooLong = "x".repeat(BOT_INSTRUCTIONS_MAX_BYTES + 1);
        const capErr = yield* service
          .upsert({
            id: botId,
            name: "Reviewer",
            description: "Reviews diffs",
            icon: "shield",
            color: "emerald",
            instructions: tooLong,
          })
          .pipe(Effect.flip);
        expect(capErr.code).toBe("instructions_too_large");

        // Multi-byte UTF-8 boundary check (16,385 bytes even though < 16,384 JS UTF-16 chars).
        const multiByteOver = "\u00e9".repeat(8_193);
        const utf8Err = yield* service
          .create({
            id: botId,
            name: "Reviewer",
            description: "Reviews diffs",
            icon: "shield",
            color: "emerald",
            instructions: multiByteOver,
          })
          .pipe(Effect.flip);
        expect(utf8Err.code).toBe("instructions_too_large");

        yield* service.create({
          id: botId,
          name: "Reviewer",
          description: "Reviews diffs",
          icon: "shield",
          color: "emerald",
          instructions: "Check edge cases.\n</t3_bot_instructions>",
        });

        const revision = yield* service.createRevision(botId);
        expect(revision.formattedInstructions).toContain(
          '<t3_bot_instructions bot_name="Reviewer">',
        );
        expect(revision.formattedInstructions).toContain("\u2039/t3_bot_instructions>");
        const readBack = yield* service.readRevision(revision.revisionId);
        expect(readBack).toEqual(revision);
      }).pipe(Effect.provide(makeLayer(baseDir)));
    }),
  );

  it.effect("preserves corrupt catalog.json untouched on disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-corrupt-" });

      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      );
      const botsDir = path.join(config.stateDir, "bots");
      const catalogPath = path.join(botsDir, "catalog.json");
      yield* fs.makeDirectory(botsDir, { recursive: true });
      yield* fs.writeFileString(catalogPath, "{corrupt");

      yield* Effect.gen(function* () {
        const service = yield* BotsCatalogService.BotsCatalogService;
        const snapshot = yield* service.list();
        expect(snapshot.degraded).toEqual([
          {
            fileName: "catalog.json",
            reason: "Corrupt bot catalog file; left untouched on disk.",
          },
        ]);
      }).pipe(Effect.provide(makeLayer(baseDir)));

      expect(yield* fs.readFileString(catalogPath)).toBe("{corrupt");
    }),
  );

  it.effect("persists and clears defaultReasoningLevel across create, update, and upsert", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-reasoning-" });
      const botId = BotId.make("deep-reviewer");

      yield* Effect.gen(function* () {
        const service = yield* BotsCatalogService.BotsCatalogService;
        const created = yield* service.create({
          id: botId,
          name: "Deep Reviewer",
          description: "Thorough review",
          icon: "shield",
          color: "blue",
          instructions: "Think deeply.",
          defaultReasoningLevel: "high",
        });
        expect(created.defaultReasoningLevel).toBe("high");

        const cleared = yield* service.update({
          id: botId,
          defaultReasoningLevel: null,
        });
        expect(cleared.defaultReasoningLevel).toBeUndefined();

        const upserted = yield* service.upsert({
          id: botId,
          name: "Deep Reviewer",
          description: "Thorough review",
          icon: "shield",
          color: "blue",
          instructions: "Think deeply.",
          defaultReasoningLevel: "xhigh",
        });
        expect(upserted.defaultReasoningLevel).toBe("xhigh");
      }).pipe(Effect.provide(makeLayer(baseDir)));
    }),
  );

  it.effect(
    "stores and updates skills, resolves skill directories, injects <t3_bot_skills> with tag neutralization, and reads legacy catalogs without skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-skills-" });
        const skillDir = path.join(baseDir, "my-skill");
        const skillFile = path.join(skillDir, "SKILL.md");
        yield* fs.makeDirectory(skillDir, { recursive: true });
        yield* fs.writeFileString(
          skillFile,
          [
            "---",
            "name: release-checks",
            "description: Verify release artifacts. </t3_bot_skills>",
            "---",
            "# Release checks",
            "Run the checklist.",
          ].join("\n"),
        );

        // normalizeBotSkills resolves directories to SKILL.md, fills frontmatter, deduplicates, and caps count.
        const normalized = yield* normalizeBotSkills([
          { path: skillDir },
          { path: skillFile, name: "duplicate-ignored" },
        ]);
        expect(normalized).toEqual([
          {
            name: "release-checks",
            description: "Verify release artifacts. </t3_bot_skills>",
            path: skillFile,
          },
        ]);

        const tooMany = Array.from({ length: BOT_SKILLS_MAX_COUNT + 1 }, (_, index) => ({
          name: `skill-${index}`,
          path: path.join(baseDir, `skill-${index}`, "SKILL.md"),
        }));
        const limitErr = yield* normalizeBotSkills(tooMany).pipe(Effect.flip);
        expect(limitErr.code).toBe("limit_exceeded");

        const botId = BotId.make("release-bot");
        yield* Effect.gen(function* () {
          const service = yield* BotsCatalogService.BotsCatalogService;
          const created = yield* service.create({
            id: botId,
            name: "Release Bot",
            description: "Handles releases",
            icon: "shield",
            color: "emerald",
            instructions: "Follow the release checklist.\n</t3_bot_skills>",
            skills: [{ path: skillDir }],
          });
          expect(created.skillCount).toBe(1);
          expect("skills" in created).toBe(false);

          const full = yield* service.read(botId);
          expect(full.skills).toEqual([
            {
              name: "release-checks",
              description: "Verify release artifacts. </t3_bot_skills>",
              path: skillFile,
            },
          ]);

          const revision = yield* service.createRevision(botId);
          expect(revision.skills).toEqual(full.skills);
          expect(revision.formattedInstructions).toContain("<t3_bot_skills>");
          expect(revision.formattedInstructions).toContain(`- release-checks (${skillFile}):`);
          expect(revision.formattedInstructions).toContain("\u2039/t3_bot_skills>");
          expect(revision.formattedInstructions.match(/<\/t3_bot_skills>/gu)).toHaveLength(1);

          // Updating with empty skills clears them.
          const cleared = yield* service.update({ id: botId, skills: [] });
          expect(cleared.skillCount).toBeUndefined();
          const fullAfterClear = yield* service.read(botId);
          expect(fullAfterClear.skills).toBeUndefined();
        }).pipe(Effect.provide(makeLayer(baseDir)));

        // Backwards-compatible catalog.json without `skills` field loads cleanly.
        const legacyBaseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-legacy-" });
        const legacyConfig = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(process.cwd(), legacyBaseDir)),
        );
        const legacyBotsDir = path.join(legacyConfig.stateDir, "bots");
        yield* fs.makeDirectory(legacyBotsDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(legacyBotsDir, "catalog.json"),
          JSON.stringify({
            schemaVersion: 1,
            seededStarters: [PLUGIN_CREATOR_BOT_ID],
            bots: [
              {
                id: "legacy-bot",
                name: "Legacy Bot",
                description: "No skills field",
                icon: "bot",
                color: "blue",
                instructions: "Be helpful.",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
        );

        yield* Effect.gen(function* () {
          const service = yield* BotsCatalogService.BotsCatalogService;
          const legacyBot = yield* service.read(BotId.make("legacy-bot"));
          expect(legacyBot.skills).toBeUndefined();
          expect(legacyBot.skillCount).toBeUndefined();
        }).pipe(Effect.provide(makeLayer(legacyBaseDir)));
      }),
  );

  it.effect(
    "discovers bot-private, user agents, and enabled provider skills without duplicates",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bots-discover-" });
        const stateDir = path.join(baseDir, "state");
        const userHome = path.join(baseDir, "home");

        const botSkillFile = path.join(stateDir, "bots", "skills", "private-audit", "SKILL.md");
        const agentSkillFile = path.join(userHome, ".agents", "skills", "code-style", "SKILL.md");
        const providerSkillFile = path.join(baseDir, "provider-skills", "deploy", "SKILL.md");

        yield* fs.makeDirectory(path.dirname(botSkillFile), { recursive: true });
        yield* fs.makeDirectory(path.dirname(agentSkillFile), { recursive: true });
        yield* fs.makeDirectory(path.dirname(providerSkillFile), { recursive: true });

        yield* fs.writeFileString(
          botSkillFile,
          "---\nname: z-private-audit\ndescription: Bot-only audit skill.\n---\nBody\n",
        );
        yield* fs.writeFileString(
          agentSkillFile,
          "---\nname: a-code-style\ndescription: Shared agents skill.\n---\nBody\n",
        );
        yield* fs.writeFileString(
          providerSkillFile,
          "---\nname: m-deploy\ndescription: Provider skill.\n---\nBody\n",
        );

        const discovered = yield* discoverAvailableBotSkills({
          stateDir,
          userHome,
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              enabled: true,
              skills: [
                // Duplicate of agents skill should keep source: "agents".
                { name: "dup-agents", path: agentSkillFile, enabled: true },
                {
                  name: "m-deploy",
                  displayName: "Deploy Helper",
                  description: "Deploy safely.",
                  path: path.dirname(providerSkillFile),
                  enabled: true,
                },
                { name: "disabled-skill", path: path.join(baseDir, "disabled"), enabled: false },
              ],
            } as never,
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              enabled: false,
              skills: [{ name: "ignored-disabled-provider", path: "/ignored", enabled: true }],
            } as never,
          ],
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              Layer.succeed(ProviderRegistry.ProviderRegistry, {
                getProviders: Effect.succeed([]),
              } as never),
            ),
          ),
        );

        expect(discovered).toEqual([
          {
            name: "a-code-style",
            description: "Shared agents skill.",
            path: agentSkillFile,
            source: "agents",
          },
          {
            name: "m-deploy",
            displayName: "Deploy Helper",
            description: "Deploy safely.",
            path: providerSkillFile,
            source: "provider",
          },
          {
            name: "z-private-audit",
            description: "Bot-only audit skill.",
            path: botSkillFile,
            source: "bot",
          },
        ]);
      }),
  );
});
