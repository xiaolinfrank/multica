// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StarRuntimeInstallProgress, StarStatusSnapshot } from "../shared/types";
import {
  renderStarStatusPageHtml,
  writeStarStatusPageFile,
} from "./star-status-page";
import { XINGDUO_MARK_DARK, XINGDUO_MARK_LIGHT } from "./xingduo-logo-data";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "star-status-page-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const html = renderStarStatusPageHtml();
const script = new Script(html.match(/<script>([\s\S]*?)<\/script>/)![1]);

function mountStatusPage(getStatus?: () => Promise<Partial<StarStatusSnapshot>>) {
  const elements = new Map(Array.from(
    html.matchAll(/<[a-z0-9]+\b([^>]*\bid="([^"]+)"[^>]*)>([^<]*)/g),
    ([, attributes, id, text]) => {
      const classes = new Set(attributes.match(/\bclass="([^"]+)"/)?.[1].split(" "));
      const aria = new Map<string, string>();
      const element = {
        aria,
        classes,
        click: undefined as (() => Promise<void>) | undefined,
        disabled: false,
        hidden: /\bhidden\b/.test(attributes),
        open: false,
        style: { width: "" },
        textContent: text.trim(),
        addEventListener(_event: string, callback: () => Promise<void>) {
          element.click = callback;
        },
        classList: {
          toggle(name: string, enabled: boolean) {
            if (enabled) classes.add(name);
            else classes.delete(name);
          },
        },
        setAttribute: (name: string, value: string) => aria.set(name, value),
        removeAttribute: (name: string) => aria.delete(name),
      };
      return [id, element] as const;
    },
  ));
  function element(id: string) {
    const value = elements.get(id);
    if (!value) throw new Error(`Missing status page element: ${id}`);
    return value;
  }
  let onChanged: (snapshot: Partial<StarStatusSnapshot>) => void;
  let onProgress: (progress: StarRuntimeInstallProgress) => void;
  const useLocalRuntime = vi.fn().mockResolvedValue({ ok: true });
  const retryStart = vi.fn().mockResolvedValue({ ok: true });
  script.runInNewContext({
    document: { getElementById: element },
    window: {
      starStatusAPI: {
        getStatus: getStatus ?? (() => Promise.resolve(null)),
        onChanged: (callback: typeof onChanged) => { onChanged = callback; },
        onProgress: (callback: typeof onProgress) => { onProgress = callback; },
        useLocalRuntime,
        retryStart,
      },
    },
  });
  return {
    element,
    useLocalRuntime,
    retryStart,
    update: (snapshot: Partial<StarStatusSnapshot>) => onChanged(snapshot),
    progress: (update: StarRuntimeInstallProgress) => onProgress(update),
    primaryButtons: () => Array.from(elements)
      .filter(([, value]) => value.classes.has("primary") && !value.hidden)
      .map(([id]) => id),
  };
}

function status(
  state: StarStatusSnapshot["status"]["state"],
  overrides: Partial<StarStatusSnapshot["status"]> = {},
): StarStatusSnapshot["status"] {
  return {
    state,
    mode: "local",
    entryUrl: null,
    workbenchPort: null,
    gatewayPort: null,
    instanceId: null,
    version: "0.2.29",
    ...overrides,
  };
}

const install: StarStatusSnapshot["install"] = {
  installedVersion: "0.2.29",
  latestVersion: "0.2.29",
  availableVersion: "0.2.29",
  canInstall: true,
  canRollback: true,
};

const download: StarRuntimeInstallProgress = {
  stage: "downloading",
  version: "0.2.29",
  percent: 64,
  message: "Downloading without a localized message",
};

describe("renderStarStatusPageHtml", () => {
  it("locks the page down to local inline assets", () => {
    const html = renderStarStatusPageHtml();
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("img-src data:");
    expect(html).toContain("style-src 'unsafe-inline'");
    expect(html).toContain("script-src 'unsafe-inline'");
    expect(html).toContain(`src="${XINGDUO_MARK_LIGHT}"`);
    expect(html).toContain(`src="${XINGDUO_MARK_DARK}"`);
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("innerHTML");
  });

  it("uses the gallery palette and follows system dark only without an explicit theme", () => {
    const html = renderStarStatusPageHtml();
    expect(html).toMatch(/:root\[data-theme="light"\]\s*\{[^}]*--bg: #f8f9fb;[^}]*--panel: #ffffff;[^}]*--accent: #5b3df5;/);
    expect(html).toMatch(/:root\[data-theme="dark"\]\s*\{[^}]*--bg: #0e1015;[^}]*--panel: #161922;/);
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{/);
    expect(html).toMatch(/body\s*\{[^}]*background: var\(--bg\);/);
    expect(html).toMatch(/main\s*\{[^}]*box-shadow: var\(--shadow\);/);
  });

  it("renders a single action area, quiet footer links and a technical disclosure", () => {
    for (const id of ["install", "use-local", "retry", "open-team-login"]) {
      expect(html).toContain(`<button id="${id}" class="primary" type="button" hidden>`);
    }
    const footer = html.match(/<footer class="links">([\s\S]*?)<\/footer>/)?.[1];
    for (const id of ["rollback", "open-bayclaw", "open-settings"]) {
      expect(footer).toContain(`<button id="${id}" type="button"`);
    }
    expect(html).toMatch(/<details id="tech-details" hidden>\s*<summary>查看技术详情<\/summary>\s*<pre id="tech-error"><\/pre>/);
    expect(html).not.toMatch(/id="(?:attach|detected)"|检测到本机已安装星舵|Shell-managed runtime/);
  });

  it("keeps busy states free of primary actions and offers the team space only", () => {
    const page = mountStatusPage();
    const unifiedAuth = { status: "signed_out" } as StarStatusSnapshot["unifiedAuth"];
    for (const [state, headline] of [
      ["starting", "正在启动星舵…"],
      ["installing", "正在准备星舵运行环境…"],
      ["stopping", "正在重启星舵…"],
    ] as const) {
      page.update({ status: status(state, { error: "Earlier error" }), install, unifiedAuth });
      expect(page.primaryButtons()).toEqual([]);
      expect(page.element("headline").textContent).toBe(headline);
      expect(page.element("progress").hidden).toBe(false);
      expect(page.element("progress").classes.has("indeterminate")).toBe(true);
      expect(page.element("tech-details").hidden).toBe(true);
      expect(page.element("rollback").hidden).toBe(true);
      expect(page.element("open-settings").hidden).toBe(true);
      expect(page.element("open-bayclaw")).toMatchObject({
        hidden: false,
        textContent: "先前往团队空间",
      });
    }
    page.update({ status: status("running"), install, unifiedAuth });
    expect(page.primaryButtons()).toEqual([]);
    expect(page.element("headline").textContent).toBe("星舵已就绪");
    expect(page.element("progress").hidden).toBe(true);
    expect(page.element("version").textContent).toBe("v0.2.29");
  });

  it("prefers the managed version and hides a prior attached version during local startup", () => {
    const page = mountStatusPage();
    const previousVersion = { version: "0.1.9" };
    page.update({
      status: status("starting", previousVersion),
      install: { ...install, installedVersion: "0.1.9", managedInstalled: false },
    });
    expect(page.element("version")).toMatchObject({ hidden: true, textContent: "" });

    const managedInstall = { ...install, managedInstalled: true, managedVersion: "0.2.29" };
    for (const state of ["starting", "running"] as const) {
      page.update({ status: status(state, previousVersion), install: managedInstall });
      expect(page.element("version")).toMatchObject({ hidden: false, textContent: "v0.2.29" });
    }
    page.update({
      status: status("running", { ...previousVersion, mode: "attached" }),
      install: managedInstall,
    });
    expect(page.element("version").hidden).toBe(true);
  });

  it("uses snapshot and live progress for an active install, then hides stale progress", () => {
    const page = mountStatusPage();
    page.update({ status: status("installing"), install, progress: download });
    expect(page.element("progress-bar").style.width).toBe("64%");
    expect(page.element("progress").aria.get("aria-valuenow")).toBe("64");
    expect(page.element("detail").textContent).toBe("正在下载 v0.2.29 · 64%");
    page.progress({ ...download, stage: "extracting", percent: null });
    expect(page.element("progress").classes.has("indeterminate")).toBe(true);
    expect(page.element("progress").aria.has("aria-valuenow")).toBe(false);
    expect(page.element("detail").textContent).toBe("正在解压安装 v0.2.29…");

    page.update({ status: status("error"), install, progress: download });
    page.progress({ ...download, percent: 100 });
    expect(page.primaryButtons()).toEqual(["retry"]);
    expect(page.element("progress").hidden).toBe(true);
  });

  it("offers retry and optional local rollback while keeping diagnostics in the disclosure", async () => {
    const page = mountStatusPage();
    const error = "Star gateway exited early: <b>startup error</b>";
    page.update({ status: status("error", { error }), install });
    expect(page.primaryButtons()).toEqual(["retry"]);
    expect(page.element("retry").textContent).toBe("重新启动");
    expect(page.element("rollback").hidden).toBe(false);
    expect(page.element("version").hidden).toBe(true);
    expect(page.element("tech-details")).toMatchObject({ hidden: false, open: false });
    expect(page.element("tech-error").textContent).toBe(error);
    expect(page.element("detail").textContent).toBe("本机星舵核心服务启动超时或异常退出，可点击下方按钮重试。");
    await page.element("retry").click?.();
    expect(page.retryStart).toHaveBeenCalledOnce();

    page.update({ status: status("error"), install: { ...install, canRollback: false } });
    expect(page.element("rollback").hidden).toBe(true);
    expect(page.element("tech-details").hidden).toBe(true);
    expect(page.element("tech-error").textContent).toBe("");
  });

  it("offers the managed fallback when attached and the installer on first use", async () => {
    const page = mountStatusPage();
    for (const state of ["stopped", "degraded"] as const) {
      page.update({ status: status(state, { mode: "attached" }), install });
      expect(page.primaryButtons()).toEqual(["use-local"]);
      expect(page.element("use-local").textContent).toBe("切换为内置托管并启动");
      expect(page.element("headline").textContent).toBe("未检测到运行中的外部星舵");
      expect(page.element("rollback").hidden).toBe(true);
    }
    await page.element("use-local").click?.();
    expect(page.useLocalRuntime).toHaveBeenCalledOnce();
    page.update({ status: status("not_installed"), install });
    expect(page.primaryButtons()).toEqual(["install"]);
    expect(page.element("install").textContent).toBe("安装并启动星舵");
    page.update({
      status: status("not_installed"),
      install,
      unifiedAuth: { status: "signed_out" } as StarStatusSnapshot["unifiedAuth"],
    });
    expect(page.primaryButtons()).toEqual(["open-team-login"]);
  });

  it("keeps a pushed snapshot when the initial status request completes later", async () => {
    const page = mountStatusPage(() => Promise.resolve({ status: status("not_installed") }));
    page.update({ status: status("starting"), install });
    await Promise.resolve();
    expect(page.primaryButtons()).toEqual([]);
    expect(page.element("headline").textContent).toBe("正在启动星舵…");
  });
});

describe("writeStarStatusPageFile", () => {
  it("writes a 0600 HTML file under the requested directory", async () => {
    const dir = await makeTempDir();
    const pagePath = await writeStarStatusPageFile(dir);
    expect(pagePath).toBe(join(dir, "bayclaw-shell-star-status.html"));
    const mode = (await stat(pagePath)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(await readFile(pagePath, "utf8")).toContain("星舵 Star");
  });
});
