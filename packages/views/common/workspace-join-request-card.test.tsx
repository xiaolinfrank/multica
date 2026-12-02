import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithI18n } from "../test/i18n";

const request = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));
const approveAsync = vi.hoisted(() => vi.fn());
const rejectAsync = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: request.current, isLoading: false }),
}));

vi.mock("@multica/core/workspace/queries", () => ({
  workspaceJoinRequestOptions: (wsId: string, requestId: string) => ({
    queryKey: ["join-request", wsId, requestId],
  }),
}));

vi.mock("@multica/core/workspace/mutations", () => ({
  useApproveJoinRequest: () => ({ mutateAsync: approveAsync, isPending: false }),
  useRejectJoinRequest: () => ({ mutateAsync: rejectAsync, isPending: false }),
}));

vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    settings: () => "/acme/settings",
  }),
}));

vi.mock("../navigation", () => ({
  AppLink: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { InboxJoinRequest } from "./workspace-join-request-card";

const item = {
  id: "item-1",
  workspace_id: "ws-1",
  type: "workspace_join_requested",
  title: "Ada requested to join Acme",
  body: "",
  details: { request_id: "req-1", applicant_name: "Ada Lovelace" },
} as never;

describe("InboxJoinRequest", () => {
  beforeEach(() => {
    approveAsync.mockReset();
    rejectAsync.mockReset();
    request.current = {
      id: "req-1",
      workspace_id: "ws-1",
      user_id: "user-2",
      status: "pending",
      message: "I work on the design system.",
      reviewed_by: null,
      reviewed_at: null,
      review_note: "",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-11-01T00:00:00Z",
      user_name: "Ada Lovelace",
      user_email: "ada@acme.dev",
    };
  });

  it("approves a pending request as a member by default", async () => {
    approveAsync.mockResolvedValue({});
    renderWithI18n(
      <InboxJoinRequest workspaceId="ws-1" requestId="req-1" item={item} />,
    );

    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("ada@acme.dev")).toBeInTheDocument();
    expect(
      screen.getByText("I work on the design system."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /approve/i }));

    await waitFor(() =>
      expect(approveAsync).toHaveBeenCalledWith({
        requestId: "req-1",
        role: "member",
      }),
    );
  });

  it("shows the resolved state with its reviewer and note", () => {
    request.current = {
      ...request.current,
      status: "approved",
      reviewed_by: "user-1",
      review_note: "Welcome aboard",
      reviewer_name: "Grace Hopper",
    };
    renderWithI18n(
      <InboxJoinRequest workspaceId="ws-1" requestId="req-1" item={item} />,
    );

    expect(screen.getByText("Approved by Grace Hopper")).toBeInTheDocument();
    expect(screen.getByText("Note: Welcome aboard")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /approve/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /manage requests/i })).toHaveAttribute(
      "href",
      "/acme/settings?tab=members&section=requests",
    );
  });
});
