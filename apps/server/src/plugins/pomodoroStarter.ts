import { POMODORO_STARTER_PLUGIN_ID, type PluginManifest } from "@t3tools/contracts";
import {
  POMODORO_STARTER_DEFAULT_SIZE,
  POMODORO_STARTER_DESCRIPTION,
  POMODORO_STARTER_HTML,
  POMODORO_STARTER_ICON,
  POMODORO_STARTER_NAME,
  POMODORO_STARTER_PLACEMENT,
} from "@t3tools/shared/pomodoroStarter";

export { POMODORO_STARTER_HTML };

export function makePomodoroStarterManifest(
  installationId: string,
  nowIso: string,
): PluginManifest {
  return {
    id: POMODORO_STARTER_PLUGIN_ID,
    installationId,
    name: POMODORO_STARTER_NAME,
    description: POMODORO_STARTER_DESCRIPTION,
    icon: POMODORO_STARTER_ICON,
    placement: POMODORO_STARTER_PLACEMENT,
    enabled: true,
    version: 1,
    defaultSize: POMODORO_STARTER_DEFAULT_SIZE,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}
