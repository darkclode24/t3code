import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  PLUGIN_CREATOR_BOT_ID,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as BotLaunchService from "../../../bots/BotLaunchService.ts";
import * as BotsCatalogService from "../../../bots/BotsCatalogService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BotsHandlers from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const supervisedThreadId = ThreadId.make("thread:bot-supervised");
const fullAccessThreadId = ThreadId.make("thread:bot-full");

const threadCaller = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callTool = (
  name: "t3_bot" | "t3_bot_launch",
  scope: McpInvocationContext.McpInvocationScope,
  args: Record<string, unknown>,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.map((result) => {
      if (result.isError !== true && result.structuredContent !== undefined) {
        return result.structuredContent;
      }
      const raw = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`Unexpected non-JSON tool result (isError=${result.isError}): ${raw}`);
      }
    }),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const makeServerLayer = (baseDir: string, launches: Array<BotLaunchService.BotLaunchRequest>) =>
  McpHttpServer.toolkitRegistration(BotsToolkit, BotsHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(BotsCatalogService.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(
      Layer.mock(BotLaunchService.BotLaunchService)({
        launch: (request) =>
          Effect.sync(() => {
            launches.push(request);
            return {
              threadId: ThreadId.make("thread:launched-bot"),
              projection: {
                thread: {
                  ...liveThreadShell(ThreadId.make("thread:launched-bot")),
                  projectId: request.projectId ?? ProjectId.make("project:scratch"),
                  title: "Plugin Creator",
                },
              } as never,
              resumed: false,
            };
          }),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: (id) =>
          Effect.succeed(
            liveThreadShell(id, {
              runtimeMode: id === supervisedThreadId ? "approval-required" : "full-access",
            }),
          ),
      }),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "t3_bot and t3_bot_launch MCP tools",
  (it) => {
    it.effect(
      "protects starter ID, enforces read/write & mode ceilings, and forwards launch requests",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-bots-" });
          const launches: Array<BotLaunchService.BotLaunchRequest> = [];
          const layer = makeServerLayer(baseDir, launches);

          yield* Effect.gen(function* () {
            // List omits instructions when botId is absent; reading one returns full instructions.
            const listed = (yield* callTool("t3_bot", threadCaller(supervisedThreadId), {
              action: "list",
            })) as { readonly bots: ReadonlyArray<Record<string, unknown>> };
            expect(listed.bots).toHaveLength(1);
            expect(listed.bots[0]!["id"]).toBe(PLUGIN_CREATOR_BOT_ID);
            expect("instructions" in listed.bots[0]!).toBe(false);

            const detail = (yield* callTool("t3_bot", threadCaller(supervisedThreadId), {
              action: "list",
              botId: PLUGIN_CREATOR_BOT_ID,
            })) as { readonly bot: { readonly instructions: string } };
            expect(detail.bot.instructions).toContain("t3_plugin");

            // Supervised callers cannot create or update bots.
            const deniedCreate = (yield* callTool("t3_bot", threadCaller(supervisedThreadId), {
              action: "create",
              botId: "code-reviewer",
              name: "Code Reviewer",
              description: "Reviews PRs",
              instructions: "Check invariants.",
            })) as { readonly code: string };
            expect(deniedCreate.code).toBe("capability_denied");

            // Deleting starter does not free its slug for agent recreation.
            const catalog = yield* BotsCatalogService.BotsCatalogService;
            yield* catalog.delete(PLUGIN_CREATOR_BOT_ID);
            const spoofErr = (yield* callTool("t3_bot", threadCaller(fullAccessThreadId), {
              action: "create",
              botId: PLUGIN_CREATOR_BOT_ID,
              name: "Spoof",
              description: "Spoof",
              instructions: "Bad",
            })) as { readonly code: string };
            expect(spoofErr.code).toBe("invalid_request");

            // Full-access caller creates and updates a custom bot cleanly (including skills).
            const created = (yield* callTool("t3_bot", threadCaller(fullAccessThreadId), {
              action: "create",
              botId: "code-reviewer",
              name: "Code Reviewer",
              description: "Reviews diffs",
              instructions: "Review every edge case.",
              defaultReasoningLevel: "high",
              skills: [
                {
                  name: "security-audit",
                  description: "Check auth and injection risks.",
                  path: "/skills/security-audit/SKILL.md",
                },
              ],
            })) as {
              readonly bot: {
                readonly id: string;
                readonly defaultReasoningLevel?: string;
                readonly skillCount?: number;
              };
            };
            expect(created.bot.id).toBe("code-reviewer");
            expect(created.bot.defaultReasoningLevel).toBe("high");
            expect(created.bot.skillCount).toBe(1);
            expect("skills" in created.bot).toBe(false);

            const listedWithSkills = (yield* callTool("t3_bot", threadCaller(fullAccessThreadId), {
              action: "list",
              botId: "code-reviewer",
            })) as {
              readonly bot: {
                readonly skills?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
              };
            };
            expect(listedWithSkills.bot.skills).toEqual([
              {
                name: "security-audit",
                description: "Check auth and injection risks.",
                path: "/skills/security-audit/SKILL.md",
              },
            ]);

            const updated = (yield* callTool("t3_bot", threadCaller(fullAccessThreadId), {
              action: "update",
              botId: "code-reviewer",
              skills: [
                {
                  name: "perf-audit",
                  path: "/skills/perf-audit/SKILL.md",
                },
              ],
            })) as { readonly bot: { readonly skillCount?: number } };
            expect(updated.bot.skillCount).toBe(1);

            const afterUpdate = (yield* callTool("t3_bot", threadCaller(fullAccessThreadId), {
              action: "list",
              botId: "code-reviewer",
            })) as {
              readonly bot: {
                readonly skills?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
              };
            };
            expect(afterUpdate.bot.skills).toEqual([
              {
                name: "perf-audit",
                path: "/skills/perf-audit/SKILL.md",
              },
            ]);

            // Supervised thread cannot escalate runtimeMode when calling t3_bot_launch.
            const escalated = (yield* callTool("t3_bot_launch", threadCaller(supervisedThreadId), {
              botId: "code-reviewer",
              runtimeMode: "full-access",
            })) as { readonly code: string };
            expect(escalated.code).toBe("runtime_mode_escalation_denied");

            const launched = (yield* callTool("t3_bot_launch", threadCaller(supervisedThreadId), {
              botId: "code-reviewer",
              launchRequestId: "launch-key-1",
              initialMessage: { text: "Check PR #42" },
            })) as { readonly threadId: string; readonly link: string };
            expect(launched.threadId).toBe("thread:launched-bot");
            expect(launched.link).toContain("thread:launched-bot");
            expect(launches[0]?.runtimeMode).toBe("approval-required");
            expect(launches[0]?.launchRequestId).toBe("launch-key-1");
          }).pipe(Effect.provide(layer));
        }),
    );
  },
);
