import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryChunkIndex } from "../../src/memory/chunk-index.js";
import {
  createLocalDecisionClientFromEnvironment,
  DEFAULT_LOCAL_DECISION_MODEL,
  DEFAULT_LOCAL_DECISION_TIMEOUT_MS,
  LocalDecisionClient,
  MEMORY_DECISION_LABELS,
} from "../../src/memory/local-decision-client.js";

async function startMockSystemOneServer(
  handler: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = {};
        }
      }
      Promise.resolve(handler(req, parsed, res)).catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end();
        }
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("LocalDecisionClient (/v1/systemone)", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const close = servers.pop();
      await close?.();
    }
  });

  it("calls POST /v1/systemone with X-oMLX-Cache-Store: off and parses four-way choice + score readouts", async () => {
    const receivedRequests: Array<{
      url: string | undefined;
      cacheHeader: string | undefined;
      authHeader: string | undefined;
      body: Record<string, unknown>;
    }> = [];

    const mock = await startMockSystemOneServer((req, body, res) => {
      receivedRequests.push({
        url: req.url,
        cacheHeader: req.headers["x-omlx-cache-store"] as string | undefined,
        authHeader: req.headers.authorization,
        body,
      });
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          answers: {
            memory_status: {
              type: "choice",
              choice: "superseded",
              probabilities: {
                current: 0.04,
                superseded: 0.91,
                conflict: 0.03,
                unrelated: 0.02,
              },
            },
            relevance: {
              type: "score",
              score: 2.7,
              probabilities: [
                { value: 0, label: "unrelated", probability: 0.01 },
                { value: 1, label: "weak", probability: 0.04 },
                { value: 2, label: "relevant", probability: 0.19 },
                { value: 3, label: "strong", probability: 0.76 },
              ],
            },
          },
          usage: {
            input_tokens: 214,
            output_tokens: 0,
          },
        }),
      );
    });
    servers.push(mock.close);

    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl: `${mock.url}/v1`,
      apiKey: "omlx-local-secret",
      decisionModel: "d3-nano",
    });

    const result = await client.decideMemoryStatus({
      existingMemory: "Works as a Staff Engineer at Acme Corp.",
      candidateEvidence: "Joined Nova Labs as Principal Architect in Nov 2026.",
      subject: "career",
      existingDate: "2025-03-01",
      candidateDate: "2026-11-15",
    });

    expect(result).not.toBeNull();
    expect(result?.label).toBe("superseded");
    expect(result?.confidence).toBeCloseTo(0.91, 4);
    expect(result?.probabilities).toEqual({
      current: 0.04,
      superseded: 0.91,
      conflict: 0.03,
      unrelated: 0.02,
    });
    expect(result?.relevanceLevel).toBeCloseTo(2.7, 4);
    expect(result?.relevanceScore).toBeCloseTo(0.9, 4);
    expect(result?.usage).toEqual({ inputTokens: 214, outputTokens: 0 });

    expect(receivedRequests).toHaveLength(1);
    const req0 = receivedRequests[0]!;
    expect(req0.url).toBe("/v1/systemone");
    expect(req0.cacheHeader).toBe("off");
    expect(req0.authHeader).toBe("Bearer omlx-local-secret");
    expect(req0.body.model).toBe("d3-nano");
    expect(req0.body.state).toMatchObject({
      existing_memory: "Works as a Staff Engineer at Acme Corp.",
      candidate_evidence:
        "Joined Nova Labs as Principal Architect in Nov 2026.",
      subject: "career",
      existing_date: "2025-03-01",
      candidate_date: "2026-11-15",
    });
    const questions = req0.body.questions as Record<
      string,
      Record<string, unknown>
    >;
    expect(questions.memory_status?.type).toBe("choice");
    expect(
      Object.keys(questions.memory_status?.criteria as Record<string, unknown>),
    ).toEqual([...MEMORY_DECISION_LABELS]);
    expect(questions.relevance?.type).toBe("score");
  });

  it("classifies batches across all four memory labels with bounded concurrency", async () => {
    let inFlight = 0;
    let peakInFlight = 0;

    const mock = await startMockSystemOneServer(async (_req, body, res) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;

      const state = body.state as Record<string, string>;
      const existing = state.existing_memory ?? "";
      let label: (typeof MEMORY_DECISION_LABELS)[number] = "unrelated";
      if (existing.includes("MacBook")) label = "current";
      else if (existing.includes("Seattle")) label = "superseded";
      else if (existing.includes("allergic")) label = "conflict";

      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          answers: {
            memory_status: {
              type: "choice",
              choice: label,
              probabilities: {
                current: label === "current" ? 0.88 : 0.04,
                superseded: label === "superseded" ? 0.92 : 0.03,
                conflict: label === "conflict" ? 0.86 : 0.05,
                unrelated: label === "unrelated" ? 0.94 : 0.02,
              },
            },
            relevance: {
              type: "score",
              score: label === "unrelated" ? 0.1 : 2.8,
            },
          },
          usage: { input_tokens: 140, output_tokens: 0 },
        }),
      );
    });
    servers.push(mock.close);

    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl: mock.url,
      maxConcurrency: 2,
    });

    const summary = await client.classifyMemoryEntries(
      "Moved from Seattle to Tokyo last month, still coding on a 24GB MacBook, and enjoyed peanut noodles yesterday.",
      [
        { id: "m1", text: "Uses a 24GB Apple Silicon MacBook daily." },
        { id: "m2", text: "Lives in Seattle." },
        { id: "m3", text: "Severely allergic to peanuts." },
        { id: "m4", text: "Prefers dark roast Ethiopian pour-over coffee." },
      ],
      { candidateDate: "2026-12-05", minConfidence: 0.7 },
    );

    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(summary.degraded).toBe(false);
    expect(summary.current.map((e) => e.id)).toEqual(["m1"]);
    expect(summary.superseded.map((e) => e.id)).toEqual(["m2"]);
    expect(summary.conflict.map((e) => e.id)).toEqual(["m3"]);
    expect(summary.unrelated.map((e) => e.id)).toEqual(["m4"]);
  });

  it("supports generic evaluateSystemOne including noul readouts", async () => {
    const mock = await startMockSystemOneServer((_req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          answers: {
            urgent: { type: "noul", noul: 0.84 },
          },
          usage: { input_tokens: 80, output_tokens: 0 },
        }),
      );
    });
    servers.push(mock.close);

    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl: mock.url,
    });

    const res = await client.evaluateSystemOne({
      state: "Production alert: database disk 98% full.",
      questions: {
        urgent: { type: "noul", instructions: "Requires immediate action?" },
      },
    });
    expect(res?.answers.urgent).toEqual({ type: "noul", noul: 0.84 });
    expect(res?.usage).toEqual({ inputTokens: 80, outputTokens: 0 });
  });

  it("enforces loopback-only baseUrl and parses environment fallback cleanly", () => {
    const remote = new LocalDecisionClient({
      enabled: true,
      baseUrl: "http://192.168.1.40:8000",
    });
    expect(remote.enabled).toBe(false);
    expect(remote.baseUrl).toBeUndefined();

    const httpsLoopback = new LocalDecisionClient({
      enabled: true,
      baseUrl: "https://127.0.0.1:8000",
    });
    expect(httpsLoopback.enabled).toBe(false);

    expect(createLocalDecisionClientFromEnvironment({})).toBeUndefined();
    expect(
      createLocalDecisionClientFromEnvironment({
        MEMORY_LOCAL_DECISION_ENABLED: "false",
        MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000",
      }),
    ).toBeUndefined();

    const sharedBase = createLocalDecisionClientFromEnvironment({
      MEMORY_LOCAL_DECISION_ENABLED: "true",
      MEMORY_LOCAL_RETRIEVAL_BASE_URL: "http://127.0.0.1:8000/v1",
      MEMORY_LOCAL_RETRIEVAL_API_KEY: "shared-key",
    });
    expect(sharedBase?.enabled).toBe(true);
    expect(sharedBase?.baseUrl).toBe("http://127.0.0.1:8000");
    expect(sharedBase?.decisionModel).toBe(DEFAULT_LOCAL_DECISION_MODEL);

    const dedicated = createLocalDecisionClientFromEnvironment({
      MEMORY_LOCAL_DECISION_ENABLED: "1",
      MEMORY_LOCAL_DECISION_BASE_URL: "http://localhost:8123",
      MEMORY_LOCAL_DECISION_MODEL: "Qwen3.5-4B",
      MEMORY_LOCAL_DECISION_TIMEOUT_MS: "900",
    });
    expect(dedicated?.enabled).toBe(true);
    expect(dedicated?.baseUrl).toBe("http://localhost:8123");
    expect(dedicated?.decisionModel).toBe("Qwen3.5-4B");
  });

  it("degrades gracefully on timeout, HTTP 500, malformed JSON, and trips/recovers circuit breaker", async () => {
    let callCount = 0;
    let mode: "timeout" | "http500" | "malformed" | "ok" = "timeout";

    const mock = await startMockSystemOneServer(async (_req, _body, res) => {
      callCount += 1;
      if (mode === "timeout") {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (mode === "http500") {
        res.statusCode = 500;
        res.end("boom");
        return;
      }
      if (mode === "malformed") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            answers: { memory_status: { choice: "invalid_label" } },
          }),
        );
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          answers: {
            memory_status: {
              type: "choice",
              choice: "current",
              probabilities: {
                current: 0.9,
                superseded: 0.04,
                conflict: 0.03,
                unrelated: 0.03,
              },
            },
          },
        }),
      );
    });
    servers.push(mock.close);

    let nowMs = 10_000;
    const client = new LocalDecisionClient({
      enabled: true,
      baseUrl: mock.url,
      timeoutMs: 60,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 5_000,
      now: () => nowMs,
    });

    const r1 = await client.decideMemoryStatus({
      existingMemory: "A",
      candidateEvidence: "B",
    });
    expect(r1).toBeNull();
    expect(client.isCircuitOpen()).toBe(false);

    mode = "http500";
    const r2 = await client.decideMemoryStatus({
      existingMemory: "A",
      candidateEvidence: "B",
    });
    expect(r2).toBeNull();
    expect(client.isCircuitOpen()).toBe(true);

    // While circuit is open, no HTTP calls are issued.
    const countBeforeOpen = callCount;
    const summary = await client.classifyMemoryEntries("new evidence", [
      { id: "e1", text: "old fact" },
    ]);
    expect(callCount).toBe(countBeforeOpen);
    expect(summary.degraded).toBe(true);
    expect(summary.decisions).toEqual([{ id: "e1", decision: null }]);

    // After cooldown expires, half-open probe succeeds and closes circuit.
    nowMs += 6_000;
    mode = "malformed";
    expect(
      await client.decideMemoryStatus({
        existingMemory: "A",
        candidateEvidence: "B",
      }),
    ).toBeNull();

    mode = "ok";
    const recovered = await client.decideMemoryStatus({
      existingMemory: "A",
      candidateEvidence: "A confirmed",
    });
    expect(recovered?.label).toBe("current");
    expect(client.isCircuitOpen()).toBe(false);
  });

  it("degrades silently on MemoryChunkIndex when localDecision is disabled or absent", async () => {
    const index = new MemoryChunkIndex({
      dataRoot: "/tmp/nonexistent-memory-root",
      sql: {} as never,
    });
    expect(
      await index.decideMemoryStatus({
        existingMemory: "Uses oMLX",
        candidateEvidence: "Switched to oMLX v0.8.5",
      }),
    ).toBeNull();

    const batch = await index.classifyMemoryEntries("evidence", [
      { id: "x1", text: "memory entry" },
    ]);
    expect(batch.degraded).toBe(true);
    expect(batch.decisions).toEqual([{ id: "x1", decision: null }]);
    expect(batch.current).toEqual([]);
  });

  it("blocks 127.evil.com SSRF, cloud metadata hosts even with allowRemoteHost, HTTP 307 redirects, oversized bodies, and prototype keys", async () => {
    // 1. Strict IPv4 loopback check blocks 127.* domain lookalikes.
    for (const maliciousUrl of [
      "http://127.evil.com:8000",
      "http://127.0.0.1.nip.io:8000",
      "http://127.999.0.1:8000",
      "http://169.254.169.254:80",
      "http://0.0.0.0:8000",
    ]) {
      const c = new LocalDecisionClient({
        enabled: true,
        baseUrl: maliciousUrl,
      });
      expect(c.enabled, maliciousUrl).toBe(false);
      expect(c.baseUrl, maliciousUrl).toBeUndefined();
    }

    // 2. Cloud metadata & link-local addresses remain blocked even with allowRemoteHost: true.
    for (const metadataUrl of [
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://[fd00:ec2::254]/latest/meta-data",
      "http://[fe80::1]:8000",
      "http://0.0.0.0:8000",
    ]) {
      const c = new LocalDecisionClient({
        enabled: true,
        baseUrl: metadataUrl,
        allowRemoteHost: true,
      });
      expect(c.enabled, metadataUrl).toBe(false);
      expect(c.baseUrl, metadataUrl).toBeUndefined();
    }

    // 3. Refuses HTTP 307 cross-host redirect without following Location.
    let targetHit = false;
    const targetSrv = await startMockSystemOneServer((_req, _body, res) => {
      targetHit = true;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          answers: { memory_status: { type: "choice", choice: "current" } },
        }),
      );
    });
    servers.push(targetSrv.close);

    const redirectSrv = await startMockSystemOneServer((_req, _body, res) => {
      res.statusCode = 307;
      res.setHeader("Location", `${targetSrv.url}/v1/systemone`);
      res.end();
    });
    servers.push(redirectSrv.close);

    const redirectClient = new LocalDecisionClient({
      enabled: true,
      baseUrl: redirectSrv.url,
    });
    expect(
      await redirectClient.decideMemoryStatus({
        existingMemory: "Lives in Kyoto",
        candidateEvidence: "Moved to Osaka",
      }),
    ).toBeNull();
    expect(targetHit).toBe(false);

    // 4. Rejects oversized responses (> 256 KiB) cleanly without OOM or throwing.
    const hugeSrv = await startMockSystemOneServer((_req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      const padding = "x".repeat(300 * 1024);
      res.end(
        JSON.stringify({
          padding,
          answers: { memory_status: { type: "choice", choice: "current" } },
        }),
      );
    });
    servers.push(hugeSrv.close);

    const hugeClient = new LocalDecisionClient({
      enabled: true,
      baseUrl: hugeSrv.url,
    });
    expect(
      await hugeClient.decideMemoryStatus({
        existingMemory: "A",
        candidateEvidence: "B",
      }),
    ).toBeNull();

    // 5. Ignores prototype-polluting keys in probabilities and answers.
    const protoSrv = await startMockSystemOneServer((_req, _body, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        '{"answers":{"memory_status":{"type":"choice","choice":"current","probabilities":{"__proto__":0.99,"constructor":0.98,"current":0.95}}}}',
      );
    });
    servers.push(protoSrv.close);

    const protoClient = new LocalDecisionClient({
      enabled: true,
      baseUrl: protoSrv.url,
    });
    const protoRes = await protoClient.decideMemoryStatus({
      existingMemory: "A",
      candidateEvidence: "A",
    });
    expect(protoRes?.label).toBe("current");
    expect(
      Object.prototype.hasOwnProperty.call(
        protoRes?.probabilities,
        "__proto__",
      ),
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(
        protoRes?.probabilities,
        "constructor",
      ),
    ).toBe(false);
  });

  it("uses 4000ms default timeout and auto-discovers omlx-runtime.json with chat_model fallback", async () => {
    expect(DEFAULT_LOCAL_DECISION_TIMEOUT_MS).toBe(4_000);
    const defaultClient = createLocalDecisionClientFromEnvironment({
      MEMORY_LOCAL_DECISION_ENABLED: "true",
      MEMORY_LOCAL_DECISION_BASE_URL: "http://127.0.0.1:8000",
    });
    expect(defaultClient?.timeoutMs).toBe(4_000);

    const dir = mkdtempSync(path.join(tmpdir(), "linger-decision-desc-"));
    try {
      const seenModels: string[] = [];
      const seenAuth: Array<string | undefined> = [];
      const mock = await startMockSystemOneServer((req, body, res) => {
        seenModels.push(typeof body.model === "string" ? body.model : "");
        seenAuth.push(req.headers.authorization);
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            answers: {
              memory_status: {
                type: "choice",
                choice: "current",
                probabilities: {
                  current: 0.92,
                  superseded: 0.03,
                  conflict: 0.03,
                  unrelated: 0.02,
                },
              },
            },
            usage: { input_tokens: 120, output_tokens: 0 },
          }),
        );
      });
      servers.push(mock.close);

      const keyFile = path.join(dir, "omlx-api-key");
      writeFileSync(keyFile, "decision-token\n", { mode: 0o600 });
      const descPath = path.join(dir, "omlx-runtime.json");

      // Respect explicit opt-out.
      expect(
        createLocalDecisionClientFromEnvironment({
          MEMORY_LOCAL_DECISION_ENABLED: "false",
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descPath,
        }),
      ).toBeUndefined();
      expect(
        createLocalDecisionClientFromEnvironment({
          MEMORY_LOCAL_DECISION_ENABLED: "0",
          MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descPath,
        }),
      ).toBeUndefined();

      // Missing initially -> lazy activation on descriptor appearance.
      let nowMs = 2_000;
      const client = new LocalDecisionClient({
        enabled: true,
        descriptorFile: descPath,
        descriptorRefreshIntervalMs: 5_000,
        now: () => nowMs,
      });
      expect(client.enabled).toBe(false);

      // Omit decision_model -> falls back to chat_model (Qwen3.5-9B-MLX-4bit).
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: mock.url,
          api_key_file: keyFile,
          chat_model: "Qwen3.5-9B-MLX-4bit",
          embedding_model: "Qwen3-Embedding-0.6B-8bit",
        }),
      );
      nowMs += 6_000;
      expect(client.enabled).toBe(true);
      expect(client.decisionModel).toBe("Qwen3.5-9B-MLX-4bit");

      const first = await client.decideMemoryStatus({
        existingMemory: "Runs oMLX v0.8.5",
        candidateEvidence: "Still runs oMLX v0.8.5 on Apple M6",
      });
      expect(first?.label).toBe("current");
      expect(seenModels).toEqual(["Qwen3.5-9B-MLX-4bit"]);
      expect(seenAuth).toEqual(["Bearer decision-token"]);

      // Explicit decision_model overrides chat_model after mtime refresh.
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: mock.url,
          api_key: "inline-token",
          chat_model: "Qwen3.5-9B-MLX-4bit",
          decision_model: "clef-flash-4bit",
        }),
      );
      utimesSync(descPath, new Date(nowMs + 10_000), new Date(nowMs + 10_000));
      nowMs += 6_000;
      expect(client.decisionModel).toBe("clef-flash-4bit");

      await client.decideMemoryStatus({
        existingMemory: "A",
        candidateEvidence: "A",
      });
      expect(seenModels).toEqual(["Qwen3.5-9B-MLX-4bit", "clef-flash-4bit"]);
      expect(seenAuth).toEqual([
        "Bearer decision-token",
        "Bearer inline-token",
      ]);

      // Descriptor with neither decision_model nor chat_model disables cleanly.
      writeFileSync(
        descPath,
        JSON.stringify({
          version: 1,
          base_url: mock.url,
          embedding_model: "Qwen3-Embedding-0.6B-8bit",
        }),
      );
      utimesSync(descPath, new Date(nowMs + 20_000), new Date(nowMs + 20_000));
      nowMs += 6_000;
      expect(client.enabled).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
