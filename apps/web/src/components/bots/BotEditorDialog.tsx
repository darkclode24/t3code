import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  BOT_INSTRUCTIONS_MAX_BYTES,
  BOT_SKILLS_MAX_COUNT,
  BotId,
  botUtf8ByteLength,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_SERVER_SETTINGS,
  PLUGIN_CREATOR_BOT_ID,
  ProjectId,
  ProviderInstanceId,
  type BotColor,
  type BotDefinition,
  type BotIcon,
  type BotSkill,
  type BotSkillSource,
  type BotSummary,
  type DiscoverableBotSkill,
  type EnvironmentId,
  type ProviderOptionChoice,
} from "@t3tools/contracts";
import { getReasoningSelectDescriptor, getSelectableReasoningChoices } from "@t3tools/shared/model";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { type ProviderInstanceEntry, providerInstanceEntriesFor } from "~/providerInstances";
import { getProviderModelCapabilities } from "~/providerModels";
import { botEnvironment } from "~/state/bots";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import {
  Dialog,
  DialogAction,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { BOT_COLOR_OPTIONS, BOT_ICON_OPTIONS, getBotColorStyle } from "./botPresentation";
import { BotIconGlyph, BotThreadBadge } from "./BotThreadBadge";

export type BotEditorMode = "create" | "edit" | "duplicate";

const BOT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
const BOT_NAME_MAX_CHARS = 48;
const BOT_DESCRIPTION_MAX_CHARS = 200;
const BOT_ID_MAX_CHARS = 41;
const NONE_OPTION_VALUE = "__none__";

function slugifyBotName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, BOT_ID_MAX_CHARS);
}

function buildDuplicateName(name: string): string {
  const suffix = " copy";
  const maxBase = BOT_NAME_MAX_CHARS - suffix.length;
  return `${name.slice(0, maxBase).trimEnd()}${suffix}`;
}

function buildDuplicateId(id: BotId): string {
  const suffix = "-copy";
  const maxBase = BOT_ID_MAX_CHARS - suffix.length;
  const base = id.slice(0, maxBase).replace(/-+$/g, "");
  return `${base || "bot"}${suffix}`;
}

function deriveCustomSkillName(rawPath: string): string {
  const parts = rawPath
    .trim()
    .split(/[\\/]+/u)
    .filter(Boolean);
  const last = parts.at(-1) ?? "";
  if (last.toLowerCase() === "skill.md") {
    const parent = parts.at(-2);
    if (parent) return parent.slice(0, 128);
  }
  const stem = last.replace(/\.md$/iu, "").trim();
  return (stem || "skill").slice(0, 128);
}

function resolveBotReasoningChoices(
  entry: ProviderInstanceEntry | null,
  selectedModel: string | null,
): ReadonlyArray<ProviderOptionChoice> {
  if (entry === null) return [];
  const effectiveModelSlug =
    selectedModel ??
    entry.models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    entry.models.find((model) => !model.isCustom)?.slug ??
    entry.models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.driverKind] ??
    null;
  const caps = getProviderModelCapabilities(
    entry.models,
    effectiveModelSlug,
    entry.driverKind,
    false,
  );
  const descriptor = getReasoningSelectDescriptor(caps);
  return descriptor ? getSelectableReasoningChoices(descriptor) : [];
}

export function BotEditorDialog(props: {
  readonly open: boolean;
  readonly mode: BotEditorMode;
  readonly environmentId: EnvironmentId;
  readonly availableEnvironmentIds?: ReadonlyArray<EnvironmentId>;
  readonly bot?: BotSummary | null;
  readonly onClose: () => void;
  readonly onSaved?: (bot: BotSummary) => void;
}) {
  const [saving, setSaving] = useState(false);

  return (
    <Dialog
      open={props.open}
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !saving) props.onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        {props.open ? (
          <BotEditorForm
            key={`${props.mode}:${props.environmentId}:${props.bot?.id ?? "new"}`}
            mode={props.mode}
            initialEnvironmentId={props.environmentId}
            availableEnvironmentIds={props.availableEnvironmentIds ?? [props.environmentId]}
            sourceBot={props.bot ?? null}
            saving={saving}
            onSavingChange={setSaving}
            onClose={props.onClose}
            onSaved={props.onSaved}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

function BotEditorForm(props: {
  readonly mode: BotEditorMode;
  readonly initialEnvironmentId: EnvironmentId;
  readonly availableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly sourceBot: BotSummary | null;
  readonly saving: boolean;
  readonly onSavingChange: (saving: boolean) => void;
  readonly onClose: () => void;
  readonly onSaved?: ((bot: BotSummary) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environments } = useEnvironments();
  const allProjects = useProjects();
  const serverConfigs = useServerConfigs();

  const [targetEnvironmentId, setTargetEnvironmentId] = useState<EnvironmentId>(
    props.initialEnvironmentId,
  );
  const [name, setName] = useState(() => {
    if (props.mode === "edit" && props.sourceBot) return props.sourceBot.name;
    if (props.mode === "duplicate" && props.sourceBot) {
      return buildDuplicateName(props.sourceBot.name);
    }
    return "";
  });
  const [slug, setSlug] = useState(() => {
    if (props.mode === "edit" && props.sourceBot) return props.sourceBot.id;
    if (props.mode === "duplicate" && props.sourceBot) {
      return buildDuplicateId(props.sourceBot.id);
    }
    return "";
  });
  const [slugTouched, setSlugTouched] = useState(() => props.mode !== "create");
  const [description, setDescription] = useState(() => props.sourceBot?.description ?? "");
  const [icon, setIcon] = useState<BotIcon>(() => props.sourceBot?.icon ?? "bot");
  const [color, setColor] = useState<BotColor>(() => props.sourceBot?.color ?? "blue");
  const [instructions, setInstructions] = useState("");
  const [skills, setSkills] = useState<ReadonlyArray<BotSkill>>([]);
  const [availableSkills, setAvailableSkills] = useState<ReadonlyArray<DiscoverableBotSkill>>([]);
  const [loadingSkills, setLoadingSkills] = useState(true);
  const [skillSearch, setSkillSearch] = useState("");
  const [showCustomSkill, setShowCustomSkill] = useState(false);
  const [customSkillPath, setCustomSkillPath] = useState("");
  const [customSkillName, setCustomSkillName] = useState("");
  const [defaultProjectId, setDefaultProjectId] = useState<ProjectId | null>(
    () => props.sourceBot?.defaultProjectId ?? null,
  );
  const [defaultProviderInstanceId, setDefaultProviderInstanceId] =
    useState<ProviderInstanceId | null>(() => props.sourceBot?.defaultProviderInstanceId ?? null);
  const [defaultModel, setDefaultModel] = useState<string | null>(
    () => props.sourceBot?.defaultModel ?? null,
  );
  const [defaultReasoningLevel, setDefaultReasoningLevel] = useState<string | null>(
    () => props.sourceBot?.defaultReasoningLevel ?? null,
  );

  const [loadingDefinition, setLoadingDefinition] = useState(
    () => props.mode !== "create" && props.sourceBot !== null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const readBot = useAtomCommand(botEnvironment.read, { reportFailure: false });
  const upsertBot = useAtomCommand(botEnvironment.upsert, { reportFailure: false });
  const listSkills = useAtomCommand(botEnvironment.listSkills, { reportFailure: false });
  const readBotStable = useStableCallback(readBot);
  const listSkillsStable = useStableCallback(listSkills);
  const applyLoadedBot = useStableCallback((bot: BotDefinition) => {
    setInstructions(bot.instructions);
    setSkills(bot.skills ? [...bot.skills] : []);
    setDescription(bot.description);
    setIcon(bot.icon);
    setColor(bot.color);
    setDefaultProjectId(bot.defaultProjectId ?? null);
    setDefaultProviderInstanceId(bot.defaultProviderInstanceId ?? null);
    setDefaultModel(bot.defaultModel ?? null);
    setDefaultReasoningLevel(bot.defaultReasoningLevel ?? null);
    if (props.mode === "edit") {
      setName(bot.name);
    }
  });
  const canUpsert = useAtomValue(botEnvironment.upsert.permissionAtom(targetEnvironmentId));

  const sourceBotId = props.sourceBot?.id ?? null;
  const sourceEnvironmentId = props.initialEnvironmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads full bot instructions on dialog open for edit/duplicate
  useEffect(() => {
    if (props.mode === "create" || sourceBotId === null) return;
    let cancelled = false;
    void readBotStable({
      environmentId: sourceEnvironmentId,
      input: { botId: sourceBotId },
    }).then((result) => {
      if (cancelled) return;
      setLoadingDefinition(false);
      if (result._tag === "Success") {
        applyLoadedBot(result.value);
      } else {
        const err = squashAtomCommandFailure(result);
        setLoadError(thrownErrorMessage(err, m) ?? gt`Failed to load bot definition.`);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyLoadedBot, gt, props.mode, readBotStable, sourceBotId, sourceEnvironmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads discoverable skills for the target environment
  useEffect(() => {
    let cancelled = false;
    void listSkillsStable({
      environmentId: targetEnvironmentId,
      input: {},
    }).then((result) => {
      if (cancelled) return;
      setLoadingSkills(false);
      if (result._tag === "Success") {
        setAvailableSkills(result.value.skills);
      } else {
        setAvailableSkills([]);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [listSkillsStable, targetEnvironmentId]);

  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(targetEnvironmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const serverSettings =
    serverConfigs.get(targetEnvironmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
  const providerEntries = providerInstanceEntriesFor(
    providers,
    serverSettings,
    defaultProjectId,
  ).filter((entry) => entry.enabled || entry.instanceId === defaultProviderInstanceId);
  const selectedProviderEntry =
    defaultProviderInstanceId !== null
      ? (providerEntries.find((entry) => entry.instanceId === defaultProviderInstanceId) ?? null)
      : null;
  const availableModels = selectedProviderEntry?.models ?? [];
  const reasoningChoices = resolveBotReasoningChoices(selectedProviderEntry, defaultModel);

  const targetProjects = allProjects.filter(
    (project) =>
      project.environmentId === targetEnvironmentId &&
      !project.isScratch &&
      (project.archivedAt == null || project.id === defaultProjectId),
  );

  const trimmedName = name.trim();
  const trimmedSlug = slug.trim().toLowerCase();
  const trimmedDescription = description.trim();
  const instructionsBytes = botUtf8ByteLength(instructions);
  const instructionsTooLarge = instructionsBytes > BOT_INSTRUCTIONS_MAX_BYTES;
  const nameTooLong = trimmedName.length > BOT_NAME_MAX_CHARS;
  const descriptionTooLong = trimmedDescription.length > BOT_DESCRIPTION_MAX_CHARS;
  const slugInvalid = trimmedSlug.length > 0 && !BOT_ID_PATTERN.test(trimmedSlug);
  const slugReserved = props.mode !== "edit" && trimmedSlug === PLUGIN_CREATOR_BOT_ID;

  const isFormValid =
    trimmedName.length > 0 &&
    !nameTooLong &&
    trimmedSlug.length > 0 &&
    !slugInvalid &&
    !slugReserved &&
    !descriptionTooLong &&
    !instructionsTooLarge;

  const environmentLabel = (envId: EnvironmentId) =>
    environments.find((env) => env.environmentId === envId)?.label ?? envId;

  const selectedColorStyle = getBotColorStyle(color);

  const handleNameChange = (value: string) => {
    setName(value);
    setSubmitError(null);
    if (props.mode === "create" && !slugTouched) {
      setSlug(slugifyBotName(value));
    }
  };

  const handleSlugChange = (value: string) => {
    setSlugTouched(true);
    setSubmitError(null);
    setSlug(value.toLowerCase());
  };

  const handleEnvironmentChange = (nextEnvId: EnvironmentId) => {
    setTargetEnvironmentId(nextEnvId);
    setLoadingSkills(true);
    setDefaultProjectId(null);
    setDefaultProviderInstanceId(null);
    setDefaultModel(null);
    setDefaultReasoningLevel(null);
    setSubmitError(null);
  };

  const selectedSkillPaths = new Set(skills.map((skill) => skill.path));
  const atSkillLimit = skills.length >= BOT_SKILLS_MAX_COUNT;
  const normalizedSkillQuery = skillSearch.trim().toLowerCase();
  const filteredAvailableSkills =
    normalizedSkillQuery.length === 0
      ? availableSkills
      : availableSkills.filter((skill) => {
          const haystack = [
            skill.name,
            skill.displayName ?? "",
            skill.description ?? "",
            skill.path,
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(normalizedSkillQuery);
        });

  const skillSourceLabel = (source: BotSkillSource) => {
    switch (source) {
      case "bot":
        return gt`Bot`;
      case "agents":
        return gt`Agents`;
      case "provider":
        return gt`Provider`;
    }
  };

  const handleToggleSkill = (skill: DiscoverableBotSkill) => {
    setSubmitError(null);
    if (selectedSkillPaths.has(skill.path)) {
      setSkills((prev) => prev.filter((item) => item.path !== skill.path));
      return;
    }
    if (atSkillLimit) return;
    setSkills((prev) => [
      ...prev,
      {
        name: skill.name,
        ...(skill.description !== undefined ? { description: skill.description } : {}),
        path: skill.path,
      },
    ]);
  };

  const handleRemoveSkill = (skillPath: string) => {
    setSubmitError(null);
    setSkills((prev) => prev.filter((item) => item.path !== skillPath));
  };

  const handleAddCustomSkill = () => {
    const trimmedPath = customSkillPath.trim();
    if (trimmedPath.length === 0 || atSkillLimit || selectedSkillPaths.has(trimmedPath)) return;
    const resolvedName = customSkillName.trim().slice(0, 128) || deriveCustomSkillName(trimmedPath);
    setSubmitError(null);
    setSkills((prev) => [...prev, { name: resolvedName, path: trimmedPath }]);
    setCustomSkillPath("");
    setCustomSkillName("");
  };

  const handleSubmit = async () => {
    if (!canUpsert || !isFormValid || props.saving || loadingDefinition) return;
    props.onSavingChange(true);
    setSubmitError(null);
    const result = await upsertBot({
      environmentId: targetEnvironmentId,
      input: {
        id: BotId.make(trimmedSlug),
        name: trimmedName,
        description: trimmedDescription,
        icon,
        color,
        instructions,
        skills: [...skills],
        defaultProjectId,
        defaultProviderInstanceId,
        defaultModel,
        defaultReasoningLevel,
      },
    });
    props.onSavingChange(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      setSubmitError(thrownErrorMessage(err, m) ?? gt`Failed to save bot.`);
      return;
    }
    props.onSaved?.(result.value.bot);
    props.onClose();
  };

  const titleLabel =
    props.mode === "edit"
      ? gt`Edit bot`
      : props.mode === "duplicate"
        ? gt`Duplicate bot`
        : gt`New bot`;

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <DialogHeader>
        <div className="flex flex-wrap items-center gap-2 pr-6">
          <DialogTitle>{titleLabel}</DialogTitle>
          {props.sourceBot?.starterKey ? (
            <Badge variant="secondary" size="sm">
              <T>Starter</T>
            </Badge>
          ) : null}
          {trimmedName.length > 0 ? (
            <BotThreadBadge
              bot={{
                name: trimmedName.slice(0, BOT_NAME_MAX_CHARS),
                icon,
                color,
              }}
            />
          ) : null}
        </div>
        <DialogDescription>
          <T>Configure reusable instructions and optional thread defaults.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          {loadError !== null ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <span>{loadError}</span>
              <Button
                size="xs"
                variant="outline"
                type="button"
                onClick={() => {
                  if (sourceBotId === null) return;
                  setLoadingDefinition(true);
                  setLoadError(null);
                  void readBotStable({
                    environmentId: sourceEnvironmentId,
                    input: { botId: sourceBotId },
                  }).then((result) => {
                    setLoadingDefinition(false);
                    if (result._tag === "Success") {
                      applyLoadedBot(result.value);
                    } else {
                      const err = squashAtomCommandFailure(result);
                      setLoadError(
                        thrownErrorMessage(err, m) ?? gt`Failed to load bot definition.`,
                      );
                    }
                  });
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}

          {props.mode === "create" && props.availableEnvironmentIds.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-environment">
                <T>Environment</T>
              </Label>
              <Select
                value={targetEnvironmentId}
                disabled={props.saving}
                onValueChange={(value) => {
                  if (value !== null) handleEnvironmentChange(value as EnvironmentId);
                }}
              >
                <SelectTrigger id="bot-editor-environment" size="sm">
                  <SelectValue>{environmentLabel(targetEnvironmentId)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {props.availableEnvironmentIds.map((envId) => (
                    <SelectItem key={envId} value={envId}>
                      {environmentLabel(envId)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-name">
                <T>Name</T>
              </Label>
              <Input
                id="bot-editor-name"
                size="sm"
                maxLength={BOT_NAME_MAX_CHARS}
                placeholder={gt`Code Reviewer`}
                value={name}
                disabled={props.saving}
                onChange={(event) => handleNameChange(event.target.value)}
              />
              {nameTooLong ? (
                <p className="text-xs text-destructive">
                  <T>Name cannot exceed 48 characters.</T>
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-slug">
                <T>ID</T>
              </Label>
              <Input
                id="bot-editor-slug"
                size="sm"
                font="mono"
                maxLength={BOT_ID_MAX_CHARS}
                placeholder={gt`code-reviewer`}
                value={slug}
                disabled={props.saving || props.mode === "edit"}
                readOnly={props.mode === "edit"}
                onChange={(event) => handleSlugChange(event.target.value)}
              />
              {slugInvalid ? (
                <p className="text-xs text-destructive">
                  <T>Use lowercase letters, numbers, and hyphens (max 41 characters).</T>
                </p>
              ) : slugReserved ? (
                <p className="text-xs text-destructive">
                  <T>The ID &quot;plugin-creator&quot; is reserved for the starter bot.</T>
                </p>
              ) : null}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="bot-editor-description">
              <T>Description</T>
            </Label>
            <Input
              id="bot-editor-description"
              size="sm"
              maxLength={BOT_DESCRIPTION_MAX_CHARS}
              placeholder={gt`Short summary of what this bot helps with`}
              value={description}
              disabled={props.saving || loadingDefinition}
              onChange={(event) => {
                setDescription(event.target.value);
                setSubmitError(null);
              }}
            />
            {descriptionTooLong ? (
              <p className="text-xs text-destructive">
                <T>Description cannot exceed 200 characters.</T>
              </p>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-icon">
                <T>Icon</T>
              </Label>
              <Select
                value={icon}
                disabled={props.saving || loadingDefinition}
                onValueChange={(value) => {
                  if (value !== null) setIcon(value as BotIcon);
                }}
              >
                <SelectTrigger id="bot-editor-icon" size="sm">
                  <SelectValue>
                    <span className="inline-flex items-center gap-2">
                      <BotIconGlyph
                        icon={icon}
                        aria-hidden
                        className={cn("size-3.5", selectedColorStyle.icon)}
                      />
                      <span>
                        {messages(
                          BOT_ICON_OPTIONS.find((opt) => opt.value === icon)?.label ??
                            BOT_ICON_OPTIONS[0]!.label,
                        )}
                      </span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {BOT_ICON_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      <span className="inline-flex items-center gap-2">
                        <BotIconGlyph icon={option.value} aria-hidden className="size-3.5" />
                        <span>{messages(option.label)}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-color">
                <T>Color</T>
              </Label>
              <Select
                value={color}
                disabled={props.saving || loadingDefinition}
                onValueChange={(value) => {
                  if (value !== null) setColor(value as BotColor);
                }}
              >
                <SelectTrigger id="bot-editor-color" size="sm">
                  <SelectValue>
                    <span className="inline-flex items-center gap-2">
                      <span className={cn("size-2.5 rounded-full", selectedColorStyle.dot)} />
                      <span>
                        {messages(
                          BOT_COLOR_OPTIONS.find((opt) => opt.value === color)?.label ??
                            BOT_COLOR_OPTIONS[0]!.label,
                        )}
                      </span>
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {BOT_COLOR_OPTIONS.map((option) => {
                    const optionStyle = getBotColorStyle(option.value);
                    return (
                      <SelectItem key={option.value} value={option.value}>
                        <span className="inline-flex items-center gap-2">
                          <span className={cn("size-2.5 rounded-full", optionStyle.dot)} />
                          <span>{messages(option.label)}</span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="bot-editor-instructions">
                <T>Instructions</T>
              </Label>
              <Badge variant={instructionsTooLarge ? "error" : "secondary"} size="sm">
                <T>
                  <Var>{instructionsBytes.toLocaleString()}</Var> /{" "}
                  <Var>{BOT_INSTRUCTIONS_MAX_BYTES.toLocaleString()}</Var> bytes
                </T>
              </Badge>
            </div>
            <Textarea
              id="bot-editor-instructions"
              rows={7}
              placeholder={
                loadingDefinition
                  ? gt`Loading instructions…`
                  : gt`Instructions added to every thread launched with this bot.`
              }
              value={instructions}
              disabled={props.saving || loadingDefinition}
              aria-invalid={instructionsTooLarge || undefined}
              onChange={(event) => {
                setInstructions(event.target.value);
                setSubmitError(null);
              }}
            />
            {instructionsTooLarge ? (
              <p role="alert" className="text-xs text-destructive">
                <T>Instructions exceed the 16,384 byte limit.</T>
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">
              <T>Edits apply to new threads.</T>
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="bot-editor-skills-search">
                <T>Skills</T>
              </Label>
              <Badge variant="secondary" size="sm">
                <T>
                  <Var>{skills.length}</Var> / <Var>{BOT_SKILLS_MAX_COUNT}</Var>
                </T>
              </Badge>
            </div>

            {skills.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {skills.map((skill) => (
                  <Badge key={skill.path} variant="secondary" size="sm">
                    <span className="max-w-44 truncate">{skill.name}</span>
                    <button
                      type="button"
                      disabled={props.saving || loadingDefinition}
                      aria-label={gt`Remove skill ${skill.name}`}
                      className="inline-flex items-center opacity-70 transition-opacity hover:opacity-100 disabled:pointer-events-none"
                      onClick={() => handleRemoveSkill(skill.path)}
                    >
                      <XIcon className="size-3" aria-hidden />
                    </button>
                  </Badge>
                ))}
              </div>
            ) : null}

            <Input
              id="bot-editor-skills-search"
              size="sm"
              placeholder={gt`Search available skills…`}
              value={skillSearch}
              disabled={props.saving || loadingDefinition}
              onChange={(event) => setSkillSearch(event.target.value)}
            />

            <div className="max-h-36 overflow-y-auto rounded-md border border-border/60 divide-y divide-border/50">
              {loadingSkills ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">
                  <T>Loading skills…</T>
                </p>
              ) : filteredAvailableSkills.length === 0 ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">
                  {availableSkills.length === 0 ? (
                    <T>No discovered skills on this environment.</T>
                  ) : (
                    <T>No skills match your search.</T>
                  )}
                </p>
              ) : (
                filteredAvailableSkills.map((skill) => {
                  const isSelected = selectedSkillPaths.has(skill.path);
                  const isDisabled =
                    props.saving || loadingDefinition || (!isSelected && atSkillLimit);
                  return (
                    <button
                      key={skill.path}
                      type="button"
                      disabled={isDisabled}
                      className="flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
                      onClick={() => handleToggleSkill(skill)}
                    >
                      <span className="pt-0.5">
                        <CheckboxMark checked={isSelected} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {skill.displayName ?? skill.name}
                          </span>
                          <Badge variant="outline" size="sm">
                            {skillSourceLabel(skill.source)}
                          </Badge>
                        </span>
                        {skill.description ? (
                          <span className="block truncate text-xs text-muted-foreground">
                            {skill.description}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            <div className="space-y-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={props.saving || loadingDefinition}
                onClick={() => setShowCustomSkill((prev) => !prev)}
              >
                <PlusIcon className="size-3.5" aria-hidden />
                <T>Add custom path</T>
              </Button>

              {showCustomSkill ? (
                <div className="grid grid-cols-1 gap-2 rounded-md border border-border/60 p-2 sm:grid-cols-[1fr_auto]">
                  <div className="space-y-1.5">
                    <Input
                      size="sm"
                      font="mono"
                      placeholder={gt`/path/to/skill/SKILL.md or directory`}
                      value={customSkillPath}
                      disabled={props.saving || loadingDefinition || atSkillLimit}
                      onChange={(event) => setCustomSkillPath(event.target.value)}
                    />
                    <Input
                      size="sm"
                      placeholder={gt`Optional display name`}
                      value={customSkillName}
                      disabled={props.saving || loadingDefinition || atSkillLimit}
                      onChange={(event) => setCustomSkillName(event.target.value)}
                    />
                  </div>
                  <div className="flex items-start">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        props.saving ||
                        loadingDefinition ||
                        atSkillLimit ||
                        customSkillPath.trim().length === 0 ||
                        selectedSkillPaths.has(customSkillPath.trim())
                      }
                      onClick={handleAddCustomSkill}
                    >
                      <T>Add</T>
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-project">
                <T>Default project</T>
              </Label>
              <Select
                value={defaultProjectId ?? NONE_OPTION_VALUE}
                disabled={props.saving || loadingDefinition}
                onValueChange={(value) => {
                  if (value === null) return;
                  setDefaultProjectId(value === NONE_OPTION_VALUE ? null : ProjectId.make(value));
                }}
              >
                <SelectTrigger id="bot-editor-project" size="sm">
                  <SelectValue>
                    {defaultProjectId !== null
                      ? (targetProjects.find((p) => p.id === defaultProjectId)?.title ??
                        defaultProjectId)
                      : gt`None`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NONE_OPTION_VALUE}>
                    <T>None</T>
                  </SelectItem>
                  {targetProjects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-provider">
                <T>Default provider</T>
              </Label>
              <Select
                value={defaultProviderInstanceId ?? NONE_OPTION_VALUE}
                disabled={props.saving || loadingDefinition}
                onValueChange={(value) => {
                  if (value === null) return;
                  if (value === NONE_OPTION_VALUE) {
                    setDefaultProviderInstanceId(null);
                    setDefaultModel(null);
                    setDefaultReasoningLevel(null);
                    return;
                  }
                  const nextId = ProviderInstanceId.make(value);
                  setDefaultProviderInstanceId(nextId);
                  const nextProvider =
                    providerEntries.find((entry) => entry.instanceId === nextId) ?? null;
                  const nextModel =
                    defaultModel !== null &&
                    nextProvider?.models.some((model) => model.slug === defaultModel)
                      ? defaultModel
                      : null;
                  if (nextModel !== defaultModel) {
                    setDefaultModel(nextModel);
                  }
                  const nextReasoningChoices = resolveBotReasoningChoices(nextProvider, nextModel);
                  if (
                    defaultReasoningLevel !== null &&
                    !nextReasoningChoices.some((choice) => choice.id === defaultReasoningLevel)
                  ) {
                    setDefaultReasoningLevel(null);
                  }
                }}
              >
                <SelectTrigger id="bot-editor-provider" size="sm">
                  <SelectValue>
                    {defaultProviderInstanceId !== null
                      ? (selectedProviderEntry?.displayName ?? defaultProviderInstanceId)
                      : gt`Automatic`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NONE_OPTION_VALUE}>
                    <T>Automatic</T>
                  </SelectItem>
                  {providerEntries.map((entry) => (
                    <SelectItem key={entry.instanceId} value={entry.instanceId}>
                      {entry.displayName}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-model">
                <T>Default model</T>
              </Label>
              <Select
                value={defaultModel ?? NONE_OPTION_VALUE}
                disabled={props.saving || loadingDefinition || defaultProviderInstanceId === null}
                onValueChange={(value) => {
                  if (value === null) return;
                  const nextModel = value === NONE_OPTION_VALUE ? null : value;
                  setDefaultModel(nextModel);
                  const nextReasoningChoices = resolveBotReasoningChoices(
                    selectedProviderEntry,
                    nextModel,
                  );
                  if (
                    defaultReasoningLevel !== null &&
                    !nextReasoningChoices.some((choice) => choice.id === defaultReasoningLevel)
                  ) {
                    setDefaultReasoningLevel(null);
                  }
                }}
              >
                <SelectTrigger id="bot-editor-model" size="sm">
                  <SelectValue>
                    {defaultModel !== null
                      ? (availableModels.find((model) => model.slug === defaultModel)?.name ??
                        defaultModel)
                      : gt`Automatic`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NONE_OPTION_VALUE}>
                    <T>Automatic</T>
                  </SelectItem>
                  {availableModels.map((model) => (
                    <SelectItem key={model.slug} value={model.slug}>
                      {model.name || model.slug}
                    </SelectItem>
                  ))}
                  {defaultModel !== null &&
                  !availableModels.some((model) => model.slug === defaultModel) ? (
                    <SelectItem value={defaultModel}>{defaultModel}</SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="bot-editor-reasoning">
                <T>Default reasoning</T>
              </Label>
              <Select
                value={defaultReasoningLevel ?? NONE_OPTION_VALUE}
                disabled={
                  props.saving ||
                  loadingDefinition ||
                  defaultProviderInstanceId === null ||
                  (reasoningChoices.length === 0 && defaultReasoningLevel === null)
                }
                onValueChange={(value) => {
                  if (value === null) return;
                  setDefaultReasoningLevel(value === NONE_OPTION_VALUE ? null : value);
                }}
              >
                <SelectTrigger id="bot-editor-reasoning" size="sm">
                  <SelectValue>
                    {defaultReasoningLevel !== null
                      ? (reasoningChoices.find((choice) => choice.id === defaultReasoningLevel)
                          ?.label ?? defaultReasoningLevel)
                      : gt`Automatic`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NONE_OPTION_VALUE}>
                    <T>Automatic</T>
                  </SelectItem>
                  {reasoningChoices.map((choice) => (
                    <SelectItem key={choice.id} value={choice.id}>
                      <span className="inline-flex items-center gap-1.5">
                        <span>{choice.label}</span>
                        {choice.isDefault ? (
                          <Badge variant="outline" size="sm">
                            <T context="the default option in a list">Default</T>
                          </Badge>
                        ) : null}
                      </span>
                    </SelectItem>
                  ))}
                  {defaultReasoningLevel !== null &&
                  !reasoningChoices.some((choice) => choice.id === defaultReasoningLevel) ? (
                    <SelectItem value={defaultReasoningLevel}>{defaultReasoningLevel}</SelectItem>
                  ) : null}
                </SelectPopup>
              </Select>
            </div>
          </div>

          {!canUpsert ? (
            <p className="text-xs text-muted-foreground">
              <T>You do not have permission to modify bots on this environment.</T>
            </p>
          ) : null}

          {submitError !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="sm" disabled={props.saving} />}>
          <T>Cancel</T>
        </DialogClose>
        <DialogAction
          type="submit"
          size="sm"
          disabled={
            !canUpsert || !isFormValid || props.saving || loadingDefinition || loadError !== null
          }
        >
          {props.saving ? <T>Saving…</T> : props.mode === "edit" ? <T>Save</T> : <T>Create bot</T>}
        </DialogAction>
      </DialogFooter>
    </form>
  );
}
