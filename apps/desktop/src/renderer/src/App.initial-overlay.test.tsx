import type { ReactNode } from "react";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import enAuth from "@multica/views/locales/en/auth.json";

/**
 * The zero-workspace bootstrap decision must match
 * `resolvePostAuthDestination`: a brand-new account and a returning user who
 * left every workspace both land on discovery. Onboarding stays reserved for
 * users who have a workspace but have not completed the flow yet.
 */

const state = vi.hoisted(() => ({
  onboarded: true,
  workspaces: [] as { id: string; slug: string }[],
  open: vi.fn(),
  close: vi.fn(),
  overlay: null as null | { type: string },
  setCurrentWorkspace: vi.fn(),
  listMyInvitations: vi.fn(),
  setQueryData: vi.fn(),
  auth: {
    isLoading: false,
    status: "authenticated" as const,
    user: { id: "user-a", email: "alice@example.com", name: "Alice" },
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    clear: vi.fn(),
    setQueryData: state.setQueryData,
  }),
}));

vi.mock("@multica/core/platform", () => ({
  CoreProvider: ({ children }: { children: ReactNode }) => (
    <I18nProvider locale="en" resources={{ en: { auth: enAuth } }}>
      {children}
    </I18nProvider>
  ),
  setCurrentWorkspace: state.setCurrentWorkspace,
}));

vi.mock("@multica/core/i18n", () => ({
  pickLocale: () => "en",
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector: (auth: typeof state.auth) => unknown) => selector(state.auth),
    {
      getState: () => state.auth,
      subscribe: () => () => {},
    },
  ),
}));

vi.mock("@multica/core/workspace/queries", () => ({
  workspaceKeys: {
    list: () => ["workspace-list"],
    myInvitations: () => ["my-invitations"],
  },
}));

vi.mock("@multica/core/workspace", () => ({
  useWorkspaceList: () => ({
    isFetching: false,
    ready: true,
    refetch: vi.fn(),
    unavailable: false,
    workspaces: state.workspaces,
  }),
}));

vi.mock("@multica/core/api", () => ({
  api: {
    getMeWithToken: vi.fn(),
    listMyInvitations: state.listMyInvitations,
    listWorkspaces: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@multica/core/paths", () => ({
  useHasOnboarded: () => state.onboarded,
}));

vi.mock("@multica/core/analytics", () => ({ captureEvent: vi.fn() }));
vi.mock("@multica/ui/components/common/theme-provider", () => ({
  ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useTheme: () => ({ theme: "system" }),
}));
vi.mock("@multica/ui/components/common/multica-icon", () => ({
  MulticaIcon: () => <div data-testid="app-loading" />,
}));
vi.mock("@multica/ui/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@multica/views/locales", () => ({ RESOURCES: { en: { auth: enAuth } } }));

vi.mock("./pages/login", () => ({
  DesktopLoginPage: () => <div data-testid="login-page" />,
}));
vi.mock("./pages/auth-recovery", () => ({
  DesktopAuthRecoveryPage: () => <div data-testid="auth-recovery" />,
}));
vi.mock("./components/desktop-layout", () => ({
  DesktopShell: () => <div data-testid="desktop-shell" />,
}));
vi.mock("./components/update-notification", () => ({
  UpdateNotification: () => null,
}));
vi.mock("./components/issue-window", () => ({
  IssueWindow: () => <div data-testid="issue-window" />,
}));
vi.mock("./stores/tab-store", () => ({
  useTabStore: Object.assign(
    (selector: (value: Record<string, unknown>) => unknown) =>
      selector({
        activeWorkspaceSlug: null,
        byWorkspace: {},
        reset: vi.fn(),
        switchWorkspace: vi.fn(),
        validateWorkspaceSlugs: vi.fn(),
      }),
    {
      getState: () => ({
        activeWorkspaceSlug: null,
        byWorkspace: {},
        reset: vi.fn(),
        switchWorkspace: vi.fn(),
        validateWorkspaceSlugs: vi.fn(),
      }),
    },
  ),
}));
vi.mock("./stores/window-overlay-store", () => ({
  useWindowOverlayStore: Object.assign(
    () => state.overlay,
    {
      getState: () => ({
        close: state.close,
        open: state.open,
        overlay: state.overlay,
      }),
    },
  ),
}));
vi.mock("./hooks/use-open-settings-shortcut", () => ({
  useOpenSettingsShortcut: () => {},
}));
vi.mock("./hooks/use-tab-selection-shortcut", () => ({
  useTabSelectionShortcut: () => {},
}));
vi.mock("./platform/daemon-ipc-bridge", () => ({
  useDaemonIPCBridge: () => {},
}));
vi.mock("./platform/daemon-login-sync", () => ({
  syncDaemonOnLogin: vi.fn(),
}));
vi.mock("./platform/i18n-adapter", () => ({
  createDesktopLocaleAdapter: () => ({
    getSystemPreferences: () => ["en"],
    getUserChoice: () => null,
    persist: vi.fn(),
  }),
}));
vi.mock("./platform/client-usage-reporter", () => ({
  DesktopClientUsageReporter: () => null,
}));
vi.mock("./platform/diagnostic-route-reporter", () => ({
  DiagnosticRouteReporter: () => null,
}));
vi.mock("./freeze-flush", () => ({ flushFreezeBreadcrumb: vi.fn() }));
vi.mock("./platform/auth-session-bridge", () => ({
  DesktopAuthSessionBridge: () => null,
}));
vi.mock("./platform/session-teardown", () => ({
  tearDownOnLogout: vi.fn(),
  tearDownOnSessionExpiry: vi.fn(),
}));

const { default: App } = await import("./App");

describe("App initial pre-workspace overlay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.onboarded = true;
    state.workspaces = [];
    state.overlay = null;
    state.listMyInvitations.mockResolvedValue([]);
    localStorage.clear();
    Object.assign(window, {
      daemonAPI: {
        clearToken: vi.fn(),
        restart: vi.fn(),
        setTargetApiUrl: vi.fn(),
        stop: vi.fn(),
        syncToken: vi.fn(),
      },
      desktopAPI: {
        ackFreeze: vi.fn(),
        appInfo: { os: "macos", version: "0.5.1" },
        closeWindow: vi.fn(),
        getLastFreeze: vi.fn(),
        onAuthCallbackRejected: () => () => {},
        onAuthToken: () => () => {},
        onCloseActiveTab: () => () => {},
        onContextMenu: () => () => {},
        onInviteOpen: () => () => {},
        onIssueOpen: () => () => {},
        onSystemLocaleChanged: () => () => {},
        reportAuthSession: vi.fn(),
        runtimeConfig: {
          config: {
            apiUrl: "http://localhost:8080",
            wsUrl: "ws://localhost:8080",
            appUrl: "http://localhost:3000",
          },
          ok: true,
        },
        systemLocale: "en",
        windowContext: { kind: "main" },
      },
    });
  });

  it("opens discovery when the onboarded user has no workspace", async () => {
    render(<App />);

    await waitFor(() => {
      expect(state.open).toHaveBeenCalledWith({ type: "discover-workspaces" });
    });
    expect(state.setCurrentWorkspace).toHaveBeenCalledWith(null, null);
  });

  it("opens discovery for a brand-new user with no workspace", async () => {
    state.onboarded = false;

    render(<App />);

    await waitFor(() => {
      expect(state.open).toHaveBeenCalledWith({ type: "discover-workspaces" });
    });
  });

  it("opens onboarding for an un-onboarded user who has a workspace", async () => {
    state.onboarded = false;
    state.workspaces = [{ id: "ws-1", slug: "acme" }];

    render(<App />);

    await waitFor(() => {
      expect(state.open).toHaveBeenCalledWith({ type: "onboarding" });
    });
  });

  it("leaves an onboarded user with a workspace on the dashboard", async () => {
    state.workspaces = [{ id: "ws-1", slug: "acme" }];

    render(<App />);

    await waitFor(() => {
      expect(state.overlay).toBeNull();
      expect(window.document.body).toBeTruthy();
    });
    expect(state.open).not.toHaveBeenCalled();
  });
});
