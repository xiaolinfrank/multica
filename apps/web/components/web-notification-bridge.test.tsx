import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type DesktopInboxOpenPayload = {
  slug: string;
  itemId: string;
  issueKey?: string;
  chatSessionId?: string;
};

const state = vi.hoisted(() => ({
  workspace: { id: "ws-a", slug: "workspace-a" } as {
    id: string;
    slug: string;
  } | null,
  push: vi.fn(),
  useDesktopUnreadBadge: vi.fn(),
  browserHandler: null as ((payload: DesktopInboxOpenPayload) => void) | null,
}));

vi.mock("@multica/core/paths", () => ({
  useCurrentWorkspace: () => state.workspace,
}));
vi.mock("@multica/views/platform", () => ({
  useDesktopUnreadBadge: state.useDesktopUnreadBadge,
}));
vi.mock("@multica/views/navigation", () => ({
  useNavigation: () => ({ push: state.push }),
}));
vi.mock("@multica/core/platform", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@multica/core/platform")>();
  return {
    ...actual,
    registerSystemNotificationClickHandler: (
      handler: ((payload: DesktopInboxOpenPayload) => void) | null,
    ) => {
      state.browserHandler = handler;
    },
  };
});

import { WebNotificationBridge } from "./web-notification-bridge";

function renderBridge() {
  return render(<WebNotificationBridge />);
}

function deleteDesktopAPI(): void {
  delete (window as unknown as Record<string, unknown>).desktopAPI;
}

const inboxPayload: DesktopInboxOpenPayload = {
  slug: "workspace-a",
  itemId: "item-1",
  issueKey: "issue-1",
};
const chatPayload: DesktopInboxOpenPayload = {
  slug: "workspace-a",
  itemId: "chat:message-1",
  chatSessionId: "session-1",
};

beforeEach(() => {
  state.workspace = { id: "ws-a", slug: "workspace-a" };
  state.push = vi.fn();
  state.useDesktopUnreadBadge.mockClear();
  state.browserHandler = null;
  deleteDesktopAPI();
});

afterEach(() => {
  cleanup();
  deleteDesktopAPI();
});

describe("browser notification clicks", () => {
  it("routes inbox and chat payloads through systemNotificationPath", () => {
    renderBridge();
    expect(state.browserHandler).not.toBeNull();

    act(() => state.browserHandler!(inboxPayload));
    expect(state.push).toHaveBeenCalledWith(
      "/workspace-a/inbox?issue=issue-1",
    );

    state.push.mockClear();
    act(() => state.browserHandler!(chatPayload));
    expect(state.push).toHaveBeenCalledWith(
      "/workspace-a/chat?session=session-1",
    );
  });

  it("ignores payloads with an empty source slug", () => {
    renderBridge();
    act(() =>
      state.browserHandler!({ ...inboxPayload, slug: "" }),
    );
    expect(state.push).not.toHaveBeenCalled();
  });
});

describe("native desktop notification clicks", () => {
  it("routes through systemNotificationPath and unsubscribes on unmount", () => {
    let nativeHandler: ((payload: DesktopInboxOpenPayload) => void) | null =
      null;
    const unsubscribe = vi.fn();
    const onInboxOpen = vi.fn(
      (handler: (payload: DesktopInboxOpenPayload) => void) => {
        nativeHandler = handler;
        return unsubscribe;
      },
    );
    Object.defineProperty(window, "desktopAPI", {
      configurable: true,
      value: { onInboxOpen },
    });

    const view = renderBridge();
    expect(onInboxOpen).toHaveBeenCalledTimes(1);

    act(() => nativeHandler!(inboxPayload));
    expect(state.push).toHaveBeenCalledWith(
      "/workspace-a/inbox?issue=issue-1",
    );

    state.push.mockClear();
    act(() => nativeHandler!(chatPayload));
    expect(state.push).toHaveBeenCalledWith(
      "/workspace-a/chat?session=session-1",
    );

    state.push.mockClear();
    act(() => nativeHandler!({ ...inboxPayload, slug: "" }));
    expect(state.push).not.toHaveBeenCalled();

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("works without a native bridge", () => {
    expect(() => renderBridge()).not.toThrow();
  });
});

describe("desktop unread badge", () => {
  it("mirrors the current workspace id, or null when absent", () => {
    renderBridge();
    expect(state.useDesktopUnreadBadge).toHaveBeenLastCalledWith("ws-a");

    cleanup();
    state.workspace = null;
    renderBridge();
    expect(state.useDesktopUnreadBadge).toHaveBeenLastCalledWith(null);
  });
});

describe("listener stability", () => {
  it("keeps one listener while invoking the latest push", () => {
    const firstPush = vi.fn();
    state.push = firstPush;

    const view = renderBridge();
    const handler = state.browserHandler;
    expect(handler).not.toBeNull();

    const secondPush = vi.fn();
    state.push = secondPush;
    view.rerender(<WebNotificationBridge />);

    // The effect has no deps, so the listener is not re-registered.
    expect(state.browserHandler).toBe(handler);

    act(() => handler!(inboxPayload));
    expect(secondPush).toHaveBeenCalledWith(
      "/workspace-a/inbox?issue=issue-1",
    );
    expect(firstPush).not.toHaveBeenCalled();
  });
});
