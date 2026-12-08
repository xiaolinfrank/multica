// @vitest-environment node
import { describe, expect, it } from "vitest";
import { renderSetupPageHtml } from "./setup-page";

describe("renderSetupPageHtml", () => {
  it("uses neutral surfaces and follows system dark only without an explicit theme", () => {
    const html = renderSetupPageHtml();
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f5f6f8;[^}]*--panel: #ffffff;[^}]*--accent: #1d6bf3;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #0e1015;[^}]*--panel: #161922;[^}]*--accent: #60a5fa;/);
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{/);
    expect(html).toMatch(/body\s*\{[^}]*background: var\(--bg\);/);
    expect(html).toMatch(/main\s*\{[^}]*background: var\(--panel\);/);
  });
});
