import type { ShellConfig } from "../shared/types";
import {
  PROTOCOL_SCHEME,
  normalizeSafeNavigationPath,
  parseBayclawProtocolUrl,
} from "../shared/url-protocol";

type LinkConfig = Pick<ShellConfig, "serverUrl" | "tunnel">;
type LinkResolution = { ok: true; path: string } | { ok: false; error: string };

const UNSUPPORTED_LINK = "仅支持打开当前 BayClaw 链接或站内路径";
const DIRECTORY_LINK = "这是协作空间目录链接，暂不支持在页面地址栏打开";
const CONTROL_CHARACTERS = /\p{Cc}/u;

/** Origins serving BayClaw under the tunnel's canonical host or office LAN address. */
export function bayclawAliasOrigins(
  tunnel?: { canonicalHost?: string; lanAddr?: string },
): string[] {
  const origins: string[] = [];
  for (const rawHost of [tunnel?.canonicalHost, tunnel?.lanAddr]) {
    const host = rawHost?.trim();
    // Only a bare host[:port]; a path, query or credentials is not an origin.
    if (!host || /[/?#@\\\s]/.test(host)) continue;
    for (const scheme of ["https", "http"]) {
      try {
        origins.push(new URL(`${scheme}://${host}`).origin);
      } catch {
        // Ignore an unparsable host.
      }
    }
  }
  return origins;
}

function parseExplicitUrl(input: string, schemes: readonly string[]): URL | null {
  if (CONTROL_CHARACTERS.test(input)) return null;
  const prefix = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\\]+)/i.exec(input);
  if (!prefix || !schemes.includes(prefix[1].toLowerCase()) || prefix[2].includes("@")) {
    return null;
  }
  if (input.split(/[?#]/, 1)[0].includes("\\")) return null;
  try {
    const url = new URL(input);
    return url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function parseWebUrl(input: string): URL | null {
  return parseExplicitUrl(input, ["http", "https"]);
}

function safePath(input: string): string | null {
  if (input.split(/[?#]/, 1)[0].includes("\\")) return null;
  return normalizeSafeNavigationPath(input);
}

function canonicalLanPortOrigins(
  tunnel?: { canonicalHost?: string; lanAddr?: string },
): string[] {
  const host = tunnel?.canonicalHost?.trim();
  const lan = tunnel?.lanAddr?.trim();
  if (!host || !lan || /[/?#@\\\s:]/.test(host) || /[/?#@\\\s]/.test(lan)) return [];
  try {
    const lanPort = new URL(`https://${lan}`).port;
    if (!lanPort) return [];
    return [
      new URL(`https://${host}:${lanPort}`).origin,
      new URL(`http://${host}:${lanPort}`).origin,
    ];
  } catch {
    return [];
  }
}

function isAliasOrigin(origin: string, config: LinkConfig): boolean {
  return bayclawAliasOrigins(config.tunnel).includes(origin) ||
    canonicalLanPortOrigins(config.tunnel).includes(origin);
}

function pagePath(url: URL, config: LinkConfig): string | null {
  const server = parseWebUrl(config.serverUrl);
  let pathname = url.pathname;
  if (url.origin === server?.origin) {
    const base = server.pathname.replace(/\/+$/, "");
    if (base && (pathname === base || pathname.startsWith(`${base}/`))) {
      pathname = pathname.slice(base.length) || "/";
    }
  } else if (!isAliasOrigin(url.origin, config)) {
    return null;
  }
  return safePath(pathname + url.search + url.hash);
}

function isHandoffUrl(url: URL, config: LinkConfig): boolean {
  const bootstrap = parseWebUrl(config.tunnel?.bootstrapAuthUrl ?? "");
  return url.origin === bootstrap?.origin &&
    (url.pathname === "/open" || url.pathname.startsWith("/open/"));
}

function handoffPath(url: URL): string | null {
  const path = url.pathname === "/open" || (url.pathname === "/open/" && url.searchParams.has("path"))
    ? url.searchParams.get("path")
    : url.pathname.slice("/open".length) + url.search + url.hash;
  return path === null ? null : safePath(path);
}

function protocolAction(input: string) {
  const url = parseExplicitUrl(input, [PROTOCOL_SCHEME]);
  if (!url || url.port) return null;
  const action = parseBayclawProtocolUrl(input);
  if (action?.kind === "navigate" && !safePath(url.searchParams.get("path") ?? "")) return null;
  return action;
}

/** Accepts explicit handoff links from web contents, without interpreting input shortcuts. */
export function resolveBayClawHandoffPath(targetUrl: string, config: LinkConfig): string | null {
  const protocol = protocolAction(targetUrl);
  if (protocol?.kind === "navigate") return protocol.path;
  const url = parseWebUrl(targetUrl);
  if (!url) return null;
  if (isHandoffUrl(url, config)) return handoffPath(url);
  return isAliasOrigin(url.origin, config) ? pagePath(url, config) : null;
}

export function resolveBayClawInputToPath(rawInput: string, config: LinkConfig): LinkResolution {
  let input = rawInput.trim();
  if ((input.startsWith("<") && input.endsWith(">")) ||
      (input.startsWith('"') && input.endsWith('"')) ||
      (input.startsWith("'") && input.endsWith("'"))) {
    input = input.slice(1, -1);
  }
  if (!input.trim() || CONTROL_CHARACTERS.test(input)) {
    return { ok: false, error: UNSUPPORTED_LINK };
  }
  input = input.trim();

  const protocol = protocolAction(input);
  if (protocol?.kind === "open-path") return { ok: false, error: DIRECTORY_LINK };
  const url = parseWebUrl(input);
  const relativePathname = input.split(/[?#]/, 1)[0];
  let path: string | null = null;
  if (protocol?.kind === "navigate") {
    path = protocol.path;
  } else if (url) {
    path = isHandoffUrl(url, config) ? handoffPath(url) : pagePath(url, config);
  } else if (input.startsWith("/")) {
    path = safePath(input);
  } else if (/^[^/:.\\"'<>]+\//.test(relativePathname) && !input.includes("\\")) {
    path = safePath(`/${input}`);
  }
  return path ? { ok: true, path } : { ok: false, error: UNSUPPORTED_LINK };
}

export function buildBayClawProtocolNavigateUrl(pageUrlOrPath: string, config?: LinkConfig): string | null {
  const path = pageUrlOrPath.startsWith("/")
    ? safePath(pageUrlOrPath)
    : config ? formatBayClawDisplayPath(pageUrlOrPath, config) : null;
  return path ? `${PROTOCOL_SCHEME}://navigate?path=${encodeURIComponent(path)}` : null;
}

export function buildBayClawShareUrl(pageUrl: string, config: LinkConfig): string | null {
  const path = formatBayClawDisplayPath(pageUrl, config);
  if (!path) return null;
  const bootstrap = parseWebUrl(config.tunnel?.bootstrapAuthUrl ?? "");
  return bootstrap?.protocol === "https:"
    ? `${bootstrap.origin}/open${path}`
    : buildBayClawProtocolNavigateUrl(path);
}

export function formatBayClawDisplayPath(pageUrl: string, config: LinkConfig): string {
  const url = parseWebUrl(pageUrl);
  return (url && pagePath(url, config)) || "";
}
