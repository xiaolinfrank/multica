import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@multica/core/i18n/react";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { RESOURCES } from "@multica/views/locales";
import type { ShareLinkInfo } from "@multica/core/types";

const state = vi.hoisted(() => ({
  push: vi.fn(),
  refreshMe: vi.fn(),
  info: vi.fn(),
  join: vi.fn(),
  listWorkspaces: vi.fn(),
}));

vi.mock("@multica/views/navigation", () => ({
  useNavigation: () => ({ push: state.push }),
}));

vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector: (auth: { user: { id: string } }) => unknown) =>
      selector({ user: { id: "user-1" } }),
    { getState: () => ({ refreshMe: state.refreshMe }) },
  ),
}));

vi.mock("@multica/core/api", () => {
  class ApiError extends Error {}
  return {
    api: {
      getShareLinkInfo: state.info,
      joinByShareLink: state.join,
      listWorkspaces: state.listWorkspaces,
    },
    ApiError,
    errorCode: (error: unknown) => (error as { code?: string }).code,
  };
});

const { JoinShareLinkOverlay } = await import("./join-share-link-overlay");

function renderOverlay(code = "abc") {
  const onJoined = vi.fn();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" resources={RESOURCES}>
        <JoinShareLinkOverlay code={code} onJoined={onJoined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { onJoined, queryClient };
}

const info: ShareLinkInfo = {
  workspace_name: "Biomed",
  workspace_slug: "biomed",
  creator_name: "Ada",
  role: "member",
};

describe("JoinShareLinkOverlay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.refreshMe.mockResolvedValue(undefined);
    state.info.mockResolvedValue(info);
    state.join.mockResolvedValue({
      member: {},
      workspace_id: "ws-1",
      workspace_slug: "biomed",
    });
    state.listWorkspaces.mockResolvedValue([{ id: "ws-1", slug: "biomed" }]);
  });

  it("loads the preview, joins, refreshes the session and enters the workspace", async () => {
    const { onJoined, queryClient } = renderOverlay();

    expect(
      await screen.findByText(/You're invited to Biomed/),
    ).toBeInTheDocument();
    expect(state.info).toHaveBeenCalledWith("abc");

    fireEvent.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => {
      expect(state.join).toHaveBeenCalledWith("abc");
    });
    expect(await screen.findByText("Joined!")).toBeInTheDocument();
    expect(state.refreshMe).toHaveBeenCalledOnce();
    console.log("listkey", JSON.stringify(workspaceKeys.list()));
    expect(queryClient.getQueryData(workspaceKeys.list())).toEqual([
      { id: "ws-1", slug: "biomed" },
    ]);
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith("biomed"), {
      timeout: 2500,
    });
  });

  it("reports an expired link and offers discovery", async () => {
    state.info.mockRejectedValue(new Error("gone"));

    renderOverlay("expired");

    expect(
      await screen.findByText("This invite link is invalid or has expired."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Go home" }));

    expect(state.push).toHaveBeenCalledWith("/workspaces/discover");
  });
});
