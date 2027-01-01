import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import * as serviceKit from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createBuiltInPersona,
  CyberDebateOrchestrator,
} from "./cyber-debate.js";
import {
  ArenaOmlxDescriptorCache,
  classifyOmlxDescriptorProvider,
  inspectLocalArenaOmlxDescriptor,
  LoopbackServedModelResolver,
  normalizeOmlxWireModelId,
  readLocalArenaOmlxDescriptor,
  sameLoopbackOrigin,
} from "./omlx-runtime.js";
import {
  assertLoopbackUrl,
  createLoopbackLlmCaller,
  LocalChatRuntimeUnavailableError,
} from "./types.js";

const fsAccessCounts = vi.hoisted(() => ({
  stats: new Map<string, number>(),
  reads: new Map<string, number>(),
  beforeSyncRead: undefined as ((targetPath: string) => void) | undefined,
  reset(): void {
    this.stats.clear();
    this.reads.clear();
    this.beforeSyncRead = undefined;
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
    openSync: new Proxy(actual.openSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.reads.set(key, (fsAccessCounts.reads.get(key) ?? 0) + 1);
        fsAccessCounts.beforeSyncRead?.(key);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    readFileSync: new Proxy(actual.readFileSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.reads.set(key, (fsAccessCounts.reads.get(key) ?? 0) + 1);
        fsAccessCounts.beforeSyncRead?.(key);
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

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-arena-omlx-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  fsAccessCounts.reset();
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

async function startAuthOmlxMock(options: {
  expectedKey: string;
  servedModels: () => string[];
}): Promise<{
  baseUrl: string;
  modelsRequests: Array<{
    authorization: string | undefined;
    cacheStore: string | undefined;
  }>;
  chatRequests: Array<{
    authorization: string | undefined;
    cacheStore: string | undefined;
    model: string | undefined;
  }>;
}> {
  const modelsRequests: Array<{
    authorization: string | undefined;
    cacheStore: string | undefined;
  }> = [];
  const chatRequests: Array<{
    authorization: string | undefined;
    cacheStore: string | undefined;
    model: string | undefined;
  }> = [];

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    const cacheStore = req.headers["x-omlx-cache-store"] as string | undefined;
    if (auth !== `Bearer ${options.expectedKey}`) {
      if (req.url === "/v1/models") {
        modelsRequests.push({ authorization: auth, cacheStore });
      } else {
        chatRequests.push({
          authorization: auth,
          cacheStore,
          model: undefined,
        });
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }

    if (req.method === "GET" && req.url === "/v1/models") {
      modelsRequests.push({ authorization: auth, cacheStore });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: options.servedModels().map((id) => ({ id, object: "model" })),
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
        chatRequests.push({
          authorization: auth,
          cacheStore,
          model: payload.model,
        });
        const served = options.servedModels();
        const baseModel = payload.model?.split("::")[0] ?? "";
        if (!payload.model || !served.includes(baseModel)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: `model not found: ${payload.model ?? ""}` },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `Answered by ${payload.model}`,
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8 },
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
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    modelsRequests,
    chatRequests,
  };
}

describe("local-arena managed oMLX Bearer auth and servedID alignment (#711)", () => {
  it("normalizes oMLX wire IDs and compares loopback origins accurately", () => {
    expect(normalizeOmlxWireModelId("mlx-community/Qwen3-8B-4bit")).toBe(
      "mlx-community--Qwen3-8B-4bit",
    );
    expect(
      sameLoopbackOrigin(
        new URL("http://127.0.0.1:8000"),
        new URL("http://localhost:8000/v1"),
      ),
    ).toBe(true);
    expect(
      sameLoopbackOrigin(
        new URL("http://127.0.0.1:8000"),
        new URL("http://127.0.0.1:8001"),
      ),
    ).toBe(false);
  });

  it("reads omlx-runtime.json, sends Bearer auth, resolves wireID to servedID (preserving LoRA suffix), and powers CyberDebateEngine without 401/404", async () => {
    const expectedKey = "omlx-arena-secret-711";
    let activeModels = ["bge-m3-embeddings", "mlx-community/Qwen3-8B-4bit"];
    const mock = await startAuthOmlxMock({
      expectedKey,
      servedModels: () => activeModels,
    });

    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: mock.baseUrl,
        api_key: expectedKey,
        chat_model: "mlx-community/Qwen3-8B-4bit",
      }),
      { mode: 0o600 },
    );

    // Default :8000 URL dynamically redirects to descriptor base_url and injects Bearer token.
    const caller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      environment: {
        MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descriptorPath,
      },
      timeoutMs: 5_000,
    });

    // Wire ID with "--" is aligned to oMLX servedID with "/" and preserves "::adapter" suffix.
    const res = await caller({
      modelId: "mlx-community--Qwen3-8B-4bit::lora-v2",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Hello" },
      ],
      maxTokens: 64,
    });
    expect(res.content).toBe(
      "Answered by mlx-community/Qwen3-8B-4bit::lora-v2",
    );
    expect(mock.chatRequests).toHaveLength(1);
    expect(mock.chatRequests[0]).toEqual({
      authorization: `Bearer ${expectedKey}`,
      cacheStore: "off",
      model: "mlx-community/Qwen3-8B-4bit::lora-v2",
    });

    // Model swap triggers 404 retry with refreshed /v1/models discovery.
    activeModels = ["mlx-community/Gemma-3-12B-4bit"];
    const swapped = await caller({
      modelId: "mlx-community--Gemma-3-12B-4bit",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Swap check" },
      ],
      maxTokens: 64,
    });
    expect(swapped.content).toBe("Answered by mlx-community/Gemma-3-12B-4bit");
    expect(
      mock.modelsRequests.every(
        (r) => r.authorization === `Bearer ${expectedKey}`,
      ),
    ).toBe(true);

    // End-to-end CyberDebateOrchestrator succeeds against --api-key protected oMLX.
    const debate = new CyberDebateOrchestrator({ llmCaller: caller });
    const result = await debate.runDebate({
      topic: "Should we enable local prefix caching?",
      moderatorModelId: "mlx-community--Gemma-3-12B-4bit",
      rounds: 1,
      personas: [
        createBuiltInPersona("sharp_pm", "mlx-community--Gemma-3-12B-4bit"),
        createBuiltInPersona(
          "paranoid_security",
          "mlx-community--Gemma-3-12B-4bit",
        ),
      ],
    });
    expect(result.completedRounds).toBe(1);
    expect(result.rounds[0]?.turns).toHaveLength(2);
  });

  it("supports api_key_file, blocks symlink descriptors, and never leaks oMLX Bearer key to unrelated loopback ports", async () => {
    const expectedKey = "omlx-file-key-999";
    const mock = await startAuthOmlxMock({
      expectedKey,
      servedModels: () => ["mlx-community/Qwen3-4B-4bit"],
    });

    // Separate unauthenticated loopback server on a different port.
    let otherServerAuth: string | undefined;
    const otherServer = http.createServer((req, res) => {
      otherServerAuth = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "other-loopback-ok" } }],
        }),
      );
    });
    await new Promise<void>((resolve) => {
      otherServer.listen(0, "127.0.0.1", () => resolve());
    });
    openServers.push(otherServer);
    const otherPort = (otherServer.address() as AddressInfo).port;
    const otherBaseUrl = `http://127.0.0.1:${otherPort}`;

    const dir = makeTempDir();
    const keyFile = path.join(dir, "omlx.key");
    writeFileSync(keyFile, `${expectedKey}\n`, { mode: 0o600 });
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: mock.baseUrl,
        api_key_file: keyFile,
        chat_model: "mlx-community/Qwen3-4B-4bit",
      }),
      { mode: 0o600 },
    );

    // Matching origin receives Bearer token from api_key_file.
    const authCaller = createLoopbackLlmCaller({
      baseUrl: mock.baseUrl,
      descriptorFile: descriptorPath,
      timeoutMs: 5_000,
    });
    const authResp = await authCaller({
      modelId: "mlx-community--Qwen3-4B-4bit",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      maxTokens: 64,
    });
    expect(authResp.content).toBe("Answered by mlx-community/Qwen3-4B-4bit");

    // Different loopback port MUST NOT receive the oMLX Bearer token.
    const otherCaller = createLoopbackLlmCaller({
      baseUrl: otherBaseUrl,
      descriptorFile: descriptorPath,
      timeoutMs: 5_000,
    });
    const otherResp = await otherCaller({
      modelId: "custom-local-model",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      maxTokens: 64,
    });
    expect(otherResp.content).toBe("other-loopback-ok");
    expect(otherServerAuth).toBeUndefined();

    // Symlink descriptor is ignored (returns 401 when talking directly to auth-protected mock).
    const symlinkPath = path.join(dir, "symlink-runtime.json");
    symlinkSync(descriptorPath, symlinkPath);
    const symlinkCaller = createLoopbackLlmCaller({
      baseUrl: mock.baseUrl,
      descriptorFile: symlinkPath,
      timeoutMs: 5_000,
    });
    await expect(
      symlinkCaller({
        modelId: "mlx-community/Qwen3-4B-4bit",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        maxTokens: 64,
      }),
    ).rejects.toThrow(/HTTP 401/);
  });

  it('treats "local-default" and case variants as sentinels that probe /v1/models and resolve to the loaded local chat model (#1198)', async () => {
    const expectedKey = "omlx-sentinel-key-1198";
    let activeModels = ["bge-m3-embeddings", "mlx-community/Qwen3-8B-4bit"];
    const mock = await startAuthOmlxMock({
      expectedKey,
      servedModels: () => activeModels,
    });

    // Direct resolver check without descriptorChatModel: must probe /v1/models and skip embedding model.
    const resolver = new LoopbackServedModelResolver();
    const endpointUrl = new URL(`${mock.baseUrl}/v1/chat/completions`);
    const resolvedLower = await resolver.resolveModelId({
      requestedModelId: "local-default",
      endpointUrl,
      apiKey: expectedKey,
      fetchImpl: fetch,
      cacheStoreHeader: "x-omlx-cache-store",
    });
    expect(resolvedLower).toBe("mlx-community/Qwen3-8B-4bit");
    expect(mock.modelsRequests).toHaveLength(1);

    // Case variant "Local-Default" and PI-prefixed "omlx-local/local-default" also resolve as sentinels.
    const resolvedMixed = await resolver.resolveModelId({
      requestedModelId: "Local-Default",
      endpointUrl,
      apiKey: expectedKey,
      fetchImpl: fetch,
      cacheStoreHeader: "x-omlx-cache-store",
    });
    expect(resolvedMixed).toBe("mlx-community/Qwen3-8B-4bit");

    const resolvedPrefixed = await resolver.resolveModelId({
      requestedModelId: "omlx-local/Local-Default::lora-v1",
      endpointUrl,
      apiKey: expectedKey,
      fetchImpl: fetch,
      cacheStoreHeader: "x-omlx-cache-store",
    });
    expect(resolvedPrefixed).toBe("mlx-community/Qwen3-8B-4bit::lora-v1");

    // End-to-end loopback caller without descriptor chat_model resolves "local-default" via /v1/models instead of 404.
    const caller = createLoopbackLlmCaller({
      baseUrl: mock.baseUrl,
      apiKey: expectedKey,
      timeoutMs: 5_000,
    });
    const lowerRes = await caller({
      modelId: "local-default",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      maxTokens: 64,
    });
    expect(lowerRes.content).toBe("Answered by mlx-community/Qwen3-8B-4bit");

    const mixedRes = await caller({
      modelId: "Local-Default",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi again" },
      ],
      maxTokens: 64,
    });
    expect(mixedRes.content).toBe("Answered by mlx-community/Qwen3-8B-4bit");
    expect(mock.chatRequests.map((r) => r.model)).toEqual([
      "mlx-community/Qwen3-8B-4bit",
      "mlx-community/Qwen3-8B-4bit",
    ]);

    // When a descriptor specifies a stale chat_model, "local-default" self-heals on 404 via /v1/models probe.
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: mock.baseUrl,
        api_key: expectedKey,
        chat_model: "mlx-community/Stale-Model-4bit",
      }),
      { mode: 0o600 },
    );
    activeModels = ["mlx-community/Gemma-3-12B-4bit"];
    const healingCaller = createLoopbackLlmCaller({
      baseUrl: mock.baseUrl,
      descriptorFile: descriptorPath,
      timeoutMs: 5_000,
    });
    const healed = await healingCaller({
      modelId: "local-default",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "heal" },
      ],
      maxTokens: 64,
    });
    expect(healed.content).toBe("Answered by mlx-community/Gemma-3-12B-4bit");
  });

  it("separates provider=onnx-runtime retrieval descriptors from local chat calls, honors explicit chat URLs without inheriting ONNX keyfiles, and recovers across oMLX <-> onnx-runtime transitions", async () => {
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "onnx-retrieval-api-key");
    const onnxSecret = "onnx-arena-canary-do-not-inherit";
    const omlxKey1 = "omlx-arena-key-phase-1";
    const omlxKey2 = "omlx-arena-key-phase-3";
    writeFileSync(onnxKeyFile, `${onnxSecret}\n`, { mode: 0o600 });

    let nowMs = 1_000;
    let expectedOmlxKey = omlxKey1;
    let activeOmlxModel = "mlx-community/Qwen3-8B-4bit";

    const seenCalls: Array<{
      readonly url: string;
      readonly method: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seenCalls.push({
        url,
        method,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });

      if (url.startsWith("http://127.0.0.1:41234")) {
        return new Response("ONNX proxy has no chat completions endpoint", {
          status: 404,
        });
      }
      if (url.startsWith("http://127.0.0.1:11434")) {
        return Response.json({
          choices: [{ message: { content: "standalone-chat-ok" } }],
          usage: { prompt_tokens: 4, completion_tokens: 3 },
        });
      }
      if (auth !== `Bearer ${expectedOmlxKey}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({
          object: "list",
          data: [
            { id: "bge-m3-embeddings", object: "model" },
            { id: activeOmlxModel, object: "model" },
          ],
        });
      }
      if (method === "POST" && url.endsWith("/v1/chat/completions")) {
        if (parsedBody?.model !== activeOmlxModel) {
          return new Response("model not found", { status: 404 });
        }
        return Response.json({
          choices: [
            {
              message: { content: `Answered by ${activeOmlxModel}` },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6 },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const defaultCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      timeoutMs: 5_000,
    });
    const cache = new ArenaOmlxDescriptorCache({
      assertLoopback: assertLoopbackUrl,
      nowMs: () => nowMs,
    });

    // 1. Exact and uppercase/space-padded provider="onnx-runtime" -> undefined chat descriptor, 0 HTTP calls, keyfile not inherited.
    for (const provider of ["onnx-runtime", "  ONNX-RUNTIME  "]) {
      nowMs += 10_000;
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider,
          base_url: "http://127.0.0.1:41234",
          api_key_file: onnxKeyFile,
          embedding_model: "qwen3-embedding-0.6b-onnx",
        }),
        { mode: 0o600 },
      );

      expect(
        inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
      ).toEqual({
        kind: "non_chat_provider",
        provider: "onnx-runtime",
        baseUrl: "http://127.0.0.1:41234",
      });
      expect(
        readLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
      ).toBeUndefined();
      expect(cache.read(descriptorPath)).toBeUndefined();

      await expect(
        defaultCaller({
          modelId: "local-default",
          messages: [{ role: "user", content: "hi" }],
          maxTokens: 32,
        }),
      ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
      expect(seenCalls).toHaveLength(0);
    }

    // Malformed, empty, and non-string provider descriptors degrade to absent without reading keyfiles.
    for (const invalidRaw of [
      "",
      "{malformed-json",
      JSON.stringify({
        version: 1,
        provider: 42,
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
      }),
    ]) {
      nowMs += 10_000;
      writeFileSync(descriptorPath, invalidRaw, { mode: 0o600 });
      expect(
        inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
      ).toEqual({ kind: "absent" });
      expect(cache.read(descriptorPath)).toBeUndefined();
    }

    // Restore onnx-runtime descriptor before testing explicit standalone URL override.
    nowMs += 10_000;
    writeFileSync(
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

    // 2. Explicit standalone chat URL override alongside onnx-runtime descriptor works without inheriting ONNX keyfile.
    const explicitCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:11434",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      timeoutMs: 5_000,
    });
    const explicitRes = await explicitCaller({
      modelId: "standalone-qwen",
      messages: [{ role: "user", content: "hello standalone" }],
      maxTokens: 32,
    });
    expect(explicitRes.content).toBe("standalone-chat-ok");
    expect(seenCalls).toEqual([
      {
        url: "http://127.0.0.1:11434/v1/chat/completions",
        method: "POST",
        auth: null,
        model: "standalone-qwen",
      },
    ]);

    // 3. Bidirectional transition: explicit provider="omlx" -> onnx-runtime (purges 30s /v1/models cache, 0 HTTP calls) -> legacy omitted-provider oMLX.
    seenCalls.length = 0;
    nowMs += 6_000;
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "  oMLX ",
        base_url: "http://127.0.0.1:8123",
        api_key: omlxKey1,
      }),
      { mode: 0o600 },
    );
    const omlxRes1 = await defaultCaller({
      modelId: "local-default",
      messages: [{ role: "user", content: "phase 1" }],
      maxTokens: 32,
    });
    expect(omlxRes1.content).toBe("Answered by mlx-community/Qwen3-8B-4bit");
    expect(seenCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:8123/v1/models",
      "POST http://127.0.0.1:8123/v1/chat/completions",
    ]);

    // Advance 6s (past 5s descriptor refresh, still inside 30s /v1/models cache TTL) -> onnx-runtime.
    seenCalls.length = 0;
    nowMs += 6_000;
    writeFileSync(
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
    await expect(
      defaultCaller({
        modelId: "local-default",
        messages: [{ role: "user", content: "phase 2 onnx" }],
        maxTokens: 32,
      }),
    ).rejects.toThrow(/unavailable|onnx-runtime/i);
    expect(seenCalls).toHaveLength(0);

    // Advance 6s (still inside original 30s /v1/models cache window) -> legacy oMLX on SAME port :8123 with a NEW model.
    nowMs += 6_000;
    expectedOmlxKey = omlxKey2;
    activeOmlxModel = "mlx-community/Gemma-3-12B-4bit";
    writeFileSync(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8123",
        api_key: omlxKey2,
      }),
      { mode: 0o600 },
    );
    const omlxRes2 = await defaultCaller({
      modelId: "local-default",
      messages: [{ role: "user", content: "phase 3 omlx" }],
      maxTokens: 32,
    });
    expect(omlxRes2.content).toBe("Answered by mlx-community/Gemma-3-12B-4bit");
    expect(seenCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:8123/v1/models",
      "POST http://127.0.0.1:8123/v1/chat/completions",
    ]);
    expect(seenCalls.some((c) => c.auth === `Bearer ${onnxSecret}`)).toBe(
      false,
    );
  });

  it("rejects whitespace-only, null, and all non-string provider values without keyfile stats or reads, accepts mlx, and shares canonical classifier", async () => {
    expect(classifyOmlxDescriptorProvider).toBe(
      Reflect.get(serviceKit, "classifyOmlxDescriptorProvider"),
    );
    for (const omittedOrChat of [
      undefined,
      "omlx",
      "  oMLX ",
      "omlx-local",
      "localmodels-lib-omlx-qwen",
      "mlx",
      "  MLX  ",
      "mlx-lm",
      "mlx_lm",
      "localmodels-lib-mlx-qwen",
    ]) {
      expect(classifyOmlxDescriptorProvider(omittedOrChat)).toEqual({
        kind: "omlx",
      });
    }
    for (const [nonChat, expected] of [
      ["onnx-runtime", "onnx-runtime"],
      ["  ONNX-RUNTIME  ", "onnx-runtime"],
      ["mlx-audio", "mlx-audio"],
      ["mlx-video", "mlx-video"],
      ["sherpa-onnx", "sherpa-onnx"],
    ] as const) {
      expect(classifyOmlxDescriptorProvider(nonChat)).toEqual({
        kind: "non_chat_provider",
        provider: expected,
      });
    }

    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const markerFile = path.join(dir, "non-string-marker.key");
    const markerSecret = "arena-non-string-marker-do-not-read";
    writeFileSync(markerFile, `${markerSecret}\n`, { mode: 0o600 });

    const seenCalls: Array<{
      readonly url: string;
      readonly auth: string | null;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      seenCalls.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({
        choices: [{ message: { content: "default-8000-fallback" } }],
      });
    };

    const nonStringProviders: readonly unknown[] = [
      "",
      "   ",
      "\t\r\n",
      null,
      false,
      true,
      0,
      42,
      [],
      { id: "omlx" },
      "omlx\n",
      "\tmlx",
      "mlx-lm\r",
      "  MLX \n",
      "  ONNX-RUNTIME \n",
      "omlx\tmanaged",
      "omlx\u0000",
      "\u0007",
      "\u000bomlx",
      "omlx\u007f",
      "omlx-test\u0081",
    ];
    let nowMs = 1_000;
    const cache = new ArenaOmlxDescriptorCache({
      assertLoopback: assertLoopbackUrl,
      nowMs: () => nowMs,
    });
    const caller = createLoopbackLlmCaller({
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      timeoutMs: 5_000,
    });

    for (const badProvider of nonStringProviders) {
      expect(classifyOmlxDescriptorProvider(badProvider)).toEqual({
        kind: "invalid",
      });
      nowMs += 1_000;
      atomicWriteJson(descriptorPath, {
        version: 1,
        provider: badProvider,
        base_url: "http://127.0.0.1:41234",
        api_key_file: markerFile,
      });
      fsAccessCounts.reset();
      seenCalls.length = 0;

      expect(
        inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
      ).toEqual({ kind: "absent" });
      expect(
        readLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
      ).toBeUndefined();
      expect(cache.read(descriptorPath)).toBeUndefined();

      await caller({
        modelId: "qwen3-local",
        messages: [{ role: "user", content: "probe" }],
        maxTokens: 16,
      });

      expect(fsAccessCounts.statCount(markerFile)).toBe(0);
      expect(fsAccessCounts.readCount(markerFile)).toBe(0);
      expect(seenCalls).toEqual([
        {
          url: "http://127.0.0.1:8000/v1/chat/completions",
          auth: null,
        },
      ]);
    }
  });

  it("revalidates descriptor identity inside the 5-second window on missing->ONNX and oMLX->ONNX transitions and honors explicit :8000 overrides", async () => {
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyA = path.join(dir, "onnx-a.key");
    const onnxKeyB = path.join(dir, "onnx-b.key");
    writeFileSync(onnxKeyA, "onnx-secret-a\n", { mode: 0o600 });
    writeFileSync(onnxKeyB, "onnx-secret-b\n", { mode: 0o600 });

    let nowMs = 0;
    let activeModel = "mlx-community/Qwen3-8B-4bit";
    const seenCalls: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seenCalls.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({
          object: "list",
          data: [{ id: activeModel, object: "model" }],
        });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: `Answered by ${parsedBody?.model ?? "unknown"}`,
            },
          },
        ],
      });
    };

    // 1. Missing descriptor at t=0 -> prime managed caller -> publish ONNX on 41234 at +1,000ms -> 0 blind HTTP calls, 0 keyfile reads.
    const managedCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
      timeoutMs: 5_000,
    });
    await managedCaller({
      modelId: "qwen",
      messages: [{ role: "user", content: "prime missing" }],
      maxTokens: 16,
    });
    expect(seenCalls).toHaveLength(1);

    seenCalls.length = 0;
    fsAccessCounts.reset();
    nowMs = 1_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyA,
    });
    await expect(
      managedCaller({
        modelId: "qwen",
        messages: [{ role: "user", content: "after onnx" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    expect(seenCalls).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyA)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyA)).toBe(0);

    // 2. Explicit :8000 overrides succeed while ONNX is on 41234 without reading ONNX keyfile.
    for (const explicit8000Caller of [
      createLoopbackLlmCaller({
        baseUrl: "http://127.0.0.1:8000",
        urlSource: "explicit",
        descriptorFile: descriptorPath,
        environment: {},
        fetchImpl: mockFetch,
        nowMs: () => nowMs,
      }),
      createLoopbackLlmCaller({
        loopbackLlmUrl: "http://127.0.0.1:8000",
        descriptorFile: descriptorPath,
        environment: {},
        fetchImpl: mockFetch,
        nowMs: () => nowMs,
      }),
    ]) {
      seenCalls.length = 0;
      fsAccessCounts.reset();
      const res = await explicit8000Caller({
        modelId: "pinned-8000",
        messages: [{ role: "user", content: "explicit 8000" }],
        maxTokens: 16,
      });
      expect(res.content).toBe("Answered by pinned-8000");
      expect(seenCalls).toEqual([
        {
          method: "POST",
          url: "http://127.0.0.1:8000/v1/chat/completions",
          auth: null,
          model: "pinned-8000",
        },
      ]);
      expect(fsAccessCounts.statCount(onnxKeyA)).toBe(0);
      expect(fsAccessCounts.readCount(onnxKeyA)).toBe(0);
    }

    // 3. oMLX on :8000 at t=2,000ms -> replace with ONNX ALSO on :8000 at t=3,000ms (+1,000ms) -> 0 requests, 0 new keyfile reads, even for explicit :8000 matching retrieval origin.
    nowMs = 2_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-8000-key-1",
    });
    seenCalls.length = 0;
    const primed = await managedCaller({
      modelId: "local-default",
      messages: [{ role: "user", content: "prime omlx 8000" }],
      maxTokens: 16,
    });
    expect(primed.content).toBe("Answered by mlx-community/Qwen3-8B-4bit");
    expect(seenCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:8000/v1/models",
      "POST http://127.0.0.1:8000/v1/chat/completions",
    ]);

    seenCalls.length = 0;
    fsAccessCounts.reset();
    nowMs = 3_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:8000",
      api_key_file: onnxKeyB,
    });
    await expect(
      managedCaller({
        modelId: "local-default",
        messages: [{ role: "user", content: "onnx took 8000" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);

    const explicitCollidingCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      urlSource: "explicit",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
    });
    await expect(
      explicitCollidingCaller({
        modelId: "pinned-8000",
        messages: [{ role: "user", content: "colliding origin" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    expect(seenCalls).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyB)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyB)).toBe(0);

    // 4. Recovery back to oMLX on :8000 at t=4,000ms (+1,000ms) scopes /v1/models cache to the new descriptor generation.
    nowMs = 4_000;
    activeModel = "mlx-community/Gemma-3-12B-4bit";
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-8000-key-2",
    });
    const recovered = await managedCaller({
      modelId: "local-default",
      messages: [{ role: "user", content: "recovered omlx 8000" }],
      maxTokens: 16,
    });
    expect(recovered.content).toBe(
      "Answered by mlx-community/Gemma-3-12B-4bit",
    );
    expect(seenCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:8000/v1/models",
      "POST http://127.0.0.1:8000/v1/chat/completions",
    ]);
  });

  it("supports provider=mlx descriptors end-to-end with api_key_file", async () => {
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const mlxKeyFile = path.join(dir, "mlx.key");
    writeFileSync(mlxKeyFile, "mlx-chat-key-1\n", { mode: 0o600 });

    const nowMs = 1_000;
    const servedModel = "mlx-community/Qwen3-8B-4bit";

    const seenCalls: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seenCalls.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });

      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({
          object: "list",
          data: [{ id: servedModel, object: "model" }],
        });
      }
      if (method === "POST" && url.endsWith("/v1/chat/completions")) {
        return Response.json({
          choices: [
            {
              message: {
                content: `Answered by ${parsedBody?.model ?? "unknown"}`,
              },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    // 1. provider="  MLX " is accepted end-to-end with api_key_file.
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "  MLX ",
      base_url: "http://127.0.0.1:8123",
      api_key_file: mlxKeyFile,
    });
    const managedCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
    });
    const mlxRes = await managedCaller({
      modelId: "local-default",
      messages: [{ role: "user", content: "hello mlx" }],
      maxTokens: 16,
    });
    expect(mlxRes.content).toBe("Answered by mlx-community/Qwen3-8B-4bit");
    expect(seenCalls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:8123/v1/models",
      "POST http://127.0.0.1:8123/v1/chat/completions",
    ]);
    expect(seenCalls.every((c) => c.auth === "Bearer mlx-chat-key-1")).toBe(
      true,
    );
  });

  it("prevents in-flight discovery or 404 self-heal from issuing POST after ONNX takeover and guards Lab port 8000 provenance against non-loopback env overrides", async () => {
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxRaceKeyFile = path.join(dir, "onnx-race.key");
    writeFileSync(onnxRaceKeyFile, "onnx-race-canary-never-read\n", {
      mode: 0o600,
    });

    let nowMs = 1_000;
    let onModelsFetch: (() => void) | undefined;
    let onFirstPostFetch: (() => Response | undefined) | undefined;
    const servedModel = "mlx-community/Qwen3-8B-4bit";

    const seenCalls: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seenCalls.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });

      if (method === "GET" && url.endsWith("/v1/models")) {
        onModelsFetch?.();
        return Response.json({
          object: "list",
          data: [{ id: servedModel, object: "model" }],
        });
      }
      if (method === "POST" && url.endsWith("/v1/chat/completions")) {
        const override = onFirstPostFetch?.();
        if (override) return override;
        return Response.json({
          choices: [
            {
              message: {
                content: `Answered by ${parsedBody?.model ?? "unknown"}`,
              },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const managedCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
    });

    // 1. In-flight discovery race: ONNX atomically takes over :8000 while GET /v1/models is in flight -> 0 POST requests and 0 ONNX keyfile accesses.
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-pre-takeover",
    });
    seenCalls.length = 0;
    fsAccessCounts.reset();
    onModelsFetch = () => {
      atomicWriteJson(descriptorPath, {
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:8000",
        api_key_file: onnxRaceKeyFile,
      });
    };
    await expect(
      managedCaller({
        modelId: "local-default",
        messages: [{ role: "user", content: "race discovery" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    onModelsFetch = undefined;
    expect(seenCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxRaceKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxRaceKeyFile)).toBe(0);

    // 3. In-flight 404 self-heal race: ONNX takes over while initial POST is in flight and returns 404 -> 0 retry GET /v1/models and 0 retry POST requests.
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-stale-model-key",
      chat_model: "mlx-community/Stale-4bit",
    });
    seenCalls.length = 0;
    fsAccessCounts.reset();
    onFirstPostFetch = () => {
      atomicWriteJson(descriptorPath, {
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxRaceKeyFile,
      });
      return new Response("not found", { status: 404 });
    };
    await expect(
      managedCaller({
        modelId: "local-default",
        messages: [{ role: "user", content: "race 404 self-heal" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    onFirstPostFetch = undefined;
    expect(seenCalls).toHaveLength(1);
    expect(fsAccessCounts.statCount(onnxRaceKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxRaceKeyFile)).toBe(0);

    // 4. Non-loopback LAN env override (http://192.168.1.50:8000) does NOT flip managed :8000 caller into explicit provenance during cold ONNX switch.
    seenCalls.length = 0;
    const callerWithLanEnv = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000",
      descriptorFile: descriptorPath,
      environment: {
        OMLX_BASE_URL: "http://192.168.1.50:8000",
      },
      fetchImpl: mockFetch,
      nowMs: () => nowMs,
    });
    await expect(
      callerWithLanEnv({
        modelId: "qwen",
        messages: [{ role: "user", content: "cold onnx with lan env" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    expect(seenCalls).toHaveLength(0);
  });

  it("blocks authorized retry when ONNX or a new chat generation takes over during 404 response stream cancellation and preserves raw full :8000 env URL provenance", async () => {
    const dir = makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxCancelKeyFile = path.join(dir, "onnx-cancel.key");
    writeFileSync(onnxCancelKeyFile, "onnx-cancel-canary-never-read\n", {
      mode: 0o600,
    });

    let nowMs = 1_000;
    const postTakeoverCalls: Array<{
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];
    let cancelTookOver = false;
    let cancelReplacement: Record<string, unknown> = {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxCancelKeyFile,
    };

    const cancelRaceFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({ data: [{ id: "qwen" }] });
      }
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsedBody = JSON.parse(rawBody) as {
        model?: string;
      };
      if (cancelTookOver) {
        postTakeoverCalls.push({
          url,
          auth,
          ...(parsedBody.model ? { model: parsedBody.model } : {}),
        });
      }
      if (parsedBody.model === "stale") {
        const stream = new ReadableStream<Uint8Array>({
          async cancel() {
            await Promise.resolve();
            atomicWriteJson(descriptorPath, cancelReplacement);
            cancelTookOver = true;
          },
        });
        return new Response(stream, { status: 404 });
      }
      return Response.json({
        choices: [{ message: { content: `accepted:${parsedBody.model}` } }],
      });
    };

    // 1. ONNX takes over :41234 inside async cancel() of the 404 response -> 0 post-takeover POSTs, 0/0 ONNX marker accesses.
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:41234",
      api_key: "omlx-synthetic-inline-key",
      chat_model: "stale",
    });
    fsAccessCounts.reset();
    const cancelRaceCaller = createLoopbackLlmCaller({
      descriptorFile: descriptorPath,
      environment: {},
      fetchImpl: cancelRaceFetch,
      nowMs: () => nowMs,
    });
    await expect(
      cancelRaceCaller({
        modelId: "auto",
        messages: [{ role: "user", content: "cancel race onnx" }],
        maxTokens: 16,
      }),
    ).rejects.toBeInstanceOf(LocalChatRuntimeUnavailableError);
    expect(postTakeoverCalls).toEqual([]);
    expect(fsAccessCounts.statCount(onnxCancelKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxCancelKeyFile)).toBe(0);

    // 2. A new chat descriptor generation takes over inside async cancel() -> stale retry is discarded with 0 post-takeover POSTs.
    nowMs += 6_000;
    cancelTookOver = false;
    postTakeoverCalls.length = 0;
    cancelReplacement = {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:45555",
      api_key: "omlx-rotated-key",
      chat_model: "gemma-3",
    };
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:41234",
      api_key: "omlx-synthetic-inline-key",
      chat_model: "stale",
    });
    await expect(
      cancelRaceCaller({
        modelId: "auto",
        messages: [{ role: "user", content: "cancel race generation swap" }],
        maxTokens: 16,
      }),
    ).rejects.toThrow("HTTP 404 for model stale");
    expect(postTakeoverCalls).toEqual([]);

    // 3. Raw full-length VOICE_LOCAL_LLM_URL + OMLX_BASE_URL pair on :8000/v1/chat/completions preserves explicit provenance while ONNX owns :41234.
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxCancelKeyFile,
    });
    fsAccessCounts.reset();
    const rawPairUrls: string[] = [];
    const rawPairCaller = createLoopbackLlmCaller({
      baseUrl: "http://127.0.0.1:8000/v1/chat/completions",
      descriptorFile: descriptorPath,
      environment: {
        VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8000/v1/chat/completions",
        OMLX_BASE_URL: "http://127.0.0.1:8000/v1/chat/completions",
      },
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        rawPairUrls.push(url);
        return Response.json({
          choices: [{ message: { content: "explicit-raw-8000-ok" } }],
        });
      },
      nowMs: () => nowMs,
    });
    const rawPairRes = await rawPairCaller({
      modelId: "qwen-8000",
      messages: [{ role: "user", content: "raw full pair" }],
      maxTokens: 16,
    });
    expect(rawPairRes.content).toBe("explicit-raw-8000-ok");
    expect(rawPairUrls).toEqual(["http://127.0.0.1:8000/v1/chat/completions"]);
    expect(fsAccessCounts.statCount(onnxCancelKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxCancelKeyFile)).toBe(0);
  });

  describe.skipIf(process.platform === "win32")(
    "POSIX confinement for descriptor and API keyfile reads",
    () => {
      function countOpenFds(): number {
        const fdDir =
          process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
        return fs.readdirSync(fdDir).length;
      }

      it("rejects ancestor-symlink descriptors and hard-linked API keyfiles so outside secrets never leak in Authorization headers", async () => {
        const baseDir = makeTempDir();
        const outsideDir = path.join(baseDir, "outside");
        const stateDir = path.join(baseDir, "state");
        mkdirSync(outsideDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });

        const outsideSecret = path.join(outsideDir, "secret.key");
        writeFileSync(outsideSecret, "leaked-outside-bearer-secret\n", {
          mode: 0o600,
        });

        // 1. Ancestor symlink descriptor pointing to outsideDir.
        const outsideDescriptor = path.join(outsideDir, "omlx-runtime.json");
        writeFileSync(
          outsideDescriptor,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: "http://127.0.0.1:8000",
            api_key: "leaked-via-ancestor-symlink",
          }),
          "utf8",
        );
        const symlinkParent = path.join(baseDir, "linked-state");
        symlinkSync(outsideDir, symlinkParent);
        const escapedDescriptorPath = path.join(
          symlinkParent,
          "omlx-runtime.json",
        );

        expect(
          inspectLocalArenaOmlxDescriptor(
            escapedDescriptorPath,
            assertLoopbackUrl,
          ),
        ).toEqual({ kind: "absent" });
        const ancestorCache = new ArenaOmlxDescriptorCache({
          assertLoopback: assertLoopbackUrl,
        });
        expect(ancestorCache.readState(escapedDescriptorPath)).toEqual({
          kind: "absent",
        });

        // 2. Hard-linked (nlink=2) API keyfile must never be accepted or sent as Bearer auth.
        const hardlinkedKey = path.join(stateDir, "hardlinked.key");
        linkSync(outsideSecret, hardlinkedKey);
        const descriptorWithHardlinkedKey = path.join(
          stateDir,
          "omlx-runtime.json",
        );
        writeFileSync(
          descriptorWithHardlinkedKey,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: "http://127.0.0.1:8000",
            api_key_file: hardlinkedKey,
          }),
          "utf8",
        );

        const inspectedHardlink = inspectLocalArenaOmlxDescriptor(
          descriptorWithHardlinkedKey,
          assertLoopbackUrl,
        );
        expect(inspectedHardlink.kind).toBe("omlx");
        if (inspectedHardlink.kind === "omlx") {
          expect(inspectedHardlink.descriptor.apiKey).toBeUndefined();
        }

        const seenAuthHeaders: Array<string | null> = [];
        const caller = createLoopbackLlmCaller({
          descriptorFile: descriptorWithHardlinkedKey,
          environment: { LINGER_OMLX_API_KEY_FILE: hardlinkedKey },
          fetchImpl: async (_input, init) => {
            const headers = new Headers(init?.headers);
            seenAuthHeaders.push(headers.get("authorization"));
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: "ok" } }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          },
        });
        await caller({
          modelId: "qwen3-local",
          messages: [{ role: "user", content: "check auth" }],
          maxTokens: 16,
        });
        expect(seenAuthHeaders).toEqual([null]);

        // 3. Hard-linked (nlink=2) descriptor itself must be rejected.
        const hardlinkDescSource = path.join(stateDir, "desc-source.json");
        const hardlinkDesc = path.join(stateDir, "desc-hardlink.json");
        writeFileSync(
          hardlinkDescSource,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: "http://127.0.0.1:8000",
            api_key: "hardlinked-desc-secret",
          }),
          "utf8",
        );
        linkSync(hardlinkDescSource, hardlinkDesc);
        expect(
          inspectLocalArenaOmlxDescriptor(hardlinkDesc, assertLoopbackUrl),
        ).toEqual({ kind: "absent" });
        const hardlinkCache = new ArenaOmlxDescriptorCache({
          assertLoopback: assertLoopbackUrl,
        });
        expect(hardlinkCache.readState(hardlinkDesc)).toEqual({
          kind: "absent",
        });

        // 4. Ancestor-symlink API keyfile must be rejected.
        const escapedKeyPath = path.join(symlinkParent, "secret.key");
        const descriptorWithEscapedKey = path.join(
          stateDir,
          "escaped-key-desc.json",
        );
        writeFileSync(
          descriptorWithEscapedKey,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: "http://127.0.0.1:8000",
            api_key_file: escapedKeyPath,
          }),
          "utf8",
        );
        const inspectedEscapedKey = inspectLocalArenaOmlxDescriptor(
          descriptorWithEscapedKey,
          assertLoopbackUrl,
        );
        expect(inspectedEscapedKey.kind).toBe("omlx");
        if (inspectedEscapedKey.kind === "omlx") {
          expect(inspectedEscapedKey.descriptor.apiKey).toBeUndefined();
        }
      });

      it("rejects direct and TOCTOU mkfifo on descriptor and keyfile without freezing the Node event loop (<50ms) and leaks 0 FDs", async () => {
        const dir = makeTempDir();
        const descriptorPath = path.join(dir, "omlx-runtime.json");
        const keyFilePath = path.join(dir, "omlx.key");
        const fifoStaging = path.join(dir, "trap.fifo");

        // Spawn a background safety unblocker ONLY in case an unpatched sync
        // read blocks the main thread; patched code returns in <5ms so the
        // worker never even fires before termination.
        const spawnSafetyUnblocker = (fifoPath: string) =>
          new Worker(
            `
            const fs = require("node:fs");
            const { workerData } = require("node:worker_threads");
            setTimeout(() => {
              try {
                const fd = fs.openSync(workerData.fifoPath, fs.constants.O_WRONLY | (fs.constants.O_NONBLOCK ?? 0));
                fs.closeSync(fd);
              } catch {}
            }, 250);
          `,
            { eval: true, workerData: { fifoPath } },
          );

        // 1. Direct mkfifo on descriptor and keyfile across inspect + cache.
        execFileSync("mkfifo", [descriptorPath], { windowsHide: true });
        execFileSync("mkfifo", [keyFilePath], { windowsHide: true });

        let heartbeats = 0;
        const heartbeatTimer = setInterval(() => {
          heartbeats += 1;
        }, 5);
        try {
          const directStart = performance.now();
          expect(
            inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl),
          ).toEqual({ kind: "absent" });
          const cache = new ArenaOmlxDescriptorCache({
            assertLoopback: assertLoopbackUrl,
          });
          expect(cache.readState(descriptorPath)).toEqual({ kind: "absent" });
          expect(performance.now() - directStart).toBeLessThan(50);

          // 2. TOCTOU regular-file -> mkfifo swap right before descriptor read.
          renameSync(descriptorPath, fifoStaging);
          writeFileSync(
            descriptorPath,
            JSON.stringify({
              version: 1,
              provider: "omlx",
              base_url: "http://127.0.0.1:8000",
              api_key: "decoy",
            }),
            "utf8",
          );
          let descSwapped = false;
          fsAccessCounts.beforeSyncRead = (targetPath) => {
            if (!descSwapped && targetPath === descriptorPath) {
              descSwapped = true;
              unlinkSync(descriptorPath);
              renameSync(fifoStaging, descriptorPath);
            }
          };

          const unblocker1 = spawnSafetyUnblocker(descriptorPath);
          const toctouDescStart = performance.now();
          const toctouDescResult = inspectLocalArenaOmlxDescriptor(
            descriptorPath,
            assertLoopbackUrl,
          );
          const toctouDescElapsed = performance.now() - toctouDescStart;
          await unblocker1.terminate();
          fsAccessCounts.beforeSyncRead = undefined;
          expect(descSwapped).toBe(true);
          expect(toctouDescResult).toEqual({ kind: "absent" });
          expect(toctouDescElapsed).toBeLessThan(50);

          // 3. TOCTOU regular-file -> mkfifo swap right before readPrivateKeyFile.
          renameSync(descriptorPath, fifoStaging);
          unlinkSync(keyFilePath);
          writeFileSync(keyFilePath, "benign-secret-before-swap\n", {
            mode: 0o600,
          });
          writeFileSync(
            descriptorPath,
            JSON.stringify({
              version: 1,
              provider: "omlx",
              base_url: "http://127.0.0.1:8000",
              api_key_file: keyFilePath,
            }),
            "utf8",
          );
          let keySwapped = false;
          fsAccessCounts.beforeSyncRead = (targetPath) => {
            if (!keySwapped && targetPath === keyFilePath) {
              keySwapped = true;
              unlinkSync(keyFilePath);
              renameSync(fifoStaging, keyFilePath);
            }
          };
          const unblocker2 = spawnSafetyUnblocker(keyFilePath);
          const toctouKeyStart = performance.now();
          const toctouKeyState = cache.readState(descriptorPath, {
            forceRevalidate: true,
          });
          const toctouKeyElapsed = performance.now() - toctouKeyStart;
          await unblocker2.terminate();
          fsAccessCounts.beforeSyncRead = undefined;
          expect(keySwapped).toBe(true);
          expect(toctouKeyState.kind).toBe("omlx");
          if (toctouKeyState.kind === "omlx") {
            expect(toctouKeyState.descriptor.apiKey).toBeUndefined();
          }
          expect(toctouKeyElapsed).toBeLessThan(50);

          // Confirm event loop remained responsive and timer heartbeats advance.
          await new Promise((resolve) => setTimeout(resolve, 25));
          expect(heartbeats).toBeGreaterThanOrEqual(2);

          // 4. Restore benign single-link descriptor + keyfile and verify 0 FD leaks across repeated cycles.
          unlinkSync(keyFilePath);
          writeFileSync(keyFilePath, "clean-omlx-key-confined\n", {
            mode: 0o600,
          });
          const cleanCache = new ArenaOmlxDescriptorCache({
            assertLoopback: assertLoopbackUrl,
          });
          // Warm up once before measuring baseline open FD count.
          const warmState = cleanCache.readState(descriptorPath, {
            forceRevalidate: true,
          });
          expect(warmState).toEqual({
            kind: "omlx",
            descriptor: {
              version: 1,
              baseUrl: "http://127.0.0.1:8000",
              apiKey: "clean-omlx-key-confined",
            },
          });

          const fdsBefore = countOpenFds();
          for (let i = 0; i < 40; i += 1) {
            const state = cleanCache.readState(descriptorPath, {
              forceRevalidate: true,
            });
            expect(state.kind).toBe("omlx");
            inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopbackUrl);
          }
          const fdsAfter = countOpenFds();
          expect(fdsAfter - fdsBefore).toBe(0);
        } finally {
          clearInterval(heartbeatTimer);
          fsAccessCounts.beforeSyncRead = undefined;
        }
      });
    },
  );
});
