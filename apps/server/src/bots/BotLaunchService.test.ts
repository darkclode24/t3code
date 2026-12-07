import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotId,
  DEFAULT_SERVER_SETTINGS,
  PLUGIN_CREATOR_BOT_ID,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as BotLaunchService from "./BotLaunchService.ts";
import * as BotsCatalogService from "./BotsCatalogService.ts";

const makeTestLayer = (options: {
  readonly baseDir: string;
  readonly onLaunch: (
    input: ThreadLaunchService.ThreadLaunchInput,
  ) => Effect.Effect<ThreadLaunchService.ThreadLaunchResult, ThreadLaunchService.ThreadLaunchError>;
  readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<{ readonly id: ThreadId } | null>;
}) => {
  const scratchProjectId = ProjectId.make("project:scratch");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");

  const botsCatalog = BotsCatalogService.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), options.baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const launchLayer = BotLaunchService.layer.pipe(
    Layer.provideMerge(botsCatalog),
    Layer.provide(ServerConfig.layerTest(process.cwd(), options.baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: options.baseDir,
        ensureScratchProject: Effect.succeed({
          projectId: scratchProjectId,
          workspaceRoot: options.baseDir,
        } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          id === scratchProjectId
            ? Effect.succeedSome({
                id: scratchProjectId,
                workspaceRoot: options.baseDir,
              } as never)
            : Effect.succeedNone,
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([
          {
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: DateTime.formatIso(now),
            supportedRuntimeModes: ["approval-required", "auto", "full-access"],
            models: [
              {
                slug: "gpt-5.4",
                name: "GPT-5.4",
                isDefault: true,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    {
                      id: "reasoningEffort",
                      label: "Reasoning effort",
                      type: "select",
                      options: [
                        { id: "low", label: "Low" },
                        { id: "medium", label: "Medium", isDefault: true },
                        { id: "high", label: "High" },
                      ],
                    },
                  ],
                }),
              },
            ],
          } as never,
        ]),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        resolveClientWorkspaceStrategy: (input) => Effect.succeed(input.workspaceStrategy),
        checkWorktreeBase: () => Effect.void,
        launch: options.onLaunch,
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: options.getThreadShell as never,
      }),
    ),
    Layer.provide(Layer.mock(DocumentText.DocumentText)({})),
  );

  return launchLayer;
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("BotLaunchService", (it) => {
  it.effect(
    "persists an immutable BotRevision, falls back to scratch project, and replays safely after bot deletion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-launch-" });
        const committed = new Map<ThreadId, ThreadLaunchService.ThreadLaunchInput>();
        let failOnceAfterThreadCommit = true;

        const layer = makeTestLayer({
          baseDir,
          getThreadShell: (threadId) =>
            Effect.succeed(committed.has(threadId) ? { id: threadId } : null),
          onLaunch: (input) => {
            const threadId = input.threadId!;
            committed.set(threadId, input);
            if (failOnceAfterThreadCommit) {
              failOnceAfterThreadCommit = false;
              return Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "dispatch-message",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId,
                  cause: new Error("transient first-message failure"),
                }),
              );
            }
            return Effect.succeed({
              threadId,
              projection: { thread: { id: threadId, bot: input.bot } } as never,
              resumed: true,
            });
          },
        });

        yield* Effect.gen(function* () {
          const launcher = yield* BotLaunchService.BotLaunchService;
          const catalog = yield* BotsCatalogService.BotsCatalogService;

          const err = yield* launcher
            .launch({
              botId: PLUGIN_CREATOR_BOT_ID,
              launchRequestId: "req-1",
              initialMessage: { text: "Build a stopwatch" },
            })
            .pipe(Effect.flip);
          expect(err.message).toContain("failed during dispatch-message");

          // Even after deleting the starter bot, retrying with req-1 recovers the original
          // persisted revision, project, and model without failing on missing bot.
          yield* catalog.delete(PLUGIN_CREATOR_BOT_ID);

          const replayed = yield* launcher.launch({
            botId: PLUGIN_CREATOR_BOT_ID,
            launchRequestId: "req-1",
            initialMessage: { text: "Build a stopwatch" },
          });
          expect(replayed.resumed).toBe(true);
          const launchCall = committed.get(replayed.threadId)!;
          expect(launchCall.reuseExistingThread).toBeUndefined();
          expect(launchCall.titleRenamed).toBe(false);
          expect(launchCall.bot?.botId).toBe(PLUGIN_CREATOR_BOT_ID);

          const revision = yield* catalog.readRevision(launchCall.bot!.revisionId);
          expect(revision.botId).toBe(PLUGIN_CREATOR_BOT_ID);
          expect(revision.formattedInstructions).toContain("t3_plugin");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("removes launch record when thread.create fails before commit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-launch-abort-" });
      let shouldFail = true;

      const layer = makeTestLayer({
        baseDir,
        getThreadShell: () => Effect.succeed(null),
        onLaunch: (input) =>
          shouldFail
            ? Effect.fail(
                new ThreadLaunchService.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: new Error("create aborted"),
                }),
              )
            : Effect.succeed({
                threadId: input.threadId!,
                projection: { thread: { id: input.threadId!, bot: input.bot } } as never,
                resumed: false,
              }),
      });

      yield* Effect.gen(function* () {
        const launcher = yield* BotLaunchService.BotLaunchService;
        const catalog = yield* BotsCatalogService.BotsCatalogService;

        const botId = BotId.make("alpha");
        yield* catalog.create({
          id: botId,
          name: "Alpha v1",
          description: "v1",
          icon: "bot",
          color: "blue",
          instructions: "v1 instructions",
        });

        yield* launcher.launch({ botId, launchRequestId: "req-uncommitted" }).pipe(Effect.flip);

        // Edit the bot before retrying. Since the previous launch did not commit,
        // the retry picks up v2 rather than keeping the aborted attempt.
        yield* catalog.update({ id: botId, instructions: "v2 instructions" });
        shouldFail = false;

        const retried = yield* launcher.launch({
          botId,
          launchRequestId: "req-uncommitted",
        });
        const revision = yield* catalog.readRevision(retried.projection.thread.bot!.revisionId);
        expect(revision.instructions).toBe("v2 instructions");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("applies defaultReasoningLevel to launch modelSelection unless overridden", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-launch-reasoning-" });
      const committed = new Map<ThreadId, ThreadLaunchService.ThreadLaunchInput>();

      const layer = makeTestLayer({
        baseDir,
        getThreadShell: (threadId) =>
          Effect.succeed(committed.has(threadId) ? { id: threadId } : null),
        onLaunch: (input) => {
          const threadId = input.threadId!;
          committed.set(threadId, input);
          return Effect.succeed({
            threadId,
            projection: { thread: { id: threadId, bot: input.bot } } as never,
            resumed: false,
          });
        },
      });

      yield* Effect.gen(function* () {
        const launcher = yield* BotLaunchService.BotLaunchService;
        const catalog = yield* BotsCatalogService.BotsCatalogService;

        const botId = BotId.make("reasoning-bot");
        yield* catalog.create({
          id: botId,
          name: "Reasoning Bot",
          description: "Uses high effort",
          icon: "cpu",
          color: "blue",
          instructions: "Think carefully.",
          defaultProviderInstanceId: ProviderInstanceId.make("codex"),
          defaultReasoningLevel: "high",
        });

        const launched = yield* launcher.launch({
          botId,
          launchRequestId: "req-reasoning-default",
        });
        expect(committed.get(launched.threadId)?.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        });

        const overridden = yield* launcher.launch({
          botId,
          launchRequestId: "req-reasoning-override",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.4",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        });
        expect(committed.get(overridden.threadId)?.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "low" }],
        });
      }).pipe(Effect.provide(layer));
    }),
  );
});
