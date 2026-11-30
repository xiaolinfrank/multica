// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import {
  addDateOnlyDays,
  diffDateOnlyDays,
  formatRelativeTodoDate,
  nextMondayDateOnly,
} from "./todo-pickers";

const mockT = ((selector: unknown, options?: { count?: number }) => {
  const proxy = new Proxy(
    {},
    {
      get: (_target, prop: string) =>
        new Proxy(
          {},
          {
            get: (_t2, key: string) => `${prop}.${key}`,
          },
        ),
    },
  );
  const key = typeof selector === "function" ? (selector as (x: unknown) => string)(proxy) : String(selector);
  if (key === "dates.today") return "Today";
  if (key === "dates.tomorrow") return "Tomorrow";
  if (key === "dates.yesterday") return "Yesterday";
  if (key === "dates.overdue_days") return `${options?.count ?? 0}d overdue`;
  return key;
}) as unknown as TFunction<"todos">;

describe("todo-pickers date helpers", () => {
  it("adds whole days across month boundaries", () => {
    expect(addDateOnlyDays("2026-11-30", 1)).toBe("2026-12-01");
    expect(addDateOnlyDays("2026-11-29", -2)).toBe("2026-11-27");
  });

  it("computes the upcoming Monday from any day of the week", () => {
    // 2026-11-29 is Sunday -> next Monday is +1 day
    expect(nextMondayDateOnly("2026-11-29")).toBe("2026-11-30");
    // 2026-11-30 is Monday -> next Monday is +7 days
    expect(nextMondayDateOnly("2026-11-30")).toBe("2026-12-07");
    // 2026-12-02 is Wednesday -> next Monday is +5 days
    expect(nextMondayDateOnly("2026-12-02")).toBe("2026-12-07");
    // 2026-12-05 is Saturday -> next Monday is +2 days
    expect(nextMondayDateOnly("2026-12-05")).toBe("2026-12-07");
  });

  it("computes whole-day differences", () => {
    expect(diffDateOnlyDays("2026-11-29", "2026-11-29")).toBe(0);
    expect(diffDateOnlyDays("2026-11-30", "2026-11-29")).toBe(1);
    expect(diffDateOnlyDays("2026-11-26", "2026-11-29")).toBe(-3);
  });

  it("formats smart relative labels and tones for open and completed todos", () => {
    const today = "2026-11-29";
    expect(formatRelativeTodoDate("2026-11-29", today, "en", mockT)).toEqual({
      label: "Today",
      tone: "today",
    });
    expect(formatRelativeTodoDate("2026-11-30", today, "en", mockT)).toEqual({
      label: "Tomorrow",
      tone: "soon",
    });
    expect(formatRelativeTodoDate("2026-11-28", today, "en", mockT)).toEqual({
      label: "Yesterday",
      tone: "overdue",
    });
    expect(formatRelativeTodoDate("2026-11-26", today, "en", mockT)).toEqual({
      label: "3d overdue",
      tone: "overdue",
    });
    // Completed todos never carry overdue styling or "3d overdue" wording.
    const doneOverdue = formatRelativeTodoDate("2026-11-26", today, "en", mockT, true);
    expect(doneOverdue.tone).toBe("normal");
    expect(doneOverdue.label).not.toContain("overdue");
  });
});
