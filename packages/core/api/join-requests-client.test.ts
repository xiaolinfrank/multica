import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("workspace discovery client", () => {
  it("sends the search and paging parameters and parses the directory", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        items: [
          {
            id: "ws-1",
            name: "Acme",
            slug: "acme",
            member_count: 12,
            admin_names: ["Ada"],
            membership_status: "none",
            has_pending_invitation: false,
          },
        ],
        total: 1,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    const result = await client.discoverWorkspaces({
      q: "ac me",
      limit: 20,
      offset: 40,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.example.test/api/workspaces/discover?q=ac+me&limit=20&offset=40",
    );
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({
      slug: "acme",
      member_count: 12,
      admin_names: ["Ada"],
    });
  });

  it("degrades a malformed directory to an empty page", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ items: "nope", total: "x" })),
    );
    const client = new ApiClient("https://api.example.test");

    await expect(client.discoverWorkspaces()).resolves.toEqual({
      items: [],
      total: 0,
    });
  });
});

describe("workspace join request client", () => {
  it("creates a request with the optional message", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(
        {
          id: "req-1",
          workspace_id: "ws-1",
          user_id: "u-1",
          status: "pending",
          message: "hi",
        },
        201,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    const request = await client.createJoinRequest("ws-1", { message: "hi" });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.example.test/api/workspaces/ws-1/join-requests",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      message: "hi",
    });
    expect(request).toMatchObject({ id: "req-1", status: "pending" });
  });

  it("requests the admin list with a status filter and keeps counts", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ items: [], total: 4, pending_count: 2 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    const result = await client.listWorkspaceJoinRequests("ws-1", {
      status: "all",
      limit: 10,
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.example.test/api/workspaces/ws-1/join-requests?status=all&limit=10",
    );
    expect(result).toEqual({ items: [], total: 4, pending_count: 2 });
  });

  it("unwraps the approval envelope and rejects a malformed decision", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          request: {
            id: "req-1",
            workspace_id: "ws-1",
            user_id: "u-1",
            status: "approved",
          },
          member: { id: "m-1" },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ request: null }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    await expect(
      client.approveJoinRequest("ws-1", "req-1", { role: "member" }),
    ).resolves.toMatchObject({ id: "req-1", status: "approved" });

    await expect(
      client.rejectJoinRequest("ws-1", "req-1"),
    ).rejects.toThrow(/invalid workspace join request response/i);
  });

  it("lists the caller's requests and falls back to an empty list", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          items: [
            {
              id: "req-1",
              workspace_id: "ws-1",
              user_id: "u-1",
              status: "pending",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ nope: true }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    await expect(client.listMyJoinRequests()).resolves.toHaveLength(1);
    await expect(client.listMyJoinRequests()).resolves.toEqual([]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.example.test/api/join-requests",
    );
  });
});

describe("workspace ownership transfer client", () => {
  it("posts the target and demotion and parses both members", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        target: {
          id: "m-1",
          workspace_id: "ws-1",
          user_id: "u-2",
          role: "owner",
        },
        actor: {
          id: "m-2",
          workspace_id: "ws-1",
          user_id: "u-1",
          role: "admin",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new ApiClient("https://api.example.test");

    const result = await client.transferWorkspaceOwnership("ws-1", {
      target_member_id: "m-1",
      demote_self_to: "admin",
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.example.test/api/workspaces/ws-1/transfer-ownership",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      target_member_id: "m-1",
      demote_self_to: "admin",
    });
    expect(result.target.role).toBe("owner");
    expect(result.actor.role).toBe("admin");
  });

  it("fails loudly on a malformed transfer response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ target: {}, actor: null })),
    );
    const client = new ApiClient("https://api.example.test");

    await expect(
      client.transferWorkspaceOwnership("ws-1", { target_member_id: "m-1" }),
    ).rejects.toThrow(/invalid transfer ownership response/i);
  });
});
