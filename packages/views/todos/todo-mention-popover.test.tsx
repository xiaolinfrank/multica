// @vitest-environment node
import { describe, expect, it } from "vitest";
import { findActiveMentionToken, stripMentionToken } from "./todo-mention-popover";

describe("findActiveMentionToken", () => {
  it("matches @ at the start of input and after whitespace or Chinese punctuation", () => {
    expect(findActiveMentionToken("@ali", 4)).toEqual({ start: 0, end: 4, query: "ali" });
    expect(findActiveMentionToken("Follow up @DEV-1", 16)).toEqual({ start: 10, end: 16, query: "DEV-1" });
    expect(findActiveMentionToken("核对报价，@张", 7)).toEqual({ start: 5, end: 7, query: "张" });
    expect(findActiveMentionToken("Check @", 7)).toEqual({ start: 6, end: 7, query: "" });
  });

  it("ignores emails and completed tokens after whitespace", () => {
    expect(findActiveMentionToken("dev@localhost", 13)).toBeNull();
    expect(findActiveMentionToken("@alice done", 11)).toBeNull();
    expect(findActiveMentionToken("no mention here", 15)).toBeNull();
  });
});

describe("stripMentionToken", () => {
  it("removes leading mention cleanly without leaving a stray leading space", () => {
    const token = findActiveMentionToken("@alice confirm quote", 6)!;
    expect(stripMentionToken("@alice confirm quote", token)).toEqual({
      nextText: "confirm quote",
      nextCaret: 0,
    });
  });

  it("collapses duplicate spaces when removing a mid-sentence mention", () => {
    const token = findActiveMentionToken("Review @DEV-1 pricing", 13)!;
    expect(stripMentionToken("Review @DEV-1 pricing", token)).toEqual({
      nextText: "Review pricing",
      nextCaret: 7,
    });
  });
});
