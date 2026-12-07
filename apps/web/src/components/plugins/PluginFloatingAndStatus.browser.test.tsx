import { EnvironmentId, PluginId, type PluginSummary } from "@t3tools/contracts";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const envId = EnvironmentId.make("env-overlay");

const makePlugin = (
  id: string,
  name: string,
  placement: "floating" | "status-bar",
  defaultSize: { readonly width: number; readonly height: number } = { width: 280, height: 220 },
): PluginSummary => ({
  manifest: {
    id: PluginId.make(id),
    installationId: `inst-${id}`,
    name,
    description: `${name} description`,
    icon: "timer",
    placement,
    enabled: true,
    version: 1,
    defaultSize,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  stateRevision: 0,
});

const overlayHarness = vi.hoisted(() => ({
  plugins: [] as Array<PluginSummary>,
  suspended: false,
  sandboxMountCount: 0,
  iframeMountCount: 0,
  hostWheelById: new Map<string, (deltaY: number, deltaMode: number) => void>(),
}));

vi.mock(import("./pluginLayoutStore"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useActiveOverlayEnvironmentId: () => envId,
    usePluginFramesSuspended: () => overlayHarness.suspended,
    useEnvironmentPluginCatalog: () => ({
      environmentId: envId,
      plugins: overlayHarness.plugins,
      degraded: [],
      hasInitialSnapshot: true,
      isPending: false,
      error: null,
    }),
  };
});

vi.mock(import("./PluginSandboxFrame"), () => ({
  PluginSandboxFrame: (props: {
    readonly plugin: PluginSummary;
    readonly onHostWheel?: ((deltaY: number, deltaMode: number) => void) | undefined;
  }) => {
    overlayHarness.sandboxMountCount += 1;
    if (props.onHostWheel) {
      overlayHarness.hostWheelById.set(props.plugin.manifest.id, props.onHostWheel);
    } else {
      overlayHarness.hostWheelById.delete(props.plugin.manifest.id);
    }
    useEffect(() => {
      overlayHarness.iframeMountCount += 1;
    }, []);
    return (
      <div data-testid={`mock-frame-${props.plugin.manifest.id}`}>
        frame-body:{props.plugin.manifest.id}
      </div>
    );
  },
}));

vi.mock(import("./PluginHostActionsMenu"), (() => ({
  PluginHostActionsMenu: () => null,
})) as never);

vi.mock(import("@effect/atom-react"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAtomValue: (() => true) as never,
  };
});

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success", value: {} })) as never,
}));

import { pluginInstanceKey, usePluginLayoutStore } from "./pluginLayoutStore";
import { PluginFloatingWidgets } from "./PluginFloatingWidgets";
import { PluginStatusPills, PluginStatusPopoverHost } from "./PluginStatusPills";

describe("PluginFloatingWidgets & PluginStatusPills", () => {
  it("keeps floating body inert and non-zero inside hidden wrapper when collapsed while preserving status badge", async () => {
    const widget = makePlugin("pomodoro", "Pomodoro Timer", "floating");
    const key = pluginInstanceKey(envId, widget.manifest.id);
    usePluginLayoutStore.getState().setFloatingDocked(key, false, { x: 100, y: 120 });
    usePluginLayoutStore.getState().setFloatingCollapsed(key, false);
    usePluginLayoutStore.getState().setRuntimeStatus(key, { text: "Focus", tone: "accent" });

    await using screen = await render(
      <PluginFloatingWidgets environmentId={envId} plugins={[widget]} />,
    );

    await expect.element(screen.getByText("Pomodoro Timer")).toBeInTheDocument();
    await expect.element(screen.getByText("Focus")).toBeInTheDocument();
    await expect.element(screen.getByTestId("mock-frame-pomodoro")).toBeInTheDocument();

    await screen.getByRole("button", { name: "Collapse Pomodoro Timer" }).click();

    const frameEl = screen.getByTestId("mock-frame-pomodoro").element();
    const inertWrapper = frameEl.closest("[inert]");
    expect(inertWrapper).not.toBeNull();
    expect(inertWrapper?.getAttribute("aria-hidden")).toBe("true");
    expect((inertWrapper as HTMLElement).getBoundingClientRect().width).toBeGreaterThanOrEqual(278);
    expect((inertWrapper as HTMLElement).style.height).toBe("220px");
    await expect.element(screen.getByText("Focus")).toBeInTheDocument();
  });

  it("caps status pills at 2 with overflow menu and toggles popover without remounting the plugin frame", async () => {
    const plugins = [
      makePlugin("p1", "Pill One", "status-bar"),
      makePlugin("p2", "Pill Two", "status-bar"),
      makePlugin("p3", "Pill Three", "status-bar"),
    ];
    overlayHarness.plugins = plugins;
    overlayHarness.suspended = false;
    overlayHarness.sandboxMountCount = 0;
    usePluginLayoutStore.getState().setStatusPopoverOpenKey(null);
    usePluginLayoutStore
      .getState()
      .setRuntimeStatus(pluginInstanceKey(envId, PluginId.make("p1")), {
        text: "Running",
        tone: "success",
      });

    await using screen = await render(
      <>
        <PluginStatusPills />
        <PluginStatusPopoverHost environmentId={envId} plugins={plugins} />
      </>,
    );

    expect(overlayHarness.sandboxMountCount).toBe(3);
    await expect
      .element(screen.getByRole("button", { name: "More status bar plugins" }))
      .toHaveTextContent("+1");

    await screen.getByRole("button", { name: /Running/ }).click();
    const key1 = pluginInstanceKey(envId, PluginId.make("p1"));
    expect(usePluginLayoutStore.getState().statusPopoverOpenKey).toBe(key1);
    expect(overlayHarness.sandboxMountCount).toBe(3);
  });

  it("snaps floating widgets to the chat right column, reorders by dragging, and detaches/re-snaps without remounting", async () => {
    const first = makePlugin("snap-a", "Alpha Widget", "floating");
    const second = makePlugin("snap-b", "Beta Widget", "floating");
    const keyA = pluginInstanceKey(envId, first.manifest.id);
    const keyB = pluginInstanceKey(envId, second.manifest.id);

    const anchorLeft = Math.max(300, window.innerWidth - 260 - 12);
    overlayHarness.sandboxMountCount = 0;
    usePluginLayoutStore.setState({
      floatingByKey: {},
      dockedOrder: [],
      rightColumnAnchor: {
        left: anchorLeft,
        width: 260,
        columnTop: 60,
        startY: 180,
        columnBottom: 760,
      },
    });

    await using _screen = await render(
      <PluginFloatingWidgets environmentId={envId} plugins={[first, second]} />,
    );

    const cardA = document.querySelector<HTMLElement>('[data-plugin-floating-card="snap-a"]')!;
    const cardB = document.querySelector<HTMLElement>('[data-plugin-floating-card="snap-b"]')!;
    expect(cardA.dataset.pluginDocked).toBe("true");
    expect(cardB.dataset.pluginDocked).toBe("true");
    expect(cardA.style.left).toBe(`${anchorLeft}px`);
    expect(cardA.style.width).toBe("260px");
    expect(cardA.style.top).toBe("180px");
    // 180 + (220 body + 32 header) + 12 gap = 444
    expect(cardB.style.top).toBe("444px");
    const initialMounts = overlayHarness.sandboxMountCount;

    // Drag Beta Widget above Alpha Widget inside the right column to reorder.
    const headerB = cardB.querySelector<HTMLElement>('[role="toolbar"]')!;
    headerB.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: anchorLeft + 60,
        clientY: 460,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: anchorLeft + 60,
        clientY: 150,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: anchorLeft + 60,
        clientY: 150,
      }),
    );

    await expect
      .poll(() => usePluginLayoutStore.getState().dockedOrder.slice(0, 2))
      .toEqual([keyB, keyA]);
    await expect.poll(() => cardB.style.top).toBe("180px");
    await expect.poll(() => cardA.style.top).toBe("444px");
    expect(overlayHarness.sandboxMountCount).toBe(initialMounts);

    // Drag Beta Widget far left to detach into free-floating mode.
    headerB.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: anchorLeft + 60,
        clientY: 196,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: 40,
        clientY: 220,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: 40,
        clientY: 220,
      }),
    );

    await expect.poll(() => cardB.dataset.pluginDocked).toBe("false");
    await expect.poll(() => cardA.style.top).toBe("180px");
    expect(overlayHarness.sandboxMountCount).toBe(initialMounts);

    // Drag Beta Widget back into the right column to snap it back below Alpha Widget.
    headerB.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 3,
        clientX: 40,
        clientY: 220,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 3,
        clientX: anchorLeft + 60,
        clientY: 500,
      }),
    );
    headerB.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 3,
        clientX: anchorLeft + 60,
        clientY: 500,
      }),
    );

    await expect.poll(() => cardB.dataset.pluginDocked).toBe("true");
    await expect.poll(() => cardB.style.top).toBe("444px");
    expect(overlayHarness.sandboxMountCount).toBe(initialMounts);

    // Opening the right panel or closing inline thread details clears rightColumnAnchor:
    // docked widgets hide automatically (inert/invisible) without remounting, then restore.
    usePluginLayoutStore.getState().setRightColumnAnchor(null);
    await expect.poll(() => cardA.dataset.pluginHidden).toBe("true");
    await expect.poll(() => cardB.dataset.pluginHidden).toBe("true");
    expect(cardA.hasAttribute("inert")).toBe(true);
    expect(overlayHarness.sandboxMountCount).toBe(initialMounts);

    usePluginLayoutStore.getState().setRightColumnAnchor({
      left: anchorLeft,
      width: 260,
      columnTop: 60,
      startY: 180,
      columnBottom: 760,
    });
    await expect.poll(() => cardA.dataset.pluginHidden).toBe("false");
    await expect.poll(() => cardB.dataset.pluginHidden).toBe("false");
    expect(overlayHarness.sandboxMountCount).toBe(initialMounts);

    usePluginLayoutStore.getState().setRightColumnAnchor(null);
  });

  it("scrolls three tall docked widgets with host and iframe wheel, clips to dock band, preserves iframe mounts, and shifts lower cards live during vertical resize", async () => {
    const w1 = makePlugin("tall-1", "Tall One", "floating", { width: 280, height: 300 });
    const w2 = makePlugin("tall-2", "Tall Two", "floating", { width: 280, height: 300 });
    const w3 = makePlugin("tall-3", "Tall Three", "floating", { width: 280, height: 300 });

    const anchorLeft = Math.max(300, window.innerWidth - 260 - 12);
    overlayHarness.iframeMountCount = 0;
    overlayHarness.hostWheelById.clear();
    usePluginLayoutStore.setState({
      floatingByKey: {},
      dockedOrder: [],
      rightColumnAnchor: {
        left: anchorLeft,
        width: 260,
        columnTop: 60,
        startY: 160,
        columnBottom: 600,
      },
    });

    await using _screen = await render(
      <PluginFloatingWidgets environmentId={envId} plugins={[w1, w2, w3]} />,
    );

    const card1 = document.querySelector<HTMLElement>('[data-plugin-floating-card="tall-1"]')!;
    const card2 = document.querySelector<HTMLElement>('[data-plugin-floating-card="tall-2"]')!;
    const card3 = document.querySelector<HTMLElement>('[data-plugin-floating-card="tall-3"]')!;

    expect(overlayHarness.iframeMountCount).toBe(3);

    // Each card keeps its full 300px body height (332px outer), not clamped by remainingHeight.
    // startY=160; card1=160..492; card2=504..836 (partially clipped at 600); card3=848..1180 (clipped out).
    expect(card1.style.top).toBe("160px");
    expect(card2.style.top).toBe("504px");
    expect(card3.style.top).toBe("848px");
    expect(card1.style.clipPath).toBe("");
    expect(card2.style.clipPath).toBe("inset(0px 0px 236px round 16px)");
    expect(card3.className).toContain("invisible");
    expect(card3.className).toContain("pointer-events-none");
    expect(document.querySelector("[data-plugin-dock-scroll-area]")).not.toBeNull();
    expect(document.querySelector("[data-plugin-dock-scrollbar]")).not.toBeNull();

    // Host wheel on card1 scrolls the dock down by 200px.
    card1.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 200, deltaMode: 0 }),
    );
    await expect.poll(() => card1.style.top).toBe("-40px");
    await expect.poll(() => card1.style.clipPath).toBe("inset(200px 0px 0px round 16px)");
    await expect.poll(() => card2.style.top).toBe("304px");
    await expect.poll(() => card2.style.clipPath).toBe("inset(0px 0px 36px round 16px)");
    expect(overlayHarness.iframeMountCount).toBe(3);

    // Forwarded iframe wheel (deltaMode=1 => 10 * 16 = 160px) scrolls further down to 360px total.
    const onHostWheel2 = overlayHarness.hostWheelById.get("tall-2");
    expect(onHostWheel2).toBeDefined();
    onHostWheel2!(10, 1);
    await expect.poll(() => card1.style.top).toBe("-200px");
    await expect.poll(() => card1.className).toContain("invisible");
    await expect.poll(() => card2.style.top).toBe("144px");
    await expect.poll(() => card2.style.clipPath).toBe("inset(16px 0px 0px round 16px)");
    await expect.poll(() => card3.style.top).toBe("488px");
    await expect.poll(() => card3.className).not.toContain("invisible");
    expect(overlayHarness.iframeMountCount).toBe(3);

    // Scroll back to top before testing live vertical resize.
    const scrollArea = document.querySelector<HTMLElement>("[data-plugin-dock-scroll-area]")!;
    scrollArea.dispatchEvent(
      new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -500, deltaMode: 0 }),
    );
    await expect.poll(() => card1.style.top).toBe("160px");
    await expect.poll(() => card2.style.top).toBe("504px");

    // Vertical resize of card1 shifts card2 and card3 live on pointermove before pointerup.
    const resizeHandle1 = card1.querySelector<HTMLElement>('[role="presentation"]')!;
    resizeHandle1.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: anchorLeft + 100,
        clientY: 490,
      }),
    );
    resizeHandle1.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: anchorLeft + 100,
        clientY: 550,
      }),
    );

    // card1 grew by +60px (300 -> 360), so card2 shifts 504 -> 564 and card3 shifts 848 -> 908 BEFORE pointerup.
    await expect.poll(() => card2.style.top).toBe("564px");
    await expect.poll(() => card3.style.top).toBe("908px");

    resizeHandle1.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: anchorLeft + 100,
        clientY: 550,
      }),
    );
    await expect.poll(() => card2.style.top).toBe("564px");
    expect(overlayHarness.iframeMountCount).toBe(3);

    // Detach and re-snap card1 without remounting any iframe.
    const header1 = card1.querySelector<HTMLElement>('[role="toolbar"]')!;
    header1.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 12,
        clientX: anchorLeft + 60,
        clientY: 176,
      }),
    );
    header1.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 12,
        clientX: 40,
        clientY: 200,
      }),
    );
    header1.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 12,
        clientX: 40,
        clientY: 200,
      }),
    );
    await expect.poll(() => card1.dataset.pluginDocked).toBe("false");
    expect(overlayHarness.iframeMountCount).toBe(3);

    header1.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerId: 13,
        clientX: 40,
        clientY: 200,
      }),
    );
    header1.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        button: 0,
        pointerId: 13,
        clientX: anchorLeft + 60,
        clientY: 176,
      }),
    );
    header1.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 13,
        clientX: anchorLeft + 60,
        clientY: 176,
      }),
    );
    await expect.poll(() => card1.dataset.pluginDocked).toBe("true");
    expect(overlayHarness.iframeMountCount).toBe(3);

    usePluginLayoutStore.getState().setRightColumnAnchor(null);
  });
});
