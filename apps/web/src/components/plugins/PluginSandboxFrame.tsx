import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PLUGIN_STATE_MAX_BYTES,
  pluginUtf8ByteLength,
  type EnvironmentId,
  type PluginPlacement,
  type PluginStateBlob,
  type PluginSummary,
} from "@t3tools/contracts";
import {
  composePluginDocument,
  parsePluginBridgeInbound,
  type PluginBridgeOutboundMessage,
  type PluginBridgeSetStateResponse,
} from "@t3tools/shared/pluginSandbox";
import { T, useGT } from "gt-react";
import { AlertCircleIcon, CopyIcon, RotateCcwIcon, WrenchIcon } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { cn, randomUUID } from "~/lib/utils";
import { pluginEnvironment } from "~/state/plugins";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { attachMcpAppDocumentLink } from "../chat/mcpAppDocumentLink";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { pluginInstanceKey, usePluginLayoutStore } from "./pluginLayoutStore";
import { usePluginCreatorBridge } from "./usePluginCreatorBridge";

const TOAST_COOLDOWN_MS = 10_000;
const ERROR_REPORT_COOLDOWN_MS = 10_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;
const HEARTBEAT_PING_INTERVAL_MS = 2_500;
const COOLDOWN_MAP_PRUNE_THRESHOLD = 128;

const lastToastAtByPlugin = new Map<string, number>();
const lastToastSignatureAt = new Map<string, number>();
const lastErrorReportedAtByVersion = new Map<string, number>();

function pruneStaleCooldowns(map: Map<string, number>, cutoff: number): void {
  if (map.size < COOLDOWN_MAP_PRUNE_THRESHOLD) return;
  for (const [key, ts] of map) {
    if (ts < cutoff) map.delete(key);
  }
}

function showPluginToastRateLimited(options: {
  readonly scopeKey: string;
  readonly pluginName: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly type?: "info" | "success" | "warning" | "error" | undefined;
}) {
  const now = Date.now();
  const lastPluginToast = lastToastAtByPlugin.get(options.scopeKey) ?? 0;
  if (now - lastPluginToast < TOAST_COOLDOWN_MS) return;

  const dedupKey = `${options.scopeKey}:${options.title}:${options.description ?? ""}`;
  const lastSignature = lastToastSignatureAt.get(dedupKey) ?? 0;
  if (now - lastSignature < TOAST_COOLDOWN_MS) return;

  pruneStaleCooldowns(lastToastAtByPlugin, now - TOAST_COOLDOWN_MS);
  pruneStaleCooldowns(lastToastSignatureAt, now - TOAST_COOLDOWN_MS);
  lastToastAtByPlugin.set(options.scopeKey, now);
  lastToastSignatureAt.set(dedupKey, now);
  toastManager.add({
    title: `${options.pluginName}: ${options.title}`,
    ...(options.description ? { description: options.description } : {}),
    type: options.type ?? "info",
  });
}

function applyStatePatch(
  base: PluginStateBlob,
  patch: Readonly<Record<string, unknown>> | undefined,
  deleteKeys: ReadonlyArray<string> | undefined,
): PluginStateBlob {
  const next: Record<string, unknown> = { ...base };
  if (patch !== undefined) {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) {
        next[key] = value;
      }
    }
  }
  if (deleteKeys !== undefined) {
    for (const key of deleteKeys) {
      delete next[key];
    }
  }
  return next as PluginStateBlob;
}

class PluginSandboxErrorBoundary extends Component<
  {
    readonly onReset: () => void;
    readonly children: ReactNode;
  },
  { readonly caught: Error | null }
> {
  override state = { caught: null as Error | null };

  static getDerivedStateFromError(caught: Error) {
    return { caught };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {}

  override render() {
    if (this.state.caught !== null) {
      return (
        <PluginErrorFallbackView
          message={this.state.caught.message}
          onReload={() => {
            this.setState({ caught: null });
            this.props.onReset();
          }}
        />
      );
    }
    return this.props.children;
  }
}

function PluginErrorFallbackView(props: {
  readonly message: string;
  readonly onReload: () => void;
}) {
  return (
    <div className="flex h-full min-h-24 flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground">
      <AlertCircleIcon className="size-4 text-destructive" />
      <p className="max-w-full break-words text-foreground">
        {props.message || <T>Plugin frame failed to render.</T>}
      </p>
      <Button size="xs" variant="outline" onClick={props.onReload}>
        <RotateCcwIcon className="size-3" />
        <T>Reload</T>
      </Button>
    </div>
  );
}

interface MountedDocumentSnapshot {
  readonly key: string;
  readonly compiledDoc: string;
  readonly proofNonce: string;
  readonly initialState: PluginStateBlob;
  readonly initialRevision: number;
  readonly initialTheme: ReturnType<typeof useHtmlRenderTheme>;
}

function buildMountedDocumentSnapshot(input: {
  readonly key: string;
  readonly html: string;
  readonly initialState: PluginStateBlob;
  readonly initialRevision: number;
  readonly placement: PluginPlacement;
  readonly theme: ReturnType<typeof useHtmlRenderTheme>;
}): MountedDocumentSnapshot {
  const proofNonce = randomUUID();
  const compiledDoc = composePluginDocument({
    html: input.html,
    proofNonce,
    initialState: input.initialState,
    stateRevision: input.initialRevision,
    placement: input.placement,
    theme: input.theme,
  });
  return {
    key: input.key,
    compiledDoc,
    proofNonce,
    initialState: input.initialState,
    initialRevision: input.initialRevision,
    initialTheme: input.theme,
  };
}

export function PluginSandboxFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly placement: PluginPlacement;
  readonly className?: string | undefined;
  readonly heartbeatTimeoutMs?: number | undefined;
}) {
  const mountKey = `${props.environmentId}:${props.plugin.manifest.id}:${props.plugin.manifest.installationId}:${props.plugin.manifest.version}`;
  const reloadNonce = usePluginLayoutStore(
    (s) =>
      s.reloadNonceByKey[pluginInstanceKey(props.environmentId, props.plugin.manifest.id)] ?? 0,
  );
  const bumpReloadNonce = usePluginLayoutStore((s) => s.bumpReloadNonce);

  return (
    <PluginSandboxErrorBoundary
      key={`${mountKey}:${reloadNonce}`}
      onReset={() =>
        bumpReloadNonce(pluginInstanceKey(props.environmentId, props.plugin.manifest.id))
      }
    >
      <PluginSandboxFrameInner
        key={`${mountKey}:${reloadNonce}`}
        environmentId={props.environmentId}
        plugin={props.plugin}
        placement={props.placement}
        className={props.className}
        heartbeatTimeoutMs={props.heartbeatTimeoutMs}
      />
    </PluginSandboxErrorBoundary>
  );
}

function PluginSandboxFrameInner(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly placement: PluginPlacement;
  readonly className?: string | undefined;
  readonly heartbeatTimeoutMs?: number | undefined;
}) {
  const gt = useGT();
  const theme = useHtmlRenderTheme();
  const pluginKey = pluginInstanceKey(props.environmentId, props.plugin.manifest.id);
  const launchPluginCreator = usePluginCreatorBridge();
  const setRuntimeStatus = usePluginLayoutStore((s) => s.setRuntimeStatus);
  const bumpReloadNonce = usePluginLayoutStore((s) => s.bumpReloadNonce);

  const canWriteState = useAtomValue(
    pluginEnvironment.setState.permissionAtom(props.environmentId),
  );
  const setStateCmd = useAtomCommand(pluginEnvironment.setState, { reportFailure: false });
  const readStateCmd = useAtomCommand(pluginEnvironment.readState, { reportFailure: false });
  const reportErrorCmd = useAtomCommand(pluginEnvironment.reportError, { reportFailure: false });

  const bundleQuery = useEnvironmentQuery(
    pluginEnvironment.bundleQuery({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.manifest.id },
    }),
  );
  const initialStateQuery = useEnvironmentQuery(
    pluginEnvironment.stateQuery({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.manifest.id },
    }),
  );

  const [mountedDoc, setMountedDoc] = useState<MountedDocumentSnapshot | null>(() => {
    if (bundleQuery.data === null || initialStateQuery.data === null) return null;
    return buildMountedDocumentSnapshot({
      key: `${props.plugin.manifest.installationId}:${props.plugin.manifest.version}`,
      html: bundleQuery.data.html,
      initialState: initialStateQuery.data.state,
      initialRevision: initialStateQuery.data.revision,
      placement: props.placement,
      theme,
    });
  });
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [unresponsive, setUnresponsive] = useState(false);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const linkRef = useRef<ReturnType<typeof attachMcpAppDocumentLink> | null>(null);
  const bridgeReadyRef = useRef(false);
  const disposedRef = useRef(false);
  const latestStateRef = useRef<PluginStateBlob>({});
  const latestRevisionRef = useRef(0);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());
  const latestThemeRef = useRef(theme);
  const sentThemeRef = useRef(mountedDoc?.initialTheme ?? theme);
  const lastAliveAtRef = useRef(0);
  const heartbeatSeqRef = useRef(0);

  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => {
      toastManager.add({ type: "success", title: gt`Copied plugin error` });
    },
    onError: () => {
      toastManager.add({ type: "error", title: gt`Failed to copy error` });
    },
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- freezes the first loaded bundle+state into one immutable srcDoc snapshot without mutating state during render
  useEffect(() => {
    if (mountedDoc !== null || bundleQuery.data === null || initialStateQuery.data === null) return;
    const nextSnapshot = buildMountedDocumentSnapshot({
      key: `${props.plugin.manifest.installationId}:${props.plugin.manifest.version}`,
      html: bundleQuery.data.html,
      initialState: initialStateQuery.data.state,
      initialRevision: initialStateQuery.data.revision,
      placement: props.placement,
      theme: latestThemeRef.current,
    });
    sentThemeRef.current = nextSnapshot.initialTheme;
    setMountedDoc(nextSnapshot);
  }, [
    bundleQuery.data,
    initialStateQuery.data,
    mountedDoc,
    props.placement,
    props.plugin.manifest.installationId,
    props.plugin.manifest.version,
  ]);

  const postToIframe = useStableCallback((message: PluginBridgeOutboundMessage) => {
    if (!bridgeReadyRef.current || linkRef.current === null) return;
    linkRef.current.post(message);
  });

  const notePluginError = useStableCallback((message: string) => {
    setRuntimeError((prev) => prev ?? message);
    const cooldownKey = `${props.environmentId}:${props.plugin.manifest.installationId}:${props.plugin.manifest.version}`;
    const now = Date.now();
    if (now - (lastErrorReportedAtByVersion.get(cooldownKey) ?? 0) < ERROR_REPORT_COOLDOWN_MS) {
      return;
    }
    pruneStaleCooldowns(lastErrorReportedAtByVersion, now - ERROR_REPORT_COOLDOWN_MS);
    lastErrorReportedAtByVersion.set(cooldownKey, now);
    void reportErrorCmd({
      environmentId: props.environmentId,
      input: {
        pluginId: props.plugin.manifest.id,
        installationId: props.plugin.manifest.installationId,
        version: props.plugin.manifest.version,
        message: message.slice(0, 1024),
      },
    });
  });

  const handleSetStateRequest = useStableCallback(
    (id: string, patch?: Readonly<Record<string, unknown>>, deleteKeys?: ReadonlyArray<string>) => {
      const executeWrite = async () => {
        if (disposedRef.current) return;
        let result: PluginBridgeSetStateResponse;
        if (!canWriteState) {
          result = { ok: false, error: gt`Write permission is required to save plugin state.` };
        } else {
          const candidate = applyStatePatch(latestStateRef.current, patch, deleteKeys);
          const encodedBytes = pluginUtf8ByteLength(JSON.stringify(candidate));
          if (encodedBytes > PLUGIN_STATE_MAX_BYTES) {
            result = {
              ok: false,
              error: gt`Plugin state exceeds ${PLUGIN_STATE_MAX_BYTES} bytes.`,
            };
          } else {
            const response = await setStateCmd({
              environmentId: props.environmentId,
              input: {
                pluginId: props.plugin.manifest.id,
                installationId: props.plugin.manifest.installationId,
                state: candidate,
                expectedRevision: latestRevisionRef.current,
              },
            });
            if (disposedRef.current) return;
            if (response._tag === "Failure") {
              const failure = squashAtomCommandFailure(response);
              result = {
                ok: false,
                error: thrownErrorMessage(failure, m) ?? gt`Failed to save plugin state.`,
              };
            } else if (response.value.ok) {
              latestStateRef.current = candidate;
              latestRevisionRef.current = response.value.revision;
              result = { ok: true, revision: response.value.revision };
            } else {
              latestStateRef.current = response.value.state;
              latestRevisionRef.current = response.value.revision;
              result = {
                ok: false,
                conflict: true,
                state: response.value.state,
                revision: response.value.revision,
              };
            }
          }
        }
        if (!disposedRef.current) {
          postToIframe({ t3Plugin: 1, type: "setStateResult", id, result });
        }
      };

      writeChainRef.current = writeChainRef.current.then(executeWrite, executeWrite);
    },
  );

  const attachFrame = useStableCallback((frame: HTMLIFrameElement) => {
    if (mountedDoc === null) return;
    frameRef.current = frame;
    disposedRef.current = false;
    bridgeReadyRef.current = false;
    latestStateRef.current = mountedDoc.initialState;
    latestRevisionRef.current = mountedDoc.initialRevision;

    const link = attachMcpAppDocumentLink(
      frame,
      mountedDoc.proofNonce,
      (data) => {
        const message = parsePluginBridgeInbound(data);
        if (message === undefined || disposedRef.current) return;
        lastAliveAtRef.current = Date.now();

        switch (message.type) {
          case "ready":
            bridgeReadyRef.current = true;
            if (latestThemeRef.current !== sentThemeRef.current) {
              sentThemeRef.current = latestThemeRef.current;
              link.post({
                t3Plugin: 1,
                type: "theme",
                theme: latestThemeRef.current,
              } satisfies PluginBridgeOutboundMessage);
            }
            if (latestRevisionRef.current !== mountedDoc.initialRevision) {
              link.post({
                t3Plugin: 1,
                type: "state",
                state: latestStateRef.current,
                stateRevision: latestRevisionRef.current,
              } satisfies PluginBridgeOutboundMessage);
            }
            return;
          case "heartbeatAck":
            return;
          case "setState":
            handleSetStateRequest(message.id, message.patch, message.deleteKeys);
            return;
          case "toast":
            showPluginToastRateLimited({
              scopeKey: pluginKey,
              pluginName: props.plugin.manifest.name,
              title: message.title,
              description: message.description,
              type: message.toastType,
            });
            return;
          case "status":
            setRuntimeStatus(pluginKey, message.status);
            return;
          case "error":
            notePluginError(message.message);
            return;
          case "keydown":
            frame.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: message.key,
                code: message.code,
                metaKey: message.metaKey,
                ctrlKey: message.ctrlKey,
                shiftKey: message.shiftKey,
                altKey: message.altKey,
                bubbles: true,
                cancelable: true,
              }),
            );
            return;
        }
      },
      (reason) => {
        bridgeReadyRef.current = false;
        setRuntimeError(
          reason === "navigated"
            ? gt`Plugin frame navigated away and was stopped.`
            : gt`Plugin bridge disconnected.`,
        );
      },
    );
    linkRef.current = link;

    return () => {
      disposedRef.current = true;
      bridgeReadyRef.current = false;
      linkRef.current = null;
      frameRef.current = null;
      link.dispose();
    };
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears live status badge when this frame unmounts
  useEffect(() => {
    return () => {
      setRuntimeStatus(pluginKey, null);
    };
  }, [pluginKey, setRuntimeStatus]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- 10s heartbeat watchdog unmounts unresponsive out-of-process frames
  useEffect(() => {
    if (mountedDoc === null || unresponsive) return;
    const timeoutMs = props.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    const intervalMs = Math.min(
      HEARTBEAT_PING_INTERVAL_MS,
      Math.max(50, Math.floor(timeoutMs / 3)),
    );
    lastAliveAtRef.current = Date.now();

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        lastAliveAtRef.current = Date.now();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const timer = window.setInterval(() => {
      if (disposedRef.current) return;
      if (document.visibilityState !== "visible") {
        lastAliveAtRef.current = Date.now();
        return;
      }
      if (Date.now() - lastAliveAtRef.current >= timeoutMs) {
        setUnresponsive(true);
        setRuntimeStatus(pluginKey, null);
        notePluginError(gt`Plugin stopped responding and was unloaded.`);
        return;
      }
      if (bridgeReadyRef.current) {
        heartbeatSeqRef.current += 1;
        postToIframe({
          t3Plugin: 1,
          type: "heartbeat",
          id: `hb-${heartbeatSeqRef.current}`,
        });
      }
    }, intervalMs);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.clearInterval(timer);
    };
  }, [
    gt,
    mountedDoc,
    notePluginError,
    pluginKey,
    postToIframe,
    props.heartbeatTimeoutMs,
    setRuntimeStatus,
    unresponsive,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs live theme changes into the running sandboxed iframe without reload
  useEffect(() => {
    latestThemeRef.current = theme;
    if (theme === sentThemeRef.current || !bridgeReadyRef.current) return;
    sentThemeRef.current = theme;
    postToIframe({ t3Plugin: 1, type: "theme", theme });
  }, [postToIframe, theme]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches cross-window state updates pushed via plugins.subscribe revision bumps
  useEffect(() => {
    if (mountedDoc === null) return;
    if (props.plugin.stateRevision <= latestRevisionRef.current) return;
    let cancelled = false;
    void readStateCmd({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.manifest.id },
    }).then((response) => {
      if (cancelled || disposedRef.current || response._tag !== "Success") return;
      if (response.value.revision <= latestRevisionRef.current) return;
      latestStateRef.current = response.value.state;
      latestRevisionRef.current = response.value.revision;
      postToIframe({
        t3Plugin: 1,
        type: "state",
        state: response.value.state,
        stateRevision: response.value.revision,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    mountedDoc,
    postToIframe,
    props.environmentId,
    props.plugin.manifest.id,
    props.plugin.stateRevision,
    readStateCmd,
  ]);

  if (bundleQuery.error !== null || initialStateQuery.error !== null) {
    return (
      <div
        className={cn(
          "flex h-full min-h-24 flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground",
          props.className,
        )}
      >
        <AlertCircleIcon className="size-4 text-destructive" />
        <p className="max-w-full break-words text-foreground">
          {bundleQuery.error ?? initialStateQuery.error}
        </p>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              bundleQuery.refresh();
              initialStateQuery.refresh();
            }}
          >
            <RotateCcwIcon className="size-3" />
            <T>Retry</T>
          </Button>
        </div>
      </div>
    );
  }

  if (mountedDoc === null) {
    return (
      <div
        className={cn(
          "flex h-full min-h-24 items-center justify-center p-3 text-xs text-muted-foreground",
          props.className,
        )}
      >
        <T>Loading plugin…</T>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "relative flex h-full min-h-0 w-full flex-col overflow-hidden",
        props.className,
      )}
    >
      {runtimeError !== null ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          <AlertCircleIcon className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{runtimeError}</span>
          <Button size="xs" variant="ghost" onClick={() => copyToClipboard(runtimeError)}>
            <CopyIcon className="size-3" />
            <T>Copy error</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void launchPluginCreator({
                environmentId: props.environmentId,
                plugin: props.plugin,
                mode: "fix",
                errorMessage: runtimeError,
              })
            }
          >
            <WrenchIcon className="size-3" />
            <T>Fix with Plugin Creator</T>
          </Button>
          <Button size="xs" variant="ghost" onClick={() => bumpReloadNonce(pluginKey)}>
            <RotateCcwIcon className="size-3" />
            <T>Reload</T>
          </Button>
        </div>
      ) : null}
      {/* srcdoc inherits parent CSP; sandbox="allow-scripts" keeps origin opaque. */}
      {!unresponsive ? (
        <iframe
          ref={attachFrame}
          srcDoc={mountedDoc.compiledDoc}
          sandbox="allow-scripts"
          title={props.plugin.manifest.name}
          className="block min-h-0 w-full flex-1 border-0 bg-background"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground">
          <AlertCircleIcon className="size-4 text-destructive" />
          <p className="max-w-full text-foreground">
            <T>This plugin stopped responding and was stopped. Reload to try again.</T>
          </p>
        </div>
      )}
    </div>
  );
}
