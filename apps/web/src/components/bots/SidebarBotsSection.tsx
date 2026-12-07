import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type BotSummary, type EnvironmentMachineKind } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { msg, T, useGT, Var } from "gt-react";
import {
  CopyIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { cn, randomUUID } from "~/lib/utils";
import { botEnvironment, botsEnvironmentIdsAtom } from "~/state/bots";
import { readProjects, readThreadShells, useQuietThreadShell } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { environmentSummaries } from "~/state/presentation";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { BotEditorDialog, type BotEditorMode } from "./BotEditorDialog";
import {
  findReusableEmptyBotThread,
  getBotColorStyle,
  resolveBotLaunchProjectId,
} from "./botPresentation";
import { BotIconGlyph } from "./BotThreadBadge";

const SIDEBAR_BOTS_EXPANDED_STORAGE_KEY = "t3code:sidebar-bots-expanded:v1";

const sidebarBotsCatalogsAtom = Atom.make((get) => {
  const capableIds = get(botsEnvironmentIdsAtom);
  const summaries = get(environmentSummaries.environmentsAtom);
  const labels = new Map(summaries.map((s) => [s.environmentId, s.environmentLabel] as const));
  const machines = get(environmentSummaries.machineByIdAtom);
  const entries: Array<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly machineKind: EnvironmentMachineKind;
    readonly bot: BotSummary;
  }> = [];
  const restorableStarterEnvironments: Array<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
  }> = [];

  for (const environmentId of capableIds) {
    const result = get(botEnvironment.catalog({ environmentId, input: {} }));
    const snapshot = AsyncResult.getOrElse(result, () => null);
    if (snapshot === null) continue;
    const environmentLabel = labels.get(environmentId) ?? environmentId;
    const machineKind = machines.get(environmentId) ?? "server";
    if (snapshot.pluginCreatorDeleted) {
      restorableStarterEnvironments.push({ environmentId, environmentLabel });
    }
    for (const bot of snapshot.bots) {
      entries.push({ environmentId, environmentLabel, machineKind, bot });
    }
  }

  return {
    entries,
    restorableStarterEnvironments,
    multiEnvironment: capableIds.length > 1,
    capableEnvironmentIds: capableIds,
  };
}).pipe(Atom.withLabel("web-bots:sidebar-entries"));

type BotEditorDialogState = {
  readonly mode: BotEditorMode;
  readonly environmentId: EnvironmentId;
  readonly bot: BotSummary | null;
};

function RestoreStarterMenuItem(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly onRestore: (environmentId: EnvironmentId) => Promise<void>;
}) {
  const canRestore = useAtomValue(
    botEnvironment.restoreStarter.permissionAtom(props.environmentId),
  );
  return (
    <MenuItem disabled={!canRestore} onClick={() => void props.onRestore(props.environmentId)}>
      <RotateCcwIcon className="size-3.5" />
      {props.showEnvironmentLabel ? (
        <T>
          Restore Plugin Creator (<Var>{props.environmentLabel}</Var>)
        </T>
      ) : (
        <T>Restore Plugin Creator</T>
      )}
    </MenuItem>
  );
}

function SidebarBotRow(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly bot: BotSummary;
  readonly multiEnvironment: boolean;
  readonly onEdit: (environmentId: EnvironmentId, bot: BotSummary) => void;
  readonly onDuplicate: (environmentId: EnvironmentId, bot: BotSummary) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const { shownTarget } = useShownThreadRouteTarget();
  const activeThreadRef = shownTarget?.kind === "server" ? shownTarget.threadRef : null;
  const activeThreadShell = useQuietThreadShell(activeThreadRef);

  const canLaunch = useAtomValue(botEnvironment.launch.permissionAtom(props.environmentId));
  const canUpsert = useAtomValue(botEnvironment.upsert.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(botEnvironment.delete.permissionAtom(props.environmentId));

  const launchBot = useAtomCommand(botEnvironment.launch, { reportFailure: false });
  const deleteBot = useAtomCommand(botEnvironment.delete, { reportFailure: false });

  const launchingRef = useRef(false);
  const [launching, setLaunching] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const rowId = `bot:${props.environmentId}:${props.bot.id}`;
  const colorStyle = getBotColorStyle(props.bot.color);

  const handleLaunch = async (forceNew = false) => {
    if (launchingRef.current) return;
    if (!forceNew) {
      const existing = findReusableEmptyBotThread(
        readThreadShells(),
        props.environmentId,
        props.bot.id,
      );
      if (existing !== undefined) {
        if (isMobile) setOpenMobile(false);
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(existing.environmentId, existing.id)),
        });
        return;
      }
    }
    if (!canLaunch) return;
    launchingRef.current = true;
    setLaunching(true);

    const projectId = resolveBotLaunchProjectId({
      environmentId: props.environmentId,
      defaultProjectId: props.bot.defaultProjectId,
      activeThreadEnvironmentId: activeThreadShell?.environmentId,
      activeThreadProjectId: activeThreadShell?.projectId,
      projects: readProjects(),
    });

    const result = await launchBot({
      environmentId: props.environmentId,
      input: {
        botId: props.bot.id,
        launchRequestId: randomUUID(),
        ...(projectId !== undefined ? { projectId } : {}),
      },
    });

    launchingRef.current = false;
    setLaunching(false);

    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to launch bot`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }

    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(props.environmentId, result.value.threadId)),
    });
  };

  const handleDelete = async () => {
    if (!canDelete || deleting) return;
    const prompt = gt`Delete bot "${{ name: props.bot.name }}"? Existing threads keep their badge and history.`;
    const confirmed =
      (await requestConfirmDialog(prompt, { variant: "destructive" })) ?? window.confirm(prompt);
    if (!confirmed) return;

    setDeleting(true);
    const result = await deleteBot({
      environmentId: props.environmentId,
      input: { botId: props.bot.id },
    });
    setDeleting(false);

    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to delete bot`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
    }
  };

  const rowButton = (
    <button
      type="button"
      data-sidebar-row={rowId}
      data-sidebar-parent="section:bots"
      disabled={!canLaunch || launching}
      aria-busy={launching || undefined}
      onClick={() => void handleLaunch()}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-(--sidebar-row-content-inset) pr-8 text-left text-sm text-sidebar-foreground/90 outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex size-5 shrink-0 items-center justify-center rounded",
          colorStyle.badge,
        )}
      >
        <BotIconGlyph icon={props.bot.icon} className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 truncate">{props.bot.name}</span>
      {props.multiEnvironment ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={props.environmentLabel}
              className="inline-flex shrink-0 items-center"
            />
          }
          side="right"
          label={props.environmentLabel}
        >
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.machineKind}
            className="size-3.5 shrink-0 text-icon-muted"
          />
        </SharedTooltipTrigger>
      ) : null}
    </button>
  );

  return (
    <li className="group/bot-row relative list-none">
      {props.bot.description.trim().length > 0 ? (
        <SharedTooltipTrigger side="right" label={props.bot.description} render={rowButton} />
      ) : (
        rowButton
      )}
      <span
        className={cn(
          "absolute inset-y-0 right-1 flex items-center transition-opacity focus-within:opacity-100 group-hover/bot-row:opacity-100 pointer-coarse:opacity-100",
          menuOpen ? "opacity-100" : "opacity-0",
        )}
      >
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Actions for ${{ name: props.bot.name }}`}
              />
            }
          >
            <MoreHorizontalIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end" sideOffset={4} className="min-w-44">
            <MenuItem disabled={!canLaunch || launching} onClick={() => void handleLaunch(true)}>
              <PlayIcon className="size-3.5" />
              <T>Launch new thread</T>
            </MenuItem>
            <MenuItem
              disabled={!canUpsert}
              onClick={() => props.onEdit(props.environmentId, props.bot)}
            >
              <PencilIcon className="size-3.5" />
              <T>Edit</T>
            </MenuItem>
            <MenuItem
              disabled={!canUpsert}
              onClick={() => props.onDuplicate(props.environmentId, props.bot)}
            >
              <CopyIcon className="size-3.5" />
              <T>Duplicate</T>
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              variant="destructive"
              disabled={!canDelete || deleting}
              onClick={() => void handleDelete()}
            >
              <Trash2Icon className="size-3.5" />
              <T>Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </span>
    </li>
  );
}

export function SidebarBotsSection() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { shownTarget } = useShownThreadRouteTarget();
  const activeEnvironmentId =
    shownTarget?.kind === "server" ? shownTarget.threadRef.environmentId : null;
  const { entries, restorableStarterEnvironments, multiEnvironment, capableEnvironmentIds } =
    useAtomValue(sidebarBotsCatalogsAtom);
  const [expanded, setExpanded] = useLocalStorage(
    SIDEBAR_BOTS_EXPANDED_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [editor, setEditor] = useState<BotEditorDialogState | null>(null);
  const restoreStarter = useAtomCommand(botEnvironment.restoreStarter, { reportFailure: false });

  const defaultCreateEnvironmentId =
    (activeEnvironmentId !== null && capableEnvironmentIds.includes(activeEnvironmentId)
      ? activeEnvironmentId
      : null) ??
    (primaryEnvironmentId !== null && capableEnvironmentIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : null) ??
    capableEnvironmentIds[0] ??
    null;

  const canCreateDefault = useAtomValue(
    botEnvironment.upsert.permissionAtom(
      defaultCreateEnvironmentId ?? EnvironmentId.make("invalid"),
    ),
  );

  const openCreateDialog = useStableCallback(() => {
    if (defaultCreateEnvironmentId === null) return;
    setEditor({
      mode: "create",
      environmentId: defaultCreateEnvironmentId,
      bot: null,
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the bot editor dialog when triggered from the Command Palette
  useEffect(() => {
    const onCreateBot = () => openCreateDialog();
    window.addEventListener("t3:create-bot", onCreateBot);
    return () => window.removeEventListener("t3:create-bot", onCreateBot);
  }, [openCreateDialog]);

  if (capableEnvironmentIds.length === 0) return null;

  const handleRestoreStarter = async (environmentId: EnvironmentId) => {
    const result = await restoreStarter({
      environmentId,
      input: {},
    });
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not restore Plugin Creator`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: m(msg("Plugin Creator restored")),
    });
  };

  return (
    <>
      <li className="list-none pb-1" data-testid="sidebar-bots-section">
        <div className="flex items-center gap-0.5 pr-1">
          <div className="min-w-0 flex-1">
            <CollapsibleSectionHeader
              data-sidebar-row="section:bots"
              expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
              tone="muted"
              accessory={<span className="font-normal tabular-nums">{entries.length}</span>}
            >
              <T>Bots</T>
            </CollapsibleSectionHeader>
          </div>
          <SharedTooltipTrigger
            render={
              <Button
                data-sidebar-action-for="section:bots"
                size="icon-xs"
                variant="ghost-muted"
                disabled={!canCreateDefault && capableEnvironmentIds.length === 1}
                aria-label={gt`New bot`}
                onClick={openCreateDialog}
              />
            }
            label={
              <>
                <T>New bot</T>
              </>
            }
          >
            <PlusIcon aria-hidden />
          </SharedTooltipTrigger>
          {restorableStarterEnvironments.length > 0 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    data-sidebar-action-for="section:bots"
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Bot section options`}
                  />
                }
              >
                <MoreHorizontalIcon aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end" sideOffset={4} className="min-w-48">
                <MenuItem
                  disabled={!canCreateDefault && capableEnvironmentIds.length === 1}
                  onClick={openCreateDialog}
                >
                  <PlusIcon className="size-3.5" />
                  <T>New bot</T>
                </MenuItem>
                <MenuSeparator />
                {restorableStarterEnvironments.map((env) => (
                  <RestoreStarterMenuItem
                    key={env.environmentId}
                    environmentId={env.environmentId}
                    environmentLabel={env.environmentLabel}
                    showEnvironmentLabel={restorableStarterEnvironments.length > 1}
                    onRestore={handleRestoreStarter}
                  />
                ))}
              </MenuPopup>
            </Menu>
          ) : null}
        </div>
        {expanded ? (
          entries.length > 0 ? (
            <ul role="presentation" aria-label={gt`Bots`} className="flex flex-col gap-px">
              {entries.map((entry) => (
                <SidebarBotRow
                  key={`${entry.environmentId}:${entry.bot.id}`}
                  environmentId={entry.environmentId}
                  environmentLabel={entry.environmentLabel}
                  machineKind={entry.machineKind}
                  bot={entry.bot}
                  multiEnvironment={multiEnvironment}
                  onEdit={(environmentId, bot) => setEditor({ mode: "edit", environmentId, bot })}
                  onDuplicate={(environmentId, bot) =>
                    setEditor({ mode: "duplicate", environmentId, bot })
                  }
                />
              ))}
            </ul>
          ) : (
            <p className="px-(--sidebar-row-content-inset) py-1 text-xs text-sidebar-muted-foreground">
              <T>No bots yet</T>
            </p>
          )
        ) : null}
      </li>
      {editor !== null ? (
        <BotEditorDialog
          open
          mode={editor.mode}
          environmentId={editor.environmentId}
          availableEnvironmentIds={capableEnvironmentIds}
          bot={editor.bot}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </>
  );
}
