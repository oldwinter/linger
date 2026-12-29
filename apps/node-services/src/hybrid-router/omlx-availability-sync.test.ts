import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  probeLoopbackOmlxAvailability,
  startOmlxAvailabilitySync,
} from "./omlx-availability-sync.js";
import { createHybridRouterRuntimeBridge } from "./runtime-bridge.js";
import { createSavingsLedger } from "./savings-ledger.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "linger-omlx-sync-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("omlx-availability-sync", () => {
  it("reads omlx-runtime.json, sends Bearer auth and X-oMLX-Cache-Store: off, and updates runtimeBridge & listeners", async () => {
    const dir = await makeTempDir();
    const secretKey = "omlx-sync-secret-token-never-log";
    const logLines: string[] = [];
    const logger = createJsonLogger({
      service: "node-services-test",
      write: (line) => logLines.push(line),
    });

    const seenRequests: {
      readonly url: string;
      readonly auth?: string;
      readonly cacheStore?: string;
    }[] = [];
    let currentMemoryBytes = 12 * 1024 ** 3;
    let modelLoaded = true;

    const server = http.createServer((req, res) => {
      seenRequests.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        cacheStore:
          typeof req.headers["x-omlx-cache-store"] === "string"
            ? req.headers["x-omlx-cache-store"]
            : undefined,
      });
      if (req.headers.authorization !== `Bearer ${secretKey}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.url === "/v1/models/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model_memory_used: modelLoaded ? currentMemoryBytes : 0,
            models: [
              {
                id: "bge-m3-embed",
                model_type: "embedding",
                loaded: true,
                memory_bytes: 512 * 1024 ** 2,
              },
              {
                id: "mlx-community/Qwen3-14B-4bit",
                model_type: "llm",
                loaded: modelLoaded,
                memory_bytes: modelLoaded ? currentMemoryBytes : 0,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Mock oMLX server did not bind");
    }

    const descriptorPath = path.join(dir, "omlx-runtime.json");
    await fs.writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: `http://127.0.0.1:${String(addr.port)}`,
        api_key: secretKey,
        chat_model: "mlx-community/Qwen3-14B-4bit",
      }),
      { mode: 0o600 },
    );

    const observedBytes: number[] = [];
    const ledger = createSavingsLedger({ logger });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger,
      logger,
      onAvailabilityChange: (snapshot) => {
        observedBytes.push(snapshot.activeLocalModelBytes);
      },
    });

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      environment: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
      pollIntervalMs: 60_000,
      logger,
    });

    try {
      const snap1 = await syncer.syncNow();
      expect(snap1.localModelAvailable).toBe(true);
      expect(snap1.effectiveLocalAvailable).toBe(true);
      expect(snap1.activeLocalModelId).toBe("mlx-community/Qwen3-14B-4bit");
      const expectedResidentBytes = 12 * 1024 ** 3 + 512 * 1024 ** 2;
      expect(snap1.activeLocalModelBytes).toBe(expectedResidentBytes);
      expect(observedBytes).toContain(expectedResidentBytes);

      expect(seenRequests.length).toBeGreaterThan(0);
      expect(seenRequests[0]).toEqual({
        url: "/v1/models/status",
        auth: `Bearer ${secretKey}`,
        cacheStore: "off",
      });
      // Secret key must never appear in logs.
      expect(logLines.join("\n")).not.toContain(secretKey);

      // Model unloads -> availability flips offline cleanly and memory bytes reset to 512 MiB (embed) or 0.
      modelLoaded = false;
      currentMemoryBytes = 0;
      const snap2 = await syncer.syncNow();
      expect(snap2.localModelAvailable).toBe(false);
      expect(snap2.activeLocalModelId).toBeNull();
    } finally {
      await syncer.stop();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls back through /api/status and /v1/models and degrades safely on 401, malformed JSON, or offline server", async () => {
    // 1. /v1/models/status returns 404 -> falls back to /api/status + /v1/models.
    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const fallbackFetch: typeof fetch = vi.fn(async (input) => {
      const url = toUrl(input);
      if (url.endsWith("/v1/models/status")) {
        return new Response("not found", { status: 404 });
      }
      if (url.endsWith("/api/status")) {
        return Response.json({
          status: "ok",
          models_loaded: 1,
          model_memory_used: 8 * 1024 ** 3,
        });
      }
      if (url.endsWith("/v1/models")) {
        return Response.json({
          data: [
            { id: "whisper-large-v3-turbo" },
            { id: "mlx-community/Qwen3-8B-4bit" },
          ],
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const fallback = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: fallbackFetch,
    });
    expect(fallback).toEqual({
      localModelAvailable: true,
      activeLocalModelId: "mlx-community/Qwen3-8B-4bit",
      activeLocalModelBytes: 8 * 1024 ** 3,
    });

    // 2. Unauthorized 401 degrades cleanly to offline without throwing.
    const unauth = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async () =>
        new Response("unauthorized", {
          status: 401,
        }),
    });
    expect(unauth).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });

    // 3. Malformed JSON degrades cleanly to offline.
    const malformed = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async () => new Response("{bad-json", { status: 200 }),
    });
    expect(malformed).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });

    // 4. Network error degrades cleanly to offline.
    const unreachable = await probeLoopbackOmlxAvailability({
      baseRootUrl: "http://127.0.0.1:8000",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(unreachable).toEqual({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });
  });

  it("honors shutdownSignal and stops periodic polling without leaking active probes", async () => {
    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    // Symlink descriptor must be rejected safely; falls back to default loopback.
    const realDesc = path.join(dir, "real-desc.json");
    await fs.writeFile(
      realDesc,
      JSON.stringify({
        version: 1,
        base_url: "https://remote.evil.example:8000",
        api_key: "should-not-leak",
      }),
      "utf8",
    );
    await fs.symlink(realDesc, descriptorPath);

    let probeCount = 0;
    const shutdown = new AbortController();
    const logger = createJsonLogger({
      service: "node-services-test",
      level: "off",
    });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      environment: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
      pollIntervalMs: 50,
      fetchImpl: async (url, init) => {
        probeCount += 1;
        const resolved =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url;
        // Never sends key to non-matching/rejected descriptor or non-loopback host.
        expect(resolved).toMatch(/^http:\/\/127\.0\.0\.1:8000\//u);
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBeNull();
        expect(headers.get("x-omlx-cache-store")).toBe("off");
        return Response.json({ models: [] });
      },
      logger,
      signal: shutdown.signal,
    });

    await syncer.syncNow();
    expect(runtimeBridge.getAvailability()).toMatchObject({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: 0,
    });

    shutdown.abort(new Error("shutdown"));
    await syncer.stop();
    const countAfterStop = probeCount;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(probeCount).toBe(countAfterStop);
  });

  it("separates provider=onnx-runtime retrieval descriptors from oMLX probes, preserves retrieval memory bytes, honors explicit chat URLs, and recovers across oMLX <-> onnx-runtime transitions", async () => {
    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "onnx-retrieval-api-key");
    const omlxKey1 = "omlx-secret-phase-1";
    const omlxKey2 = "omlx-secret-phase-3";
    const onnxKey = "onnx-retrieval-canary-do-not-inherit";
    await fs.writeFile(onnxKeyFile, `${onnxKey}\n`, { mode: 0o600 });

    let nowMs = 1_000;
    const seenUrls: string[] = [];
    const seenAuths: Array<string | null> = [];
    let currentExpectedKey = omlxKey1;
    let currentServedModel = "mlx-community/Qwen3-14B-4bit";
    let currentModelBytes = 10 * 1024 ** 3;

    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = toUrl(input);
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      seenUrls.push(url);
      seenAuths.push(auth);

      if (url.startsWith("http://127.0.0.1:41234")) {
        return new Response("ONNX proxy has no oMLX status endpoints", {
          status: 404,
        });
      }
      if (url.startsWith("http://127.0.0.1:11434")) {
        if (url.endsWith("/v1/models/status")) {
          return Response.json({
            model_memory_used: 4 * 1024 ** 3,
            models: [
              {
                id: "standalone-qwen3-4b",
                model_type: "llm",
                loaded: true,
                memory_bytes: 4 * 1024 ** 3,
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      }
      if (auth !== `Bearer ${currentExpectedKey}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.endsWith("/v1/models/status")) {
        return Response.json({
          model_memory_used: currentModelBytes,
          models: [
            {
              id: currentServedModel,
              model_type: "llm",
              loaded: true,
              memory_bytes: currentModelBytes,
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    const logger = createJsonLogger({
      service: "node-services-test",
      level: "off",
    });
    const runtimeBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });

    // 1. Direct provider: "onnx-runtime" (and uppercase/whitespace variant) -> 0 oMLX probes and preserves resident retrieval bytes.
    runtimeBridge.updateAvailability({
      localModelAvailable: true,
      activeLocalModelId: "stale-chat-model",
      activeLocalModelBytes: 640 * 1024 ** 2,
    });
    await fs.writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
        embedding_model: "qwen3-embedding-0.6b-onnx",
      }),
      { mode: 0o600 },
    );

    const syncer = startOmlxAvailabilitySync({
      runtimeBridge,
      descriptorFile: descriptorPath,
      environment: {},
      pollIntervalMs: 60_000,
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      logger,
    });

    try {
      const onnxSnap1 = await syncer.syncNow();
      expect(seenUrls).toHaveLength(0);
      expect(onnxSnap1.localModelAvailable).toBe(false);
      expect(onnxSnap1.effectiveLocalAvailable).toBe(false);
      expect(onnxSnap1.activeLocalModelId).toBeNull();
      expect(onnxSnap1.activeLocalModelBytes).toBe(640 * 1024 ** 2);

      // Uppercase/whitespace provider variant after cache expiry -> still 0 probes.
      nowMs += 10_000;
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "  ONNX-RUNTIME \n",
          base_url: "http://127.0.0.1:41234",
          api_key_file: onnxKeyFile,
          rerank_model: "qwen3-reranker-0.6b-onnx",
        }),
        { mode: 0o600 },
      );
      const onnxSnap2 = await syncer.syncNow();
      expect(seenUrls).toHaveLength(0);
      expect(onnxSnap2.localModelAvailable).toBe(false);
      expect(onnxSnap2.activeLocalModelId).toBeNull();
      expect(onnxSnap2.activeLocalModelBytes).toBe(640 * 1024 ** 2);

      // 2. Transition onnx-runtime -> explicit provider: "omlx" after cache expiry.
      nowMs += 10_000;
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "  oMLX ",
          base_url: "http://127.0.0.1:8123",
          api_key: omlxKey1,
          chat_model: currentServedModel,
        }),
        { mode: 0o600 },
      );
      const omlxSnap1 = await syncer.syncNow();
      expect(omlxSnap1.localModelAvailable).toBe(true);
      expect(omlxSnap1.activeLocalModelId).toBe("mlx-community/Qwen3-14B-4bit");
      expect(omlxSnap1.activeLocalModelBytes).toBe(10 * 1024 ** 3);
      expect(seenUrls).toEqual(["http://127.0.0.1:8123/v1/models/status"]);

      // 3. Transition oMLX -> onnx-runtime after cache expiry clears stale chat ID without zeroing memory bytes or probing ONNX.
      seenUrls.length = 0;
      seenAuths.length = 0;
      nowMs += 10_000;
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "onnx-runtime",
          base_url: "http://127.0.0.1:41234",
          api_key_file: onnxKeyFile,
          embedding_model: "qwen3-embedding-0.6b-onnx",
        }),
        { mode: 0o600 },
      );
      const onnxSnap3 = await syncer.syncNow();
      expect(seenUrls).toHaveLength(0);
      expect(onnxSnap3.localModelAvailable).toBe(false);
      expect(onnxSnap3.activeLocalModelId).toBeNull();
      expect(onnxSnap3.activeLocalModelBytes).toBe(10 * 1024 ** 3);

      // External retrieval memory updates remain intact across subsequent onnx-runtime syncs.
      runtimeBridge.updateAvailability({
        activeLocalModelBytes: 768 * 1024 ** 2,
      });
      nowMs += 10_000;
      const onnxSnap4 = await syncer.syncNow();
      expect(seenUrls).toHaveLength(0);
      expect(onnxSnap4.activeLocalModelId).toBeNull();
      expect(onnxSnap4.activeLocalModelBytes).toBe(768 * 1024 ** 2);

      // Empty or malformed descriptor JSON degrades cleanly without inheriting ONNX keyfile.
      for (const badRaw of ["", "{broken-json"]) {
        nowMs += 10_000;
        await fs.writeFile(descriptorPath, badRaw, { mode: 0o600 });
        const badSnap = await syncer.syncNow();
        expect(badSnap.localModelAvailable).toBe(false);
        expect(badSnap.activeLocalModelId).toBeNull();
        expect(seenAuths).not.toContain(`Bearer ${onnxKey}`);
      }
      seenUrls.length = 0;
      seenAuths.length = 0;

      // 4. Transition onnx-runtime -> legacy oMLX (omitted provider) recovers cleanly.
      nowMs += 10_000;
      currentExpectedKey = omlxKey2;
      currentServedModel = "mlx-community/Qwen3-8B-4bit";
      currentModelBytes = 6 * 1024 ** 3;
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          base_url: "http://127.0.0.1:8456",
          api_key: omlxKey2,
          chat_model: currentServedModel,
        }),
        { mode: 0o600 },
      );
      const omlxSnap2 = await syncer.syncNow();
      expect(omlxSnap2.localModelAvailable).toBe(true);
      expect(omlxSnap2.activeLocalModelId).toBe("mlx-community/Qwen3-8B-4bit");
      expect(omlxSnap2.activeLocalModelBytes).toBe(6 * 1024 ** 3);
      expect(seenUrls).toEqual(["http://127.0.0.1:8456/v1/models/status"]);
      expect(seenAuths).not.toContain(`Bearer ${onnxKey}`);
    } finally {
      await syncer.stop();
    }

    // 5. Explicit user-configured chat URL override alongside onnx-runtime descriptor works without inheriting ONNX keyfile.
    seenUrls.length = 0;
    seenAuths.length = 0;
    await fs.writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
        embedding_model: "qwen3-embedding-0.6b-onnx",
      }),
      { mode: 0o600 },
    );
    const explicitBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    const explicitSyncer = startOmlxAvailabilitySync({
      runtimeBridge: explicitBridge,
      loopbackLlmUrl: "http://127.0.0.1:11434",
      descriptorFile: descriptorPath,
      environment: {},
      pollIntervalMs: 60_000,
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      logger,
    });
    try {
      const explicitSnap = await explicitSyncer.syncNow();
      expect(explicitSnap.localModelAvailable).toBe(true);
      expect(explicitSnap.activeLocalModelId).toBe("standalone-qwen3-4b");
      expect(explicitSnap.activeLocalModelBytes).toBe(4 * 1024 ** 3);
      expect(seenUrls).toEqual(["http://127.0.0.1:11434/v1/models/status"]);
      expect(seenAuths).toEqual([null]);
    } finally {
      await explicitSyncer.stop();
    }
  });
});
