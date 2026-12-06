/**
 * Pure ANSI SGR & carriage-return normalizer for terminal output rendering.
 * Dual-use:
 *   1. Pure Node/TS helpers tested directly in Vitest and used by the main
 *      process to extract clean live preview lines.
 *   2. Compact ES5-safe browser script snippet embedded into `drawer-page.ts`
 *      and `monitor-page.ts` that builds DOM spans strictly via
 *      `document.createElement("span")` + `textContent` (never markup sinks).
 */

export interface AnsiSegment {
  text: string;
  fg?: string;
  bold?: boolean;
  dim?: boolean;
}

export const ANSI_FG_COLORS: Readonly<Record<number, string>> = {
  30: "#64748b",
  31: "#f87171",
  32: "#57d6a4",
  33: "#ffb357",
  34: "#5aa9ff",
  35: "#c084fc",
  36: "#38bdf8",
  37: "#e6edf5",
  90: "#8fa2b8",
  91: "#fca5a5",
  92: "#6ee7b7",
  93: "#fcd34d",
  94: "#93c5fd",
  95: "#d8b4fe",
  96: "#67e8f9",
  97: "#ffffff",
};

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

// OSC: ESC ] ... (BEL | ESC \)
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
// DCS / APC / PM / SOS: ESC [P_^X] ... ESC \
const DCS_RE = new RegExp(`${ESC}[P_^X][^${ESC}]*${ESC}\\\\`, "g");
// Any CSI sequence: ESC [ <params> <intermediates> <final>
const CSI_ANY_RE = new RegExp(`${ESC}\\[([0-?]*)([ -/]*)([@-~])`, "g");
// 2-byte ESC sequences such as charset selection ESC ( B or ESC =
const ESC_TWO_BYTE_RE = new RegExp(`${ESC}(?:[()][0-9A-Za-z]|[=>78DEHMNOPVWXYZ\\x5c^_c])`, "g");
// Stray control bytes except \t (0x09), \n (0x0a), \r (0x0d), ESC (0x1b)
const STRAY_CTRL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1a)}${String.fromCharCode(0x1c)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}]`,
  "g",
);
const SGR_RE = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");

/**
 * Strips non-SGR escape sequences (OSC, DCS, cursor moves, private modes,
 * stray control characters) while preserving valid SGR color sequences
 * (`ESC[...m`) for downstream styling.
 */
export function stripNonSgrEscapeSequences(input: string): string {
  if (!input) return "";
  let text = input.replace(OSC_RE, "").replace(DCS_RE, "");
  text = text.replace(CSI_ANY_RE, (full, params: string, intermediates: string, finalChar: string) => {
    if (finalChar === "m" && intermediates === "" && /^[0-9;]*$/.test(params)) {
      return full;
    }
    return "";
  });
  text = text.replace(ESC_TWO_BYTE_RE, "").replace(STRAY_CTRL_RE, "");
  return text;
}

/**
 * Normalizes `\r\n` to `\n` and resolves bare `\r` carriage-return overwrites
 * within each line so progress bars keep their latest frame cleanly.
 */
export function normalizeCarriageReturns(input: string): string {
  if (!input) return "";
  const unix = input.replace(/\r\n/g, "\n");
  if (!unix.includes("\r")) return unix;
  return unix
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      let latest = "";
      for (const part of parts) {
        if (part.length > 0) latest = part;
      }
      return latest;
    })
    .join("\n");
}

function sameStyle(a: AnsiSegment, b: { fg?: string; bold?: boolean; dim?: boolean }): boolean {
  return (
    a.fg === b.fg &&
    Boolean(a.bold) === Boolean(b.bold) &&
    Boolean(a.dim) === Boolean(b.dim)
  );
}

/** Parses ANSI SGR text into styled segments after stripping non-SGR escapes. */
export function parseAnsiSegments(input: string): AnsiSegment[] {
  if (!input) return [];
  const cleaned = normalizeCarriageReturns(stripNonSgrEscapeSequences(input));
  const segments: AnsiSegment[] = [];

  let fg: string | undefined;
  let bold = false;
  let dim = false;
  let lastIndex = 0;

  const pushText = (chunk: string): void => {
    if (!chunk) return;
    const style = {
      ...(fg ? { fg } : {}),
      ...(bold ? { bold: true } : {}),
      ...(dim ? { dim: true } : {}),
    };
    const prev = segments[segments.length - 1];
    if (prev && sameStyle(prev, style)) {
      prev.text += chunk;
      return;
    }
    segments.push({ text: chunk, ...style });
  };

  SGR_RE.lastIndex = 0;
  let match: RegExpExecArray | null = SGR_RE.exec(cleaned);
  while (match !== null) {
    if (match.index > lastIndex) {
      pushText(cleaned.slice(lastIndex, match.index));
    }
    const rawCodes = match[1] ?? "";
    const codes = rawCodes
      ? rawCodes.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)))
      : [0];

    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === undefined || Number.isNaN(code)) continue;
      if (code === 0) {
        fg = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        fg = undefined;
      } else if (code === 38 || code === 48) {
        // Extended 256-color (`38;5;n`) or truecolor (`38;2;r;g;b`): skip args cleanly.
        const mode = codes[i + 1];
        if (mode === 5) i += 2;
        else if (mode === 2) i += 4;
      } else if (ANSI_FG_COLORS[code]) {
        fg = ANSI_FG_COLORS[code];
      }
    }

    lastIndex = SGR_RE.lastIndex;
    match = SGR_RE.exec(cleaned);
  }

  if (lastIndex < cleaned.length) {
    pushText(cleaned.slice(lastIndex));
  }

  return segments;
}

/** Strips all ANSI formatting and returns the latest non-empty output line. */
export function extractLatestOutputLine(input: string, maxLen = 120): string {
  if (!input) return "";
  const plain = parseAnsiSegments(input)
    .map((segment) => segment.text)
    .join("");
  const lines = plain.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed) {
      return trimmed.length > maxLen ? `${trimmed.slice(0, Math.max(1, maxLen - 1))}…` : trimmed;
    }
  }
  return "";
}

/**
 * Returns a compact browser helper snippet defining `renderAnsiToElement(container, rawText)`.
 * Uses `document.createElement("span")` + `textContent` exclusively.
 */
export function renderAnsiScriptSnippet(): string {
  return `
        var ANSI_COLORS = {
          30: "#64748b", 31: "#f87171", 32: "#57d6a4", 33: "#ffb357",
          34: "#5aa9ff", 35: "#c084fc", 36: "#38bdf8", 37: "#e6edf5",
          90: "#8fa2b8", 91: "#fca5a5", 92: "#6ee7b7", 93: "#fcd34d",
          94: "#93c5fd", 95: "#d8b4fe", 96: "#67e8f9", 97: "#ffffff"
        };
        var ANSI_ESC = String.fromCharCode(27);
        var ANSI_BEL = String.fromCharCode(7);
        var ANSI_OSC_RE = new RegExp(ANSI_ESC + "\\\\][^" + ANSI_BEL + ANSI_ESC + "]*(?:" + ANSI_BEL + "|" + ANSI_ESC + "\\\\\\\\)", "g");
        var ANSI_DCS_RE = new RegExp(ANSI_ESC + "[P_^X][^" + ANSI_ESC + "]*" + ANSI_ESC + "\\\\\\\\", "g");
        var ANSI_CSI_RE = new RegExp(ANSI_ESC + "\\\\[([0-?]*)([ -/]*)([@-~])", "g");
        var ANSI_TWO_RE = new RegExp(ANSI_ESC + "(?:[()][0-9A-Za-z]|[=>78DEHMNOPVWXYZ\\\\x5c^_c])", "g");
        var ANSI_CTRL_RE = new RegExp("[\\\\x00-\\\\x08\\\\x0b\\\\x0c\\\\x0e-\\\\x1a\\\\x1c-\\\\x1f\\\\x7f]", "g");
        var ANSI_SGR_RE = new RegExp(ANSI_ESC + "\\\\[([0-9;]*)m", "g");

        function parseAnsiToSegments(raw) {
          if (!raw) return [];
          var text = String(raw).replace(ANSI_OSC_RE, "").replace(ANSI_DCS_RE, "");
          text = text.replace(ANSI_CSI_RE, function (full, params, inter, fin) {
            if (fin === "m" && inter === "" && /^[0-9;]*$/.test(params)) return full;
            return "";
          });
          text = text.replace(ANSI_TWO_RE, "").replace(ANSI_CTRL_RE, "");
          text = text.replace(/\\r\\n/g, "\\n");
          if (text.indexOf("\\r") !== -1) {
            text = text.split("\\n").map(function (line) {
              if (line.indexOf("\\r") === -1) return line;
              var parts = line.split("\\r");
              var latest = "";
              for (var p = 0; p < parts.length; p += 1) {
                if (parts[p].length > 0) latest = parts[p];
              }
              return latest;
            }).join("\\n");
          }

          var segments = [];
          var fg = "";
          var bold = false;
          var dim = false;
          var lastIdx = 0;
          ANSI_SGR_RE.lastIndex = 0;
          var m;
          function pushChunk(chunk) {
            if (!chunk) return;
            var prev = segments[segments.length - 1];
            if (prev && prev.fg === fg && prev.bold === bold && prev.dim === dim) {
              prev.text += chunk;
              return;
            }
            segments.push({ text: chunk, fg: fg, bold: bold, dim: dim });
          }
          while ((m = ANSI_SGR_RE.exec(text)) !== null) {
            if (m.index > lastIdx) pushChunk(text.slice(lastIdx, m.index));
            var codes = m[1] ? m[1].split(";").map(function (c) { return c === "" ? 0 : parseInt(c, 10); }) : [0];
            for (var i = 0; i < codes.length; i += 1) {
              var code = codes[i];
              if (isNaN(code)) continue;
              if (code === 0) { fg = ""; bold = false; dim = false; }
              else if (code === 1) { bold = true; }
              else if (code === 2) { dim = true; }
              else if (code === 22) { bold = false; dim = false; }
              else if (code === 39) { fg = ""; }
              else if (code === 38 || code === 48) {
                if (codes[i + 1] === 5) i += 2;
                else if (codes[i + 1] === 2) i += 4;
              } else if (ANSI_COLORS[code]) {
                fg = ANSI_COLORS[code];
              }
            }
            lastIdx = ANSI_SGR_RE.lastIndex;
          }
          if (lastIdx < text.length) pushChunk(text.slice(lastIdx));
          return segments;
        }

        function renderAnsiToElement(container, rawText) {
          while (container.firstChild) container.removeChild(container.firstChild);
          var segments = parseAnsiToSegments(rawText);
          if (segments.length === 0) return;
          var frag = document.createDocumentFragment();
          for (var i = 0; i < segments.length; i += 1) {
            var seg = segments[i];
            if (!seg.fg && !seg.bold && !seg.dim) {
              frag.appendChild(document.createTextNode(seg.text));
              continue;
            }
            var span = document.createElement("span");
            if (seg.fg) span.style.color = seg.fg;
            if (seg.bold) span.style.fontWeight = "600";
            if (seg.dim) span.style.opacity = "0.68";
            span.textContent = seg.text;
            frag.appendChild(span);
          }
          container.appendChild(frag);
        }
  `;
}
