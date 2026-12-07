import {
  BotId,
  BotOperationError,
  CommandId,
  DEFAULT_RUNTIME_MODE,
  MessageId,
  ModelSelection,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type Project,
  ProjectId,
  PROVIDER_DISPLAY_NAMES,
  type RuntimeMode,
  type ServerProvider,
  ThreadBotBinding,
  ThreadId,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2WorkflowOrigin,
  type ProviderInteractionMode,
  type ChatAttachment,
  type OrchestrationMessageContext,
  type NonNegativeInt,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { applyReasoningLevelToModelSelection } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as BotsCatalogService from "./BotsCatalogService.ts";

const AcceptedBotLaunchRecord = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  launchRequestId: Schema.String,
  botId: BotId,
  revisionId: Schema.String,
  botBinding: ThreadBotBinding,
  projectId: ProjectId,
  modelSelection: ModelSelection,
  runtimeMode: Schema.String,
  interactionMode: Schema.Literals(["default", "plan"]),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
});
type AcceptedBotLaunchRecord = typeof AcceptedBotLaunchRecord.Type;

const decodeAcceptedLaunchJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(AcceptedBotLaunchRecord),
);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isBotOperationError = Schema.is(BotOperationError);
const utf8Encoder = new TextEncoder();
const LAUNCH_RECORD_CACHE_MAX_ENTRIES = 256;

export interface BotLaunchRequest {
  readonly botId: BotId;
  readonly launchRequestId: string;
  readonly projectId?: ProjectId | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly workspaceStrategy?: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly initialMessage?:
    | {
        readonly messageId?: MessageId | undefined;
        readonly text: string;
        readonly context?: OrchestrationMessageContext | undefined;
        readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
      }
    | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly toolOverrides?: ThreadLaunchService.ThreadLaunchInput["toolOverrides"] | undefined;
  readonly createdBy?: OrchestrationV2Actor | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | undefined;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly delegatedFrom?: OrchestrationV2DelegatedFrom | undefined;
  readonly workflowRun?: OrchestrationV2WorkflowOrigin | undefined;
  readonly requestNamespace?: string | undefined;
}

export interface BotLaunchOutput {
  readonly threadId: ThreadId;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly resumed: boolean;
  readonly sequence?: typeof NonNegativeInt.Type;
}

export class BotLaunchService extends Context.Service<
  BotLaunchService,
  {
    readonly launch: (input: BotLaunchRequest) => Effect.Effect<BotLaunchOutput, BotOperationError>;
  }
>()("t3/bots/BotLaunchService") {}

function pickFallbackProviderModel(
  providers: ReadonlyArray<ServerProvider>,
  preferredInstanceId?: string,
  preferredModel?: string,
): ModelSelection | null {
  const usableProviders = providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      isProviderAvailable(provider) &&
      provider.models.length > 0,
  );
  if (preferredInstanceId !== undefined) {
    const matching = usableProviders.find(
      (provider) => provider.instanceId === preferredInstanceId,
    );
    if (matching) {
      if (
        preferredModel !== undefined &&
        matching.models.some((model) => model.slug === preferredModel)
      ) {
        return { instanceId: matching.instanceId, model: preferredModel };
      }
      const defaultModel =
        matching.models.find((model) => model.isDefault && !model.isCustom) ??
        matching.models.find((model) => !model.isCustom) ??
        matching.models[0];
      if (defaultModel) {
        return { instanceId: matching.instanceId, model: defaultModel.slug };
      }
    }
  }
  if (preferredModel !== undefined) {
    for (const provider of usableProviders) {
      if (provider.models.some((model) => model.slug === preferredModel)) {
        return { instanceId: provider.instanceId, model: preferredModel };
      }
    }
  }
  const firstUsable =
    usableProviders[0] ??
    providers.find((provider) => provider.enabled && provider.models.length > 0);
  const firstModel = firstUsable?.models[0];
  return firstUsable && firstModel
    ? { instanceId: firstUsable.instanceId, model: firstModel.slug }
    : null;
}

function clampSupportedRuntimeMode(
  requested: RuntimeMode,
  supported: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  if (!supported || supported.length === 0 || supported.includes(requested)) {
    return requested;
  }
  const order: ReadonlyArray<RuntimeMode> = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ];
  const maxRank = order.indexOf(requested);
  for (let i = maxRank; i >= 0; i--) {
    const candidate = order[i];
    if (candidate && supported.includes(candidate)) {
      return candidate;
    }
  }
  return supported[0] ?? requested;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Digest.Digest;
  const botsCatalog = yield* BotsCatalogService.BotsCatalogService;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const intakeContext = yield* Effect.context<
    | ThreadManagementService.ThreadManagementService
    | ThreadLaunchService.ThreadLaunchService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | ServerSettings.ServerSettingsService
    | DocumentText.DocumentText
  >();

  const launchesDir = path.join(config.stateDir, "bots", "launches");
  yield* fs.makeDirectory(launchesDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new BotOperationError({
          code: "storage_error",
          message: `Failed to initialize bot launches directory '${launchesDir}': ${String(cause)}`,
        }),
    ),
  );

  const launchLocks = new Map<string, { readonly sem: Semaphore.Semaphore; waiters: number }>();
  const launchRecordCache = new Map<string, AcceptedBotLaunchRecord>();

  const rememberLaunchRecord = (hash: string, record: AcceptedBotLaunchRecord) => {
    launchRecordCache.delete(hash);
    launchRecordCache.set(hash, record);
    if (launchRecordCache.size > LAUNCH_RECORD_CACHE_MAX_ENTRIES) {
      const oldestKey = launchRecordCache.keys().next().value;
      if (oldestKey !== undefined) {
        launchRecordCache.delete(oldestKey);
      }
    }
  };

  const withLaunchLock = <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let entry = launchLocks.get(key);
      if (!entry) {
        entry = { sem: Semaphore.makeUnsafe(1), waiters: 0 };
        launchLocks.set(key, entry);
      }
      entry.waiters += 1;
      const activeEntry = entry;
      return activeEntry.sem
        .withPermits(1)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activeEntry.waiters -= 1;
              if (activeEntry.waiters <= 0 && launchLocks.get(key) === activeEntry) {
                launchLocks.delete(key);
              }
            }),
          ),
        );
    });

  const launchRecordPath = (hash: string) => path.join(launchesDir, `l-${hash}.json`);

  const readLaunchRecord = Effect.fn("readLaunchRecord")(function* (hash: string) {
    const cached = launchRecordCache.get(hash);
    if (cached !== undefined) return cached;
    const rawOpt = yield* fs.readFileString(launchRecordPath(hash)).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: "Failed to read persisted bot launch record.",
          }),
      ),
    );
    if (Option.isNone(rawOpt)) return null;
    const decoded = yield* Effect.try({
      try: () => decodeAcceptedLaunchJson(rawOpt.value),
      catch: () =>
        new BotOperationError({
          code: "storage_error",
          message: "Corrupt persisted bot launch record.",
        }),
    });
    rememberLaunchRecord(hash, decoded);
    return decoded;
  });

  const writeLaunchRecord = (hash: string, record: AcceptedBotLaunchRecord) =>
    writeFileStringAtomically({
      filePath: launchRecordPath(hash),
      contents: `${encodeUnknownJson(record)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tap(() => Effect.sync(() => rememberLaunchRecord(hash, record))),
      Effect.mapError(
        () =>
          new BotOperationError({
            code: "storage_error",
            message: "Failed to persist bot launch record.",
          }),
      ),
    );

  const removeLaunchRecord = (hash: string) =>
    Effect.sync(() => {
      launchRecordCache.delete(hash);
    }).pipe(Effect.andThen(fs.remove(launchRecordPath(hash), { force: true })), Effect.ignore);

  const launch: BotLaunchService["Service"]["launch"] = Effect.fn("BotLaunchService.launch")(
    function* (input) {
      const requestNamespace = input.requestNamespace ?? "bot-launch";
      const hash = yield* crypto
        .digest(Digest.sha256, utf8Encoder.encode(`${requestNamespace}\n${input.launchRequestId}`))
        .pipe(
          Effect.map((digest) => Hex.encode(digest).slice(0, 32)),
          Effect.orDie,
        );
      const commandId = CommandId.make(`bot-launch:${hash}`);
      const threadId = ThreadId.make(`bot-launch:${hash}`);
      const defaultMessageId = MessageId.make(`bot-launch:${hash}`);

      return yield* withLaunchLock(
        hash,
        Effect.gen(function* () {
          const existingRecord = yield* readLaunchRecord(hash);
          let launchRecord: AcceptedBotLaunchRecord;
          let botTitle: string;

          if (existingRecord !== null) {
            if (existingRecord.botId !== input.botId) {
              return yield* new BotOperationError({
                code: "invalid_input",
                message: "A bot launch retry must use the original bot.",
              });
            }
            if (input.projectId !== undefined && input.projectId !== existingRecord.projectId) {
              return yield* new BotOperationError({
                code: "invalid_input",
                message: "A bot launch retry must use the original project.",
              });
            }
            launchRecord = existingRecord;
            botTitle = existingRecord.botBinding.name;
          } else {
            const bot = yield* botsCatalog.read(input.botId);
            botTitle = bot.name;

            let resolvedProjectId: ProjectId;
            let project: Project | undefined;
            if (input.projectId !== undefined) {
              const explicitProject = yield* projects.getById(input.projectId).pipe(
                Effect.mapError(
                  () =>
                    new BotOperationError({
                      code: "storage_error",
                      message: "Failed to read requested project.",
                    }),
                ),
              );
              if (Option.isNone(explicitProject)) {
                return yield* new BotOperationError({
                  code: "not_found",
                  message: `Project '${input.projectId}' was not found.`,
                });
              }
              resolvedProjectId = input.projectId;
              project = explicitProject.value;
            } else if (bot.defaultProjectId !== undefined) {
              const botProject = yield* projects
                .getById(bot.defaultProjectId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              if (Option.isSome(botProject)) {
                resolvedProjectId = bot.defaultProjectId;
                project = botProject.value;
              } else {
                const scratch = yield* managedFolders.ensureScratchProject.pipe(
                  Effect.mapError(
                    (error) =>
                      new BotOperationError({
                        code: "not_available",
                        message: error.message,
                      }),
                  ),
                );
                resolvedProjectId = scratch.projectId;
                project = yield* projects.getById(resolvedProjectId).pipe(
                  Effect.map(Option.getOrUndefined),
                  Effect.orElseSucceed(() => undefined),
                );
              }
            } else {
              const scratch = yield* managedFolders.ensureScratchProject.pipe(
                Effect.mapError(
                  (error) =>
                    new BotOperationError({
                      code: "not_available",
                      message: error.message,
                    }),
                ),
              );
              resolvedProjectId = scratch.projectId;
              project = yield* projects.getById(resolvedProjectId).pipe(
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              );
            }

            const settings = yield* serverSettings.getSettings.pipe(
              Effect.mapError(
                () =>
                  new BotOperationError({
                    code: "storage_error",
                    message: "Failed to load server settings.",
                  }),
              ),
            );
            const providers = yield* providerRegistry.getProviders;
            const projectSettings = project
              ? resolveProjectSettings(settings, resolvedProjectId, project).settings
              : settings;

            let baseModelSelection: ModelSelection | null;
            if (input.modelSelection !== undefined) {
              baseModelSelection = input.modelSelection;
            } else {
              const botPreferred =
                bot.defaultProviderInstanceId !== undefined || bot.defaultModel !== undefined
                  ? pickFallbackProviderModel(
                      providers,
                      bot.defaultProviderInstanceId,
                      bot.defaultModel,
                    )
                  : null;
              if (botPreferred !== null) {
                baseModelSelection = botPreferred;
              } else {
                const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                baseModelSelection =
                  resolveNewThreadModelSelection({
                    explicitSelection: null,
                    defaultSelection:
                      projectSettings.defaultModelSelection ??
                      settings.defaultModelSelection ??
                      null,
                    fallbackSelection:
                      projectSettings.fallbackModelSelection ??
                      settings.fallbackModelSelection ??
                      null,
                    providers,
                    settings,
                    projectId: resolvedProjectId,
                    now: nowMs,
                  }).selection ??
                  pickFallbackProviderModel(
                    providers,
                    bot.defaultProviderInstanceId,
                    bot.defaultModel,
                  );
              }
            }

            const resolvedModelSelection =
              baseModelSelection !== null &&
              input.modelSelection === undefined &&
              bot.defaultReasoningLevel !== undefined
                ? applyReasoningLevelToModelSelection(
                    baseModelSelection,
                    providers,
                    bot.defaultReasoningLevel,
                  )
                : baseModelSelection;

            if (resolvedModelSelection === null) {
              return yield* new BotOperationError({
                code: "not_available",
                message: `No available model provider is ready to launch bot '${bot.name}'.`,
              });
            }

            const targetProvider = providers.find(
              (provider) => provider.instanceId === resolvedModelSelection.instanceId,
            );
            if (
              targetProvider &&
              !resolveProjectProviderInstanceEnabled(
                settings,
                resolvedProjectId,
                targetProvider.instanceId,
              )
            ) {
              const label =
                targetProvider.displayName ??
                PROVIDER_DISPLAY_NAMES[targetProvider.driver] ??
                targetProvider.driver;
              return yield* new BotOperationError({
                code: "not_available",
                message: `${label} is disabled for this project.`,
              });
            }

            const requestedRuntimeMode =
              input.runtimeMode ??
              projectSettings.defaultRuntimeMode ??
              settings.defaultRuntimeMode ??
              DEFAULT_RUNTIME_MODE;
            const resolvedRuntimeMode = clampSupportedRuntimeMode(
              requestedRuntimeMode,
              targetProvider?.supportedRuntimeModes,
            );
            const resolvedInteractionMode: ProviderInteractionMode =
              input.interactionMode ?? "default";

            const requestedStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy =
              input.workspaceStrategy ?? { type: "root" };
            const resolvedStrategy = yield* threadLaunch.resolveClientWorkspaceStrategy({
              projectId: resolvedProjectId,
              workspaceStrategy: requestedStrategy,
            });
            if (resolvedStrategy.type === "worktree") {
              yield* threadLaunch
                .checkWorktreeBase({
                  commandId,
                  projectId: resolvedProjectId,
                  workspaceStrategy: resolvedStrategy,
                })
                .pipe(
                  Effect.mapError(
                    (error) =>
                      new BotOperationError({
                        code: "invalid_input",
                        message: error.message,
                      }),
                  ),
                );
            }

            const revision = yield* botsCatalog.createRevision(bot.id);
            const botBinding: ThreadBotBinding = {
              botId: revision.botId,
              revisionId: revision.revisionId,
              name: revision.name,
              icon: revision.icon,
              color: revision.color,
            };
            launchRecord = {
              schemaVersion: 1,
              launchRequestId: input.launchRequestId,
              botId: bot.id,
              revisionId: revision.revisionId,
              botBinding,
              projectId: resolvedProjectId,
              modelSelection: resolvedModelSelection,
              runtimeMode: resolvedRuntimeMode,
              interactionMode: resolvedInteractionMode,
              workspaceStrategy: resolvedStrategy,
            };
            yield* writeLaunchRecord(hash, launchRecord);
          }

          const initialMessage =
            input.initialMessage === undefined
              ? undefined
              : {
                  messageId: input.initialMessage.messageId ?? defaultMessageId,
                  text: input.initialMessage.text,
                  attachments: input.initialMessage.attachments ?? [],
                  ...(input.initialMessage.context === undefined
                    ? {}
                    : { context: input.initialMessage.context }),
                };

          return yield* ThreadMessageIntake.launchThread({
            commandId,
            threadId,
            projectId: launchRecord.projectId,
            title: botTitle,
            titleRenamed: false,
            modelSelection: launchRecord.modelSelection,
            runtimeMode: launchRecord.runtimeMode as RuntimeMode,
            interactionMode: launchRecord.interactionMode,
            workspaceStrategy: launchRecord.workspaceStrategy,
            bot: launchRecord.botBinding,
            ...(input.toolOverrides === undefined ? {} : { toolOverrides: input.toolOverrides }),
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
            ...(input.workflowRun === undefined ? {} : { workflowRun: input.workflowRun }),
            createdBy: input.createdBy ?? "user",
            creationSource: input.creationSource ?? "web",
            ...(initialMessage === undefined ? {} : { initialMessage }),
          }).pipe(
            Effect.provide(intakeContext),
            Effect.tapError(() =>
              Effect.gen(function* () {
                if (existingRecord !== null) return;
                const committedShell = yield* threadManagement
                  .getThreadShell(threadId)
                  .pipe(Effect.orElseSucceed(() => null));
                if (committedShell === null) {
                  yield* removeLaunchRecord(hash);
                }
              }),
            ),
            Effect.mapError((error) =>
              isBotOperationError(error)
                ? error
                : new BotOperationError({
                    code:
                      error._tag === "ThreadManagementProviderInstanceDisabledError"
                        ? "not_available"
                        : "invalid_input",
                    message: error.message,
                  }),
            ),
          );
        }),
      );
    },
  );

  return BotLaunchService.of({
    launch,
  });
});

export const layer = Layer.effect(BotLaunchService, make);
