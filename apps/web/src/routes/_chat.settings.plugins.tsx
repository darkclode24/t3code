import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  pluginUtf8ByteLength,
  type EnvironmentId,
  type PluginDegradedEntry,
  type PluginPlacement,
  type PluginStateRecord,
  type PluginSummary,
} from "@t3tools/contracts";
import { POMODORO_STARTER_UPSERT_INPUT } from "@t3tools/shared/pomodoroStarter";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  EraserIcon,
  ExternalLinkIcon,
  EyeIcon,
  PuzzleIcon,
  RotateCcwIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react";
import { useRef, useState } from "react";

import { PLUGIN_ICON_COMPONENTS } from "~/components/plugins/pluginIcons";
import {
  pluginInstanceKey,
  useEnvironmentPluginCatalog,
  usePluginLayoutStore,
} from "~/components/plugins/pluginLayoutStore";
import { usePluginCreatorBridge } from "~/components/plugins/usePluginCreatorBridge";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "~/components/settings/settingsLayout";
import { useSettingsScope } from "~/components/settings/SettingsScopeContext";
import { useSearchableSetting } from "~/components/settings/settingsSearch";
import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
  useCloseAppModal,
} from "~/components/sidebar/mainAppLocation";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { useRightPanelStore } from "~/rightPanelStore";
import { pluginEnvironment } from "~/state/plugins";
import { useAtomCommand } from "~/state/use-atom-command";

export const Route = createFileRoute("/_chat/settings/plugins")({
  component: PluginsSettingsRoute,
});

const PLACEMENT_OPTIONS: ReadonlyArray<{
  readonly value: PluginPlacement;
  readonly label: string;
}> = [
  { value: "floating", label: msg("Floating widget") },
  { value: "status-bar", label: msg("Status bar pill") },
  { value: "right-panel", label: msg("Right panel tab") },
  { value: "sidebar", label: msg("Sidebar page") },
];

const PLACEMENT_LABELS: Readonly<Record<PluginPlacement, string>> = {
  floating: msg("Floating widget"),
  "status-bar": msg("Status bar pill"),
  "right-panel": msg("Right panel tab"),
  sidebar: msg("Sidebar page"),
};

function PluginsSettingsRoute() {
  const setting = useSearchableSetting();
  const { environment } = useSettingsScope();

  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("live-plugins")}>
          <SettingsRow
            title={<T>No environment selected</T>}
            description={<T>Connect an environment to manage its live window plugins.</T>}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  if (environment.connection.phase !== "connected") {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("live-plugins")}>
          <SettingsRow
            title={<T>Environment disconnected</T>}
            description={
              <T>
                Reconnect <Var>{environment.label}</Var> to manage its live window plugins.
              </T>
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  if (
    environment.serverConfig !== null &&
    environment.serverConfig.environment.capabilities.livePlugins !== true
  ) {
    return (
      <SettingsPageContainer>
        <SettingsSection {...setting("live-plugins")}>
          <SettingsRow
            title={
              <T>
                Plugins are not supported on <Var>{environment.label}</Var>
              </T>
            }
            description={
              <T>
                Update T3 Code on this environment or select another environment to manage live
                window plugins.
              </T>
            }
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <EnvironmentPluginsManager
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function EnvironmentPluginsManager(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const catalog = useEnvironmentPluginCatalog(props.environmentId);
  const canUpsert = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });
  const [resettingStarter, setResettingStarter] = useState(false);

  const handleResetPomodoroStarter = async () => {
    if (resettingStarter || !canUpsert) return;
    setResettingStarter(true);
    const result = await upsertPlugin({
      environmentId: props.environmentId,
      input: POMODORO_STARTER_UPSERT_INPUT,
    });
    setResettingStarter(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not reset Pomodoro starter`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Pomodoro starter reset`,
    });
  };

  return (
    <SettingsPageContainer>
      {catalog.degraded.length > 0 ? <DegradedPluginsWarning entries={catalog.degraded} /> : null}
      <SettingsSection
        {...setting("live-plugins")}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={resettingStarter || !canUpsert}
            aria-busy={resettingStarter}
            onClick={() => void handleResetPomodoroStarter()}
          >
            <RotateCcwIcon className="size-3.5" aria-hidden />
            <T>Reset Pomodoro starter</T>
          </Button>
        }
      >
        {!catalog.hasInitialSnapshot && catalog.isPending ? (
          <SettingsRow
            title={<T>Loading plugins…</T>}
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : catalog.error !== null && catalog.plugins.length === 0 ? (
          <SettingsRow
            title={<T>Could not load plugins</T>}
            description={<span role="alert">{catalog.error}</span>}
          />
        ) : catalog.plugins.length === 0 ? (
          <SettingsRow
            title={<T>No plugins installed</T>}
            description={
              <T>Ask an agent to build a plugin or reset the Pomodoro starter to get started.</T>
            }
          />
        ) : (
          catalog.plugins.map((plugin) => (
            <PluginManagerRow
              key={plugin.manifest.id}
              environmentId={props.environmentId}
              plugin={plugin}
            />
          ))
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function DegradedPluginsWarning(props: { readonly entries: ReadonlyArray<PluginDegradedEntry> }) {
  const gt = useGT();
  return (
    <SettingsSection
      id="degraded-plugins"
      title={gt`Plugin warnings`}
      icon={<AlertTriangleIcon className="size-4 text-warning" aria-hidden />}
      description={
        <T>
          Some plugin files on this environment failed validation and were skipped. Files on disk
          were left untouched.
        </T>
      }
    >
      {props.entries.map((entry) => (
        <SettingsRow
          key={entry.fileName}
          title={<span className="font-mono text-xs">{entry.fileName}</span>}
          description={<span className="wrap-anywhere">{entry.reason}</span>}
        />
      ))}
    </SettingsSection>
  );
}

function PluginIconGlyph(props: {
  readonly icon: PluginSummary["manifest"]["icon"];
  readonly className?: string;
}) {
  const Icon = PLUGIN_ICON_COMPONENTS[props.icon] ?? PuzzleIcon;
  return <Icon className={props.className} aria-hidden />;
}

function PluginManagerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const router = useRouter();
  const closeAppModal = useCloseAppModal();
  const launchPluginCreator = usePluginCreatorBridge();
  const setFloatingCollapsed = usePluginLayoutStore((s) => s.setFloatingCollapsed);
  const bringFloatingToFront = usePluginLayoutStore((s) => s.bringFloatingToFront);
  const setStatusPopoverOpenKey = usePluginLayoutStore((s) => s.setStatusPopoverOpenKey);
  const statusPopoverOpenKey = usePluginLayoutStore((s) => s.statusPopoverOpenKey);

  const canUpsert = useAtomValue(pluginEnvironment.upsert.permissionAtom(props.environmentId));
  const canDelete = useAtomValue(pluginEnvironment.delete.permissionAtom(props.environmentId));
  const upsertPlugin = useAtomCommand(pluginEnvironment.upsert, { reportFailure: false });
  const deletePlugin = useAtomCommand(pluginEnvironment.delete, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const key = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (busy || !canUpsert) return;
    setBusy(true);
    const result = await upsertPlugin({
      environmentId: props.environmentId,
      input: {
        id: props.plugin.manifest.id,
        enabled: nextEnabled,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not update plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (!nextEnabled && statusPopoverOpenKey === key) {
      setStatusPopoverOpenKey(null);
    }
  };

  const handlePlacementChange = async (nextPlacement: PluginPlacement) => {
    if (busy || !canUpsert || nextPlacement === props.plugin.manifest.placement) return;
    setBusy(true);
    const result = await upsertPlugin({
      environmentId: props.environmentId,
      input: {
        id: props.plugin.manifest.id,
        placement: nextPlacement,
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not move plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (props.plugin.manifest.placement === "status-bar" && statusPopoverOpenKey === key) {
      setStatusPopoverOpenKey(null);
    }
  };

  const handleOpen = () => {
    if (!props.plugin.manifest.enabled) return;
    const { placement, id, defaultSize } = props.plugin.manifest;
    if (placement === "floating") {
      setFloatingCollapsed(key, false, defaultSize);
      bringFloatingToFront(key, defaultSize);
      void closeAppModal();
      return;
    }
    if (placement === "status-bar") {
      const unsubscribe = router.subscribe("onResolved", () => {
        if (!isAppModalPage(router.state.location.pathname)) {
          unsubscribe();
          usePluginLayoutStore.getState().setStatusPopoverOpenKey(key, null);
        }
      });
      void closeAppModal();
      return;
    }
    if (placement === "right-panel") {
      const returnTarget = getAppModalReturnThreadTarget();
      if (
        returnTarget?.kind === "server" &&
        returnTarget.threadRef.environmentId === props.environmentId
      ) {
        useRightPanelStore.getState().openPlugin(returnTarget.threadRef, id);
        void closeAppModal();
      } else {
        toastManager.add({
          type: "info",
          title: gt`Open a thread on this environment`,
          description: gt`Right-panel plugins open beside an active thread on the same environment.`,
        });
      }
      return;
    }
    void navigate({
      to: "/plugins/$environmentId/$pluginId",
      params: {
        environmentId: props.environmentId,
        pluginId: id,
      },
    });
  };

  const handleDelete = async () => {
    if (busy || !canDelete) return;
    const message = `${gt`Delete "${{ name: props.plugin.manifest.name }}"?`}\n${gt`This removes the plugin and its saved state.`}`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (!confirmed) return;
    setBusy(true);
    const result = await deletePlugin({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.manifest.id },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not delete plugin`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (statusPopoverOpenKey === key) {
      setStatusPopoverOpenKey(null);
    }
    toastManager.add({
      type: "success",
      title: gt`Deleted "${{ name: props.plugin.manifest.name }}"`,
    });
  };

  return (
    <SettingsRow
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <PluginIconGlyph
            icon={props.plugin.manifest.icon}
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 wrap-anywhere">{props.plugin.manifest.name}</span>
          <Badge variant="outline" size="sm">
            {`v${props.plugin.manifest.version}`}
          </Badge>
          {props.plugin.lastError ? (
            <Badge variant="error" size="sm">
              <T>Error</T>
            </Badge>
          ) : null}
        </span>
      }
      description={
        props.plugin.manifest.description ? (
          <span className="wrap-anywhere">{props.plugin.manifest.description}</span>
        ) : undefined
      }
      status={
        props.plugin.lastError ? (
          <p className="line-clamp-2 text-destructive wrap-anywhere">
            <T>
              Runtime error (untrusted output): <Var>{props.plugin.lastError.message}</Var>
            </T>
          </p>
        ) : undefined
      }
      control={
        <div className="flex items-center gap-2">
          <Select
            value={props.plugin.manifest.placement}
            disabled={busy || !canUpsert}
            onValueChange={(next) => {
              if (typeof next === "string") {
                void handlePlacementChange(next as PluginPlacement);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={gt`Placement for ${{ name: props.plugin.manifest.name }}`}
            >
              <SelectValue>
                {messages(PLACEMENT_LABELS[props.plugin.manifest.placement])}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {PLACEMENT_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {messages(option.label)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Switch
            checked={props.plugin.manifest.enabled}
            disabled={busy || !canUpsert}
            aria-label={gt`Enable ${{ name: props.plugin.manifest.name }}`}
            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
          />
        </div>
      }
    >
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 pb-2.5">
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!props.plugin.manifest.enabled}
          onClick={handleOpen}
        >
          <ExternalLinkIcon className="size-3" aria-hidden />
          <T>Open</T>
        </Button>
        <PluginInspectButton environmentId={props.environmentId} plugin={props.plugin} />
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() =>
            void launchPluginCreator({
              environmentId: props.environmentId,
              plugin: props.plugin,
              mode: "edit",
            })
          }
        >
          <WrenchIcon className="size-3" aria-hidden />
          <T>Edit with Plugin Creator</T>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost-destructive"
          disabled={busy || !canDelete}
          onClick={() => void handleDelete()}
        >
          <Trash2Icon className="size-3" aria-hidden />
          <T context="verb, delete the plugin">Delete</T>
        </Button>
      </div>
    </SettingsRow>
  );
}

function PluginInspectButton(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const gt = useGT();
  const readPlugin = useAtomCommand(pluginEnvironment.read, { reportFailure: false });
  const readState = useAtomCommand(pluginEnvironment.readState, { reportFailure: false });
  const setState = useAtomCommand(pluginEnvironment.setState, { reportFailure: false });
  const canSetState = useAtomValue(pluginEnvironment.setState.permissionAtom(props.environmentId));

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [clearingState, setClearingState] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const [htmlError, setHtmlError] = useState<string | null>(null);
  const [stateRecord, setStateRecord] = useState<PluginStateRecord | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const { copyToClipboard: copyHtml, isCopied: htmlCopied } = useCopyToClipboard();
  const requestIdRef = useRef(0);

  const loadDetails = async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setHtmlError(null);
    setStateError(null);
    const [bundleRes, stateRes] = await Promise.all([
      readPlugin({
        environmentId: props.environmentId,
        input: { pluginId: props.plugin.manifest.id },
      }),
      readState({
        environmentId: props.environmentId,
        input: { pluginId: props.plugin.manifest.id },
      }),
    ]);
    if (requestId !== requestIdRef.current) return;
    if (bundleRes._tag === "Failure") {
      const err = squashAtomCommandFailure(bundleRes);
      setHtmlError(thrownErrorMessage(err, m) ?? gt`Could not load plugin HTML.`);
    } else {
      setHtml(bundleRes.value.html);
    }
    if (stateRes._tag === "Failure") {
      const err = squashAtomCommandFailure(stateRes);
      setStateError(thrownErrorMessage(err, m) ?? gt`Could not load plugin state.`);
    } else {
      setStateRecord(stateRes.value);
    }
    setLoading(false);
  };

  const handleOpen = () => {
    setOpen(true);
    void loadDetails();
  };

  const handleClose = () => {
    requestIdRef.current += 1;
    setOpen(false);
  };

  const handleClearState = async () => {
    if (clearingState || !canSetState || stateRecord === null) return;
    setClearingState(true);
    const result = await setState({
      environmentId: props.environmentId,
      input: {
        pluginId: props.plugin.manifest.id,
        installationId: stateRecord.installationId,
        state: {},
        expectedRevision: stateRecord.revision,
      },
    });
    setClearingState(false);
    if (result._tag === "Failure") {
      const err = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not clear plugin state`,
        description: thrownErrorMessage(err, m) ?? undefined,
      });
      return;
    }
    if (result.value.ok) {
      setStateRecord({
        installationId: stateRecord.installationId,
        revision: result.value.revision,
        state: {},
      });
      toastManager.add({
        type: "success",
        title: gt`Plugin state cleared`,
      });
      return;
    }
    setStateRecord({
      installationId: stateRecord.installationId,
      revision: result.value.revision,
      state: result.value.state,
    });
    toastManager.add({
      type: "info",
      title: gt`Plugin state changed while inspecting`,
      description: gt`Loaded the latest state. Try clearing again if needed.`,
    });
  };

  const formattedState = stateRecord ? JSON.stringify(stateRecord.state, null, 2) : null;
  const hasStateKeys = stateRecord !== null && Object.keys(stateRecord.state).length > 0;
  const htmlBytes = html !== null ? pluginUtf8ByteLength(html) : null;

  return (
    <>
      <Button type="button" size="xs" variant="outline" onClick={handleOpen}>
        <EyeIcon className="size-3" aria-hidden />
        <T>Inspect</T>
      </Button>
      {open ? (
        <Dialog open onOpenChange={(nextOpen) => (!nextOpen ? handleClose() : undefined)}>
          <DialogPopup className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>{props.plugin.manifest.name}</DialogTitle>
              <DialogDescription>
                <span className="font-mono text-xs">{props.plugin.manifest.id}</span>
                {" · "}
                {`v${props.plugin.manifest.version}`}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {props.plugin.lastError ? (
                <section className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-foreground">
                      <T>Last error (untrusted runtime output)</T>
                    </h3>
                    <span className="font-mono text-2xs text-muted-foreground">
                      {`v${props.plugin.lastError.version}`}
                      {" · "}
                      {props.plugin.lastError.timestamp}
                    </span>
                  </div>
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-foreground">
                    {props.plugin.lastError.message}
                  </pre>
                </section>
              ) : null}

              <section className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold text-foreground">
                      <T>Saved state</T>
                    </h3>
                    {stateRecord !== null ? (
                      <Badge variant="outline" size="sm">
                        <T>
                          Revision <Var>{stateRecord.revision}</Var>
                        </T>
                      </Badge>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={
                      !canSetState || clearingState || stateRecord === null || !hasStateKeys
                    }
                    aria-busy={clearingState}
                    onClick={() => void handleClearState()}
                  >
                    <EraserIcon className="size-3" aria-hidden />
                    <T>Clear state</T>
                  </Button>
                </div>
                {loading && stateRecord === null && stateError === null ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    <T>Loading state…</T>
                  </p>
                ) : stateError !== null ? (
                  <p className="text-xs text-destructive" role="alert">
                    {stateError}
                  </p>
                ) : (
                  <pre className="max-h-48 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                    {formattedState}
                  </pre>
                )}
              </section>

              <section className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold text-foreground">
                      <T>HTML bundle</T>
                    </h3>
                    {htmlBytes !== null ? (
                      <span className="font-mono text-2xs text-muted-foreground">
                        {`${htmlBytes} B`}
                      </span>
                    ) : null}
                  </div>
                  {html !== null ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => copyHtml(html, undefined)}
                    >
                      {htmlCopied ? (
                        <CheckIcon className="size-3" aria-hidden />
                      ) : (
                        <CopyIcon className="size-3" aria-hidden />
                      )}
                      {htmlCopied ? <T>Copied</T> : <T>Copy HTML</T>}
                    </Button>
                  ) : null}
                </div>
                {loading && html === null && htmlError === null ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    <T>Loading HTML…</T>
                  </p>
                ) : htmlError !== null ? (
                  <p className="text-xs text-destructive" role="alert">
                    {htmlError}
                  </p>
                ) : (
                  <pre className="max-h-64 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap break-words">
                    {html}
                  </pre>
                )}
              </section>
            </DialogPanel>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={loading}
                onClick={() => void loadDetails()}
              >
                <RotateCcwIcon className="size-3.5" aria-hidden />
                <T>Refresh</T>
              </Button>
              <DialogClose render={<Button type="button" variant="outline" />}>
                <T>Close</T>
              </DialogClose>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}
