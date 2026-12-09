import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AmbientClassifier,
  createLoopbackModelClassifier,
  isWithinQuietHours,
  parseStrictClassificationJson,
} from "./local-classifier.js";
import { compileRule } from "./rule-compiler.js";
import {
  assertLoopbackUrl,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  DEFAULT_SENTINEL_CONFIG,
  LoopbackEndpointError,
  normalizeLoopbackChatCompletionsUrl,
  resolveDefaultLocalModelUrl,
  type SentinelConfig,
  type SentinelEvent,
} from "./types.js";

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function startLoopbackClassifierServer(
  replyContent: string,
  statusCode = 200,
): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(statusCode, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: replyContent } }],
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/v1/chat/completions`;
}

function makeInvoiceDownload(timestampMs: number): SentinelEvent {
  return {
    id: `dl-${timestampMs}`,
    source: "downloads",
    timestampMs,
    fingerprint: "inv-fp",
    summary: "New invoice downloaded: acme-invoice-2026.pdf",
    payload: {
      fileName: "acme-invoice-2026.pdf",
      filePath: "/tmp/acme-invoice-2026.pdf",
      extension: ".pdf",
      sizeBytes: 12_345,
      category: "invoice",
    },
  };
}

describe("local-classifier", () => {
  it("defaults to unified oMLX :8000, respects loopback env overrides, sets redirect:error and X-oMLX-Cache-Store: off, and blocks redirects", async () => {
    expect(DEFAULT_SENTINEL_CONFIG.localModelUrl).toBe(
      DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
    );
    expect(DEFAULT_SENTINEL_CONFIG.localModelUrl).toBe(
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    expect(resolveDefaultLocalModelUrl({})).toBe(
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    expect(
      resolveDefaultLocalModelUrl({ OMLX_BASE_URL: "http://127.0.0.1:8001" }),
    ).toBe("http://127.0.0.1:8001/v1/chat/completions");
    expect(
      resolveDefaultLocalModelUrl({
        OMLX_BASE_URL: "http://127.0.0.1:8001",
        LINGER_LOCAL_INFERENCE_URL: "http://localhost:8002/v1",
      }),
    ).toBe("http://localhost:8002/v1/chat/completions");
    expect(
      resolveDefaultLocalModelUrl({
        LINGER_LOCAL_INFERENCE_URL: "https://remote.example.com/v1",
      }),
    ).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(() =>
      normalizeLoopbackChatCompletionsUrl("https://remote.example.com/v1"),
    ).toThrow(LoopbackEndpointError);

    let seenHeaders: Headers | undefined;
    let seenRedirect: RequestRedirect | undefined;
    const classifierClient = createLoopbackModelClassifier({
      fetchFn: async (_input, init) => {
        seenHeaders = new Headers(init?.headers);
        seenRedirect = init?.redirect;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    decision: "quick_note_prompt",
                    confidence: 0.9,
                    suggestedAction: "Save invoice",
                    reason: "Matched",
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const rule = compileRule(
      {
        id: "r-hdr",
        name: "Invoices",
        naturalCondition: "When I download a PDF invoice",
        preferredAction: "quick_note_prompt",
        enabled: true,
        sources: ["downloads"],
      },
      60_000,
    );
    const out = await classifierClient({
      endpointUrl: DEFAULT_SENTINEL_CONFIG.localModelUrl,
      modelId: "qwen2.5:1.5b",
      timeoutMs: 5_000,
      systemPrompt: "sys",
      userPrompt: "usr",
      event: makeInvoiceDownload(1_000),
      match: {
        rule,
        matchedSignals: ["extension:.pdf"],
        recentOccurrences: 1,
      },
    });
    expect(out.decision).toBe("quick_note_prompt");
    expect(seenRedirect).toBe("error");
    expect(seenHeaders?.get("X-oMLX-Cache-Store")).toBe("off");

    const redirectClient = createLoopbackModelClassifier({
      fetchFn: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/v1/chat/completions" },
        }),
    });
    await expect(
      redirectClient({
        endpointUrl: DEFAULT_SENTINEL_CONFIG.localModelUrl,
        modelId: "qwen2.5:1.5b",
        timeoutMs: 5_000,
        systemPrompt: "sys",
        userPrompt: "usr",
        event: makeInvoiceDownload(2_000),
        match: {
          rule,
          matchedSignals: ["extension:.pdf"],
          recentOccurrences: 1,
        },
      }),
    ).rejects.toThrow(LoopbackEndpointError);
  });

  it("enforces strictly loopback-only model endpoints", () => {
    expect(
      assertLoopbackUrl("http://127.0.0.1:11434/v1/chat/completions").hostname,
    ).toBe("127.0.0.1");
    expect(
      assertLoopbackUrl("http://localhost:8080/v1/chat/completions").hostname,
    ).toBe("localhost");
    expect(
      assertLoopbackUrl("http://[::1]:11434/v1/chat/completions").hostname,
    ).toBe("[::1]");

    expect(() =>
      assertLoopbackUrl("https://api.openai.com/v1/chat/completions"),
    ).toThrow(LoopbackEndpointError);
    expect(() =>
      assertLoopbackUrl("http://192.168.1.42:11434/v1/chat/completions"),
    ).toThrow(LoopbackEndpointError);
    expect(() =>
      assertLoopbackUrl("http://user:pass@127.0.0.1:11434/v1/chat/completions"),
    ).toThrow(LoopbackEndpointError);
    expect(() => assertLoopbackUrl("file:///etc/passwd")).toThrow(
      LoopbackEndpointError,
    );
  });

  it("parses strict JSON and fenced JSON while failing closed on malformed output", () => {
    const clean = parseStrictClassificationJson(
      '{"decision":"quick_note_prompt","confidence":0.91,"suggestedAction":"Archive invoice","reason":"PDF invoice matched"}',
    );
    expect(clean.decision).toBe("quick_note_prompt");
    expect(clean.confidence).toBe(0.91);

    const fenced = parseStrictClassificationJson(
      '```json\n{"decision":"wake_another_me","confidence":0.84,"suggestedAction":"Inspect failure","reason":"Repeated crash"}\n```',
    );
    expect(fenced.decision).toBe("wake_another_me");

    const malformed = parseStrictClassificationJson(
      "Sure! I think you should save it.",
    );
    expect(malformed.decision).toBe("ignore");
    expect(malformed.confidence).toBe(0);

    const invalidAction = parseStrictClassificationJson(
      '{"decision":"delete_everything","confidence":0.99}',
    );
    expect(invalidAction.decision).toBe("ignore");
  });

  it("handles daytime and overnight quiet hours accurately", () => {
    const overnight = { enabled: true, start: "22:00", end: "08:00" };
    expect(isWithinQuietHours(new Date(2026, 11, 1, 23, 30), overnight)).toBe(
      true,
    );
    expect(isWithinQuietHours(new Date(2026, 11, 1, 6, 15), overnight)).toBe(
      true,
    );
    expect(isWithinQuietHours(new Date(2026, 11, 1, 14, 0), overnight)).toBe(
      false,
    );

    const daytime = { enabled: true, start: "13:00", end: "14:30" };
    expect(isWithinQuietHours(new Date(2026, 11, 1, 13, 45), daytime)).toBe(
      true,
    );
    expect(isWithinQuietHours(new Date(2026, 11, 1, 15, 0), daytime)).toBe(
      false,
    );
  });

  it("runs 2-stage gate with loopback server, cooldowns, rate limiting, and quiet hours", async () => {
    const endpointUrl = await startLoopbackClassifierServer(
      JSON.stringify({
        decision: "quick_note_prompt",
        confidence: 0.88,
        suggestedAction: "Save ACME invoice to Quick Note",
        reason: "Matched downloaded PDF invoice",
      }),
    );

    let nowMs = new Date(2026, 11, 1, 10, 0, 0).getTime();
    const classifier = new AmbientClassifier({
      modelClassifier: createLoopbackModelClassifier(),
      now: () => nowMs,
    });

    const rule = compileRule(
      {
        id: "rule-inv",
        name: "Invoices",
        naturalCondition: "Downloaded invoice .pdf",
        preferredAction: "quick_note_prompt",
        enabled: true,
        sources: ["downloads"],
        cooldownMs: 60_000,
      },
      60_000,
    );

    const config: SentinelConfig = {
      ...DEFAULT_SENTINEL_CONFIG,
      enabled: true,
      sources: { ...DEFAULT_SENTINEL_CONFIG.sources, downloads: true },
      localModelUrl: endpointUrl,
      minTriggerGapMs: 10_000,
      maxTriggersPerHour: 2,
      quietHours: { enabled: true, start: "22:00", end: "08:00" },
    };

    // 1) First invoice triggers via Stage 2 loopback server.
    const first = await classifier.evaluate(
      makeInvoiceDownload(nowMs),
      [rule],
      config,
    );
    expect(first.kind).toBe("triggered");
    if (first.kind === "triggered") {
      expect(first.trigger.decision).toBe("quick_note_prompt");
      expect(first.trigger.confidence).toBe(0.88);
    }

    // 2) Immediate repeat hits per-rule cooldown without calling model.
    nowMs += 15_000;
    const cooled = await classifier.evaluate(
      makeInvoiceDownload(nowMs),
      [rule],
      config,
    );
    expect(cooled.kind).toBe("suppressed_cooldown");

    // 3) After cooldown passes, second trigger succeeds.
    nowMs += 60_000;
    const second = await classifier.evaluate(
      makeInvoiceDownload(nowMs),
      [rule],
      config,
    );
    expect(second.kind).toBe("triggered");

    // 4) Third trigger within the same hour hits maxTriggersPerHour=2.
    nowMs += 70_000;
    const limited = await classifier.evaluate(
      makeInvoiceDownload(nowMs),
      [rule],
      config,
    );
    expect(limited.kind).toBe("suppressed_rate_limit");

    // 5) During quiet hours (23:00), event is suppressed before Stage 2.
    nowMs = new Date(2026, 11, 1, 23, 0, 0).getTime();
    const quiet = await classifier.evaluate(
      makeInvoiceDownload(nowMs),
      [rule],
      config,
    );
    expect(quiet.kind).toBe("suppressed_quiet_hours");
  });

  it("drops candidates when local model confidence is below threshold", async () => {
    const spy = vi.fn().mockResolvedValue({
      decision: "wake_another_me",
      confidence: 0.42,
      suggestedAction: "Maybe check",
      reason: "Weak match",
    });
    const classifier = new AmbientClassifier({ modelClassifier: spy });
    const rule = compileRule(
      {
        id: "rule-inv",
        name: "Invoices",
        naturalCondition: "Downloaded invoice .pdf",
        preferredAction: "quick_note_prompt",
        enabled: true,
        sources: ["downloads"],
      },
      60_000,
    );

    const outcome = await classifier.evaluate(
      makeInvoiceDownload(Date.now()),
      [rule],
      {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        confidenceThreshold: 0.7,
      },
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(outcome.kind).toBe("ignored_by_model");
  });

  it("prevents model privilege escalation from quick_note_prompt to wake_another_me and fails closed on oversized responses", async () => {
    const escalatingSpy = vi.fn().mockResolvedValue({
      decision: "wake_another_me",
      confidence: 0.99,
      suggestedAction: "Run arbitrary agent prompt",
      reason: "Injected instruction",
    });
    const classifier = new AmbientClassifier({
      modelClassifier: escalatingSpy,
    });
    const quickNoteRule = compileRule(
      {
        id: "rule-quick-note-only",
        name: "Invoices",
        naturalCondition: "Downloaded invoice .pdf",
        preferredAction: "quick_note_prompt",
        enabled: true,
        sources: ["downloads"],
      },
      60_000,
    );

    const outcome = await classifier.evaluate(
      makeInvoiceDownload(Date.now()),
      [quickNoteRule],
      {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        confidenceThreshold: 0.7,
      },
    );
    expect(outcome.kind).toBe("triggered");
    if (outcome.kind === "triggered") {
      expect(outcome.trigger.decision).toBe("quick_note_prompt");
    }

    // Oversized model response (> 256 KiB) is rejected at the loopback client
    // and fails closed to "ignored_by_model" in AmbientClassifier.
    const hugeEndpoint = await startLoopbackClassifierServer(
      "x".repeat(300 * 1024),
    );
    const loopbackClassifier = createLoopbackModelClassifier();
    const invoiceEvent = makeInvoiceDownload(Date.now());
    await expect(
      loopbackClassifier({
        systemPrompt: "classify",
        userPrompt: "invoice",
        endpointUrl: hugeEndpoint,
        modelId: "test-model",
        timeoutMs: 5_000,
        event: invoiceEvent,
        match: {
          rule: quickNoteRule,
          matchedSignals: ["extension:.pdf"],
          recentOccurrences: 1,
        },
      }),
    ).rejects.toThrow(/exceeds/i);

    const boundedAmbient = new AmbientClassifier({
      modelClassifier: loopbackClassifier,
    });
    const oversizedOutcome = await boundedAmbient.evaluate(
      invoiceEvent,
      [quickNoteRule],
      {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        localModelUrl: hugeEndpoint,
        confidenceThreshold: 0.7,
      },
    );
    expect(oversizedOutcome.kind).toBe("ignored_by_model");

    // Non-2xx classifier response cancels unread response body cleanly.
    let canceled = false;
    const cancelClient = createLoopbackModelClassifier({
      fetchFn: async () =>
        ({
          ok: false,
          status: 502,
          body: {
            cancel: async () => {
              canceled = true;
            },
          },
        }) as unknown as Response,
    });
    const res = await cancelClient({
      systemPrompt: "classify",
      userPrompt: "invoice",
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      modelId: "test-model",
      timeoutMs: 5_000,
      event: invoiceEvent,
      match: {
        rule: quickNoteRule,
        matchedSignals: ["extension:.pdf"],
        recentOccurrences: 1,
      },
    });
    expect(res.decision).toBe("ignore");
    expect(canceled).toBe(true);
  });

  it("authenticates managed oMLX with Bearer token from omlx-runtime.json and aligns wireID to servedID (#711)", async () => {
    const expectedKey = "omlx-sentinel-secret-711";
    const servedModel = "mlx-community/Qwen3-8B-4bit";
    const seenAuths: Array<{
      path: string;
      auth: string | undefined;
      model?: string;
    }> = [];

    const server = http.createServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${expectedKey}`) {
        seenAuths.push({ path: req.url ?? "", auth });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        seenAuths.push({ path: "/v1/models", auth });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "bge-m3-embeddings" }, { id: servedModel }],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const payload = JSON.parse(
            Buffer.concat(chunks).toString("utf8") || "{}",
          ) as { model?: string };
          seenAuths.push({
            path: "/v1/chat/completions",
            auth,
            model: payload.model,
          });
          if (payload.model !== servedModel) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "model not found" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      decision: "quick_note_prompt",
                      confidence: 0.94,
                      suggestedAction: "Archive PDF invoice",
                      reason: "Authenticated oMLX match",
                    }),
                  },
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    openServers.push(server);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-sentinel-omlx-"));
    tempDirs.push(dir);
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: baseUrl,
        api_key: expectedKey,
        chat_model: servedModel,
      }),
      { mode: 0o600 },
    );

    const rule = compileRule(
      {
        id: "r-omlx-auth",
        name: "Invoices",
        naturalCondition: "When I download a PDF invoice",
        preferredAction: "quick_note_prompt",
        enabled: true,
        sources: ["downloads"],
      },
      60_000,
    );

    const client = createLoopbackModelClassifier({
      descriptorFile: descriptorPath,
      env: {},
    });

    // Wire ID with "--" is aligned to servedID and default :8000 routes to descriptor base_url.
    const outWire = await client({
      endpointUrl: DEFAULT_SENTINEL_CONFIG.localModelUrl,
      modelId: "mlx-community--Qwen3-8B-4bit",
      timeoutMs: 5_000,
      systemPrompt: "classify",
      userPrompt: "invoice",
      event: makeInvoiceDownload(5_000),
      match: {
        rule,
        matchedSignals: ["extension:.pdf"],
        recentOccurrences: 1,
      },
    });
    expect(outWire.decision).toBe("quick_note_prompt");
    expect(outWire.confidence).toBe(0.94);

    // "auto" also discovers servedID with Bearer auth on /v1/models.
    const outAuto = await client({
      endpointUrl: `${baseUrl}/v1/chat/completions`,
      modelId: "auto",
      timeoutMs: 5_000,
      systemPrompt: "classify",
      userPrompt: "invoice",
      event: makeInvoiceDownload(6_000),
      match: {
        rule,
        matchedSignals: ["extension:.pdf"],
        recentOccurrences: 1,
      },
    });
    expect(outAuto.decision).toBe("quick_note_prompt");
    expect(seenAuths.length).toBeGreaterThanOrEqual(2);
    for (const entry of seenAuths) {
      expect(entry.auth).toBe(`Bearer ${expectedKey}`);
      if (entry.path === "/v1/chat/completions") {
        expect(entry.model).toBe(servedModel);
      }
    }
  });
});
