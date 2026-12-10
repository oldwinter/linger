import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkByokEndpoint,
  extractByokStderrFailure,
  isAllowedByokUrl,
  listByokModels,
  LOCALMODELS_STATE_OWNER_UNSAFE,
  managedPiAgentDirectory,
  mountSavedByokSource,
  prepareByokNativeRuntime,
  prepareByokRuntime,
  applyNativeSource,
  readByokEnvironment,
  validateByokConfiguration,
  validateByokEndpoint,
} from "./byok-source.js";
import { atomicPrivate, privateDirectory } from "./instance.js";
import type { prepareRuntime } from "./managed-runtimes.js";
import { restoreByokSource, withLocalModelsLock } from "./local-models.js";

const tempDirs: string[] = [];

async function makeHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-byok-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("isAllowedByokUrl", () => {
  it("allows HTTPS and private LAN/loopback HTTP endpoints", () => {
    expect(isAllowedByokUrl("https://api.openai.com/v1/")).toBe(true);
    expect(isAllowedByokUrl("https://224.models.example/v1")).toBe(true);
    expect(isAllowedByokUrl("https://0.models.example/v1")).toBe(true);
    expect(isAllowedByokUrl("https://169.254.example.com/v1")).toBe(true);
    expect(isAllowedByokUrl("http://127.0.0.1:8000/v1")).toBe(true);
    expect(isAllowedByokUrl("http://192.168.10.117:8080/v1")).toBe(true);
    expect(isAllowedByokUrl("http://100.88.1.5:11434/v1")).toBe(true);
    expect(
      validateByokConfiguration({
        baseUrl: "https://api.openai.com/",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        modelId: "gpt-5.4",
      }).baseUrl,
    ).toBe("https://api.openai.com");
  });

  it("accepts an empty path or endpoint and refuses one that could leave the base URL", () => {
    const base = {
      baseUrl: "https://gw.example.com/full",
      path: "",
      endpoint: "",
      protocol: "anthropic",
      modelId: "m",
    };
    expect(validateByokConfiguration(base)).toMatchObject({
      path: "",
      endpoint: "",
    });
    for (const bad of [
      { path: "v1" },
      { path: "/v1/" },
      { endpoint: "//evil.example.com/x" },
      { endpoint: "/chat?key=1" },
      { protocol: "gemini" },
    ])
      expect(() => validateByokConfiguration({ ...base, ...bad })).toThrow();
  });

  it("blocks link-local metadata, public HTTP, IPv6/IPv4-mapped bypasses, and URL credentials", () => {
    expect(isAllowedByokUrl("http://169.254.169.254/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://100.100.100.200/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://[fd00:ec2::254]/latest/meta-data")).toBe(
      false,
    );
    expect(isAllowedByokUrl("https://[fd00:ec2::254]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:169.254.169.254]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:100.100.100.200]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[fe80::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[ff02::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[2001:db8::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://0.0.0.0:8000/v1")).toBe(false);
    expect(isAllowedByokUrl("https://0.0.0.0/v1")).toBe(false);
    expect(isAllowedByokUrl("https://224.0.0.1/v1")).toBe(false);
    expect(isAllowedByokUrl("http://224.models.example/v1")).toBe(false);
    expect(isAllowedByokUrl("http://255.255.255.255/v1")).toBe(false);
    expect(isAllowedByokUrl("https://metadata.google.internal/v1")).toBe(false);
    expect(isAllowedByokUrl("https://metadata.google.internal./v1")).toBe(
      false,
    );
    expect(isAllowedByokUrl("https://metadata.goog/v1")).toBe(false);
    expect(isAllowedByokUrl("https://instance-data.ec2.internal/v1")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://api.example.com/v1")).toBe(false);
    expect(isAllowedByokUrl("https://user@api.example.com/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:169.254.169.254]/latest")).toBe(
      false,
    );
    expect(isAllowedByokUrl("https://[::ffff:169.254.169.254]/latest")).toBe(
      false,
    );
    expect(isAllowedByokUrl("http://[::ffff:0.0.0.0]/v1")).toBe(false);
    expect(isAllowedByokUrl("https://[::ffff:0.0.0.0]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[::ffff:8.8.8.8]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[2606:4700:4700::1111]/v1")).toBe(false);
    expect(isAllowedByokUrl("http://[fe90::1]/v1")).toBe(false);
    expect(isAllowedByokUrl("https://[febf::1]/v1")).toBe(false);

    expect(isAllowedByokUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[fd12:3456::1]:8000/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[::ffff:127.0.0.1]:8000/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[::ffff:192.168.1.5]:8000/v1")).toBe(true);
    expect(isAllowedByokUrl("http://ollama:11434/v1")).toBe(true);
    expect(isAllowedByokUrl("https://[2606:4700:4700::1111]/v1")).toBe(true);
  });

  it("blocks cloud metadata endpoints, IPv6 IPv4-embedding prefixes, 0.0.0.0/8, control chars, and double dots while allowing trailing-dot local FQDNs", () => {
    for (const blocked of [
      "http://[fd00:ec2::254]/latest/meta-data",
      "https://[fd00:ec2::254]/latest/meta-data",
      "https://[fd00:0ec2::0254]/latest/meta-data",
      "http://[64:ff9b::169.254.169.254]/latest",
      "https://[64:ff9b::169.254.169.254]/latest",
      "https://[64:ff9b:1::169.254.169.254]/latest",
      "https://[64:ff9b:1:a9fe:a9fe::]/latest",
      "https://[::ffff:0:169.254.169.254]/latest",
      "https://[::169.254.169.254]/latest",
      "https://[::0.0.0.2]/latest",
      "https://[2002:a9fe:a9fe::]/latest",
      "https://[2002:7f00:0001::]/latest",
      "https://[2002:0a00:0001::]/latest",
      "https://[2002:6464:64c8::]/latest",
      "https://[2002:0000:0000::]/latest",
      "http://metadata/computeMetadata/v1/",
      "https://metadata/computeMetadata/v1/",
      "http://metadata./computeMetadata/v1/",
      "https://metadata.goog/computeMetadata/v1/",
      "http://100.100.100.200/latest/meta-data",
      "https://100.100.100.200/latest/meta-data",
      "http://[::ffff:100.100.100.200]/latest/meta-data",
      "https://[::ffff:100.100.100.200]/latest/meta-data",
      "https://0.1.2.3/v1",
      "https://[::ffff:0.0.0.1]/v1",
      "https://metadata.google.internal../v1",
      "https://api.example.com/\r\nX-Injected: 1",
      "https://api.\texample.com/v1",
      "http://127.0.0.1\r\n/v1",
      "https://api.example.com/v1\x7f",
    ]) {
      expect(isAllowedByokUrl(blocked), blocked).toBe(false);
    }

    expect(() =>
      validateByokEndpoint({
        baseUrl: "https://api.example.com/\r\nX-Injected: 1",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
      }),
    ).toThrow(/Endpoint URL must use HTTPS/);

    for (const allowed of [
      "http://localhost./v1",
      "http://myhost.local./v1",
      "http://ollama./v1",
      "http://127.0.0.1./v1",
      "https://api.openai.com./v1",
      "http://100.88.1.5:11434/v1",
      "https://[2002:0808:0808::1]/v1",
    ]) {
      expect(isAllowedByokUrl(allowed), allowed).toBe(true);
    }
    expect(isAllowedByokUrl("https://api.example.com/v1?foo=bar")).toBe(false);
    expect(isAllowedByokUrl("https://api.example.com/v1#frag")).toBe(false);
    expect(isAllowedByokUrl("https://[2001:db8::1]/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isAllowedByokUrl("http://[fd12:3456:789a::1]:11434/v1")).toBe(true);
  });
});

describe("BYOK daemon model-source integration", () => {
  it("surfaces plain-text stderr when listByokModels and checkByokEndpoint receive no JSON on stdout", async () => {
    const home = await makeHome();
    const runDaemon = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr:
        "warning: noisy line\nerror: Runtime state has a foreign or unreadable owner\n",
    }));
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon },
      ),
    ).rejects.toMatchObject({
      code: "LOCALMODELS_STATE_OWNER_UNSAFE",
    });

    await expect(
      checkByokEndpoint(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          modelId: "test-model",
        },
        new AbortController().signal,
        { runDaemon },
      ),
    ).rejects.toMatchObject({
      code: "LOCALMODELS_STATE_OWNER_UNSAFE",
    });
  });

  it("prefers structured JSON error message over stderr and falls back when JSON has no message or streams are empty", async () => {
    const home = await makeHome();
    const structured = vi.fn(async () => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        code: "INVALID_KEY",
        message: "Structured error wins",
      }),
      stderr: "stderr noise should not override\n",
    }));
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon: structured },
      ),
    ).rejects.toMatchObject({
      code: "INVALID_KEY",
      message: "Structured error wins",
    });

    const jsonWithoutMessage = vi.fn(async () => ({
      code: 1,
      stdout: JSON.stringify({ ok: false }),
      stderr: "stderr noise\n",
    }));
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon: jsonWithoutMessage },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message:
        "Could not list the endpoint's models. Check the URL, API key and network.",
    });

    const emptyBoth = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr: "   \n  ",
    }));
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon: emptyBoth },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message:
        "Could not list the endpoint's models. Check the URL, API key and network.",
    });
  });

  it("redacts secrets from stderr before surfacing endpoint or source-apply failures", async () => {
    const home = await makeHome();
    const runDaemon = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr:
        "error: proxy https://user:secretpass@proxy.local:8080 rejected custom-secret-key-999\r\n",
    }));
    const listError = await listByokModels(
      home,
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "custom-secret-key-999",
      },
      new AbortController().signal,
      { runDaemon },
    ).catch((error: unknown) => error);
    expect(listError).toMatchObject({ code: "BYOK_MODELS_FAILED" });
    expect((listError as Error).message).toContain("rejected");
    expect((listError as Error).message).toContain("[REDACTED]");
    expect((listError as Error).message).not.toContain("custom-secret-key-999");
    expect((listError as Error).message).not.toContain("secretpass");

    const applyFailed = await applyNativeSource(
      home,
      "local",
      "pi",
      { signal: new AbortController().signal },
      { runDaemon },
    );
    expect(applyFailed?.state).toBe("failed");
    expect(applyFailed?.message).toContain("rejected");
    expect(applyFailed?.message).not.toContain("secretpass");

    const byokApplyFailed = await prepareByokRuntime(
      {
        baseUrl: "https://api.anthropic.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        apiKey: "apply-secret-token-777",
        modelId: "claude-sonnet-4-6",
        runtime: "claude",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async () => ({
          code: 0,
          state: "ready",
          message: "ok",
        }),
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr:
            "error: proxy https://user:applypass@proxy.local rejected apply-secret-token-777\n",
        }),
      },
    );
    expect(byokApplyFailed).toMatchObject({
      code: 1,
      state: "failed",
      details: { code: "BYOK_GATEWAY_FAILED" },
    });
    expect(byokApplyFailed.message).toContain("rejected");
    expect(byokApplyFailed.message).toContain("[REDACTED]");
    expect(byokApplyFailed.message).not.toContain("apply-secret-token-777");
    expect(byokApplyFailed.message).not.toContain("applypass");
  });

  it("splits bare carriage-return progress stderr and redacts secrets crossing the 300-char cap", async () => {
    const home = await makeHome();
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        {
          runDaemon: async () => ({
            code: 1,
            stdout: "",
            stderr: "downloading 50%\rerror: failed",
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message: "failed",
    });

    const boundarySecret = "sk-boundary-secret-9876543210";
    const longStderr = `error: ${"x".repeat(288)}${boundarySecret}${"y".repeat(40)}`;
    const truncatedError = await listByokModels(
      home,
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: boundarySecret,
      },
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: longStderr,
        }),
      },
    ).catch((error: unknown) => error);
    expect(truncatedError).toMatchObject({ code: "BYOK_MODELS_FAILED" });
    const message = (truncatedError as Error).message;
    expect(message).toHaveLength(300);
    expect(message.endsWith("\u2026")).toBe(true);
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain("sk-boundary");
  });

  it("passes BYOK secrets over stdin to daemon model-source check and never in argv", async () => {
    const home = await makeHome();
    const calls: { args: string[]; input?: string }[] = [];
    const runDaemon = vi.fn(
      async (args: string[], options: { input?: string } = {}) => {
        calls.push({ args, input: options.input });
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            protocol: "openai-responses",
            url: "https://api.example.com/v1/responses",
            model_id: "gpt-5.4",
            context_window: 200_000,
          }),
          stderr: "",
        };
      },
    );
    const report = await checkByokEndpoint(
      home,
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        apiKey: "sk-private-secret",
        modelId: "gpt-5.4",
        runtime: "codex",
      },
      new AbortController().signal,
      { runDaemon },
    );
    expect(report).toEqual({
      ok: true,
      protocol: "openai-responses",
      url: "https://api.example.com/v1/responses",
      modelId: "gpt-5.4",
      contextWindow: 200_000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(["check", "--config-stdin", "--json"]);
    expect(calls[0]!.args.join(" ")).not.toContain("sk-private-secret");
    expect(JSON.parse(calls[0]!.input!)).toEqual({
      baseUrl: "https://api.example.com",
      path: "/v1",
      endpoint: "/responses",
      protocol: "openai-responses",
      apiKey: "sk-private-secret",
      modelId: "gpt-5.4",
    });
  });

  it("fails explicitly when the daemon executable is unavailable for check or models", async () => {
    const home = await makeHome();
    await expect(
      checkByokEndpoint(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          modelId: "gpt-4o",
        },
        new AbortController().signal,
        { runDaemon: async () => null },
      ),
    ).rejects.toMatchObject({ code: "BYOK_CHECK_FAILED" });
    await expect(
      listByokModels(
        home,
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        { runDaemon: async () => null },
      ),
    ).rejects.toMatchObject({ code: "BYOK_MODELS_FAILED" });
  });

  it("lists models at the endpoint's model address with the key on stdin", async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const listing = await listByokModels(
      await makeHome(),
      {
        baseUrl: "https://open.bigmodel.cn",
        path: "/api/paas/v4",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-list-secret",
      },
      new AbortController().signal,
      {
        runDaemon: async (args, options = {}) => {
          calls.push({ args, input: options.input });
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              url: "https://open.bigmodel.cn/api/paas/v4/models",
              models: [
                { id: "glm-4.6", name: "GLM 4.6", context_window: 131_072 },
                { id: "glm-4.5", name: null, context_window: null },
              ],
            }),
            stderr: "",
          };
        },
      },
    );
    expect(listing).toEqual({
      url: "https://open.bigmodel.cn/api/paas/v4/models",
      models: [
        { id: "glm-4.6", name: "GLM 4.6", contextWindow: 131_072 },
        { id: "glm-4.5" },
      ],
    });
    expect(calls[0]!.args).toEqual(["models", "--config-stdin", "--json"]);
    expect(JSON.parse(calls[0]!.input!)).toMatchObject({
      path: "/api/paas/v4",
      apiKey: "sk-list-secret",
    });

    await expect(
      listByokModels(
        await makeHome(),
        {
          baseUrl: "https://open.bigmodel.cn",
          path: "/api/paas/v4",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
        new AbortController().signal,
        {
          runDaemon: async () => ({
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              code: "BYOK_NOT_FOUND",
              message:
                "https://open.bigmodel.cn/api/paas/v4/models returned HTTP 404.",
            }),
            stderr: "",
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "BYOK_NOT_FOUND" });
  });

  it("configures direct-Pi BYOK even when native runtime lacks vendor OAuth", async () => {
    const home = await makeHome();
    const calls: string[][] = [];
    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.anthropic.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        apiKey: "sk-ant-test",
        modelId: "claude-sonnet-4-6",
        runtime: "claude",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative: async () => ({
          code: 1,
          state: "waiting_user",
          message: "Login required",
          details: { code: "RUNTIME_AUTH_REQUIRED" },
        }),
        runDaemon: async (args) => {
          calls.push(args);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome.code).toBe(0);
    expect(outcome.state).toBe("ready");
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "byok",
        "--runtime",
        "pi",
        "--config-stdin",
        "--json",
      ]),
    );
  });

  it("sets a subscription source through daemon model-source without touching localmodels", async () => {
    const home = await makeHome();
    const calls: string[][] = [];
    const outcome = await applyNativeSource(
      home,
      "subscription",
      "codex",
      { signal: new AbortController().signal },
      {
        runDaemon: async (args) => {
          calls.push(args);
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(outcome).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "apply",
      "--state-dir",
      path.join(home, "runtime", "localmodels", "state"),
      "--mode",
      "subscription",
      "--runtime",
      "codex",
      "--json",
    ]);
    expect(calls[0]).not.toContain("--config-stdin");
    expect(await readByokEnvironment(home)).toBeUndefined();
  });

  it("reports what daemon model-source refused when setting a source", async () => {
    const calls: string[][] = [];
    const stdout = [
      '{"kind":"stage","stage":"runtime","state":"running"}',
      JSON.stringify(
        {
          code: "MODEL_UNKNOWN",
          message: "No model is loaded.",
        },
        null,
        1,
      ),
    ].join("\n");
    const outcome = await applyNativeSource(
      await makeHome(),
      "local",
      "pi",
      { signal: new AbortController().signal, model: "qwen3.8-27b:UD-Q4_K_M" },
      {
        runDaemon: async (args) => {
          calls.push(args);
          return {
            code: 2,
            stdout,
            stderr: "",
          };
        },
      },
    );
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "local",
        "--runtime",
        "pi",
        "--model",
        "qwen3.8-27b:UD-Q4_K_M",
        "--json",
      ]),
    );
    expect(outcome).toEqual({
      code: 1,
      state: "failed",
      message: "No model is loaded.",
      details: { code: "MODEL_UNKNOWN" },
    });
  });

  it("reads the runtime environment overrides recorded in model-source.json", async () => {
    const home = await makeHome();
    const state = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(state);
    await atomicPrivate(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/vendor",
        model_label: "vendor/model",
        gateway_url: null,
        environment: { PI_CODING_AGENT_DIR: "/abs/pi", OTHER: "/ignored" },
      }),
    );
    expect(await readByokEnvironment(home)).toEqual({
      mode: "byok",
      runtime: "pi",
      runtimeModel: "localmodels-byok/vendor",
      environment: { PI_CODING_AGENT_DIR: "/abs/pi" },
      gatewayUrl: undefined,
    });
  });

  it("normalizes legacy subscription mode with pi runtime to claude", async () => {
    const home = await makeHome();
    const state = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(state);
    await atomicPrivate(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "subscription",
        runtime: "pi",
        runtime_model: null,
        model_label: null,
        gateway_url: null,
        environment: {},
      }),
    );
    expect(await readByokEnvironment(home)).toEqual({
      mode: "subscription",
      runtime: "claude",
      runtimeModel: "",
      environment: {},
      gatewayUrl: undefined,
    });
  });

  it("readByokEnvironment accepts antigravity subscription model-source state", async () => {
    const home = await makeHome();
    const state = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(state);
    await atomicPrivate(
      path.join(state, "model-source.json"),
      JSON.stringify({
        schema: "localmodels.model-source/v1",
        mode: "subscription",
        runtime: "antigravity",
        runtime_model: "",
        gateway_url: null,
        environment: {},
      }),
    );
    expect(await readByokEnvironment(home)).toEqual({
      mode: "subscription",
      runtime: "antigravity",
      runtimeModel: "",
      environment: {},
      gatewayUrl: undefined,
    });
  });

  async function mountWithHeartbeat(settle: "resolve" | "reject") {
    const home = await makeHome();
    const events: { kind: string; stage?: string; message: string }[] = [];
    let resolveApply!: (value: {
      code: number;
      stdout: string;
      stderr: string;
    }) => void;
    let rejectApply!: (error: Error) => void;
    let markApplyStarted!: () => void;
    const applyStarted = new Promise<void>((resolve) => {
      markApplyStarted = resolve;
    });
    const promise = prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        modelId: "gpt-4o",
        runtime: "codex",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      {
        prepareNative: async () => ({
          code: 0,
          state: "ready",
          message: "ok",
        }),
        runDaemon: () =>
          new Promise((resolve, reject) => {
            resolveApply = resolve;
            rejectApply = reject;
            markApplyStarted();
          }),
      },
    );
    await applyStarted;
    await vi.advanceTimersByTimeAsync(9_900);
    const beforeTen = events.length;
    await vi.advanceTimersByTimeAsync(200);
    const heartbeats = events.slice(beforeTen);
    if (settle === "resolve")
      resolveApply({ code: 0, stdout: "{}", stderr: "" });
    else rejectApply(new Error("daemon crashed"));
    const outcome = await promise.catch((error: Error) => error);
    return { events, beforeTen, heartbeats, outcome };
  }

  it("logs elapsed progress every 10s while configuring the BYOK profile", async () => {
    vi.useFakeTimers();
    try {
      const { events, beforeTen, heartbeats, outcome } =
        await mountWithHeartbeat("resolve");
      expect(outcome).toMatchObject({ state: "ready" });
      const stages = events.slice(0, beforeTen);
      expect(stages).toEqual([
        expect.objectContaining({
          kind: "stage",
          message: expect.stringMatching(/^Configuring direct BYOK profile/),
        }),
      ]);
      expect(heartbeats).toEqual([
        {
          kind: "log",
          stage: "runtime",
          message: "Configuring BYOK endpoint (10s elapsed).\n",
        },
      ]);
      const count = events.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.length).toBe(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the BYOK heartbeat when the mount rejects", async () => {
    vi.useFakeTimers();
    try {
      const { events, heartbeats, outcome } =
        await mountWithHeartbeat("reject");
      expect(outcome).toBeInstanceOf(Error);
      expect(heartbeats.map((event) => event.kind)).toEqual(["log"]);
      const count = events.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events.length).toBe(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs separate elapsed timings for runtime preparation and BYOK profile setup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const home = await makeHome();
      const events: { kind: string; stage?: string; message: string }[] = [];
      const outcome = await prepareByokRuntime(
        {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          modelId: "gpt-4o",
          runtime: "codex",
        },
        {
          home,
          signal: new AbortController().signal,
          onEvent: (event) => events.push(event),
        },
        {
          prepareNative: async () => {
            vi.advanceTimersByTime(1_300);
            return { code: 0, state: "ready", message: "ok" };
          },
          runDaemon: async () => {
            vi.advanceTimersByTime(2_700);
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      );
      expect(outcome).toMatchObject({ code: 0, state: "ready" });
      expect(events).toContainEqual({
        kind: "log",
        stage: "runtime",
        message: "BYOK preparation timings (s): runtime 1.3, profile 2.7.\n",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

async function writeSource(home: string, source: unknown): Promise<void> {
  const state = path.join(home, "runtime", "localmodels", "state");
  await privateDirectory(state);
  await atomicPrivate(
    path.join(state, "model-source.json"),
    typeof source === "string" ? source : JSON.stringify(source),
  );
}

function byokSource(gatewayUrl: string | null = "http://127.0.0.1:18480") {
  return {
    schema: "localmodels.model-source/v1",
    mode: "byok",
    runtime: "pi",
    runtime_model: "localmodels-byok",
    model_label: "vendor/model",
    gateway_url: gatewayUrl,
    environment: {},
  };
}

describe("prepareByokNativeRuntime", () => {
  it("forwards the cold-resume options only when given", async () => {
    const prepareNative = vi.fn<typeof prepareRuntime>(async () => ({
      code: 0,
      state: "ready",
      message: "ok",
    }));
    const base = {
      home: "/home",
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    const onDescriptor = vi.fn();
    await prepareByokNativeRuntime(
      "pi",
      { ...base, reuseInstalled: true, onDescriptor },
      { prepareNative },
    );
    expect(prepareNative.mock.calls[0]?.[1]).toMatchObject({
      reuseInstalled: true,
      onDescriptor,
    });
    await prepareByokNativeRuntime("pi", base, { prepareNative });
    expect(prepareNative.mock.calls[1]?.[1]).not.toHaveProperty(
      "reuseInstalled",
    );
    expect(prepareNative.mock.calls[1]?.[1]).not.toHaveProperty("onDescriptor");
    expect(prepareNative.mock.calls[1]?.[1]).toMatchObject({
      skipHarnessWhenBundledPiMatches: true,
    });
  });

  it("enables bundled Pi fast-bind for pi and configures BYOK through daemon without Python", async () => {
    const prepareNative = vi.fn<typeof prepareRuntime>(async () => ({
      code: 0,
      state: "ready",
      message: "ok",
    }));
    const base = {
      home: await makeHome(),
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    await prepareByokNativeRuntime("pi", base, { prepareNative });
    await prepareByokNativeRuntime("claude", base, { prepareNative });
    await prepareByokNativeRuntime("codex", base, { prepareNative });
    expect(
      prepareNative.mock.calls.map(([runtime, opts]) => [
        runtime,
        opts.skipHarnessWhenBundledPiMatches,
      ]),
    ).toEqual([
      ["pi", true],
      ["claude", false],
      ["codex", false],
    ]);

    const home = await makeHome();
    const isolatedUserHome = path.join(home, "user-home");
    const bundledBin = path.join(home, "bundled-pi", "bin");
    const bundledExe = path.join(
      bundledBin,
      process.platform === "win32" ? "pi.exe" : "pi",
    );
    await fs.mkdir(isolatedUserHome, { recursive: true });
    await fs.mkdir(bundledBin, { recursive: true });
    await fs.writeFile(bundledExe, "#!/bin/sh\n", { mode: 0o755 });

    const calls: string[][] = [];
    const runDaemon = vi.fn(async (args: string[]) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    });
    const probeRuntimes = vi.fn();
    const descriptors: unknown[] = [];

    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
        env: {
          HOME: isolatedUserHome,
          USERPROFILE: isolatedUserHome,
          APPDATA: "",
          PATH: "",
          SIMPLEX_PI_PATH: "",
          LINGER_PI_PATH: "",
        },
        onDescriptor: (descriptor) => descriptors.push(descriptor),
      },
      {
        runDaemon,
        probeRuntimes,
        run: async () => ({ code: 0, stdout: "1.5.2\n", stderr: "" }),
        resolveBundledPi: async () => ({
          binDir: bundledBin,
          executable: bundledExe,
          version: "1.5.2",
        }),
      },
    );

    expect(outcome).toMatchObject({ code: 0, state: "ready" });
    expect(probeRuntimes).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        "apply",
        "--mode",
        "byok",
        "--runtime",
        "pi",
        "--config-stdin",
        "--json",
      ]),
    );
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]).toMatchObject({
      runtime: "pi",
      installed: true,
      version: "1.5.2",
    });
  });
});

describe("restoreByokSource", () => {
  const ok = async () => ({ code: 0, stdout: "{}", stderr: "" });

  it("is a no-op for direct-Pi BYOK state without spawning any process", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource(null));
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("is a no-op for custom-path direct-Pi BYOK pointing at pi-home even when gateway_url is set", async () => {
    const home = await makeHome();
    const piDir = managedPiAgentDirectory(home);
    await writeSource(home, {
      ...byokSource("http://127.0.0.1:43120"),
      environment: { PI_CODING_AGENT_DIR: piDir },
    });
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    await expect(
      mountSavedByokSource(
        home,
        {
          runtime: "pi",
          gatewayUrl: "http://127.0.0.1:43120",
          environment: { PI_CODING_AGENT_DIR: piDir },
        },
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("migrates legacy Bifrost BYOK pointing at byok-home even when runtime is pi", async () => {
    const home = await makeHome();
    await writeSource(home, {
      ...byokSource("http://127.0.0.1:18480"),
      environment: {
        PI_CODING_AGENT_DIR: path.join(
          home,
          "runtime",
          "localmodels",
          "state",
          "byok-home",
          ".pi",
          "agent",
        ),
      },
    });
    const runDaemon = vi.fn(ok);
    await expect(
      restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon },
      ),
    ).resolves.toBeUndefined();
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args] = runDaemon.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual(
      expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    );
  });

  it("migrates a legacy Bifrost BYOK source to direct Pi through daemon without probing the old gateway", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args, options] = runDaemon.mock.calls[0] as unknown as [
      string[],
      Record<string, unknown>,
    ];
    expect(args).toEqual([
      "apply",
      "--state-dir",
      path.join(home, "runtime", "localmodels", "state"),
      "--mode",
      "byok",
      "--runtime",
      "pi",
      "--json",
    ]);
    expect(args).not.toContain("--config-stdin");
    expect(options).not.toHaveProperty("input");
  });

  it("migrates a legacy non-Pi BYOK source to direct Pi", async () => {
    const home = await makeHome();
    await writeSource(home, { ...byokSource(null), runtime: "claude" });
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).toHaveBeenCalledTimes(1);
    const [args] = runDaemon.mock.calls[0] as unknown as [string[]];
    expect(args).toEqual(
      expect.arrayContaining(["apply", "--mode", "byok", "--runtime", "pi"]),
    );
  });

  it.each([
    ["local", { ...byokSource(), mode: "local" }],
    ["subscription", { ...byokSource(), mode: "subscription" }],
    ["malformed", "{not json"],
    ["missing", undefined],
  ])("does nothing for a %s source", async (_name, source) => {
    const home = await makeHome();
    if (source !== undefined) await writeSource(home, source);
    const runDaemon = vi.fn(ok);
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon },
    );
    expect(runDaemon).not.toHaveBeenCalled();
  });

  it("logs and returns a failed migration without throwing", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const events: { kind: string; message: string }[] = [];
    const failure = await restoreByokSource(
      home,
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: JSON.stringify({
            code: "BYOK_UNREACHABLE",
            message: "Endpoint did not answer.",
          }),
          stderr: "",
        })),
      },
    );
    expect(failure).toEqual({
      code: "BYOK_UNREACHABLE",
      message: "Endpoint did not answer.",
    });
    const log = events.find((event) => event.kind === "log");
    expect(log?.message).toContain("Endpoint did not answer.");
    expect(log?.message).toContain("BYOK_UNREACHABLE");

    events.length = 0;
    expect(
      await restoreByokSource(
        home,
        {
          signal: new AbortController().signal,
          onEvent: (event) => events.push(event),
        },
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: "raw private daemon output",
            stderr: "",
          })),
        },
      ),
    ).toMatchObject({ code: "BYOK_GATEWAY_FAILED" });
    expect(JSON.stringify(events)).not.toContain("raw private daemon output");
    expect(events.some((event) => event.kind === "log")).toBe(true);
  });

  it("keeps the cause when the daemon call throws", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    expect(
      await restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        {
          runDaemon: vi.fn(async () => {
            throw new Error("The Computer daemon binary is missing.");
          }),
        },
      ),
    ).toEqual({
      code: "BYOK_GATEWAY_FAILED",
      message: "The Computer daemon binary is missing.",
    });
  });

  it("waits for a quit-time stop holding the lock, then migrates legacy BYOK", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const stop = withLocalModelsLock(home, async () => {
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    const restored = restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      { runDaemon, lockRetryMs: 5, lockWaitMs: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runDaemon).not.toHaveBeenCalled();
    release();
    await stop;
    expect(await restored).toBeUndefined();
    expect(runDaemon).toHaveBeenCalledTimes(1);
  });

  it("gives up on a lock that is never released without applying", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(ok);
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const stop = withLocalModelsLock(home, async () => {
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    expect(
      await restoreByokSource(
        home,
        { signal: new AbortController().signal, onEvent: () => {} },
        { runDaemon, lockRetryMs: 5, lockWaitMs: 30 },
      ),
    ).toMatchObject({ code: "LOCAL_MODELS_BUSY" });
    expect(runDaemon).not.toHaveBeenCalled();
    release();
    await stop;
  });

  it("lets a cancel through", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const controller = new AbortController();
    await expect(
      restoreByokSource(
        home,
        { signal: controller.signal, onEvent: () => {} },
        {
          runDaemon: vi.fn(async () => {
            controller.abort();
            throw new Error("aborted");
          }),
        },
      ),
    ).rejects.toThrow();
  });
});

describe("source apply timeouts", () => {
  const onEvent = () => {};

  it("bounds a BYOK apply by silence, not wall clock", async () => {
    const runDaemon = vi.fn(async () => ({
      code: 0,
      stdout: "{}",
      stderr: "",
    }));
    await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        apiKey: "sk-test",
        modelId: "m",
        runtime: "claude",
      },
      { home: await makeHome(), signal: new AbortController().signal, onEvent },
      {
        prepareNative: async () => ({ code: 0, state: "ready", message: "" }),
        runDaemon,
      },
    );
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ idleTimeoutMs: 240_000 });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("bounds a native source apply by silence and reads its failure", async () => {
    const runDaemon = vi.fn(async () => ({
      code: 2,
      stdout: JSON.stringify({
        code: "MODEL_SOURCE_FAILED",
        message: "No model loaded.",
      }),
      stderr: "",
    }));
    const outcome = await applyNativeSource(
      await makeHome(),
      "local",
      "pi",
      { signal: new AbortController().signal, onEvent },
      { runDaemon },
    );
    expect(outcome).toMatchObject({
      message: "No model loaded.",
      details: { code: "MODEL_SOURCE_FAILED" },
    });
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ idleTimeoutMs: 240_000 });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("keeps the legacy migration mount's wall clock", async () => {
    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const runDaemon = vi.fn(async () => ({
      code: 0,
      stdout: "{}",
      stderr: "",
    }));
    await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent },
      { runDaemon },
    );
    const options = (runDaemon.mock.calls[0] as unknown[])[1] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({ timeoutMs: 90_000 });
    expect(options).not.toHaveProperty("idleTimeoutMs");
  });
});

describe("single-writer model-source.json delegation across model-source apply", () => {
  const exeName = (runtime: string) =>
    process.platform === "win32" ? `${runtime}.exe` : runtime;

  async function writeExecutable(filePath: string): Promise<string> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "#!/bin/sh\n", { mode: 0o700 });
    return path.normalize(filePath);
  }

  async function readModelSourceRaw(home: string): Promise<string> {
    return fs.readFile(
      path.join(home, "runtime", "localmodels", "state", "model-source.json"),
      "utf8",
    );
  }

  it("does not rewrite model-source.json after Go model-source apply completes", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    const goWritten = JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "local",
      runtime: "pi",
      runtime_model: "localmodels-lib-qwen3/qwen3.8",
      model_label: null,
      gateway_url: null,
      environment: { PI_CODING_AGENT_DIR: "/abs/local-pi" },
    });

    const outcome = await applyNativeSource(
      home,
      "local",
      "pi",
      { signal: new AbortController().signal },
      {
        resolveBundledPi: async () => undefined,
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            goWritten,
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "local",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome).toBeUndefined();
    expect(await readModelSourceRaw(home)).toBe(goWritten);
  });

  it("forwards descriptor executable path and bundled Pi path flags to Go model-source apply without rewriting model-source.json", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    const descriptorPi = await writeExecutable(
      path.join(home, "managed", exeName("pi")),
    );
    const appBundledPi = await writeExecutable(
      path.join(
        home,
        "app",
        "resources",
        "cli",
        "computer-tools",
        "bin",
        "pi.exe",
      ),
    );
    const seenArgs: string[][] = [];
    const goWritten = JSON.stringify({
      schema: "localmodels.model-source/v1",
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/gpt-4o",
      model_label: "gpt-4o",
      gateway_url: null,
      environment: {},
    });

    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        apiKey: "sk-test",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        platform: "win32",
        resolveBundledPi: async () => ({
          binDir: path.dirname(appBundledPi),
          executable: appBundledPi,
          version: "1.5.2",
        }),
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            executable: descriptorPi,
            argvPrefix: [],
            installed: true,
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        runDaemon: async (args) => {
          seenArgs.push(args);
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            goWritten,
          );
          return {
            code: 0,
            stdout: JSON.stringify({
              schema: "localmodels.model-source-status/v1",
              mode: "byok",
              runtime: "pi",
            }),
            stderr: "",
          };
        },
      },
    );
    expect(outcome.state).toBe("ready");
    expect(seenArgs).toHaveLength(1);
    expect(seenArgs[0]).toContain("--pi-path");
    expect(seenArgs[0]).toContain(descriptorPi);
    expect(seenArgs[0]).toContain("--bundled-pi-path");
    expect(seenArgs[0]).toContain(appBundledPi);
    expect(await readModelSourceRaw(home)).toBe(goWritten);
  });

  it("retries model-source apply without runtime-path flags when an older daemon returns exit 2 MODEL_SOURCE_INVALID", async () => {
    const home = await makeHome();
    const descriptorPi = path.join(home, "runtime", "pi", "bin", "pi");
    const appBundledPi = path.join(home, "bundled", "pi");
    const seenArgs: string[][] = [];
    const outcome = await prepareByokRuntime(
      {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        modelId: "gpt-4o",
        runtime: "pi",
      },
      { home, signal: new AbortController().signal, onEvent: () => {} },
      {
        prepareNative: async (_rt, opts) => {
          opts.onDescriptor?.({
            runtime: "pi",
            installed: true,
            executable: descriptorPi,
            argvPrefix: [],
            authenticated: false,
            authMode: null,
            loginCommand: null,
          });
          return { code: 0, state: "ready", message: "ok" };
        },
        resolveBundledPi: async () => ({
          binDir: path.dirname(appBundledPi),
          executable: appBundledPi,
          version: "1.5.2",
        }),
        runDaemon: async (args) => {
          seenArgs.push([...args]);
          if (
            args.includes("--pi-path") ||
            args.includes("--bundled-pi-path")
          ) {
            return {
              code: 2,
              stdout: JSON.stringify({
                ok: false,
                code: "MODEL_SOURCE_INVALID",
                message: "flag provided but not defined: -pi-path",
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(outcome.state).toBe("ready");
    expect(seenArgs).toHaveLength(2);
    expect(seenArgs[0]).toContain("--pi-path");
    expect(seenArgs[0]).toContain("--bundled-pi-path");
    expect(seenArgs[1]).not.toContain("--pi-path");
    expect(seenArgs[1]).not.toContain("--bundled-pi-path");
    expect(seenArgs[1]).toContain("--mode");
    expect(seenArgs[1]).toContain("byok");
  });

  it("delegates restoreByokSource remount solely to Go without post-writing model-source.json", async () => {
    const home = await makeHome();
    const stateDir = path.join(home, "runtime", "localmodels", "state");
    await privateDirectory(stateDir);
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const goWritten = JSON.stringify(byokSource(null));

    const failure = await restoreByokSource(
      home,
      { signal: new AbortController().signal, onEvent: () => {} },
      {
        runDaemon: async () => {
          await atomicPrivate(
            path.join(stateDir, "model-source.json"),
            goWritten,
          );
          return { code: 0, stdout: "{}", stderr: "" };
        },
      },
    );
    expect(failure).toBeUndefined();
    expect(await readModelSourceRaw(home)).toBe(goWritten);
  });

  it("forwards reuseInstalledIfCompatible and lazy resolveEnv through prepareByokNativeRuntime", async () => {
    const home = await makeHome();
    const prepareNative = vi.fn(async () => ({
      code: 0,
      state: "ready" as const,
      message: "ok",
    }));
    const resolveEnv = vi.fn(async () => ({ PI_CODING_AGENT_DIR: "/pi" }));

    const failure = await prepareByokNativeRuntime(
      "pi",
      {
        home,
        signal: new AbortController().signal,
        onEvent: () => {},
        reuseInstalledIfCompatible: true,
        resolveEnv,
      },
      { prepareNative },
    );

    expect(failure).toBeUndefined();
    expect(prepareNative).toHaveBeenCalledWith(
      "pi",
      expect.objectContaining({
        home,
        reuseInstalledIfCompatible: true,
        resolveEnv,
        skipHarnessWhenBundledPiMatches: true,
      }),
      expect.any(Object),
    );
    expect(resolveEnv).not.toHaveBeenCalled();
  });

  it("logs model-source apply context under stage runtime when the daemon call throws", async () => {
    const home = await makeHome();
    const events: { kind: string; stage?: string; message: string }[] = [];
    const timeout = Object.assign(
      new Error("Command produced no output for 240 s"),
      { code: "COMMAND_TIMEOUT" },
    );
    await expect(
      applyNativeSource(
        home,
        "subscription",
        "codex",
        {
          signal: new AbortController().signal,
          onEvent: (event) => events.push(event),
        },
        {
          runDaemon: async () => {
            throw timeout;
          },
        },
      ),
    ).rejects.toBe(timeout);
    expect(events).toContainEqual({
      kind: "log",
      stage: "runtime",
      message: expect.stringMatching(
        /^model-source apply \(subscription\/codex\) failed after \d+\.\ds: Command produced no output for 240 s\n$/,
      ),
    });
  });
});

describe("BYOK and model-source stderr diagnostics", () => {
  const endpoint = {
    baseUrl: "https://api.deepseek.com",
    path: "/v1",
    endpoint: "/chat/completions",
    protocol: "openai-chat" as const,
  };

  it("preserves plain-text stderr from listByokModels and normalizes runtime-state owner refusals", async () => {
    const ownerErr = await listByokModels(
      await makeHome(),
      endpoint,
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: "error: Runtime state has a foreign or unreadable owner\n",
        })),
      },
    ).catch((error: Error & { code?: string }) => error);
    expect(ownerErr).toBeInstanceOf(Error);
    expect((ownerErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((ownerErr as Error).message).toContain(
      "Runtime state has a foreign or unreadable owner.",
    );
    expect((ownerErr as Error).message).toMatch(/ownership/i);
    expect((ownerErr as Error).message).toMatch(/Administrator/i);

    await expect(
      listByokModels(await makeHome(), endpoint, new AbortController().signal, {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr:
            "error: Existing runtime state must already have a private DACL\n",
        })),
      }),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message: "Existing runtime state must already have a private DACL",
    });
  });

  it("lets a structured JSON answer from listByokModels win over stderr noise", async () => {
    await expect(
      listByokModels(await makeHome(), endpoint, new AbortController().signal, {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            code: "BYOK_AUTH_FAILED",
            message:
              "https://api.deepseek.com/v1/models rejected the API key (HTTP 401).",
          }),
          stderr: "warning: something unrelated\n",
        })),
      }),
    ).rejects.toMatchObject({
      code: "BYOK_AUTH_FAILED",
      message:
        "https://api.deepseek.com/v1/models rejected the API key (HTTP 401).",
    });
  });

  it("does not let stderr override a structured JSON answer without a message", async () => {
    for (const payload of [
      { ok: false, code: "INVALID_REQUEST" },
      { ok: false, code: "INVALID_REQUEST", message: "   " },
    ]) {
      await expect(
        listByokModels(
          await makeHome(),
          endpoint,
          new AbortController().signal,
          {
            runDaemon: vi.fn(async () => ({
              code: 1,
              stdout: JSON.stringify(payload),
              stderr: "warning: something unrelated\n",
            })),
          },
        ),
      ).rejects.toMatchObject({
        code: "INVALID_REQUEST",
        message:
          "Could not list the endpoint's models. Check the URL, API key and network.",
      });
    }
  });

  it("keeps the generic fallback when stderr has no usable diagnostic or exit code is zero", async () => {
    const cases = [
      { code: 1, stdout: "", stderr: "" },
      { code: 1, stdout: "", stderr: "error:   \r\n" },
      {
        code: 1,
        stdout: "",
        stderr:
          '{"kind":"stage","stage":"download","state":"connecting","host":"registry.npmmirror.com"}\n{"kind":"progress","unit":"bytes","completed":10,"total":100}\n',
      },
      {
        code: 1,
        stdout: "",
        stderr:
          '{"baseUrl":"https://api.deepseek.com","apiKey":"opaque-echo-secret"}\n',
      },
      {
        code: 0,
        stdout: "",
        stderr: "warning: unrelated deprecation notice\n",
      },
    ];
    for (const response of cases) {
      await expect(
        listByokModels(
          await makeHome(),
          { ...endpoint, apiKey: "opaque-echo-secret" },
          new AbortController().signal,
          { runDaemon: vi.fn(async () => response) },
        ),
      ).rejects.toMatchObject({
        code: "BYOK_MODELS_FAILED",
        message:
          "Could not list the endpoint's models. Check the URL, API key and network.",
      });
    }
  });

  it("redacts submitted API keys, credentials, query strings, and control bytes from stderr", async () => {
    const opaqueKey = "ds_live+opaque/key=9999";
    const encodedKey = encodeURIComponent(opaqueKey);
    const err = await listByokModels(
      await makeHome(),
      { ...endpoint, apiKey: opaqueKey },
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: [
            "Traceback (most recent call last):",
            `error: \u001b[31mfailed\u001b[0m key=${opaqueKey} enc=${encodedKey} OPENAI_API_KEY=env-secret-val Bearer header-secret-123 https://user:pw@proxy.local/v1?sig=signed-secret sk-proj-0123456789abcdefghij\u0007`,
          ].join("\r\n"),
        })),
      },
    ).catch((error: Error & { code?: string }) => error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBe("BYOK_MODELS_FAILED");
    const message = (err as Error).message;
    for (const secret of [
      opaqueKey,
      encodedKey,
      "env-secret-val",
      "header-secret-123",
      "user:pw",
      "signed-secret",
      "sk-proj-0123456789abcdefghij",
      "\u001b",
      "\u0007",
    ])
      expect(message).not.toContain(secret);
    expect(message).toContain("[REDACTED]");
  });

  it("does not corrupt ordinary error wording for short placeholder keys while still redacting labeled headers", async () => {
    await expect(
      listByokModels(
        await makeHome(),
        { ...endpoint, apiKey: "k" },
        new AbortController().signal,
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: "",
            stderr:
              "error: DeepSeek network check failed with Authorization: Bearer k and api_key=k\n",
          })),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message:
        "DeepSeek network check failed with Authorization: [REDACTED] and api_key=[REDACTED]",
    });
  });

  it("preserves redacted stderr diagnostics in checkByokEndpoint and caps length", async () => {
    const config = {
      ...endpoint,
      apiKey: "opaque-check-secret-123",
      modelId: "deepseek-chat",
    };

    const checkOwnerErr = await checkByokEndpoint(
      await makeHome(),
      config,
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr:
            "\u001b[31merror:\u001b[0m Runtime state has a foreign or unreadable owner\r\n",
        })),
      },
    ).catch((error: Error & { code?: string }) => error);
    expect(checkOwnerErr).toBeInstanceOf(Error);
    expect((checkOwnerErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((checkOwnerErr as Error).message).toContain(
      "Runtime state has a foreign or unreadable owner.",
    );
    expect((checkOwnerErr as Error).message).toMatch(/ownership/i);

    const longErr = await checkByokEndpoint(
      await makeHome(),
      config,
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: `error: opaque-check-secret-123 ${"x".repeat(400)}\n`,
        })),
      },
    ).catch((error: Error) => error);
    expect(longErr).toBeInstanceOf(Error);
    expect((longErr as Error).message).not.toContain("opaque-check-secret-123");
    expect((longErr as Error).message.length).toBe(300);
    expect((longErr as Error).message.endsWith("\u2026")).toBe(true);

    await expect(
      checkByokEndpoint(
        await makeHome(),
        config,
        new AbortController().signal,
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: JSON.stringify({ ok: false, code: "BYOK_MODEL_UNKNOWN" }),
            stderr: "warning: unrelated stderr line\n",
          })),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODEL_UNKNOWN",
      message:
        "Could not verify the BYOK endpoint. Check the URL, API key, model ID and network.",
    });
  });

  it("preserves redacted stderr in prepareByokRuntime when source apply emits no structured answer", async () => {
    const config = {
      ...endpoint,
      apiKey: "opaque-apply-secret-456",
      modelId: "deepseek-chat",
      runtime: "pi" as const,
    };
    const prepareNative = async () => ({
      code: 0,
      state: "ready" as const,
      message: "ok",
    });

    const ownershipFailure = await prepareByokRuntime(
      config,
      {
        home: await makeHome(),
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative,
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: '{"kind":"stage","stage":"gateway","state":"starting"}\n',
          stderr:
            '{"kind":"progress","unit":"bytes","completed":12,"total":24}\nerror: Runtime state has a foreign or unreadable owner\n',
        })),
      },
    );
    expect(ownershipFailure).toMatchObject({
      code: 1,
      state: "failed",
      details: { code: LOCALMODELS_STATE_OWNER_UNSAFE },
    });
    expect(ownershipFailure.message).toContain(
      "Runtime state has a foreign or unreadable owner.",
    );
    expect(ownershipFailure.message).toMatch(/ownership/i);

    const redactedFailure = await prepareByokRuntime(
      config,
      {
        home: await makeHome(),
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative,
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: "error: rejected opaque-apply-secret-456 on gateway\n",
        })),
      },
    );
    expect(redactedFailure).toEqual({
      code: 1,
      state: "failed",
      message: "rejected [REDACTED] on gateway",
      details: { code: "BYOK_GATEWAY_FAILED" },
    });

    const structuredNoMessage = await prepareByokRuntime(
      config,
      {
        home: await makeHome(),
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative,
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: JSON.stringify({ ok: false, code: "GATEWAY_PORT_BUSY" }),
          stderr: "warning: unrelated stderr\n",
        })),
      },
    );
    expect(structuredNoMessage).toEqual({
      code: 1,
      state: "failed",
      message:
        "BYOK configuration failed. Check the endpoint settings and retry.",
      details: { code: "GATEWAY_PORT_BUSY" },
    });

    const telemetryOnly = await prepareByokRuntime(
      config,
      {
        home: await makeHome(),
        signal: new AbortController().signal,
        onEvent: () => {},
      },
      {
        prepareNative,
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr:
            '{"kind":"stage","stage":"download","state":"connecting","host":"registry.npmmirror.com"}\n',
        })),
      },
    );
    expect(telemetryOnly).toEqual({
      code: 1,
      state: "failed",
      message:
        "BYOK configuration failed. Check the endpoint settings and retry.",
      details: { code: "BYOK_GATEWAY_FAILED" },
    });
  });

  it("preserves redacted stderr in applyNativeSource and restoreByokSource without overriding structured JSON", async () => {
    const nativeOutcome = await applyNativeSource(
      await makeHome(),
      "local",
      "pi",
      { signal: new AbortController().signal },
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: '{"kind":"stage","stage":"gateway","state":"starting"}\n',
          stderr: "error: Runtime state has a foreign or unreadable owner\n",
        })),
      },
    );
    expect(nativeOutcome).toMatchObject({
      code: 1,
      state: "failed",
      details: { code: LOCALMODELS_STATE_OWNER_UNSAFE },
    });
    expect(nativeOutcome?.message).toContain(
      "Runtime state has a foreign or unreadable owner.",
    );
    expect(nativeOutcome?.message).toMatch(/ownership/i);

    const nativeStructured = await applyNativeSource(
      await makeHome(),
      "subscription",
      "codex",
      { signal: new AbortController().signal },
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: JSON.stringify({ ok: false, code: "SOURCE_LOCKED" }),
          stderr: "warning: unrelated\n",
        })),
      },
    );
    expect(nativeStructured).toEqual({
      code: 1,
      state: "failed",
      message: "Could not set the model source. Retry setup.",
      details: { code: "SOURCE_LOCKED" },
    });

    const home = await makeHome();
    await writeSource(home, byokSource("http://127.0.0.1:18480"));
    const events: { kind: string; message: string }[] = [];
    const restoreFailure = await restoreByokSource(
      home,
      {
        signal: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr:
            "error: Runtime state has a foreign or unreadable owner: Bearer secret-resume-tok\n",
        })),
      },
    );
    expect(restoreFailure?.code).toBe(LOCALMODELS_STATE_OWNER_UNSAFE);
    expect(restoreFailure?.message).toContain(
      "Runtime state has a foreign or unreadable owner: Bearer [REDACTED].",
    );
    expect(restoreFailure?.message).toMatch(/ownership/i);
    const logText = events.map((event) => event.message).join("\n");
    expect(logText).toContain(
      "Runtime state has a foreign or unreadable owner",
    );
    expect(logText).not.toContain("secret-resume-tok");
  });

  it("extracts redacted messages from Python tracebacks, stderr error JSON, and structured stdout messages", async () => {
    const traceErr = await checkByokEndpoint(
      await makeHome(),
      {
        ...endpoint,
        apiKey: "opaque-trace-secret-789",
        modelId: "deepseek-chat",
      },
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: [
            "Traceback (most recent call last):",
            '  File "runtime_windows_acl.py", line 201, in verify_owner',
            '    raise RuntimeError("Runtime state has a foreign or unreadable owner")',
            "RuntimeError: Runtime state has a foreign or unreadable owner",
          ].join("\n"),
        })),
      },
    ).catch((error: Error & { code?: string }) => error);
    expect(traceErr).toBeInstanceOf(Error);
    expect((traceErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((traceErr as Error).message).toContain(
      "RuntimeError: Runtime state has a foreign or unreadable owner.",
    );
    expect((traceErr as Error).message).toMatch(/ownership/i);

    await expect(
      listByokModels(
        await makeHome(),
        { ...endpoint, apiKey: "opaque-stderr-json-key" },
        new AbortController().signal,
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: "",
            stderr: `${JSON.stringify({
              kind: "error",
              message: "Rejected opaque-stderr-json-key by state guard",
            })}\n`,
          })),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message: "Rejected [REDACTED] by state guard",
    });

    await expect(
      listByokModels(
        await makeHome(),
        { ...endpoint, apiKey: "opaque-stdout-json-key" },
        new AbortController().signal,
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              code: "BYOK_AUTH_FAILED",
              message:
                "Rejected opaque-stdout-json-key at https://api.deepseek.com/v1/models?key=secret-q",
            }),
            stderr: "warning: unrelated stderr\n",
          })),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_AUTH_FAILED",
      message:
        "Rejected [REDACTED] at https://api.deepseek.com/v1/models?[REDACTED]",
    });

    await expect(
      listByokModels(
        await makeHome(),
        { ...endpoint, apiKey: 'opaque-"quoted"-secret' },
        new AbortController().signal,
        {
          runDaemon: vi.fn(async () => ({
            code: 1,
            stdout: "",
            stderr: `${JSON.stringify({
              kind: "error",
              message: 'Rejected opaque-"quoted"-secret by state guard',
            })}\n`,
          })),
        },
      ),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message: "Rejected [REDACTED] by state guard",
    });

    // JSON-escaped secret straddling the 300-char cap must be redacted before
    // truncation so no secret prefix can leak.
    const quotedBackslashKey = 'opaque-\\"quoted\\"-secret-999';
    const boundaryErr = await listByokModels(
      await makeHome(),
      { ...endpoint, apiKey: quotedBackslashKey },
      new AbortController().signal,
      {
        runDaemon: vi.fn(async () => ({
          code: 1,
          stdout: "",
          stderr: `${JSON.stringify({
            kind: "error",
            message: `${"p".repeat(288)} ${quotedBackslashKey} trailing`,
          })}\n`,
        })),
      },
    ).catch((error: Error) => error);
    expect(boundaryErr).toBeInstanceOf(Error);
    expect((boundaryErr as Error).message.length).toBeLessThanOrEqual(300);
    expect((boundaryErr as Error).message).not.toContain("opaque-");
    expect((boundaryErr as Error).message).not.toContain("quoted");
    expect((boundaryErr as Error).message).toContain("[REDACTED]");
  });

  it("handles structured stdout error/detail fields, trailing stage JSONL, 200-line/chained tracebacks, noise-only stderr, >32 KiB head/middle/tail errors, surrogates, and linear-time redaction", async () => {
    const home = await makeHome();
    const config = {
      ...endpoint,
      apiKey: "opaque-user-byok-secret-9876",
      modelId: "gpt-4o",
      runtime: "pi" as const,
    };

    // Structured JSON stdout error/nested error/detail win over noisy stderr.
    const noisyStderr = [
      "/opt/python/lib/urllib3/__init__.py:35: NotOpenSSLWarning: OpenSSL 1.1.1+ required",
      "  warnings.warn('old openssl')",
      "DEBUG: probing endpoint",
      "error: Runtime state has a foreign or unreadable owner",
      "",
    ].join("\n");
    await expect(
      checkByokEndpoint(home, config, new AbortController().signal, {
        runDaemon: async () => ({
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            code: "BYOK_NOT_FOUND",
            error: "Model gpt-4o was not found on endpoint.",
          }),
          stderr: noisyStderr,
        }),
      }),
    ).rejects.toMatchObject({
      code: "BYOK_NOT_FOUND",
      message: "Model gpt-4o was not found on endpoint.",
    });

    await expect(
      listByokModels(home, endpoint, new AbortController().signal, {
        runDaemon: async () => ({
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { message: "Nested upstream message." },
          }),
          stderr: "",
        }),
      }),
    ).rejects.toMatchObject({
      code: "BYOK_MODELS_FAILED",
      message: "Nested upstream message.",
    });

    // Structured JSON error on stdout wins even when followed by trailing stage JSONL.
    const stdoutWithTrailingStage = [
      JSON.stringify({
        ok: false,
        code: "BYOK_AUTH_FAILED",
        message: "API key rejected by upstream.",
      }),
      JSON.stringify({
        kind: "stage",
        stage: "cleanup",
        state: "finished",
      }),
      "",
    ].join("\n");
    await expect(
      listByokModels(home, endpoint, new AbortController().signal, {
        runDaemon: async () => ({
          code: 1,
          stdout: stdoutWithTrailingStage,
          stderr: "",
        }),
      }),
    ).rejects.toMatchObject({
      code: "BYOK_AUTH_FAILED",
      message: "API key rejected by upstream.",
    });

    const applyTrailingStage = await prepareByokRuntime(
      config,
      { home, signal: new AbortController().signal, onEvent: () => {} },
      {
        prepareNative: async () => ({ code: 0, state: "ready", message: "ok" }),
        runDaemon: async () => ({
          code: 1,
          stdout: stdoutWithTrailingStage,
          stderr: "",
        }),
      },
    );
    expect(applyTrailingStage).toMatchObject({
      code: 1,
      state: "failed",
      message: "API key rejected by upstream.",
      details: { code: "BYOK_AUTH_FAILED" },
    });

    // Structured JSON owner refusal without explicit code normalizes to LOCALMODELS_STATE_OWNER_UNSAFE.
    const structuredOwnerErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            message: "Runtime state has a foreign or unreadable owner",
          }),
          stderr: "",
        }),
      },
    ).catch((failure: Error & { code?: string }) => failure);
    expect((structuredOwnerErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((structuredOwnerErr as Error).message).toContain(
      "Runtime state has a foreign or unreadable owner.",
    );
    expect((structuredOwnerErr as Error).message).toMatch(/ownership/i);

    // 200-line Python traceback + trailing benign status line picks the terminal exception.
    const frames = Array.from(
      { length: 200 },
      (_, idx) =>
        `  File "/opt/localmodels/frame_${idx}.py", line ${idx + 10}, in step_${idx}\n    call_next_${idx}()\n    ^^^^^^^^^^^^`,
    ).join("\n");
    const tracebackErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout:
            '{"kind":"stage","stage":"gateway","state":"starting","message":"Starting..."}\n',
          stderr: [
            '{"kind":"stage","stage":"download","state":"connecting","host":"example.com"}',
            "/opt/python/lib/warnings.py:109: DeprecationWarning: deprecated helper",
            "  warnings.warn('deprecated helper')",
            "Traceback (most recent call last):",
            frames,
            "PermissionError: Cannot open local runtime lock file",
            "startup line that is harmless",
            "",
          ].join("\n"),
        }),
      },
    ).catch((failure: Error & { code?: string }) => failure);
    expect((tracebackErr as Error & { code?: string }).code).toBe(
      "BYOK_MODELS_FAILED",
    );
    expect((tracebackErr as Error).message).toBe(
      "PermissionError: Cannot open local runtime lock file",
    );

    // Warning-only and benign noise-only stderr fall back cleanly to the generic message.
    for (const benignStderr of [
      "/opt/python/lib/warnings.py:10: DeprecationWarning: noisy\n  warnings.warn('noisy')\n",
      "starting up\nready\n",
    ]) {
      await expect(
        checkByokEndpoint(home, config, new AbortController().signal, {
          runDaemon: async () => ({
            code: 1,
            stdout: "",
            stderr: benignStderr,
          }),
        }),
      ).rejects.toMatchObject({
        code: "BYOK_CHECK_FAILED",
        message:
          "Could not verify the BYOK endpoint. Check the URL, API key, model ID and network.",
      });
    }

    // Head-anchored, middle-anchored, and single-line >32 KiB errors preserve real diagnostics.
    const headErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: `error: Runtime state has a foreign or unreadable owner\n${"starting step...\n".repeat(3_500)}`,
        }),
      },
    ).catch((failure: Error & { code?: string }) => failure);
    expect((headErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((headErr as Error).message).toContain(
      "Runtime state has a foreign or unreadable owner",
    );

    const middleErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: `${"starting step...\n".repeat(2_000)}error: Runtime state has a foreign or unreadable owner\n${"starting step...\n".repeat(3_500)}`,
        }),
      },
    ).catch((failure: Error & { code?: string }) => failure);
    expect((middleErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((middleErr as Error).message).toContain(
      "Runtime state has a foreign or unreadable owner",
    );

    const headSingleErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: `error: Runtime state has a foreign or unreadable owner ${"Z".repeat(40_000)}`,
        }),
      },
    ).catch((failure: Error & { code?: string }) => failure);
    expect((headSingleErr as Error & { code?: string }).code).toBe(
      LOCALMODELS_STATE_OWNER_UNSAFE,
    );
    expect((headSingleErr as Error).message).not.toContain("ZZZZZZZZZZ");

    const tailSingleErr = await checkByokEndpoint(
      home,
      config,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: `${"y".repeat(40_000)} RuntimeError: TLS certificate store unavailable`,
        }),
      },
    ).catch((failure: Error) => failure);
    expect((tailSingleErr as Error).message).toBe(
      "RuntimeError: TLS certificate store unavailable",
    );

    // Bare Basic/ApiKey redaction, ANSI/C1 stripping, UTF-16 surrogates, and linear-time scan.
    const ansiErr = await listByokModels(
      home,
      endpoint,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr:
            "\u001b[31merror:\u001b[0m \u0007Bad\u0000 state\u001b]0;window-title\u0007\u009b31m file\n",
        }),
      },
    ).catch((failure: Error) => failure);
    expect((ansiErr as Error).message).toBe("Bad state file");

    const bareErr = await checkByokEndpoint(
      home,
      config,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr:
            "error: basic check failed with Basic dXNlcjpwYXNz. and ApiKey mnopqrstuvwx\n",
        }),
      },
    ).catch((failure: Error) => failure);
    expect((bareErr as Error).message).toContain("basic check failed");
    expect((bareErr as Error).message).not.toContain("dXNlcjpwYXNz");
    expect((bareErr as Error).message).not.toContain("mnopqrstuvwx");
    expect((bareErr as Error).message).toContain("Basic [REDACTED].");
    expect((bareErr as Error).message).toContain("ApiKey [REDACTED]");

    const emojiErr = await checkByokEndpoint(
      home,
      config,
      new AbortController().signal,
      {
        runDaemon: async () => ({
          code: 1,
          stdout: "",
          stderr: `x${"🚀".repeat(20_000)}\nerror: 🚀 runtime state check failed\n`,
        }),
      },
    ).catch((failure: Error) => failure);
    expect((emojiErr as Error).message).toBe("🚀 runtime state check failed");
    expect((emojiErr as Error).message).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );

    const started = performance.now();
    expect(extractByokStderrFailure("a-".repeat(16_384))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);
  });
});
