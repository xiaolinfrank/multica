// @vitest-environment node
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderStarStatusPageHtml,
  writeStarStatusPageFile,
} from "./star-status-page";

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

describe("renderStarStatusPageHtml", () => {
  it("locks the page down to local inline assets", () => {
    const html = renderStarStatusPageHtml();
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("style-src 'unsafe-inline'");
    expect(html).toContain("script-src 'unsafe-inline'");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain("innerHTML");
  });

  it("renders every documented action and bilingual states", () => {
    const html = renderStarStatusPageHtml();
    for (const id of [
      "install",
      "attach",
      "retry",
      "rollback",
      "open-bayclaw",
      "open-team-login",
      "open-settings",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("一键下载并安装星舵运行时");
    expect(html).toContain("附着本机已有星舵");
    expect(html).toContain("回滚上一版本");
    expect(html).toContain("前往团队空间");
    expect(html).toContain("登录团队账号");
    expect(html).toContain("统一登录");
    expect(html).toContain("未安装");
    expect(html).toContain("正在安装");
    expect(html).toContain("连接失败");
    expect(html).toContain("window.starStatusAPI");
    expect(html).toContain("openTeamLogin");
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
