// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  renderMonitorPageHtml,
  type MonitorSnapshot,
  writeMonitorPageFile,
} from "./monitor-page";

const STRICT_CSP =
  "content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\"";

describe("renderMonitorPageHtml", () => {
  const html = renderMonitorPageHtml();

  it("is a complete HTML document with a strict CSP", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(STRICT_CSP);
    expect(html).toContain('<html lang="zh-Hans">');
  });

  it("exposes the monitor bridge and every required action", () => {
    expect(html).toContain("window.monitorAPI");
    expect(html).toContain("getSnapshot");
    expect(html).toContain("onSnapshotChanged");
    expect(html).toContain("readOutput");
    expect(html).toContain("interrupt");
    expect(html).toContain("kill");
    expect(html).toContain("openInHerdr");
    expect(html).toContain("refreshAgents");
  });

  it("shows bilingual status labels and actions", () => {
    expect(html).toContain("运行中 working");
    expect(html).toContain("待确认 blocked");
    expect(html).toContain("已完成 done");
    expect(html).toContain("空闲 idle");
    expect(html).toContain("查看输出");
    expect(html).toContain("中断");
    expect(html).toContain("终止");
    expect(html).toContain("在 Herdr 中打开");
    expect(html).toContain("herdr-core");
  });

  it("explains the empty state and Star dispatch", () => {
    expect(html).toContain("当前没有本机 Agent 任务");
    expect(html).toContain("hc");
  });

  it("renders terminal output with textContent only", () => {
    expect(html).toContain("textContent");
    expect(html).not.toContain("innerHTML");
    expect(html).not.toContain("outerHTML");
    expect(html).not.toContain("insertAdjacentHTML");
  });

  it("loads no remote assets", () => {
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).not.toContain("<script src");
    expect(html).not.toContain("<link ");
  });

  it("declares the snapshot shape used by the main process", () => {
    const snapshot: MonitorSnapshot = {
      herdrAvailable: true,
      herdrAppAvailable: false,
      agents: [{ id: "opencode", label: "OpenCode", available: true }],
      terminals: [
        {
          address: "t1",
          name: "Build",
          status: "working",
          cwd: "/work",
          command: "opencode run",
        },
      ],
    };
    expect(snapshot.terminals?.[0]?.address).toBe("t1");
  });

  it("selects a row before re-rendering and reads output", () => {
    const clickIndex = html.indexOf('row.addEventListener("click"');
    expect(clickIndex).toBeGreaterThan(-1);
    const block = html.slice(clickIndex, clickIndex + 420);
    const selectedIndex = block.indexOf("selectedAddress = terminal.address");
    const renderIndex = block.indexOf("renderTerminals(list, herdrAppAvailable)");
    expect(selectedIndex).toBeGreaterThan(-1);
    expect(selectedIndex).toBeLessThan(renderIndex);
  });

  it("accepts both a string and an { ok, output } readOutput result", () => {
    expect(html).toContain('typeof result === "string"');
    expect(html).toContain('typeof result.output === "string"');
  });

  it("exposes upgraded execution center controls, dispatch panel, hierarchy, ANSI, and spec/detail tabs", () => {
    for (const token of [
      "本机执行中心 · Local Agents",
      "+ 发起任务",
      "自检 hc",
      "星舵派发",
      "全部终端",
      "任务规格与产物",
      "任务详情",
      "sendInput",
      "sendKeys",
      "removeTerminal",
      "readSpec",
      "revealPath",
      "dispatchTask",
      "onSelectTask",
      "renderAnsiToElement",
      "orderWithHierarchy",
      "↓ 回到底部",
      "--bg: #10282b",
      "--panel: #163438",
      "--border: #28494d",
      "--accent: #f4ad82",
      "--working: #87d8cd",
      'id="ws-agent"',
      'id="ws-source"',
      "星舵触发",
      "手动发起",
      "本机终端",
      "Antigravity",
      "连通性自检",
    ]) {
      expect(html).toContain(token);
    }
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match?.[1]).toBeTruthy();
    expect(() => new Function(match?.[1] ?? "")).not.toThrow();
  });
});

describe("writeMonitorPageFile", () => {
  it("writes bayclaw-shell-monitor.html with 0600 permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bayclaw-monitor-"));
    try {
      const filePath = await writeMonitorPageFile(directory);
      expect(filePath).toBe(join(directory, "bayclaw-shell-monitor.html"));
      const info = await stat(filePath);
      expect(info.mode & 0o777).toBe(0o600);
      expect(await readFile(filePath, "utf8")).toBe(renderMonitorPageHtml());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
