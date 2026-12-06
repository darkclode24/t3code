import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
  CODEX_BOT_INSTRUCTION_CHUNK_MAX_BYTES,
  splitBotInstructionsForCodex,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });
});

describe("splitBotInstructionsForCodex", () => {
  it("splits multi-byte instructions into <= 3900 UTF-8 byte ordered chunks without splitting code points", () => {
    const emojiParagraph = "🦊".repeat(1_200); // 4,800 UTF-8 bytes
    const lineParagraph = Array.from(
      { length: 10 },
      (_, idx) => `Line ${idx}: ${"é".repeat(500)}`,
    ).join("\n");
    const input = `<t3_bot_instructions bot_name="Test">\n${emojiParagraph}\n\n${lineParagraph}\n</t3_bot_instructions>`;

    const entries = splitBotInstructionsForCodex(input);
    NodeAssert.ok(entries.length >= 4);
    for (let i = 0; i < entries.length; i++) {
      const [key, entry] = entries[i]!;
      NodeAssert.equal(key, `t3_code_z_bot_${String(i + 1).padStart(2, "0")}`);
      NodeAssert.ok(key > "t3_code_workspace");
      NodeAssert.equal(entry.kind, "application");
      const byteLength = Buffer.byteLength(entry.value, "utf8");
      NodeAssert.ok(byteLength <= CODEX_BOT_INSTRUCTION_CHUNK_MAX_BYTES);
      // Valid UTF-8 roundtrip guarantees no torn surrogate pairs.
      NodeAssert.equal(Buffer.from(entry.value, "utf8").toString("utf8"), entry.value);
    }
    NodeAssert.equal(splitBotInstructionsForCodex("").length, 0);
  });
});
