import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

/** Leave headroom under Codex's per-entry cap so wrapper overhead never triggers truncation. */
export const CODEX_BOT_INSTRUCTION_CHUNK_MAX_BYTES = 3_900;

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function splitLongTextByUtf8Bytes(text: string, maxBytes: number): ReadonlyArray<string> {
  if (text.length * 3 <= maxBytes || (text.length <= maxBytes && utf8Bytes(text) <= maxBytes)) {
    return [text];
  }
  const chunks: Array<string> = [];
  let chunkStart = 0;
  let currentBytes = 0;
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    let cpLen = 1;
    let cpBytes: number;
    if (code <= 0x7f) {
      cpBytes = 1;
    } else if (code <= 0x7ff) {
      cpBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cpLen = 2;
        cpBytes = 4;
      } else {
        cpBytes = 3;
      }
    } else {
      cpBytes = 3;
    }
    if (i > chunkStart && currentBytes + cpBytes > maxBytes) {
      chunks.push(text.slice(chunkStart, i));
      chunkStart = i;
      currentBytes = cpBytes;
    } else {
      currentBytes += cpBytes;
    }
    i += cpLen;
  }
  if (chunkStart < text.length) {
    chunks.push(text.slice(chunkStart));
  }
  return chunks;
}

function splitSegmentIntoMaxBytes(
  segment: string,
  separator: string,
  maxBytes: number,
  fallbackSplit: (piece: string, limit: number) => ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (
    segment.length * 3 <= maxBytes ||
    (segment.length <= maxBytes && utf8Bytes(segment) <= maxBytes)
  ) {
    return [segment];
  }
  const parts = segment.split(separator);
  if (parts.length === 1) {
    return fallbackSplit(segment, maxBytes);
  }
  const sepBytes = separator.length;
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  for (const part of parts) {
    const partBytes = utf8Bytes(part);
    if (partBytes > maxBytes) {
      if (current.length > 0) {
        chunks.push(current);
        current = "";
        currentBytes = 0;
      }
      chunks.push(...fallbackSplit(part, maxBytes));
      continue;
    }
    if (current.length === 0) {
      current = part;
      currentBytes = partBytes;
    } else if (currentBytes + sepBytes + partBytes <= maxBytes) {
      current += separator + part;
      currentBytes += sepBytes + partBytes;
    } else {
      chunks.push(current);
      current = part;
      currentBytes = partBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Splits bot instructions into Codex additionalContext entries strictly within
 * `CODEX_BOT_INSTRUCTION_CHUNK_MAX_BYTES` on paragraph/line/code-point boundaries.
 * Key prefix `t3_code_z_bot_` sorts after `t3_code_workspace`.
 */
export function splitBotInstructionsForCodex(
  text: string,
  maxBytes: number = CODEX_BOT_INSTRUCTION_CHUNK_MAX_BYTES,
): ReadonlyArray<readonly [string, V2TurnStartParams__AdditionalContextEntry]> {
  if (text.length === 0) return [];
  const chunks = splitSegmentIntoMaxBytes(text, "\n\n", maxBytes, (paragraph, limit) =>
    splitSegmentIntoMaxBytes(paragraph, "\n", limit, splitLongTextByUtf8Bytes),
  );
  return chunks.map((value, index) => [
    `t3_code_z_bot_${String(index + 1).padStart(2, "0")}`,
    { kind: "application" as const, value },
  ]);
}

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
