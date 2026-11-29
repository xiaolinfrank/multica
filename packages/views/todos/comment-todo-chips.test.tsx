import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { MemberWithUser } from "@multica/core/types";
import { renderWithI18n } from "../test/i18n";
import { CommentTodoChips } from "./comment-todo-chips";

const ME = "11111111-1111-1111-1111-111111111111";
const ALICE = "22222222-2222-2222-2222-222222222222";
const BOB = "33333333-3333-3333-3333-333333333333";

function member(userId: string, name: string, role: MemberWithUser["role"] = "member"): MemberWithUser {
  return {
    id: `member-${userId}`,
    workspace_id: "ws-1",
    user_id: userId,
    role,
    created_at: "2026-11-01T00:00:00Z",
    name,
    email: `${name.toLowerCase()}@example.com`,
    avatar_url: null,
  };
}

const MEMBERS = [member(ME, "Me"), member(ALICE, "Alice"), member(BOB, "Bob")];

const DRAFT = [
  "[@Me](mention://member/" + ME + ") please confirm.",
  "[@Alice](mention://member/" + ALICE + ") can you check the numbers?",
  "[@all](mention://all/all) heads up",
  "[@Bob](mention://member/" + BOB + ") also loop in legal.",
].join(" ");

function Harness({ onToggle }: { onToggle: (userId: string) => void }) {
  const [suppressed, setSuppressed] = useState<string[]>([]);
  return (
    <CommentTodoChips
      draftContent={DRAFT}
      currentUserId={ME}
      members={MEMBERS}
      suppressedMemberIds={suppressed}
      onToggleMember={(userId) => {
        onToggle(userId);
        setSuppressed((current) =>
          current.includes(userId) ? current.filter((id) => id !== userId) : [...current, userId],
        );
      }}
    />
  );
}

describe("CommentTodoChips", () => {
  it("renders one chip per mentioned colleague, excluding the author and @all", () => {
    renderWithI18n(<Harness onToggle={vi.fn()} />);
    const chips = screen.getByTestId("comment-todo-chips").querySelectorAll("button");
    expect([...chips].map((chip) => chip.getAttribute("data-member-id"))).toEqual([ALICE, BOB]);
    expect(screen.queryByText(/@Me/)).toBeNull();
    expect(screen.queryByText(/@all/)).toBeNull();
  });

  it("starts active, toggles to suppressed on click, and notifies the parent", () => {
    const onToggle = vi.fn();
    renderWithI18n(<Harness onToggle={onToggle} />);
    const alice = screen.getByTestId("comment-todo-chips").querySelector(`[data-member-id="${ALICE}"]`);
    expect(alice?.getAttribute("data-suppressed")).toBe("false");
    expect(alice?.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(alice!);
    expect(onToggle).toHaveBeenCalledWith(ALICE);
    expect(alice?.getAttribute("data-suppressed")).toBe("true");
    expect(alice?.getAttribute("aria-pressed")).toBe("false");
    expect(alice?.textContent).toContain("No todo for @Alice");

    fireEvent.click(alice!);
    expect(alice?.getAttribute("data-suppressed")).toBe("false");
  });

  it("renders nothing when the draft mentions no colleague", () => {
    renderWithI18n(
      <CommentTodoChips
        draftContent={`[@Me](mention://member/${ME}) [@all](mention://all/all)`}
        currentUserId={ME}
        members={MEMBERS}
        suppressedMemberIds={[]}
        onToggleMember={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("comment-todo-chips")).toBeNull();
  });

  it("skips guest members because backend cannot assign todos to guests", () => {
    const GUEST = "44444444-4444-4444-4444-444444444444";
    renderWithI18n(
      <CommentTodoChips
        draftContent={`[@Guest](mention://member/${GUEST}) [@Alice](mention://member/${ALICE})`}
        currentUserId={ME}
        members={[...MEMBERS, member(GUEST, "Guest", "guest")]}
        suppressedMemberIds={[]}
        onToggleMember={vi.fn()}
      />,
    );
    const chips = screen.getByTestId("comment-todo-chips").querySelectorAll("button");
    expect([...chips].map((chip) => chip.getAttribute("data-member-id"))).toEqual([ALICE]);
  });
});
