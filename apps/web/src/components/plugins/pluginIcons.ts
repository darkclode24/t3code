import type { PluginIcon } from "@t3tools/contracts";
import { createElement } from "react";
import {
  ActivityIcon,
  BellIcon,
  BookmarkIcon,
  CalendarIcon,
  CheckSquareIcon,
  ClockIcon,
  Code2Icon,
  CompassIcon,
  CpuIcon,
  FileTextIcon,
  GaugeIcon,
  Globe2Icon,
  LayersIcon,
  PuzzleIcon,
  TerminalSquareIcon,
  TimerIcon,
  WrenchIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";

export const PLUGIN_ICON_COMPONENTS: Readonly<Record<PluginIcon, LucideIcon>> = {
  puzzle: PuzzleIcon,
  timer: TimerIcon,
  clock: ClockIcon,
  gauge: GaugeIcon,
  activity: ActivityIcon,
  terminal: TerminalSquareIcon,
  code: Code2Icon,
  layers: LayersIcon,
  wrench: WrenchIcon,
  "check-square": CheckSquareIcon,
  calendar: CalendarIcon,
  "file-text": FileTextIcon,
  compass: CompassIcon,
  cpu: CpuIcon,
  globe: Globe2Icon,
  bookmark: BookmarkIcon,
  bell: BellIcon,
  zap: ZapIcon,
};

export function getPluginIconComponent(icon: PluginIcon): LucideIcon {
  return PLUGIN_ICON_COMPONENTS[icon] ?? PuzzleIcon;
}

export function PluginIconGlyph(props: { readonly icon: PluginIcon; readonly className?: string }) {
  const iconProps = props.className ? { className: props.className } : undefined;
  switch (props.icon) {
    case "puzzle":
      return createElement(PuzzleIcon, iconProps);
    case "timer":
      return createElement(TimerIcon, iconProps);
    case "clock":
      return createElement(ClockIcon, iconProps);
    case "gauge":
      return createElement(GaugeIcon, iconProps);
    case "activity":
      return createElement(ActivityIcon, iconProps);
    case "terminal":
      return createElement(TerminalSquareIcon, iconProps);
    case "code":
      return createElement(Code2Icon, iconProps);
    case "layers":
      return createElement(LayersIcon, iconProps);
    case "wrench":
      return createElement(WrenchIcon, iconProps);
    case "check-square":
      return createElement(CheckSquareIcon, iconProps);
    case "calendar":
      return createElement(CalendarIcon, iconProps);
    case "file-text":
      return createElement(FileTextIcon, iconProps);
    case "compass":
      return createElement(CompassIcon, iconProps);
    case "cpu":
      return createElement(CpuIcon, iconProps);
    case "globe":
      return createElement(Globe2Icon, iconProps);
    case "bookmark":
      return createElement(BookmarkIcon, iconProps);
    case "bell":
      return createElement(BellIcon, iconProps);
    case "zap":
      return createElement(ZapIcon, iconProps);
  }
}
