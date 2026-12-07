import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  BotColor,
  BotIcon,
  BotId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import {
  BookOpenIcon,
  BotIcon as BotGlyphIcon,
  Code2Icon,
  CpuIcon,
  FlaskConicalIcon,
  LayersIcon,
  PuzzleIcon,
  SearchIcon,
  ShieldIcon,
  TerminalSquareIcon,
  WrenchIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";

import { threadHasStarted } from "~/lib/chatThreadActions";

export const BOT_ICON_COMPONENTS: Readonly<Record<BotIcon, LucideIcon>> = {
  bot: BotGlyphIcon,
  puzzle: PuzzleIcon,
  code: Code2Icon,
  terminal: TerminalSquareIcon,
  search: SearchIcon,
  shield: ShieldIcon,
  wrench: WrenchIcon,
  "book-open": BookOpenIcon,
  "flask-conical": FlaskConicalIcon,
  cpu: CpuIcon,
  layers: LayersIcon,
  zap: ZapIcon,
};

export const BOT_ICON_OPTIONS: ReadonlyArray<{
  readonly value: BotIcon;
  readonly label: string;
}> = [
  { value: "bot", label: msg("Bot") },
  { value: "puzzle", label: msg("Puzzle") },
  { value: "code", label: msg("Code") },
  { value: "terminal", label: msg("Terminal") },
  { value: "search", label: msg("Search") },
  { value: "shield", label: msg("Shield") },
  { value: "wrench", label: msg("Wrench") },
  { value: "book-open", label: msg("Book") },
  { value: "flask-conical", label: msg("Flask") },
  { value: "cpu", label: msg("CPU") },
  { value: "layers", label: msg("Layers") },
  { value: "zap", label: msg("Lightning") },
];

export interface BotColorStyle {
  readonly badge: string;
  readonly dot: string;
  readonly icon: string;
}

const BOT_COLOR_STYLES: Readonly<Record<BotColor, BotColorStyle>> = {
  blue: {
    badge: "bg-blue-500/12 text-blue-700 dark:bg-blue-500/18 dark:text-blue-300",
    dot: "bg-blue-500",
    icon: "text-blue-600 dark:text-blue-400",
  },
  emerald: {
    badge: "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/18 dark:text-emerald-300",
    dot: "bg-emerald-500",
    icon: "text-emerald-600 dark:text-emerald-400",
  },
  amber: {
    badge: "bg-amber-500/14 text-amber-700 dark:bg-amber-500/18 dark:text-amber-300",
    dot: "bg-amber-500",
    icon: "text-amber-600 dark:text-amber-400",
  },
  rose: {
    badge: "bg-rose-500/12 text-rose-700 dark:bg-rose-500/18 dark:text-rose-300",
    dot: "bg-rose-500",
    icon: "text-rose-600 dark:text-rose-400",
  },
  violet: {
    badge: "bg-violet-500/12 text-violet-700 dark:bg-violet-500/18 dark:text-violet-300",
    dot: "bg-violet-500",
    icon: "text-violet-600 dark:text-violet-400",
  },
  cyan: {
    badge: "bg-cyan-500/12 text-cyan-700 dark:bg-cyan-500/18 dark:text-cyan-300",
    dot: "bg-cyan-500",
    icon: "text-cyan-600 dark:text-cyan-400",
  },
  slate: {
    badge: "bg-slate-500/12 text-slate-700 dark:bg-slate-500/20 dark:text-slate-300",
    dot: "bg-slate-500",
    icon: "text-slate-600 dark:text-slate-400",
  },
};

export const BOT_COLOR_OPTIONS: ReadonlyArray<{
  readonly value: BotColor;
  readonly label: string;
}> = [
  { value: "blue", label: msg("Blue") },
  { value: "emerald", label: msg("Emerald") },
  { value: "amber", label: msg("Amber") },
  { value: "rose", label: msg("Rose") },
  { value: "violet", label: msg("Violet") },
  { value: "cyan", label: msg("Cyan") },
  { value: "slate", label: msg("Slate") },
];

export function getBotColorStyle(color: BotColor): BotColorStyle {
  return BOT_COLOR_STYLES[color] ?? BOT_COLOR_STYLES.blue;
}

export function resolveBotLaunchProjectId(options: {
  readonly environmentId: EnvironmentId;
  readonly defaultProjectId?: ProjectId | undefined;
  readonly activeThreadEnvironmentId?: EnvironmentId | undefined;
  readonly activeThreadProjectId?: ProjectId | undefined;
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly isScratch?: boolean | undefined;
    readonly archivedAt?: string | null | undefined;
  }>;
}): ProjectId | undefined {
  if (options.defaultProjectId !== undefined) return options.defaultProjectId;
  if (
    options.activeThreadEnvironmentId === options.environmentId &&
    options.activeThreadProjectId !== undefined
  ) {
    return options.activeThreadProjectId;
  }
  const preferred = options.projects.find(
    (project) =>
      project.environmentId === options.environmentId &&
      !project.isScratch &&
      project.archivedAt == null,
  );
  if (preferred !== undefined) return preferred.id;
  return options.projects.find(
    (project) => project.environmentId === options.environmentId && project.archivedAt == null,
  )?.id;
}

export function findReusableEmptyBotThread<
  T extends Pick<EnvironmentThreadShell, "latestRun" | "itemCount" | "runtime"> & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly bot?: { readonly botId: BotId } | null | undefined;
    readonly archivedAt: unknown;
    readonly updatedAt: string;
  },
>(threads: ReadonlyArray<T>, environmentId: EnvironmentId, botId: BotId): T | undefined {
  let latest: T | undefined;
  for (const thread of threads) {
    if (
      thread.environmentId !== environmentId ||
      thread.bot?.botId !== botId ||
      thread.archivedAt !== null ||
      threadHasStarted(thread)
    ) {
      continue;
    }
    if (latest === undefined || thread.updatedAt > latest.updatedAt) {
      latest = thread;
    }
  }
  return latest;
}
