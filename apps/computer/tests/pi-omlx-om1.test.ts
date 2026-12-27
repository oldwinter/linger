import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
      baseUrl: new URL(baseUrl).origin,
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

it("injects X-oMLX-Cache: off only for oMLX models when ephemeral cache-off hooks are registered", async () => {
  const {
    OMLX_CACHE_HEADER,
    OMLX_CACHE_OFF,
    OMLX_CACHE_STORE_HEADER,
    OMLX_CACHE_STORE_OFF,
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

  const omlxHeaders: Record<string, string> = {};
  for (const fn of hooks.get("before_provider_headers") ?? []) {
    fn(
      { headers: omlxHeaders },
      {
        model: {
          provider: "localmodels-lib-omlx-qwen35",
          id: "Qwen3.5-9B-MLX-4bit",
          baseUrl: "http://127.0.0.1:8000/v1",
        },
      },
    );
  }
  expect(omlxHeaders[OMLX_CACHE_HEADER]).toBe(OMLX_CACHE_OFF);
  expect(omlxHeaders[OMLX_CACHE_STORE_HEADER]).toBe(OMLX_CACHE_STORE_OFF);

  const cloudHeaders: Record<string, string> = {};
  for (const fn of hooks.get("before_provider_headers") ?? []) {
    fn(
      { headers: cloudHeaders },
      {
        model: {
          provider: "openai",
          id: "gpt-4o",
          baseUrl: "https://api.openai.com/v1",
        },
      },
    );
  }
  expect(cloudHeaders[OMLX_CACHE_HEADER]).toBeUndefined();
  expect(cloudHeaders[OMLX_CACHE_STORE_HEADER]).toBeUndefined();
});
