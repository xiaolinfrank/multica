import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { getSystemErrorMap } from "node:util";
import { normalizeServerUrl } from "../shared/url-protocol";
import { createAiUpstreamAgent, defaultAiUpstreamCaCertPath } from "./ai-upstream-agent";

const CONTROL_CHARACTERS = /\p{Cc}/u;
const SYSTEM_ERROR_CODES = new Set(
  Array.from(getSystemErrorMap().values(), ([name]) => name),
);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const REQUEST_STRIPPED_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "authorization",
  "cookie",
  "host",
  "x-api-key",
]);

export interface LocalAiProxyEndpoints {
  llmBasePath: string;
  embeddingBasePath: string;
  searchPath: string;
  imageBasePath: string;
}

export const DEFAULT_LOCAL_AI_ENDPOINTS: LocalAiProxyEndpoints = {
  llmBasePath: "/api/ai/v1",
  embeddingBasePath: "/api/ai/v1",
  searchPath: "/api/ai/search",
  imageBasePath: "/api/ai/v1",
};

export const DEFAULT_IMAGE_TIMEOUT_MS = 180_000;
export const DEFAULT_LLM_HEADER_TIMEOUT_MS = 300_000;
export const DEFAULT_SEARCH_HEADER_TIMEOUT_MS = 30_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 10_000;
const USAGE_OPERATION_PATH = /^\/usage\/me\/operations\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface LocalAiProxyUpstreamConfig {
  serverUrl: string;
  allowSelfSignedCert?: boolean;
  /** Defaults to `~/.multica/certs/bayclaw-ca.pem`; set to `null` to skip. */
  caCertPath?: string | null;
  endpoints?: Partial<LocalAiProxyEndpoints>;
  /** Optional custom agent for Phase 2 transport integration (e.g. bayclaw-netd). */
  agent?: http.Agent | https.Agent;
  /** Optional socket factory for Phase 2 transport integration. */
  createConnection?: http.ClientRequestArgs["createConnection"];
}

export interface LocalAiProxyOptions {
  /** Overrides the generated 256-bit random token (primarily for deterministic tests). */
  localToken?: string;
  /** Default CA bundle path; defaults to `~/.multica/certs/bayclaw-ca.pem`. */
  caCertPath?: string | null;
  /** Default custom agent for upstream connections (Phase 2 extension hook). */
  agent?: http.Agent | https.Agent;
  /** Default socket factory for upstream connections (Phase 2 extension hook). */
  createConnection?: http.ClientRequestArgs["createConnection"];
  /** Timeout for establishing the upstream connection, including TLS. */
  upstreamConnectTimeoutMs?: number;
  /** Overrides the timeout for operation lookups and response headers on other non-image routes. */
  upstreamResponseHeaderTimeoutMs?: number;
  /** Timeout for upstream response headers on image generation and edits. */
  upstreamImageTimeoutMs?: number;
}

interface NormalizedUpstreamConfig {
  serverUrl: string;
  expectedHost: string;
  allowSelfSignedCert: boolean;
  caCertPath: string | null;
  endpoints: LocalAiProxyEndpoints;
  externalAgent?: http.Agent | https.Agent;
  createConnection?: http.ClientRequestArgs["createConnection"];
}

function upstreamConfigsEqual(
  previous: NormalizedUpstreamConfig | null,
  next: NormalizedUpstreamConfig | null,
): boolean {
  if (!previous || !next) return previous === next;
  return previous.serverUrl === next.serverUrl &&
    previous.expectedHost === next.expectedHost &&
    previous.allowSelfSignedCert === next.allowSelfSignedCert &&
    previous.caCertPath === next.caCertPath &&
    previous.endpoints.llmBasePath === next.endpoints.llmBasePath &&
    previous.endpoints.embeddingBasePath === next.endpoints.embeddingBasePath &&
    previous.endpoints.searchPath === next.endpoints.searchPath &&
    previous.endpoints.imageBasePath === next.endpoints.imageBasePath &&
    previous.externalAgent === next.externalAgent &&
    previous.createConnection === next.createConnection;
}

function sanitizeEndpointPath(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (
    !trimmed ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    CONTROL_CHARACTERS.test(trimmed) ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return fallback;
  }
  if (trimmed.split("/").includes("..")) return fallback;
  return trimmed;
}

function normalizeEndpoints(
  raw?: Partial<LocalAiProxyEndpoints>,
): LocalAiProxyEndpoints {
  return {
    llmBasePath: sanitizeEndpointPath(
      raw?.llmBasePath,
      DEFAULT_LOCAL_AI_ENDPOINTS.llmBasePath,
    ),
    embeddingBasePath: sanitizeEndpointPath(
      raw?.embeddingBasePath,
      DEFAULT_LOCAL_AI_ENDPOINTS.embeddingBasePath,
    ),
    searchPath: sanitizeEndpointPath(
      raw?.searchPath,
      DEFAULT_LOCAL_AI_ENDPOINTS.searchPath,
    ),
    imageBasePath: sanitizeEndpointPath(
      raw?.imageBasePath,
      DEFAULT_LOCAL_AI_ENDPOINTS.imageBasePath,
    ),
  };
}

function constantTimeTokenEquals(candidate: string, expected: string): boolean {
  const candidateBuf = Buffer.from(candidate, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (candidateBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(candidateBuf, expectedBuf);
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (typeof authorizationHeader !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1] ?? null;
}

function extractLoopbackToken(headers: http.IncomingHttpHeaders): string | null {
  const bearer = extractBearerToken(headers.authorization);
  if (bearer) return bearer;
  const rawApiKey = headers["x-api-key"];
  const candidate = Array.isArray(rawApiKey) ? rawApiKey[0] : rawApiKey;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function parseConnectionHeaderTokens(
  headerValue: string | string[] | undefined,
): Set<string> {
  const tokens = new Set<string>();
  const values = Array.isArray(headerValue)
    ? headerValue
    : typeof headerValue === "string"
      ? [headerValue]
      : [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const name = part.trim().toLowerCase();
      if (name) tokens.add(name);
    }
  }
  return tokens;
}

function sanitizeRequestHeaders(
  incoming: http.IncomingHttpHeaders,
  pat: string,
): Record<string, string | string[]> {
  const connectionTokens = parseConnectionHeaderTokens(incoming.connection);
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (REQUEST_STRIPPED_HEADERS.has(key) || connectionTokens.has(key)) {
      continue;
    }
    out[key] = value;
  }
  out.authorization = `Bearer ${pat}`;
  return out;
}

function sanitizeResponseHeaders(
  incoming: http.IncomingHttpHeaders,
): Record<string, string | string[]> {
  const connectionTokens = parseConnectionHeaderTokens(incoming.connection);
  const out: Record<string, string | string[]> = {};
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function writeJsonError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify({ error: { code, message } });
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  res.end(payload);
}

type UpstreamTimeoutKind = "llm" | "search" | "image" | "operation";

function resolveUpstreamTarget(
  method: string,
  rawUrl: string | undefined,
  serverUrl: string,
  endpoints: LocalAiProxyEndpoints,
): { url: string; pathname: string; timeoutKind: UpstreamTimeoutKind } | null {
  let pathname: string;
  try {
    const parsed = new URL(rawUrl || "/", "http://127.0.0.1");
    pathname = parsed.pathname;
  } catch {
    return null;
  }

  const upperMethod = method.toUpperCase();
  const base = serverUrl.replace(/\/+$/, "");
  const target = (path: string, timeoutKind: UpstreamTimeoutKind = "llm") => ({
    url: `${base}${path}`, pathname, timeoutKind,
  });

  // Match the original request target so normalization cannot admit aliases or queries.
  if (method === "GET" && rawUrl === pathname && USAGE_OPERATION_PATH.test(pathname)) {
    return target(`/api/ai${pathname}`, "operation");
  }
  if (upperMethod === "GET" && pathname === "/v1/models") {
    return target(`${endpoints.llmBasePath}/models`);
  }
  if (upperMethod === "POST" && pathname === "/v1/chat/completions") {
    return target(`${endpoints.llmBasePath}/chat/completions`);
  }
  if (upperMethod === "POST" && pathname === "/v1/responses") {
    return target(`${endpoints.llmBasePath}/responses`);
  }
  if (upperMethod === "POST" && pathname === "/v1/audio/speech") {
    return target(`${endpoints.llmBasePath}/audio/speech`);
  }
  if (
    upperMethod === "POST" &&
    (pathname === "/v1/messages" || pathname === "/v1/v1/messages")
  ) {
    return target(`${endpoints.llmBasePath}/messages`);
  }
  if (upperMethod === "POST" && pathname === "/v1/embeddings") {
    return target(`${endpoints.embeddingBasePath}/embeddings`);
  }
  if (upperMethod === "POST" && pathname === "/search") {
    return target(endpoints.searchPath, "search");
  }
  if (upperMethod === "GET" && pathname === "/search/health") {
    return target(`${endpoints.searchPath}/health`, "search");
  }
  if (upperMethod === "GET" && pathname === "/v1/images/health") {
    return target(`${endpoints.imageBasePath}/images/health`, "search");
  }
  if (
    upperMethod === "POST" &&
    (pathname === "/v1/images/generations" || pathname === "/v1/images/edits")
  ) {
    return target(`${endpoints.imageBasePath}${pathname.slice("/v1".length)}`, "image");
  }
  return null;
}

/**
 * Pure-Node loopback AI proxy (`127.0.0.1:0`) bridging local Star/OpenClaw
 * processes to the BayClaw managed AI gateway.
 *
 * Security invariants:
 * - Listens exclusively on `127.0.0.1` with an ephemeral OS port.
 * - Requires a per-launch 256-bit random bearer token verified with
 *   `crypto.timingSafeEqual`.
 * - Swaps the loopback token for the active user PAT on the fly; clearing the
 *   PAT cuts off upstream access immediately with 401.
 * - Connects directly via `node:http`/`node:https` without consulting
 *   `HTTP_PROXY`/`HTTPS_PROXY` environment variables.
 * - Streams SSE responses zero-buffered and aborts upstream requests as soon
 *   as the local client disconnects.
 */
export class LocalAiProxy {
  private localToken: string;
  private rotateOnNextLogin = false;
  private readonly defaultCaCertPath: string | null;
  private readonly defaultAgent?: http.Agent | https.Agent;
  private readonly defaultCreateConnection?: http.ClientRequestArgs["createConnection"];
  private readonly upstreamConnectTimeoutMs: number;
  private readonly upstreamResponseHeaderTimeoutMs?: number;
  private readonly upstreamImageTimeoutMs: number;

  private server: http.Server | null = null;
  private port: number | null = null;
  private pat: string | null = null;
  private upstream: NormalizedUpstreamConfig | null = null;
  private ownedHttpAgent: http.Agent | null = null;
  private ownedHttpsAgent: http.Agent | null = null;
  private readonly retiredAgents = new Set<http.Agent>();
  private readonly ownedAgentRequests = new WeakMap<http.Agent, number>();
  private readonly activeSockets = new Set<Socket>();
  private readonly inFlightUpstream = new Set<http.ClientRequest>();

  getInFlightCount(): number {
    return this.inFlightUpstream.size;
  }

  constructor(options: LocalAiProxyOptions = {}) {
    this.localToken =
      typeof options.localToken === "string" && options.localToken.trim()
        ? options.localToken.trim()
        : randomBytes(32).toString("hex");
    this.defaultCaCertPath =
      options.caCertPath === undefined ? defaultAiUpstreamCaCertPath() : options.caCertPath;
    this.defaultAgent = options.agent;
    this.defaultCreateConnection = options.createConnection;
    this.upstreamConnectTimeoutMs =
      typeof options.upstreamConnectTimeoutMs === "number" &&
      options.upstreamConnectTimeoutMs > 0
        ? options.upstreamConnectTimeoutMs
        : 15_000;
    if (typeof options.upstreamResponseHeaderTimeoutMs === "number" && options.upstreamResponseHeaderTimeoutMs > 0) {
      this.upstreamResponseHeaderTimeoutMs = options.upstreamResponseHeaderTimeoutMs;
    }
    this.upstreamImageTimeoutMs =
      typeof options.upstreamImageTimeoutMs === "number" &&
      options.upstreamImageTimeoutMs > 0
        ? options.upstreamImageTimeoutMs
        : DEFAULT_IMAGE_TIMEOUT_MS;
  }

  /** Starts listening on `127.0.0.1:0` and returns the bound loopback port. */
  async start(): Promise<number> {
    if (this.server && this.port !== null) {
      return this.port;
    }

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });
    server.requestTimeout = 0;
    server.on("connection", (socket) => {
      socket.setKeepAlive(true, 30_000);
      socket.setNoDelay(true);
      this.activeSockets.add(socket);
      socket.on("close", () => {
        this.activeSockets.delete(socket);
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("Local AI proxy failed to bind an IPv4 loopback port.");
    }

    this.server = server;
    this.port = address.port;
    return this.port;
  }

  /** Gracefully stops the server and terminates any in-flight upstream calls. */
  async stop(): Promise<void> {
    for (const upstreamReq of this.inFlightUpstream) {
      upstreamReq.destroy();
    }
    this.inFlightUpstream.clear();

    const server = this.server;
    this.server = null;
    this.port = null;

    this.retireOwnedAgents();
    for (const agent of this.retiredAgents) agent.destroy();
    this.retiredAgents.clear();

    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      for (const socket of this.activeSockets) {
        socket.destroy();
      }
      this.activeSockets.clear();
    });
  }

  getPort(): number | null {
    return this.port;
  }

  /** Returns `http://127.0.0.1:<port>`, or `null` when stopped. Never includes any token. */
  getBaseUrl(): string | null {
    return this.port !== null ? `http://127.0.0.1:${this.port}` : null;
  }

  /** Main-process-only loopback bearer token; never expose to renderers or snapshots. */
  getLocalToken(): string {
    return this.localToken;
  }

  setAuthToken(pat: string | null, options?: { abortInFlight?: boolean }): void {
    const normalized = typeof pat === "string" ? pat.trim() : "";
    const nextPat = normalized ? normalized : null;
    const prevPat = this.pat;
    const switching = prevPat !== null && prevPat !== nextPat && options?.abortInFlight !== false;
    // Old task configs and local tool caches must not follow the proxy to a
    // different account. A same-user credential renewal keeps its local key.
    if (nextPat !== null && (switching || this.rotateOnNextLogin)) {
      this.localToken = randomBytes(32).toString("hex");
      this.rotateOnNextLogin = false;
    }
    if (prevPat !== null && nextPat === null) this.rotateOnNextLogin = true;
    this.pat = nextPat;
    // Immediately abort in-flight upstream streams on logout or account switch
    // so tokens cannot continue streaming after credentials are revoked.
    if (nextPat === null || switching) {
      for (const upstreamReq of this.inFlightUpstream) {
        upstreamReq.destroy();
      }
      this.inFlightUpstream.clear();
    }
  }

  setUpstreamConfig(config: LocalAiProxyUpstreamConfig | null): void {
    const next = config ? this.normalizeUpstreamConfig(config) : null;
    if (upstreamConfigsEqual(this.upstream, next)) return;
    this.upstream = next;
    this.retireOwnedAgents();
  }

  private normalizeUpstreamConfig(config: LocalAiProxyUpstreamConfig): NormalizedUpstreamConfig | null {
    const serverUrl = normalizeServerUrl(config.serverUrl);
    if (!serverUrl) return null;

    const caCertPath =
      config.caCertPath === undefined ? this.defaultCaCertPath : config.caCertPath;

    return {
      serverUrl,
      expectedHost: new URL(serverUrl).host,
      allowSelfSignedCert: config.allowSelfSignedCert === true,
      caCertPath,
      endpoints: normalizeEndpoints(config.endpoints),
      ...(config.agent ? { externalAgent: config.agent } : {}),
      ...(config.createConnection
        ? { createConnection: config.createConnection }
        : {}),
    };
  }

  /* ---------------------------------------------------------------------- */

  private retireOwnedAgents(): void {
    const agents = [this.ownedHttpAgent, this.ownedHttpsAgent];
    this.ownedHttpAgent = null;
    this.ownedHttpsAgent = null;
    for (const agent of agents) {
      if (!agent) continue;
      this.retiredAgents.add(agent);
      agent.on("free", (socket: Socket) => socket.destroy());
      for (const sockets of Object.values(agent.freeSockets)) {
        for (const socket of sockets ?? []) socket.destroy();
      }
      this.destroyDrainedAgent(agent);
    }
  }

  private destroyDrainedAgent(agent: http.Agent): void {
    if (!this.ownedAgentRequests.get(agent) && this.retiredAgents.delete(agent)) agent.destroy();
  }

  private trackOwnedAgentRequest(agent: http.Agent, request: http.ClientRequest): void {
    if (agent !== this.ownedHttpAgent && agent !== this.ownedHttpsAgent) return;
    this.ownedAgentRequests.set(agent, (this.ownedAgentRequests.get(agent) ?? 0) + 1);
    request.once("close", () => {
      const remaining = (this.ownedAgentRequests.get(agent) ?? 1) - 1;
      if (remaining > 0) this.ownedAgentRequests.set(agent, remaining);
      else this.ownedAgentRequests.delete(agent);
      this.destroyDrainedAgent(agent);
    });
  }

  private resolveAgent(
    parsedTarget: URL,
    upstream: NormalizedUpstreamConfig,
  ): http.Agent | https.Agent {
    const externalAgent = upstream.externalAgent ?? this.defaultAgent;
    if (externalAgent) return externalAgent;

    const options = {
      expectedHost: upstream.expectedHost,
      allowSelfSignedCert: upstream.allowSelfSignedCert,
      caCertPath: upstream.caCertPath,
      keepAlive: true,
      createConnection: upstream.createConnection ?? this.defaultCreateConnection,
    };
    if (parsedTarget.protocol === "https:") {
      return (this.ownedHttpsAgent ??= createAiUpstreamAgent(parsedTarget, options));
    }
    return (this.ownedHttpAgent ??= createAiUpstreamAgent(parsedTarget, options));
  }

  private handleRequest(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
  ): void {
    const providedToken = extractLoopbackToken(clientReq.headers);
    if (!providedToken || !constantTimeTokenEquals(providedToken, this.localToken)) {
      writeJsonError(
        clientRes,
        401,
        "unauthorized",
        "Invalid local AI proxy token",
      );
      clientReq.resume();
      return;
    }

    const upstream = this.upstream;
    const method = clientReq.method ?? "GET";
    const endpoints = upstream?.endpoints ?? DEFAULT_LOCAL_AI_ENDPOINTS;
    const target = resolveUpstreamTarget(
      method,
      clientReq.url,
      upstream?.serverUrl ?? "http://127.0.0.1",
      endpoints,
    );

    if (!target) {
      writeJsonError(clientRes, 404, "not_found", "Route not found");
      clientReq.resume();
      return;
    }

    const pat = this.pat;
    if (!pat) {
      writeJsonError(
        clientRes,
        401,
        "not_signed_in",
        "BayClaw account is not signed in",
      );
      clientReq.resume();
      return;
    }

    if (!upstream) {
      writeJsonError(
        clientRes,
        503,
        "upstream_not_configured",
        "BayClaw server URL is not configured",
      );
      clientReq.resume();
      return;
    }

    let parsedTarget: URL;
    try {
      parsedTarget = new URL(target.url);
    } catch {
      writeJsonError(
        clientRes,
        502,
        "invalid_upstream_url",
        "Invalid upstream AI gateway URL",
      );
      clientReq.resume();
      return;
    }

    const headers = sanitizeRequestHeaders(clientReq.headers, pat);
    const agent = this.resolveAgent(parsedTarget, upstream);
    const requestFn =
      parsedTarget.protocol === "https:" ? https.request : http.request;

    const requestOptions: http.RequestOptions = {
      protocol: parsedTarget.protocol,
      hostname: parsedTarget.hostname,
      port: parsedTarget.port || (parsedTarget.protocol === "https:" ? 443 : 80),
      path: `${parsedTarget.pathname}${parsedTarget.search}`,
      method,
      headers,
      agent,
    };

    const upstreamReq = requestFn(requestOptions);
    this.trackOwnedAgentRequest(agent, upstreamReq);
    this.inFlightUpstream.add(upstreamReq);

    const startedAt = performance.now();
    let finished = false;
    let headersReceived = false;
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    const operationLookup = target.timeoutKind === "operation";
    const defaultResponseTimeoutMs = operationLookup
      ? DEFAULT_OPERATION_TIMEOUT_MS
      : target.timeoutKind === "search" ? DEFAULT_SEARCH_HEADER_TIMEOUT_MS : DEFAULT_LLM_HEADER_TIMEOUT_MS;
    const headerTimeoutMs = target.timeoutKind === "image"
      ? this.upstreamImageTimeoutMs
      : this.upstreamResponseHeaderTimeoutMs ?? defaultResponseTimeoutMs;
    let timeoutMessage: string | undefined;
    const timeOut = (message: string): void => {
      timeoutMessage = message;
      upstreamReq.destroy(new Error(message));
    };
    const connectTimer = setTimeout(() => timeOut("Upstream connection timed out"), this.upstreamConnectTimeoutMs);
    connectTimer.unref();

    const clearTimers = (): void => {
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
    };

    const warnUpstream = (message: string, code?: string): void => {
      console.warn("[desktop-shell] Local AI proxy upstream failure", {
        pathname: target.pathname,
        elapsedMs: Math.round(performance.now() - startedAt),
        headersReceived,
        code,
        message,
      });
    };

    const cleanup = (): void => {
      if (finished) return;
      finished = true;
      clearTimers();
      this.inFlightUpstream.delete(upstreamReq);
    };

    const abortUpstream = (): void => {
      if (finished) return;
      cleanup();
      upstreamReq.destroy();
    };

    const onConnected = (): void => {
      if (upstreamReq.destroyed || finished || headersReceived) return;
      clearTimeout(connectTimer);
      responseTimer = setTimeout(() => {
        timeOut(headersReceived ? "Upstream response timed out" : "Upstream response headers timed out");
      }, headerTimeoutMs);
      responseTimer.unref();
    };
    upstreamReq.setTimeout(0);
    upstreamReq.once("socket", (socket: Socket) => {
      socket.setKeepAlive?.(true, 30_000);
      socket.setNoDelay?.(true);
      // A tunnel can hand off TLS after TCP connects but before the handshake completes.
      if (socket instanceof TLSSocket && (socket.connecting || !socket.getCipher())) {
        socket.once("secureConnect", onConnected);
      } else if (socket.connecting) {
        socket.once("connect", onConnected);
      } else {
        onConnected();
      }
    });

    // Abort upstream only if the local client drops before the response ends.
    // Note: in modern Node.js, `clientReq` emits "close" once the request body
    // is consumed, so premature disconnect is observed via `clientReq` "aborted"
    // and `clientRes` "close" while `!clientRes.writableEnded`.
    clientReq.on("aborted", abortUpstream);
    clientRes.on("close", () => {
      if (!clientRes.writableEnded) abortUpstream();
    });

    upstreamReq.on("response", (upstreamRes) => {
      headersReceived = true;
      // Operation lookups are bounded through the body. Streaming routes only time out headers.
      if (!operationLookup) clearTimers();

      if (clientRes.destroyed || clientRes.writableEnded) {
        upstreamRes.destroy();
        cleanup();
        return;
      }

      const responseHeaders = sanitizeResponseHeaders(upstreamRes.headers);
      clientRes.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      clientRes.flushHeaders();

      const onResponseClosed = (): void => {
        if (!finished && !upstreamRes.complete) {
          if (this.inFlightUpstream.has(upstreamReq)) {
            warnUpstream("Upstream response closed before the stream completed");
          }
          clientRes.destroy();
        }
        cleanup();
      };
      upstreamRes.on("end", cleanup);
      upstreamRes.on("close", onResponseClosed);
      upstreamRes.on("error", onResponseClosed);

      upstreamRes.pipe(clientRes);
    });

    upstreamReq.on("error", (error) => {
      const shouldWarn = this.inFlightUpstream.has(upstreamReq);
      const wasFinished = finished;
      cleanup();
      if (wasFinished || clientRes.destroyed) return;
      if (shouldWarn) {
        // Transport errors can include peer data. Use only fixed messages and system error codes.
        const err = error as NodeJS.ErrnoException;
        const code = typeof err.errno === "number"
          ? getSystemErrorMap().get(err.errno)?.[0]
          : typeof err.code === "string" && SYSTEM_ERROR_CODES.has(err.code)
            ? err.code
            : undefined;
        warnUpstream(timeoutMessage ?? "Upstream request failed", code);
      }
      writeJsonError(
        clientRes,
        502,
        "upstream_error",
        error.message || "Upstream AI gateway request failed",
      );
    });
    upstreamReq.once("close", () => {
      if (!headersReceived) cleanup();
    });

    if (method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD") {
      upstreamReq.end();
    } else {
      clientReq.pipe(upstreamReq);
    }
  }
}
