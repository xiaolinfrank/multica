// @vitest-environment node
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalAiProxy } from "./local-ai-proxy";

interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  bodyBytes: Buffer;
}

async function startMockUpstream(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void,
): Promise<{
  server: http.Server;
  url: string;
  requests: RecordedUpstreamRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedUpstreamRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyBytes = Buffer.concat(chunks);
      const body = bodyBytes.toString("utf8");
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: { ...req.headers },
        body,
        bodyBytes,
      });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind mock upstream server");
  }

  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

function httpJsonRequest(
  url: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("LocalAiProxy", () => {
  it("binds 127.0.0.1:0 with a 256-bit random token and never exposes the token in baseUrl", async () => {
    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());

    const port = await proxy.start();
    expect(port).toBeGreaterThan(0);
    expect(proxy.getPort()).toBe(port);
    expect(proxy.getBaseUrl()).toBe(`http://127.0.0.1:${port}`);
    expect(proxy.getLocalToken()).toMatch(/^[a-f0-9]{64}$/);
    expect(proxy.getBaseUrl()).not.toContain(proxy.getLocalToken());
  });

  it("rejects missing, malformed, or wrong loopback bearer tokens with 401", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(() => upstream.close());

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("mul_valid_pat");

    const base = proxy.getBaseUrl()!;

    const missing = await httpJsonRequest(`${base}/v1/models`, { method: "GET" });
    expect(missing.status).toBe(401);

    const wrong = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);

    const sameLenWrong = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${"0".repeat(proxy.getLocalToken().length)}`,
      },
    });
    expect(sameLenWrong.status).toBe(401);

    const basicScheme = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Basic ${proxy.getLocalToken()}` },
    });
    expect(basicScheme.status).toBe(401);

    expect(upstream.requests).toHaveLength(0);
  });

  it("returns 401 not_signed_in immediately when PAT is null or cleared", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
    cleanups.push(() => upstream.close());

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });

    const base = proxy.getBaseUrl()!;
    const auth = { Authorization: `Bearer ${proxy.getLocalToken()}` };

    const signedOut = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: auth,
    });
    expect(signedOut.status).toBe(401);
    expect(JSON.parse(signedOut.body)).toEqual({
      error: {
        code: "not_signed_in",
        message: "BayClaw account is not signed in",
      },
    });
    expect(upstream.requests).toHaveLength(0);

    // Sign in -> succeeds
    proxy.setAuthToken("mul_live_pat_123");
    const signedIn = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: auth,
    });
    expect(signedIn.status).toBe(200);
    expect(upstream.requests).toHaveLength(1);

    // Clear PAT -> instant cutoff
    proxy.setAuthToken(null);
    const afterSignOut = await httpJsonRequest(`${base}/v1/models`, {
      method: "GET",
      headers: auth,
    });
    expect(afterSignOut.status).toBe(401);
    expect(JSON.parse(afterSignOut.body).error.code).toBe("not_signed_in");
    expect(upstream.requests).toHaveLength(1);
  });

  it("enforces the route whitelist, swaps Authorization to PAT, and strips Cookie/Host/hop-by-hop headers", async () => {
    const upstream = await startMockUpstream((req, res, body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ method: req.method, url: req.url, body }));
    });
    cleanups.push(() => upstream.close());

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({
      serverUrl: upstream.url,
      endpoints: {
        llmBasePath: "/api/ai/v1",
        embeddingBasePath: "/api/ai/embed",
        searchPath: "/api/ai/search",
        imageBasePath: "/custom/image/v1/",
      },
    });
    proxy.setAuthToken("mul_secret_pat");

    const base = proxy.getBaseUrl()!;
    const authHeaders = {
      Authorization: `Bearer ${proxy.getLocalToken()}`,
      Cookie: "multica_auth=should-be-stripped",
      Connection: "keep-alive, x-custom-hop",
      "X-Custom-Hop": "strip-me",
      "Content-Type": "application/json",
    };

    const routes: Array<[string, string, string]> = [
      ["GET", "/v1/models", "/api/ai/v1/models"],
      ["POST", "/v1/chat/completions", "/api/ai/v1/chat/completions"],
      ["POST", "/v1/responses", "/api/ai/v1/responses"],
      ["POST", "/v1/audio/speech", "/api/ai/v1/audio/speech"],
      ["POST", "/v1/messages", "/api/ai/v1/messages"],
      ["POST", "/v1/v1/messages", "/api/ai/v1/messages"],
      ["POST", "/v1/embeddings", "/api/ai/embed/embeddings"],
      ["POST", "/search", "/api/ai/search"],
      ["GET", "/search/health", "/api/ai/search/health"],
      ["GET", "/v1/images/health", "/custom/image/v1/images/health"],
      ["POST", "/v1/images/generations", "/custom/image/v1/images/generations"],
      ["POST", "/v1/images/edits", "/custom/image/v1/images/edits"],
    ];

    for (const [method, localPath, expectedUpstreamPath] of routes) {
      const res = await httpJsonRequest(`${base}${localPath}`, {
        method,
        headers: authHeaders,
        ...(method === "POST" ? { body: JSON.stringify({ ok: true }) } : {}),
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { url: string; method: string };
      expect(parsed.method).toBe(method);
      expect(parsed.url).toBe(expectedUpstreamPath);
    }

    // Anthropic SDK sends x-api-key + /v1/v1/messages when baseUrl ends in /v1.
    // Loopback x-api-key must authenticate locally and be stripped upstream.
    const anthropicRes = await httpJsonRequest(`${base}/v1/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": proxy.getLocalToken(),
        "anthropic-version": "2023-06-01",
        "x-session-affinity": "sess-anthropic-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "group/hard-tasks", messages: [] }),
    });
    expect(anthropicRes.status).toBe(200);
    const anthropicUpstream = upstream.requests[upstream.requests.length - 1]!;
    expect(anthropicUpstream.url).toBe("/api/ai/v1/messages");
    expect(anthropicUpstream.headers.authorization).toBe("Bearer mul_secret_pat");
    expect(anthropicUpstream.headers["x-api-key"]).toBeUndefined();
    expect(anthropicUpstream.headers["anthropic-version"]).toBe("2023-06-01");
    expect(anthropicUpstream.headers["x-session-affinity"]).toBe("sess-anthropic-1");

    // Wrong x-api-key is rejected with 401
    const badApiKey = await httpJsonRequest(`${base}/v1/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": "wrong-loopback-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(badApiKey.status).toBe(401);

    // Verify headers seen by upstream
    const first = upstream.requests[0]!;
    expect(first.headers.authorization).toBe("Bearer mul_secret_pat");
    expect(first.headers.cookie).toBeUndefined();
    expect(first.headers["x-custom-hop"]).toBeUndefined();

    // Non-whitelisted routes and methods return 404
    const unknownPath = await httpJsonRequest(`${base}/v1/files`, {
      method: "GET",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
    });
    expect(unknownPath.status).toBe(404);

    const wrongMethod = await httpJsonRequest(`${base}/search`, {
      method: "GET",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
    });
    expect(wrongMethod.status).toBe(404);
  });

  it("streams binary multipart edits with the original boundary", async () => {
    const upstream = await startMockUpstream((_req, res) => res.end("{}"));
    cleanups.push(upstream.close);
    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("test-pat");

    const contentType = "multipart/form-data; boundary=image-boundary";
    const body = Buffer.concat([
      Buffer.from('--image-boundary\r\nContent-Disposition: form-data; name="image"; filename="edit.png"\r\nContent-Type: image/png\r\n\r\n'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]),
      Buffer.from("\r\n--image-boundary--\r\n"),
    ]);
    const response = await httpJsonRequest(`${proxy.getBaseUrl()}/v1/images/edits`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}`, "Content-Type": contentType },
      body,
    });
    expect(response.status).toBe(200);
    expect(upstream.requests[0]).toMatchObject({
      url: "/api/ai/v1/images/edits",
      headers: { "content-type": contentType, authorization: "Bearer test-pat" },
      bodyBytes: body,
    });
  });

  it.each([
    { method: "POST", path: "/v1/images/generations", timeout: 180_000 },
    { method: "POST", path: "/v1/images/edits", timeout: 180_000 },
    { method: "POST", path: "/v1/images/edits", imageTimeout: 45_000, timeout: 45_000 },
    { method: "GET", path: "/v1/images/health", timeout: 30_000 },
    { method: "GET", path: "/search/health", timeout: 30_000 },
    { method: "POST", path: "/search", timeout: 30_000 },
    { method: "POST", path: "/v1/chat/completions", timeout: 300_000 },
  ])("waits $timeout ms for $method $path upstream headers", async ({ method, path, imageTimeout, timeout }) => {
    let resolveReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    const upstream = await startMockUpstream(() => resolveReceived());
    cleanups.push(upstream.close);
    const proxy = new LocalAiProxy({ caCertPath: null, upstreamImageTimeoutMs: imageTimeout });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("test-pat");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settle = vi.fn();
      const response = httpJsonRequest(`${proxy.getBaseUrl()}${path}`, {
        method,
        headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
      }).finally(settle);
      await received;
      await vi.advanceTimersByTimeAsync(timeout - 1);
      expect(settle).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const result = await response;
      expect(result.status).toBe(502);
      expect(result.body).toContain("Upstream response headers timed out");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the connect timeout to a TLS handshake that stalls after TCP connects", async () => {
    let acceptConnection!: (socket: net.Socket) => void;
    const accepted = new Promise<net.Socket>((resolve) => { acceptConnection = resolve; });
    const server = net.createServer(acceptConnection);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as net.AddressInfo;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const proxy = new LocalAiProxy({ caCertPath: null, upstreamConnectTimeoutMs: 80, upstreamResponseHeaderTimeoutMs: 400 });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: `https://127.0.0.1:${address.port}` });
    proxy.setAuthToken("test-pat");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const settled = vi.fn();
      const response = httpJsonRequest(`${proxy.getBaseUrl()}/v1/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
      }).finally(settled);
      const socket = await accepted;
      cleanups.push(async () => { socket.destroy(); });
      await vi.advanceTimersByTimeAsync(79);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await response).toMatchObject({
        status: 502,
        body: expect.stringContaining("Upstream connection timed out"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a connected LLM request exceed the connect budget and times out headers on a reused socket", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      const delayMs = upstream.requests.length === 1 ? 200 : 500;
      const timer = setTimeout(() => res.end("ok"), delayMs);
      res.on("close", () => clearTimeout(timer));
    });
    const upstreamConnections = vi.fn();
    upstream.server.on("connection", upstreamConnections);
    cleanups.push(upstream.close);
    const proxy = new LocalAiProxy({ caCertPath: null, upstreamConnectTimeoutMs: 80, upstreamResponseHeaderTimeoutMs: 400 });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("test-pat");

    const request = () => httpJsonRequest(`${proxy.getBaseUrl()}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
    });
    expect(await request()).toMatchObject({ status: 200, body: "ok" });
    expect(await request()).toMatchObject({
      status: 502,
      body: expect.stringContaining("Upstream response headers timed out"),
    });
    expect(upstreamConnections).toHaveBeenCalledTimes(1);
  });

  it.each(["identical upstream", "changed upstream", "removed upstream", "renewed PAT"] as const)(
    "preserves an open SSE stream with %s",
    async (change) => {
      let stream!: http.ServerResponse;
      const upstream = await startMockUpstream((req, res) => {
        if (req.method === "GET") {
          res.end("original");
          return;
        }
        stream = res;
        stream.writeHead(200, { "content-type": "text/event-stream" });
        stream.write("data: first\n\n");
      });
      const upstreamConnections = vi.fn();
      upstream.server.on("connection", upstreamConnections);
      const replacement = await startMockUpstream((_req, res) => res.end("replacement"));
      cleanups.push(upstream.close, replacement.close);
      const proxy = new LocalAiProxy({ caCertPath: null });
      cleanups.push(() => proxy.stop());
      await proxy.start();
      proxy.setUpstreamConfig({ serverUrl: upstream.url });
      proxy.setAuthToken("original-pat");
      const headers = { Authorization: `Bearer ${proxy.getLocalToken()}` };
      const response = await fetch(`${proxy.getBaseUrl()}/v1/chat/completions`, { method: "POST", headers });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toBe("data: first\n\n");
      const retiredSocketClosed = change === "changed upstream" || change === "removed upstream"
        ? once(stream.socket!, "close")
        : undefined;

      switch (change) {
        case "identical upstream":
          proxy.setUpstreamConfig({ serverUrl: `${upstream.url}/`, endpoints: { llmBasePath: "/api/ai/v1/" } });
          break;
        case "changed upstream":
          proxy.setUpstreamConfig({ serverUrl: replacement.url });
          break;
        case "removed upstream":
          proxy.setUpstreamConfig(null);
          break;
        case "renewed PAT":
          proxy.setAuthToken("renewed-pat", { abortInFlight: false });
          break;
      }

      const request = () => httpJsonRequest(`${proxy.getBaseUrl()}/v1/models`, { method: "GET", headers });
      if (change === "changed upstream") {
        expect(await request()).toMatchObject({ status: 200, body: "replacement" });
      } else if (change === "removed upstream") {
        expect(await request()).toMatchObject({ status: 503, body: expect.stringContaining("upstream_not_configured") });
      } else if (change === "renewed PAT") {
        expect(await request()).toMatchObject({ status: 200, body: "original" });
        expect(upstream.requests.map(({ headers }) => headers.authorization)).toEqual([
          "Bearer original-pat", "Bearer renewed-pat",
        ]);
      }

      stream.end("data: last\n\n");
      expect(decoder.decode((await reader.read()).value)).toBe("data: last\n\n");
      expect((await reader.read()).done).toBe(true);
      await retiredSocketClosed;
      if (change === "identical upstream") {
        expect(await request()).toMatchObject({ status: 200, body: "original" });
        expect(upstreamConnections).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["logout", "account switch"] as const)("aborts an open SSE stream on %s", async (change) => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((resolve) => { upstreamClosed = resolve; });
    const upstream = await startMockUpstream((_req, res) => {
      res.once("close", upstreamClosed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
    });
    cleanups.push(upstream.close);
    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("original-pat");
    const response = await fetch(`${proxy.getBaseUrl()}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);

    if (change === "logout") proxy.setAuthToken(null, { abortInFlight: false });
    else proxy.setAuthToken("different-user-pat");

    await expect(reader.read()).rejects.toThrow();
    await closed;
    expect(proxy.getInFlightCount()).toBe(0);
  });

  it("logs allowlisted ECONNRESET without credentials when upstream hangs up before headers", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.socket?.destroy();
    });
    cleanups.push(upstream.close);
    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    const secretPat = "mul_secret_hangup_pat";
    proxy.setAuthToken(secretPat);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const response = await httpJsonRequest(`${proxy.getBaseUrl()}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
      });
      expect(response.status).toBe(502);
      expect(warnSpy).toHaveBeenCalledWith(
        "[desktop-shell] Local AI proxy upstream failure",
        expect.objectContaining({
          pathname: "/v1/chat/completions",
          headersReceived: false,
          code: "ECONNRESET",
          message: "Upstream request failed",
        }),
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretPat);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(proxy.getLocalToken());
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("requires loopback auth for speech and forwards audio bytes and metadata", async () => {
    const audio = Buffer.from([0xff, 0xfb, 0x80, 0x00, 0xfe]);
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "X-TTS-Voice": "403010",
        "X-TTS-Chars": "5",
        "Cache-Control": "no-store",
      });
      res.end(audio);
    });
    cleanups.push(() => upstream.close());

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("mul_test_pat");

    const url = `${proxy.getBaseUrl()}/v1/audio/speech`;
    const body = JSON.stringify({ input: "Hello" });
    const request = { method: "POST", headers: { "Content-Type": "application/json" }, body };
    const denied = await fetch(url, request);
    expect(denied.status).toBe(401);
    expect(upstream.requests).toHaveLength(0);

    const Authorization = `Bearer ${proxy.getLocalToken()}`;
    const wrongMethod = await fetch(url, { headers: { Authorization } });
    expect(wrongMethod.status).toBe(404);
    expect(upstream.requests).toHaveLength(0);

    const response = await fetch(url, { ...request, headers: { ...request.headers, Authorization } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(response.headers.get("X-TTS-Voice")).toBe("403010");
    expect(response.headers.get("X-TTS-Chars")).toBe("5");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(audio);
    expect(upstream.requests).toMatchObject([{
      method: "POST",
      url: "/api/ai/v1/audio/speech",
      headers: { authorization: "Bearer mul_test_pat" },
      body,
    }]);
  });

  it("streams SSE chunks without buffering", async () => {
    let releaseSecondChunk: (() => void) | null = null;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.flushHeaders();
      res.write("data: {\"delta\":\"hello\"}\n\n");
      void secondChunkGate.then(() => {
        res.write("data: {\"delta\":\"world\"}\n\n");
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    );

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: `http://127.0.0.1:${addr.port}` });
    proxy.setAuthToken("mul_sse_pat");
    expect(proxy.getInFlightCount()).toBe(0);

    const received: string[] = [];
    let countDuringStream: number | undefined;
    await new Promise<void>((resolve, reject) => {
      const parsed = new URL(`${proxy.getBaseUrl()}/v1/chat/completions`);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname,
          method: "POST",
          headers: {
            Authorization: `Bearer ${proxy.getLocalToken()}`,
            "Content-Type": "application/json",
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers["content-type"]).toContain("text/event-stream");
          res.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8");
            received.push(text);
            // First chunk MUST arrive before we release the second chunk.
            if (text.includes("hello") && releaseSecondChunk) {
              countDuringStream = proxy.getInFlightCount();
              const fn = releaseSecondChunk;
              releaseSecondChunk = null;
              fn();
            }
          });
          res.on("end", () => resolve());
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ stream: true }));
    });

    const combined = received.join("");
    expect(countDuringStream).toBe(1);
    expect(proxy.getInFlightCount()).toBe(0);
    expect(combined).toContain("hello");
    expect(combined).toContain("world");
    expect(combined).toContain("[DONE]");
  });

  it("aborts the upstream request immediately when the local client disconnects mid-stream", async () => {
    let markUpstreamAborted: (() => void) | null = null;
    const upstreamAborted = new Promise<void>((resolve) => {
      markUpstreamAborted = resolve;
    });

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write("data: {\"delta\":\"chunk1\"}\n\n");
      res.on("close", () => {
        if (!res.writableEnded) {
          markUpstreamAborted?.();
        }
      });
      req.on("aborted", () => {
        markUpstreamAborted?.();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    );

    const proxy = new LocalAiProxy({ caCertPath: null });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: `http://127.0.0.1:${addr.port}` });
    proxy.setAuthToken("mul_abort_pat");

    let countBeforeAbort: number | undefined;
    const parsed = new URL(`${proxy.getBaseUrl()}/v1/chat/completions`);
    const clientReq = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          Authorization: `Bearer ${proxy.getLocalToken()}`,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        res.once("data", () => {
          countBeforeAbort = proxy.getInFlightCount();
          // Disconnect abruptly after receiving the first SSE chunk.
          clientReq.destroy();
          res.destroy();
        });
      },
    );
    clientReq.on("error", () => undefined);
    clientReq.end(JSON.stringify({ stream: true }));

    // Upstream must observe the disconnect promptly (not hang until timeout).
    await Promise.race([
      upstreamAborted,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Upstream was not aborted")), 3000),
      ),
    ]);
    expect(countBeforeAbort).toBe(1);
    expect(proxy.getInFlightCount()).toBe(0);
  });

  it("ignores HTTP_PROXY/HTTPS_PROXY env vars and supports injected createConnection", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ direct: true }));
    });
    cleanups.push(() => upstream.close());

    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    cleanups.push(async () => {
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttpsProxy;
    });

    let customConnectionCalls = 0;
    const proxy = new LocalAiProxy({
      caCertPath: null,
      createConnection: (options, callback) => {
        customConnectionCalls += 1;
        return net.createConnection(
          options as net.NetConnectOpts,
          callback as (() => void) | undefined,
        );
      },
    });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    proxy.setUpstreamConfig({ serverUrl: upstream.url });
    proxy.setAuthToken("mul_direct_pat");

    const res = await httpJsonRequest(`${proxy.getBaseUrl()}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${proxy.getLocalToken()}` },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ direct: true });
    expect(customConnectionCalls).toBe(1);
  });
});
