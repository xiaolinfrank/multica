// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import {
  managedUsageOperationsOptions,
  managedUsageRange,
  managedUsageSummaryOptions,
} from "./managed-usage-queries";

const firstAccount = "00000000-0000-4000-8000-000000000001";
const secondAccount = "00000000-0000-4000-8000-000000000002";
const range = { from: "2026-01-01", to: "2026-01-08" };
const { session, getManagedUsageSummary, getManagedUsageOperations } = vi.hoisted(() => ({
  session: { accountId: "" },
  getManagedUsageSummary: vi.fn(),
  getManagedUsageOperations: vi.fn(),
}));

vi.mock("../api", () => ({ api: { getManagedUsageSummary, getManagedUsageOperations } }));
vi.mock("../auth", () => ({
  useAuthStore: { getState: () => ({ status: "authenticated", user: { id: session.accountId } }) },
}));

beforeEach(() => {
  session.accountId = firstAccount;
  vi.resetAllMocks();
});

it("uses UTC days and an exclusive end across a year boundary", () => {
  const now = new Date("2026-01-01T23:30:00-08:00");
  expect(managedUsageRange(1, now)).toEqual({ from: "2026-01-02", to: "2026-01-03" });
  expect(managedUsageRange(7, now)).toEqual({ from: "2025-12-27", to: "2026-01-03" });
  expect(managedUsageRange(30, now)).toEqual({ from: "2025-12-04", to: "2026-01-03" });
});

it("discards a summary response if the authenticated account changed in flight", async () => {
  const client = new QueryClient();
  getManagedUsageSummary.mockImplementation(async () => {
    session.accountId = secondAccount;
    return [];
  });
  const options = managedUsageSummaryOptions(firstAccount, range, true);

  await expect(client.fetchQuery(options)).rejects.toThrow("account changed");
  expect(client.getQueryData(options.queryKey)).toBeUndefined();
  await expect(client.fetchQuery(options)).rejects.toThrow("account changed");
  expect(getManagedUsageSummary).toHaveBeenCalledOnce();
});

it("rejects an operations page containing another account's data", async () => {
  const client = new QueryClient();
  getManagedUsageOperations.mockResolvedValue({ items: [{ userId: secondAccount }] });
  const options = managedUsageOperationsOptions(firstAccount, range, true);

  await expect(client.fetchInfiniteQuery(options)).rejects.toThrow("different account");
  expect(client.getQueryData(options.queryKey)).toBeUndefined();
});
