import {
  BOT_SKILLS_MAX_COUNT,
  BotColor,
  BotDefinition,
  BotDegradedEntry,
  BotIcon,
  BotId,
  BotSkill,
  BotSummary,
  MessageId,
  ModelSelection,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpFailure,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as BotLaunchService from "../../../bots/BotLaunchService.ts";
import * as BotsCatalogService from "../../../bots/BotsCatalogService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { McpAttachmentInput } from "../attachment/input.ts";

const BotToolAction = Schema.Literals(["list", "create", "update"]);

const BotTool = Tool.make("t3_bot", {
  description:
    "List, inspect, create, or update T3 Code bots on this environment. Pass action: 'list' (with optional botId to include instructions), 'create', or 'update'. Instructions cap at 16 KiB UTF-8. Deletion is UI-only.",
  parameters: Schema.Struct({
    action: BotToolAction,
    botId: Schema.optionalKey(BotId),
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(48))),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    icon: Schema.optionalKey(BotIcon),
    color: Schema.optionalKey(BotColor),
    instructions: Schema.optionalKey(Schema.String),
    defaultProviderInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
    defaultModel: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
    defaultReasoningLevel: Schema.optionalKey(
      Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
    ),
    defaultProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
    skills: Schema.optionalKey(
      Schema.Array(BotSkill).check(Schema.isMaxLength(BOT_SKILLS_MAX_COUNT)),
    ),
  }),
  success: Schema.Struct({
    bots: Schema.optionalKey(Schema.Array(BotSummary)),
    bot: Schema.optionalKey(Schema.Union([BotDefinition, BotSummary])),
    degraded: Schema.optionalKey(Schema.Array(BotDegradedEntry)),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotsCatalogService.BotsCatalogService,
  ],
}).annotate(Tool.Destructive, true);

const BotLaunchTool = Tool.make("t3_bot_launch", {
  description:
    "Launch a new thread bound to a saved bot's immutable instruction snapshot on this environment. Supports optional launchRequestId for idempotent retries, project/model/workspace overrides, and an initialMessage.",
  parameters: Schema.Struct({
    botId: BotId,
    launchRequestId: Schema.optionalKey(OrchestratorMcpClientRequestId),
    projectId: Schema.optionalKey(ProjectId),
    modelSelection: Schema.optionalKey(ModelSelection),
    workspaceStrategy: Schema.optionalKey(OrchestrationV2ThreadLaunchWorkspaceStrategy),
    runtimeMode: Schema.optionalKey(OrchestratorMcpRuntimeMode),
    interactionMode: Schema.optionalKey(OrchestratorMcpInteractionMode),
    initialMessage: Schema.optionalKey(
      Schema.Struct({
        messageId: Schema.optionalKey(MessageId),
        text: Schema.String.check(Schema.isMaxLength(120_000)),
        attachments: Schema.optionalKey(
          Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8)),
        ),
      }),
    ),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    modelSelection: ModelSelection,
    resumed: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotLaunchService.BotLaunchService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

export const BotsToolkit = Toolkit.make(BotTool, BotLaunchTool);
