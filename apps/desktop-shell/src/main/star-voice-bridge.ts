import type { IncomingMessage } from "node:http";
import type { WebContents } from "electron";
import WebSocket from "ws";
import type {
  StarDesktopVoiceAPI,
  StarVoiceErrorCode,
  StarVoiceEvent,
  StarVoiceStartResult,
} from "../shared/types";
import { normalizeServerUrl } from "../shared/url-protocol";
import { createAiUpstreamAgent, defaultAiUpstreamCaCertPath } from "./ai-upstream-agent";
import type { LocalAiProxyUpstreamConfig } from "./local-ai-proxy";

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 8_000;
const MAX_AUDIO_BYTES = 16_000;
const MAX_ERROR_BODY_BYTES = 16_384;
const MAX_SERVER_FRAME_BYTES = 65_536;

const SERVER_ERROR_CODES: ReadonlySet<string> = new Set<StarVoiceErrorCode>([
  "unauthenticated", "policy_disabled", "ai_gateway_disabled", "asr_not_configured",
  "quota_exceeded", "too_many_sessions", "bad_request", "session_too_long",
  "idle_timeout", "upstream_unavailable", "upstream_error", "internal",
]);

type Failure = Extract<StarVoiceStartResult, { ok: false }>;
type StopResult = Awaited<ReturnType<StarDesktopVoiceAPI["stop"]>>;
type NavigationListener = (details: { isMainFrame: boolean }) => void;

type Subscribe = {
  (event: "did-start-navigation", listener: NavigationListener): void;
  (event: "destroyed", listener: () => void): void;
};

type VoiceSender = Pick<WebContents, "id" | "send" | "isDestroyed"> & {
  on: Subscribe;
  off: Subscribe;
};

interface VoiceSession {
  sender: VoiceSender;
  senderId: number;
  socket: WebSocket;
  id?: string;
  resolveStart: (result: StarVoiceStartResult) => void;
  startTimer: ReturnType<typeof setTimeout>;
  stop?: {
    promise: Promise<StopResult>;
    resolve: (result: StopResult) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  onNavigate: NavigationListener;
  onDestroyed: () => void;
}

function failure(code: StarVoiceErrorCode, message: string, retryable = false): Failure {
  return { ok: false, code, message, retryable };
}

const SIGNED_OUT = failure("signed_out", "BayClaw account is not signed in");
const NETWORK = failure("network", "BayClaw voice connection was interrupted", true);
const UNAUTHENTICATED = failure("unauthenticated", "BayClaw voice authentication failed");

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isServerErrorCode(code: unknown): code is StarVoiceErrorCode {
  return typeof code === "string" && SERVER_ERROR_CODES.has(code);
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export class StarVoiceBridge {
  private pat: string | null = null;
  private upstream: LocalAiProxyUpstreamConfig | null = null;
  private readonly sessions = new Map<number, VoiceSession>();

  setUpstreamConfig(config: LocalAiProxyUpstreamConfig | null): void {
    const serverUrl = config && normalizeServerUrl(config.serverUrl);
    this.upstream = serverUrl ? { ...config, serverUrl } : null;
  }

  setAuthToken(pat: string | null): void {
    const next = pat?.trim() || null;
    if (next === this.pat) return;
    this.pat = next;
    for (const session of this.sessions.values()) this.fail(session, SIGNED_OUT);
  }

  hasAuthToken(): boolean {
    return this.pat !== null;
  }

  hasActiveSession(): boolean {
    return this.sessions.size > 0;
  }

  async start(sender: VoiceSender, options?: unknown): Promise<StarVoiceStartResult> {
    const { pat, upstream } = this;
    if (!pat) return SIGNED_OUT;
    if (sender.isDestroyed()) return NETWORK;
    const senderId = sender.id;
    if (this.sessions.has(senderId)) {
      return failure("busy", "This page already has a voice session");
    }
    if (!upstream) return NETWORK;

    const target = new URL(`${upstream.serverUrl}/api/ai/v1/asr/stream`);
    let socket: WebSocket;
    let startMessage: string;
    try {
      const hotwords = options && typeof options === "object" && "hotwords" in options
        ? options.hotwords
        : undefined;
      startMessage = JSON.stringify({
        type: "start",
        format: "pcm_s16le",
        sampleRate: 16000,
        hotwords,
      });
      const agent = upstream.agent ?? createAiUpstreamAgent(target, {
        expectedHost: target.host,
        allowSelfSignedCert: upstream.allowSelfSignedCert === true,
        caCertPath: upstream.caCertPath === undefined ? defaultAiUpstreamCaCertPath() : upstream.caCertPath,
        keepAlive: false,
        createConnection: upstream.createConnection,
      });
      target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
      // The ws runtime supports closeTimeout before its bundled workspace types do.
      const socketOptions: WebSocket.ClientOptions & { closeTimeout: number } = {
        agent,
        headers: { Authorization: `Bearer ${pat}` },
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: MAX_SERVER_FRAME_BYTES,
        closeTimeout: 1_000,
      };
      socket = new WebSocket(target, socketOptions);
    } catch {
      return NETWORK;
    }

    return new Promise((resolveStart) => {
      const session: VoiceSession = {
        sender,
        senderId,
        socket,
        resolveStart,
        startTimer: setTimeout(() => this.fail(session, NETWORK), START_TIMEOUT_MS),
        onNavigate: (details) => {
          if (details.isMainFrame) this.cancelSession(session);
        },
        onDestroyed: () => this.cancelSession(session),
      };
      this.sessions.set(senderId, session);
      sender.on("did-start-navigation", session.onNavigate);
      sender.on("destroyed", session.onDestroyed);
      socket.on("open", () => this.send(session, startMessage));
      socket.on("message", (data, binary) => {
        if (!binary) this.onMessage(session, data.toString(), pat);
      });
      socket.on("unexpected-response", (_request, response) => {
        this.onRejectedUpgrade(session, response, pat);
      });
      socket.on("error", () => this.fail(session, NETWORK));
      socket.on("close", () => this.fail(session, NETWORK));
    });
  }

  sendAudio(sender: VoiceSender, id: string, pcm: unknown): void {
    const session = this.findReadySession(sender, id);
    if (!session || session.stop) return;
    if (!(pcm instanceof ArrayBuffer || pcm instanceof Uint8Array)) return;
    if (pcm.byteLength < 1 || pcm.byteLength > MAX_AUDIO_BYTES) return;
    this.send(session, pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm));
  }

  stop(sender: VoiceSender, id: string): Promise<StopResult> {
    const session = this.findReadySession(sender, id);
    if (!session) return Promise.resolve({ ok: false });
    if (session.stop) return session.stop.promise;

    let resolve!: (result: StopResult) => void;
    const promise = new Promise<StopResult>((done) => { resolve = done; });
    const timer = setTimeout(() => this.fail(session, NETWORK), STOP_TIMEOUT_MS);
    session.stop = { promise, resolve, timer };
    this.send(session, JSON.stringify({ type: "stop" }));
    return promise;
  }

  cancel(sender: VoiceSender, id: string): void {
    const session = this.findReadySession(sender, id);
    if (session) this.cancelSession(session);
  }

  /** Also release a connecting socket, before the renderer has a session ID. */
  cancelForSender(sender: VoiceSender): void {
    const session = this.sessions.get(sender.id);
    if (session?.sender === sender) this.cancelSession(session);
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (this.clearSession(session, NETWORK)) session.socket.terminate();
    }
    this.upstream = null;
    this.pat = null;
  }

  private findReadySession(sender: VoiceSender, id: string): VoiceSession | undefined {
    if (sender.isDestroyed()) return undefined;
    const session = this.sessions.get(sender.id);
    return session?.sender === sender && session.id !== undefined && session.id === id
      ? session
      : undefined;
  }

  private send(session: VoiceSession, data: string | Uint8Array): void {
    if (session.socket.readyState !== WebSocket.OPEN) return;
    session.socket.send(data, (error) => {
      if (error) this.fail(session, NETWORK);
    });
  }

  private clearSession(session: VoiceSession, result: Failure, stopped = false): boolean {
    const { sender, senderId } = session;
    if (this.sessions.get(senderId) !== session) return false;
    this.sessions.delete(senderId);
    sender.off("did-start-navigation", session.onNavigate);
    sender.off("destroyed", session.onDestroyed);
    clearTimeout(session.startTimer);
    if (!session.id) session.resolveStart(result);
    if (session.stop) {
      clearTimeout(session.stop.timer);
      session.stop.resolve({ ok: stopped });
    }
    return true;
  }

  private cancelSession(session: VoiceSession): void {
    if (!this.clearSession(session, NETWORK)) return;
    if (session.socket.readyState === WebSocket.OPEN) {
      this.send(session, JSON.stringify({ type: "cancel" }));
      session.socket.close(1000);
    } else {
      session.socket.terminate();
    }
  }

  private fail(session: VoiceSession, result: Failure): void {
    if (!this.clearSession(session, result)) return;
    session.socket.terminate();
    if (session.id) {
      this.emit(session, {
        sessionId: session.id, type: "error", code: result.code,
        message: result.message, retryable: result.retryable,
      });
    }
  }

  private emit({ sender }: VoiceSession, event: StarVoiceEvent): void {
    if (!sender.isDestroyed()) sender.send("star:voice-event", event);
  }

  private onMessage(session: VoiceSession, text: string, pat: string): void {
    if (this.sessions.get(session.senderId) !== session) return;
    const message = parseObject(text);
    if (!message) return;
    const { type, index, startMs, endMs, audioMs, maxSessionMs } = message;
    const sessionId = session.id;
    if (type === "error" && typeof message.message === "string" && typeof message.retryable === "boolean") {
      const result = failure(
        isServerErrorCode(message.code) ? message.code : "internal",
        message.message.replaceAll(pat, "[redacted]"),
        message.retryable,
      );
      if (this.clearSession(session, result)) {
        session.socket.close(1000);
        if (sessionId) {
          this.emit(session, {
            sessionId, type, code: result.code, message: result.message, retryable: result.retryable,
          });
        }
      }
      return;
    }
    if (!sessionId) {
      if (type === "ready" && typeof message.sessionId === "string" && message.sessionId &&
          isNonnegativeNumber(maxSessionMs) && maxSessionMs > 0) {
        session.id = message.sessionId;
        clearTimeout(session.startTimer);
        session.resolveStart({ ok: true, sessionId: session.id, maxSessionMs });
      }
      return;
    }

    if (type === "end" && isNonnegativeNumber(audioMs)) {
      if (this.clearSession(session, NETWORK, true)) {
        session.socket.close(1000);
        this.emit(session, { sessionId, type, audioMs });
      }
    } else if (isNonnegativeNumber(index) && Number.isInteger(index) && typeof message.text === "string") {
      if (type === "partial") {
        this.emit(session, { sessionId, type, index, text: message.text });
      } else if (type === "segment" && isNonnegativeNumber(startMs) && isNonnegativeNumber(endMs)) {
        this.emit(session, { sessionId, type, index, text: message.text, startMs, endMs });
      }
    }
  }

  private onRejectedUpgrade(session: VoiceSession, response: IncomingMessage, pat: string): void {
    const fallback = response.statusCode === 401 ? UNAUTHENTICATED : NETWORK;
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ERROR_BODY_BYTES) {
        this.fail(session, fallback);
      } else {
        chunks.push(chunk);
      }
    });
    response.on("end", () => {
      const error = parseObject(Buffer.concat(chunks).toString())?.error;
      if (error && typeof error === "object" && "code" in error && "message" in error &&
          isServerErrorCode(error.code) && typeof error.message === "string") {
        this.fail(session, failure(error.code, error.message.replaceAll(pat, "[redacted]"),
          error.code === "too_many_sessions"));
      } else {
        this.fail(session, fallback);
      }
    });
    response.on("error", () => this.fail(session, fallback));
    response.on("close", () => this.fail(session, fallback));
  }
}
