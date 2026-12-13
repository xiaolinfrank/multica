// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { ApiClient } from "./client";

const range = { from: "2026-01-01", to: "2026-01-08" };
const operationId = "00000000-0000-4000-8000-000000000001";
const userId = "00000000-0000-4000-8000-000000000002";

afterEach(() => {
  vi.unstubAllGlobals();
  setCurrentWorkspace(null, null);
});

it("uses authenticated account requests without ambient workspace scope", async () => {
  setCurrentWorkspace("example", "workspace-1");
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ version: 1, scope: "user", grain: "total", rows: [] }))
    .mockResolvedValueOnce(Response.json({ version: 1, items: [] }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://example.test");
  client.setToken("test-token");
  const signal = new AbortController().signal;

  await client.getManagedUsageSummary(range, signal);
  await client.getManagedUsageOperations(range, "next +/", signal);

  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://example.test/api/ai/usage/me/summary?grain=total&group_by=service_type&from=2026-01-01&to=2026-01-08");
  expect(fetchMock.mock.calls[1]?.[0]).toBe("https://example.test/api/ai/usage/me/operations?from=2026-01-01&to=2026-01-08&limit=20&cursor=next+%2B%2F");
  for (const [, init] of fetchMock.mock.calls) {
    expect(init).toMatchObject({ signal, credentials: "include", headers: { Authorization: "Bearer test-token" } });
    expect(init.headers).not.toHaveProperty("X-Workspace-Slug");
    expect(init.headers).not.toHaveProperty("X-Workspace-ID");
  }
});

it("preserves explicit zero and degrades malformed or absent fields to unknown", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({
      version: 1, scope: "user", grain: "total",
      rows: [{ service_type: "llm", input_tokens: 0, total_tokens: null, output_tokens: "7", failed_count: -1 }],
    }))
    .mockResolvedValueOnce(Response.json({
      version: 1,
      items: [{
        operation_id: operationId, user_id: userId, service_type: "future", status: "future", accepted_at: "invalid",
        workspace_id: "invalid", attribution: "future", scene: "future", usage: { quality: "future", returned_images: 0 },
      }],
      next_cursor: 12,
    })));
  const client = new ApiClient("https://example.test");

  expect(await client.getManagedUsageSummary(range)).toEqual([expect.objectContaining({
    serviceType: "llm", inputTokens: 0, outputTokens: null, totalTokens: null, failedCount: null, pendingCount: null,
  })]);
  expect(await client.getManagedUsageOperations(range, null)).toMatchObject({
    items: [{
      operationId, userId, serviceType: "unknown", status: "unknown", delivery: "unknown", model: null, acceptedAt: null,
      workspaceId: null, attribution: "unknown", scene: "unknown", usage: { quality: "unknown", returnedImages: 0 },
    }],
    nextCursor: null,
    archivedDays: [],
  });
});

it("reports unreadable envelopes as errors instead of empty usage", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ version: 1, scope: "user", grain: "total" }))
    .mockResolvedValueOnce(Response.json({ version: 1, items: [{ operation_id: "invalid" }] })));
  const client = new ApiClient("https://example.test");
  await expect(client.getManagedUsageSummary(range)).rejects.toThrow("Malformed response");
  await expect(client.getManagedUsageOperations(range, null)).rejects.toThrow("Malformed response");
});
