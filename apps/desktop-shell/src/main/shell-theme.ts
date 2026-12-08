/// <reference lib="dom" />

import type { DesktopViewId, ShellChromeTheme } from "../shared/types";

export const SHELL_THEME_PALETTE = {
  light: {
    windowBg: "#f4f4f6",
    railBg: "#f4f4f6",
    tabBarBg: "#f4f4f6",
    contentBg: "#fcfcfc",
    setupBg: "#f5f6f8",
  },
  dark: {
    windowBg: "#111216",
    railBg: "#111216",
    tabBarBg: "#111216",
    contentBg: "#16161a",
    setupBg: "#0e1015",
  },
} as const;

export function parseReportedShellTheme(value: unknown): ShellChromeTheme | null {
  return value === "light" || value === "dark" ? value : null;
}

export function resolveEffectiveShellTheme(
  activeView: DesktopViewId,
  reportedByView: Partial<Record<DesktopViewId, ShellChromeTheme>>,
  systemPrefersDark: boolean,
): ShellChromeTheme {
  return reportedByView[activeView] ?? (systemPrefersDark ? "dark" : "light");
}

export function getShellThemePalette(theme: ShellChromeTheme) {
  return SHELL_THEME_PALETTE[theme];
}

// Mirrored in the two sandboxed content preloads, which cannot import this module.
function observeContentTheme(report: (theme: ShellChromeTheme) => void): void {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let lastTheme: ShellChromeTheme | undefined;

  const start = (): void => {
    const root = document.documentElement;
    const update = (): void => {
      const theme = root.getAttribute("data-theme");
      const explicitLight = theme === "light" || root.classList.contains("theme-light");
      const explicitDark = theme === "dark" || root.classList.contains("dark") ||
        root.classList.contains("theme-dark");
      const next = !explicitLight && (explicitDark || media.matches) ? "dark" : "light";
      if (next === lastTheme) return;
      lastTheme = next;
      report(next);
    };

    new MutationObserver(update).observe(root, {
      attributeFilter: ["class", "data-theme"],
    });
    media.addEventListener("change", update);
    update();
  };

  if (document.documentElement) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

/** Browser expression that accepts a theme reporting callback. */
export function renderContentThemeObserverScript(): string {
  return `(${observeContentTheme.toString()})`;
}
