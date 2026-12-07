import {
  POMODORO_STARTER_PLUGIN_ID,
  type PluginDefaultSize,
  type PluginIcon,
  type PluginPlacement,
  type PluginsUpsertInput,
} from "@t3tools/contracts";

export const POMODORO_STARTER_NAME = "Pomodoro Timer";
export const POMODORO_STARTER_DESCRIPTION =
  "25/5/15 focus timer synced across windows with status pill countdown and cycle tracking.";
export const POMODORO_STARTER_ICON: PluginIcon = "timer";
export const POMODORO_STARTER_PLACEMENT: PluginPlacement = "floating";
export const POMODORO_STARTER_DEFAULT_SIZE: PluginDefaultSize = { width: 280, height: 220 };

export const POMODORO_STARTER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pomodoro Timer</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    background: var(--background, #0f1115);
    color: var(--foreground, #f4f4f5);
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.4;
    overflow: hidden;
  }
  .shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 12px 14px;
    gap: 10px;
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .phase-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--muted, rgba(255,255,255,0.08));
    color: var(--foreground, #f4f4f5);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.01em;
  }
  .phase-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--muted-foreground, #71717a);
  }
  .phase-dot.running {
    background: var(--primary, #3b82f6);
  }
  .cycles {
    font-size: 11px;
    color: var(--muted-foreground, #a1a1aa);
    font-variant-numeric: tabular-nums;
  }
  .clock-wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    flex: 1;
    min-height: 0;
  }
  .clock {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: clamp(32px, 12vw, 44px);
    font-weight: 600;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    color: var(--foreground, #f4f4f5);
  }
  .subtitle {
    font-size: 11px;
    color: var(--muted-foreground, #a1a1aa);
    min-height: 16px;
  }
  .controls {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  button {
    appearance: none;
    border: 1px solid var(--border, rgba(255,255,255,0.14));
    background: var(--secondary, rgba(255,255,255,0.06));
    color: var(--secondary-foreground, var(--foreground, #f4f4f5));
    border-radius: var(--radius, 6px);
    padding: 6px 11px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    line-height: 1.2;
  }
  button:hover {
    background: var(--accent, rgba(255,255,255,0.12));
  }
  button.primary {
    background: var(--primary, #3b82f6);
    color: var(--primary-foreground, #ffffff);
    border-color: transparent;
  }
  button.primary:hover {
    opacity: 0.92;
  }
  button:focus-visible {
    outline: 2px solid var(--ring, #3b82f6);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
</style>
</head>
<body>
<div class="shell">
  <div class="top">
    <span class="phase-pill">
      <span id="phaseDot" class="phase-dot"></span>
      <span id="phaseLabel">Focus</span>
    </span>
    <span id="cycleCounter" class="cycles">Cycle 0/4</span>
  </div>
  <div class="clock-wrap">
    <div id="clock" class="clock">25:00</div>
    <div id="subtitle" class="subtitle">Ready to focus</div>
  </div>
  <div class="controls">
    <button id="toggleBtn" class="primary" type="button">Start</button>
    <button id="resetBtn" type="button">Reset</button>
    <button id="skipBtn" type="button">Skip</button>
  </div>
</div>
<script>
(function () {
  var DURATIONS = {
    focus: 25 * 60 * 1000,
    shortBreak: 5 * 60 * 1000,
    longBreak: 15 * 60 * 1000
  };
  var LABELS = {
    focus: "Focus",
    shortBreak: "Break",
    longBreak: "Long break"
  };

  var phaseDot = document.getElementById("phaseDot");
  var phaseLabel = document.getElementById("phaseLabel");
  var cycleCounter = document.getElementById("cycleCounter");
  var clockEl = document.getElementById("clock");
  var subtitleEl = document.getElementById("subtitle");
  var toggleBtn = document.getElementById("toggleBtn");
  var resetBtn = document.getElementById("resetBtn");
  var skipBtn = document.getElementById("skipBtn");

  function normalizeState(raw) {
    var src = raw && typeof raw === "object" ? raw : {};
    var phase = src.phase === "shortBreak" || src.phase === "longBreak" ? src.phase : "focus";
    var status = src.status === "running" || src.status === "paused" ? src.status : "idle";
    var fallbackMs = DURATIONS[phase];
    var remainingMs = typeof src.remainingMs === "number" && isFinite(src.remainingMs)
      ? Math.max(0, Math.min(DURATIONS.focus * 2, Math.round(src.remainingMs)))
      : fallbackMs;
    var endsAtMs = typeof src.endsAtMs === "number" && isFinite(src.endsAtMs) ? src.endsAtMs : null;
    var completedCycles = typeof src.completedCycles === "number" && isFinite(src.completedCycles)
      ? Math.max(0, Math.floor(src.completedCycles))
      : 0;
    var lastNotifiedEndsAtMs = typeof src.lastNotifiedEndsAtMs === "number" && isFinite(src.lastNotifiedEndsAtMs)
      ? src.lastNotifiedEndsAtMs
      : null;
    return {
      phase: phase,
      status: status,
      endsAtMs: endsAtMs,
      remainingMs: remainingMs,
      completedCycles: completedCycles,
      lastNotifiedEndsAtMs: lastNotifiedEndsAtMs
    };
  }

  function nextPhaseAfter(currentPhase, completedCycles) {
    if (currentPhase === "focus") {
      var nextCompleted = completedCycles + 1;
      var breakPhase = nextCompleted % 4 === 0 ? "longBreak" : "shortBreak";
      return { phase: breakPhase, completedCycles: nextCompleted };
    }
    return { phase: "focus", completedCycles: completedCycles };
  }

  function formatMs(ms) {
    var totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    var mins = Math.floor(totalSeconds / 60);
    var secs = totalSeconds % 60;
    return String(mins).padStart(2, "0") + ":" + String(secs).padStart(2, "0");
  }

  var state = normalizeState(window.t3Plugin.getState());
  var completingDeadline = null;
  var lastStatusKey = "";
  var tickTimerId = null;

  // Settle past-due running timers cleanly on mount without negative countdowns or stale toasts.
  if (state.status === "running" && state.endsAtMs !== null && state.endsAtMs <= Date.now()) {
    var settled = nextPhaseAfter(state.phase, state.completedCycles);
    state = {
      phase: settled.phase,
      status: "idle",
      endsAtMs: null,
      remainingMs: DURATIONS[settled.phase],
      completedCycles: settled.completedCycles,
      lastNotifiedEndsAtMs: state.endsAtMs
    };
    void window.t3Plugin.setState(state).catch(function () {});
  }

  function effectiveRemainingMs(nowMs) {
    if (state.status === "running" && state.endsAtMs !== null) {
      return Math.max(0, state.endsAtMs - nowMs);
    }
    return Math.max(0, state.remainingMs);
  }

  function syncTimer() {
    var shouldTick = state.status === "running" && state.endsAtMs !== null;
    if (shouldTick && tickTimerId === null) {
      tickTimerId = setInterval(tick, 1000);
    } else if (!shouldTick && tickTimerId !== null) {
      clearInterval(tickTimerId);
      tickTimerId = null;
    }
  }

  function emitStatus(statusKey, payload) {
    if (statusKey === lastStatusKey) return;
    lastStatusKey = statusKey;
    window.t3Plugin.setStatus(payload);
  }

  function render() {
    var nowMs = Date.now();
    var remaining = effectiveRemainingMs(nowMs);
    phaseLabel.textContent = LABELS[state.phase];
    cycleCounter.textContent = "Cycle " + (state.completedCycles % 4) + "/4";
    clockEl.textContent = formatMs(remaining);

    if (state.status === "running" && state.endsAtMs !== null) {
      phaseDot.className = "phase-dot running";
      toggleBtn.textContent = "Pause";
      subtitleEl.textContent = state.phase === "focus" ? "Stay on target" : "Take a breather";
      emitStatus("running:" + state.phase + ":" + state.endsAtMs, {
        text: LABELS[state.phase],
        until: state.endsAtMs,
        tone: state.phase === "focus" ? "accent" : "success"
      });
    } else if (state.status === "paused") {
      phaseDot.className = "phase-dot";
      toggleBtn.textContent = "Resume";
      subtitleEl.textContent = "Paused";
      emitStatus("paused:" + state.phase, {
        text: LABELS[state.phase] + " paused",
        tone: "neutral"
      });
    } else {
      phaseDot.className = "phase-dot";
      toggleBtn.textContent = "Start";
      subtitleEl.textContent = state.phase === "focus" ? "Ready to focus" : "Ready for break";
      emitStatus("idle", null);
    }
    syncTimer();
  }

  async function commitState(nextState) {
    var result = await window.t3Plugin.setState(nextState);
    if (result && result.ok) {
      state = nextState;
      render();
      return true;
    }
    if (result && result.conflict && result.state) {
      state = normalizeState(result.state);
      render();
    }
    return false;
  }

  async function handleDeadlineReached(deadlineMs) {
    if (completingDeadline === deadlineMs) return;
    completingDeadline = deadlineMs;
    try {
      var prevPhase = state.phase;
      var advanced = nextPhaseAfter(prevPhase, state.completedCycles);
      var nextState = {
        phase: advanced.phase,
        status: "idle",
        endsAtMs: null,
        remainingMs: DURATIONS[advanced.phase],
        completedCycles: advanced.completedCycles,
        lastNotifiedEndsAtMs: deadlineMs
      };
      var won = await commitState(nextState);
      if (won) {
        window.t3Plugin.toast({
          title: prevPhase === "focus" ? "Focus session complete" : "Break complete",
          description: prevPhase === "focus"
            ? "Time for a " + (advanced.phase === "longBreak" ? "15 minute long break." : "5 minute break.")
            : "Ready for the next 25 minute focus block.",
          type: "success"
        });
      }
    } finally {
      completingDeadline = null;
    }
  }

  function tick() {
    if (state.status === "running" && state.endsAtMs !== null) {
      var remaining = state.endsAtMs - Date.now();
      if (remaining <= 0) {
        void handleDeadlineReached(state.endsAtMs);
        return;
      }
    }
    render();
  }

  toggleBtn.addEventListener("click", function () {
    var nowMs = Date.now();
    if (state.status === "running") {
      var rem = effectiveRemainingMs(nowMs);
      void commitState({
        phase: state.phase,
        status: "paused",
        endsAtMs: null,
        remainingMs: rem,
        completedCycles: state.completedCycles,
        lastNotifiedEndsAtMs: state.lastNotifiedEndsAtMs
      });
      return;
    }
    var duration = state.status === "paused" && state.remainingMs > 0
      ? state.remainingMs
      : DURATIONS[state.phase];
    void commitState({
      phase: state.phase,
      status: "running",
      endsAtMs: nowMs + duration,
      remainingMs: duration,
      completedCycles: state.completedCycles,
      lastNotifiedEndsAtMs: state.lastNotifiedEndsAtMs
    });
  });

  resetBtn.addEventListener("click", function () {
    void commitState({
      phase: state.phase,
      status: "idle",
      endsAtMs: null,
      remainingMs: DURATIONS[state.phase],
      completedCycles: state.completedCycles,
      lastNotifiedEndsAtMs: state.lastNotifiedEndsAtMs
    });
  });

  skipBtn.addEventListener("click", function () {
    var advanced = nextPhaseAfter(state.phase, state.completedCycles);
    void commitState({
      phase: advanced.phase,
      status: "idle",
      endsAtMs: null,
      remainingMs: DURATIONS[advanced.phase],
      completedCycles: advanced.completedCycles,
      lastNotifiedEndsAtMs: state.lastNotifiedEndsAtMs
    });
  });

  window.t3Plugin.onStateChange(function (incoming) {
    state = normalizeState(incoming);
    render();
  });

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && state.status === "running") tick();
  });

  render();
})();
</script>
</body>
</html>`;

export const POMODORO_STARTER_UPSERT_INPUT: PluginsUpsertInput = {
  id: POMODORO_STARTER_PLUGIN_ID,
  name: POMODORO_STARTER_NAME,
  description: POMODORO_STARTER_DESCRIPTION,
  icon: POMODORO_STARTER_ICON,
  placement: POMODORO_STARTER_PLACEMENT,
  enabled: true,
  defaultSize: POMODORO_STARTER_DEFAULT_SIZE,
  html: POMODORO_STARTER_HTML,
};
