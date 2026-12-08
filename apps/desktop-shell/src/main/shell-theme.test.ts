import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  getShellThemePalette,
  parseReportedShellTheme,
  renderContentThemeObserverScript,
  resolveEffectiveShellTheme,
  SHELL_THEME_PALETTE,
} from "./shell-theme";

function startObserver({ rootReady = true, systemDark = false } = {}) {
  const report = vi.fn();
  const classes = new Set<string>();
  let attribute: string | null = null;
  let updateAttributes = (): void => { throw new Error("Observer is not attached"); };
  let updateSystem = (): void => { throw new Error("Media listener is not attached"); };
  let rootLoaded = (): void => { throw new Error("DOM listener is not attached"); };
  const root = {
    classList: { contains: (name: string) => classes.has(name) },
    getAttribute: (name: string) => name === "data-theme" ? attribute : null,
  };
  const observe = vi.fn();
  const media = {
    matches: systemDark,
    addEventListener: (name: string, callback: () => void) => {
      expect(name).toBe("change");
      updateSystem = callback;
    },
  };
  const document = {
    documentElement: rootReady ? root : null,
    addEventListener: (name: string, callback: () => void, options: unknown) => {
      expect(name).toBe("DOMContentLoaded");
      expect(options).toEqual({ once: true });
      rootLoaded = callback;
    },
  };
  vm.runInNewContext(`${renderContentThemeObserverScript()}(report)`, {
    report,
    document,
    window: { matchMedia: (query: string) => {
      expect(query).toBe("(prefers-color-scheme: dark)");
      return media;
    } },
    MutationObserver: class {
      observe = observe;
      constructor(callback: () => void) { updateAttributes = callback; }
    },
  });
  return {
    report,
    observe,
    mountRoot: () => {
      document.documentElement = root;
      rootLoaded();
    },
    changeSystemTheme: (dark: boolean) => {
      media.matches = dark;
      updateSystem();
    },
    changeRoot: (theme: string | null, ...classNames: string[]) => {
      attribute = theme;
      classes.clear();
      for (const name of classNames) classes.add(name);
      updateAttributes();
    },
  };
}

const observerSource = (source: string) => source.match(/^function observeContentTheme\([\s\S]*?^}/m)?.[0];

describe("shell chrome theme", () => {
  it("accepts only the two supported theme values", () => {
    expect(parseReportedShellTheme("light")).toBe("light");
    expect(parseReportedShellTheme("dark")).toBe("dark");
    for (const value of [undefined, null, true, "Dark", " light", "system", ["light"], {}]) {
      expect(parseReportedShellTheme(value)).toBeNull();
    }
  });

  it("uses the active destination's reported theme before the system preference", () => {
    const reported = { star: "dark", bayclaw: "light" } as const;
    expect(resolveEffectiveShellTheme("star", reported, false)).toBe("dark");
    expect(resolveEffectiveShellTheme("bayclaw", reported, true)).toBe("light");
    expect(resolveEffectiveShellTheme("star", { bayclaw: "dark" }, false)).toBe("light");
    expect(resolveEffectiveShellTheme("bayclaw", { star: "light" }, true)).toBe("dark");
  });

  it("provides matching rail, tab bar and window backgrounds", () => {
    for (const theme of ["light", "dark"] as const) {
      const palette = getShellThemePalette(theme);
      expect(palette).toBe(SHELL_THEME_PALETTE[theme]);
      expect(palette.railBg).toBe(palette.windowBg);
      expect(palette.tabBarBg).toBe(palette.windowBg);
    }
    expect(getShellThemePalette("light").windowBg).toBe("#f4f4f6");
    expect(getShellThemePalette("dark").windowBg).toBe("#111216");
  });
});

describe("content theme observer", () => {
  it("waits until the root exists, then watches its theme attributes", () => {
    const observer = startObserver({ rootReady: false, systemDark: true });
    expect(observer.report).not.toHaveBeenCalled();
    observer.mountRoot();
    expect(observer.report).toHaveBeenCalledExactlyOnceWith("dark");
    expect(observer.observe).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      attributeFilter: ["class", "data-theme"],
    });
  });

  it("tracks both apps' theme markers, honors explicit light and deduplicates", () => {
    const observer = startObserver();
    observer.changeRoot("dark");
    observer.changeRoot(null, "dark");
    observer.changeRoot(null, "theme-dark");
    observer.changeRoot("light", "theme-dark");
    observer.changeSystemTheme(true);
    observer.changeRoot(null, "theme-light");
    observer.changeRoot("custom-appearance");
    observer.changeSystemTheme(false);
    expect(observer.report.mock.calls).toEqual([["light"], ["dark"], ["light"], ["dark"], ["light"]]);
  });

  it.each(["index", "star"])("matches the sandboxed %s preload", (name) => {
    const preload = readFileSync(path.resolve(__dirname, `../preload/${name}.ts`), "utf8");
    const reference = observerSource(readFileSync(path.resolve(__dirname, "shell-theme.ts"), "utf8"));
    expect(reference).toBeDefined();
    expect(observerSource(preload)).toBe(reference);
    expect(preload).toContain('observeContentTheme((theme) => ipcRenderer.send("shell:report-theme", theme))');
    const runtimeImports = [...preload.matchAll(/^import\s+(?!type\b).*from\s+["']([^"']+)["'];/gm)];
    expect(runtimeImports.map((match) => match[1])).toEqual(["electron"]);
  });
});
