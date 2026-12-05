// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createElectronNetTransport,
  extractHostnameFromHost,
  normalizeCertificateHostname,
  type ElectronNetApi,
  type ElectronNetTransport,
} from "./electron-net";

type Listener = (...args: any[]) => void;

class FakeEmitter {
  private listeners = new Map<string, Listener[]>();

  on(event: string, listener: Listener): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }
}

class FakeRequest extends FakeEmitter {
  end = vi.fn();
  abort = vi.fn();
  write = vi.fn();
  followRedirect = vi.fn();

  constructor(readonly options: Record<string, unknown>) {
    super();
  }
}

class FakeResponse extends FakeEmitter {
  constructor(
    readonly statusCode: number,
    readonly headers: Record<string, string | string[]> = {},
  ) {
    super();
  }
}

type VerifyProc = (
  request: { hostname: string },
  callback: (result: number) => void,
) => void;

interface Harness {
  transport: ElectronNetTransport;
  requests: FakeRequest[];
  fromPartition: ReturnType<typeof vi.fn>;
  sessions: Map<string, { setCertificateVerifyProc: ReturnType<typeof vi.fn> }>;
  verifyProcs: Map<string, VerifyProc>;
  lastRequest: () => FakeRequest;
}

function createHarness(): Harness {
  const requests: FakeRequest[] = [];
  const sessions = new Map<
    string,
    { setCertificateVerifyProc: ReturnType<typeof vi.fn> }
  >();
  const verifyProcs = new Map<string, VerifyProc>();

  const fromPartition = vi.fn((partition: string) => {
    let session = sessions.get(partition);
    if (!session) {
      const created = { setCertificateVerifyProc: vi.fn() };
      created.setCertificateVerifyProc.mockImplementation((proc: VerifyProc) => {
        verifyProcs.set(partition, proc);
      });
      session = created;
      sessions.set(partition, session);
    }
    return session;
  });

  const api = {
    net: {
      request: (options: Record<string, unknown>) => {
        const request = new FakeRequest(options);
        requests.push(request);
        return request;
      },
    },
    session: { fromPartition },
  } as unknown as ElectronNetApi;

  return {
    transport: createElectronNetTransport(api),
    requests,
    fromPartition,
    sessions,
    verifyProcs,
    lastRequest: () => {
      const request = requests.at(-1);
      if (!request) throw new Error("no request created");
      return request;
    },
  };
}

const fetchOptions = {
  maxBytes: 1024,
  timeoutMs: 5000,
  allowSelfSignedCert: false,
  expectedHost: "nas.example.internal:8443",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("normalizeCertificateHostname", () => {
  it("trims, lowercases, and unwraps IPv6 brackets", () => {
    expect(normalizeCertificateHostname("  NAS.Example.Internal  ")).toBe(
      "nas.example.internal",
    );
    expect(normalizeCertificateHostname("[::1]")).toBe("::1");
    expect(normalizeCertificateHostname("127.0.0.1")).toBe("127.0.0.1");
  });
});

describe("extractHostnameFromHost", () => {
  it("drops the port for IPv4, IPv6, and named hosts", () => {
    expect(extractHostnameFromHost("127.0.0.1:13000")).toBe("127.0.0.1");
    expect(extractHostnameFromHost("[::1]:13000")).toBe("::1");
    expect(extractHostnameFromHost("NAS.Example.Internal:8443")).toBe(
      "nas.example.internal",
    );
  });

  it("returns an empty string for invalid input", () => {
    expect(extractHostnameFromHost("")).toBe("");
    expect(extractHostnameFromHost("not a host")).toBe("");
    expect(extractHostnameFromHost("host:port:bad")).toBe("");
  });
});

describe("session selection", () => {
  it("always uses the strict partition when self-signed trust is off", async () => {
    const harness = createHarness();
    const promise = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const request = harness.lastRequest();

    expect(request.options.session).toBe(
      harness.sessions.get("bayclaw-net-strict"),
    );
    expect(request.options).toMatchObject({
      method: "GET",
      url: "https://nas.example.internal:8443/api/config",
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      bypassCustomProtocolHandlers: true,
    });
    expect(harness.sessions.get("bayclaw-net-strict")?.setCertificateVerifyProc)
      .not.toHaveBeenCalled();

    request.emit("error", new Error("boom"));
    await promise.catch(() => undefined);
  });

  it("scopes self-signed trust to the exact host and installs it once", async () => {
    const harness = createHarness();
    const target = "https://nas.example.internal:8443/api/config";
    const options = { ...fetchOptions, allowSelfSignedCert: true };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const promise = harness.transport.fetchText(target, options);
      const request = harness.lastRequest();
      expect(request.options.session).toBe(
        harness.sessions.get("bayclaw-net-insecure:nas.example.internal"),
      );
      const response = new FakeResponse(200);
      request.emit("response", response);
      response.emit("data", Buffer.from("{}"));
      response.emit("end");
      await promise;
    }

    const insecure = harness.sessions.get(
      "bayclaw-net-insecure:nas.example.internal",
    );
    expect(insecure?.setCertificateVerifyProc).toHaveBeenCalledTimes(1);

    const proc = harness.verifyProcs.get(
      "bayclaw-net-insecure:nas.example.internal",
    );
    if (!proc) throw new Error("verify proc not installed");

    const approve = vi.fn();
    proc({ hostname: "NAS.Example.Internal" }, approve);
    expect(approve).toHaveBeenCalledWith(0);

    const reject = vi.fn();
    proc({ hostname: "evil.example.com" }, reject);
    expect(reject).toHaveBeenCalledWith(-3);
  });

  it("fails closed for a mismatched port or host", async () => {
    const harness = createHarness();
    const options = { ...fetchOptions, allowSelfSignedCert: true };

    const portMismatch = harness.transport.fetchText(
      "https://nas.example.internal:9443/api/config",
      options,
    );
    expect(harness.lastRequest().options.session).toBe(
      harness.sessions.get("bayclaw-net-strict"),
    );
    harness.lastRequest().emit("error", new Error("boom"));
    await portMismatch.catch(() => undefined);

    const hostMismatch = harness.transport.fetchText(
      "https://other.example.com:8443/api/config",
      options,
    );
    expect(harness.lastRequest().options.session).toBe(
      harness.sessions.get("bayclaw-net-strict"),
    );
    harness.lastRequest().emit("error", new Error("boom"));
    await hostMismatch.catch(() => undefined);

    expect(
      harness.sessions.get("bayclaw-net-strict")?.setCertificateVerifyProc,
    ).not.toHaveBeenCalled();
    expect(
      harness.fromPartition.mock.calls.some(([partition]) =>
        String(partition).startsWith("bayclaw-net-insecure:"),
      ),
    ).toBe(false);
  });
});

describe("fetchText", () => {
  it("collects the response body even when ClientRequest emits finish/close after end()", async () => {
    const harness = createHarness();
    const promise = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(200);

    // Real Electron's Writable-backed ClientRequest emits finish + close on
    // upload completion before response headers arrive.
    request.emit("finish");
    request.emit("close");
    request.emit("response", response);
    response.emit("data", Buffer.from('{"collab'));
    response.emit("data", Buffer.from('_space_host":"nas"}'));
    response.emit("end");
    response.emit("close");

    await expect(promise).resolves.toEqual({
      status: 200,
      body: '{"collab_space_host":"nas"}',
      location: undefined,
    });
    expect(request.end).toHaveBeenCalledTimes(1);
  });

  it("returns a redirect event without following it", async () => {
    const harness = createHarness();
    const promise = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const request = harness.lastRequest();

    request.emit("redirect", 307, "GET", "/next", { location: "/next" });

    await expect(promise).resolves.toEqual({
      status: 307,
      body: "",
      location: "/next",
    });
    expect(request.abort).toHaveBeenCalledTimes(1);
    expect(request.followRedirect).not.toHaveBeenCalled();
  });

  it("rejects a body over maxBytes and aborts", async () => {
    const harness = createHarness();
    const promise = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      { ...fetchOptions, maxBytes: 4 },
    );
    const request = harness.lastRequest();

    const rejection = expect(promise).rejects.toThrow(
      "Response exceeds the maximum size",
    );
    const response = new FakeResponse(200);
    request.emit("response", response);
    response.emit("data", Buffer.from("12345"));

    await rejection;
    expect(request.abort).toHaveBeenCalled();
  });

  it("times out and aborts", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const promise = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      { ...fetchOptions, timeoutMs: 1000 },
    );

    const rejection = expect(promise).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    expect(harness.lastRequest().abort).toHaveBeenCalled();
  });

  it("rejects on request errors, aborts, and premature close", async () => {
    const harness = createHarness();

    const errored = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const erroredRejection = expect(errored).rejects.toThrow("socket hang up");
    harness.lastRequest().emit("error", new Error("socket hang up"));
    await erroredRejection;

    const aborted = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const abortedRejection = expect(aborted).rejects.toThrow(
      "Connection closed before response completed",
    );
    const abortedRequest = harness.lastRequest();
    abortedRequest.emit("response", new FakeResponse(200));
    abortedRequest.emit("abort");
    await abortedRejection;

    const closed = harness.transport.fetchText(
      "https://nas.example.internal:8443/api/config",
      fetchOptions,
    );
    const closedRejection = expect(closed).rejects.toThrow(
      "Connection closed before response completed",
    );
    const closedResponse = new FakeResponse(200);
    harness.lastRequest().emit("response", closedResponse);
    closedResponse.emit("close");
    await closedRejection;
  });
});

describe("fetchServerConfig", () => {
  it("wraps fetchText with defaults and returns status/body only", async () => {
    const harness = createHarness();
    const promise = harness.transport.fetchServerConfig(
      "https://nas.example.internal:8443/api/config",
      { allowSelfSignedCert: false, expectedHost: "nas.example.internal:8443" },
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(200);
    request.emit("response", response);
    response.emit("data", Buffer.from("{}"));
    response.emit("end");

    await expect(promise).resolves.toEqual({ status: 200, body: "{}" });
  });
});

describe("requestJson", () => {
  const baseOptions = {
    method: "POST" as const,
    headers: {
      Cookie: "multica_auth=abc",
      "X-CSRF-Token": "csrf",
      "Content-Type": "application/json",
    },
    body: '{"profile_name":"p"}',
    allowSelfSignedCert: false,
    expectedHost: "nas.example.internal:8443",
  };

  it("sends the method, headers, and body and refuses redirects", async () => {
    const harness = createHarness();
    const promise = harness.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      baseOptions,
    );
    const request = harness.lastRequest();

    expect(request.options).toMatchObject({
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: baseOptions.headers,
    });
    expect(request.write).toHaveBeenCalledWith(baseOptions.body);

    const response = new FakeResponse(200);
    request.emit("response", response);
    response.emit("data", Buffer.from('{"ok":true}'));
    response.emit("end");

    await expect(promise).resolves.toEqual({ status: 200, body: '{"ok":true}' });
    expect(request.followRedirect).not.toHaveBeenCalled();
  });

  it("returns non-2xx statuses for the caller to interpret", async () => {
    const harness = createHarness();
    const promise = harness.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      baseOptions,
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(401);
    request.emit("response", response);
    response.emit("end");

    await expect(promise).resolves.toEqual({ status: 401, body: "" });
  });

  it("rejects a redirect event without following it", async () => {
    const harness = createHarness();
    const promise = harness.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      baseOptions,
    );
    const request = harness.lastRequest();
    request.emit("redirect", 302, "POST", "https://evil.example.com/x", {});

    await expect(promise).rejects.toThrow("Unexpected redirect");
    expect(request.abort).toHaveBeenCalled();
    expect(request.followRedirect).not.toHaveBeenCalled();
  });

  it("times out, enforces maxBytes, and rejects transport errors", async () => {
    vi.useFakeTimers();
    const timedOut = createHarness();
    const timeoutPromise = timedOut.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      { ...baseOptions, timeoutMs: 1000 },
    );
    const timeoutRejection = expect(timeoutPromise).rejects.toThrow("Request timed out");
    await vi.advanceTimersByTimeAsync(1000);
    await timeoutRejection;
    expect(timedOut.lastRequest().abort).toHaveBeenCalled();

    vi.useRealTimers();
    const oversized = createHarness();
    const bigPromise = oversized.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      { ...baseOptions, maxBytes: 4 },
    );
    const bigRejection = expect(bigPromise).rejects.toThrow(
      "Response exceeds the maximum size",
    );
    const bigResponse = new FakeResponse(200);
    oversized.lastRequest().emit("response", bigResponse);
    bigResponse.emit("data", Buffer.from("12345"));
    await bigRejection;

    const errored = createHarness();
    const errorPromise = errored.transport.requestJson(
      "https://nas.example.internal:8443/api/desktop/session-link",
      baseOptions,
    );
    const errorRejection = expect(errorPromise).rejects.toThrow("socket hang up");
    errored.lastRequest().emit("error", new Error("socket hang up"));
    await errorRejection;
  });
});

function drain<T>(promise: Promise<T>): Promise<T | "pending"> {
  return Promise.race([
    promise,
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 0)),
  ]);
}

describe("openUpdateStream", () => {
  const streamOptions = {
    timeoutMs: 5000,
    allowSelfSignedCert: false,
    expectedHost: "nas.example.internal:8443",
  };

  async function openStream(harness: Harness) {
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      streamOptions,
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(200);
    request.emit("response", response);
    const outcome = await promise;
    if (!("stream" in outcome)) throw new Error("expected a stream");
    return { outcome, request, response, stream: outcome.stream };
  }

  it("buffers chunks emitted before start() and delivers end", async () => {
    const harness = createHarness();
    const { stream, response, request } = await openStream(harness);

    expect(stream.headers).toEqual({});
    // Events fire after resolve() but before start(): they must not be lost.
    response.emit("data", Buffer.from("early-a"));
    response.emit("data", Buffer.from("early-b"));
    response.emit("end");

    const chunks: string[] = [];
    const onEnd = vi.fn();
    const onError = vi.fn();
    stream.start({
      onData: (chunk) => chunks.push(chunk.toString()),
      onEnd,
      onError,
    });

    expect(chunks).toEqual(["early-a", "early-b"]);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(request.abort).not.toHaveBeenCalled();
  });

  it("clears the inactivity timer once the stream ends", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      { ...streamOptions, timeoutMs: 1000 },
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(200);
    request.emit("response", response);
    const outcome = await promise;
    if (!("stream" in outcome)) throw new Error("expected a stream");

    const onError = vi.fn();
    const onEnd = vi.fn();
    outcome.stream.start({ onData: vi.fn(), onEnd, onError });
    response.emit("data", Buffer.from("a"));
    response.emit("end");

    await vi.advanceTimersByTimeAsync(5000);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("returns a redirect without following it", async () => {
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      streamOptions,
    );
    const request = harness.lastRequest();

    request.emit("redirect", 302, "GET", "/downloads/b.zip", {});

    await expect(promise).resolves.toEqual({ redirect: "/downloads/b.zip" });
    expect(request.abort).toHaveBeenCalledTimes(1);
    expect(request.followRedirect).not.toHaveBeenCalled();
  });

  it("rejects a non-2xx response", async () => {
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      streamOptions,
    );
    const request = harness.lastRequest();
    request.emit("response", new FakeResponse(500));

    await expect(promise).rejects.toThrow("HTTP 500");
    expect(request.abort).toHaveBeenCalled();
  });

  it("errors when the response closes or aborts before end", async () => {
    const harness = createHarness();

    const first = await openStream(harness);
    const firstError = vi.fn();
    first.stream.start({ onData: vi.fn(), onEnd: vi.fn(), onError: firstError });
    first.request.emit("finish");
    first.request.emit("close");
    expect(firstError).not.toHaveBeenCalled();
    first.response.emit("close");
    expect(firstError).toHaveBeenCalledWith(
      new Error("Download connection closed before transfer completed"),
    );

    const second = await openStream(harness);
    const secondError = vi.fn();
    second.stream.start({ onData: vi.fn(), onEnd: vi.fn(), onError: secondError });
    second.response.emit("aborted");
    expect(secondError).toHaveBeenCalledWith(
      new Error("Download connection closed before transfer completed"),
    );
  });

  it("times out when the stream stalls and resets on chunks", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      { ...streamOptions, timeoutMs: 1000 },
    );
    const request = harness.lastRequest();
    const response = new FakeResponse(200);
    request.emit("response", response);
    const outcome = await promise;
    if (!("stream" in outcome)) throw new Error("expected a stream");

    const onError = vi.fn();
    const chunks: string[] = [];
    outcome.stream.start({
      onData: (chunk) => chunks.push(chunk.toString()),
      onEnd: vi.fn(),
      onError,
    });

    await vi.advanceTimersByTimeAsync(700);
    response.emit("data", Buffer.from("still here"));
    await vi.advanceTimersByTimeAsync(700);
    expect(onError).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(400);
    expect(onError).toHaveBeenCalledWith(new Error("Download timed out"));
    expect(chunks).toEqual(["still here"]);
    expect(request.abort).toHaveBeenCalled();
  });

  it("destroy() aborts and suppresses later callbacks", async () => {
    const harness = createHarness();
    const { stream, request, response } = await openStream(harness);

    const onData = vi.fn();
    const onEnd = vi.fn();
    const onError = vi.fn();
    stream.start({ onData, onEnd, onError });

    stream.destroy();
    response.emit("data", Buffer.from("late"));
    response.emit("end");
    response.emit("error", new Error("late error"));

    expect(request.abort).toHaveBeenCalledTimes(1);
    expect(onData).not.toHaveBeenCalled();
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps the open promise pending until the response arrives", async () => {
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      streamOptions,
    );
    await expect(drain(promise)).resolves.toBe("pending");
    harness.lastRequest().emit("response", new FakeResponse(200));
    await expect(promise).resolves.toHaveProperty("stream");
  });

  it("times out if response headers never arrive", async () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const promise = harness.transport.openUpdateStream(
      "https://nas.example.internal:8443/downloads/a.zip",
      { ...streamOptions, timeoutMs: 1000 },
    );

    const rejection = expect(promise).rejects.toThrow("Download timed out");
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    expect(harness.lastRequest().abort).toHaveBeenCalledTimes(1);
  });

  it("stops replaying early buffered events if onData destroys the stream", async () => {
    const harness = createHarness();
    const { stream, response, request } = await openStream(harness);

    response.emit("data", Buffer.from("chunk-1"));
    response.emit("data", Buffer.from("chunk-2"));
    response.emit("end");

    const received: string[] = [];
    const onEnd = vi.fn();
    const onError = vi.fn();
    stream.start({
      onData: (chunk) => {
        received.push(chunk.toString());
        stream.destroy();
      },
      onEnd,
      onError,
    });

    expect(received).toEqual(["chunk-1"]);
    expect(onEnd).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(request.abort).toHaveBeenCalledTimes(1);
  });
});
