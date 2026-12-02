import { describe, expect, it } from "vitest";
import {
  isWorkspaceLeavePending,
  markWorkspaceLeavePending,
  unmarkWorkspaceLeavePending,
} from "./pending-leave";

describe("workspace leave pending registry", () => {
  it("marks, reports, and lifts a self-initiated leave", () => {
    expect(isWorkspaceLeavePending("ws-leave")).toBe(false);

    markWorkspaceLeavePending("ws-leave");
    expect(isWorkspaceLeavePending("ws-leave")).toBe(true);
    // Other workspaces are unaffected.
    expect(isWorkspaceLeavePending("ws-other")).toBe(false);

    unmarkWorkspaceLeavePending("ws-leave");
    expect(isWorkspaceLeavePending("ws-leave")).toBe(false);
  });

  it("is idempotent for repeated marks and unmarks", () => {
    markWorkspaceLeavePending("ws-dupe");
    markWorkspaceLeavePending("ws-dupe");
    expect(isWorkspaceLeavePending("ws-dupe")).toBe(true);

    unmarkWorkspaceLeavePending("ws-dupe");
    unmarkWorkspaceLeavePending("ws-dupe");
    expect(isWorkspaceLeavePending("ws-dupe")).toBe(false);
  });
});
