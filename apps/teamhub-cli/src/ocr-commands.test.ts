import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

async function createOcrFixture(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "linger-ocr-cli-"));
  roots.push(root);
  const cwd = path.join(root, "work");
  await mkdir(cwd, { recursive: true });
  const cliEnv = writeCliConfig(path.join(root, "cli"), {
    url: "https://teamhub.example",
    token: "th_agent_ocr_test",
  });
  const fetcher = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      return handler(url, init);
    },
  );
  const run = async (args: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(args, {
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
    return {
      code,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
    };
  };
  return { cwd, fetcher, run };
}

describe("teamhub ocr", () => {
  it("uploads a valid local image to /api/agent/v1/computer/local-ocr and returns structured output", async () => {
    let seenUrl = "";
    let seenModel: unknown = null;
    let seenMime: unknown = null;

    const f = await createOcrFixture((url, init) => {
      seenUrl = url;
      if (init?.body instanceof FormData) {
        seenModel = init.body.get("model");
        seenMime = init.body.get("mime_type");
      }
      return new Response(
        JSON.stringify({
          text: "LingerX OCR 2026",
          lines: [
            {
              text: "LingerX OCR 2026",
              confidence: 0.995,
              box: [
                [10, 12],
                [210, 12],
                [210, 40],
                [10, 40],
              ],
            },
          ],
          latency_ms: 142.3,
          provider: "CoreMLExecutionProvider",
          model: "pp-ocrv6-medium",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const imagePath = path.join(f.cwd, "sample.png");
    await writeFile(imagePath, pngBytes);

    const jsonRes = await f.run([
      "ocr",
      "sample.png",
      "--model",
      "pp-ocrv6-medium",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    expect(seenUrl).toBe(
      "https://teamhub.example/api/agent/v1/computer/local-ocr",
    );
    expect(seenModel).toBe("pp-ocrv6-medium");
    expect(seenMime).toBe("image/png");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.text).toBe("LingerX OCR 2026");
    expect(parsed.provider).toBe("CoreMLExecutionProvider");
    expect(parsed.lines).toHaveLength(1);

    const textRes = await f.run(["ocr", "sample.png"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("LingerX OCR 2026");
    expect(textRes.stdout).toContain("CoreMLExecutionProvider");
  });

  it("rejects non-image files and symlinks before contacting TeamHub", async () => {
    const f = await createOcrFixture(() => {
      throw new Error("should not call fetch");
    });
    const textPath = path.join(f.cwd, "notes.txt");
    await writeFile(textPath, "hello world");
    const badRes = await f.run(["ocr", "notes.txt", "--json"]);
    expect(badRes.code).not.toBe(0);
    expect(f.fetcher).not.toHaveBeenCalled();

    const realImage = path.join(f.cwd, "real.png");
    const linkImage = path.join(f.cwd, "link.png");
    await writeFile(realImage, pngBytes);
    await symlink(realImage, linkImage);
    const symRes = await f.run(["ocr", "link.png", "--json"]);
    expect(symRes.code).not.toBe(0);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});
