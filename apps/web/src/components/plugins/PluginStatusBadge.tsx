import type { PluginRuntimeStatus, PluginStatusTone } from "@t3tools/shared/pluginSandbox";

import { cn } from "~/lib/utils";
import {
  formatPluginStatusLabel,
  usePluginCountdownTick,
  usePluginLayoutStore,
} from "./pluginLayoutStore";

const TONE_CLASS_NAMES: Readonly<Record<PluginStatusTone, string>> = {
  neutral: "bg-muted text-muted-foreground",
  accent: "bg-primary/15 text-primary",
  success: "bg-emerald-500/15 text-emerald-500",
  warning: "bg-amber-500/15 text-amber-500",
  danger: "bg-destructive/15 text-destructive",
};

function PluginStatusBadge(props: {
  readonly status: PluginRuntimeStatus | undefined;
  readonly compact?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const hasCountdown = props.status?.until !== undefined;
  const nowMs = usePluginCountdownTick(hasCountdown);
  if (props.status === undefined) return null;

  const label = formatPluginStatusLabel(props.status, nowMs, props.compact === true);
  if (label.length === 0) return null;

  const tone = props.status.tone ?? "neutral";
  return (
    <span
      className={cn(
        "inline-flex max-w-36 items-center truncate rounded px-1.5 py-0.5 text-2xs leading-none font-medium tabular-nums",
        TONE_CLASS_NAMES[tone],
        props.className,
      )}
    >
      {label}
    </span>
  );
}

export function PluginStatusBadgeForKey(props: {
  readonly pluginKey: string | null;
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const status = usePluginLayoutStore((s) =>
    props.pluginKey !== null ? s.statusByKey[props.pluginKey] : undefined,
  );
  return <PluginStatusBadge status={status} compact={props.compact} className={props.className} />;
}
