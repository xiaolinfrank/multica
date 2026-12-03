import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getWebNotificationPermission,
  hasNativeNotificationBridge,
  isWebNotificationSupported,
  registerSystemNotificationClickHandler,
  requestWebNotificationPermission,
  showSystemNotification,
  showWebNotification,
  systemNotificationPath,
  systemNotificationSuppressedByFocus,
  type SystemNotificationPayload,
} from "./system-notification";

// The core test environment is Node — `window`/`Notification` don't exist.
// These tests install a minimal `window.Notification` stub on `globalThis`
// (the same surface `getNotificationCtor` reads) to exercise the browser path.

type Created = { title: string; options?: NotificationOptions; instance: FakeNotification };

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(
    public title: string,
    public options?: NotificationOptions,
  ) {
    created.push({ title, options, instance: this });
  }
}

let created: Created[] = [];

function installWindow(
  ctor: unknown,
  focus: () => void = () => {},
): void {
  (globalThis as Record<string, unknown>).window = { Notification: ctor, focus };
}

function payload(
  overrides: Partial<SystemNotificationPayload> = {},
): SystemNotificationPayload {
  return {
    slug: "workspace-a",
    itemId: "item-1",
    issueKey: "issue-1",
    title: "Mentioned you",
    body: "in a comment",
    ...overrides,
  };
}

afterEach(() => {
  created = [];
  FakeNotification.permission = "granted";
  FakeNotification.requestPermission.mockClear();
  registerSystemNotificationClickHandler(null);
  delete (globalThis as Record<string, unknown>).window;
  delete (globalThis as Record<string, unknown>).desktopAPI;
  delete (globalThis as Record<string, unknown>).document;
});

describe("isWebNotificationSupported / getWebNotificationPermission", () => {
  it("reports unsupported when there is no window", () => {
    expect(isWebNotificationSupported()).toBe(false);
    expect(getWebNotificationPermission()).toBe("unsupported");
  });

  it("reflects the browser's current permission when supported", () => {
    installWindow(FakeNotification);
    FakeNotification.permission = "denied";
    expect(isWebNotificationSupported()).toBe(true);
    expect(getWebNotificationPermission()).toBe("denied");
  });
});

describe("requestWebNotificationPermission", () => {
  it("returns 'unsupported' without the API", async () => {
    await expect(requestWebNotificationPermission()).resolves.toBe("unsupported");
  });

  it("prompts only when permission is 'default'", async () => {
    installWindow(FakeNotification);
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockResolvedValueOnce("granted");

    await expect(requestWebNotificationPermission()).resolves.toBe("granted");
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("does not re-prompt once already decided", async () => {
    installWindow(FakeNotification);
    FakeNotification.permission = "denied";

    await expect(requestWebNotificationPermission()).resolves.toBe("denied");
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  });
});

describe("showWebNotification", () => {
  it("opens a chat alert directly in Chat while preserving inbox routing", () => {
    expect(systemNotificationPath({ slug: "workspace-a", chatSessionId: "session-1" })).toBe("/workspace-a/chat?session=session-1");
    expect(systemNotificationPath({ slug: "workspace-a", issueKey: "issue-1" })).toBe("/workspace-a/inbox?issue=issue-1");
    expect(systemNotificationPath({ slug: "", chatSessionId: "session-1" })).toBeNull();
    expect(systemNotificationPath({ slug: "workspace-a" })).toBeNull();
  });

  it("routes browser chat notification clicks without an inbox selector", () => {
    installWindow(FakeNotification);
    const onClick = vi.fn();
    registerSystemNotificationClickHandler(onClick);
    const chat = { slug: "workspace-a", itemId: "chat:message-1", chatSessionId: "session-1", title: "Review changes", body: "Done" };
    showWebNotification(chat);
    created[0]?.instance.onclick?.();
    expect(onClick).toHaveBeenCalledWith(chat);
    expect(systemNotificationPath(onClick.mock.calls[0]![0])).toBe("/workspace-a/chat?session=session-1");
  });

  it("does nothing when the API is unavailable", () => {
    expect(() => showWebNotification(payload())).not.toThrow();
    expect(created).toHaveLength(0);
  });

  it("does nothing unless permission is granted", () => {
    installWindow(FakeNotification);
    FakeNotification.permission = "default";
    showWebNotification(payload());
    expect(created).toHaveLength(0);
  });

  it("shows a banner with body + a dedup tag when granted", () => {
    installWindow(FakeNotification);
    showWebNotification(payload());
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe("Mentioned you");
    expect(created[0]?.options).toMatchObject({ body: "in a comment", tag: "item-1" });
  });

  it("routes a click to the registered handler and closes the banner", () => {
    const focus = vi.fn();
    installWindow(FakeNotification, focus);
    const onClick = vi.fn();
    registerSystemNotificationClickHandler(onClick);

    showWebNotification(payload());
    created[0]?.instance.onclick?.();

    expect(focus).toHaveBeenCalledTimes(1);
    expect(created[0]?.instance.close).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith(payload());
  });

  it("swallows constructors that throw (e.g. service-worker-only engines)", () => {
    class ThrowingNotification {
      static permission: NotificationPermission = "granted";
      constructor() {
        throw new Error("requires a ServiceWorkerRegistration");
      }
    }
    installWindow(ThrowingNotification);
    expect(() => showWebNotification(payload())).not.toThrow();
  });
});

describe("hasNativeNotificationBridge / systemNotificationSuppressedByFocus", () => {
  function installDesktopAPI(value: unknown): void {
    (globalThis as Record<string, unknown>).desktopAPI = value;
  }

  function installDocument(focused: boolean): void {
    (globalThis as Record<string, unknown>).document = { hasFocus: () => focused };
  }

  it("is false without a desktopAPI", () => {
    expect(hasNativeNotificationBridge()).toBe(false);
  });

  it("is false when showNotification is missing or not a function", () => {
    installDesktopAPI({});
    expect(hasNativeNotificationBridge()).toBe(false);
    installDesktopAPI({ showNotification: "nope" });
    expect(hasNativeNotificationBridge()).toBe(false);
  });

  it("is true when showNotification is a function, even for the thin shell", () => {
    installDesktopAPI({ shellKind: "thin", showNotification: vi.fn() });
    expect(hasNativeNotificationBridge()).toBe(true);
  });

  it("suppresses web notifications on web focus but not on the native bridge", () => {
    installDocument(true);
    expect(systemNotificationSuppressedByFocus()).toBe(true);

    installDesktopAPI({ shellKind: "thin", showNotification: vi.fn() });
    expect(systemNotificationSuppressedByFocus()).toBe(false);
  });

  it("does not suppress when the document is unfocused", () => {
    installDocument(false);
    expect(systemNotificationSuppressedByFocus()).toBe(false);
  });
});

describe("showSystemNotification", () => {
  it("routes to desktopAPI.showNotification without constructing a browser notification", () => {
    const showNotification = vi.fn();
    (globalThis as Record<string, unknown>).desktopAPI = { showNotification };
    installWindow(FakeNotification);

    const next = payload();
    showSystemNotification(next);

    expect(showNotification).toHaveBeenCalledWith(next);
    expect(created).toHaveLength(0);
  });

  it("falls back to showWebNotification when no native bridge exists", () => {
    installWindow(FakeNotification);

    showSystemNotification(payload());

    expect(created).toHaveLength(1);
  });
});
