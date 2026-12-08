/**
 * The native window foreground signal. Electron's `document.hasFocus()` can
 * stay `true` after the OS moves focus elsewhere (hidden window, another app),
 * so the renderer relies on the main process instead.
 */

import type { StarWindowAttention } from "../shared/types";

export const WINDOW_FOREGROUND_CHANNEL = "shell:window-foreground-changed";
const STAR_WINDOW_ATTENTION_CHANGED_CHANNEL = "star:window-attention-changed";

export interface ForegroundWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isFocused(): boolean;
  webContents: { send(channel: string, ...args: unknown[]): void };
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

/** A window counts as foreground only when it is visible, unminimized, and focused. */
export function windowForeground(win: ForegroundWindow | null | undefined): boolean {
  if (!win || win.isDestroyed()) return false;
  return win.isVisible() && !win.isMinimized() && win.isFocused();
}

/**
 * Emits the foreground state on every event that can change it, deduplicated
 * so a focus/shown pair does not spam the renderer. Returns a disposer.
 */
export function installWindowForegroundEvents(
  win: ForegroundWindow,
  channel: string = WINDOW_FOREGROUND_CHANNEL,
): () => void {
  let lastState: boolean | null = null;

  const report = (): void => {
    if (win.isDestroyed()) return;
    const state = windowForeground(win);
    if (state === lastState) return;
    lastState = state;
    win.webContents.send(channel, state);
  };

  const events = ["focus", "blur", "show", "hide", "minimize", "restore"];
  for (const event of events) win.on(event, report);

  return () => {
    for (const event of events) win.removeListener(event, report);
  };
}

export interface ViewForegroundTarget {
  send(channel: string, foreground: boolean): void;
}

export interface ViewForegroundHandle {
  /** Re-evaluates immediately after the active view changes. */
  notify: () => void;
  dispose: () => void;
}

/**
 * Foreground signalling for a `WebContentsView` inside a shared window. The
 * view counts as foreground only while its window is foreground *and* that
 * view is active. Switching to Star tells BayClaw it lost focus while the
 * window stays open.
 */
export function installViewForegroundEvents(
  win: ForegroundWindow,
  targetWebContents: ViewForegroundTarget,
  isViewActive: () => boolean,
  channel: string = WINDOW_FOREGROUND_CHANNEL,
): ViewForegroundHandle {
  let lastState: boolean | null = null;

  const report = (): void => {
    if (win.isDestroyed()) return;
    const state = windowForeground(win) && isViewActive();
    if (state === lastState) return;
    lastState = state;
    targetWebContents.send(channel, state);
  };

  const events = ["focus", "blur", "show", "hide", "minimize", "restore"];
  for (const event of events) win.on(event, report);

  return {
    notify: report,
    dispose: () => {
      for (const event of events) win.removeListener(event, report);
    },
  };
}

export function installStarWindowAttentionEvents(
  win: ForegroundWindow,
  targetWebContents: { send(channel: string, state: StarWindowAttention): void },
  isStarActive: () => boolean,
): ViewForegroundHandle {
  return installViewForegroundEvents(
    win,
    { send: (channel, attended) => targetWebContents.send(channel, { attended }) },
    isStarActive,
    STAR_WINDOW_ATTENTION_CHANGED_CHANNEL,
  );
}
