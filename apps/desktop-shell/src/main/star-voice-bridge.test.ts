// @vitest-environment node
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketServer } from "ws";
import { createConnectTunnelSocketFactory } from "./netd-supervisor";
import { StarVoiceBridge } from "./star-voice-bridge";

const PAT = "mul_voice_test";
const SESSION_ID = "7cd2303c-b529-4370-8e62-80e25d70f525";
const ready = { type: "ready", sessionId: SESSION_ID, maxSessionMs: 60_000 };

class Sender extends EventEmitter {
  readonly send = vi.fn();
  readonly isDestroyed = vi.fn(() => false);

  constructor(readonly id = 1) {
    super();
  }
}

const cleanups: Array<() => Promise<void>> = [];
let bridge: StarVoiceBridge;

beforeEach(() => {
  bridge = new StarVoiceBridge();
  bridge.setAuthToken(PAT);
});

afterEach(async () => {
  bridge.dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()?.();
});

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return address.port;
}

async function startUpstream(server = http.createServer()) {
  const sockets: WebSocket[] = [];
  const requests: http.IncomingMessage[] = [];
  const control: unknown[] = [];
  const audio: Buffer[] = [];
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, request) => {
    sockets.push(socket);
    requests.push(request);
    socket.on("message", (data, binary) => {
      if (binary && Buffer.isBuffer(data)) audio.push(data);
      if (!binary) control.push(JSON.parse(data.toString()));
    });
  });
  const port = await listen(server);
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const socket of wss.clients) socket.terminate();
    wss.close(() => resolve());
  }));
  bridge.setUpstreamConfig({ serverUrl: `http://127.0.0.1:${port}/base/`, caCertPath: null });
  return { audio, control, port, requests, sockets };
}

function send(socket: WebSocket, message: object): void {
  socket.send(JSON.stringify(message));
}

async function readySession(sender = new Sender()) {
  const upstream = await startUpstream();
  const pending = bridge.start(sender);
  await vi.waitFor(() => expect(upstream.control).toHaveLength(1));
  send(upstream.sockets[0], ready);
  await expect(pending).resolves.toMatchObject({ ok: true, sessionId: SESSION_ID });
  return { ...upstream, sender, socket: upstream.sockets[0] };
}

describe("StarVoiceBridge", () => {
  it("waits for ready, forwards transcripts only to the owner, and waits for end on stop", async () => {
    const { control, requests, sockets } = await startUpstream();
    const owner = new Sender();
    const other = new Sender(2);
    const hotwords = [{ word: "星舵", weight: 10 }, { word: " server validates this ", weight: 100 }];
    const resolved = vi.fn();
    expect(bridge.hasActiveSession()).toBe(false);
    const starting = bridge.start(owner, { hotwords }).then(resolved);
    expect(bridge.hasActiveSession()).toBe(true);
    await vi.waitFor(() => expect(control).toHaveLength(1));
    expect(requests[0].url).toBe("/base/api/ai/v1/asr/stream");
    expect(requests[0].headers.authorization).toBe(`Bearer ${PAT}`);
    expect(control[0]).toEqual({ type: "start", format: "pcm_s16le", sampleRate: 16_000, hotwords });
    expect(resolved).not.toHaveBeenCalled();
    await expect(bridge.start(owner)).resolves.toMatchObject({ ok: false, code: "busy" });

    const socket = sockets[0];
    send(socket, ready);
    await starting;
    expect(bridge.hasActiveSession()).toBe(true);
    expect(resolved).toHaveBeenCalledWith({ ok: true, sessionId: SESSION_ID, maxSessionMs: 60_000 });
    send(socket, { type: "partial", index: 0, text: "星" });
    send(socket, { type: "segment", index: 0, text: "星舵", startMs: 0, endMs: 40 });
    await expect(bridge.stop(other, SESSION_ID)).resolves.toEqual({ ok: false });
    bridge.cancel(other, SESSION_ID);
    const stopped = vi.fn();
    const stopping = bridge.stop(owner, SESSION_ID).then(stopped);
    await vi.waitFor(() => expect(control).toHaveLength(2));
    expect(control[1]).toEqual({ type: "stop" });
    expect(stopped).not.toHaveBeenCalled();
    expect(bridge.hasActiveSession()).toBe(true);
    send(socket, { type: "end", audioMs: 40 });
    await stopping;
    expect(bridge.hasActiveSession()).toBe(false);
    expect(stopped).toHaveBeenCalledWith({ ok: true });
    expect(owner.send.mock.calls).toEqual([
      ["star:voice-event", { sessionId: SESSION_ID, type: "partial", index: 0, text: "星" }],
      ["star:voice-event", { sessionId: SESSION_ID, type: "segment", index: 0, text: "星舵", startMs: 0, endMs: 40 }],
      ["star:voice-event", { sessionId: SESSION_ID, type: "end", audioMs: 40 }],
    ]);
    expect(other.send).not.toHaveBeenCalled();
  });

  it.each([
    { status: 503, body: '{"error":{"code":"asr_not_configured","message":"ASR is unavailable"}}', code: "asr_not_configured" },
    { status: 401, body: "unauthorized", code: "unauthenticated" },
    { status: 503, body: "unavailable", code: "network" },
  ])("maps HTTP $status upgrade rejections to $code", async ({ status, body, code }) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(status);
      response.end(body);
    });
    const port = await listen(server);
    bridge.setUpstreamConfig({ serverUrl: `http://127.0.0.1:${port}` });
    await expect(bridge.start(new Sender())).resolves.toMatchObject({ ok: false, code });
  });

  it("cancels pending and live voice for a hidden chat without ending another window's session", async () => {
    const { sender: main, control, sockets } = await readySession();
    const chat = new Sender(2);
    const pending = bridge.start(chat);
    await vi.waitFor(() => expect(control).toHaveLength(2));
    bridge.cancelForSender(chat);
    await expect(pending).resolves.toMatchObject({ ok: false });
    await vi.waitFor(() => expect(control[2]).toEqual({ type: "cancel" }));

    const starting = bridge.start(chat);
    await vi.waitFor(() => expect(control).toHaveLength(4));
    send(sockets[2], { ...ready, sessionId: "popup" });
    await expect(starting).resolves.toMatchObject({ ok: true });
    bridge.cancelForSender(chat);
    await vi.waitFor(() => expect(control[4]).toEqual({ type: "cancel" }));
    expect(chat.listenerCount("destroyed")).toBe(0);
    expect(bridge.hasActiveSession()).toBe(true);
    bridge.cancel(main, SESSION_ID);
    expect(bridge.hasActiveSession()).toBe(false);
  });

  it("reports signed_out when there is no device PAT", async () => {
    bridge.setAuthToken(null);
    expect(bridge.hasAuthToken()).toBe(false);
    await expect(bridge.start(new Sender())).resolves.toMatchObject({ ok: false, code: "signed_out" });
  });

  it("drops invalid audio and sends the exact bytes from ArrayBuffers and Uint8Array views", async () => {
    const { audio, control, sender, socket } = await readySession();
    const pcm = Uint8Array.of(1, 2, 3, 4);
    bridge.sendAudio(new Sender(2), SESSION_ID, pcm);
    bridge.sendAudio(sender, "another-id", pcm);
    bridge.sendAudio(sender, SESSION_ID, new ArrayBuffer(0));
    bridge.sendAudio(sender, SESSION_ID, new ArrayBuffer(16_001));
    bridge.sendAudio(sender, SESSION_ID, new Int16Array(640));
    bridge.sendAudio(sender, SESSION_ID, pcm.buffer);
    bridge.sendAudio(sender, SESSION_ID, pcm.subarray(1, 3));
    const stopping = bridge.stop(sender, SESSION_ID);
    await vi.waitFor(() => expect(control).toHaveLength(2));
    expect(audio).toEqual([Buffer.from([1, 2, 3, 4]), Buffer.from([2, 3])]);
    send(socket, { type: "end", audioMs: 0 });
    await expect(stopping).resolves.toEqual({ ok: true });
  });

  it("reports a retryable network error when the connection drops before a terminal event", async () => {
    const { sender, socket } = await readySession();
    socket.terminate();
    await vi.waitFor(() => expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      "star:voice-event", expect.objectContaining({ sessionId: SESSION_ID, type: "error", code: "network", retryable: true }),
    ));
    expect(bridge.hasActiveSession()).toBe(false);
  });

  it("resolves stop with false after forwarding a terminal server error", async () => {
    const { sender, socket, control } = await readySession();
    const stopping = bridge.stop(sender, SESSION_ID);
    await vi.waitFor(() => expect(control).toHaveLength(2));
    const event = { type: "error", code: "upstream_error", message: "ASR rejected audio", retryable: false };
    send(socket, event);
    await expect(stopping).resolves.toEqual({ ok: false });
    expect(sender.send).toHaveBeenCalledExactlyOnceWith("star:voice-event", { sessionId: SESSION_ID, ...event });
  });

  it("invalidates active and pending sessions when the PAT changes", async () => {
    const { sender, control, sockets } = await readySession();
    const pending = bridge.start(new Sender(2));
    await vi.waitFor(() => expect(control).toHaveLength(2));
    const closed = Promise.all(sockets.map((socket) => once(socket, "close")));
    bridge.setAuthToken(PAT);
    expect(sender.send).not.toHaveBeenCalled();
    bridge.setAuthToken("mul_other_test_account");
    await expect(pending).resolves.toMatchObject({ ok: false, code: "signed_out" });
    expect(sender.send).toHaveBeenCalledExactlyOnceWith("star:voice-event", expect.objectContaining({
      sessionId: SESSION_ID, type: "error", code: "signed_out", retryable: false,
    }));
    await closed;
  });

  it.each(["cancel", "navigation", "destroyed"])("sends cancel and releases the session on %s", async (action) => {
    const { sender, socket, control } = await readySession();
    const closed = once(socket, "close");
    sender.emit("did-start-navigation", { isMainFrame: false });
    if (action === "cancel") bridge.cancel(sender, SESSION_ID);
    if (action === "navigation") sender.emit("did-start-navigation", { isMainFrame: true });
    if (action === "destroyed") {
      sender.isDestroyed.mockReturnValue(true);
      Object.defineProperty(sender, "id", {
        get: () => { throw new Error("WebContents was destroyed"); },
      });
      sender.emit("destroyed");
    }
    await closed;
    expect(control.at(-1)).toEqual({ type: "cancel" });
    expect(sender.send).not.toHaveBeenCalled();
    expect(sender.listenerCount("did-start-navigation")).toBe(0);
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("cancels a pending start on reload so the reloaded page can start a new session", async () => {
    const { control, sockets } = await startUpstream();
    const sender = new Sender();
    const pending = bridge.start(sender);
    await vi.waitFor(() => expect(control).toHaveLength(1));
    const closed = once(sockets[0], "close");
    sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    await expect(pending).resolves.toMatchObject({ ok: false });
    await closed;
    expect(control[1]).toEqual({ type: "cancel" });

    const next = bridge.start(sender);
    await vi.waitFor(() => expect(control).toHaveLength(3));
    send(sockets[1], ready);
    await expect(next).resolves.toMatchObject({ ok: true });
  });

  it("times out after ten seconds when the WebSocket opens without ready", async () => {
    const { control, sockets } = await startUpstream();
    vi.useFakeTimers();
    const starting = bridge.start(new Sender());
    await vi.waitFor(() => expect(control).toHaveLength(1));
    const closed = once(sockets[0], "close");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(starting).resolves.toMatchObject({ ok: false, code: "network" });
    await closed;
  });

  it("forces the connection closed after eight seconds without a stop response", async () => {
    const { sender, socket } = await readySession();
    vi.useFakeTimers();
    const closed = once(socket, "close");
    const stopping = bridge.stop(sender, SESSION_ID);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(stopping).resolves.toEqual({ ok: false });
    await closed;
  });

  it("uses the CONNECT tunnel for WSS with server-name verification and the configured CA", async () => {
    vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:1");
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");
    const directory = await mkdtemp(join(tmpdir(), "voice-bridge-tls-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const caCertPath = join(directory, "test-ca.pem");
    await writeFile(caCertPath, testCert);
    const { port, requests, sockets, control } = await startUpstream(https.createServer({ key: testKey, cert: testCert }));
    const authorities: string[] = [];
    const proxy = http.createServer();
    proxy.on("connect", (request, incoming) => {
      authorities.push(request.url ?? "");
      const upstream = net.connect(port, "127.0.0.1", () => {
        incoming.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        incoming.pipe(upstream).pipe(incoming);
      });
      incoming.on("close", () => upstream.destroy());
      upstream.on("close", () => incoming.destroy());
    });
    const proxyPort = await listen(proxy);
    const createConnection = createConnectTunnelSocketFactory(proxyPort, "voice.example.test", port);
    const sender = new Sender();
    const serverUrl = `https://voice.example.test:${port}`;
    bridge.setUpstreamConfig({ serverUrl, createConnection, caCertPath: null });
    await expect(bridge.start(sender)).resolves.toMatchObject({ ok: false, code: "network" });

    bridge.setUpstreamConfig({ serverUrl, createConnection, caCertPath });
    const pending = bridge.start(sender);
    await vi.waitFor(() => expect(control).toHaveLength(1));
    send(sockets[0], ready);
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(authorities).toEqual(Array(2).fill(`voice.example.test:${port}`));
    expect(requests[0].headers.authorization).toBe(`Bearer ${PAT}`);
  });
});

// Public fixture for the loopback test server, valid from 2020 through 2098.
const testKey = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgp5SpoEPy2m9Gmuss
60sro5ZSX3fXUOvap4UpDjTGi2ehRANCAAS3DJcRgyB/M35/xUpeHWGvt6Ppe3ld
tlnR7Rylc5PKOx6MKX4f3XszKZwBKdBtPSOxPGenbXeUStItyIAzTlTQ
-----END PRIVATE KEY-----`;
const testCert = `-----BEGIN CERTIFICATE-----
MIIBXDCCAQOgAwIBAgIBATAKBggqhkjOPQQDAjAdMRswGQYDVQQDDBJ2b2ljZS5l
eGFtcGxlLnRlc3QwIBcNMjAwMTAxMDAwMDAwWhgPMjA5OTAxMDEwMDAwMDBaMB0x
GzAZBgNVBAMMEnZvaWNlLmV4YW1wbGUudGVzdDBZMBMGByqGSM49AgEGCCqGSM49
AwEHA0IABLcMlxGDIH8zfn/FSl4dYa+3o+l7eV22WdHtHKVzk8o7Howpfh/dezMp
nAEp0G09I7E8Z6dtd5RK0i3IgDNOVNCjMjAwMA8GA1UdEwEB/wQFMAMBAf8wHQYD
VR0RBBYwFIISdm9pY2UuZXhhbXBsZS50ZXN0MAoGCCqGSM49BAMCA0cAMEQCIEWL
xGw6800tmW8DjEvJO2kvOXwQ11g+hkVBI5s8LcfnAiBQ8HwlFKVpj3rTsgaYYzeq
H1LwJKi3RU0dgThdXDf2Iw==
-----END CERTIFICATE-----`;
