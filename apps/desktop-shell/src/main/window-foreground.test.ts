// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  WINDOW_FOREGROUND_CHANNEL,
  installViewForegroundEvents,
  installWindowForegroundEvents,
  windowForeground,
  type ForegroundWindow,
} from "./window-foreground";

class FakeWindow implements ForegroundWindow {
  destroyed = false;
  visible = true;
  minimized = false;
  focused = true;
  readonly sent: Array<{ channel: string; args: unknown[] }> = [];
  private readonly listeners = new Map<string, Set<() => void>>();

  webContents = {
    send: (channel: string, ...args: unknown[]): void => {
      this.sent.push({ channel, args });
    },
  };

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  isFocused(): boolean {
    return this.focused;
  }

  on(event: string, listener: () => void): this {
    const set = this.listeners.get(event) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  removeListener(event: string, listener: () => void): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  emit(event: string): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener();
  }
}

describe("windowForeground", () => {
  it("is false for a missing or destroyed window", () => {
    expect(windowForeground(null)).toBe(false);
    expect(windowForeground(undefined)).toBe(false);
    const win = new FakeWindow();
    win.destroyed = true;
    expect(windowForeground(win)).toBe(false);
  });

  it("requires visible, unminimized, and focused", () => {
    const win = new FakeWindow();
    expect(windowForeground(win)).toBe(true);

    win.visible = false;
    expect(windowForeground(win)).toBe(false);

    win.visible = true;
    win.minimized = true;
    expect(windowForeground(win)).toBe(false);

    win.minimized = false;
    win.focused = false;
    expect(windowForeground(win)).toBe(false);
  });
});

describe("installWindowForegroundEvents", () => {
  it("subscribes to every lifecycle event that can change focus", () => {
    const win = new FakeWindow();
    installWindowForegroundEvents(win);
    for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"]) {
      expect(win.listenerCount(event)).toBe(1);
    }
  });

  it("emits the default channel with the current state", () => {
    const win = new FakeWindow();
    installWindowForegroundEvents(win);
    win.emit("focus");
    expect(win.sent).toEqual([
      { channel: WINDOW_FOREGROUND_CHANNEL, args: [true] },
    ]);
  });

  it("deduplicates unchanged state", () => {
    const win = new FakeWindow();
    installWindowForegroundEvents(win);

    win.emit("focus");
    win.emit("show");
    expect(win.sent).toHaveLength(1);

    win.focused = false;
    win.emit("blur");
    win.emit("hide");
    expect(win.sent).toHaveLength(2);
    expect(win.sent[1]?.args).toEqual([false]);

    win.visible = true;
    win.focused = true;
    win.emit("show");
    expect(win.sent).toHaveLength(3);
    expect(win.sent[2]?.args).toEqual([true]);
  });

  it("stays quiet once the window is destroyed", () => {
    const win = new FakeWindow();
    installWindowForegroundEvents(win);
    win.destroyed = true;
    win.emit("focus");
    win.emit("blur");
    expect(win.sent).toHaveLength(0);
  });

  it("honours a custom channel", () => {
    const win = new FakeWindow();
    installWindowForegroundEvents(win, "custom:channel");
    win.emit("focus");
    expect(win.sent[0]?.channel).toBe("custom:channel");
  });

  it("removes every listener when disposed", () => {
    const win = new FakeWindow();
    const dispose = installWindowForegroundEvents(win);
    dispose();
    for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"]) {
      expect(win.listenerCount(event)).toBe(0);
    }
  });
});

describe("installViewForegroundEvents", () => {
  it("reports true only while the view is active", () => {
    const win = new FakeWindow();
    let active = true;
    const handle = installViewForegroundEvents(win, win.webContents, () => active);

    handle.notify();
    expect(win.sent).toEqual([
      { channel: WINDOW_FOREGROUND_CHANNEL, args: [true] },
    ]);

    active = false;
    win.emit("focus");
    expect(win.sent[1]?.args).toEqual([false]);

    active = true;
    handle.notify();
    expect(win.sent[2]?.args).toEqual([true]);
    handle.dispose();
  });

  it("deduplicates and removes listeners on dispose", () => {
    const win = new FakeWindow();
    const handle = installViewForegroundEvents(win, win.webContents, () => true);
    win.emit("focus");
    win.emit("show");
    expect(win.sent).toHaveLength(1);

    handle.dispose();
    for (const event of ["focus", "blur", "show", "hide", "minimize", "restore"]) {
      expect(win.listenerCount(event)).toBe(0);
    }
  });
});
