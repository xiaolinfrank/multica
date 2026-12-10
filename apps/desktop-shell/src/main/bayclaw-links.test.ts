// @vitest-environment node
import { describe, expect, it } from "vitest";
import { resolveProtocolNavigationTarget } from "../shared/url-protocol";
import {
  bayclawAliasOrigins,
  buildBayClawProtocolNavigateUrl,
  buildBayClawShareUrl,
  formatBayClawDisplayPath,
  resolveBayClawHandoffPath,
  resolveBayClawInputToPath,
} from "./bayclaw-links";

const config = {
  serverUrl: "https://bayclaw.example.com/app",
  tunnel: {
    enabled: true,
    canonicalHost: "team.example.com",
    lanAddr: "10.0.0.10:13000",
    bootstrapAuthUrl: "https://auth.example.com:9443/bootstrap",
  },
};
const path = "/team/issues/ISS-1?view=all%20issues#reply";
const pageUrl = `${config.serverUrl}${path}`;
const protocolUrl = `bayclaw-open://navigate?path=${encodeURIComponent(path)}`;
const shareUrl = `https://auth.example.com:9443/open${path}`;

it("derives exact aliases from bare hosts and ports", () => {
  expect(bayclawAliasOrigins(config.tunnel)).toEqual([
    "https://team.example.com",
    "http://team.example.com",
    "https://10.0.0.10:13000",
    "http://10.0.0.10:13000",
  ]);
  expect(bayclawAliasOrigins()).toEqual([]);
  expect(bayclawAliasOrigins({ canonicalHost: "user@team.example.com", lanAddr: "10.0.0.10:13000/path" })).toEqual([]);
  expect(bayclawAliasOrigins({ canonicalHost: "team.example.com?host=other.example.com", lanAddr: "10.0.0.10:99999" })).toEqual([]);
});

describe("resolveBayClawInputToPath", () => {
  it.each([
    path,
    path.slice(1),
    pageUrl,
    `http://team.example.com${path}`,
    `https://team.example.com:13000${path}`,
    `http://10.0.0.10:13000${path}`,
    protocolUrl,
    shareUrl,
    `https://auth.example.com:9443/open?path=${encodeURIComponent(path)}`,
    `https://auth.example.com:9443/open/?path=${encodeURIComponent(path)}`,
    ` <${pageUrl}> `,
    ` "${path}" `,
    ` '${shareUrl}' `,
  ])("opens %s", (input) => {
    expect(resolveBayClawInputToPath(input, config)).toEqual({ ok: true, path });
  });

  it("strips the server base only on a segment boundary", () => {
    expect(resolveBayClawInputToPath(`${config.serverUrl}?mode=list#top`, config)).toEqual({
      ok: true, path: "/?mode=list#top",
    });
    expect(resolveBayClawInputToPath("https://bayclaw.example.com/application/issue", config)).toEqual({
      ok: true, path: "/application/issue",
    });
    expect(resolveBayClawInputToPath("http://team.example.com/app/issue", config)).toEqual({
      ok: true, path: "/app/issue",
    });
    const parsed = resolveBayClawInputToPath(pageUrl, config);
    expect(parsed.ok && resolveProtocolNavigationTarget(config.serverUrl, parsed.path)).toBe(pageUrl);
  });

  it("explains why a collaboration directory link cannot open in the address bar", () => {
    expect(resolveBayClawInputToPath("bayclaw-open://open?path=%2Fteam%2Ffiles", config)).toEqual({
      ok: false, error: "这是协作空间目录链接，暂不支持在页面地址栏打开",
    });
  });

  it.each([
    "",
    "   ",
    '<"/team/issues">',
    "/team/\u0000issues",
    "/team/\u0085issues",
    "team",
    "team?redirect=/issues",
    "team.example.com/issues",
    "//other.example.com/team",
    "/\\other.example.com/team",
    "/team/..//other.example.com",
    "team\\space/issues",
    "https://other.example.com/team",
    "https://bayclaw.example.com.evil.example.com/team",
    "https://bayclaw.example.com:9443/app/team",
    "https://user:pass@bayclaw.example.com/app/team",
    "https://bayclaw.example.com@other.example.com/team",
    "https://@bayclaw.example.com/app/team",
    "https://bayclaw.example.com\\@other.example.com/team",
    "https://bayclaw.exa\nmple.com/app/team",
    "https:///bayclaw.example.com/app/team",
    "http://10.0.0.10:13001/team",
    "http://user@10.0.0.10:13000/team",
    "https://team.example.com:9443/team",
    "javascript:alert(1)/team",
    "file:///team/issues",
    "data:text/html,test",
    "blob:https://bayclaw.example.com/app/team",
    "https://auth.example.com/open/team",
    "http://auth.example.com:9443/open/team",
    "https://user@auth.example.com:9443/open/team",
    "https://auth.example.com:9443/opening/team",
    "https://auth.example.com:9443/open",
    "https://auth.example.com:9443/open?path=https%3A%2F%2Fother.example.com",
    "https://auth.example.com:9443/open?path=%2F%2Fother.example.com",
    "https://auth.example.com:9443/open//other.example.com",
    "https://auth.example.com:9443/open?path=%2Fteam%0A",
    "bayclaw-open://navigate?path=%2F%5Cother.example.com",
    "bayclaw-open://navigate?path=%2Fteam%5Cissues",
    "bayclaw-open://navigate?path=%2Fteam%00",
    "bayclaw-open://navigate?path=%2F%2Fother.example.com",
    "bayclaw-open://user@navigate?path=%2Fteam",
    "bayclaw-open://navigate:42?path=%2Fteam",
    "bayclaw-open://navigate/team?path=%2Fteam",
  ])("rejects %j", (input) => {
    expect(resolveBayClawInputToPath(input, config)).toEqual({
      ok: false, error: "仅支持打开当前 BayClaw 链接或站内路径",
    });
  });

  it("rejects oversized navigation paths", () => {
    expect(resolveBayClawInputToPath(`/${"a".repeat(2048)}`, config).ok).toBe(false);
  });
});

describe("page and share link formatting", () => {
  it("formats only trusted BayClaw page URLs", () => {
    expect(formatBayClawDisplayPath(pageUrl, config)).toBe(path);
    expect(formatBayClawDisplayPath(config.serverUrl, config)).toBe("/");
    expect(formatBayClawDisplayPath(`http://10.0.0.10:13000${path}`, config)).toBe(path);
    for (const invalid of ["", path, shareUrl, protocolUrl, "http://10.0.0.10:13001/team"]) {
      expect(formatBayClawDisplayPath(invalid, config)).toBe("");
      expect(buildBayClawShareUrl(invalid, config)).toBeNull();
    }
  });

  it("builds and round-trips the HTTPS handoff URL and root path", () => {
    expect(buildBayClawShareUrl(pageUrl, config)).toBe(shareUrl);
    expect(buildBayClawShareUrl(`http://10.0.0.10:13000${path}`, config)).toBe(shareUrl);
    const rootShare = buildBayClawShareUrl(config.serverUrl, config);
    expect(rootShare).toBe("https://auth.example.com:9443/open/");
    expect(resolveBayClawInputToPath(rootShare ?? "", config)).toEqual({ ok: true, path: "/" });
  });

  it.each([undefined, "invalid", "http://localhost:9443", "https://user@auth.example.com:9443"])(
    "falls back to a protocol URL for bootstrap URL %s",
    (bootstrapAuthUrl) => {
      expect(buildBayClawShareUrl(pageUrl, { ...config, tunnel: { ...config.tunnel, bootstrapAuthUrl } })).toBe(protocolUrl);
    },
  );

  it("builds protocol URLs from trusted pages or safe absolute paths", () => {
    expect(buildBayClawProtocolNavigateUrl(pageUrl, config)).toBe(protocolUrl);
    expect(buildBayClawProtocolNavigateUrl(path)).toBe(protocolUrl);
    expect(buildBayClawProtocolNavigateUrl(pageUrl)).toBeNull();
    expect(buildBayClawProtocolNavigateUrl(path.slice(1), config)).toBeNull();
    expect(buildBayClawProtocolNavigateUrl("//other.example.com/team", config)).toBeNull();
    expect(buildBayClawProtocolNavigateUrl("https://other.example.com/team", config)).toBeNull();
  });
});

describe("resolveBayClawHandoffPath", () => {
  it("intercepts only explicit alias, bootstrap handoff, and protocol navigation links", () => {
    for (const input of [shareUrl, protocolUrl, `http://10.0.0.10:13000${path}`, `https://team.example.com:13000${path}`]) {
      expect(resolveBayClawHandoffPath(input, config)).toBe(path);
    }
    for (const input of [
      pageUrl, path, path.slice(1), `<${shareUrl}>`, "https://other.example.com/team",
      "https://auth.example.com:9443/login", "http://10.0.0.10:13001/team",
      "http://user@10.0.0.10:13000/team", "bayclaw-open://open?path=%2Fteam",
    ]) {
      expect(resolveBayClawHandoffPath(input, config)).toBeNull();
    }
  });
});
