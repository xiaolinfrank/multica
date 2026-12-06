import { spawn, type ChildProcess } from "node:child_process";
import type {
  PtyAttachRequest,
  PtyAttachResult,
  PtyClosedEvent,
  PtyDataEvent,
} from "../shared/types";

export const HERDR_FRAME_HEADER_BYTES = 9;
export const HERDR_FRAME_MAX_LEN = 16 * 1024 * 1024;
export const HERDR_PTY_MAX_WRITE_BYTES = 65_536;
export const HERDR_PTY_DEFAULT_RPC_TIMEOUT_MS = 10_000;
export const HERDR_PTY_MIN_COLS = 20;
export const HERDR_PTY_MAX_COLS = 500;
export const HERDR_PTY_MIN_ROWS = 5;
export const HERDR_PTY_MAX_ROWS = 200;
export const HERDR_PTY_MIN_HISTORY = 0;
export const HERDR_PTY_MAX_HISTORY = 5_000;

const MAX_HANDSHAKE_LINE_BYTES = 1024 * 1024;
const MAX_EARLY_FRAMES_PER_CHANNEL = 512;
const MAX_EARLY_BYTES_PER_CHANNEL = 4 * 1024 * 1024;
const HERDR_ADDRESS_RE = /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)?$/;

export const HerdrFrameKind = {
  DATA: 0,
  CREDIT: 1,
  CLOSE: 2,
  RESIZE: 3,
  FOCUS: 4,
  FACTS: 5,
  AUTOMATIC_INPUT: 6,
  SIZE_CONTROL: 7,
} as const;

export type HerdrFrameKindValue =
  (typeof HerdrFrameKind)[keyof typeof HerdrFrameKind];

export interface HerdrFrame {
  channel: number;
  kind: number;
  payload: Buffer;
}

export class HerdrPtyRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "HerdrPtyRpcError";
    this.code = code;
    this.data = data;
  }
}

export function isValidHerdrAddress(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 256) return false;
  if (value.includes("..")) return false;
  return HERDR_ADDRESS_RE.test(value);
}

export function clampPtyCols(cols: number): number {
  if (typeof cols !== "number" || !Number.isFinite(cols)) return 80;
  return Math.max(HERDR_PTY_MIN_COLS, Math.min(HERDR_PTY_MAX_COLS, Math.floor(cols)));
}

export function clampPtyRows(rows: number): number {
  if (typeof rows !== "number" || !Number.isFinite(rows)) return 24;
  return Math.max(HERDR_PTY_MIN_ROWS, Math.min(HERDR_PTY_MAX_ROWS, Math.floor(rows)));
}

export function clampPtyHistory(history: number): number {
  if (typeof history !== "number" || !Number.isFinite(history)) return 0;
  return Math.max(
    HERDR_PTY_MIN_HISTORY,
    Math.min(HERDR_PTY_MAX_HISTORY, Math.floor(history)),
  );
}

/** Encodes one framed binary packet matching `herdr-core` `wire.rs` (9-byte LE header + payload). */
export function encodeHerdrFrame(
  channel: number,
  kind: number,
  payload?: Uint8Array | Buffer,
): Buffer {
  if (!Number.isInteger(channel) || channel < 0 || channel > 0xffff_ffff) {
    throw new RangeError(`Invalid frame channel: ${String(channel)}`);
  }
  if (!Number.isInteger(kind) || kind < 0 || kind > 0xff) {
    throw new RangeError(`Invalid frame kind: ${String(kind)}`);
  }
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (body.length > HERDR_FRAME_MAX_LEN) {
    throw new RangeError(
      `Frame payload length ${body.length} exceeds maximum ${HERDR_FRAME_MAX_LEN}`,
    );
  }
  const frame = Buffer.allocUnsafe(HERDR_FRAME_HEADER_BYTES + body.length);
  frame.writeUInt32LE(channel, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32LE(body.length, 5);
  if (body.length > 0) {
    body.copy(frame, HERDR_FRAME_HEADER_BYTES);
  }
  return frame;
}

/** Stateful streaming decoder for `hc connect` framed binary wire chunks. */
export class HerdrFrameDecoder {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array | Buffer): HerdrFrame[] {
    if (chunk.byteLength === 0) return [];
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.pending =
      this.pending.length === 0 ? Buffer.from(buf) : Buffer.concat([this.pending, buf]);

    const frames: HerdrFrame[] = [];
    let offset = 0;

    while (this.pending.length - offset >= HERDR_FRAME_HEADER_BYTES) {
      const channel = this.pending.readUInt32LE(offset);
      const kind = this.pending.readUInt8(offset + 4);
      const len = this.pending.readUInt32LE(offset + 5);

      if (len > HERDR_FRAME_MAX_LEN) {
        this.pending = Buffer.alloc(0);
        throw new Error(
          `Herdr frame length ${len} exceeds maximum ${HERDR_FRAME_MAX_LEN} bytes`,
        );
      }

      const total = HERDR_FRAME_HEADER_BYTES + len;
      if (this.pending.length - offset < total) {
        break;
      }

      const payload = Buffer.from(
        this.pending.subarray(offset + HERDR_FRAME_HEADER_BYTES, offset + total),
      );
      frames.push({ channel, kind, payload });
      offset += total;
    }

    if (offset > 0) {
      this.pending =
        offset >= this.pending.length
          ? Buffer.alloc(0)
          : Buffer.from(this.pending.subarray(offset));
    }

    return frames;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
  }
}

export interface HerdrPtyClientOptions {
  hcBinary: string | null;
  spawnProcess?: typeof spawn;
  rpcTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  onData?: (event: PtyDataEvent) => void;
  onClosed?: (event: PtyClosedEvent) => void;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PtySessionEntry {
  sessionId: string;
  channel: number;
  terminal: string;
  ownerKey: string;
}

interface EarlyFrameBucket {
  frames: HerdrFrame[];
  bytes: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseCloseReason(payload: Buffer): string | undefined {
  if (payload.length === 0) return undefined;
  const text = payload.toString("utf8").trim();
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
    const record = asRecord(parsed);
    if (typeof record?.reason === "string" && record.reason.trim()) {
      return record.reason.trim();
    }
    if (typeof record?.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
  } catch {
    // Plain text close reason.
  }
  return text;
}

/**
 * Framed binary `hc connect` client supporting channel-0 JSON-RPC and
 * multiplexed bidirectional PTY attach streams with CREDIT flow control.
 */
export class HerdrPtyClient {
  private hcBinary: string | null;
  private readonly spawnProcess: typeof spawn;
  private readonly rpcTimeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  private child: ChildProcess | null = null;
  private connected = false;
  private disposed = false;
  private connectPromise: Promise<void> | null = null;
  private decoder = new HerdrFrameDecoder();
  private nextRpcId = 2;
  private sessionSeq = 0;
  private pendingAttachCount = 0;

  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly sessionsByChannel = new Map<number, PtySessionEntry>();
  private readonly sessionsById = new Map<string, PtySessionEntry>();
  private readonly earlyFramesByChannel = new Map<number, EarlyFrameBucket>();
  private readonly dataListeners = new Set<(event: PtyDataEvent) => void>();
  private readonly closedListeners = new Set<(event: PtyClosedEvent) => void>();

  constructor(options: HerdrPtyClientOptions) {
    this.hcBinary = options.hcBinary;
    this.spawnProcess = options.spawnProcess ?? spawn;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? HERDR_PTY_DEFAULT_RPC_TIMEOUT_MS;
    this.env = options.env;
    if (options.onData) this.dataListeners.add(options.onData);
    if (options.onClosed) this.closedListeners.add(options.onClosed);
  }

  setHcBinary(hcBinary: string | null): void {
    this.hcBinary = hcBinary;
  }

  getHcBinary(): string | null {
    return this.hcBinary;
  }

  isConnected(): boolean {
    return this.connected && this.child !== null;
  }

  getActiveSessionCount(): number {
    return this.sessionsById.size;
  }

  onData(listener: (event: PtyDataEvent) => void): () => void {
    this.dataListeners.add(listener);
    return () => {
      this.dataListeners.delete(listener);
    };
  }

  onClosed(listener: (event: PtyClosedEvent) => void): () => void {
    this.closedListeners.add(listener);
    return () => {
      this.closedListeners.delete(listener);
    };
  }

  async ensureConnected(): Promise<void> {
    if (this.disposed) {
      throw new Error("HerdrPtyClient has been disposed.");
    }
    if (this.connected && this.child) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (!this.hcBinary) {
      throw new Error("hc binary is not available.");
    }

    const hcBinary = this.hcBinary;
    this.connectPromise = this.openConnection(hcBinary).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private openConnection(hcBinary: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const child = this.spawnProcess(hcBinary, ["connect"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(this.env ? { env: this.env } : {}),
      });

      if (!child.stdin || !child.stdout) {
        this.killChildSafely(child);
        reject(new Error("hc connect did not expose piped stdio."));
        return;
      }

      this.child = child;
      this.connected = false;
      this.decoder.reset();
      this.nextRpcId = 2;

      // Drain stderr so the OS pipe buffer never stalls hc.
      child.stderr?.on("data", () => undefined);

      let handshakeDone = false;
      let handshakeBuffer: Buffer = Buffer.alloc(0);

      const failHandshake = (error: Error): void => {
        if (handshakeDone) return;
        handshakeDone = true;
        clearTimeout(handshakeTimer);
        if (this.child === child) {
          this.cleanupConnection(child, error.message, false);
        } else {
          this.killChildSafely(child);
        }
        reject(error);
      };

      const handshakeTimer = setTimeout(() => {
        failHandshake(new Error("Timed out waiting for hc framed hello handshake."));
      }, this.rpcTimeoutMs);

      child.stdout.on("data", (rawChunk: Buffer | string) => {
        if (this.child !== child) return;
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk, "utf8");
        if (chunk.length === 0) return;

        if (!handshakeDone) {
          handshakeBuffer =
            handshakeBuffer.length === 0
              ? Buffer.from(chunk)
              : Buffer.concat([handshakeBuffer, chunk]);

          const newlineIndex = handshakeBuffer.indexOf(0x0a);
          if (newlineIndex === -1) {
            if (handshakeBuffer.length > MAX_HANDSHAKE_LINE_BYTES) {
              failHandshake(new Error("hc framed hello response exceeded maximum line size."));
            }
            return;
          }

          const line = handshakeBuffer.subarray(0, newlineIndex).toString("utf8").trim();
          const remainder =
            newlineIndex + 1 < handshakeBuffer.length
              ? Buffer.from(handshakeBuffer.subarray(newlineIndex + 1))
              : Buffer.alloc(0);
          handshakeBuffer = Buffer.alloc(0);

          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch (error) {
            failHandshake(
              new Error(
                `Invalid JSON in hc hello response: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
            return;
          }

          const record = asRecord(parsed);
          const rpcError = asRecord(record?.error);
          if (rpcError) {
            failHandshake(
              new HerdrPtyRpcError(
                typeof rpcError.message === "string"
                  ? rpcError.message
                  : "hc hello handshake failed.",
                typeof rpcError.code === "number" ? rpcError.code : undefined,
                rpcError.data,
              ),
            );
            return;
          }

          const result = asRecord(record?.result);
          if (result?.framed !== true) {
            failHandshake(new Error("hc connect did not confirm framed binary mode."));
            return;
          }

          handshakeDone = true;
          clearTimeout(handshakeTimer);
          this.connected = true;
          resolve();

          if (remainder.length > 0) {
            this.processFramedChunk(child, remainder);
          }
          return;
        }

        this.processFramedChunk(child, chunk);
      });

      child.on("error", (error: Error) => {
        if (!handshakeDone) {
          failHandshake(error);
          return;
        }
        if (this.child === child) {
          this.cleanupConnection(child, `hc connect error: ${error.message}`, true);
        }
      });

      child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
        const reason =
          signal !== null
            ? `hc connect exited with signal ${signal}`
            : code !== null
              ? `hc connect exited with code ${code}`
              : "hc connect disconnected";
        if (!handshakeDone) {
          failHandshake(new Error(reason));
          return;
        }
        if (this.child === child) {
          this.cleanupConnection(child, reason, true);
        }
      });

      try {
        const helloLine = `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "hello",
          params: { framed: true, generation: 1 },
        })}\n`;
        child.stdin.write(helloLine);
      } catch (error) {
        failHandshake(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  private processFramedChunk(child: ChildProcess, chunk: Buffer): void {
    let frames: HerdrFrame[];
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.cleanupConnection(child, reason, true);
      return;
    }

    for (const frame of frames) {
      if (this.child !== child) return;
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: HerdrFrame): void {
    if (frame.channel === 0) {
      this.handleControlFrame(frame);
      return;
    }

    const session = this.sessionsByChannel.get(frame.channel);
    if (session) {
      this.handleStreamFrame(session, frame);
      return;
    }

    if (this.pendingAttachCount > 0) {
      let bucket = this.earlyFramesByChannel.get(frame.channel);
      if (!bucket) {
        bucket = { frames: [], bytes: 0 };
        this.earlyFramesByChannel.set(frame.channel, bucket);
      }
      if (
        bucket.frames.length < MAX_EARLY_FRAMES_PER_CHANNEL &&
        bucket.bytes + frame.payload.length <= MAX_EARLY_BYTES_PER_CHANNEL
      ) {
        bucket.frames.push(frame);
        bucket.bytes += frame.payload.length;
      }
    }
  }

  private handleControlFrame(frame: HerdrFrame): void {
    if (frame.kind !== HerdrFrameKind.DATA) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.payload.toString("utf8"));
    } catch {
      return;
    }

    const record = asRecord(parsed);
    if (!record || typeof record.id !== "number") return;
    const pending = this.pendingRpcs.get(record.id);
    if (!pending) return;

    this.pendingRpcs.delete(record.id);
    clearTimeout(pending.timer);

    const rpcError = asRecord(record.error);
    if (rpcError) {
      pending.reject(
        new HerdrPtyRpcError(
          typeof rpcError.message === "string" ? rpcError.message : "RPC error",
          typeof rpcError.code === "number" ? rpcError.code : undefined,
          rpcError.data,
        ),
      );
      return;
    }

    pending.resolve(record.result);
  }

  private handleStreamFrame(session: PtySessionEntry, frame: HerdrFrame): void {
    if (frame.kind === HerdrFrameKind.DATA) {
      if (frame.payload.length > 0) {
        this.sendCredit(session.channel, frame.payload.length);
      }
      const event: PtyDataEvent = {
        sessionId: session.sessionId,
        data: Uint8Array.from(frame.payload),
      };
      this.emitData(event);
      return;
    }

    if (frame.kind === HerdrFrameKind.CLOSE) {
      const reason = parseCloseReason(frame.payload);
      this.sessionsByChannel.delete(session.channel);
      this.sessionsById.delete(session.sessionId);
      this.emitClosed({
        sessionId: session.sessionId,
        ...(reason !== undefined ? { reason } : {}),
      });
    }
  }

  private sendCredit(channel: number, bytesConsumed: number): void {
    if (bytesConsumed <= 0) return;
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32LE(bytesConsumed >>> 0, 0);
    this.writeRawFrame(channel, HerdrFrameKind.CREDIT, payload);
  }

  private writeRawFrame(
    channel: number,
    kind: number,
    payload?: Uint8Array | Buffer,
  ): boolean {
    if (!this.connected || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return false;
    }
    try {
      const encoded = encodeHerdrFrame(channel, kind, payload);
      this.child.stdin.write(encoded);
      return true;
    } catch {
      return false;
    }
  }

  private emitData(event: PtyDataEvent): void {
    for (const listener of this.dataListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from frame dispatch.
      }
    }
  }

  private emitClosed(event: PtyClosedEvent): void {
    for (const listener of this.closedListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from cleanup.
      }
    }
  }

  private killChildSafely(child: ChildProcess): void {
    try {
      child.kill("SIGTERM");
    } catch {
      // Child may have already exited.
    }
  }

  private cleanupConnection(
    child: ChildProcess,
    reason: string,
    emitSessionCloses: boolean,
  ): void {
    if (this.child === child) {
      this.child = null;
    }
    this.connected = false;
    this.decoder.reset();
    this.killChildSafely(child);

    const pending = [...this.pendingRpcs.values()];
    this.pendingRpcs.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }

    const sessions = [...this.sessionsById.values()];
    this.sessionsById.clear();
    this.sessionsByChannel.clear();
    this.earlyFramesByChannel.clear();

    if (emitSessionCloses) {
      for (const session of sessions) {
        this.emitClosed({ sessionId: session.sessionId, reason });
      }
    }
  }

  async callRpc<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.connected || !this.child) {
      await this.ensureConnected();
    }
    if (!this.connected || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error("hc framed connection is not active.");
    }

    const id = this.nextRpcId++;
    const effectiveTimeout = timeoutMs ?? this.rpcTimeoutMs;
    const payload = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: params ?? {},
      }),
      "utf8",
    );

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`hc RPC "${method}" timed out after ${effectiveTimeout}ms.`));
      }, effectiveTimeout);

      this.pendingRpcs.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      if (!this.writeRawFrame(0, HerdrFrameKind.DATA, payload)) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(new Error(`Failed to write hc RPC "${method}" frame.`));
      }
    });
  }

  async attach(req: PtyAttachRequest, ownerKey: string): Promise<PtyAttachResult> {
    if (!isValidHerdrAddress(req.terminal)) {
      return { ok: false, error: "Invalid terminal address." };
    }
    if (typeof ownerKey !== "string" || !ownerKey.trim()) {
      return { ok: false, error: "Invalid PTY owner key." };
    }

    const cols = clampPtyCols(req.cols);
    const rows = clampPtyRows(req.rows);
    const history =
      req.history !== undefined ? clampPtyHistory(req.history) : undefined;

    this.pendingAttachCount += 1;
    try {
      const result = await this.callRpc<Record<string, unknown>>("terminal.attach", {
        terminal: req.terminal,
        cols,
        rows,
        ...(history !== undefined ? { history } : {}),
        ...(req.observe !== undefined ? { observe: Boolean(req.observe) } : {}),
      });

      const record = asRecord(result);
      const channel = record?.channel;
      if (typeof channel !== "number" || !Number.isInteger(channel) || channel <= 0) {
        return { ok: false, error: "terminal.attach did not return a valid stream channel." };
      }

      const terminalMeta = asRecord(record?.terminal);
      const resolvedCols =
        typeof terminalMeta?.cols === "number"
          ? clampPtyCols(terminalMeta.cols)
          : typeof record?.cols === "number"
            ? clampPtyCols(record.cols)
            : cols;
      const resolvedRows =
        typeof terminalMeta?.rows === "number"
          ? clampPtyRows(terminalMeta.rows)
          : typeof record?.rows === "number"
            ? clampPtyRows(record.rows)
            : rows;

      const sessionId = `pty-${++this.sessionSeq}-${channel}`;
      const session: PtySessionEntry = {
        sessionId,
        channel,
        terminal: req.terminal,
        ownerKey,
      };
      this.sessionsByChannel.set(channel, session);
      this.sessionsById.set(sessionId, session);

      // Flush any early stream frames emitted by herdr-core right around the RPC reply.
      const buffered = this.earlyFramesByChannel.get(channel);
      if (buffered) {
        this.earlyFramesByChannel.delete(channel);
        for (const frame of buffered.frames) {
          if (!this.sessionsById.has(sessionId)) break;
          this.handleStreamFrame(session, frame);
        }
      }

      return {
        ok: true,
        sessionId,
        cols: resolvedCols,
        rows: resolvedRows,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.pendingAttachCount = Math.max(0, this.pendingAttachCount - 1);
      if (this.pendingAttachCount === 0 && this.earlyFramesByChannel.size > 0) {
        this.earlyFramesByChannel.clear();
      }
    }
  }

  write(sessionId: string, data: Uint8Array | string): boolean {
    const session = this.sessionsById.get(sessionId);
    if (!session) return false;
    const buf =
      typeof data === "string"
        ? Buffer.from(data, "utf8")
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (buf.length > HERDR_PTY_MAX_WRITE_BYTES) {
      return false;
    }
    if (buf.length === 0) return true;
    return this.writeRawFrame(session.channel, HerdrFrameKind.DATA, buf);
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    const session = this.sessionsById.get(sessionId);
    if (!session) return false;
    const clampedCols = clampPtyCols(cols);
    const clampedRows = clampPtyRows(rows);
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt16LE(clampedCols, 0);
    payload.writeUInt16LE(clampedRows, 2);
    return this.writeRawFrame(session.channel, HerdrFrameKind.RESIZE, payload);
  }

  setFocus(sessionId: string, focused: boolean): boolean {
    const session = this.sessionsById.get(sessionId);
    if (!session) return false;
    const payload = Buffer.from([focused ? 1 : 0]);
    return this.writeRawFrame(session.channel, HerdrFrameKind.FOCUS, payload);
  }

  async detach(sessionId: string): Promise<void> {
    const session = this.sessionsById.get(sessionId);
    if (!session) return;
    this.sessionsById.delete(sessionId);
    this.sessionsByChannel.delete(session.channel);
    this.writeRawFrame(session.channel, HerdrFrameKind.CLOSE);
  }

  async detachAllForOwner(ownerKey: string): Promise<void> {
    const matching: string[] = [];
    for (const session of this.sessionsById.values()) {
      if (session.ownerKey === ownerKey) {
        matching.push(session.sessionId);
      }
    }
    for (const sessionId of matching) {
      await this.detach(sessionId);
    }
  }

  dispose(): void {
    this.disposed = true;
    const child = this.child;
    if (child) {
      for (const session of this.sessionsById.values()) {
        this.writeRawFrame(session.channel, HerdrFrameKind.CLOSE);
      }
      this.cleanupConnection(child, "HerdrPtyClient disposed.", false);
    } else {
      const pending = [...this.pendingRpcs.values()];
      this.pendingRpcs.clear();
      for (const entry of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("HerdrPtyClient disposed."));
      }
      this.sessionsById.clear();
      this.sessionsByChannel.clear();
      this.earlyFramesByChannel.clear();
    }
    this.dataListeners.clear();
    this.closedListeners.clear();
  }
}
