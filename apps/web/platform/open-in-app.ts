export type OpenInAppPreference = "ask" | "always" | "browser";

export const OPEN_IN_APP_PREFERENCE_KEY = "bayclaw:open-in-app-preference";
export const OPEN_IN_APP_SESSION_DISMISSED_KEY = "bayclaw:open-in-app-dismissed";
export const OPEN_IN_APP_HANDOFF_TIMEOUT_MS = 1800;
export const BAYCLAW_SHELL_DOWNLOAD_PATH = "/downloads/shell/";

const PROTOCOL_SCHEME = "bayclaw-open";
const MAX_NAVIGATE_PATH_BYTES = 2048;
const CONTROL_CHARACTERS = /\p{Cc}/u;

const EXCLUDED_PATH_PREFIXES = [
  "/auth",
  "/signup",
  "/downloads",
  "/download",
  "/api",
  "/cli",
  "/slack",
  "/telegram",
  "/dingtalk",
  "/lark",
  "/wecom",
  "/about",
  "/pricing",
  "/privacy",
  "/terms",
  "/changelog",
  "/contact",
  "/licensing",
  "/llms.txt",
  "/robots.txt",
  "/sitemap.xml",
];

const AUTH_HANDSHAKE_PARAMS = [
  "cli_callback",
  "cli_state",
  "desktop_nonce",
  "desktop_callback",
];

const INTERNAL_HANDOFF_PARAMS = ["web", "no_app", "open_in_app"];

const MOBILE_UA_PATTERN =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;

function isExcludedPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return EXCLUDED_PATH_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

/**
 * Validates and normalizes an in-app relative path (`/slug/...`) including
 * optional query and hash. Rejects protocol-relative URLs, backslashes,
 * control characters, and oversized payloads.
 */
export function normalizeAppNavigatePath(rawPath: string): string | null {
  if (typeof rawPath !== "string") return null;
  if (CONTROL_CHARACTERS.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://bayclaw.invalid");
  } catch {
    return null;
  }
  if (parsed.origin !== "https://bayclaw.invalid") return null;
  if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
    return null;
  }

  for (const key of INTERNAL_HANDOFF_PARAMS) {
    parsed.searchParams.delete(key);
  }

  const normalized = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  if (new TextEncoder().encode(normalized).length > MAX_NAVIGATE_PATH_BYTES) {
    return null;
  }
  return normalized;
}

/** Builds a `bayclaw-open://navigate?path=...` deep link for a safe relative route. */
export function buildBayclawAppNavigateUrl(rawPath: string): string | null {
  const safePath = normalizeAppNavigatePath(rawPath);
  if (!safePath) return null;
  return `${PROTOCOL_SCHEME}://navigate?path=${encodeURIComponent(safePath)}`;
}

export interface OpenInAppLocationInput {
  pathname: string;
  search: string;
  hash: string;
}

export interface OpenInAppTarget {
  targetPath: string;
  forcePrompt: boolean;
}

/**
 * Determines whether the current browser location is eligible for handing off
 * to the BayClaw desktop app, and extracts the clean destination route.
 *
 * When an unauthenticated browser hits a workspace deep link and bounces to
 * `/login?next=/slug/issues/MUL-1`, the `next` destination is recovered so the
 * user can jump straight into the desktop app without logging into the browser.
 */
export function resolveOpenInAppTargetPath(
  location: OpenInAppLocationInput,
): OpenInAppTarget | null {
  const pathname = location.pathname || "/";
  const search = location.search || "";
  const hash = location.hash || "";

  const params = new URLSearchParams(search);
  const forcePrompt = params.get("open_in_app") === "1";

  if (
    !forcePrompt &&
    (params.get("web") === "1" || params.get("no_app") === "1")
  ) {
    return null;
  }

  for (const param of AUTH_HANDSHAKE_PARAMS) {
    if (params.has(param)) return null;
  }

  if (isExcludedPath(pathname)) return null;

  const lowerPath = pathname.toLowerCase();
  if (lowerPath === "/login" || lowerPath === "/login/") {
    const nextParam = params.get("next");
    if (nextParam) {
      const normalizedNext = normalizeAppNavigatePath(nextParam);
      if (normalizedNext) {
        const nextPathname = new URL(normalizedNext, "https://bayclaw.invalid").pathname;
        if (
          !isExcludedPath(nextPathname) &&
          nextPathname.toLowerCase() !== "/login"
        ) {
          return { targetPath: normalizedNext, forcePrompt };
        }
      }
    }
    return { targetPath: "/", forcePrompt };
  }

  const normalized = normalizeAppNavigatePath(`${pathname}${search}${hash}`);
  if (!normalized) return null;
  return { targetPath: normalized, forcePrompt };
}

export function isDesktopBrowserUserAgent(userAgent: string): boolean {
  if (!userAgent) return true;
  return !MOBILE_UA_PATTERN.test(userAgent);
}

export function isRunningInsideDesktopApp(
  win: typeof window | undefined = typeof window !== "undefined" ? window : undefined,
): boolean {
  if (!win) return false;
  return Boolean(
    (win as unknown as { desktopAPI?: unknown }).desktopAPI,
  );
}

export function readOpenInAppPreference(
  storage?: Pick<Storage, "getItem"> | null,
): OpenInAppPreference {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? safeLocalStorage()
        : null;
  if (!target) return "ask";
  try {
    const raw = target.getItem(OPEN_IN_APP_PREFERENCE_KEY);
    if (raw === "always" || raw === "browser" || raw === "ask") return raw;
  } catch {
    // Ignore restricted storage errors.
  }
  return "ask";
}

export function writeOpenInAppPreference(
  preference: OpenInAppPreference,
  storage?: Pick<Storage, "setItem" | "removeItem"> | null,
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? safeLocalStorage()
        : null;
  if (!target) return;
  try {
    if (preference === "ask") {
      target.removeItem(OPEN_IN_APP_PREFERENCE_KEY);
    } else {
      target.setItem(OPEN_IN_APP_PREFERENCE_KEY, preference);
    }
  } catch {
    // Ignore restricted storage errors.
  }
}

export function isOpenInAppSessionDismissed(
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? safeSessionStorage()
        : null;
  if (!target) return false;
  try {
    return target.getItem(OPEN_IN_APP_SESSION_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOpenInAppSessionDismissed(
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? safeSessionStorage()
        : null;
  if (!target) return;
  try {
    target.setItem(OPEN_IN_APP_SESSION_DISMISSED_KEY, "1");
  } catch {
    // Ignore restricted storage errors.
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Triggers a `bayclaw-open://` custom protocol URL from a regular browser tab
 * and watches for `window.blur` or `document.visibilityState === "hidden"` to
 * detect whether the desktop app took focus. Returns a cleanup function.
 */
export function launchBayclawAppHandoff(
  deepLinkUrl: string,
  handlers: { onOpened: () => void; onTimeout: () => void },
  options?: {
    timeoutMs?: number;
    trigger?: (url: string) => void;
  },
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => undefined;
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    window.removeEventListener("blur", handleBlur);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const settle = (callback: () => void) => {
    if (settled) return;
    settled = true;
    cleanup();
    callback();
  };

  const handleBlur = () => settle(handlers.onOpened);
  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") settle(handlers.onOpened);
  };

  window.addEventListener("blur", handleBlur);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  timer = setTimeout(
    () => settle(handlers.onTimeout),
    options?.timeoutMs ?? OPEN_IN_APP_HANDOFF_TIMEOUT_MS,
  );

  if (options?.trigger) {
    options.trigger(deepLinkUrl);
  } else {
    const anchor = document.createElement("a");
    anchor.href = deepLinkUrl;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }

  return () => {
    settled = true;
    cleanup();
  };
}
