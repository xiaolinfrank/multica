// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  ANSI_FG_COLORS,
  extractLatestOutputLine,
  normalizeCarriageReturns,
  parseAnsiSegments,
  renderAnsiScriptSnippet,
  stripNonSgrEscapeSequences,
} from "./ansi-renderer";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

describe("normalizeCarriageReturns", () => {
  it("converts CRLF to LF and keeps the latest frame on bare CR lines", () => {
    expect(normalizeCarriageReturns("line1\r\nline2\r\n")).toBe("line1\nline2\n");
    expect(normalizeCarriageReturns("Loading 10%\rLoading 50%\rLoading 100%")).toBe(
      "Loading 100%",
    );
    expect(normalizeCarriageReturns("Done!\r\nNext")).toBe("Done!\nNext");
    expect(normalizeCarriageReturns("progress 80%\r")).toBe("progress 80%");
  });
});

describe("stripNonSgrEscapeSequences", () => {
  it("removes OSC, private CSI, and cursor moves while keeping SGR codes", () => {
    const input =
      `${ESC}]0;Window Title${BEL}` +
      `${ESC}]7501;working${ESC}\\` +
      `${ESC}[?25l` +
      `${ESC}[2K` +
      `${ESC}[1;32mPASS${ESC}[0m` +
      `${ESC}[?25h`;
    expect(stripNonSgrEscapeSequences(input)).toBe(`${ESC}[1;32mPASS${ESC}[0m`);
  });
});

describe("parseAnsiSegments", () => {
  it("parses foreground colors, bold, dim, and reset cleanly", () => {
    const input = `${ESC}[1;32mOK${ESC}[0m ${ESC}[2;90mmuted${ESC}[0m ${ESC}[31mERR${ESC}[0m`;
    expect(parseAnsiSegments(input)).toEqual([
      { text: "OK", fg: ANSI_FG_COLORS[32], bold: true },
      { text: " " },
      { text: "muted", fg: ANSI_FG_COLORS[90], dim: true },
      { text: " " },
      { text: "ERR", fg: ANSI_FG_COLORS[31] },
    ]);
  });

  it("skips extended 256/truecolor SGR arguments without corrupting following codes", () => {
    const input = `${ESC}[38;5;196;1mBold${ESC}[38;2;10;20;30;36mCyan${ESC}[0m`;
    expect(parseAnsiSegments(input)).toEqual([
      { text: "Bold", bold: true },
      { text: "Cyan", fg: ANSI_FG_COLORS[36], bold: true },
    ]);
  });

  it("extracts the latest clean non-empty output line", () => {
    const raw =
      `${ESC}[32mStep 1${ESC}[0m\r\n` +
      `Downloading 10%\rDownloading 100%\r\n` +
      `${ESC}[?25l   \r\n`;
    expect(extractLatestOutputLine(raw)).toBe("Downloading 100%");
    expect(extractLatestOutputLine("a".repeat(200), 20)).toBe(`${"a".repeat(19)}…`);
  });
});

describe("renderAnsiScriptSnippet", () => {
  it("builds DOM nodes strictly with textContent and never uses HTML sinks", () => {
    const snippet = renderAnsiScriptSnippet();
    expect(snippet).toContain("renderAnsiToElement");
    expect(snippet).toContain('document.createElement("span")');
    expect(snippet).toContain("textContent");
    expect(snippet).not.toContain("innerHTML");
    expect(snippet).not.toContain("outerHTML");
    expect(snippet).not.toContain("insertAdjacentHTML");
    expect(snippet).not.toContain("http://");
    expect(snippet).not.toContain("https://");

    const factory = new Function(`${snippet}\nreturn parseAnsiToSegments;`) as () => (
      raw: string,
    ) => Array<{ text: string; fg: string; bold: boolean; dim: boolean }>;
    const parseInBrowser = factory();
    const raw =
      `${ESC}]0;title${BEL}` +
      `${ESC}[?25l` +
      `step 1\rstep 2\r\n` +
      `${ESC}[1;32mPASS${ESC}[0m`;
    expect(parseInBrowser(raw)).toEqual([
      { text: "step 2\n", fg: "", bold: false, dim: false },
      { text: "PASS", fg: ANSI_FG_COLORS[32], bold: true, dim: false },
    ]);
  });
});
