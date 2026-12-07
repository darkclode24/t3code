import { type BotOperationError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as BotLaunchService from "../../../bots/BotLaunchService.ts";
import * as BotsCatalogService from "../../../bots/BotsCatalogService.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { BotsToolkit } from "./tools.ts";

function toMcpFailure(error: BotOperationError): OrchestratorMcpFailure {
  switch (error.code) {
    case "not_available":
    case "storage_error":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: error.message,
      });
    case "not_found":
    case "invalid_input":
    case "reserved_id":
    case "already_exists":
    case "limit_exceeded":
    case "instructions_too_large":
    case undefined:
    default:
      return new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });
  }
}

export const layer = McpToolAccess.toLayer(BotsToolkit, {
  t3_bot: McpToolAccess.either(
    (params) => params.action === "list",
    McpToolAccess.reads((params) =>
      Effect.gen(function* () {
        const botsCatalog = yield* BotsCatalogService.BotsCatalogService;
        if (params.botId !== undefined) {
          const bot = yield* botsCatalog.read(params.botId).pipe(Effect.mapError(toMcpFailure));
          return { bot };
        }
        const snapshot = yield* botsCatalog.list().pipe(Effect.mapError(toMcpFailure));
        return {
          bots: snapshot.bots,
          ...(snapshot.degraded === undefined ? {} : { degraded: snapshot.degraded }),
        };
      }),
    ),
    McpToolAccess.writesEnvironment((params, check) =>
      Effect.gen(function* () {
        const botsCatalog = yield* BotsCatalogService.BotsCatalogService;
        const beforeCommit = check.pipe(Effect.asVoid);

        if (params.botId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `\`botId\` is required for \`${params.action}\`.`,
          });
        }

        if (params.action === "create") {
          if (
            params.name === undefined ||
            params.description === undefined ||
            params.instructions === undefined
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "`name`, `description`, and `instructions` are required for `create`.",
            });
          }
          if (
            params.defaultProviderInstanceId === null ||
            params.defaultModel === null ||
            params.defaultReasoningLevel === null ||
            params.defaultProjectId === null
          ) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Omit default fields instead of passing null when creating a bot.",
            });
          }
          const created = yield* botsCatalog
            .create(
              {
                id: params.botId,
                name: params.name,
                description: params.description,
                icon: params.icon ?? "bot",
                color: params.color ?? "blue",
                instructions: params.instructions,
                ...(params.defaultProviderInstanceId === undefined
                  ? {}
                  : { defaultProviderInstanceId: params.defaultProviderInstanceId }),
                ...(params.defaultModel === undefined ? {} : { defaultModel: params.defaultModel }),
                ...(params.defaultReasoningLevel === undefined
                  ? {}
                  : { defaultReasoningLevel: params.defaultReasoningLevel }),
                ...(params.defaultProjectId === undefined
                  ? {}
                  : { defaultProjectId: params.defaultProjectId }),
                ...(params.skills === undefined ? {} : { skills: params.skills }),
              },
              { beforeCommit },
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "OrchestratorMcpFailure" ? error : toMcpFailure(error),
              ),
            );
          return { bot: created };
        }

        const updated = yield* botsCatalog
          .update(
            {
              id: params.botId,
              ...(params.name === undefined ? {} : { name: params.name }),
              ...(params.description === undefined ? {} : { description: params.description }),
              ...(params.icon === undefined ? {} : { icon: params.icon }),
              ...(params.color === undefined ? {} : { color: params.color }),
              ...(params.instructions === undefined ? {} : { instructions: params.instructions }),
              ...(params.defaultProviderInstanceId === undefined
                ? {}
                : { defaultProviderInstanceId: params.defaultProviderInstanceId }),
              ...(params.defaultModel === undefined ? {} : { defaultModel: params.defaultModel }),
              ...(params.defaultReasoningLevel === undefined
                ? {}
                : { defaultReasoningLevel: params.defaultReasoningLevel }),
              ...(params.defaultProjectId === undefined
                ? {}
                : { defaultProjectId: params.defaultProjectId }),
              ...(params.skills === undefined ? {} : { skills: params.skills }),
            },
            { beforeCommit },
          )
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure" ? error : toMcpFailure(error),
            ),
          );
        return { bot: updated };
      }),
    ),
  ),
  t3_bot_launch: McpToolAccess.startsThreads(
    (input) => ({
      runtimeMode: input.runtimeMode === "inherit" ? undefined : input.runtimeMode,
      interactionMode: input.interactionMode === "inherit" ? undefined : input.interactionMode,
    }),
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const { caller } = yield* readCaller();
        const botLaunch = yield* BotLaunchService.BotLaunchService;
        const random = yield* SecureRandom.SecureRandom;

        const attachments = input.initialMessage?.attachments ?? [];
        if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment))) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A new bot thread accepts only pending attachment uploads.",
          });
        }

        const launchRequestId = input.launchRequestId ?? (yield* random.uuidV4());
        const result = yield* botLaunch
          .launch({
            botId: input.botId,
            launchRequestId,
            requestNamespace: scope.requestNamespace,
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
            ...(input.workspaceStrategy === undefined
              ? {}
              : { workspaceStrategy: input.workspaceStrategy }),
            runtimeMode,
            interactionMode,
            ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
            createdBy: "agent",
            creationSource: "mcp",
            ...(linkOrigin === undefined ? {} : { linkOrigin }),
            ...(input.initialMessage === undefined
              ? {}
              : {
                  initialMessage: {
                    ...(input.initialMessage.messageId === undefined
                      ? {}
                      : { messageId: input.initialMessage.messageId }),
                    text: input.initialMessage.text,
                    attachments,
                  },
                }),
          })
          .pipe(Effect.mapError(toMcpFailure));

        const thread = result.projection.thread;
        return {
          threadId: thread.id,
          link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
          projectId: thread.projectId,
          modelSelection: thread.modelSelection,
          resumed: result.resumed,
        };
      }),
    "stamped",
  ),
});
