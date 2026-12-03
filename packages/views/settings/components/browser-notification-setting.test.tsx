import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import enSettings from "../../locales/en/settings.json";
import {
  BrowserNotificationSetting,
  browserNotificationSettingAvailable,
} from "./browser-notification-setting";

function FakeNotification() {}
Object.defineProperty(FakeNotification, "permission", {
  configurable: true,
  value: "granted",
});

function installNotification(): void {
  Object.defineProperty(window, "Notification", {
    configurable: true,
    value: FakeNotification,
  });
}

function installDesktopAPI(value: unknown): void {
  Object.defineProperty(window, "desktopAPI", {
    configurable: true,
    value,
  });
}

function renderSetting() {
  return render(
    <I18nProvider locale="en" resources={{ en: { settings: enSettings } }}>
      <BrowserNotificationSetting />
    </I18nProvider>,
  );
}

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).Notification;
  delete (window as unknown as Record<string, unknown>).desktopAPI;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).Notification;
  delete (window as unknown as Record<string, unknown>).desktopAPI;
});

describe("browserNotificationSettingAvailable", () => {
  it("is available in a regular browser with the Notification API", () => {
    installNotification();
    expect(browserNotificationSettingAvailable()).toBe(true);
  });

  it("is unavailable in the full Electron desktop app", () => {
    installNotification();
    installDesktopAPI({ pickDirectory: () => Promise.resolve({ ok: true }) });
    expect(browserNotificationSettingAvailable()).toBe(false);
  });

  it("is unavailable in the thin shell that exposes native notifications", () => {
    installNotification();
    installDesktopAPI({ shellKind: "thin", showNotification: () => {} });
    expect(browserNotificationSettingAvailable()).toBe(false);
  });

  it("is available in the thin shell without native notifications", () => {
    installNotification();
    installDesktopAPI({ shellKind: "thin" });
    expect(browserNotificationSettingAvailable()).toBe(true);
  });

  it("is unavailable when the Notification API is missing", () => {
    expect(browserNotificationSettingAvailable()).toBe(false);
  });
});

describe("<BrowserNotificationSetting />", () => {
  it("renders in a regular browser", () => {
    installNotification();
    const { container } = renderSetting();
    expect(container.firstChild).not.toBeNull();
  });

  it("renders nothing in the full Electron desktop app", () => {
    installNotification();
    installDesktopAPI({ pickDirectory: () => Promise.resolve({ ok: true }) });
    const { container } = renderSetting();
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing in the thin shell with native notifications", () => {
    installNotification();
    installDesktopAPI({ shellKind: "thin", showNotification: () => {} });
    const { container } = renderSetting();
    expect(container.firstChild).toBeNull();
  });

  it("renders in the thin shell without native notifications", () => {
    installNotification();
    installDesktopAPI({ shellKind: "thin" });
    const { container } = renderSetting();
    expect(container.firstChild).not.toBeNull();
  });

  it("renders nothing when the Notification API is missing", () => {
    const { container } = renderSetting();
    expect(container.firstChild).toBeNull();
  });
});
