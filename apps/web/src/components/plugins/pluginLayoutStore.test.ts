import { EnvironmentId, PluginId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createJSONStorage } from "zustand/middleware";

import {
  formatPluginCountdown,
  formatPluginStatusLabel,
  pluginInstanceKey,
  usePluginLayoutStore,
} from "./pluginLayoutStore";

describe("pluginLayoutStore", () => {
  it("formats countdowns and clamps status text", () => {
    const now = 1_000_000;
    expect(formatPluginCountdown(now + 125_000, now)).toBe("02:05");
    expect(formatPluginCountdown(now + 3_665_000, now)).toBe("1:01:05");
    expect(formatPluginCountdown(now - 5_000, now)).toBe("00:00");

    expect(formatPluginStatusLabel({ text: "Focus", until: now + 90_000 }, now, false)).toBe(
      "Focus 01:30",
    );
    expect(formatPluginStatusLabel({ text: "Focus", until: now + 90_000 }, now, true)).toBe(
      "01:30",
    );

    const key = pluginInstanceKey(EnvironmentId.make("env-1"), PluginId.make("timer"));
    usePluginLayoutStore.getState().setRuntimeStatus(key, {
      text: "  123456789012345678901234567890  ",
      tone: "accent",
    });
    expect(usePluginLayoutStore.getState().statusByKey[key]?.text).toBe("123456789012345678901234");
    usePluginLayoutStore.getState().setRuntimeStatus(key, null);
    expect(usePluginLayoutStore.getState().statusByKey[key]).toBeUndefined();
  });

  it("persists clamped floating bounds, z-order across two widgets, collapse, and popover toggling", () => {
    const key = pluginInstanceKey(EnvironmentId.make("env-1"), PluginId.make("pomodoro-timer"));
    const key2 = pluginInstanceKey(EnvironmentId.make("env-1"), PluginId.make("notes"));
    const store = usePluginLayoutStore.getState();

    store.setFloatingPosition(key, 100, 120);
    store.setFloatingSize(key, 9999, 50);
    store.setFloatingCollapsed(key, true);
    store.bringFloatingToFront(key2);
    store.bringFloatingToFront(key);

    const state = usePluginLayoutStore.getState();
    const layout = state.floatingByKey[key];
    const layout2 = state.floatingByKey[key2];
    expect(layout?.x).toBe(100);
    expect(layout?.y).toBe(120);
    expect(layout?.width).toBe(900);
    expect(layout?.height).toBe(160);
    expect(layout?.collapsed).toBe(true);
    expect(layout!.zOrder).toBeGreaterThan(layout2!.zOrder);

    store.toggleStatusPopoverKey(key, { top: 40, right: 320 });
    expect(usePluginLayoutStore.getState().statusPopoverOpenKey).toBe(key);
    store.toggleStatusPopoverKey(key);
    expect(usePluginLayoutStore.getState().statusPopoverOpenKey).toBeNull();
  });

  it("migrates v1 persisted layouts without docked flag to docked right-column defaults", async () => {
    const key = pluginInstanceKey(EnvironmentId.make("env-1"), PluginId.make("pomodoro-timer"));
    const legacy = {
      state: {
        floatingByKey: {
          [key]: { x: 800, y: 400, width: 280, height: 220, collapsed: false, zOrder: 2 },
        },
        topZOrder: 2,
      },
      version: 1,
    };
    const storage = new Map<string, string>([["t3code:plugin-layout:v1", JSON.stringify(legacy)]]);
    usePluginLayoutStore.persist.setOptions({
      storage: createJSONStorage(() => ({
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => {
          storage.set(k, v);
        },
        removeItem: (k) => {
          storage.delete(k);
        },
      })),
    });
    await usePluginLayoutStore.persist.rehydrate();
    const migrated = usePluginLayoutStore.getState().floatingByKey[key];
    expect(migrated?.docked).toBe(true);
    expect(migrated?.x).toBeUndefined();
    expect(migrated?.y).toBeUndefined();
  });
});
