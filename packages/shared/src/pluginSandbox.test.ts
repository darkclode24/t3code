import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPluginThemeCss,
  composePluginDocument,
  parsePluginBridgeInbound,
  PLUGIN_STATUS_TEXT_MAX_CHARS,
} from "./pluginSandbox.ts";

const DARK_THEME = {
  appearance: "dark" as const,
  variables: {
    "--background": "#111111",
    "--foreground": "#eeeeee",
    "--font-sans": "Inter, sans-serif",
  },
};

describe("composePluginDocument", () => {
  it("normalizes missing and legacy doctypes and injects CSP + bootstrap before plugin scripts", () => {
    const noDoctype = composePluginDocument({
      html: "<html><head><script>window.__pluginRan = true;</script></head><body>Hi</body></html>",
      proofNonce: "proof-123",
      initialState: {},
      stateRevision: 1,
      placement: "floating",
      theme: DARK_THEME,
    });

    expect(noDoctype.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );

    const bomDoctype = composePluginDocument({
      html: '\uFEFF  <!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"><script>window.__pluginRan = true;</script>',
      proofNonce: "proof-456",
      initialState: {},
      stateRevision: 2,
      placement: "right-panel",
      theme: DARK_THEME,
    });

    expect(bomDoctype.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(
      true,
    );
    expect(bomDoctype).not.toContain("PUBLIC");

    const cspIndex = bomDoctype.indexOf('<meta http-equiv="Content-Security-Policy"');
    const bootstrapIndex = bomDoctype.indexOf("proof-456");
    const themeStyleIndex = bomDoctype.indexOf('<style id="t3-plugin-theme">');
    const sdkIndex = bomDoctype.indexOf("window.t3Plugin=Object.freeze(api)");
    const pluginScriptIndex = bomDoctype.indexOf("window.__pluginRan = true;");

    expect(cspIndex).toBeGreaterThan(-1);
    expect(bootstrapIndex).toBeGreaterThan(cspIndex);
    expect(themeStyleIndex).toBeGreaterThan(bootstrapIndex);
    expect(sdkIndex).toBeGreaterThan(themeStyleIndex);
    expect(pluginScriptIndex).toBeGreaterThan(sdkIndex);
  });

  it("injects theme styles with sanitized custom properties", () => {
    const css = buildPluginThemeCss({
      appearance: "light",
      variables: {
        "--background": "#ffffff;}</style><script>alert(1)",
        invalidName: "red",
        "--accent-1": "#3b82f6",
      },
    });

    expect(css).toContain("color-scheme:light;");
    expect(css).toContain("--background:#ffffff/stylescriptalert(1);");
    expect(css).toContain("--accent-1:#3b82f6;");
    expect(css).not.toContain("invalidName");

    const doc = composePluginDocument({
      html: "<p>Test</p>",
      proofNonce: "nonce-theme",
      initialState: {},
      stateRevision: 0,
      placement: "sidebar",
      theme: {
        appearance: "light",
        variables: { "--background": "#fafafa" },
      },
    });

    expect(doc).toContain(
      '<style id="t3-plugin-theme">:root{color-scheme:light;--background:#fafafa;}',
    );
  });

  it("escapes dangerous sequences in inline SDK JSON and initializes window.t3Plugin", () => {
    const hostileValue = '</script><img src=x onerror="1">&\u2028\u2029';
    const doc = composePluginDocument({
      html: "<p>Plugin</p>",
      proofNonce: "nonce-sdk",
      initialState: { payload: hostileValue },
      stateRevision: 7,
      placement: "status-bar",
      theme: {
        appearance: "dark",
        variables: { "--background": "#000" },
      },
    });

    const sdkMarker = "var state=";
    const sdkStart = doc.lastIndexOf("<script>(function(){", doc.indexOf(sdkMarker));
    const sdkEnd = doc.indexOf("</script>", sdkStart);
    const sdkScript = doc.slice(sdkStart + "<script>".length, sdkEnd);

    expect(sdkScript).toContain("\\u003c/script\\u003e");
    expect(sdkScript).toContain("\\u003cimg");
    expect(sdkScript).toContain("\\u003e");
    expect(sdkScript).toContain("\\u0026");
    expect(sdkScript).toContain("\\u2028");
    expect(sdkScript).toContain("\\u2029");
    expect(sdkScript).not.toContain("</script>");

    const posted: Array<unknown> = [];
    const windowObj: Record<string, unknown> = {
      parent: { postMessage: (msg: unknown) => posted.push(msg) },
      addEventListener: () => {},
    };
    NodeVM.runInNewContext(sdkScript, {
      window: windowObj,
      document: {
        getElementById: () => null,
        querySelector: () => null,
        documentElement: { classList: { toggle: () => {} } },
      },
      setTimeout,
    });

    const t3Plugin = windowObj.t3Plugin as {
      placement: string;
      getState: (key?: string) => unknown;
      getTheme: () => { appearance: string };
    };
    expect(t3Plugin.placement).toBe("status-bar");
    expect(t3Plugin.getState("payload")).toBe(hostileValue);
    expect(t3Plugin.getTheme().appearance).toBe("dark");
    expect(posted).toEqual([{ t3Plugin: 1, type: "ready" }]);
  });
});

describe("parsePluginBridgeInbound", () => {
  it("validates ready messages", () => {
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "ready" })).toEqual({
      t3Plugin: 1,
      type: "ready",
    });
  });

  it("validates setState messages and sanitizes fields", () => {
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "setState",
        id: "req-1",
        patch: { count: 2 },
        deleteKeys: ["old", 42, null, "stale"],
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "setState",
      id: "req-1",
      patch: { count: 2 },
      deleteKeys: ["old", "stale"],
    });

    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "setState",
        id: "req-2",
        patch: ["not-an-object"],
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "setState",
      id: "req-2",
      patch: undefined,
      deleteKeys: undefined,
    });

    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "setState", id: "" })).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "setState", id: "x".repeat(65) }),
    ).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "setState", id: 123 })).toBeUndefined();
  });

  it("validates and truncates toast messages", () => {
    const longTitle = `  ${"a".repeat(150)}  `;
    const longDescription = `  ${"b".repeat(300)}  `;
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "toast",
        title: longTitle,
        description: longDescription,
        toastType: "success",
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "toast",
      title: "a".repeat(120),
      description: "b".repeat(240),
      toastType: "success",
    });

    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "toast",
        title: "Done",
        description: "   ",
        toastType: "bogus",
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "toast",
      title: "Done",
      description: undefined,
      toastType: undefined,
    });

    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "toast", title: "   " })).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "toast", title: 42 })).toBeUndefined();
  });

  it("validates status messages and truncates text to 24 characters", () => {
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "status", status: null })).toEqual({
      t3Plugin: 1,
      type: "status",
      status: null,
    });

    const parsed = parsePluginBridgeInbound({
      t3Plugin: 1,
      type: "status",
      status: {
        text: "  123456789012345678901234567890  ",
        until: 123456,
        tone: "accent",
      },
    });
    expect(parsed).toEqual({
      t3Plugin: 1,
      type: "status",
      status: {
        text: "123456789012345678901234",
        until: 123456,
        tone: "accent",
      },
    });
    if (parsed?.type === "status" && parsed.status !== null) {
      expect(parsed.status.text.length).toBe(PLUGIN_STATUS_TEXT_MAX_CHARS);
    }

    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "status",
        status: { text: "ok", until: Number.POSITIVE_INFINITY, tone: "invalid" },
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "status",
      status: { text: "ok", until: undefined, tone: undefined },
    });

    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "status", status: "bad" }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "status", status: { text: 10 } }),
    ).toBeUndefined();
  });

  it("validates error and keydown messages", () => {
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "error",
        message: `  ${"e".repeat(1200)}  `,
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "error",
      message: "e".repeat(1024),
    });
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "error", message: "   " }),
    ).toBeUndefined();

    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "keydown",
        key: "k",
        code: "KeyK",
        metaKey: true,
        ctrlKey: "yes",
        shiftKey: false,
        altKey: 1,
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "keydown",
      key: "k",
      code: "KeyK",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    });
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "keydown", key: "k" })).toBeUndefined();
  });

  it("validates wheel messages", () => {
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: 120, deltaMode: 0 }),
    ).toEqual({
      t3Plugin: 1,
      type: "wheel",
      deltaY: 120,
      deltaMode: 0,
    });
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: -3, deltaMode: 1 }),
    ).toEqual({
      t3Plugin: 1,
      type: "wheel",
      deltaY: -3,
      deltaMode: 1,
    });
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: 1, deltaMode: 2 }),
    ).toEqual({
      t3Plugin: 1,
      type: "wheel",
      deltaY: 1,
      deltaMode: 2,
    });

    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: Number.NaN, deltaMode: 0 }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "wheel",
        deltaY: Number.POSITIVE_INFINITY,
        deltaMode: 0,
      }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: "120", deltaMode: 0 }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: 120, deltaMode: 3 }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: 120, deltaMode: -1 }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({ t3Plugin: 1, type: "wheel", deltaY: 120, deltaMode: "0" }),
    ).toBeUndefined();
  });

  it("rejects invalid and malformed inputs", () => {
    expect(parsePluginBridgeInbound(null)).toBeUndefined();
    expect(parsePluginBridgeInbound(undefined)).toBeUndefined();
    expect(parsePluginBridgeInbound("ready")).toBeUndefined();
    expect(parsePluginBridgeInbound({})).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: 2, type: "ready" })).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: "1", type: "ready" })).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: 42 })).toBeUndefined();
    expect(parsePluginBridgeInbound({ t3Plugin: 1, type: "unknown" })).toBeUndefined();
  });

  it("validates saveAsset, getAssetUrl, and deleteAsset messages", () => {
    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "saveAsset",
        id: "req-1",
        mimeType: "video/mp4",
        name: "clip.mp4",
        data: buffer,
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "saveAsset",
      id: "req-1",
      mimeType: "video/mp4",
      name: "clip.mp4",
      data: buffer,
    });
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "saveAsset",
        id: "req-2",
        mimeType: "image/png",
        data: new ArrayBuffer(0),
      }),
    ).toBeUndefined();
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "saveAsset",
        id: "req-3",
        mimeType: "image/png",
        data: "not-a-buffer",
      }),
    ).toBeUndefined();

    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "getAssetUrl",
        id: "req-4",
        assetId: "asset-123",
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "getAssetUrl",
      id: "req-4",
      assetId: "asset-123",
    });
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "deleteAsset",
        id: "req-5",
        assetId: "asset-123",
      }),
    ).toEqual({
      t3Plugin: 1,
      type: "deleteAsset",
      id: "req-5",
      assetId: "asset-123",
    });
    expect(
      parsePluginBridgeInbound({
        t3Plugin: 1,
        type: "getAssetUrl",
        id: "req-6",
        assetId: "   ",
      }),
    ).toBeUndefined();
  });

  it("appends validated assetOriginPrefix only to img-src and media-src in CSP", () => {
    const allowedPrefix = "http://127.0.0.1:3773/api/assets/";
    const doc = composePluginDocument({
      html: "<p>Media</p>",
      proofNonce: "nonce-media",
      initialState: {},
      stateRevision: 0,
      placement: "floating",
      theme: DARK_THEME,
      assetOriginPrefix: allowedPrefix,
    });

    const cspMatch = /content="([^"]+)"/.exec(doc);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1]!;
    expect(csp).toContain(`img-src data: blob: ${allowedPrefix}`);
    expect(csp).toContain(`media-src data: blob: ${allowedPrefix}`);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("script-src 'unsafe-inline';");
    expect(csp).toContain("frame-src blob:;");

    // Invalid or injection-attempt prefixes are ignored.
    for (const invalid of [
      "https://evil.example/other/",
      "http://127.0.0.1:3773/api/assets/; script-src *",
      "javascript:alert(1)",
    ]) {
      const rejectedDoc = composePluginDocument({
        html: "<p>Media</p>",
        proofNonce: "nonce-media-bad",
        initialState: {},
        stateRevision: 0,
        placement: "floating",
        theme: DARK_THEME,
        assetOriginPrefix: invalid,
      });
      expect(rejectedDoc).not.toContain(invalid);
      expect(rejectedDoc).toContain("img-src data: blob:;");
      expect(rejectedDoc).toContain("media-src data: blob:;");
    }
  });
});
