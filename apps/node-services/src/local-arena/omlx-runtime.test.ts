import {
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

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

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-arena-omlx-"));
  tempDirs.push(dir);
  return dir;
}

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

    // 1. Exact and uppercase/whitespace provider="onnx-runtime" -> undefined chat descriptor, 0 HTTP calls, keyfile not inherited.
    for (const provider of ["onnx-runtime", "  ONNX-RUNTIME \n"]) {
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

  it("rejects null and all non-string provider values without keyfile stats or reads and keeps provider classification aligned", async () => {
    for (const omittedOrLegacy of [
      undefined,
      "",
      "   ",
      "\t\r\n",
      "omlx",
      "  oMLX ",
      "omlx-local",
      "localmodels-lib-omlx-qwen",
    ]) {
      expect(classifyOmlxDescriptorProvider(omittedOrLegacy)).toEqual({
        kind: "omlx",
      });
    }
    expect(classifyOmlxDescriptorProvider("onnx-runtime")).toEqual({
      kind: "non_chat_provider",
      provider: "onnx-runtime",
    });
    expect(classifyOmlxDescriptorProvider("  ONNX-RUNTIME \n")).toEqual({
      kind: "non_chat_provider",
      provider: "onnx-runtime",
    });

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
      null,
      false,
      true,
      0,
      42,
      [],
      { id: "omlx" },
      "omlx\u0000",
      "\u0007",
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
});
