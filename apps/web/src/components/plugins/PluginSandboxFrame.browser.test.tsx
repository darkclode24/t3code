import { EnvironmentId, PluginId, type PluginSummary } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const harness = vi.hoisted(() => ({
  html: "",
  initialState: {} as Record<string, unknown>,
  initialRevision: 1,
  setStatePayloads: [] as Array<Record<string, unknown>>,
  nextSetStateResult: null as
    | { readonly ok: true; readonly revision: number }
    | {
        readonly ok: false;
        readonly conflict: true;
        readonly state: Record<string, unknown>;
        readonly revision: number;
      }
    | null,
  reportedErrors: [] as Array<Record<string, unknown>>,
  launchedCreator: [] as Array<Record<string, unknown>>,
}));

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (() => true) as never,
  };
});

vi.mock(import("~/state/query"), (() => ({
  useEnvironmentQuery: (atom: unknown) => {
    const key = String(atom ?? "");
    if (key.includes("read-state") || key === "state") {
      return {
        data: {
          installationId: "inst-1",
          revision: harness.initialRevision,
          state: harness.initialState,
        },
        dataUpdatedAt: 1,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: true,
        refresh: () => undefined,
      };
    }
    return {
      data: {
        manifest: {
          id: PluginId.make("test-widget"),
          installationId: "inst-1",
          name: "Test Widget",
          description: "Widget",
          icon: "puzzle",
          placement: "floating",
          enabled: true,
          version: 1,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        html: harness.html,
      },
      dataUpdatedAt: 1,
      error: null,
      failure: null,
      isPending: false,
      isSuccess: true,
      refresh: () => undefined,
    };
  },
})) as never);

vi.mock(import("~/state/plugins"), (() => ({
  pluginEnvironment: {
    bundleQuery: () => "bundle",
    stateQuery: () => "read-state",
    setState: Object.assign(
      { label: "environment-command:plugins:set-state" },
      { permissionAtom: () => "perm-write" },
    ),
    readState: { label: "environment-command:plugins:read-state" },
    reportError: { label: "environment-command:plugins:report-error" },
  },
})) as never);

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((command: { readonly label: string }) =>
    async (payload: { readonly input: Record<string, unknown> }) => {
      if (command.label === "environment-command:plugins:set-state") {
        harness.setStatePayloads.push(payload.input);
        const reply = harness.nextSetStateResult ?? {
          ok: true as const,
          revision: (payload.input.expectedRevision as number) + 1,
        };
        harness.nextSetStateResult = null;
        return { _tag: "Success", value: reply };
      }
      if (command.label === "environment-command:plugins:report-error") {
        harness.reportedErrors.push(payload.input);
        return { _tag: "Success", value: { recorded: true } };
      }
      return {
        _tag: "Success",
        value: {
          installationId: "inst-1",
          revision: harness.initialRevision,
          state: harness.initialState,
        },
      };
    }) as never,
}));

vi.mock(import("./usePluginCreatorBridge"), (() => ({
  usePluginCreatorBridge: () => async (input: Record<string, unknown>) => {
    harness.launchedCreator.push(input);
  },
})) as never);

import { pluginInstanceKey, usePluginLayoutStore } from "./pluginLayoutStore";
import { PluginSandboxFrame } from "./PluginSandboxFrame";

const environmentId = EnvironmentId.make("env-test");

const baseSummary: PluginSummary = {
  manifest: {
    id: PluginId.make("test-widget"),
    installationId: "inst-1",
    name: "Test Widget",
    description: "Widget",
    icon: "timer",
    placement: "floating",
    enabled: true,
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  stateRevision: 1,
};

function resetHarness(html: string, state: Record<string, unknown> = { count: 1 }) {
  harness.html = html;
  harness.initialState = state;
  harness.initialRevision = 1;
  harness.setStatePayloads = [];
  harness.nextSetStateResult = null;
  harness.reportedErrors = [];
  harness.launchedCreator = [];
}

describe("PluginSandboxFrame", () => {
  it("runs sandboxed with opaque origin, handles setState/CAS conflict reconciliation, setStatus, and unmount cleanup", async () => {
    resetHarness(`<!doctype html><html><body><script>
      window.t3Plugin.setStatus({ text: "Focus active", until: Date.now() + 60000, tone: "accent" });
      window.t3Plugin.onStateChange(function (next) {
        if (next && next.count === 9) {
          window.t3Plugin.setStatus({ text: "Synced 9", tone: "success" });
        }
      });
      (async function () {
        var initial = window.t3Plugin.getState("count");
        if (initial === 1) {
          await window.t3Plugin.setState({ count: 2 });
          await window.t3Plugin.setState({ count: 3 });
        }
      })();
    </script></body></html>`);

    const screen = await render(
      <PluginSandboxFrame
        environmentId={environmentId}
        plugin={baseSummary}
        placement="floating"
      />,
    );

    const frame = screen.getByTitle("Test Widget").element() as HTMLIFrameElement;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    // sandbox="allow-scripts" without allow-same-origin enforces an opaque origin.
    expect(frame.contentDocument).toBeNull();

    const key = pluginInstanceKey(environmentId, baseSummary.manifest.id);
    await expect
      .poll(() => usePluginLayoutStore.getState().statusByKey[key]?.text)
      .toBe("Focus active");
    await expect.poll(() => harness.setStatePayloads.length).toBe(2);
    expect(harness.setStatePayloads[0]?.expectedRevision).toBe(1);
    expect(harness.setStatePayloads[1]?.expectedRevision).toBe(2);

    // Trigger CAS conflict reconciliation via a third write after priming conflict response.
    harness.nextSetStateResult = {
      ok: false,
      conflict: true,
      state: { count: 9 },
      revision: 5,
    };
    resetHarness(
      `<!doctype html><html><body><script>
        window.t3Plugin.onStateChange(function (next) {
          if (next && next.count === 9) {
            window.t3Plugin.setStatus({ text: "Synced 9", tone: "success" });
          }
        });
        void window.t3Plugin.setState("count", 4);
      </script></body></html>`,
    );
    harness.nextSetStateResult = {
      ok: false,
      conflict: true,
      state: { count: 9 },
      revision: 5,
    };

    await screen.rerender(
      <PluginSandboxFrame
        environmentId={environmentId}
        plugin={{ ...baseSummary, manifest: { ...baseSummary.manifest, version: 2 } }}
        placement="floating"
      />,
    );

    await expect
      .poll(() => usePluginLayoutStore.getState().statusByKey[key]?.text)
      .toBe("Synced 9");

    await screen.unmount();
    expect(usePluginLayoutStore.getState().statusByKey[key]).toBeUndefined();
  });

  it("shows an inline error banner with Reload, Copy error, and Fix actions and reports runtime errors", async () => {
    resetHarness(`<!doctype html><html><body><script>
      throw new Error("Boom in widget");
    </script></body></html>`);

    await using screen = await render(
      <PluginSandboxFrame
        environmentId={environmentId}
        plugin={{ ...baseSummary, manifest: { ...baseSummary.manifest, version: 3 } }}
        placement="floating"
      />,
    );

    await expect.element(screen.getByText(/Boom in widget/)).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Copy error" })).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Fix with Plugin Creator" }))
      .toBeInTheDocument();
    await expect.poll(() => harness.reportedErrors.length).toBe(1);
  });

  it("disconnects bridge cleanly when plugin code attempts top/self navigation", async () => {
    const replacement = `data:text/html,${encodeURIComponent("<p>Navigated</p>")}`;
    resetHarness(`<!doctype html><html><body><script>
      setTimeout(function () { location.href = ${JSON.stringify(replacement)}; }, 30);
    </script></body></html>`);

    await using screen = await render(
      <PluginSandboxFrame
        environmentId={environmentId}
        plugin={{ ...baseSummary, manifest: { ...baseSummary.manifest, version: 4 } }}
        placement="floating"
      />,
    );

    await expect
      .element(screen.getByText("Plugin frame navigated away and was stopped."))
      .toBeInTheDocument();
  });

  it("unmounts an unresponsive iframe when heartbeat times out and shows manual Reload without auto-retrying", async () => {
    resetHarness(`<!doctype html><html><body><script>
      var origDispatch = window.dispatchEvent.bind(window);
      window.dispatchEvent = function (event) {
        if (event && event.type === "message" && event.data && event.data.type === "heartbeat") {
          return false;
        }
        return origDispatch(event);
      };
    </script></body></html>`);

    await using screen = await render(
      <PluginSandboxFrame
        environmentId={environmentId}
        plugin={{ ...baseSummary, manifest: { ...baseSummary.manifest, version: 5 } }}
        placement="floating"
        heartbeatTimeoutMs={250}
      />,
    );

    const key = pluginInstanceKey(environmentId, baseSummary.manifest.id);
    await expect
      .element(screen.getByText(/This plugin stopped responding and was stopped/))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(document.querySelector("iframe")).toBeNull();
    await expect.poll(() => harness.reportedErrors.length).toBe(1);
    expect(usePluginLayoutStore.getState().reloadNonceByKey[key] ?? 0).toBe(0);

    await screen.getByRole("button", { name: "Reload" }).click();
    await expect.poll(() => usePluginLayoutStore.getState().reloadNonceByKey[key]).toBe(1);
    expect(harness.reportedErrors.length).toBe(1);
  });
});
