import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ModelCapabilities } from "@t3tools/contracts";

import {
  applyClaudePromptEffortPrefix,
  applyReasoningLevelToModelSelection,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  createModelSelection,
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionDescriptors,
  getReasoningSelectDescriptor,
  getSelectableReasoningChoices,
  readCustomModelEntries,
  modelSelectionsEqual,
  pickModelSelection,
  withImplicitFastModeDefault,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("bot reasoning level helpers", () => {
  it("filters prompt-injected and variant default choices and applies supported levels", () => {
    const claudeCaps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          promptInjectedValues: ["ultrathink"],
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
            { id: "ultrathink", label: "Ultrathink" },
          ],
        },
      ],
    });
    const openCodeCaps = createModelCapabilities({
      optionDescriptors: [
        {
          id: "variant",
          label: "Reasoning",
          type: "select",
          options: [
            { id: DEFAULT_VARIANT_CHOICE_ID, label: "Default" },
            { id: "high", label: "High" },
            { id: "max", label: "Max" },
          ],
        },
      ],
    });

    const claudeDescriptor = getReasoningSelectDescriptor(claudeCaps);
    expect(claudeDescriptor?.id).toBe("effort");
    expect(getSelectableReasoningChoices(claudeDescriptor!).map((c) => c.id)).toEqual([
      "low",
      "high",
    ]);

    const openCodeDescriptor = getReasoningSelectDescriptor(openCodeCaps);
    expect(getSelectableReasoningChoices(openCodeDescriptor!).map((c) => c.id)).toEqual([
      "high",
      "max",
    ]);

    const codexId = ProviderInstanceId.make("codex");
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const providers = [
      {
        instanceId: codexId,
        driver: ProviderDriverKind.make("codex"),
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: codexCaps }],
      },
      {
        instanceId: claudeId,
        driver: ProviderDriverKind.make("claudeAgent"),
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus",
            isCustom: false,
            capabilities: claudeCaps,
          },
        ],
      },
    ];

    expect(
      applyReasoningLevelToModelSelection(
        createModelSelection(codexId, "gpt-5.4", [{ id: "fastMode", value: true }]),
        providers,
        "xhigh",
      ),
    ).toEqual({
      instanceId: codexId,
      model: "gpt-5.4",
      options: [
        { id: "fastMode", value: true },
        { id: "reasoningEffort", value: "xhigh" },
      ],
    });

    // Unsupported choice for Claude is safely ignored instead of injecting an invalid option.
    expect(
      applyReasoningLevelToModelSelection(
        createModelSelection(claudeId, "claude-opus-5-5"),
        providers,
        "xhigh",
      ),
    ).toEqual({
      instanceId: claudeId,
      model: "claude-opus-5-5",
    });
  });
});
