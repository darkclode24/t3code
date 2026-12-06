import * as Schema from "effect/Schema";

import {
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId } from "./bots.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestrationV2ThreadProjection,
} from "./orchestrationV2.ts";

export const BotsLaunchInput = Schema.Struct({
  botId: BotId,
  launchRequestId: TrimmedNonEmptyString,
  projectId: Schema.optionalKey(ProjectId),
  modelSelection: Schema.optionalKey(ModelSelection),
  workspaceStrategy: Schema.optionalKey(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  initialMessage: Schema.optionalKey(
    Schema.Struct({
      messageId: Schema.optionalKey(MessageId),
      text: Schema.String,
      context: Schema.optionalKey(OrchestrationMessageContext),
      attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
    }),
  ),
});
export type BotsLaunchInput = typeof BotsLaunchInput.Type;

export const BotsLaunchResult = Schema.Struct({
  threadId: ThreadId,
  projection: OrchestrationV2ThreadProjection,
  resumed: Schema.Boolean,
  sequence: Schema.optionalKey(NonNegativeInt),
});
export type BotsLaunchResult = typeof BotsLaunchResult.Type;
