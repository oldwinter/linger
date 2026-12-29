import { renameSync, writeFileSync } from "node:fs";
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

const fsAccessCounts = vi.hoisted(() => ({
  stats: new Map<string, number>(),
  reads: new Map<string, number>(),
  reset(): void {
    this.stats.clear();
    this.reads.clear();
  },
  statCount(targetPath: string): number {
    return this.stats.get(targetPath) ?? 0;
  },
  readCount(targetPath: string): number {
    return this.reads.get(targetPath) ?? 0;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: new Proxy(actual.lstatSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.stats.set(key, (fsAccessCounts.stats.get(key) ?? 0) + 1);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    readFileSync: new Proxy(actual.readFileSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.reads.set(key, (fsAccessCounts.reads.get(key) ?? 0) + 1);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
  };
});

function atomicWriteJson(targetPath: string, payload: unknown): void {
  const tempPath = `${targetPath}.tmp-${String(process.hrtime.bigint())}`;
  writeFileSync(tempPath, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tempPath, targetPath);
}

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

      // Uppercase/space-padded provider variant after cache expiry -> still 0 probes.
      nowMs += 10_000;
      await fs.writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "  ONNX-RUNTIME  ",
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

  it("rejects null and all non-string provider values with zero keyfile accesses, revalidates ONNX takeover inside 5s, and preserves retrieval memory across standalone chat probe failures", async () => {
    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const markerFile = path.join(dir, "router-marker.key");
    const onnxKeyA = path.join(dir, "router-onnx-a.key");
    const onnxKeyB = path.join(dir, "router-onnx-b.key");
    writeFileSync(markerFile, "router-non-string-marker\n", { mode: 0o600 });
    writeFileSync(onnxKeyA, "router-onnx-secret-a\n", { mode: 0o600 });
    writeFileSync(onnxKeyB, "router-onnx-secret-b\n", { mode: 0o600 });

    const logger = createJsonLogger({
      service: "node-services-test",
      level: "off",
    });
    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // 1. Non-string providers (including null) never stat or read api_key_file and never probe :41234.
    let nowMs = 0;
    const seenNonString: Array<{
      readonly url: string;
      readonly auth: string | null;
    }> = [];
    const nonStringBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: null,
      base_url: "http://127.0.0.1:41234",
      api_key_file: markerFile,
    });
    fsAccessCounts.reset();

    const nonStringSyncer = startOmlxAvailabilitySync({
      runtimeBridge: nonStringBridge,
      descriptorFile: descriptorPath,
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => nowMs,
      logger,
      fetchImpl: async (input, init) => {
        seenNonString.push({
          url: toUrl(input),
          auth: new Headers(init?.headers).get("authorization"),
        });
        return Response.json({ models: [] });
      },
    });
    try {
      await nonStringSyncer.syncNow();
      expect(fsAccessCounts.statCount(markerFile)).toBe(0);
      expect(fsAccessCounts.readCount(markerFile)).toBe(0);
      expect(seenNonString.some((r) => r.url.includes(":41234"))).toBe(false);
      expect(seenNonString.some((r) => r.auth !== null)).toBe(false);

      for (const badProvider of [
        "",
        "   ",
        "\t\r\n",
        false,
        true,
        0,
        42,
        [],
        { id: "omlx" },
      ]) {
        nowMs += 1_000;
        atomicWriteJson(descriptorPath, {
          version: 1,
          provider: badProvider,
          base_url: "http://127.0.0.1:41234",
          api_key_file: markerFile,
        });
        fsAccessCounts.reset();
        seenNonString.length = 0;
        await nonStringSyncer.syncNow();
        expect(fsAccessCounts.statCount(markerFile)).toBe(0);
        expect(fsAccessCounts.readCount(markerFile)).toBe(0);
        expect(seenNonString.some((r) => r.url.includes(":41234"))).toBe(false);
        expect(seenNonString.some((r) => r.auth !== null)).toBe(false);
      }
    } finally {
      await nonStringSyncer.stop();
    }

    // 2. Five-second window revalidation: missing -> ONNX on 41234 at +1,000ms and oMLX :8000 -> ONNX :8000 at +1,000ms.
    const missingDescPath = path.join(dir, "missing-then-onnx.json");
    let windowNowMs = 0;
    const windowUrls: string[] = [];
    const windowBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    const windowSyncer = startOmlxAvailabilitySync({
      runtimeBridge: windowBridge,
      descriptorFile: missingDescPath,
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => windowNowMs,
      logger,
      fetchImpl: async (input) => {
        windowUrls.push(toUrl(input));
        return Response.json({
          model_memory_used: 2 * 1024 ** 3,
          models: [
            {
              id: "qwen-8000",
              model_type: "llm",
              loaded: true,
              memory_bytes: 2 * 1024 ** 3,
            },
          ],
        });
      },
    });
    try {
      const primeMissing = await windowSyncer.syncNow();
      expect(primeMissing.localModelAvailable).toBe(true);
      expect(windowUrls).toEqual(["http://127.0.0.1:8000/v1/models/status"]);

      windowUrls.length = 0;
      fsAccessCounts.reset();
      windowNowMs = 1_000;
      atomicWriteJson(missingDescPath, {
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyA,
      });
      const afterMissingOnnx = await windowSyncer.syncNow();
      expect(windowUrls).toHaveLength(0);
      expect(fsAccessCounts.statCount(onnxKeyA)).toBe(0);
      expect(fsAccessCounts.readCount(onnxKeyA)).toBe(0);
      expect(afterMissingOnnx.localModelAvailable).toBe(false);
      expect(afterMissingOnnx.activeLocalModelId).toBeNull();

      // Switch to oMLX on :8000 at t=2,000ms, then replace with ONNX on :8000 at t=3,000ms (+1,000ms).
      windowNowMs = 2_000;
      atomicWriteJson(missingDescPath, {
        version: 1,
        provider: "omlx",
        base_url: "http://127.0.0.1:8000",
        api_key: "omlx-8000-secret",
      });
      const primedOmlx8000 = await windowSyncer.syncNow();
      expect(primedOmlx8000.localModelAvailable).toBe(true);
      expect(primedOmlx8000.activeLocalModelId).toBe("qwen-8000");

      windowUrls.length = 0;
      fsAccessCounts.reset();
      windowNowMs = 3_000;
      atomicWriteJson(missingDescPath, {
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:8000",
        api_key_file: onnxKeyB,
      });
      const afterSamePortOnnx = await windowSyncer.syncNow();
      expect(windowUrls).toHaveLength(0);
      expect(fsAccessCounts.statCount(onnxKeyB)).toBe(0);
      expect(fsAccessCounts.readCount(onnxKeyB)).toBe(0);
      expect(afterSamePortOnnx.localModelAvailable).toBe(false);
      expect(afterSamePortOnnx.activeLocalModelId).toBeNull();
    } finally {
      await windowSyncer.stop();
    }

    // 3. Standalone chat endpoint (:8333) alongside ONNX (:41234) preserves reported retrieval memory when :8333 rejects.
    const hybridDescPath = path.join(dir, "hybrid-onnx-8333.json");
    atomicWriteJson(hybridDescPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyA,
    });
    let standaloneNowMs = 0;
    let standaloneOnline = true;
    const standaloneBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    const standaloneSyncer = startOmlxAvailabilitySync({
      runtimeBridge: standaloneBridge,
      loopbackLlmUrl: "http://127.0.0.1:8333",
      descriptorFile: hybridDescPath,
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => standaloneNowMs,
      logger,
      fetchImpl: async () => {
        if (!standaloneOnline) {
          throw new TypeError("connect ECONNREFUSED 127.0.0.1:8333");
        }
        return Response.json({
          model_memory_used: 4 * 1024 ** 3,
          models: [
            {
              id: "standalone-qwen-8333",
              model_type: "llm",
              loaded: true,
              memory_bytes: 4 * 1024 ** 3,
            },
          ],
        });
      },
    });
    try {
      const initialSnap = await standaloneSyncer.syncNow();
      expect(initialSnap.localModelAvailable).toBe(true);
      expect(initialSnap.activeLocalModelId).toBe("standalone-qwen-8333");
      expect(initialSnap.activeLocalModelBytes).toBe(4 * 1024 ** 3);

      // Report 640 MiB of resident ONNX retrieval memory, then fail the standalone chat endpoint.
      const retrievalFootprintBytes = 671_088_640;
      standaloneBridge.updateAvailability({
        activeLocalModelBytes: retrievalFootprintBytes,
      });
      standaloneOnline = false;
      standaloneNowMs += 6_000;
      const offlineSnap = await standaloneSyncer.syncNow();
      expect(offlineSnap.localModelAvailable).toBe(false);
      expect(offlineSnap.activeLocalModelId).toBeNull();
      expect(offlineSnap.activeLocalModelBytes).toBe(retrievalFootprintBytes);

      // Subsequent offline syncs retain the 640 MiB retrieval footprint.
      standaloneNowMs += 6_000;
      const offlineSnap2 = await standaloneSyncer.syncNow();
      expect(offlineSnap2.activeLocalModelBytes).toBe(retrievalFootprintBytes);

      // When standalone chat recovers, resident memory accounts for both runtimes.
      standaloneOnline = true;
      standaloneNowMs += 6_000;
      const recoveredSnap = await standaloneSyncer.syncNow();
      expect(recoveredSnap.localModelAvailable).toBe(true);
      expect(recoveredSnap.activeLocalModelId).toBe("standalone-qwen-8333");
      expect(recoveredSnap.activeLocalModelBytes).toBe(
        4 * 1024 ** 3 + retrievalFootprintBytes,
      );

      // Equal-byte retrieval accounting is tested in its dedicated regression test below.
    } finally {
      await standaloneSyncer.stop();
    }
  });

  it("preserves equal-byte retrieval memory across standalone chat probe failures and aborts mid-probe ONNX takeovers", async () => {
    const dir = await makeTempDir();
    const onnxKeyA = path.join(dir, "router-equal-onnx-a.key");
    const onnxKeyB = path.join(dir, "router-equal-onnx-b.key");
    writeFileSync(onnxKeyA, "router-equal-onnx-secret-a\n", { mode: 0o600 });
    writeFileSync(onnxKeyB, "router-equal-onnx-secret-b\n", { mode: 0o600 });
    const logger = createJsonLogger({
      service: "node-services-test",
      level: "off",
    });
    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // 1. Equal-byte retrieval memory preservation when standalone chat probe subsequently fails.
    const eqDescPath = path.join(dir, "equal-bytes-onnx.json");
    atomicWriteJson(eqDescPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyA,
    });
    let eqNowMs = 0;
    let eqStandaloneOnline = true;
    const eqBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    const eqSyncer = startOmlxAvailabilitySync({
      runtimeBridge: eqBridge,
      loopbackLlmUrl: "http://127.0.0.1:8333",
      descriptorFile: eqDescPath,
      environment: {},
      pollIntervalMs: 60_000,
      nowMs: () => eqNowMs,
      logger,
      fetchImpl: async () => {
        if (!eqStandaloneOnline) {
          throw new TypeError("connect ECONNREFUSED 127.0.0.1:8333");
        }
        return Response.json({
          model_memory_used: 4 * 1024 ** 3,
          models: [
            {
              id: "standalone-qwen-8333",
              model_type: "llm",
              loaded: true,
              memory_bytes: 4 * 1024 ** 3,
            },
          ],
        });
      },
    });
    try {
      const firstSnap = await eqSyncer.syncNow();
      expect(firstSnap.activeLocalModelBytes).toBe(4 * 1024 ** 3);

      // External retrieval reports the exact same byte count (4 GiB === lastPublishedBytes).
      eqBridge.updateAvailability({
        activeLocalModelBytes: 4 * 1024 ** 3,
      });
      eqStandaloneOnline = false;
      eqNowMs += 6_000;
      const equalOfflineSnap = await eqSyncer.syncNow();
      expect(equalOfflineSnap.localModelAvailable).toBe(false);
      expect(equalOfflineSnap.activeLocalModelId).toBeNull();
      expect(equalOfflineSnap.activeLocalModelBytes).toBe(4 * 1024 ** 3);
    } finally {
      await eqSyncer.stop();
    }

    // 2. Accepts provider="mlx", aborts multi-step probes & discards stale availability on mid-probe ONNX takeover, and ignores non-loopback LAN port 8000 env vars.
    const raceDescPath = path.join(dir, "race-mlx-onnx.json");
    let raceNowMs = 0;
    let triggerTakeoverOnProbe = false;
    const raceUrls: string[] = [];
    const raceBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    atomicWriteJson(raceDescPath, {
      version: 1,
      provider: "  MLX ",
      base_url: "http://127.0.0.1:8123",
      api_key: "mlx-sync-secret",
    });
    const raceSyncer = startOmlxAvailabilitySync({
      runtimeBridge: raceBridge,
      descriptorFile: raceDescPath,
      environment: {
        LOCAL_AI_LAB_LLM_URL: "http://192.168.1.50:8000",
      },
      pollIntervalMs: 60_000,
      nowMs: () => raceNowMs,
      logger,
      fetchImpl: async (input) => {
        const url = toUrl(input);
        raceUrls.push(url);
        if (triggerTakeoverOnProbe) {
          atomicWriteJson(raceDescPath, {
            version: 1,
            provider: "onnx-runtime",
            base_url: "http://127.0.0.1:8123",
            api_key_file: onnxKeyB,
          });
          return new Response("not found", { status: 404 });
        }
        return Response.json({
          model_memory_used: 3 * 1024 ** 3,
          models: [
            {
              id: "mlx-community/Qwen3-4B-4bit",
              model_type: "llm",
              loaded: true,
              memory_bytes: 3 * 1024 ** 3,
            },
          ],
        });
      },
    });
    try {
      const mlxSnap = await raceSyncer.syncNow();
      expect(mlxSnap.localModelAvailable).toBe(true);
      expect(mlxSnap.activeLocalModelId).toBe("mlx-community/Qwen3-4B-4bit");
      expect(raceUrls).toEqual(["http://127.0.0.1:8123/v1/models/status"]);

      raceUrls.length = 0;
      fsAccessCounts.reset();
      raceNowMs += 6_000;
      triggerTakeoverOnProbe = true;
      const raceSnap = await raceSyncer.syncNow();
      expect(raceUrls).toEqual(["http://127.0.0.1:8123/v1/models/status"]);
      expect(raceSnap.localModelAvailable).toBe(false);
      expect(raceSnap.activeLocalModelId).toBeNull();
      expect(fsAccessCounts.statCount(onnxKeyB)).toBe(0);
      expect(fsAccessCounts.readCount(onnxKeyB)).toBe(0);
    } finally {
      await raceSyncer.stop();
    }
  });

  it("rejects control-character descriptor providers without keyfile reads and re-probes when a managed oMLX endpoint is replaced mid-probe", async () => {
    const dir = await makeTempDir();
    const logger = createJsonLogger({
      service: "node-services-test",
      level: "off",
    });
    const toUrl = (input: URL | RequestInfo): string =>
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    // 1. Control-character providers (LF, HT, CR, DEL, C1) never stat or read api_key_file and fall back to :8000.
    const ctrlDescPath = path.join(dir, "ctrl-provider.json");
    const ctrlMarker = path.join(dir, "ctrl-marker.key");
    writeFileSync(ctrlMarker, "ctrl-marker-secret\n", { mode: 0o600 });

    for (const badProvider of [
      "omlx\n",
      "\tmlx",
      "mlx-lm\r",
      "omlx\tmanaged",
      "omlx\u007f",
      "omlx-test\u0081",
    ]) {
      atomicWriteJson(ctrlDescPath, {
        version: 1,
        provider: badProvider,
        base_url: "http://127.0.0.1:41234",
        api_key_file: ctrlMarker,
      });
      const seenUrls: string[] = [];
      const seenAuths: Array<string | null> = [];
      const bridge = createHybridRouterRuntimeBridge({
        ledger: createSavingsLedger({ logger }),
        logger,
      });
      fsAccessCounts.reset();
      const syncer = startOmlxAvailabilitySync({
        runtimeBridge: bridge,
        descriptorFile: ctrlDescPath,
        environment: {},
        pollIntervalMs: 60_000,
        logger,
        fetchImpl: async (input, init) => {
          seenUrls.push(toUrl(input));
          seenAuths.push(new Headers(init?.headers).get("authorization"));
          return Response.json({
            model_memory_used: 1024 ** 3,
            models: [
              {
                id: "qwen-fallback-8000",
                model_type: "llm",
                loaded: true,
                memory_bytes: 1024 ** 3,
              },
            ],
          });
        },
      });
      try {
        const snap = await syncer.syncNow();
        expect(snap.localModelAvailable).toBe(true);
        expect(snap.activeLocalModelId).toBe("qwen-fallback-8000");
        expect(seenUrls).toEqual(["http://127.0.0.1:8000/v1/models/status"]);
        expect(seenAuths).toEqual([null]);
        expect(fsAccessCounts.statCount(ctrlMarker)).toBe(0);
        expect(fsAccessCounts.readCount(ctrlMarker)).toBe(0);
      } finally {
        await syncer.stop();
      }
    }

    // 2. Managed oMLX on :41234 replaced mid-probe with oMLX on :45555 -> discards :41234 result and probes :45555 before publishing.
    const migrateDescPath = path.join(dir, "migrate-omlx-ports.json");
    atomicWriteJson(migrateDescPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:41234",
      api_key: "key-41234",
    });

    let triggerPortSwap = false;
    let port45555Online = false;
    const migrateUrls: string[] = [];
    const migrateBridge = createHybridRouterRuntimeBridge({
      ledger: createSavingsLedger({ logger }),
      logger,
    });
    const migrateSyncer = startOmlxAvailabilitySync({
      runtimeBridge: migrateBridge,
      descriptorFile: migrateDescPath,
      environment: {},
      pollIntervalMs: 60_000,
      logger,
      fetchImpl: async (input) => {
        const url = toUrl(input);
        migrateUrls.push(url);
        if (url === "http://127.0.0.1:41234/v1/models/status") {
          if (triggerPortSwap) {
            atomicWriteJson(migrateDescPath, {
              version: 1,
              provider: "omlx",
              base_url: "http://127.0.0.1:45555",
              api_key: "key-45555",
            });
          }
          return Response.json({
            model_memory_used: 671_088_640,
            models: [
              {
                id: "qwen",
                model_type: "llm",
                loaded: true,
                memory_bytes: 671_088_640,
              },
            ],
          });
        }
        if (url === "http://127.0.0.1:45555/v1/models/status") {
          if (!port45555Online) {
            return new Response("offline", { status: 503 });
          }
          return Response.json({
            model_memory_used: 1_073_741_824,
            models: [
              {
                id: "gemma-45555",
                model_type: "llm",
                loaded: true,
                memory_bytes: 1_073_741_824,
              },
            ],
          });
        }
        return new Response("unexpected", { status: 503 });
      },
    });

    try {
      const initialSnap = await migrateSyncer.syncNow();
      expect(initialSnap.localModelAvailable).toBe(true);
      expect(initialSnap.activeLocalModelId).toBe("qwen");

      // Mid-probe switch to offline :45555 must not publish stale qwen from :41234.
      migrateUrls.length = 0;
      triggerPortSwap = true;
      port45555Online = false;
      const swappedOffline = await migrateSyncer.syncNow();
      expect(migrateUrls).toEqual([
        "http://127.0.0.1:41234/v1/models/status",
        "http://127.0.0.1:45555/v1/models/status",
      ]);
      expect(swappedOffline.localModelAvailable).toBe(false);
      expect(swappedOffline.activeLocalModelId).toBeNull();
      expect(swappedOffline.activeLocalModelBytes).toBe(0);

      // Reset to :41234 and mid-probe switch to online :45555 -> publishes gemma-45555 from :45555.
      triggerPortSwap = false;
      atomicWriteJson(migrateDescPath, {
        version: 1,
        provider: "omlx",
        base_url: "http://127.0.0.1:41234",
        api_key: "key-41234",
      });
      await migrateSyncer.syncNow();

      migrateUrls.length = 0;
      triggerPortSwap = true;
      port45555Online = true;
      const swappedOnline = await migrateSyncer.syncNow();
      expect(migrateUrls).toEqual([
        "http://127.0.0.1:41234/v1/models/status",
        "http://127.0.0.1:45555/v1/models/status",
      ]);
      expect(swappedOnline.localModelAvailable).toBe(true);
      expect(swappedOnline.activeLocalModelId).toBe("gemma-45555");
      expect(swappedOnline.activeLocalModelBytes).toBe(1_073_741_824);
    } finally {
      await migrateSyncer.stop();
    }
  });
});
