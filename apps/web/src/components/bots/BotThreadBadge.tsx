import type { BotIcon, ThreadBotBinding } from "@t3tools/contracts";
import type { LucideProps } from "lucide-react";

import { cn } from "~/lib/utils";
import { BOT_ICON_COMPONENTS, getBotColorStyle } from "./botPresentation";

export function BotIconGlyph({ icon, ...props }: LucideProps & { readonly icon: BotIcon }) {
  const Icon = BOT_ICON_COMPONENTS[icon] ?? BOT_ICON_COMPONENTS.bot;
  return <Icon {...props} />;
}

export function BotThreadBadge(props: {
  readonly bot: Pick<ThreadBotBinding, "name" | "icon" | "color">;
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const colorStyle = getBotColorStyle(props.bot.color);
  const compact = props.compact === true;

  return (
    <span
      data-slot="bot-thread-badge"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded font-medium leading-none",
        compact ? "max-w-28 px-1 py-0.5 text-3xs" : "max-w-40 px-1.5 py-1 text-xs",
        colorStyle.badge,
        props.className,
      )}
    >
      <BotIconGlyph
        icon={props.bot.icon}
        aria-hidden
        className={cn("shrink-0", compact ? "size-2.5" : "size-3")}
      />
      <span className="truncate">{props.bot.name}</span>
    </span>
  );
}
