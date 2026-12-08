// Regression commits: 37f8fb5b4, c0a9f9332
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  PHASE3_THRESHOLDS,
  parseArgs,
  runBenchmark,
} from "./bench-local-pi-omlx.mjs";
import { createRuntimeArchive } from "./prepare-native-postgres.mjs";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix = "linger-scripts-pbt-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const safeNameArb = fc
  .string({
    unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
    minLength: 2,
    maxLength: 8,
  })
  .map((s) => `f${s}`);

describe("scripts/prepare-native-postgres.mjs archive AppleDouble stripping invariants (37f8fb5b4)", () => {
  it("packs all non-AppleDouble files and dereferenced symlinks while omitting every ._<non-empty> entry", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(safeNameArb, { minLength: 1, maxLength: 4 }),
        fc.uniqueArray(
          safeNameArb.map((s) => `._${s}`),
          { minLength: 1, maxLength: 4 },
        ),
        fc.boolean(),
        async (regularNames, appleDoubleNames, includeSymlink) => {
          const work = await makeTempDir("linger-pg-arc-");
          const prefix = path.join(work, "prefix");
          const archive = path.join(work, "postgres.tar.gz");
          await mkdir(path.join(prefix, "share", "extension"), {
            recursive: true,
          });
          await mkdir(path.join(prefix, "lib"), { recursive: true });

          // Non-AppleDouble dotfiles that must survive.
          await writeFile(path.join(prefix, "share", ".keep"), "keep");
          await writeFile(path.join(prefix, "share", "._"), "bare-dot-under");

          const expectedBasenames = new Set<string>([".keep", "._"]);

          for (const [idx, name] of regularNames.entries()) {
            const target =
              idx % 2 === 0
                ? path.join(prefix, "share", "extension", `${name}.control`)
                : path.join(prefix, "lib", `${name}.dylib`);
            await writeFile(target, `content-${name}`);
            expectedBasenames.add(path.basename(target));
          }

          if (includeSymlink) {
            const realLib = path.join(prefix, "lib", "libpq.5.dylib");
            const linkLib = path.join(prefix, "lib", "libpq.dylib");
            await writeFile(realLib, "libpq-bytes");
            await symlink("libpq.5.dylib", linkLib);
            expectedBasenames.add("libpq.5.dylib");
            expectedBasenames.add("libpq.dylib");
          }

          // AppleDouble files at root, lib, and extension depths must all be stripped.
          for (const [idx, adName] of appleDoubleNames.entries()) {
            const dir =
              idx % 3 === 0
                ? prefix
                : idx % 3 === 1
                  ? path.join(prefix, "lib")
                  : path.join(prefix, "share", "extension");
            await writeFile(
              path.join(dir, adName),
              "appledouble-resource-fork",
            );
          }

          await createRuntimeArchive(prefix, archive);

          const listing = execFileSync("tar", ["-tzf", archive], {
            encoding: "utf8",
          })
            .trim()
            .split(/\r?\n/)
            .filter(Boolean);

          const archivedBasenames = new Set<string>();
          for (const entry of listing) {
            const normalized = entry.replace(/\/+$/, "");
            const base = path.posix.basename(normalized);
            // Zero AppleDouble entries (basename starting with ._ and length > 2).
            expect(base.startsWith("._") && base.length > 2).toBe(false);
            archivedBasenames.add(base);
          }

          for (const expected of expectedBasenames) {
            expect(archivedBasenames.has(expected)).toBe(true);
          }
        },
      ),
      { numRuns: 12 },
    );
  });
});

interface MockOmlxState {
  cacheEfficiency: unknown;
  customKernels: unknown;
  modelsStatus: unknown;
  pressureBytes?: number;
}

describe("scripts/bench-local-pi-omlx.mjs telemetry normalization and 24GB memory safety gate (c0a9f9332)", () => {
  it("normalizes cacheEfficiency into [0,1], tolerates arbitrary custom_kernels JSON, sums only positive loaded model sizes, and enforces strict fail-closed 24GB memory safety", async () => {
    const GIB = 1024 ** 3;
    let state: MockOmlxState = {
      cacheEfficiency: 0.9,
      customKernels: true,
      modelsStatus: { models: [] },
    };

    const server = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && reqUrl.pathname === "/health") {
        sendJson(200, { status: "ok" });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/status") {
        sendJson(200, {
          models_loaded: 1,
          custom_kernels: state.customKernels,
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/models") {
        sendJson(200, {
          object: "list",
          data: [{ id: "Qwen3.5-9B-MLX-4bit", model_type: "vlm" }],
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/v1/models/status") {
        sendJson(200, state.modelsStatus);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/admin/api/stats") {
        sendJson(200, {
          cache_efficiency: state.cacheEfficiency,
          avg_prefill_tps: 1000,
          avg_generation_tps: 30,
          loaded_models: 1,
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/admin/api/activity") {
        sendJson(200, {
          active_models: {
            models: [{ id: "Qwen3.5-9B-MLX-4bit", active_requests: 0 }],
            total_active_requests: 0,
            total_waiting_requests: 0,
            ...(state.pressureBytes !== undefined
              ? {
                  memory_pressure: {
                    current_bytes: state.pressureBytes,
                    pressure_level: "ok",
                  },
                }
              : {}),
          },
        });
        return;
      }

      let rawBody = "";
      for await (const chunk of req) rawBody += chunk;
      const payload = rawBody.trim()
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : {};

      if (req.method === "POST" && reqUrl.pathname === "/v1/chat/completions") {
        const tools = Array.isArray(payload.tools) ? payload.tools : [];
        if (tools.length > 0) {
          sendJson(200, {
            id: "cmpl-tool",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "read",
                        arguments: JSON.stringify({
                          path: "README.md",
                          offset: 0,
                          limit: 10,
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          });
          return;
        }
        sendJson(200, {
          id: "cmpl-ok",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "ok" },
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 20,
            prompt_tokens_details: { cached_tokens: 950 },
            time_to_first_token: 0.1,
            generation_tokens_per_second: 30,
            prompt_tokens_per_second: 1000,
          },
        });
        return;
      }
      sendJson(404, { error: "not found" });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const opts = parseArgs([
        "--endpoint",
        baseUrl,
        "--model",
        "Qwen3.5-9B-MLX-4bit",
        "--turns",
        "1",
      ]);

      const customKernelsArb = fc.oneof(
        fc.constant(null),
        fc.boolean(),
        fc.array(fc.constantFrom("", "  ", "flash_attn", true, false), {
          maxLength: 3,
        }),
        fc.record({
          enabled: fc.boolean(),
        }),
        fc.record({
          nested: fc.record({ available: fc.boolean() }),
        }),
        fc.constant({}),
        fc.constant(42),
      );

      const cacheEffArb = fc.oneof(
        fc.double({ min: -50, max: 200, noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(0, 0.5, 1, 85, 100, 150, -1, null, "bad"),
      );

      const modelEntryArb = fc.record({
        loadedFlag: fc.constantFrom<"loaded" | "is_loaded" | "state" | "off">(
          "loaded",
          "is_loaded",
          "state",
          "off",
        ),
        gib: fc.oneof(
          fc.constantFrom(-2, 0, 2, 6, 12, 18),
          fc.integer({ min: 1, max: 10 }),
        ),
      });

      await fc.assert(
        fc.asyncProperty(
          cacheEffArb,
          customKernelsArb,
          fc.array(modelEntryArb, { minLength: 0, maxLength: 4 }),
          fc.integer({ min: 0, max: 5 }),
          fc.integer({ min: 0, max: 3 }),
          async (
            cacheEfficiency,
            customKernels,
            modelEntries,
            swapBefore,
            swapDelta,
          ) => {
            let expectedLoadedBytes = 0;
            const statusModels = modelEntries.map((entry, idx) => {
              const bytes = Math.round(entry.gib * GIB);
              const isLoaded = entry.loadedFlag !== "off";
              if (isLoaded && bytes > 0) expectedLoadedBytes += bytes;
              return {
                id: `m-${idx}`,
                ...(entry.loadedFlag === "loaded"
                  ? { loaded: true }
                  : entry.loadedFlag === "is_loaded"
                    ? { is_loaded: true }
                    : entry.loadedFlag === "state"
                      ? { state: "loaded" }
                      : { loaded: false }),
                actual_size: bytes,
              };
            });

            state = {
              cacheEfficiency,
              customKernels,
              modelsStatus: { models: statusModels },
            };

            let vmCall = 0;
            const { report } = await runBenchmark(opts, {
              sampleVmStat: () => {
                vmCall += 1;
                return {
                  swapouts: vmCall === 1 ? swapBefore : swapBefore + swapDelta,
                  pageouts: 0,
                  compressedPages: 0,
                };
              },
              sampleProcessRssBytes: () => 0,
            });

            // 1) normalizeUnitRatio invariant: cacheEfficiency is always finite in [0, 1].
            const eff = report.metrics.omlxTelemetry.stats?.cacheEfficiency;
            expect(typeof eff).toBe("number");
            expect(Number.isFinite(eff)).toBe(true);
            expect(eff).toBeGreaterThanOrEqual(0);
            expect(eff).toBeLessThanOrEqual(1);

            // 2) extractModelsStatusMemory & live memorySafety gate invariants.
            const mem = report.metrics.memorySafety;
            if (expectedLoadedBytes === 0) {
              // Live mode must NEVER fall back to Node RSS when all memory signals are absent.
              expect(mem.activePeakGiB).toBeNull();
              expect(mem.activePeakSource).toBe("unavailable");
              expect(mem.passed).toBe(false);
              expect(report.gates.memorySafety).toBe(false);
            } else {
              const expectedGiB =
                Math.round((expectedLoadedBytes / GIB) * 100) / 100;
              expect(mem.activePeakGiB).toBe(expectedGiB);
              expect(mem.activePeakSource).toBe("models_status_actual_size");
              const shouldPass =
                expectedGiB <= PHASE3_THRESHOLDS.maxActivePeakGiB &&
                swapDelta === 0;
              expect(mem.passed).toBe(shouldPass);
              expect(report.gates.memorySafety).toBe(shouldPass);
            }
            expect(mem.swapoutsDelta).toBe(swapDelta);
          },
        ),
        { numRuns: 14 },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
