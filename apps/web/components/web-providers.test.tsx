import { renderToString } from "react-dom/server";
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocaleBundleProps } from "./i18n/locale-bundle";

const installUserTimingCap = vi.hoisted(() => vi.fn());
const clearLoggedInCookie = vi.hoisted(() => vi.fn());
const coreProviderProps = vi.hoisted(() => ({
  current: null as { onLogout?: () => void } | null,
}));

vi.mock("@multica/core/diagnostics", () => ({ installUserTimingCap }));
vi.mock("@multica/core/platform", () => ({
  CoreProvider: (props: {
    children: React.ReactNode;
    onLogout?: () => void;
  }) => {
    coreProviderProps.current = props;
    return <>{props.children}</>;
  },
}));
vi.mock("@/features/auth/auth-cookie", () => ({
  setLoggedInCookie: vi.fn(),
  clearLoggedInCookie,
}));
vi.mock("@multica/core/i18n/browser", () => ({
  createBrowserCookieLocaleAdapter: () => ({}),
}));
vi.mock("@/platform/navigation", () => ({
  WebNavigationProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/platform/scroll-restoration", () => ({
  WebScrollRestorationProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/platform/user-locale-sync", () => ({ useUserLocaleSyncEnabled: () => false }));
vi.mock("@/components/i18n/locale-bundle", () => ({
  LocaleBundle: ({ children }: LocaleBundleProps) => children({}),
}));

import { WebProviders } from "./web-providers";

const tree = (
  <WebProviders locale="en">
    <span />
  </WebProviders>
);

function deleteDesktopAPI(): void {
  delete (window as unknown as Record<string, unknown>).desktopAPI;
}

afterEach(() => {
  vi.unstubAllEnvs();
  installUserTimingCap.mockClear();
  clearLoggedInCookie.mockClear();
  coreProviderProps.current = null;
  deleteDesktopAPI();
});

describe("WebProviders user timing cap", () => {
  it("installs the cap in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    render(tree);
    expect(installUserTimingCap).toHaveBeenCalledTimes(1);
  });

  it("does not install the cap in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    render(tree);
    expect(installUserTimingCap).not.toHaveBeenCalled();
  });

  it("does not install the cap during server rendering", () => {
    vi.stubEnv("NODE_ENV", "development");
    renderToString(tree);
    expect(installUserTimingCap).not.toHaveBeenCalled();
  });
});

describe("WebProviders logout", () => {
  it("clears the auth cookie and the desktop unread badge", () => {
    const setUnreadBadge = vi.fn();
    Object.defineProperty(window, "desktopAPI", {
      configurable: true,
      value: { setUnreadBadge },
    });

    render(tree);
    act(() => coreProviderProps.current?.onLogout?.());

    expect(clearLoggedInCookie).toHaveBeenCalledTimes(1);
    expect(setUnreadBadge).toHaveBeenCalledWith(0);
  });

  it("stays safe without a desktop bridge", () => {
    render(tree);
    expect(() => act(() => coreProviderProps.current?.onLogout?.())).not.toThrow();
    expect(clearLoggedInCookie).toHaveBeenCalledTimes(1);
  });
});
