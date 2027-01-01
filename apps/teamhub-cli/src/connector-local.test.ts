import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import * as commandErrors from "./command-errors.js";
import { localGeneration } from "./connector-local.js";
import { ConnectorRuntime } from "./connector-runtime.js";
import { CliError } from "./errors.js";
import { createTeamHubClient } from "./http-client.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==",
  "base64",
);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function createLocalMediaFixture(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "linger-local-media-cli-"));
  roots.push(root);
  const cwd = path.join(root, "work");
  const cliEnv = writeCliConfig(path.join(root, "cli"), {
    url: "https://teamhub.example",
    token: "th_agent_local_test",
  });
  const seenUrls: string[] = [];
  const fetcher = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      seenUrls.push(url);
      return handler(url, init);
    },
  );

  const run = async (args: readonly string[], json = true) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(json ? [...args, "--json"] : [...args], {
      cwd,
      env: cliEnv,
      fetch: fetcher,
      stdout: (text) => {
        stdout.push(text);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    });
    const out = stdout.join("");
    const err = stderr.join("");
    return {
      code,
      result: json && out.trim() ? JSON.parse(out) : undefined,
      error: json && err.trim() ? JSON.parse(err) : undefined,
      rawStdout: out,
      rawStderr: err,
    };
  };

  await import("node:fs/promises").then(({ mkdir }) =>
    mkdir(cwd, { recursive: true }),
  );
  return {
    cwd,
    seenUrls,
    fetcher,
    run,
    switchAccount: (token: string) =>
      writeCliConfig(path.join(root, "cli"), { token }),
  };
}

describe("image-gen --provider local", () => {
  it("lists zero-cost Apache-2.0 local presets without touching external connected apps", async () => {
    const f = await createLocalMediaFixture((url) => {
      if (url.endsWith("/api/agent/v1/computer/local-media/models")) {
        return new Response(
          JSON.stringify({
            available: true,
            installed: true,
            idle_ttl_seconds: 60,
            pricing_status: "available",
            models: [
              {
                model_id: "flux2-klein-4b",
                name: "FLUX.2 Klein 4B (4-bit MLX)",
                output_type: "image",
                description: "Fast 4-bit MLX default.",
                unit_price: 0,
                unit: "image",
                currency: "USD",
                parameters: [{ name: "width", type: "integer" }],
                inputs: [{ name: "image", type: "file" }],
              },
              {
                model_id: "z-image-turbo",
                name: "Z-Image-Turbo (4-bit MLX)",
                output_type: "image",
                description: "Low-memory 5.5 GiB preset.",
                unit_price: 0,
                unit: "image",
                currency: "USD",
                parameters: [{ name: "width", type: "integer" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const res = await f.run(["image-gen", "--provider", "local", "--price"]);
    expect(res.code, JSON.stringify(res.error)).toBe(0);
    expect(res.result).toMatchObject({
      account: { connectionId: "local", name: "local" },
      hasMore: false,
      pricingStatus: "available",
      models: [
        {
          modelId: "flux2-klein-4b",
          outputType: "image",
          price: { unitPrice: 0, unit: "image", currency: "USD" },
        },
        {
          modelId: "z-image-turbo",
          outputType: "image",
          price: { unitPrice: 0, unit: "image", currency: "USD" },
        },
      ],
    });
    expect(f.seenUrls.some((u) => u.includes("/apps/account"))).toBe(false);
    expect(f.seenUrls.some((u) => u.includes("/apps/tools/"))).toBe(false);
  });

  it("generates with default flux2-klein-4b model and saves PNG immediately to --output", async () => {
    const f = await createLocalMediaFixture(async (url, init) => {
      if (
        url.endsWith("/api/agent/v1/computer/local-media/images/generations")
      ) {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        expect(body).toMatchObject({
          model: "flux2-klein-4b",
          prompt: "a red fox in snow",
          steps: 4,
        });
        return new Response(
          JSON.stringify({
            request_id: "lmjob_123456",
            model: "flux2-klein-4b",
            status: "completed",
            width: 1024,
            height: 1024,
            steps: 4,
            size_bytes: pngBytes.length,
            sha256: "a".repeat(64),
            content_type: "image/png",
            artifact_id: "lmart_123456",
            artifact_path:
              "/api/agent/v1/computer/local-media/artifacts/lmart_123456",
            arbiter_strategy: "soft_yield",
            yielded_models: ["gpt-oss-20b-MXFP4-Q8"],
            yield_reason: "yielded_to_modality:image",
            duration_ms: 15200,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith(
          "/api/agent/v1/computer/local-media/artifacts/lmart_123456",
        )
      ) {
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const outPath = path.join(f.cwd, "fox.png");
    const res = await f.run([
      "image-gen",
      "--provider",
      "local",
      "--prompt",
      "a red fox in snow",
      "--set",
      "steps=4",
      "--output",
      "fox.png",
    ]);
    expect(res.code, JSON.stringify(res.error)).toBe(0);
    expect(res.result).toMatchObject({
      requestId: "lmjob_123456",
      model: "flux2-klein-4b",
      status: "completed",
      arbiterStrategy: "soft_yield",
      yieldReason: "yielded_to_modality:image",
      files: [{ path: outPath, sizeBytes: pngBytes.length }],
    });
    expect(await readFile(outPath)).toEqual(pngBytes);
    expect(f.seenUrls.some((u) => u.includes("/apps/account"))).toBe(false);
  });

  it("uploads a reference image via multipart form-data for flux2-klein-4b editing and supports --job check", async () => {
    let sawFormData = false;
    const f = await createLocalMediaFixture(async (url, init) => {
      if (
        url.endsWith("/api/agent/v1/computer/local-media/images/generations")
      ) {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get("model")).toBe("flux2-klein-4b");
        expect(form.get("prompt")).toBe("add warm sunset lighting");
        expect(form.get("image")).toBeTruthy();
        sawFormData = true;
        return new Response(
          JSON.stringify({
            request_id: "lmjob_edit_1",
            model: "flux2-klein-4b",
            status: "completed",
            content_type: "image/png",
            artifact_id: "lmart_edit_1",
            artifact_path:
              "/api/agent/v1/computer/local-media/artifacts/lmart_edit_1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith("/api/agent/v1/computer/local-media/jobs/lmjob_edit_1")
      ) {
        return new Response(
          JSON.stringify({
            request_id: "lmjob_edit_1",
            model: "flux2-klein-4b",
            status: "completed",
            content_type: "image/png",
            artifact_id: "lmart_edit_1",
            artifact_path:
              "/api/agent/v1/computer/local-media/artifacts/lmart_edit_1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith(
          "/api/agent/v1/computer/local-media/artifacts/lmart_edit_1",
        )
      ) {
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    await writeFile(path.join(f.cwd, "source.png"), pngBytes);
    const editRes = await f.run([
      "image-gen",
      "--provider",
      "local",
      "--model",
      "flux2-klein-4b",
      "--prompt",
      "add warm sunset lighting",
      "--file",
      "image=source.png",
    ]);
    expect(editRes.code, JSON.stringify(editRes.error)).toBe(0);
    expect(sawFormData).toBe(true);
    expect(editRes.result.nextCommand).toContain(
      "--provider local --model flux2-klein-4b --job 'lmjob_edit_1'",
    );

    const jobRes = await f.run([
      "image-gen",
      "--provider",
      "local",
      "--model",
      "flux2-klein-4b",
      "--job",
      "lmjob_edit_1",
      "--output",
      "edited.png",
    ]);
    expect(jobRes.code, JSON.stringify(jobRes.error)).toBe(0);
    expect(await readFile(path.join(f.cwd, "edited.png"))).toEqual(pngBytes);
  });

  it("rejects --account with --provider local and editing on z-image-turbo", async () => {
    const f = await createLocalMediaFixture(() => {
      throw new Error("should fail validation before network call");
    });
    await writeFile(path.join(f.cwd, "ref.png"), pngBytes);

    const withAccount = await f.run([
      "image-gen",
      "--provider",
      "local",
      "--account",
      "conn_1",
      "--price",
    ]);
    expect(withAccount.code).not.toBe(0);
    expect(withAccount.error.error.message).toContain("--account");

    const zEdit = await f.run([
      "image-gen",
      "--provider",
      "local",
      "--model",
      "z-image-turbo",
      "--prompt",
      "edit this",
      "--file",
      "image=ref.png",
    ]);
    expect(zEdit.code).not.toBe(0);
    expect(zEdit.error.error.message).toContain("flux2-klein-4b");
  });
});

const mp4Bytes = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00,
  0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

describe("video-gen --provider local", () => {
  it("lists zero-cost wan2.1-t2v-1.3b preset without touching external connected apps", async () => {
    const f = await createLocalMediaFixture((url, init) => {
      if (url.endsWith("/api/agent/v1/computer/local-media/models")) {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        expect(body.output_type).toBe("video");
        return new Response(
          JSON.stringify({
            available: true,
            installed: true,
            pricing_status: "available",
            models: [
              {
                model_id: "wan2.1-t2v-1.3b",
                name: "Wan2.1-T2V-1.3B (MLX)",
                output_type: "video",
                description:
                  "Apache-2.0 MLX short-clip text-to-video (~6.5 GiB peak).",
                unit_price: 0,
                unit: "video",
                currency: "USD",
                parameters: [
                  { name: "duration_seconds", type: "integer" },
                  { name: "fps", type: "integer" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const res = await f.run(["video-gen", "--provider", "local", "--price"]);
    expect(res.code, JSON.stringify(res.error)).toBe(0);
    expect(res.result).toMatchObject({
      account: { connectionId: "local", name: "local" },
      hasMore: false,
      pricingStatus: "available",
      models: [
        {
          modelId: "wan2.1-t2v-1.3b",
          outputType: "video",
          price: { unitPrice: 0, unit: "video", currency: "USD" },
        },
      ],
    });
    expect(f.seenUrls.some((u) => u.includes("/apps/account"))).toBe(false);
    expect(f.seenUrls.some((u) => u.includes("/apps/tools/"))).toBe(false);
  });

  it("submits async wan2.1-t2v-1.3b job under ExclusiveLease and saves MP4 on --job poll", async () => {
    const f = await createLocalMediaFixture(async (url, init) => {
      if (
        url.endsWith("/api/agent/v1/computer/local-media/videos/generations")
      ) {
        const body = await new Response(init?.body).json();
        expect(body).toMatchObject({
          model: "wan2.1-t2v-1.3b",
          prompt: "snow falling softly over cedar trees",
          duration_seconds: 3,
        });
        return new Response(
          JSON.stringify({
            request_id: "lmjob_vid_1",
            modality: "video",
            model: "wan2.1-t2v-1.3b",
            status: "queued",
            width: 832,
            height: 480,
            fps: 16,
            duration_seconds: 3,
            arbiter_strategy: "exclusive_lease",
          }),
          { status: 202, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/agent/v1/computer/local-media/jobs/lmjob_vid_1")) {
        return new Response(
          JSON.stringify({
            request_id: "lmjob_vid_1",
            modality: "video",
            model: "wan2.1-t2v-1.3b",
            status: "completed",
            width: 832,
            height: 480,
            fps: 16,
            duration_seconds: 3,
            num_frames: 49,
            size_bytes: mp4Bytes.length,
            sha256: "c".repeat(64),
            content_type: "video/mp4",
            artifact_path:
              "/api/agent/v1/computer/local-media/artifacts/lmart_vid_1",
            arbiter_strategy: "exclusive_lease",
            yielded_models: ["Qwen3.5-9B-oQ4e"],
            yield_reason: "yielded_to_modality:video",
            duration_ms: 42000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith("/api/agent/v1/computer/local-media/artifacts/lmart_vid_1")
      ) {
        return new Response(mp4Bytes, {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });

    const startRes = await f.run([
      "video-gen",
      "--provider",
      "local",
      "--prompt",
      "snow falling softly over cedar trees",
      "--set",
      "duration_seconds=3",
      "--output",
      "cedars.mp4",
    ]);
    expect(startRes.code, JSON.stringify(startRes.error)).toBe(0);
    expect(startRes.result).toMatchObject({
      requestId: "lmjob_vid_1",
      modality: "video",
      model: "wan2.1-t2v-1.3b",
      status: "queued",
      arbiterStrategy: "exclusive_lease",
    });
    expect(startRes.result.nextCommand).toContain(
      "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_vid_1'",
    );

    const pollRes = await f.run([
      "video-gen",
      "--provider",
      "local",
      "--model",
      "wan2.1-t2v-1.3b",
      "--job",
      "lmjob_vid_1",
      "--output",
      "cedars.mp4",
    ]);
    expect(pollRes.code, JSON.stringify(pollRes.error)).toBe(0);
    expect(pollRes.result).toMatchObject({
      requestId: "lmjob_vid_1",
      status: "completed",
      contentType: "video/mp4",
      arbiterStrategy: "exclusive_lease",
      yieldReason: "yielded_to_modality:video",
      yieldedModels: ["Qwen3.5-9B-oQ4e"],
    });
    expect(await readFile(path.join(f.cwd, "cedars.mp4"))).toEqual(mp4Bytes);
  });

  const submit = ["video-gen", "--provider", "local", "--prompt", "snowfall"];
  const job = "lmjob_vid_pending";
  const model = "wan2.1-t2v-1.3b";
  const poll = [
    "video-gen",
    "--provider",
    "local",
    "--model",
    model,
    "--job",
    job,
  ];
  const resume = `teamhub video-gen --provider local --model ${model} --job '${job}'`;

  it("keeps the job through JSON and human poll timeouts and completes with one submit", async () => {
    let submits = 0;
    const states = ["timeout", "gateway", "running", "completed"];
    const f = await createLocalMediaFixture((url, init) => {
      expect(init?.method).toBe("POST");
      if (url.endsWith("/videos/generations")) {
        submits++;
        return Response.json(
          { request_id: job, model, status: "queued" },
          { status: 202 },
        );
      }
      expect(url.endsWith(`/jobs/${job}`)).toBe(true);
      const status = states.shift();
      if (status === "timeout") throw new DOMException("test", "TimeoutError");
      if (status === "gateway") return new Response(null, { status: 504 });
      return Response.json({ request_id: job, model, status });
    });
    expect((await f.run(submit)).result).toMatchObject({
      requestId: job,
      status: "queued",
      nextCommand: resume,
    });
    const interrupted = await f.run([...poll, "--output", "snow fall.mp4"]);
    expect(interrupted.error.error).toMatchObject({
      code: "connection_failed",
      message: expect.stringContaining("pending"),
      details: {
        request_id: job,
        next_command:
          resume + ` --output "${path.join(f.cwd, "snow fall.mp4")}"`,
      },
    });
    const human = await f.run(poll, false);
    expect(human.rawStderr).toContain("pending");
    expect(human.rawStderr).toContain(resume);
    expect((await f.run(poll)).result).toMatchObject({
      requestId: job,
      status: "running",
      nextCommand: resume,
    });
    expect((await f.run(poll)).result).toMatchObject({
      requestId: job,
      status: "completed",
    });
    expect(states).toHaveLength(0);
    expect(submits).toBe(1);
    expect(f.fetcher).toHaveBeenCalledTimes(5);
  });

  it.each(["timeout", "disconnect", "body", "gateway"])(
    "reports unknown after a submit %s with one POST and no retry",
    async (failure) => {
      const f = await createLocalMediaFixture(() => {
        if (failure === "gateway") return new Response(null, { status: 504 });
        if (failure === "body")
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("disconnected"));
              },
            }),
          );
        if (failure === "timeout")
          throw new DOMException("test", "TimeoutError");
        throw new TypeError("disconnected");
      });
      const result = await f.run(submit);
      expect(result.code).toBe(1);
      expect(result.error.error).toMatchObject({
        code: "outcome_unknown",
        retryable: false,
        next_action: "inspect_error",
        details: { dispatched: true, retryable: false },
      });
      expect(result.error.error.message).toContain("no job ID");
      expect(result.rawStderr).not.toContain("--job");
      expect(f.fetcher).toHaveBeenCalledTimes(1);
      expect(f.seenUrls[0]).toMatch(/\/videos\/generations$/u);
      expect(f.fetcher.mock.calls[0]![1]?.method).toBe("POST");
    },
  );

  it.each([
    [503, "dependency_unavailable"],
    [500, "internal_error"],
  ] as const)(
    "distinguishes a lost %i submit from resumable status reads",
    async (status, code) => {
      const f = await createLocalMediaFixture(() =>
        Response.json({ error: { code } }, { status }),
      );
      const format = vi.spyOn(commandErrors, "formatCommandError");
      try {
        const failed = await f.run(submit);
        expect(failed.error.error).toMatchObject({
          code: "outcome_unknown",
          retryable: false,
          next_action: "inspect_error",
          details: { dispatched: true, retryable: false },
        });
        expect(failed.error.error.message).toContain("no job ID");
        expect(format.mock.calls[0]![0].details.operation_rejected).not.toBe(
          true,
        );
      } finally {
        format.mockRestore();
      }
      const json = await f.run(poll);
      expect(json.error.error).toMatchObject({
        code: "connection_failed",
        retryable: true,
        details: { request_id: job, next_command: resume },
      });
      const human = await f.run(poll, false);
      expect(human.rawStderr).toContain(`Request ID: ${job}`);
      expect(human.rawStderr).toContain(resume);
      expect(f.seenUrls.map((url) => url.split("/").at(-1))).toEqual([
        "generations",
        job,
        job,
      ]);
      expect(f.fetcher.mock.calls[0]![1]?.method).toBe("POST");
    },
  );

  it("keeps a missing video engine distinct from a lost daemon response", async () => {
    const f = await createLocalMediaFixture(() =>
      Response.json(
        { error: { code: "provider_unavailable" } },
        { status: 503 },
      ),
    );
    const rejected = await f.run(submit);
    expect(rejected.error.error).toMatchObject({
      code: "provider_unavailable",
      details: { dispatched: false },
    });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  const artifact = "/api/agent/v1/computer/local-media/artifacts/lmart_vid_1";
  const completed = {
    request_id: job,
    model,
    modality: "video",
    status: "completed",
    artifact_path: artifact,
  };
  for (const mode of ["sync", "poll"]) {
    it.each(["timeout", "disconnect", 408, 500, 502, 503, 504] as const)(
      `resumes a completed ${mode} video after an artifact %s without submitting again`,
      async (failure) => {
        let downloads = 0;
        const f = await createLocalMediaFixture((url, init) => {
          if (url.endsWith(artifact)) {
            expect(init?.method).toBe("GET");
            downloads++;
            if (downloads > 1)
              return new Response("video", {
                headers: { "content-type": "video/mp4" },
              });
            if (failure === "timeout")
              throw new DOMException("test", "TimeoutError");
            if (failure === "disconnect") throw new TypeError("disconnected");
            return new Response(null, { status: failure });
          }
          expect(init?.method).toBe("POST");
          if (mode === "poll" && url.endsWith("/videos/generations"))
            return Response.json({ request_id: job, model, status: "queued" });
          return Response.json(completed);
        });
        if (mode === "poll")
          expect((await f.run(submit)).result.requestId).toBe(job);
        const output = ["--output", "snow.mp4"];
        const failed = await f.run([
          ...(mode === "sync" ? submit : poll),
          ...output,
        ]);
        expect(failed.error.error).toMatchObject({
          code: "connection_failed",
          retryable: true,
          message: expect.stringMatching(/completed.*download failed/u),
          details: {
            request_id: job,
            next_command:
              resume + ` --output '${path.join(f.cwd, "snow.mp4")}'`,
          },
        });
        expect((await f.run([...poll, ...output])).result.status).toBe(
          "completed",
        );
        expect(await readFile(path.join(f.cwd, "snow.mp4"), "utf8")).toBe(
          "video",
        );
        expect(downloads).toBe(2);
        expect(
          f.seenUrls.filter((url) => url.endsWith("/videos/generations")),
        ).toHaveLength(1);
      },
    );
  }

  it.each([
    "it's.mp4",
    "a&calc.mp4",
    "%TEMP%.mp4",
    "a;id.mp4",
    "$(id).mp4",
    "a!var!.mp4",
  ])(
    "drops an unsafe output from the resume command for %s",
    async (output) => {
      const f = await createLocalMediaFixture((url) =>
        url.endsWith(artifact)
          ? new Response(null, { status: 503 })
          : Response.json(completed),
      );
      const failed = await f.run([...submit, "--output", output]);
      expect(failed.error.error.details).toMatchObject({
        request_id: job,
        next_command: resume,
      });
      expect(failed.rawStderr).not.toContain("--output");
    },
  );

  it.each([
    [
      "C:\\Users\\Administrator\\AppData\\Local\\Temp\\linger-win\\snow.mp4",
      "'C:\\Users\\Administrator\\AppData\\Local\\Temp\\linger-win\\snow.mp4'",
    ],
    [
      "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\linger-123\\snow.mp4",
      "'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\linger-123\\snow.mp4'",
    ],
    [
      "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\out.mp4",
      "'C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\out.mp4'",
    ],
    ["C:\\PROGRA~1\\App\\out.mp4", "'C:\\PROGRA~1\\App\\out.mp4'"],
    [
      "C:\\Users\\Alice Smith\\My Videos\\snow fall.mp4",
      '"C:\\Users\\Alice Smith\\My Videos\\snow fall.mp4"',
    ],
    [
      "C:\\Users\\RUNNER~1\\My Videos\\snow.mp4",
      '"C:\\Users\\RUNNER~1\\My Videos\\snow.mp4"',
    ],
  ])(
    "preserves safe Windows output %s with cross-shell quoting in resumableVideoError across platforms",
    async (winOutput, expectedQuotedOutput) => {
      for (const failureMode of ["poll-timeout", "artifact-503"] as const) {
        const client = createTeamHubClient(
          {
            url: "https://teamhub.example",
            token: "th_agent_local_test",
            identityKey: "local-win-test",
          },
          {
            fetch: async (url) => {
              const target =
                typeof url === "string"
                  ? url
                  : url instanceof URL
                    ? url.href
                    : url.url;
              if (failureMode === "poll-timeout") {
                throw new DOMException("test", "TimeoutError");
              }
              if (target.endsWith(artifact)) {
                return new Response(null, { status: 503 });
              }
              return Response.json(completed);
            },
          },
        );
        const input = {
          provider: "local",
          type: "video",
          mode: "job",
          model,
          jobIds: [job],
          output: winOutput,
          _account: {
            connection_id: "local",
            app_key: "local",
            display_name: "Local Computer",
            identity_label: "local",
          },
          _bindings: [],
        };
        const runtime = new ConnectorRuntime(input, {
          client,
          cwd: "C:\\Users\\Administrator\\work",
          stateRoot: "C:\\Users\\Administrator\\state",
        });

        let caught: unknown;
        try {
          await localGeneration.execute(input, runtime);
        } catch (error) {
          caught = error;
        }
        expect(caught, failureMode).toBeInstanceOf(CliError);
        if (!(caught instanceof CliError)) {
          throw new Error(`Expected CliError for ${failureMode}`);
        }
        const expectedNext = `${resume} --output ${expectedQuotedOutput}`;
        const formatted = commandErrors.formatCommandError(caught, {
          command: "video-gen",
        });
        expect(formatted.details, failureMode).toMatchObject({
          request_id: job,
          next_command: expectedNext,
        });
        expect(formatted.suggested_command, failureMode).toBe(expectedNext);
        expect(
          commandErrors.renderCommandError(formatted),
          failureMode,
        ).toContain(`Next: ${expectedNext}`);
      }
    },
  );

  it.each([
    "C:\\Users\\a&calc\\snow.mp4",
    "C:\\Users\\%TEMP%\\snow.mp4",
    "C:\\Users\\a'b\\snow.mp4",
    'C:\\Users\\a"b\\snow.mp4',
    "C:\\Users\\a!var!\\snow.mp4",
    "C:\\Users\\a;id\\snow.mp4",
    "C:\\Users\\a~b\\snow.mp4",
    "~/secret.mp4",
    "~root/secret.mp4",
    "C:\\Users\\out\\",
    // UNC, Windows device, and root-relative paths (#3256)
    "\\\\fileserver\\share\\snow.mp4",
    "\\\\attacker\\share\\snow.mp4",
    "//attacker/share/snow.mp4",
    "\\\\?\\C:\\Users\\a\\snow.mp4",
    "\\\\.\\NUL",
    "\\Windows\\system32\\out.mp4",
    // PowerShell Unicode smart-quote breakout paths (#3256)
    "C:\\Users\\alice\u2019 --force \u2018tail.mp4",
    "C:\\Users\\alice\u201d --force \u201ctail.mp4",
    // NTFS ADS and drive-relative colon paths (#3256 / #3317)
    "C:\\Users\\alice\\snow.mp4:evil.exe",
    "C:\\Users\\alice\\notes.txt:evil.exe",
    "C:\\Users\\Alice Smith\\notes.txt:evil.exe",
    "C:\\Users\\alice\\snow.mp4:Zone.Identifier",
    "C:relative.mp4",
    "a.txt:evil.exe",
    // cmd.exe UNC smuggling, double-quote breakout, and consecutive \\ (#3317)
    "C:\\a --output \\\\attacker\\share\\pwn.mp4 x",
    'C:\\Users\\Alice Smith\\a" --force "b.mp4',
    "C:\\Users\\Alice Smith\\a'b\\snow.mp4",
    "C:\\Users\\Alice Smith\\out\\",
    "C:\\Users\\a\\\\b\\snow.mp4",
    `C:\\Users\\Administrator\\AppData\\Local\\Temp\\${"a".repeat(450)}\\snow.mp4`,
  ])(
    "drops malicious or overlong Windows output %s while preserving the safe job-only resume command",
    async (badWinOutput) => {
      const client = createTeamHubClient(
        {
          url: "https://teamhub.example",
          token: "th_agent_local_test",
          identityKey: "local-win-test",
        },
        {
          fetch: async () => {
            throw new DOMException("test", "TimeoutError");
          },
        },
      );
      const input = {
        provider: "local",
        type: "video",
        mode: "job",
        model,
        jobIds: [job],
        output: badWinOutput,
        _account: {
          connection_id: "local",
          app_key: "local",
          display_name: "Local Computer",
          identity_label: "local",
        },
        _bindings: [],
      };
      const runtime = new ConnectorRuntime(input, {
        client,
        cwd: "C:\\Users\\Administrator\\work",
        stateRoot: "C:\\Users\\Administrator\\state",
      });

      let caught: unknown;
      try {
        await localGeneration.execute(input, runtime);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CliError);
      if (!(caught instanceof CliError)) {
        throw new Error(`Expected CliError for ${badWinOutput}`);
      }
      const formatted = commandErrors.formatCommandError(caught, {
        command: "video-gen",
      });
      expect(formatted.details).toMatchObject({
        request_id: job,
        next_command: resume,
      });
      expect(formatted.suggested_command).toBe(resume);
      expect(commandErrors.renderCommandError(formatted)).not.toContain(
        "--output",
      );
    },
  );

  it("keeps a local --output conflict intact after the artifact arrives", async () => {
    const f = await createLocalMediaFixture(async (url) => {
      if (!url.endsWith(artifact)) return Response.json(completed);
      await writeFile(path.join(f.cwd, "taken.mp4"), "original");
      return new Response("video");
    });
    const failed = await f.run([...submit, "--output", "taken.mp4"]);
    expect(failed.error.error.code).toBe("invalid_input");
    expect(failed.rawStderr).toContain("already exists");
    expect(failed.rawStderr).not.toContain("--job");
    expect(await readFile(path.join(f.cwd, "taken.mp4"), "utf8")).toBe(
      "original",
    );
  });

  it("uses the current account for each poll and does not turn a denial into a pending job", async () => {
    const f = await createLocalMediaFixture((url, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      if (
        url.endsWith("/videos/generations") &&
        auth === "Bearer th_agent_local_test"
      )
        return Response.json({ request_id: job, model, status: "queued" });
      expect(auth).toBe("Bearer th_agent_other");
      expect(url.endsWith(`/jobs/${job}`)).toBe(true);
      return Response.json(
        { error: { code: "not_found", message: "private job status" } },
        { status: 404 },
      );
    });
    expect((await f.run(submit)).result.requestId).toBe(job);
    f.switchAccount("th_agent_other");
    const denied = await f.run(poll);
    expect(denied.error.error.code).toBe("not_found");
    expect(denied.rawStderr).not.toMatch(
      /private job status|queued|pending|--job/u,
    );
    expect(denied.rawStdout).toBe("");
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not replay a generation POST even on an upgrade fence", async () => {
    const f = await createLocalMediaFixture(() =>
      Response.json({ error: { code: "service_upgrading" } }, { status: 503 }),
    );
    const rejected = await f.run(submit);
    expect(rejected.error.error.code).toBe("service_upgrading");
    expect(f.fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects 14B OOM video models and --file inputs before calling network", async () => {
    const f = await createLocalMediaFixture(() => {
      throw new Error("should fail validation before network call");
    });
    await writeFile(path.join(f.cwd, "ref.png"), pngBytes);

    const heavy = await f.run([
      "video-gen",
      "--provider",
      "local",
      "--model",
      "wan2.1-t2v-14b",
      "--prompt",
      "snowstorm",
    ]);
    expect(heavy.code).not.toBe(0);
    expect(heavy.error.error.message).toContain("wan2.1-t2v-1.3b");

    const withFile = await f.run([
      "video-gen",
      "--provider",
      "local",
      "--model",
      "wan2.1-t2v-1.3b",
      "--prompt",
      "snowstorm",
      "--file",
      "start_image=ref.png",
    ]);
    expect(withFile.code).not.toBe(0);
    expect(withFile.error.error.message).toContain("--file");
  });
});
