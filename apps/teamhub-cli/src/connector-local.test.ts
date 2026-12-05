import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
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

  const run = async (args: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli([...args, "--json"], {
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
      result: out.trim() ? JSON.parse(out) : undefined,
      error: err.trim() ? JSON.parse(err) : undefined,
      rawStdout: out,
      rawStderr: err,
    };
  };

  await import("node:fs/promises").then(({ mkdir }) =>
    mkdir(cwd, { recursive: true }),
  );
  return { cwd, seenUrls, fetcher, run };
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
    const f = await createLocalMediaFixture((url, init) => {
      if (
        url.endsWith("/api/agent/v1/computer/local-media/videos/generations")
      ) {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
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
