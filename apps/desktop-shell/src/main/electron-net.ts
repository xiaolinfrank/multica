import {
  shouldScopeInsecureTls,
  type ServerConfigResponse,
} from "./server-config";
import type {
  UpdateHttpRequestOptions,
  UpdateHttpResponse,
  UpdateResponseStream,
  UpdateResponseStreamHandlers,
  UpdateStreamOpenResult,
  UpdateStreamOpener,
  UpdateStreamRequestOptions,
} from "./updater";

/**
 * Chromium's network stack (via `electron.net`) reaches internal servers where
 * raw BSD sockets from the Electron main process can fail, most notably under
 * macOS Local Network Privacy and in corporate proxy/PAC environments.
 *
 * This module deliberately has no runtime `"electron"` import: `index.ts`
 * injects the real `net`/`session` objects, while tests inject mocks.
 */

/** Memory-only session that always performs standard TLS verification. */
const STRICT_PARTITION = "bayclaw-net-strict";
/** One memory-only session per TLS host that opted into self-signed trust. */
const INSECURE_PARTITION_PREFIX = "bayclaw-net-insecure:";

/** Mirrors Electron's `CertificateVerifyProcRequest` for the fields we read. */
export interface ElectronCertificateVerifyRequest {
  hostname: string;
}

/** Mirrors Electron's `Session.setCertificateVerifyProc` callback. */
export type ElectronCertificateVerifyProc = (
  request: ElectronCertificateVerifyRequest,
  callback: (verificationResult: number) => void,
) => void;

export type ElectronNetProxyMode =
  | "pac_script"
  | "direct"
  | "auto_detect"
  | "fixed_servers"
  | "system";

/** Narrow view of Electron's `Session` used by the transport. */
export interface ElectronNetSession {
  setCertificateVerifyProc(proc: ElectronCertificateVerifyProc): void;
  setProxy?(config: { mode?: ElectronNetProxyMode; pacScript?: string }): Promise<void>;
}

/** Proxy configuration resolved dynamically for all transport memory partitions. */
export type ElectronNetProxyConfig =
  | { mode: "pac_script"; pacScript: string }
  | { mode: "direct" }
  | null;

export interface CreateElectronNetTransportOptions {
  /** Supplies the active PAC or direct proxy setting for all memory partitions. */
  getProxyConfig?: () => ElectronNetProxyConfig;
}

/** Narrow view of Electron's `IncomingMessage` used by the transport. */
export interface ElectronNetIncomingMessage {
  statusCode: number;
  headers: Record<string, string | string[]>;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** Narrow view of Electron's `ClientRequest` used by the transport. */
export interface ElectronNetClientRequest {
  on(event: string, listener: (...args: any[]) => void): unknown;
  write?(chunk: string | Buffer): unknown;
  end(): void;
  abort(): void;
}

export interface ElectronNetRequestOptions<
  TSession extends ElectronNetSession = ElectronNetSession,
> {
  method: "GET" | "POST" | "DELETE";
  url: string;
  session: TSession;
  redirect: "manual" | "error";
  credentials: "omit";
  cache: "no-store";
  bypassCustomProtocolHandlers: boolean;
  headers?: Record<string, string>;
}

/** The injected subset of Electron's `net` and `session` modules. */
export interface ElectronNetApi<
  TSession extends ElectronNetSession = ElectronNetSession,
> {
  net: {
    request(
      options: ElectronNetRequestOptions<NoInfer<TSession>>,
    ): ElectronNetClientRequest;
  };
  session: {
    fromPartition(
      partition: string,
      options?: { cache?: boolean },
    ): TSession;
  };
}

export interface FetchServerConfigOptions {
  allowSelfSignedCert: boolean;
  expectedHost: string;
  timeoutMs?: number;
  maxBytes?: number;
}

/** Methods the authenticated JSON transport may use. */
export type RequestJsonMethod = "GET" | "POST" | "DELETE";

export interface RequestJsonOptions {
  method: RequestJsonMethod;
  headers?: Record<string, string>;
  body?: string;
  allowSelfSignedCert: boolean;
  expectedHost: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Auth-bearing requests never follow a redirect to another origin. */
  redirect?: "error";
  credentials?: "omit";
}

export interface RequestJsonResponse {
  status: number;
  body: string;
}

export interface ElectronNetTransport {
  fetchText: (
    targetUrl: string,
    options: UpdateHttpRequestOptions,
  ) => Promise<UpdateHttpResponse>;
  fetchServerConfig: (
    targetUrl: string,
    options: FetchServerConfigOptions,
  ) => Promise<ServerConfigResponse>;
  requestJson: (
    targetUrl: string,
    options: RequestJsonOptions,
  ) => Promise<RequestJsonResponse>;
  openUpdateStream: UpdateStreamOpener;
  /** Re-applies the latest proxy/PAC configuration across all transport partitions. */
  reapplyProxy: (extraInsecureHosts?: readonly string[]) => Promise<void>;
}

const DEFAULT_SERVER_CONFIG_TIMEOUT_MS = 3000;
const DEFAULT_SERVER_CONFIG_MAX_BYTES = 64 * 1024;
const DEFAULT_REQUEST_JSON_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_JSON_MAX_BYTES = 512 * 1024;

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308
  );
}

function normalizeHeaderValue(
  value: string | string[] | null | undefined,
): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? "";
  return "";
}

/** Trims, lowercases, and unwraps an IPv6 bracket literal. */
export function normalizeCertificateHostname(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
}

/** Extracts a certificate hostname from a `host[:port]` value. */
export function extractHostnameFromHost(host: string): string {
  try {
    return normalizeCertificateHostname(new URL(`https://${host}`).hostname);
  } catch {
    return "";
  }
}

type StreamEvent =
  | { kind: "data"; chunk: Buffer }
  | { kind: "end" }
  | { kind: "error"; error: Error };

/**
 * Creates a transport bound to the injected Electron `net`/`session` modules.
 *
 * Self-signed trust is isolated per hostname: the strict session never
 * installs a verify proc, and the insecure sessions exist only in memory. That
 * separation keeps Chromium's per-session verification cache from ever
 * reusing a trust decision after the opt-in is turned off or the server moves.
 */
export function createElectronNetTransport<
  TSession extends ElectronNetSession,
>(
  electronApi: ElectronNetApi<TSession>,
  transportOptions: CreateElectronNetTransportOptions = {},
): ElectronNetTransport {
  const insecurePartitions = new Set<string>();
  const managedSessions = new Map<string, TSession>();

  function applyProxyToSession(ses: TSession): Promise<void> {
    const proxyConfig = transportOptions.getProxyConfig?.() ?? null;
    if (!proxyConfig || typeof ses.setProxy !== "function") {
      return Promise.resolve();
    }
    return Promise.resolve(ses.setProxy(proxyConfig)).catch(() => undefined);
  }

  function ensureManagedSession(partition: string): TSession {
    const existing = managedSessions.get(partition);
    if (existing) return existing;
    const ses = electronApi.session.fromPartition(partition, { cache: false });
    managedSessions.set(partition, ses);
    void applyProxyToSession(ses);
    return ses;
  }

  function ensureInsecureSession(expectedHostname: string): TSession {
    const partition = `${INSECURE_PARTITION_PREFIX}${expectedHostname}`;
    const ses = ensureManagedSession(partition);
    if (!insecurePartitions.has(partition)) {
      insecurePartitions.add(partition);
      ses.setCertificateVerifyProc((request, callback) => {
        if (normalizeCertificateHostname(request.hostname) === expectedHostname) {
          callback(0);
          return;
        }
        callback(-3);
      });
    }
    return ses;
  }

  async function reapplyProxy(
    extraInsecureHosts: readonly string[] = [],
  ): Promise<void> {
    if (!managedSessions.has(STRICT_PARTITION)) {
      managedSessions.set(
        STRICT_PARTITION,
        electronApi.session.fromPartition(STRICT_PARTITION, { cache: false }),
      );
    }
    for (const host of extraInsecureHosts) {
      const hostname = extractHostnameFromHost(host);
      if (hostname) {
        ensureInsecureSession(hostname);
      }
    }

    const proxyConfig = transportOptions.getProxyConfig?.() ?? null;
    if (!proxyConfig) return;

    await Promise.all(
      [...managedSessions.values()].map((ses) =>
        typeof ses.setProxy === "function"
          ? Promise.resolve(ses.setProxy(proxyConfig)).catch(() => undefined)
          : Promise.resolve(),
      ),
    );
  }

  function selectSession(
    targetUrl: string,
    options: { allowSelfSignedCert: boolean; expectedHost: string },
  ): TSession {
    const expectedHostname = extractHostnameFromHost(options.expectedHost);
    const insecure =
      expectedHostname !== "" &&
      shouldScopeInsecureTls(
        targetUrl,
        options.expectedHost,
        options.allowSelfSignedCert,
      );

    if (!insecure) {
      return ensureManagedSession(STRICT_PARTITION);
    }

    return ensureInsecureSession(expectedHostname);
  }

  function createRequest(
    targetUrl: string,
    options: {
      allowSelfSignedCert: boolean;
      expectedHost: string;
      method?: ElectronNetRequestOptions["method"];
      headers?: Record<string, string>;
      redirect?: ElectronNetRequestOptions["redirect"];
    },
  ): ElectronNetClientRequest {
    const requestOptions: ElectronNetRequestOptions<TSession> = {
      method: options.method ?? "GET",
      url: targetUrl,
      session: selectSession(targetUrl, options),
      redirect: options.redirect ?? "manual",
      credentials: "omit",
      cache: "no-store",
      bypassCustomProtocolHandlers: true,
      ...(options.headers ? { headers: options.headers } : {}),
    };
    return electronApi.net.request(requestOptions);
  }

  function fetchText(
    targetUrl: string,
    options: UpdateHttpRequestOptions,
  ): Promise<UpdateHttpResponse> {
    return new Promise<UpdateHttpResponse>((resolve, reject) => {
      const request = createRequest(targetUrl, options);
      let settled = false;
      let responseEnded = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const clearTimer = (): void => {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
      };
      const succeed = (response: UpdateHttpResponse): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        resolve(response);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(error);
        request.abort();
      };
      const settleRedirect = (status: number, location: string): void => {
        succeed({ status, body: "", location });
        request.abort();
      };

      timer = setTimeout(() => {
        fail(new Error("Request timed out"));
      }, options.timeoutMs);

      request.on(
        "redirect",
        (
          statusCode: number,
          _method: string,
          redirectUrl: string,
          responseHeaders: Record<string, string | string[]>,
        ) => {
          if (settled) return;
          const location =
            (typeof redirectUrl === "string" ? redirectUrl.trim() : "") ||
            normalizeHeaderValue(responseHeaders?.location);
          settleRedirect(statusCode, location);
        },
      );

      request.on("response", (response: ElectronNetIncomingMessage) => {
        if (settled) return;
        const status = response.statusCode ?? 0;
        if (isRedirectStatus(status)) {
          const location = normalizeHeaderValue(response.headers?.location);
          settleRedirect(status, location);
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;

        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > options.maxBytes) {
            fail(new Error("Response exceeds the maximum size"));
            return;
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          responseEnded = true;
          succeed({
            status,
            body: Buffer.concat(chunks).toString("utf8"),
            location: normalizeHeaderValue(response.headers?.location) || undefined,
          });
        });
        response.on("error", (error: Error) => fail(error));
        response.on("aborted", () => {
          if (!responseEnded) {
            fail(new Error("Connection closed before response completed"));
          }
        });
        response.on("close", () => {
          if (!responseEnded) {
            fail(new Error("Connection closed before response completed"));
          }
        });
      });

      // Electron's ClientRequest extends Node's Writable with autoDestroy, so
      // `request` emits "close" right after `request.end()` finishes the upload
      // side — before any response arrives. Response-side truncation is caught
      // by `request` "error"/"abort" and `response` "error"/"aborted"/"close".
      request.on("error", (error: Error) => fail(error));
      request.on("abort", () =>
        fail(new Error("Connection closed before response completed")),
      );

      request.end();
    });
  }

  async function fetchServerConfig(
    targetUrl: string,
    options: FetchServerConfigOptions,
  ): Promise<ServerConfigResponse> {
    const response = await fetchText(targetUrl, {
      maxBytes: options.maxBytes ?? DEFAULT_SERVER_CONFIG_MAX_BYTES,
      timeoutMs: options.timeoutMs ?? DEFAULT_SERVER_CONFIG_TIMEOUT_MS,
      allowSelfSignedCert: options.allowSelfSignedCert,
      expectedHost: options.expectedHost,
    });
    return { status: response.status, body: response.body };
  }

  /**
   * One request with an explicit method, headers, and JSON body. Redirects are
   * refused rather than followed because these requests carry the browser
   * session cookie and CSRF token; a 3xx is reported as an error.
   */
  function requestJson(
    targetUrl: string,
    options: RequestJsonOptions,
  ): Promise<RequestJsonResponse> {
    return new Promise<RequestJsonResponse>((resolve, reject) => {
      const request = createRequest(targetUrl, {
        allowSelfSignedCert: options.allowSelfSignedCert,
        expectedHost: options.expectedHost,
        method: options.method,
        ...(options.headers ? { headers: options.headers } : {}),
        redirect: "error",
      });
      const maxBytes = options.maxBytes ?? DEFAULT_REQUEST_JSON_MAX_BYTES;
      const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_JSON_TIMEOUT_MS;
      let settled = false;
      let responseEnded = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const clearTimer = (): void => {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
      };
      const succeed = (response: RequestJsonResponse): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        resolve(response);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(error);
        try {
          request.abort();
        } catch {
          // Already aborted.
        }
      };

      timer = setTimeout(() => {
        fail(new Error("Request timed out"));
      }, timeoutMs);

      request.on("redirect", () => {
        fail(new Error("Unexpected redirect"));
      });

      request.on("response", (response: ElectronNetIncomingMessage) => {
        if (settled) return;
        const status = response.statusCode ?? 0;
        if (isRedirectStatus(status)) {
          fail(new Error("Unexpected redirect"));
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;

        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            fail(new Error("Response exceeds the maximum size"));
            return;
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          responseEnded = true;
          succeed({ status, body: Buffer.concat(chunks).toString("utf8") });
        });
        response.on("error", (error: Error) => fail(error));
        response.on("aborted", () => {
          if (!responseEnded) {
            fail(new Error("Connection closed before response completed"));
          }
        });
        response.on("close", () => {
          if (!responseEnded) {
            fail(new Error("Connection closed before response completed"));
          }
        });
      });

      request.on("error", (error: Error) => fail(error));
      request.on("abort", () =>
        fail(new Error("Connection closed before response completed")),
      );

      if (options.body !== undefined) request.write?.(options.body);
      request.end();
    });
  }

  function openUpdateStream(
    targetUrl: string,
    options: UpdateStreamRequestOptions,
  ): Promise<UpdateStreamOpenResult> {
    return new Promise<UpdateStreamOpenResult>((resolve, reject) => {
      const request = createRequest(targetUrl, options);

      let openSettled = false;
      let closed = false;
      let destroyed = false;
      let ended = false;
      let handlers: UpdateResponseStreamHandlers | null = null;
      const early: StreamEvent[] = [];
      let inactivity: ReturnType<typeof setTimeout> | null = null;

      const clearInactivity = (): void => {
        if (inactivity === null) return;
        clearTimeout(inactivity);
        inactivity = null;
      };
      const armInactivity = (): void => {
        clearInactivity();
        inactivity = setTimeout(() => {
          inactivity = null;
          if (!openSettled) {
            failOpen(new Error("Download timed out"));
            return;
          }
          if (closed) return;
          // Emit before aborting so a synchronous "close" cannot win the race
          // and report a generic connection error instead of the timeout.
          emitError(new Error("Download timed out"));
          request.abort();
        }, options.timeoutMs);
      };

      const dispatch = (event: StreamEvent): void => {
        if (!handlers || destroyed) return;
        if (event.kind === "data") handlers.onData(event.chunk);
        else if (event.kind === "end") handlers.onEnd();
        else handlers.onError(event.error);
      };
      const emitData = (chunk: Buffer): void => {
        if (closed) return;
        armInactivity();
        const normalized = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const event: StreamEvent = { kind: "data", chunk: normalized };
        if (handlers) dispatch(event);
        else early.push(event);
      };
      const emitEnd = (): void => {
        if (closed) return;
        closed = true;
        clearInactivity();
        const event: StreamEvent = { kind: "end" };
        if (handlers) dispatch(event);
        else early.push(event);
      };
      const emitError = (error: Error): void => {
        if (closed) return;
        closed = true;
        clearInactivity();
        const event: StreamEvent = { kind: "error", error };
        if (handlers) dispatch(event);
        else early.push(event);
      };

      const headers: Record<string, string | string[] | undefined> = {};
      let activeResponse:
        | (ElectronNetIncomingMessage & {
            pause?: () => void;
            resume?: () => void;
          })
        | null = null;

      const stream: UpdateResponseStream = {
        headers,
        start(nextHandlers) {
          if (handlers || destroyed) return;
          handlers = nextHandlers;
          for (const event of early.splice(0)) {
            if (destroyed) break;
            dispatch(event);
          }
          if (!closed && !destroyed) armInactivity();
        },
        destroy() {
          if (destroyed) return;
          destroyed = true;
          closed = true;
          early.length = 0;
          clearInactivity();
          request.abort();
        },
        pause() {
          activeResponse?.pause?.();
        },
        resume() {
          activeResponse?.resume?.();
        },
      };

      const failOpen = (error: Error): void => {
        if (openSettled) return;
        openSettled = true;
        closed = true;
        clearInactivity();
        reject(error);
        request.abort();
      };
      const resolveRedirect = (location: string): void => {
        if (openSettled) return;
        openSettled = true;
        closed = true;
        clearInactivity();
        resolve({ redirect: location });
        request.abort();
      };
      const resolveStream = (): void => {
        if (openSettled) return;
        openSettled = true;
        resolve({ stream });
      };

      request.on(
        "redirect",
        (
          statusCode: number,
          _method: string,
          redirectUrl: string,
          responseHeaders: Record<string, string | string[]>,
        ) => {
          if (openSettled) return;
          const location =
            (typeof redirectUrl === "string" ? redirectUrl.trim() : "") ||
            normalizeHeaderValue(responseHeaders?.location);
          if (location) resolveRedirect(location);
          else failOpen(new Error(`HTTP ${statusCode}`));
        },
      );

      request.on("response", (response: ElectronNetIncomingMessage) => {
        if (openSettled) return;
        const status = response.statusCode ?? 0;
        if (isRedirectStatus(status)) {
          const location = normalizeHeaderValue(response.headers?.location);
          if (location) resolveRedirect(location);
          else failOpen(new Error(`HTTP ${status}`));
          return;
        }
        if (status < 200 || status >= 300) {
          failOpen(new Error(`HTTP ${status}`));
          return;
        }

        activeResponse = response;
        Object.assign(headers, response.headers ?? {});
        response.on("data", (chunk: Buffer) => emitData(chunk));
        response.on("end", () => {
          ended = true;
          emitEnd();
        });
        response.on("error", (error: Error) => emitError(error));
        response.on("aborted", () => {
          if (!ended) {
            emitError(
              new Error("Download connection closed before transfer completed"),
            );
          }
        });
        response.on("close", () => {
          if (!ended) {
            emitError(
              new Error("Download connection closed before transfer completed"),
            );
          }
        });
        armInactivity();
        resolveStream();
      });

      // Do not listen to `request` "close": in Electron's Writable-backed
      // ClientRequest, `request` emits "close" immediately after `request.end()`,
      // before the response arrives. Truncation is surfaced via `request`
      // "error"/"abort" and `response` "error"/"aborted"/"close".
      request.on("error", (error: Error) => {
        if (!openSettled) failOpen(error);
        else emitError(error);
      });
      request.on("abort", () => {
        if (ended || closed) return;
        const error = new Error(
          "Download connection closed before transfer completed",
        );
        if (!openSettled) failOpen(error);
        else emitError(error);
      });

      armInactivity();
      request.end();
    });
  }

  return {
    fetchText,
    fetchServerConfig,
    requestJson,
    openUpdateStream,
    reapplyProxy,
  };
}
