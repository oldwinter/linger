import { channel as diagnosticsChannel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("captures X-oMLX-Request-ID from loopback streaming headers before body completion and emits started/first_token/ended", async () => {
  const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(
    new URL("../tools/pi-mcp.mjs", import.meta.url).href
  );

  const hooks = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => void>
  >();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => void) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
    },
  };
  const emit = (name: string, event: unknown, ctx?: unknown) => {
    for (const fn of hooks.get(name) ?? []) {
      fn(event, ctx);
    }
  };

  expect(registerOMLXRequestTracking(pi)).toBe(true);

  let releaseBody!: () => void;
  const bodyGate = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });

  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "X-oMLX-Request-ID": "chatcmpl-om1-live-77",
    });
    res.flushHeaders();
    void bodyGate.then(() => {
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const frames: Array<{
    state: string;
    requestId?: string;
    model?: string;
    baseUrl?: string;
  }> = [];
  const ctx = {
    model: {
      provider: "localmodels-lib-omlx-qwen35",
      id: "Qwen3.5-9B-MLX-4bit",
      api: "openai-completions",
      baseUrl,
    },
    ui: {
      setStatus(key: string, text: string) {
        if (key === OMLX_REQUEST_STATUS_KEY) {
          frames.push(JSON.parse(text));
        }
      },
    },
  };

  try {
    emit("agent_start", {}, ctx);
    emit("before_provider_request", { payload: { stream: true } }, ctx);

    const fetchPromise = fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });

    // Wait for HTTP response headers (before SSE body completes).
    const resp = await fetchPromise;
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      state: "started",
      requestId: "chatcmpl-om1-live-77",
      model: "Qwen3.5-9B-MLX-4bit",
      baseUrl,
    });

    // First output token emits first_token once.
    emit(
      "message_update",
      { assistantMessageEvent: { type: "text_delta", delta: "Hi" } },
      ctx,
    );
    emit(
      "message_update",
      { assistantMessageEvent: { type: "text_delta", delta: "!" } },
      ctx,
    );
    expect(frames.filter((f) => f.state === "first_token")).toHaveLength(1);

    releaseBody();
    await resp.text();
    emit("message_end", { message: { role: "assistant" } }, ctx);
    expect(
      frames.some(
        (f) => f.state === "ended" && f.requestId === "chatcmpl-om1-live-77",
      ),
    ).toBe(true);
  } finally {
    releaseBody();
    emit("session_shutdown", {}, ctx);
    server.close();
  }
});

it("isolates overlapping concurrent loopback oMLX POST streams across out-of-order completion and stream errors", async () => {
  const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(
    new URL("../tools/pi-mcp.mjs", import.meta.url).href
  );

  const hooks = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => void>
  >();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => void) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
    },
  };
  const emit = (name: string, event: unknown, ctx?: unknown) => {
    for (const fn of hooks.get(name) ?? []) {
      fn(event, ctx);
    }
  };

  expect(registerOMLXRequestTracking(pi)).toBe(true);

  const gates = new Map<string, () => void>();
  const makeGate = (name: string) =>
    new Promise<void>((resolve) => {
      gates.set(name, resolve);
    });
  const waitGate = (name: string) => makeGate(name);

  let holdBodyA = waitGate("bodyA");
  let holdBodyB = waitGate("bodyB");
  let holdHeadersA2 = waitGate("headersA2");
  let holdBodyA2 = waitGate("bodyA2");
  let resolveReqA2Arrived!: () => void;
  const reqA2Arrived = new Promise<void>((resolve) => {
    resolveReqA2Arrived = resolve;
  });

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        tag?: string;
      };
      switch (parsed.tag) {
        case "A":
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "X-oMLX-Request-ID": "req-A",
          });
          res.flushHeaders();
          void holdBodyA.then(() => {
            res.write("data: [DONE]\n\n");
            res.end();
          });
          break;
        case "B":
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "X-oMLX-Request-ID": "req-B",
          });
          res.flushHeaders();
          void holdBodyB.then(() => {
            res.write("data: [DONE]\n\n");
            res.end();
          });
          break;
        case "A2":
          resolveReqA2Arrived();
          void holdHeadersA2.then(() => {
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              "X-oMLX-Request-ID": "req-A2",
            });
            res.flushHeaders();
            void holdBodyA2.then(() => {
              res.write("data: [DONE]\n\n");
              res.end();
            });
          });
          break;
        case "B2-error":
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "X-oMLX-Request-ID": "req-B2-err",
          });
          res.flushHeaders();
          // Abruptly reset socket mid-stream to trigger undici:request:error.
          setTimeout(() => {
            res.destroy(new Error("simulated stream drop"));
          }, 10);
          break;
        default:
          res.writeHead(404);
          res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const frames: Array<{
    state: string;
    requestId?: string;
    model?: string;
    baseUrl?: string;
  }> = [];
  const ctx = {
    model: {
      provider: "localmodels-lib-omlx-qwen35",
      id: "Qwen3.5-9B-MLX-4bit",
      api: "openai-completions",
      baseUrl,
    },
    ui: {
      setStatus(key: string, text: string) {
        if (key === OMLX_REQUEST_STATUS_KEY) {
          frames.push(JSON.parse(text));
        }
      },
    },
  };

  try {
    // Part 1: Two concurrent streams with out-of-order completion (req-B finishes first).
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    emit("before_provider_request", { payload: { stream: true } }, ctx);

    const [respA, respB] = await Promise.all([
      fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag: "A" }),
      }),
      fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tag: "B" }),
      }),
    ]);

    const startedIds1 = frames
      .filter((f) => f.state === "started")
      .map((f) => f.requestId);
    expect(startedIds1).toContain("req-A");
    expect(startedIds1).toContain("req-B");
    expect(frames.filter((f) => f.state === "started")).toHaveLength(2);
    expect(frames.filter((f) => f.state === "ended")).toHaveLength(0);

    // Finish B first; A must remain open and NOT ended.
    gates.get("bodyB")?.();
    await respB.text();
    expect(
      frames.filter((f) => f.state === "ended").map((f) => f.requestId),
    ).toEqual(["req-B"]);

    // Now finish A; A emits its own ended event cleanly.
    gates.get("bodyA")?.();
    await respA.text();
    expect(
      frames.filter((f) => f.state === "ended").map((f) => f.requestId),
    ).toEqual(["req-B", "req-A"]);

    // Part 2: Stream B2 errors mid-flight while stream A2 has not even received
    // headers yet; B2's error must NOT tear down A2's tracking or listeners.
    frames.length = 0;
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    emit("before_provider_request", { payload: { stream: true } }, ctx);

    const fetchA2 = fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tag: "A2" }),
    });
    await reqA2Arrived;

    const respB2 = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tag: "B2-error" }),
    });
    await expect(respB2.text()).rejects.toThrow();

    // B2 emitted started + ended on error; listeners MUST still be live for A2.
    expect(frames).toContainEqual({
      state: "started",
      requestId: "req-B2-err",
      model: "Qwen3.5-9B-MLX-4bit",
      baseUrl,
    });
    expect(frames).toContainEqual({
      state: "ended",
      requestId: "req-B2-err",
    });

    // Release A2 headers and body; A2 MUST still capture req-A2 and emit ended.
    gates.get("headersA2")?.();
    const respA2 = await fetchA2;
    expect(frames).toContainEqual({
      state: "started",
      requestId: "req-A2",
      model: "Qwen3.5-9B-MLX-4bit",
      baseUrl,
    });

    gates.get("bodyA2")?.();
    await respA2.text();
    expect(frames).toContainEqual({
      state: "ended",
      requestId: "req-A2",
    });
  } finally {
    gates.get("bodyA")?.();
    gates.get("bodyB")?.();
    gates.get("headersA2")?.();
    gates.get("bodyA2")?.();
    holdBodyA = Promise.resolve();
    holdBodyB = Promise.resolve();
    holdHeadersA2 = Promise.resolve();
    holdBodyA2 = Promise.resolve();
    emit("session_shutdown", {}, ctx);
    server.close();
  }
});

it("enforces strict loopback URL checks in all X-oMLX-Cache* hooks (pi-mcp, compaction, and embedded one-shot extensions)", async () => {
  const {
    OMLX_CACHE_HEADER,
    OMLX_CACHE_OFF,
    OMLX_CACHE_STORE_HEADER,
    OMLX_CACHE_STORE_OFF,
    registerCompactionGuard,
    registerOMLXCacheOffHooks,
  } = await import(new URL("../tools/pi-mcp.mjs", import.meta.url).href);

  const hooks = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => void>
  >();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: unknown) => void) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
    },
  };
  expect(registerOMLXCacheOffHooks(pi)).toBe(true);

  const invokeCacheOff = (
    model: Record<string, unknown>,
    eventExtra?: Record<string, unknown>,
  ) => {
    const headers: Record<string, string> = {};
    for (const fn of hooks.get("before_provider_headers") ?? []) {
      fn({ headers, ...eventExtra }, { model });
    }
    return headers;
  };

  // Verified loopback oMLX targets receive both X-oMLX-Cache and X-oMLX-Cache-Store.
  for (const loopbackUrl of [
    "http://127.0.0.1:8000/v1",
    "http://localhost:8000/v1",
    "http://[::1]:8000/v1",
    "https://127.0.0.1:8443/v1",
  ]) {
    const headers = invokeCacheOff({
      provider: "localmodels-lib-omlx-qwen35",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: loopbackUrl,
    });
    expect(headers[OMLX_CACHE_HEADER]).toBe(OMLX_CACHE_OFF);
    expect(headers[OMLX_CACHE_STORE_HEADER]).toBe(OMLX_CACHE_STORE_OFF);
  }

  // Non-loopback, missing, unparseable, or proxy-path targets MUST receive ZERO
  // X-oMLX-Cache* headers even when provider/engine claims "omlx".
  for (const rejectedModel of [
    {
      provider: "omlx",
      engine: "omlx",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "https://api.example.com/v1",
    },
    {
      provider: "omlx",
      engine: "omlx",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "http://192.168.1.50:8000/v1",
    },
    {
      provider: "localmodels-lib-omlx-qwen35",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "http://127.0.0.1.evil.com:8000/v1",
    },
    {
      provider: "localmodels-lib-omlx-qwen35",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "http://127.0.0.1:8000/p/openai/v1",
    },
    {
      provider: "omlx",
      engine: "omlx",
      id: "Qwen3.5-9B-MLX-4bit",
    },
    {
      provider: "omlx",
      engine: "omlx",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "not-a-valid-url",
    },
    {
      provider: "openai",
      id: "gpt-4o",
      baseUrl: "https://api.openai.com/v1",
    },
  ]) {
    const headers = invokeCacheOff(rejectedModel);
    expect(headers[OMLX_CACHE_HEADER]).toBeUndefined();
    expect(headers[OMLX_CACHE_STORE_HEADER]).toBeUndefined();
  }

  // Mismatched non-loopback or cross-origin loopback event.url must fail closed
  // even when model.baseUrl is loopback (e.g. :8000 vs :9000, 127.0.0.1 vs ::1).
  for (const mismatchedEventUrl of [
    "https://api.example.com/v1/chat/completions",
    "http://127.0.0.1:9000/v1/chat/completions",
    "http://[::1]:8000/v1/chat/completions",
    "http://localhost:8000/v1/chat/completions",
    "https://127.0.0.1:8000/v1/chat/completions",
  ]) {
    const mismatchedHeaders = invokeCacheOff(
      {
        provider: "omlx",
        id: "Qwen3.5-9B-MLX-4bit",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      { url: mismatchedEventUrl },
    );
    expect(mismatchedHeaders[OMLX_CACHE_HEADER]).toBeUndefined();
    expect(mismatchedHeaders[OMLX_CACHE_STORE_HEADER]).toBeUndefined();
  }
  const matchingOriginHeaders = invokeCacheOff(
    {
      provider: "omlx",
      id: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "http://127.0.0.1:8000/v1",
    },
    { url: "http://127.0.0.1:8000/v1/chat/completions" },
  );
  expect(matchingOriginHeaders[OMLX_CACHE_HEADER]).toBe(OMLX_CACHE_OFF);
  expect(matchingOriginHeaders[OMLX_CACHE_STORE_HEADER]).toBe(
    OMLX_CACHE_STORE_OFF,
  );

  // Compaction guard MUST also fail closed for non-loopback URLs even with provider="omlx".
  const compactHooks = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<unknown>
  >();
  let capturedRemoteCompactOpts:
    | { headers?: Record<string, string> }
    | undefined;
  registerCompactionGuard(
    {
      on(
        name: string,
        handler: (event: unknown, ctx: unknown) => Promise<unknown>,
      ) {
        compactHooks.set(name, handler);
      },
    },
    {
      compactFn: async (
        _prep: unknown,
        model: unknown,
        _a: unknown,
        _b: unknown,
        _c: unknown,
        _d: unknown,
        _e: unknown,
        streamFn: (
          m: unknown,
          ctx: unknown,
          opts: { headers?: Record<string, string> },
        ) => Promise<{ result: () => Promise<unknown> }>,
      ) => {
        const s = await streamFn(model, {}, { headers: { "X-Keep": "1" } });
        await s.result();
        return { summary: "ok", firstKeptEntryId: "e1", tokensBefore: 100 };
      },
    },
  );
  const beforeCompact = compactHooks.get("session_before_compact");
  expect(beforeCompact).toBeTypeOf("function");
  await beforeCompact?.(
    {
      reason: "threshold",
      preparation: {
        messagesToSummarize: [{ role: "user", content: "hello" }],
        turnPrefixMessages: [],
        previousSummary: "",
        tokensBefore: 24000,
      },
    },
    {
      model: {
        provider: "omlx",
        engine: "omlx",
        id: "Qwen3.5-9B-MLX-4bit",
        api: "openai-completions",
        baseUrl: "https://api.example.com/v1",
      },
      modelRegistry: {
        streamSimple: async (
          _m: unknown,
          _c: unknown,
          opts: { headers?: Record<string, string> },
        ) => {
          capturedRemoteCompactOpts = opts;
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => ({ stopReason: "stop" }),
          };
        },
      },
    },
  );
  expect(
    capturedRemoteCompactOpts?.headers?.[OMLX_CACHE_STORE_HEADER],
  ).toBeUndefined();
  expect(
    capturedRemoteCompactOpts?.headers?.[OMLX_CACHE_HEADER],
  ).toBeUndefined();

  // Embedded one-shot extensions (pi_omlx_cache_off.mjs and pi_structured_output.mjs)
  // MUST also enforce strict loopback URL checks before setting X-oMLX-Cache*.
  const prevCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF;
  const prevCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
  const tempDir = mkdtempSync(path.join(tmpdir(), "pi-omlx-ext-test-"));
  try {
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const cacheOffUrl = new URL(
      "../local-daemon/internal/provider/native/pi_omlx_cache_off.mjs",
      import.meta.url,
    );
    const { default: registerCacheOffExt } = await import(
      `${cacheOffUrl.href}?t=${Date.now()}`
    );
    const extHooks = new Map<
      string,
      Array<(event: unknown, ctx: unknown) => void>
    >();
    registerCacheOffExt({
      on(name: string, fn: (event: unknown, ctx: unknown) => void) {
        const list = extHooks.get(name) ?? [];
        list.push(fn);
        extHooks.set(name, list);
      },
    });
    const runExt = (baseUrl?: string, eventUrl?: string) => {
      const headers: Record<string, string> = {};
      for (const fn of extHooks.get("before_provider_headers") ?? []) {
        fn(
          { headers, ...(eventUrl ? { url: eventUrl } : {}) },
          baseUrl === undefined
            ? undefined
            : { model: { provider: "omlx", baseUrl } },
        );
      }
      return headers;
    };
    expect(runExt("http://127.0.0.1:8000/v1")).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(
      runExt(
        "http://127.0.0.1:8000/v1",
        "http://127.0.0.1:8000/v1/chat/completions",
      ),
    ).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(runExt("http://localhost:8000/v1")).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(runExt("http://[::1]:8000/v1")).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(runExt("https://api.example.com/v1")).toEqual({});
    expect(runExt("http://192.168.1.50:8000/v1")).toEqual({});
    expect(
      runExt(
        "http://127.0.0.1:8000/v1",
        "http://127.0.0.1:9000/v1/chat/completions",
      ),
    ).toEqual({});
    expect(
      runExt(
        "http://127.0.0.1:8000/v1",
        "http://[::1]:8000/v1/chat/completions",
      ),
    ).toEqual({});
    expect(runExt("not-a-url")).toEqual({});
    expect(runExt(undefined)).toEqual({});

    // Copy pi_structured_output.mjs + structured.json into tempDir to test it directly.
    const structuredSrc = readFileSync(
      new URL(
        "../local-daemon/internal/provider/native/pi_structured_output.mjs",
        import.meta.url,
      ),
      "utf8",
    );
    writeFileSync(path.join(tempDir, "structured.json"), "{}");
    const structuredCopy = path.join(tempDir, "pi_structured_output.mjs");
    writeFileSync(structuredCopy, structuredSrc);
    process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = "1";
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const { default: registerStructuredExt } = await import(
      `${pathToFileURL(structuredCopy).href}?t=${Date.now()}`
    );
    const structHooks = new Map<
      string,
      Array<(event: unknown, ctx: unknown) => void>
    >();
    registerStructuredExt({
      on(name: string, fn: (event: unknown, ctx: unknown) => void) {
        const list = structHooks.get(name) ?? [];
        list.push(fn);
        structHooks.set(name, list);
      },
    });
    const runStruct = (baseUrl?: string, eventUrl?: string) => {
      const headers: Record<string, string> = {};
      for (const fn of structHooks.get("before_provider_headers") ?? []) {
        fn(
          { headers, ...(eventUrl ? { url: eventUrl } : {}) },
          baseUrl === undefined
            ? undefined
            : { model: { provider: "omlx", baseUrl } },
        );
      }
      return headers;
    };
    expect(runStruct("http://127.0.0.1:8000/v1")).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(
      runStruct(
        "http://127.0.0.1:8000/v1",
        "http://127.0.0.1:8000/v1/chat/completions",
      ),
    ).toEqual({
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
    expect(runStruct("https://api.example.com/v1")).toEqual({});
    expect(runStruct("http://192.168.1.50:8000/v1")).toEqual({});
    expect(
      runStruct(
        "http://127.0.0.1:8000/v1",
        "http://127.0.0.1:9000/v1/chat/completions",
      ),
    ).toEqual({});
    expect(
      runStruct(
        "http://127.0.0.1:8000/v1",
        "http://[::1]:8000/v1/chat/completions",
      ),
    ).toEqual({});
    expect(runStruct(undefined)).toEqual({});
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    if (prevCacheOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_OFF = prevCacheOff;
    }
    if (prevCacheStoreOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = prevCacheStoreOff;
    }
  }
});

it("unsubscribes undici listeners immediately after request:error, prevents unscoped message_update cross-tagging, and avoids after_provider_response orphan state", async () => {
  const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(
    new URL("../tools/pi-mcp.mjs", import.meta.url).href
  );

  const undiciChannels = [
    "undici:request:create",
    "undici:request:headers",
    "undici:request:trailers",
    "undici:request:error",
  ];
  const anySubscribed = () =>
    undiciChannels.some((name) => diagnosticsChannel(name).hasSubscribers);

  // Obtain a closed loopback port for deterministic ECONNREFUSED request:error.
  const closedServer = createServer();
  await new Promise<void>((resolve) =>
    closedServer.listen(0, "127.0.0.1", resolve),
  );
  const closedPort = (closedServer.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));
  const closedBaseUrl = `http://127.0.0.1:${closedPort}/v1`;

  // 1. pi-mcp.mjs: hasSubscribers === true before error -> === false IMMEDIATELY
  //    after request:error (BEFORE agent_end), and re-subscribes cleanly next request.
  const makePi = () => {
    const hooks = new Map<
      string,
      Array<(event: unknown, ctx: unknown) => void>
    >();
    return {
      pi: {
        on(name: string, handler: (event: unknown, ctx: unknown) => void) {
          const list = hooks.get(name) ?? [];
          list.push(handler);
          hooks.set(name, list);
        },
      },
      emit(name: string, event: unknown, ctx?: unknown) {
        for (const fn of hooks.get(name) ?? []) {
          fn(event, ctx);
        }
      },
    };
  };

  {
    const { pi, emit } = makePi();
    expect(registerOMLXRequestTracking(pi)).toBe(true);
    const frames: Array<{ state: string; requestId?: string }> = [];
    const ctx = {
      model: {
        provider: "localmodels-lib-omlx-qwen35",
        id: "Qwen3.5-9B-MLX-4bit",
        api: "openai-completions",
        baseUrl: closedBaseUrl,
      },
      ui: {
        setStatus(key: string, text: string) {
          if (key === OMLX_REQUEST_STATUS_KEY) {
            frames.push(JSON.parse(text));
          }
        },
      },
    };
    expect(anySubscribed()).toBe(false);
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    expect(anySubscribed()).toBe(true);
    await expect(
      fetch(`${closedBaseUrl}/chat/completions`, {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow();
    // Immediately after request:error (WITHOUT agent_end!), all subscribers are gone.
    expect(anySubscribed()).toBe(false);

    // Sequential follow-up request cleanly re-subscribes and unsubscribes again.
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    expect(anySubscribed()).toBe(true);
    await expect(
      fetch(`${closedBaseUrl}/chat/completions`, {
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow();
    expect(anySubscribed()).toBe(false);
    emit("session_shutdown", {}, ctx);
  }

  // 2. Embedded extensions (pi_omlx_cache_off.mjs & pi_structured_output.mjs):
  //    hasSubscribers === true before error -> === false IMMEDIATELY after request:error.
  const prevCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF;
  const prevCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
  const tempDir = mkdtempSync(path.join(tmpdir(), "pi-omlx-unsub-test-"));
  try {
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const cacheOffUrl = new URL(
      "../local-daemon/internal/provider/native/pi_omlx_cache_off.mjs",
      import.meta.url,
    );
    const { default: registerCacheOffExt } = await import(
      `${cacheOffUrl.href}?unsub=${Date.now()}`
    );
    const structuredSrc = readFileSync(
      new URL(
        "../local-daemon/internal/provider/native/pi_structured_output.mjs",
        import.meta.url,
      ),
      "utf8",
    );
    writeFileSync(path.join(tempDir, "structured.json"), "{}");
    const structuredCopy = path.join(tempDir, "pi_structured_output.mjs");
    writeFileSync(structuredCopy, structuredSrc);
    process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = "1";
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const { default: registerStructuredExt } = await import(
      `${pathToFileURL(structuredCopy).href}?unsub=${Date.now()}`
    );

    for (const registerExt of [registerCacheOffExt, registerStructuredExt]) {
      const { pi, emit } = makePi();
      registerExt(pi);
      const ctx = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "Qwen3.5-9B-MLX-4bit",
          baseUrl: closedBaseUrl,
        },
        ui: { setStatus() {} },
      };
      expect(anySubscribed()).toBe(false);
      emit("before_provider_request", { payload: { stream: true } }, ctx);
      expect(anySubscribed()).toBe(true);
      await expect(
        fetch(`${closedBaseUrl}/chat/completions`, {
          method: "POST",
          body: "{}",
        }),
      ).rejects.toThrow();
      expect(anySubscribed()).toBe(false);
      emit("session_shutdown", {}, ctx);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    if (prevCacheOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_OFF = prevCacheOff;
    }
    if (prevCacheStoreOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = prevCacheStoreOff;
    }
  }

  // 3. Unscoped message_update does NOT cross-tag concurrent streams a & b,
  //    while scoped requestId or unambiguous single stream emits first_token cleanly.
  {
    const { pi, emit } = makePi();
    expect(registerOMLXRequestTracking(pi)).toBe(true);
    const gates = new Map<string, () => void>();
    const holdA = new Promise<void>((r) => gates.set("a", r));
    const holdB = new Promise<void>((r) => gates.set("b", r));
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const tag = (
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tag: string }
        ).tag;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "X-oMLX-Request-ID": `req-${tag}`,
        });
        res.flushHeaders();
        void (tag === "a" ? holdA : holdB).then(() => {
          res.write("data: [DONE]\n\n");
          res.end();
        });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const frames: Array<{ state: string; requestId?: string }> = [];
    const ctx = {
      model: {
        provider: "localmodels-lib-omlx-qwen35",
        id: "Qwen3.5-9B-MLX-4bit",
        api: "openai-completions",
        baseUrl,
      },
      ui: {
        setStatus(key: string, text: string) {
          if (key === OMLX_REQUEST_STATUS_KEY) {
            frames.push(JSON.parse(text));
          }
        },
      },
    };
    try {
      emit("before_provider_request", { payload: { stream: true } }, ctx);
      emit("before_provider_request", { payload: { stream: true } }, ctx);
      const [respA, respB] = await Promise.all([
        fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ tag: "a" }),
        }),
        fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ tag: "b" }),
        }),
      ]);
      expect(frames.filter((f) => f.state === "started")).toHaveLength(2);

      // Unscoped message_update while both a and b are in flight emits 0 first_token events.
      emit(
        "message_update",
        { assistantMessageEvent: { type: "text_delta", delta: "hi" } },
        ctx,
      );
      expect(frames.filter((f) => f.state === "first_token")).toHaveLength(0);

      // Scoped message_update targets ONLY req-a.
      emit(
        "message_update",
        {
          requestId: "req-a",
          assistantMessageEvent: { type: "text_delta", delta: "hi" },
        },
        ctx,
      );
      expect(
        frames.filter((f) => f.state === "first_token").map((f) => f.requestId),
      ).toEqual(["req-a"]);

      // Finish req-a so only req-b remains live; unscoped message_update now emits for req-b.
      gates.get("a")?.();
      await respA.text();
      emit(
        "message_update",
        { assistantMessageEvent: { type: "text_delta", delta: "ok" } },
        ctx,
      );
      expect(
        frames.filter((f) => f.state === "first_token").map((f) => f.requestId),
      ).toEqual(["req-a", "req-b"]);

      gates.get("b")?.();
      await respB.text();
      // Immediately after the final stream closes, all undici listeners are unsubscribed.
      expect(anySubscribed()).toBe(false);
    } finally {
      gates.get("a")?.();
      gates.get("b")?.();
      emit("session_shutdown", {}, ctx);
      server.close();
    }
  }

  // 4. after_provider_response fallback emits started, unsubscribes undici
  //    immediately (zero leaked subscribers), and ends cleanly without orphan state.
  {
    const { pi, emit } = makePi();
    expect(registerOMLXRequestTracking(pi)).toBe(true);
    const frames: Array<{ state: string; requestId?: string }> = [];
    const ctx = {
      model: {
        provider: "localmodels-lib-omlx-qwen35",
        id: "Qwen3.5-9B-MLX-4bit",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      ui: {
        setStatus(key: string, text: string) {
          if (key === OMLX_REQUEST_STATUS_KEY) {
            frames.push(JSON.parse(text));
          }
        },
      },
    };
    emit("before_provider_request", { payload: { stream: true } }, ctx);
    expect(anySubscribed()).toBe(true);
    emit(
      "after_provider_response",
      { headers: { "X-oMLX-Request-ID": "req-fallback-1" } },
      ctx,
    );
    expect(frames).toContainEqual({
      state: "started",
      requestId: "req-fallback-1",
      model: "Qwen3.5-9B-MLX-4bit",
      baseUrl: "http://127.0.0.1:8000/v1",
    });
    // Fallback consumes the pending undici entry so zero subscribers leak.
    expect(anySubscribed()).toBe(false);
    // Single active fallback stream still emits first_token and ends cleanly on reset.
    emit(
      "message_update",
      { assistantMessageEvent: { type: "text_delta", delta: "ok" } },
      ctx,
    );
    expect(frames).toContainEqual({
      state: "first_token",
      requestId: "req-fallback-1",
    });
    emit("message_end", { message: { role: "assistant" } }, ctx);
    expect(frames).toContainEqual({
      state: "ended",
      requestId: "req-fallback-1",
    });
    // Duplicate after_provider_response after message_end does not create an orphan.
    emit(
      "after_provider_response",
      { headers: { "X-oMLX-Request-ID": "req-fallback-orphan" } },
      ctx,
    );
    expect(frames.some((f) => f.requestId === "req-fallback-orphan")).toBe(
      false,
    );
    expect(anySubscribed()).toBe(false);
    emit("session_shutdown", {}, ctx);
  }

  // 5. Codex R3 regression: request:create + single-stream after_provider_response
  //    + request:error MUST clear pendingFallbackConfig so a stray subsequent
  //    after_provider_response("orphan-2") never synthesizes an orphan started frame.
  {
    const { pi, emit } = makePi();
    expect(registerOMLXRequestTracking(pi)).toBe(true);
    const frames: Array<{
      state: string;
      requestId?: string;
      model?: string;
      baseUrl?: string;
    }> = [];
    const ctx = {
      model: {
        provider: "localmodels-lib-omlx-qwen35",
        id: "Qwen3.5-9B-MLX-4bit",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      ui: {
        setStatus(key: string, text: string) {
          if (key === OMLX_REQUEST_STATUS_KEY) {
            frames.push(JSON.parse(text));
          }
        },
      },
    };
    const syntheticReq = {
      origin: "http://127.0.0.1:8000",
      method: "POST",
      path: "/v1/chat/completions",
    };

    emit("before_provider_request", { payload: { stream: true } }, ctx);
    expect(anySubscribed()).toBe(true);
    diagnosticsChannel("undici:request:create").publish({
      request: syntheticReq,
    });
    emit(
      "after_provider_response",
      { headers: { "X-oMLX-Request-ID": "normal-1" } },
      ctx,
    );
    diagnosticsChannel("undici:request:error").publish({
      request: syntheticReq,
      error: new Error("simulated drop"),
    });

    expect(anySubscribed()).toBe(false);
    expect(frames).toEqual([
      {
        state: "started",
        requestId: "normal-1",
        model: "Qwen3.5-9B-MLX-4bit",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      {
        state: "ended",
        requestId: "normal-1",
      },
    ]);

    // Stray after_provider_response without a new before_provider_request MUST be ignored.
    emit(
      "after_provider_response",
      { headers: { "X-oMLX-Request-ID": "orphan-2" } },
      ctx,
    );
    expect(frames).toHaveLength(2);
    expect(frames.some((f) => f.requestId === "orphan-2")).toBe(false);
    expect(anySubscribed()).toBe(false);
    emit("session_shutdown", {}, ctx);
  }
});

it("emits validated published baseUrl including pathname across all three trackers for root, /custom/v1, and /custom/V1 mounts", async () => {
  const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(
    new URL("../tools/pi-mcp.mjs", import.meta.url).href
  );

  const prevCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF;
  const prevCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
  const tempDir = mkdtempSync(path.join(tmpdir(), "pi-omlx-mount-test-"));

  const server = createServer((req, res) => {
    req.resume();
    const reqPath = (req.url ?? "").split("?", 1)[0];
    if (
      reqPath === "/v1/chat/completions" ||
      reqPath === "/custom/v1/chat/completions" ||
      reqPath === "/custom/v1/v1/chat/completions" ||
      reqPath === "/custom/V1/v1/chat/completions" ||
      reqPath === "/custom/v1/v1/responses" ||
      reqPath === "/custom/V1/v1/completions"
    ) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-oMLX-Request-ID": `req-${reqPath.replace(/[^A-Za-z0-9]+/gu, "-")}`,
      });
      res.flushHeaders();
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const cacheOffUrl = new URL(
      "../local-daemon/internal/provider/native/pi_omlx_cache_off.mjs",
      import.meta.url,
    );
    const { default: registerCacheOffExt } = await import(
      `${cacheOffUrl.href}?mount=${Date.now()}`
    );

    const structuredSrc = readFileSync(
      new URL(
        "../local-daemon/internal/provider/native/pi_structured_output.mjs",
        import.meta.url,
      ),
      "utf8",
    );
    writeFileSync(path.join(tempDir, "structured.json"), "{}");
    const structuredCopy = path.join(tempDir, "pi_structured_output.mjs");
    writeFileSync(structuredCopy, structuredSrc);
    process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = "1";
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const { default: registerStructuredExt } = await import(
      `${pathToFileURL(structuredCopy).href}?mount=${Date.now()}`
    );

    const makePi = () => {
      const hooks = new Map<
        string,
        Array<(event: unknown, ctx: unknown) => void>
      >();
      return {
        pi: {
          on(name: string, handler: (event: unknown, ctx: unknown) => void) {
            const list = hooks.get(name) ?? [];
            list.push(handler);
            hooks.set(name, list);
          },
        },
        emit(name: string, event: unknown, ctx?: unknown) {
          for (const fn of hooks.get(name) ?? []) {
            fn(event, ctx);
          }
        },
      };
    };

    const trackers = [
      { name: "pi-mcp", register: registerOMLXRequestTracking },
      { name: "pi_omlx_cache_off", register: registerCacheOffExt },
      { name: "pi_structured_output", register: registerStructuredExt },
    ];

    const cases = [
      {
        name: "root_v1",
        modelBaseUrl: `${origin}/v1`,
        fetchUrl: `${origin}/v1/chat/completions`,
        wantBaseUrl: `${origin}/v1`,
      },
      {
        name: "root_with_endpoint_suffix",
        modelBaseUrl: `${origin}/v1/chat/completions`,
        fetchUrl: `${origin}/v1/chat/completions`,
        wantBaseUrl: `${origin}/v1`,
      },
      {
        name: "mounted_custom_v1",
        modelBaseUrl: `${origin}/custom/v1/v1`,
        fetchUrl: `${origin}/custom/v1/v1/chat/completions`,
        wantBaseUrl: `${origin}/custom/v1/v1`,
      },
      {
        name: "mounted_custom_v1_with_endpoint_suffix",
        modelBaseUrl: `${origin}/custom/v1/v1/responses`,
        fetchUrl: `${origin}/custom/v1/v1/responses`,
        wantBaseUrl: `${origin}/custom/v1/v1`,
      },
      {
        name: "mounted_custom_V1",
        modelBaseUrl: `${origin}/custom/V1/v1`,
        fetchUrl: `${origin}/custom/V1/v1/chat/completions`,
        wantBaseUrl: `${origin}/custom/V1/v1`,
      },
      {
        name: "mounted_custom_V1_with_completions_suffix",
        modelBaseUrl: `${origin}/custom/V1/v1/completions`,
        fetchUrl: `${origin}/custom/V1/v1/completions`,
        wantBaseUrl: `${origin}/custom/V1/v1`,
      },
    ];

    for (const tracker of trackers) {
      const { pi, emit } = makePi();
      tracker.register(pi);

      for (const tc of cases) {
        const frames: Array<{
          state: string;
          requestId?: string;
          model?: string;
          baseUrl?: string;
        }> = [];
        const ctx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "Qwen3.5-9B-MLX-4bit",
            api: "openai-completions",
            baseUrl: tc.modelBaseUrl,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                frames.push(JSON.parse(text));
              }
            },
          },
        };
        emit("before_provider_request", { payload: { stream: true } }, ctx);
        const resp = await fetch(tc.fetchUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        await resp.text();
        const started = frames.filter((f) => f.state === "started");
        expect(started, `${tracker.name}/${tc.name}`).toHaveLength(1);
        expect(started[0]?.baseUrl, `${tracker.name}/${tc.name}`).toBe(
          tc.wantBaseUrl,
        );
        expect(
          frames.filter((f) => f.state === "ended"),
          `${tracker.name}/${tc.name}`,
        ).toHaveLength(1);
      }

      // Query, hash, userinfo, and /p/ proxy paths MUST be rejected (0 started events).
      for (const rejectedBaseUrl of [
        `${origin}/custom/v1/v1?x=1`,
        `${origin}/custom/v1/v1?`,
        `${origin}/custom/v1/v1#frag`,
        `${origin}/custom/v1/v1#`,
        origin.replace("http://", "http://user:pass@") + "/custom/v1/v1",
        `${origin}/p/secret/v1`,
        `${origin}//p/secret/v1`,
      ]) {
        const rejectedFrames: Array<{ state: string; baseUrl?: string }> = [];
        const ctx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "Qwen3.5-9B-MLX-4bit",
            api: "openai-completions",
            baseUrl: rejectedBaseUrl,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                rejectedFrames.push(JSON.parse(text));
              }
            },
          },
        };
        emit("before_provider_request", { payload: { stream: true } }, ctx);
        const resp = await fetch(`${origin}/custom/v1/v1/chat/completions`, {
          method: "POST",
          body: "{}",
        });
        await resp.text();
        expect(
          rejectedFrames,
          `${tracker.name} rejected ${rejectedBaseUrl}`,
        ).toHaveLength(0);
      }

      // Sibling mounts sharing the same origin (/custom/v1 vs /custom/v1/v1)
      // resolve to their own published URL even when fetches start out of order.
      const siblingFrames: Array<{
        state: string;
        requestId?: string;
        baseUrl?: string;
      }> = [];
      const siblingCtxA = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "Qwen3.5-9B-MLX-4bit",
          api: "openai-completions",
          baseUrl: `${origin}/custom/v1`,
        },
        ui: {
          setStatus(key: string, text: string) {
            if (key === OMLX_REQUEST_STATUS_KEY) {
              siblingFrames.push(JSON.parse(text));
            }
          },
        },
      };
      const siblingCtxB = {
        ...siblingCtxA,
        model: {
          ...siblingCtxA.model,
          baseUrl: `${origin}/custom/v1/v1`,
        },
      };
      emit(
        "before_provider_request",
        { payload: { stream: true } },
        siblingCtxA,
      );
      emit(
        "before_provider_request",
        { payload: { stream: true } },
        siblingCtxB,
      );
      const respB = await fetch(`${origin}/custom/v1/v1/chat/completions`, {
        method: "POST",
        body: "{}",
      });
      await respB.text();
      const respA = await fetch(`${origin}/custom/v1/chat/completions`, {
        method: "POST",
        body: "{}",
      });
      await respA.text();
      expect(
        siblingFrames
          .filter((f) => f.state === "started")
          .map((f) => ({ requestId: f.requestId, baseUrl: f.baseUrl })),
        `${tracker.name} sibling out-of-order`,
      ).toEqual([
        {
          requestId: "req--custom-v1-v1-chat-completions",
          baseUrl: `${origin}/custom/v1/v1`,
        },
        {
          requestId: "req--custom-v1-chat-completions",
          baseUrl: `${origin}/custom/v1`,
        },
      ]);

      emit("session_shutdown", {}, siblingCtxA);
    }

    // pi-mcp.mjs after_provider_response fallback also preserves mounted pathnames
    // and strips endpoint suffixes (/embeddings, /models, /chat/completions).
    for (const fallbackCase of [
      {
        raw: `${origin}/custom/v1/v1/chat/completions`,
        want: `${origin}/custom/v1/v1`,
      },
      {
        raw: `${origin}/custom/V1/v1/embeddings`,
        want: `${origin}/custom/V1/v1`,
      },
      {
        raw: `${origin}/custom/V1/v1/models`,
        want: `${origin}/custom/V1/v1`,
      },
    ]) {
      const { pi, emit } = makePi();
      expect(registerOMLXRequestTracking(pi)).toBe(true);
      const frames: Array<{
        state: string;
        requestId?: string;
        baseUrl?: string;
      }> = [];
      const ctx = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "Qwen3.5-9B-MLX-4bit",
          api: "openai-completions",
          baseUrl: fallbackCase.raw,
        },
        ui: {
          setStatus(key: string, text: string) {
            if (key === OMLX_REQUEST_STATUS_KEY) {
              frames.push(JSON.parse(text));
            }
          },
        },
      };
      emit("before_provider_request", { payload: { stream: true } }, ctx);
      emit(
        "after_provider_response",
        { headers: { "X-oMLX-Request-ID": "req-mounted-fallback" } },
        ctx,
      );
      expect(frames).toContainEqual({
        state: "started",
        requestId: "req-mounted-fallback",
        model: "Qwen3.5-9B-MLX-4bit",
        baseUrl: fallbackCase.want,
      });
      emit("session_shutdown", {}, ctx);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    if (prevCacheOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_OFF = prevCacheOff;
    }
    if (prevCacheStoreOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = prevCacheStoreOff;
    }
    server.close();
  }
});

it("canonicalizes final /v1 segment with two-pass sibling lookup across all three JS trackers and declines ambiguous fallback attribution without Undici", async () => {
  const { OMLX_REQUEST_STATUS_KEY, registerOMLXRequestTracking } = await import(
    new URL("../tools/pi-mcp.mjs", import.meta.url).href
  );

  const undiciChannels = [
    "undici:request:create",
    "undici:request:headers",
    "undici:request:trailers",
    "undici:request:error",
  ];
  const anySubscribed = () =>
    undiciChannels.some((name) => diagnosticsChannel(name).hasSubscribers);

  const prevCacheOff = process.env.LINGER_PI_OMLX_CACHE_OFF;
  const prevCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
  const tempDir = mkdtempSync(path.join(tmpdir(), "pi-omlx-v1-canon-test-"));

  const server = createServer((req, res) => {
    req.resume();
    const reqPath = (req.url ?? "").split("?", 1)[0] ?? "";
    if (
      /\/(?:chat\/+completions|completions|responses|messages)$/iu.test(reqPath)
    ) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "X-oMLX-Request-ID": `req-${reqPath.replace(/[^A-Za-z0-9]+/gu, "-")}`,
      });
      res.flushHeaders();
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const makePi = () => {
    const hooks = new Map<
      string,
      Array<(event: unknown, ctx: unknown) => void>
    >();
    return {
      pi: {
        on(name: string, handler: (event: unknown, ctx: unknown) => void) {
          const list = hooks.get(name) ?? [];
          list.push(handler);
          hooks.set(name, list);
        },
      },
      emit(name: string, event: unknown, ctx?: unknown) {
        for (const fn of hooks.get(name) ?? []) {
          fn(event, ctx);
        }
      },
    };
  };

  try {
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const cacheOffUrl = new URL(
      "../local-daemon/internal/provider/native/pi_omlx_cache_off.mjs",
      import.meta.url,
    );
    const { default: registerCacheOffExt } = await import(
      `${cacheOffUrl.href}?canon=${Date.now()}`
    );

    const structuredSrc = readFileSync(
      new URL(
        "../local-daemon/internal/provider/native/pi_structured_output.mjs",
        import.meta.url,
      ),
      "utf8",
    );
    writeFileSync(path.join(tempDir, "structured.json"), "{}");
    const structuredCopy = path.join(tempDir, "pi_structured_output.mjs");
    writeFileSync(structuredCopy, structuredSrc);
    process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = "1";
    process.env.LINGER_PI_OMLX_CACHE_OFF = "1";
    const { default: registerStructuredExt } = await import(
      `${pathToFileURL(structuredCopy).href}?canon=${Date.now()}`
    );

    const trackers = [
      { name: "pi-mcp", register: registerOMLXRequestTracking },
      { name: "pi_omlx_cache_off", register: registerCacheOffExt },
      { name: "pi_structured_output", register: registerStructuredExt },
    ];

    for (const tracker of trackers) {
      const { pi, emit } = makePi();
      tracker.register(pi);

      // 1. Queued /v1 matches actual /V1, //v1, and ///V1/ fetches and emits
      //    canonical /v1 started + ended events cleanly.
      for (const fetchPath of [
        "/V1/chat/completions",
        "//v1/chat/completions",
        "///V1//chat/completions",
      ]) {
        const frames: Array<{
          state: string;
          requestId?: string;
          model?: string;
          baseUrl?: string;
        }> = [];
        const ctx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "Qwen3.5-9B-MLX-4bit",
            api: "openai-completions",
            baseUrl: `${origin}/v1`,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                frames.push(JSON.parse(text));
              }
            },
          },
        };
        emit("before_provider_request", { payload: { stream: true } }, ctx);
        const resp = await fetch(`${origin}${fetchPath}`, {
          method: "POST",
          body: "{}",
        });
        await resp.text();
        const started = frames.filter((f) => f.state === "started");
        expect(started, `${tracker.name} ${fetchPath}`).toHaveLength(1);
        expect(started[0]?.baseUrl, `${tracker.name} ${fetchPath}`).toBe(
          `${origin}/v1`,
        );
        expect(
          frames.filter((f) => f.state === "ended"),
          `${tracker.name} ${fetchPath}`,
        ).toHaveLength(1);
      }

      // 2. Concurrent waiting siblings /custom and /custom/v1 (tested with both
      //    published URLs and bare roots, in both queue orders):
      //    /custom/v1/V1/chat/completions MUST match /custom/v1 (never /custom)
      //    and /custom/V1/chat/completions MUST match /custom.
      for (const siblingCase of [
        {
          label: "published_parent_then_child",
          parentBaseUrl: `${origin}/custom/v1`,
          childBaseUrl: `${origin}/custom/v1/v1`,
          parentFirst: true,
        },
        {
          label: "published_child_then_parent",
          parentBaseUrl: `${origin}/custom/v1`,
          childBaseUrl: `${origin}/custom/v1/v1`,
          parentFirst: false,
        },
        {
          label: "bare_parent_then_child",
          parentBaseUrl: `${origin}/custom`,
          childBaseUrl: `${origin}/custom/v1`,
          parentFirst: true,
        },
        {
          label: "bare_child_then_parent",
          parentBaseUrl: `${origin}/custom`,
          childBaseUrl: `${origin}/custom/v1`,
          parentFirst: false,
        },
      ]) {
        const parentFrames: Array<{
          state: string;
          requestId?: string;
          model?: string;
          baseUrl?: string;
        }> = [];
        const childFrames: Array<{
          state: string;
          requestId?: string;
          model?: string;
          baseUrl?: string;
        }> = [];
        const parentCtx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "model-parent",
            api: "openai-completions",
            baseUrl: siblingCase.parentBaseUrl,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                parentFrames.push(JSON.parse(text));
              }
            },
          },
        };
        const childCtx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "model-child",
            api: "openai-completions",
            baseUrl: siblingCase.childBaseUrl,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                childFrames.push(JSON.parse(text));
              }
            },
          },
        };
        if (siblingCase.parentFirst) {
          emit(
            "before_provider_request",
            { payload: { stream: true } },
            parentCtx,
          );
          emit(
            "before_provider_request",
            { payload: { stream: true } },
            childCtx,
          );
        } else {
          emit(
            "before_provider_request",
            { payload: { stream: true } },
            childCtx,
          );
          emit(
            "before_provider_request",
            { payload: { stream: true } },
            parentCtx,
          );
        }

        const childResp = await fetch(
          `${origin}/custom/v1/V1/chat/completions`,
          {
            method: "POST",
            body: "{}",
          },
        );
        await childResp.text();
        expect(
          childFrames.filter((f) => f.state === "started"),
          `${tracker.name}/${siblingCase.label} child`,
        ).toEqual([
          {
            state: "started",
            requestId: "req--custom-v1-V1-chat-completions",
            model: "model-child",
            baseUrl: `${origin}/custom/v1/v1`,
          },
        ]);
        expect(
          parentFrames,
          `${tracker.name}/${siblingCase.label} parent untouched after child fetch`,
        ).toHaveLength(0);

        const parentResp = await fetch(`${origin}/custom/V1/chat/completions`, {
          method: "POST",
          body: "{}",
        });
        await parentResp.text();
        expect(
          parentFrames.filter((f) => f.state === "started"),
          `${tracker.name}/${siblingCase.label} parent`,
        ).toEqual([
          {
            state: "started",
            requestId: "req--custom-V1-chat-completions",
            model: "model-parent",
            baseUrl: `${origin}/custom/v1`,
          },
        ]);
      }

      // 3. Preserves uppercase mount /custom/V1 when normalizing only final /V1.
      {
        const upperFrames: Array<{
          state: string;
          requestId?: string;
          baseUrl?: string;
        }> = [];
        const upperCtx = {
          model: {
            provider: "localmodels-lib-omlx-qwen35",
            id: "model-upper",
            api: "openai-completions",
            baseUrl: `${origin}/custom/V1/v1`,
          },
          ui: {
            setStatus(key: string, text: string) {
              if (key === OMLX_REQUEST_STATUS_KEY) {
                upperFrames.push(JSON.parse(text));
              }
            },
          },
        };
        emit(
          "before_provider_request",
          { payload: { stream: true } },
          upperCtx,
        );
        const resp = await fetch(`${origin}/custom/V1/V1/chat/completions`, {
          method: "POST",
          body: "{}",
        });
        await resp.text();
        expect(
          upperFrames.filter((f) => f.state === "started"),
          `${tracker.name} uppercase mount`,
        ).toEqual([
          {
            state: "started",
            requestId: "req--custom-V1-V1-chat-completions",
            model: "model-upper",
            baseUrl: `${origin}/custom/V1/v1`,
          },
        ]);
      }

      emit("session_shutdown", {}, {});
      expect(anySubscribed(), `${tracker.name} unsubscribed`).toBe(false);
    }

    // 4. pi-mcp.mjs after_provider_response without Undici:
    //    Two concurrent pending hooks match cleanly by endpoint URL, while
    //    ambiguous responses decline attribution without dropping sibling entries.
    {
      const { pi, emit } = makePi();
      expect(registerOMLXRequestTracking(pi)).toBe(true);
      const parentFrames: Array<{
        state: string;
        requestId?: string;
        model?: string;
        baseUrl?: string;
      }> = [];
      const childFrames: Array<{
        state: string;
        requestId?: string;
        model?: string;
        baseUrl?: string;
      }> = [];
      const parentCtx = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "model-parent",
          api: "openai-completions",
          baseUrl: `${origin}/custom/v1`,
        },
        ui: {
          setStatus(key: string, text: string) {
            if (key === OMLX_REQUEST_STATUS_KEY) {
              parentFrames.push(JSON.parse(text));
            }
          },
        },
      };
      const childCtx = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "model-child",
          api: "openai-completions",
          baseUrl: `${origin}/custom/v1/v1`,
        },
        ui: {
          setStatus(key: string, text: string) {
            if (key === OMLX_REQUEST_STATUS_KEY) {
              childFrames.push(JSON.parse(text));
            }
          },
        },
      };

      emit("before_provider_request", { payload: { stream: true } }, parentCtx);
      emit("before_provider_request", { payload: { stream: true } }, childCtx);
      expect(anySubscribed()).toBe(true);

      // Ambiguous fallback without URL or ctx MUST decline attribution and drop neither entry.
      emit("after_provider_response", {
        headers: { "X-oMLX-Request-ID": "req-ambig-unscoped" },
      });
      expect(parentFrames).toHaveLength(0);
      expect(childFrames).toHaveLength(0);
      expect(anySubscribed()).toBe(true);

      // Non-loopback response URL MUST fail closed and drop neither entry.
      emit("after_provider_response", {
        url: "https://api.example.com/v1/chat/completions",
        headers: { "X-oMLX-Request-ID": "req-remote-ignored" },
      });
      expect(parentFrames).toHaveLength(0);
      expect(childFrames).toHaveLength(0);

      // Child endpoint URL matches child cleanly while leaving parent intact.
      emit("after_provider_response", {
        url: `${origin}/custom/v1/V1/chat/completions`,
        headers: { "X-oMLX-Request-ID": "req-fallback-child" },
      });
      expect(childFrames).toEqual([
        {
          state: "started",
          requestId: "req-fallback-child",
          model: "model-child",
          baseUrl: `${origin}/custom/v1/v1`,
        },
      ]);
      expect(parentFrames).toHaveLength(0);
      expect(anySubscribed()).toBe(true);

      // Parent endpoint URL matches parent cleanly and unsubscribes once empty.
      emit("after_provider_response", {
        url: `${origin}/custom/V1/chat/completions`,
        headers: { "X-oMLX-Request-ID": "req-fallback-parent" },
      });
      expect(parentFrames).toEqual([
        {
          state: "started",
          requestId: "req-fallback-parent",
          model: "model-parent",
          baseUrl: `${origin}/custom/v1`,
        },
      ]);
      expect(anySubscribed()).toBe(false);

      emit("message_end", { message: { role: "assistant" } }, parentCtx);
      expect(childFrames).toContainEqual({
        state: "ended",
        requestId: "req-fallback-child",
      });
      expect(parentFrames).toContainEqual({
        state: "ended",
        requestId: "req-fallback-parent",
      });
      emit("session_shutdown", {}, parentCtx);
    }

    // 5. Ambiguous identical-endpoint pending hooks without Undici decline
    //    cross-attribution and preserve both entries (while distinct ctx objects
    //    or distinct request objects disambiguate cleanly).
    {
      const { pi, emit } = makePi();
      expect(registerOMLXRequestTracking(pi)).toBe(true);
      const frames: Array<{
        state: string;
        requestId?: string;
        model?: string;
        baseUrl?: string;
      }> = [];
      const sharedCtx = {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "Qwen3.5-9B-MLX-4bit",
          api: "openai-completions",
          baseUrl: `${origin}/v1`,
        },
        ui: {
          setStatus(key: string, text: string) {
            if (key === OMLX_REQUEST_STATUS_KEY) {
              frames.push(JSON.parse(text));
            }
          },
        },
      };
      emit("before_provider_request", { payload: { stream: true } }, sharedCtx);
      emit("before_provider_request", { payload: { stream: true } }, sharedCtx);

      // Two indistinguishable pending entries for the same endpoint + ctx:
      // decline attribution without dropping either pending entry.
      emit(
        "after_provider_response",
        {
          url: `${origin}/v1/chat/completions`,
          headers: { "X-oMLX-Request-ID": "req-same-endpoint-ambig" },
        },
        sharedCtx,
      );
      expect(frames).toHaveLength(0);
      expect(anySubscribed()).toBe(true);

      // Both preserved pending entries still match real Undici fetches cleanly.
      const [resp1, resp2] = await Promise.all([
        fetch(`${origin}/v1/chat/completions`, { method: "POST", body: "{}" }),
        fetch(`${origin}/v1/chat/completions`, { method: "POST", body: "{}" }),
      ]);
      await Promise.all([resp1.text(), resp2.text()]);
      expect(frames.filter((f) => f.state === "started")).toHaveLength(2);
      expect(frames.filter((f) => f.state === "ended")).toHaveLength(2);
      expect(anySubscribed()).toBe(false);
      emit("session_shutdown", {}, sharedCtx);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    if (prevCacheOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_OFF = prevCacheOff;
    }
    if (prevCacheStoreOff === undefined) {
      delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;
    } else {
      process.env.LINGER_PI_OMLX_CACHE_STORE_OFF = prevCacheStoreOff;
    }
    server.close();
  }
});
