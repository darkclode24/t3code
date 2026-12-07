import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findReusableEmptyBotThread } from "./botPresentation";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const botA = BotId.make("plugin-creator");
const botB = BotId.make("other-bot");

type TestBotThread = Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> & {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly bot?: { readonly botId: BotId } | null | undefined;
  readonly archivedAt: string | null;
  readonly updatedAt: string;
};

function makeThread(id: string, overrides: Partial<Omit<TestBotThread, "id">> = {}): TestBotThread {
  return {
    id: ThreadId.make(id),
    environmentId: envA,
    bot: { botId: botA },
    archivedAt: null,
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestRun: null,
    itemCount: 0,
    runtime: null,
    ...overrides,
  };
}

describe("findReusableEmptyBotThread", () => {
  it("reuses an unstarted non-archived thread for the matching environment and bot", () => {
    const emptyThread = makeThread("thread-empty");
    const result = findReusableEmptyBotThread([emptyThread], envA, botA);
    expect(result?.id).toBe(emptyThread.id);
  });

  it("skips started threads regardless of which started signal is set", () => {
    const withRun = makeThread("thread-run", {
      latestRun: { id: "run-1" } as unknown as EnvironmentThreadShell["latestRun"],
      updatedAt: "2026-10-01T03:00:00.000Z",
    });
    const withItems = makeThread("thread-items", {
      itemCount: 1,
      updatedAt: "2026-10-01T04:00:00.000Z",
    });
    const withRuntime = makeThread("thread-runtime", {
      runtime: { status: "running" } as unknown as EnvironmentThreadShell["runtime"],
      updatedAt: "2026-10-01T05:00:00.000Z",
    });

    expect(
      findReusableEmptyBotThread([withRun, withItems, withRuntime], envA, botA),
    ).toBeUndefined();
  });

  it("skips archived empty threads and threads from other bots or environments", () => {
    const archived = makeThread("thread-archived", {
      archivedAt: "2026-10-01T01:00:00.000Z",
    });
    const otherEnv = makeThread("thread-other-env", { environmentId: envB });
    const otherBot = makeThread("thread-other-bot", { bot: { botId: botB } });
    const noBot = makeThread("thread-no-bot", { bot: undefined });

    expect(
      findReusableEmptyBotThread([archived, otherEnv, otherBot, noBot], envA, botA),
    ).toBeUndefined();
  });

  it("picks the newest empty thread when multiple unstarted threads exist", () => {
    const olderEmpty = makeThread("thread-empty-older", {
      updatedAt: "2026-10-01T01:00:00.000Z",
    });
    const newestEmpty = makeThread("thread-empty-newest", {
      updatedAt: "2026-10-01T02:00:00.000Z",
    });
    const newerStarted = makeThread("thread-started-newer", {
      itemCount: 2,
      updatedAt: "2026-10-01T03:00:00.000Z",
    });
    const newerArchived = makeThread("thread-archived-newer", {
      archivedAt: "2026-10-01T04:00:00.000Z",
      updatedAt: "2026-10-01T04:00:00.000Z",
    });

    const result = findReusableEmptyBotThread(
      [olderEmpty, newerStarted, newestEmpty, newerArchived],
      envA,
      botA,
    );
    expect(result?.id).toBe(newestEmpty.id);
  });
});
