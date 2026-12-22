import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTestEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "teamhub-p4-cli-"));
  tempRoots.push(dir);
  const env = writeCliConfig(dir, {
    url: "https://teamhub.test",
    token: `th_agent_${"C".repeat(43)}`,
    scope: { kind: "room", id: "room_one" },
  });
  return { cwd: dir, env };
}

function makeFakeFetch(
  responder: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    return await responder(url, init);
  };
}

describe("models P4 CLI commands (accel, multimodal, custom)", () => {
  it("reads and updates hardware acceleration via models accel get/set", async () => {
    const { cwd, env } = await makeTestEnv();
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const fetchImpl = makeFakeFetch((url, init) => {
      const parsed = new URL(url);
      calls.push({
        method: init?.method ?? "GET",
        path: parsed.pathname,
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : undefined,
      });
      return Response.json({
        computer_id: "lc_1",
        online: true,
        enabled: init?.method === "PUT" ? false : true,
        detected_backend: "metal",
        effective_backend: init?.method === "PUT" ? "cpu" : "metal",
        device_label: "Apple Silicon",
        available_providers: ["metal", "coreml", "cpu"],
        voice_use_gpu_synced: true,
      });
    });

    const getCode = await runCli(["models", "accel", "get", "--json"], {
      cwd,
      env,
      fetch: fetchImpl,
      stdout: (s) => {
        stdout.push(s);
      },
      stderr: (s) => {
        stderr.push(s);
      },
    });
    expect(getCode).toBe(0);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      enabled: true,
      effective_backend: "metal",
    });

    stdout.length = 0;
    const setCode = await runCli(
      ["models", "accel", "set", "--enabled", "false", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: (s) => {
          stdout.push(s);
        },
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(setCode).toBe(0);
    expect(calls[1]?.method).toBe("PUT");
    expect(calls[1]?.path).toBe("/api/agent/v1/models/accel");
    expect((calls[1]?.body as { enabled: boolean }).enabled).toBe(false);
  });

  it("lists multimodal models and requests exit-6 confirmation on install/remove", async () => {
    const { cwd, env } = await makeTestEnv();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const fetchImpl = makeFakeFetch((url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/agent/v1/models/multimodal") {
        return Response.json({
          computer_id: "lc_1",
          online: true,
          available: true,
          onnx_resident_bytes: 134217728,
          audio_resident_bytes: 67108864,
          engines: [
            {
              id: "sherpa-onnx",
              name: "Sherpa-ONNX",
              kind: "engine",
              modality: "audio",
              state: "installed",
              installed: true,
            },
          ],
          models: [
            {
              id: "lx-kokoro-v1.1-multi",
              name: "Kokoro 82M",
              kind: "model",
              engine: "sherpa-onnx",
              modality: "audio",
              state: "installed",
              installed: true,
              disk_bytes: 180000000,
            },
          ],
        });
      }
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_1",
        room_id: "room_1",
        message_id: "msg_1",
        expires_at: "2026-12-22T12:00:00Z",
        action_code: pathname.endsWith("/install")
          ? "models.multimodal.install"
          : "models.multimodal.remove",
        action_summary: "Manage multimodal model",
      });
    });

    const listCode = await runCli(["models", "multimodal", "list", "--json"], {
      cwd,
      env,
      fetch: fetchImpl,
      stdout: (s) => {
        stdout.push(s);
      },
      stderr: (s) => {
        stderr.push(s);
      },
    });
    expect(listCode).toBe(0);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      onnx_resident_bytes: 134217728,
      audio_resident_bytes: 67108864,
    });

    stdout.length = 0;
    const installCode = await runCli(
      ["models", "multimodal", "install", "lx-kokoro-v1.1-multi", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: (s) => {
          stdout.push(s);
        },
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(installCode).toBe(6);

    stdout.length = 0;
    const removeCode = await runCli(
      ["models", "multimodal", "remove", "lx-kokoro-v1.1-multi", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: (s) => {
          stdout.push(s);
        },
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(removeCode).toBe(6);
  });

  it("validates custom repo/model IDs locally and routes probe, import, install, and remove", async () => {
    const { cwd, env } = await makeTestEnv();
    const stderr: string[] = [];
    const badRepoCode = await runCli(
      ["models", "custom", "probe", "https://evil.test/a/b"],
      {
        cwd,
        env,
        fetch: async () => {
          throw new Error("should not call fetch for invalid repo_id");
        },
        stdout: () => {},
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(badRepoCode).toBe(2);

    const badRemoveIdCode = await runCli(
      ["models", "custom", "remove", "pp-ocrv6-medium"],
      {
        cwd,
        env,
        fetch: async () => {
          throw new Error("should not call fetch for built-in model ID");
        },
        stdout: () => {},
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(badRemoveIdCode).toBe(2);

    const stdout: string[] = [];
    const fetchImpl = makeFakeFetch((url) => {
      const { pathname } = new URL(url);
      if (pathname === "/api/agent/v1/models/custom/probe") {
        return Response.json({
          computer_id: "lc_1",
          repo_id: "BAAI/bge-m3-onnx",
          source: "huggingface",
          suggested_id: "custom-baai-bge-m3-onnx",
          suggested_name: "bge-m3-onnx",
          detected_format: "onnx",
          suggested_category: "embedding",
          suggested_engine: "onnx-runtime",
          estimated_disk_bytes: 524288000,
          file_count: 4,
          has_weights: true,
        });
      }
      if (pathname === "/api/agent/v1/models/custom/import") {
        return Response.json({
          computer_id: "lc_1",
          accepted: true,
          model: {
            id: "custom-local-asr",
            name: "Local ASR",
            origin: "local_import",
            category: "asr",
            format: "onnx",
            engine: "sherpa-onnx",
            local_path: "/Users/demo/models/asr",
            state: "installed",
            installed: true,
            disk_bytes: 1024,
            deletes_files_on_remove: false,
          },
        });
      }
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_c1",
        room_id: "room_1",
        message_id: "msg_c1",
        expires_at: "2026-12-22T12:00:00Z",
        action_code: pathname.endsWith("/install")
          ? "models.custom.install"
          : "models.custom.remove",
        action_summary: "Custom model operation",
      });
    });

    const probeCode = await runCli(
      ["models", "custom", "probe", "BAAI/bge-m3-onnx", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: (s) => {
          stdout.push(s);
        },
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(probeCode).toBe(0);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      detected_format: "onnx",
      suggested_engine: "onnx-runtime",
    });

    stdout.length = 0;
    const importCode = await runCli(
      [
        "models",
        "custom",
        "import",
        "/Users/demo/models/asr",
        "--category",
        "asr",
        "--json",
      ],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: (s) => {
          stdout.push(s);
        },
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(importCode).toBe(0);
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      accepted: true,
      model: { origin: "local_import", deletes_files_on_remove: false },
    });

    const installCode = await runCli(
      ["models", "custom", "install", "BAAI/bge-m3-onnx", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: () => {},
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(installCode).toBe(6);

    const removeCode = await runCli(
      ["models", "custom", "remove", "custom-local-asr", "--json"],
      {
        cwd,
        env,
        fetch: fetchImpl,
        stdout: () => {},
        stderr: (s) => {
          stderr.push(s);
        },
      },
    );
    expect(removeCode).toBe(6);
  });

  it("preserves 409 AIRGAP_BLOCKED reason, 504 timeouts, and x-teamhub-operation-id headers", async () => {
    const { cwd, env } = await makeTestEnv();

    // 1. 409 operation_forbidden + details.reason=AIRGAP_BLOCKED -> exit code 4 with AIRGAP_BLOCKED output
    const airgapStderr: string[] = [];
    const airgapCode = await runCli(
      ["models", "custom", "probe", "BAAI/bge-m3-onnx"],
      {
        cwd,
        env,
        fetch: makeFakeFetch(() =>
          Response.json(
            {
              error: {
                code: "operation_forbidden",
                message: "Air-Gapped Mode active",
                details: { reason: "AIRGAP_BLOCKED" },
              },
            },
            { status: 409 },
          ),
        ),
        stdout: () => {},
        stderr: (s) => {
          airgapStderr.push(s);
        },
      },
    );
    expect(airgapCode).toBe(4);
    expect(airgapStderr.join("")).toContain("AIRGAP_BLOCKED");
    expect(airgapStderr.join("")).toMatch(/Air-Gapped Mode/i);

    // 2. 504 dependency_unavailable on models accel get -> exit code 1 with timeout output
    const timeoutStderr: string[] = [];
    const timeoutCode = await runCli(["models", "accel", "get"], {
      cwd,
      env,
      fetch: makeFakeFetch(() =>
        Response.json(
          {
            error: {
              code: "dependency_unavailable",
              message: "Timed out",
            },
          },
          { status: 504 },
        ),
      ),
      stdout: () => {},
      stderr: (s) => {
        timeoutStderr.push(s);
      },
    });
    expect(timeoutCode).toBe(1);
    expect(timeoutStderr.join("")).toMatch(/timed out/i);

    // 3. accel set and custom import forward x-teamhub-operation-id header and operation_id body
    const seenOpHeaders: (string | null)[] = [];
    const opFetch = makeFakeFetch((url, init) => {
      const headers = new Headers(init?.headers);
      seenOpHeaders.push(headers.get("x-teamhub-operation-id"));
      const { pathname } = new URL(url);
      if (pathname.endsWith("/accel")) {
        return Response.json({
          computer_id: "lc_1",
          online: true,
          enabled: false,
          detected_backend: "metal",
          effective_backend: "cpu",
          device_label: "Apple Silicon",
        });
      }
      return Response.json({
        computer_id: "lc_1",
        accepted: true,
        model: {
          id: "custom-op-imp",
          name: "Op Imp",
          origin: "local_import",
          category: "asr",
          format: "onnx",
          engine: "sherpa-onnx",
          state: "installed",
          installed: true,
          disk_bytes: 1024,
        },
      });
    });

    const accelCode = await runCli(
      [
        "models",
        "accel",
        "set",
        "--enabled",
        "false",
        "--operation-id",
        "op_accel_hdr_1",
        "--json",
      ],
      { cwd, env, fetch: opFetch, stdout: () => {}, stderr: () => {} },
    );
    expect(accelCode).toBe(0);
    const impCode = await runCli(
      [
        "models",
        "custom",
        "import",
        "/Users/demo/models/asr",
        "--operation-id",
        "op_imp_hdr_1",
        "--json",
      ],
      { cwd, env, fetch: opFetch, stdout: () => {}, stderr: () => {} },
    );
    expect(impCode).toBe(0);
    expect(seenOpHeaders).toEqual(["op_accel_hdr_1", "op_imp_hdr_1"]);
  });
});
