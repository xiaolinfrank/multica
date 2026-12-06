// @vitest-environment node
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  HERDR_FRAME_HEADER_BYTES,
  HERDR_FRAME_MAX_LEN,
  HERDR_PTY_MAX_WRITE_BYTES,
  HerdrFrameDecoder,
  HerdrFrameKind,
  HerdrPtyClient,
  HerdrPtyRpcError,
  encodeHerdrFrame,
  isValidHerdrAddress,
} from "./herdr-pty-client";
import type { PtyClosedEvent, PtyDataEvent } from "../shared/types";

class FakePtyProcess extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdinWrites: Buffer[] = [];
  killed = false;
  killSignal: NodeJS.Signals | number | undefined;

  private readonly onStdinChunk?: (chunk: Buffer, proc: FakePtyProcess) => void;

  readonly stdin = {
    destroyed: false,
    write: (data: string | Buffer | Uint8Array): boolean => {
      const buf =
        typeof data === "string"
          ? Buffer.from(data, "utf8")
          : Buffer.isBuffer(data)
            ? Buffer.from(data)
            : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      this.stdinWrites.push(buf);
      this.onStdinChunk?.(buf, this);
      return true;
    },
    end: (): void => {
      this.stdin.destroyed = true;
    },
  };

  constructor(onStdinChunk?: (chunk: Buffer, proc: FakePtyProcess) => void) {
    super();
    this.onStdinChunk = onStdinChunk;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignal = signal;
    this.stdin.destroyed = true;
    return true;
  }

  emitStdout(chunk: Buffer | string): void {
    this.stdout.emit("data", chunk);
  }

  emitClose(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    this.stdin.destroyed = true;
    this.emit("close", code, signal);
  }
}

function makeSpawnStub(
  factory: (cmd: string, args: readonly string[]) => FakePtyProcess,
): {
  spawnFn: typeof spawn;
  calls: Array<{ cmd: string; args: readonly string[]; options: unknown }>;
} {
  const calls: Array<{ cmd: string; args: readonly string[]; options: unknown }> = [];
  const spawnFn = ((cmd: string, args: readonly string[], options?: unknown) => {
    calls.push({ cmd, args, options });
    return factory(cmd, args) as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  return { spawnFn, calls };
}

function jsonRpcFrame(id: number, result: unknown): Buffer {
  return encodeHerdrFrame(
    0,
    HerdrFrameKind.DATA,
    Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result }), "utf8"),
  );
}

function jsonRpcErrorFrame(
  id: number,
  message: string,
  code = -32000,
  data?: unknown,
): Buffer {
  return encodeHerdrFrame(
    0,
    HerdrFrameKind.DATA,
    Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
      }),
      "utf8",
    ),
  );
}

describe("encodeHerdrFrame and HerdrFrameDecoder", () => {
  it("round-trips framed packets with 9-byte LE headers", () => {
    const payload = Buffer.from("hello-pty", "utf8");
    const encoded = encodeHerdrFrame(7, HerdrFrameKind.DATA, payload);

    expect(encoded.length).toBe(HERDR_FRAME_HEADER_BYTES + payload.length);
    expect(encoded.readUInt32LE(0)).toBe(7);
    expect(encoded.readUInt8(4)).toBe(HerdrFrameKind.DATA);
    expect(encoded.readUInt32LE(5)).toBe(payload.length);

    const decoder = new HerdrFrameDecoder();
    const decoded = decoder.push(encoded);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.channel).toBe(7);
    expect(decoded[0]?.kind).toBe(HerdrFrameKind.DATA);
    expect(decoded[0]?.payload.toString("utf8")).toBe("hello-pty");
  });

  it("handles partial headers and payloads split across arbitrary chunks", () => {
    const frame = encodeHerdrFrame(3, HerdrFrameKind.RESIZE, Buffer.from([80, 0, 24, 0]));
    const decoder = new HerdrFrameDecoder();

    // Feed 1 byte at a time across header and payload boundaries.
    const out = [];
    for (let i = 0; i < frame.length; i += 1) {
      out.push(...decoder.push(frame.subarray(i, i + 1)));
    }
    expect(out).toHaveLength(1);
    expect(out[0]?.channel).toBe(3);
    expect(out[0]?.kind).toBe(HerdrFrameKind.RESIZE);
    expect(out[0]?.payload.readUInt16LE(0)).toBe(80);
    expect(out[0]?.payload.readUInt16LE(2)).toBe(24);
  });

  it("decodes multiple frames delivered in a single chunk", () => {
    const f1 = encodeHerdrFrame(0, HerdrFrameKind.DATA, Buffer.from('{"ok":true}'));
    const f2 = encodeHerdrFrame(4, HerdrFrameKind.DATA, Buffer.from("chunk-a"));
    const f3 = encodeHerdrFrame(4, HerdrFrameKind.CLOSE);
    const combined = Buffer.concat([f1, f2, f3]);

    const decoder = new HerdrFrameDecoder();
    const frames = decoder.push(combined);
    expect(frames).toHaveLength(3);
    expect(frames[0]?.channel).toBe(0);
    expect(frames[1]?.payload.toString("utf8")).toBe("chunk-a");
    expect(frames[2]?.kind).toBe(HerdrFrameKind.CLOSE);
    expect(frames[2]?.payload.length).toBe(0);
  });

  it("rejects frames declaring lengths above 16 MiB", () => {
    const badHeader = Buffer.alloc(HERDR_FRAME_HEADER_BYTES);
    badHeader.writeUInt32LE(1, 0);
    badHeader.writeUInt8(HerdrFrameKind.DATA, 4);
    badHeader.writeUInt32LE(HERDR_FRAME_MAX_LEN + 1, 5);

    const decoder = new HerdrFrameDecoder();
    expect(() => decoder.push(badHeader)).toThrow(/exceeds maximum/i);
  });
});

describe("isValidHerdrAddress", () => {
  it("accepts bare and remote-qualified addresses and rejects unsafe values", () => {
    expect(isValidHerdrAddress("t8p")).toBe(true);
    expect(isValidHerdrAddress("mac-mini/t8p")).toBe(true);
    expect(isValidHerdrAddress("host_1.local:22/run-42")).toBe(true);
    expect(isValidHerdrAddress("")).toBe(false);
    expect(isValidHerdrAddress("../etc/passwd")).toBe(false);
    expect(isValidHerdrAddress("a/b/c")).toBe(false);
    expect(isValidHerdrAddress("t1; rm -rf /")).toBe(false);
  });
});

describe("HerdrPtyClient", () => {
  it("completes framed hello handshake and processes trailing framed bytes in the same stdout chunk", async () => {
    let proc!: FakePtyProcess;
    const decoder = new HerdrFrameDecoder();
    let seenHello = false;

    const { spawnFn, calls } = makeSpawnStub(() => {
      proc = new FakePtyProcess((chunk) => {
        if (!seenHello) {
          seenHello = true;
          const helloReq = JSON.parse(chunk.toString("utf8").trim()) as Record<string, unknown>;
          expect(helloReq).toEqual({
            jsonrpc: "2.0",
            id: 1,
            method: "hello",
            params: { framed: true, generation: 1 },
          });
          // Send hello reply AND a trailing framed RPC notification/frame in the same chunk!
          const helloLine = Buffer.from(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { framed: true } })}\n`,
            "utf8",
          );
          const trailingControl = encodeHerdrFrame(
            0,
            HerdrFrameKind.DATA,
            Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "noop" }), "utf8"),
          );
          proc.emitStdout(Buffer.concat([helloLine, trailingControl]));
          return;
        }
        for (const frame of decoder.push(chunk)) {
          if (frame.channel === 0 && frame.kind === HerdrFrameKind.DATA) {
            const rpc = JSON.parse(frame.payload.toString("utf8")) as {
              id: number;
              method: string;
            };
            if (rpc.method === "machine.list") {
              proc.emitStdout(jsonRpcFrame(rpc.id, { machines: [{ name: "box", state: "connected" }] }));
            }
          }
        }
      });
      return proc;
    });

    const client = new HerdrPtyClient({ hcBinary: "/usr/local/bin/hc", spawnProcess: spawnFn });
    // Concurrent ensureConnected calls share a single spawn.
    await Promise.all([client.ensureConnected(), client.ensureConnected()]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["connect"]);

    const res = await client.callRpc<{ machines: Array<{ name: string }> }>("machine.list", {});
    expect(res.machines).toEqual([{ name: "box", state: "connected" }]);
    client.dispose();
  });

  it("buffers early PTY frames arriving before terminal.attach reply resolves and emits CREDIT for every DATA frame", async () => {
    let proc!: FakePtyProcess;
    const inboundDecoder = new HerdrFrameDecoder();
    const receivedFramesOnStdin: Array<{ channel: number; kind: number; payload: Buffer }> = [];
    let helloComplete = false;

    const { spawnFn } = makeSpawnStub(() => {
      proc = new FakePtyProcess((chunk) => {
        if (!helloComplete) {
          helloComplete = true;
          proc.emitStdout(
            Buffer.from(
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { framed: true } })}\n`,
              "utf8",
            ),
          );
          return;
        }
        for (const frame of inboundDecoder.push(chunk)) {
          receivedFramesOnStdin.push(frame);
          if (frame.channel === 0 && frame.kind === HerdrFrameKind.DATA) {
            const rpc = JSON.parse(frame.payload.toString("utf8")) as {
              id: number;
              method: string;
              params: Record<string, unknown>;
            };
            if (rpc.method === "terminal.attach") {
              expect(rpc.params).toEqual({
                terminal: "t8p",
                cols: 20, // clamped from 5
                rows: 200, // clamped from 999
                history: 5000, // clamped from 99999
              });
              // Emit an early DATA frame on channel 4 BEFORE the channel-0 RPC reply,
              // plus another DATA frame immediately AFTER the reply in the same chunk!
              const earlyPaint = encodeHerdrFrame(
                4,
                HerdrFrameKind.DATA,
                Buffer.from("EARLY-PAINT", "utf8"),
              );
              const reply = jsonRpcFrame(rpc.id, {
                channel: 4,
                terminal: { address: "t8p", cols: 80, rows: 24 },
              });
              const trailingPaint = encodeHerdrFrame(
                4,
                HerdrFrameKind.DATA,
                Buffer.from("-MORE", "utf8"),
              );
              proc.emitStdout(Buffer.concat([earlyPaint, reply, trailingPaint]));
            }
          }
        }
      });
      return proc;
    });

    const client = new HerdrPtyClient({ hcBinary: "/usr/local/bin/hc", spawnProcess: spawnFn });
    const received: PtyDataEvent[] = [];
    client.onData((event) => received.push(event));

    const attachResult = await client.attach(
      { terminal: "t8p", cols: 5, rows: 999, history: 99999 },
      "star",
    );

    expect(attachResult).toEqual({
      ok: true,
      sessionId: "pty-1-4",
      cols: 80,
      rows: 24,
    });
    // Both early and same-chunk trailing frames were delivered in exact order!
    expect(received.map((e) => Buffer.from(e.data).toString("utf8"))).toEqual([
      "EARLY-PAINT",
      "-MORE",
    ]);
    expect(received.every((e) => e.sessionId === "pty-1-4")).toBe(true);

    // Verify CREDIT frames were immediately emitted for both DATA frames.
    const credits = receivedFramesOnStdin.filter(
      (f) => f.channel === 4 && f.kind === HerdrFrameKind.CREDIT,
    );
    expect(credits).toHaveLength(2);
    expect(credits[0]?.payload.readUInt32LE(0)).toBe(Buffer.byteLength("EARLY-PAINT"));
    expect(credits[1]?.payload.readUInt32LE(0)).toBe(Buffer.byteLength("-MORE"));

    client.dispose();
  });

  it("supports write, resize, setFocus, detach, detachAllForOwner, and enforces 64 KiB write cap", async () => {
    let proc!: FakePtyProcess;
    const inboundDecoder = new HerdrFrameDecoder();
    const sentFrames: Array<{ channel: number; kind: number; payload: Buffer }> = [];
    let helloDone = false;
    let nextChannel = 10;

    const { spawnFn } = makeSpawnStub(() => {
      proc = new FakePtyProcess((chunk) => {
        if (!helloDone) {
          helloDone = true;
          proc.emitStdout(
            Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { framed: true } })}\n`),
          );
          return;
        }
        for (const frame of inboundDecoder.push(chunk)) {
          sentFrames.push(frame);
          if (frame.channel === 0 && frame.kind === HerdrFrameKind.DATA) {
            const rpc = JSON.parse(frame.payload.toString("utf8")) as {
              id: number;
              method: string;
            };
            if (rpc.method === "terminal.attach") {
              const ch = nextChannel++;
              proc.emitStdout(jsonRpcFrame(rpc.id, { channel: ch }));
            }
          }
        }
      });
      return proc;
    });

    const client = new HerdrPtyClient({ hcBinary: "/usr/local/bin/hc", spawnProcess: spawnFn });
    const s1 = await client.attach({ terminal: "t1", cols: 100, rows: 30 }, "star");
    const s2 = await client.attach({ terminal: "t2", cols: 100, rows: 30 }, "star");
    const s3 = await client.attach({ terminal: "t3", cols: 100, rows: 30 }, "other");
    expect(s1.ok && s2.ok && s3.ok).toBe(true);
    expect(client.getActiveSessionCount()).toBe(3);

    // Valid string & Uint8Array writes.
    expect(client.write(s1.sessionId as string, "ls\r")).toBe(true);
    expect(client.write(s1.sessionId as string, new Uint8Array([0x03]))).toBe(true);
    // Reject > 64 KiB write payload.
    expect(
      client.write(s1.sessionId as string, new Uint8Array(HERDR_PTY_MAX_WRITE_BYTES + 1)),
    ).toBe(false);
    expect(
      client.write(s1.sessionId as string, "a".repeat(HERDR_PTY_MAX_WRITE_BYTES + 1)),
    ).toBe(false);
    // Reject unknown session.
    expect(client.write("pty-missing", "hi")).toBe(false);

    // Resize (clamped) and focus.
    expect(client.resize(s1.sessionId as string, 120, 40)).toBe(true);
    expect(client.resize(s1.sessionId as string, 9999, 1)).toBe(true);
    expect(client.setFocus(s1.sessionId as string, true)).toBe(true);
    expect(client.setFocus(s1.sessionId as string, false)).toBe(true);

    const ch10Frames = sentFrames.filter((f) => f.channel === 10);
    expect(ch10Frames.map((f) => f.kind)).toEqual([
      HerdrFrameKind.DATA,
      HerdrFrameKind.DATA,
      HerdrFrameKind.RESIZE,
      HerdrFrameKind.RESIZE,
      HerdrFrameKind.FOCUS,
      HerdrFrameKind.FOCUS,
    ]);
    expect(ch10Frames[0]?.payload.toString("utf8")).toBe("ls\r");
    expect([...(ch10Frames[1]?.payload ?? [])]).toEqual([0x03]);
    expect(ch10Frames[2]?.payload.readUInt16LE(0)).toBe(120);
    expect(ch10Frames[2]?.payload.readUInt16LE(2)).toBe(40);
    expect(ch10Frames[3]?.payload.readUInt16LE(0)).toBe(500);
    expect(ch10Frames[3]?.payload.readUInt16LE(2)).toBe(5);
    expect([...(ch10Frames[4]?.payload ?? [])]).toEqual([1]);
    expect([...(ch10Frames[5]?.payload ?? [])]).toEqual([0]);

    // Detach single session.
    await client.detach(s1.sessionId as string);
    expect(client.getActiveSessionCount()).toBe(2);
    expect(
      sentFrames.some((f) => f.channel === 10 && f.kind === HerdrFrameKind.CLOSE),
    ).toBe(true);

    // detachAllForOwner only closes "star" sessions (s2 -> ch 11), leaves "other" (s3 -> ch 12).
    await client.detachAllForOwner("star");
    expect(client.getActiveSessionCount()).toBe(1);
    expect(
      sentFrames.some((f) => f.channel === 11 && f.kind === HerdrFrameKind.CLOSE),
    ).toBe(true);
    expect(
      sentFrames.some((f) => f.channel === 12 && f.kind === HerdrFrameKind.CLOSE),
    ).toBe(false);

    client.dispose();
  });

  it("handles server CLOSE frames, RPC errors, and unexpected child exit cleanup", async () => {
    let proc!: FakePtyProcess;
    const inboundDecoder = new HerdrFrameDecoder();
    let helloDone = false;

    const { spawnFn } = makeSpawnStub(() => {
      proc = new FakePtyProcess((chunk) => {
        if (!helloDone) {
          helloDone = true;
          proc.emitStdout(
            Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { framed: true } })}\n`),
          );
          return;
        }
        for (const frame of inboundDecoder.push(chunk)) {
          if (frame.channel === 0 && frame.kind === HerdrFrameKind.DATA) {
            const rpc = JSON.parse(frame.payload.toString("utf8")) as {
              id: number;
              method: string;
              params: { terminal?: string };
            };
            if (rpc.method === "terminal.attach") {
              if (rpc.params.terminal === "t-err") {
                proc.emitStdout(jsonRpcErrorFrame(rpc.id, "terminal not found", -32004));
              } else {
                proc.emitStdout(jsonRpcFrame(rpc.id, { channel: rpc.params.terminal === "t-a" ? 21 : 22 }));
              }
            }
          }
        }
      });
      return proc;
    });

    const closedEvents: PtyClosedEvent[] = [];
    const client = new HerdrPtyClient({
      hcBinary: "/usr/local/bin/hc",
      spawnProcess: spawnFn,
      onClosed: (event) => closedEvents.push(event),
    });

    const errAttach = await client.attach({ terminal: "t-err", cols: 80, rows: 24 }, "star");
    expect(errAttach.ok).toBe(false);
    expect(errAttach.error).toContain("terminal not found");

    const invalidAttach = await client.attach({ terminal: "bad address!", cols: 80, rows: 24 }, "star");
    expect(invalidAttach.ok).toBe(false);

    const a = await client.attach({ terminal: "t-a", cols: 80, rows: 24 }, "star");
    const b = await client.attach({ terminal: "t-b", cols: 80, rows: 24 }, "star");
    expect(a.ok && b.ok).toBe(true);

    // Server sends CLOSE frame on channel 21 with JSON reason.
    proc.emitStdout(
      encodeHerdrFrame(
        21,
        HerdrFrameKind.CLOSE,
        Buffer.from(JSON.stringify({ reason: "process exited" }), "utf8"),
      ),
    );
    expect(closedEvents).toEqual([
      { sessionId: a.sessionId, reason: "process exited" },
    ]);
    expect(client.getActiveSessionCount()).toBe(1);

    // Start an in-flight RPC that will never get a response before crash.
    const hangingRpc = client.callRpc("doc.get", { name: "herdr-app" });

    // Unexpected child exit cleans up remaining session (b) and rejects pending RPC.
    proc.emitClose(1, null);
    await expect(hangingRpc).rejects.toThrow(/exited with code 1/);
    expect(client.isConnected()).toBe(false);
    expect(client.getActiveSessionCount()).toBe(0);
    expect(closedEvents).toHaveLength(2);
    expect(closedEvents[1]?.sessionId).toBe(b.sessionId);
    expect(closedEvents[1]?.reason).toContain("code 1");

    // Verify HerdrPtyRpcError carries code and data.
    const rpcErr = new HerdrPtyRpcError("conflict", 409, { conflict: true });
    expect(rpcErr.code).toBe(409);
    expect(rpcErr.data).toEqual({ conflict: true });

    client.dispose();
  });

  it("rejects ensureConnected cleanly when hcBinary is null or handshake fails", async () => {
    const noBinClient = new HerdrPtyClient({ hcBinary: null });
    await expect(noBinClient.ensureConnected()).rejects.toThrow(/not available/i);

    const { spawnFn } = makeSpawnStub(() => {
      const proc = new FakePtyProcess(() => {
        proc.emitStdout(
          Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { framed: false } })}\n`),
        );
      });
      return proc;
    });
    const badHandshakeClient = new HerdrPtyClient({
      hcBinary: "/usr/local/bin/hc",
      spawnProcess: spawnFn,
    });
    await expect(badHandshakeClient.ensureConnected()).rejects.toThrow(/framed binary mode/i);
    expect(badHandshakeClient.isConnected()).toBe(false);
    vi.restoreAllMocks();
  });
});
