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
  type LucideProps,
} from "lucide-react";

const PLUGIN_ICON_COMPONENTS: Readonly<Record<PluginIcon, LucideIcon>> = {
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

export function PluginIconGlyph({ icon, ...props }: LucideProps & { readonly icon: PluginIcon }) {
  return createElement(PLUGIN_ICON_COMPONENTS[icon] ?? PuzzleIcon, props);
}
