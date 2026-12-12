// Regression commits: 0a7d404d0, c0a9f9332, ff9acb78f, 9882d7406, 8601eff0e, 87bc233a7, 6ea5049d3
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractByokStderrFailure,
  lastJsonObject,
  LOCALMODELS_STATE_OWNER_UNSAFE,
} from "./byok-source.js";
import {
  createJsonlLineBuffer,
  parseLastJsonObject,
  SETUP_INSPECT_SCHEMA,
} from "./daemon-setup.js";
import {
  extractLocalmodelsStderrFailure,
  formatFailureLine,
  isRuntimeStateOwnerMessage,
  redactLocalmodelsOutput,
  sliceSafeStderrHead,
  sliceSafeStderrTail,
} from "./localmodels-failure.js";
import { localmodelsStateDirectory } from "./localmodels-tool.js";
import { readModelSourceRuntimeHints } from "./managed-runtimes.js";
import { prepareNativeDependencies } from "./native-dependencies.js";
import {
  resolveMemoryLocalOMLXDescriptorFile,
  resolveTeamhubLocalMediaGatewayFile,
} from "./native-source.js";
import { redact } from "./redaction.js";
import { checkSetupModel } from "./setup-models.js";
import { inspectSetup } from "./setup-plan.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix = "linger-red-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function assertNoBoundarySplitSurrogate(value: string): void {
  if (value.length === 0) return;
  expect(isLowSurrogate(value.charCodeAt(0))).toBe(false);
  expect(isHighSurrogate(value.charCodeAt(value.length - 1))).toBe(false);
}

const astralUnitArb = fc.constantFrom(
  "a",
  "Z",
  "0",
  " ",
  "\n",
  "\r\n",
  "-",
  ".",
  "\u{1F680}",
  "\u{1F525}",
  "\u4E2D",
);

const unicodeTextArb = fc
  .array(astralUnitArb, { minLength: 0, maxLength: 120 })
  .map((parts) => parts.join(""));

const tokenSafeArb = fc
  .string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-".split(
        "",
      ),
    ),
    minLength: 16,
    maxLength: 28,
  })
  .map((s) => `sec${s}`);

describe("safe stderr head/tail slicing invariants (0a7d404d0)", () => {
  it("never exceeds maxChars, never splits UTF-16 surrogates, and drops secrets straddling cut boundaries", () => {
    fc.assert(
      fc.property(
        unicodeTextArb,
        fc.integer({ min: 1, max: 96 }),
        (text, maxChars) => {
          const head = sliceSafeStderrHead(text, maxChars);
          const tail = sliceSafeStderrTail(text, maxChars);
          expect(head.length).toBeLessThanOrEqual(maxChars);
          expect(tail.length).toBeLessThanOrEqual(maxChars);
          assertNoBoundarySplitSurrogate(head);
          assertNoBoundarySplitSurrogate(tail);
        },
      ),
      { numRuns: 100 },
    );

    // Boundary-straddling secret test for both multi-line and single-line streams.
    fc.assert(
      fc.property(
        tokenSafeArb,
        fc.integer({ min: 4, max: 20 }),
        fc.boolean(),
        (secret, cutIntoSecret, multiLine) => {
          const fullSecret = `sk-${secret}`;
          const safeCut = Math.min(cutIntoSecret, fullSecret.length - 2);

          // Head cut right inside fullSecret after a valid preceding line/token.
          const sep = multiLine ? "\n" : " ";
          const headPrefix = `diagnostic line ok${sep}`;
          const headInput = `${headPrefix}${fullSecret}${sep}later line`;
          const headLimit = headPrefix.length + safeCut;
          const headOut = sliceSafeStderrHead(headInput, headLimit);
          expect(headOut.length).toBeLessThanOrEqual(headLimit);
          // The entire bisected secret must be dropped, leaving only the intact prefix.
          expect(headOut).toBe("diagnostic line ok");

          // Tail cut right inside fullSecret before a valid trailing line/token.
          const tailSuffix = `${sep}final diagnostic line`;
          const tailInput = `early line${sep}${fullSecret}${tailSuffix}`;
          const tailLimit = fullSecret.length - safeCut + tailSuffix.length;
          const tailOut = sliceSafeStderrTail(tailInput, tailLimit);
          expect(tailOut.length).toBeLessThanOrEqual(tailLimit);
          // The entire bisected secret must be dropped, leaving only the intact suffix.
          expect(tailOut).toBe("final diagnostic line");
        },
      ),
      {
        numRuns: 60,
        // Pin the CI counterexample where a 2-char secret suffix ("fi")
        // collided with "final diagnostic line" under a substring assertion.
        examples: [["secaaaaaaaaaaaaaafi", 20, false]],
      },
    );
  });
});

describe("linear-time credential redaction & stderr owner window extraction (0a7d404d0)", () => {
  it("redact removes injected secrets across forms, is idempotent, preserves English prose, and runs in bounded linear time", () => {
    const proseSamples = [
      "Basic authentication failed due to missing header",
      "ApiKey is required for remote endpoints",
      "Basic HTTP check passed cleanly",
    ];
    for (const prose of proseSamples) {
      expect(redact(prose)).toBe(prose);
    }

    fc.assert(
      fc.property(
        tokenSafeArb,
        fc.constantFrom<
          "env" | "cli_flag" | "bearer" | "apikey" | "basic" | "url_cred"
        >("env", "cli_flag", "bearer", "apikey", "basic", "url_cred"),
        (secret, form) => {
          const base64Secret = Buffer.from(`user:${secret}`, "utf8").toString(
            "base64",
          );
          const input =
            form === "env"
              ? `OPENAI_API_KEY=${secret} ok`
              : form === "cli_flag"
                ? `cmd --api-key=${secret} --verbose`
                : form === "bearer"
                  ? `Authorization: Bearer ${secret}`
                  : form === "apikey"
                    ? `Header ApiKey ${secret} rejected`
                    : form === "basic"
                      ? `Header Basic ${base64Secret} failed`
                      : `https://alice:${secret}@api.example.com/v1`;
          const expectedStripped = form === "basic" ? base64Secret : secret;
          const once = redact(input);
          const twice = redact(once);
          expect(once).not.toContain(expectedStripped);
          expect(once).toContain("[REDACTED]");
          expect(twice).toBe(once);
        },
      ),
      { numRuns: 80 },
    );

    // Linear-time bound on long hyphen/dot/base64 payloads (no catastrophic backtracking).
    const start = performance.now();
    const evil = `${"a-".repeat(12_000)} ${"b.".repeat(12_000)} Basic ${"A".repeat(10_000)}!`;
    const redactedEvil = redact(evil);
    expect(performance.now() - start).toBeLessThan(500);
    expect(redact(redactedEvil)).toBe(redactedEvil);
  });

  it("redactLocalmodelsOutput strips VT/control bytes and URL/key secrets idempotently, and formatFailureLine caps without split surrogates", () => {
    fc.assert(
      fc.property(
        tokenSafeArb,
        fc.constantFrom(
          "\u001b[31m",
          "\u001b[0m",
          "\u0007",
          "\u007f",
          "\u0085",
        ),
        fc.integer({ min: 8, max: 120 }),
        (secret, ctrl, limit) => {
          const raw = `${ctrl}https://cdn.example.com/model.gguf?sig=${secret}&token=${secret} sk-${secret} ghp_${secret} \u{1F680}${secret}`;
          const once = redactLocalmodelsOutput(raw);
          const twice = redactLocalmodelsOutput(once);
          expect(once).toBe(twice);
          expect(once).not.toContain(`sig=${secret}`);
          expect(once).not.toContain(`sk-${secret}`);
          expect(once).not.toContain(`ghp_${secret}`);
          const hasForbiddenControl = Array.from(once).some((ch) => {
            const c = ch.charCodeAt(0);
            return (
              (c >= 0x00 && c <= 0x08) ||
              c === 0x0b ||
              c === 0x0c ||
              (c >= 0x0e && c <= 0x1f) ||
              (c >= 0x7f && c <= 0x9f)
            );
          });
          expect(hasForbiddenControl).toBe(false);

          const formatted = formatFailureLine(raw, limit);
          if (formatted !== undefined) {
            expect(formatted.length).toBeLessThanOrEqual(limit);
            assertNoBoundarySplitSurrogate(formatted);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("extractLocalmodelsStderrFailure surfaces embedded runtime-state owner refusals in >32 KiB logs and honors requireErrorSignal", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 17_000, max: 20_000 }),
        fc.integer({ min: 17_000, max: 20_000 }),
        fc.constantFrom(
          "Refusing to access runtime state owned by a foreign owner (Administrators).",
          "Error: unreadable owner on runtime state directory.",
        ),
        (prefixLen, suffixLen, ownerLine) => {
          const noiseLine = '{"kind":"progress","step":"boot","detail":"ok"}\n';
          const prefix = noiseLine.repeat(
            Math.ceil(prefixLen / noiseLine.length),
          );
          const suffix = noiseLine.repeat(
            Math.ceil(suffixLen / noiseLine.length),
          );
          const giantStderr = `${prefix}${ownerLine}\n${suffix}`;
          expect(giantStderr.length).toBeGreaterThan(32_768);

          const diag = extractLocalmodelsStderrFailure(giantStderr, {
            requireErrorSignal: true,
          });
          expect(diag).toBeDefined();
          expect(isRuntimeStateOwnerMessage(diag!.message)).toBe(true);
        },
      ),
      { numRuns: 15 },
    );

    // Benign status-only output with requireErrorSignal: true returns undefined.
    fc.assert(
      fc.property(
        fc.constantFrom(
          "starting up\nloading catalog\nready\n",
          '{"kind":"progress","pct":50}\nINFO: server listening\n',
        ),
        (benign) => {
          expect(
            extractLocalmodelsStderrFailure(benign, {
              requireErrorSignal: true,
            }),
          ).toBeUndefined();
        },
      ),
      { numRuns: 6 },
    );
  });
});

describe("BYOK stderr secret scrubbing and JSON object extraction (0a7d404d0)", () => {
  it("never leaks raw, JSON-escaped, or URL-encoded apiKey and attaches non-duplicated owner guidance", () => {
    const specialApiKeyArb = fc
      .string({
        unit: fc.constantFrom(...'abcdefXYZ012345"\\&%=/+?'.split("")),
        minLength: 8,
        maxLength: 24,
      })
      .map((s) => `key"${s}`);

    fc.assert(
      fc.property(
        specialApiKeyArb,
        fc.boolean(),
        fc.boolean(),
        (apiKey, isOwnerFailure, alreadyHasGuidance) => {
          const jsonEscaped = JSON.stringify(apiKey).slice(1, -1);
          const urlEncoded = encodeURIComponent(apiKey);
          const baseMsg = isOwnerFailure
            ? alreadyHasGuidance
              ? `runtime state has foreign owner (${apiKey}). Reset ownership of Linger's local runtime state folder.`
              : `Refusing to read runtime state with foreign owner; raw=${apiKey} url=${urlEncoded}`
            : `Error: upstream request failed for key=${apiKey} esc=${jsonEscaped} enc=${urlEncoded}`;
          const stderr = JSON.stringify({
            ok: false,
            message: baseMsg,
          });

          const diag = extractByokStderrFailure(stderr, apiKey);
          expect(diag).toBeDefined();
          expect(diag!.message).not.toContain(apiKey);
          expect(diag!.message).not.toContain(jsonEscaped);
          expect(diag!.message).not.toContain(urlEncoded);

          if (isOwnerFailure) {
            expect(diag!.code).toBe(LOCALMODELS_STATE_OWNER_UNSAFE);
            // Guidance sentence must appear at most once (never duplicated).
            const matches = diag!.message.match(/reset ownership/gi) ?? [];
            expect(matches.length).toBe(1);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("lastJsonObject extracts the last valid top-level JSON object across mixed JSONL/pretty JSON and malformed braces without throwing", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.integer({ min: 1, max: 1000 }),
            text: fc.constantFrom("ok", "with { brace }", 'quote "x"'),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        fc.constantFrom("", "trailing noise", "{ broken { brace", "}} random"),
        fc.boolean(),
        (objs, trailingNoise, prettyLast) => {
          const chunks = objs.map((obj, idx) =>
            prettyLast && idx === objs.length - 1
              ? JSON.stringify(obj, null, 2)
              : JSON.stringify(obj),
          );
          const combined = `banner {unclosed\n${chunks.join("\nnoise\n")}\n${trailingNoise}`;
          const last = lastJsonObject(combined);
          expect(last).toEqual(objs[objs.length - 1]);
        },
      ),
      { numRuns: 60 },
    );

    // Arbitrary malformed brace soup must never throw.
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom("{", "}", '"', "\\", ":", ",", "a", "1", "\n"),
          minLength: 0,
          maxLength: 80,
        }),
        (garbage) => {
          const res = lastJsonObject(garbage);
          expect(
            res === undefined ||
              (typeof res === "object" && res !== null && !Array.isArray(res)),
          ).toBe(true);
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("oMLX descriptor env path resolution (c0a9f9332)", () => {
  it("returns undefined on non-blank override or blank daemonStateDirectory, and canonical absolute path otherwise", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            fc.constant(""),
            fc.constant("   \t "),
            fc
              .string({
                unit: fc.constantFrom(..."abcdef012345/_-".split("")),
                minLength: 2,
                maxLength: 20,
              })
              .map((s) => `/tmp/linger-${s}`),
          ),
          { nil: undefined },
        ),
        fc.option(fc.constantFrom("", "   ", "/custom/omlx.json"), {
          nil: undefined,
        }),
        (stateDir, envOverride) => {
          const env: NodeJS.ProcessEnv =
            envOverride !== undefined
              ? { MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: envOverride }
              : {};
          const resolved = resolveMemoryLocalOMLXDescriptorFile(stateDir, env);
          if (envOverride?.trim() || !stateDir?.trim()) {
            expect(resolved).toBeUndefined();
          } else {
            expect(resolved).toBeDefined();
            expect(path.isAbsolute(resolved!)).toBe(true);
            const expectedSuffix = path.join(
              "local-models",
              "omlx-runtime.json",
            );
            expect(resolved!.endsWith(expectedSuffix)).toBe(true);
            expect(resolved).toBe(
              path.join(path.resolve(stateDir.trim()), expectedSuffix),
            );
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("native environment case-insensitive key scrubbing (9882d7406)", () => {
  const SCRUBBED_KEYS = [
    "PATH",
    "GOROOT",
    "GOTOOLCHAIN",
    "GOPATH",
    "GOCACHE",
    "GOMODCACHE",
    "GOBIN",
    "CGO_ENABLED",
    "PNPM_HOME",
    "NPM_CONFIG_CACHE",
    "NPM_CONFIG_USERCONFIG",
    "NPM_CONFIG_GLOBALCONFIG",
    "NPM_CONFIG_REGISTRY",
    "PNPM_CONFIG_REGISTRY",
  ] as const;

  function buildMinimalTar(
    entries: { name: string; content: string; mode: number }[],
  ): Buffer {
    const blocks: Buffer[] = [];
    for (const entry of entries) {
      const body = Buffer.from(entry.content, "utf8");
      const header = Buffer.alloc(512, 0);
      header.write(entry.name, 0, 100, "utf8");
      header.write(
        `${entry.mode.toString(8).padStart(7, "0")}\0`,
        100,
        8,
        "ascii",
      );
      header.write("0000000\0", 108, 8, "ascii");
      header.write("0000000\0", 116, 8, "ascii");
      header.write(
        `${body.length.toString(8).padStart(11, "0")}\0`,
        124,
        12,
        "ascii",
      );
      header.write("00000000000\0", 136, 12, "ascii");
      header.fill(0x20, 148, 156);
      header.write("0", 156, 1, "ascii");
      header.write("ustar\0", 257, 6, "ascii");
      header.write("00", 263, 2, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += header[i]!;
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      blocks.push(header);
      if (body.length > 0) {
        blocks.push(body);
        const rem = body.length % 512;
        if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
    blocks.push(Buffer.alloc(1024, 0));
    return Buffer.concat(blocks);
  }

  it("scrubs every mixed-case spelling of all 14 toolchain/package keys in offline mode while preserving unrelated host vars", async () => {
    const root = await makeTempDir("linger-env-scrub-");
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    await mkdir(path.join(repo, "apps/teamhub"), { recursive: true });
    await writeFile(
      path.join(repo, "package.json"),
      JSON.stringify({
        packageManager: "pnpm@11.7.0",
        engines: { node: ">=26.5.0 <27" },
      }),
    );
    await writeFile(
      path.join(repo, "apps/teamhub/go.mod"),
      "module example.com/teamhub\ngo 1.26.5\n",
    );

    const pgPrograms = [
      "postgres",
      "initdb",
      "pg_ctl",
      "pg_isready",
      "psql",
      "createdb",
    ];
    const pgTarGz = gzipSync(
      buildMinimalTar(
        pgPrograms.map((prog) => ({
          name: `bin/${prog}`,
          content: `#!/bin/sh\necho "postgres (PostgreSQL) 17.5"\n`,
          mode: 0o755,
        })),
      ),
    );
    const pgFile = path.join(root, "pg.tar.gz");
    await writeFile(pgFile, pgTarGz);
    const pgSha = createHash("sha256").update(pgTarGz).digest("hex");
    const target = `${process.platform}-${process.arch}`;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            keyIdx: fc.integer({ min: 0, max: SCRUBBED_KEYS.length - 1 }),
            casing: fc.constantFrom<"lower" | "mixed" | "upper">(
              "lower",
              "mixed",
              "upper",
            ),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.string({
          unit: fc.constantFrom(
            ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ012345".split(""),
          ),
          minLength: 4,
          maxLength: 12,
        }),
        async (injected, unrelatedSuffix) => {
          vi.unstubAllEnvs();
          vi.stubEnv(
            "LINGER_NATIVE_DEPENDENCIES_JSON",
            JSON.stringify([
              {
                target,
                file: pgFile,
                sha256: pgSha,
                bytes: pgTarGz.length,
                postgresVersion: "17.5",
                pgvectorVersion: "0.8.0",
              },
            ]),
          );
          const unrelatedKey = `LINGER_PBT_UNRELATED_${unrelatedSuffix}`;
          const unrelatedVal = `keep-${unrelatedSuffix}`;
          vi.stubEnv(unrelatedKey, unrelatedVal);

          for (const item of injected) {
            const canonical = SCRUBBED_KEYS[item.keyIdx]!;
            if (canonical === "PATH" && item.casing === "upper") continue;
            const spelled =
              item.casing === "lower"
                ? canonical.toLowerCase()
                : item.casing === "mixed"
                  ? canonical[0]! + canonical.slice(1).toLowerCase()
                  : canonical;
            vi.stubEnv(spelled, `/leaked/host/${spelled}`);
          }

          const res = await prepareNativeDependencies({
            repo,
            home,
            signal: new AbortController().signal,
            go: false,
            packages: false,
          });

          const scrubbedUpper = new Set<string>(SCRUBBED_KEYS);
          for (const envKey of Object.keys(res.env)) {
            const upper = envKey.toUpperCase();
            if (!scrubbedUpper.has(upper)) continue;
            // In offline mode (go: false, packages: false), ONLY canonical PATH and CGO_ENABLED remain.
            expect(envKey === "PATH" || envKey === "CGO_ENABLED").toBe(true);
          }
          expect(res.env.CGO_ENABLED).toBe("0");
          expect(res.env.PATH).toBeTypeOf("string");
          expect(res.env.PATH).not.toContain("/leaked/host/");
          expect(res.env[unrelatedKey]).toBe(unrelatedVal);
        },
      ),
      { numRuns: 6 },
    );
  });
});

describe("Setup inspect blocked-now model reporting and upgrade deduplication", () => {
  it("keeps blocked-now model names for free-memory copy, clears unavailable null-plan estimates, and never emits upgrade when ineligible or equal to active model", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"ready" | "blocked-now" | "unavailable">(
          "ready",
          "blocked-now",
          "unavailable",
        ),
        fc.constantFrom("qwen3-8b", "qwen3-14b", "llama3-8b"),
        fc.constantFrom("qwen3-8b", "qwen3-14b", "qwen3-32b"),
        fc.boolean(),
        async (state, planModelId, upgradeModelId, legacyCapacityMode) => {
          const root = await makeTempDir("linger-setup-");
          const isReady = state === "ready" && !legacyCapacityMode;
          const upstreamReport = {
            schema: "localmodels.setup-report/v1",
            facts: {
              platform: process.platform,
              arch: process.arch,
              ram: { total_bytes: 32 * 1024 ** 3 },
              disk: { free_bytes: 100 * 1024 ** 3 },
              gpus: [
                {
                  index: 0,
                  name: "Test GPU",
                  total_bytes: 16 * 1024 ** 3,
                  free_bytes: 8 * 1024 ** 3,
                },
              ],
            },
            stack: {
              available: state !== "unavailable",
              ...(legacyCapacityMode ? { basis: "capacity" } : { state }),
              memory: {
                ramAvailableBytes: 8 * 1024 ** 3,
                ramRequiredBytes: 12 * 1024 ** 3,
              },
              reasons:
                state === "blocked-now" || legacyCapacityMode
                  ? [
                      {
                        code: "free-memory-required",
                        message: "need more free ram",
                      },
                    ]
                  : [],
              plan:
                state === "unavailable"
                  ? null
                  : {
                      llm: {
                        model: { id: planModelId, quant: "Q4_K_M" },
                        placement: { gpus: [{ index: 0 }] },
                      },
                      budget: {
                        download_bytes: 4_000_000_000,
                        disk_needed_bytes: 5_000_000_000,
                        ram_needed_bytes: 6_000_000_000,
                      },
                    },
              upgrade: {
                plan: {
                  llm: {
                    model: { id: upgradeModelId },
                    placement: { gpus: [{ index: 0 }] },
                  },
                  budget: {
                    download_bytes: 9_000_000_000,
                    disk_needed_bytes: 10_000_000_000,
                    ram_needed_bytes: 12_000_000_000,
                  },
                },
                reasons: [
                  {
                    code: "free-memory-required",
                    message: "close apps to unlock larger model",
                  },
                ],
              },
            },
          };

          const inspectJson = JSON.stringify({
            schema: SETUP_INSPECT_SCHEMA,
            ok: true,
            report: upstreamReport,
          });

          const report = await inspectSetup({
            home: root,
            runDaemon: async () => ({
              code: 0,
              stdout: inspectJson,
              stderr: "",
            }),
            probeRuntimes: async () => [],
          });

          if (!isReady) {
            expect(report.localModels.eligible).toBe(false);
            expect(report.localModels.state).not.toBe("ready");
            expect(report.localModels.upgrade).toBeUndefined();
            if (state === "unavailable") {
              expect(report.localModels.estimate.model).toBe("");
              expect(report.localModels.estimate.downloadBytes).toBeNull();
              expect(report.localModels.estimate.diskBytes).toBeNull();
              expect(report.localModels.estimate.memoryBytes).toBeNull();
              expect(report.localModels.selectedGpuIndex).toBeNull();
            } else {
              expect(report.localModels.state).toBe("blocked-now");
              expect(report.localModels.estimate.model).toBe(planModelId);
              expect(report.localModels.selectedGpuIndex).toBe(0);
            }
          } else {
            expect(report.localModels.eligible).toBe(true);
            expect(report.localModels.state).toBe("ready");
            expect(report.localModels.estimate.model).toBe(planModelId);
            expect(report.localModels.selectedGpuIndex).toBe(0);
            if (upgradeModelId === planModelId) {
              expect(report.localModels.upgrade).toBeUndefined();
            } else {
              expect(report.localModels.upgrade?.estimate.model).toBe(
                upgradeModelId,
              );
            }
          }
        },
      ),
      { numRuns: 24 },
    );
  });
});

describe("daemon-setup JSONL line buffer, parseLastJsonObject, checkSetupModel, and managed-runtimes hints (87bc233a7, 6ea5049d3)", () => {
  it("createJsonlLineBuffer ignores stderr, drops oversized lines, and reconstructs valid lines across arbitrary chunk splits", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            valid: fc.boolean(),
            bodyLen: fc.integer({ min: 1, max: 30 }),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        fc.integer({ min: 1, max: 9 }),
        fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
          minLength: 0,
          maxLength: 6,
        }),
        (lineSpecs, chunkSize, stderrNoise) => {
          const maxLineLength = 24;
          const expectedLines: string[] = [];
          const fullStdoutParts: string[] = [];

          lineSpecs.forEach((spec, idx) => {
            const line = spec.valid
              ? `{"i":${idx},"v":"${"a".repeat(Math.min(spec.bodyLen, 8))}"}`
              : "x".repeat(maxLineLength + spec.bodyLen);
            if (line.length <= maxLineLength) {
              expectedLines.push(line);
            }
            fullStdoutParts.push(`${line}\n`);
          });

          const fullStdout = fullStdoutParts.join("");
          const received: string[] = [];
          const buf = createJsonlLineBuffer(
            (line) => received.push(line),
            maxLineLength,
          );

          let stderrIdx = 0;
          for (let pos = 0; pos < fullStdout.length; pos += chunkSize) {
            if (stderrIdx < stderrNoise.length) {
              buf.push(`${stderrNoise[stderrIdx++]!}\n`, "stderr");
            }
            buf.push(fullStdout.slice(pos, pos + chunkSize), "stdout");
          }
          buf.flush();

          expect(received).toEqual(expectedLines);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("parseLastJsonObject returns the last valid JSON object past trailing noise and checkSetupModel degrades non-abort errors while rethrowing AbortError", async () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ seq: fc.integer({ min: 1, max: 999 }) }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.constantFrom("", "WARN: trailing text", "[1,2,3]", "not json"),
        (objs, trailing) => {
          const stdout = `${objs.map((o) => JSON.stringify(o)).join("\n")}\n${trailing}`;
          expect(parseLastJsonObject(stdout)).toEqual(objs[objs.length - 1]);
        },
      ),
      { numRuns: 60 },
    );

    const root = await makeTempDir("linger-check-model-");
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom("spawn EACCES", "daemon crashed", "broken pipe"),
        async (isAbort, errMsg) => {
          const controller = new AbortController();
          if (isAbort) {
            await expect(
              checkSetupModel(root, "qwen3-8b:Q4_K_M", {
                signal: controller.signal,
                runDaemon: async () => {
                  const err = new Error("aborted");
                  err.name = "AbortError";
                  throw err;
                },
              }),
            ).rejects.toMatchObject({ name: "AbortError" });
          } else {
            const res = await checkSetupModel(root, "qwen3-8b:Q4_K_M", {
              signal: controller.signal,
              runDaemon: async () => {
                throw new Error(errMsg);
              },
            });
            expect(res).toEqual({
              library: "qwen3-8b:Q4_K_M",
              fits: false,
              code: "PLAN_FAILED",
            });
          }
        },
      ),
      { numRuns: 6 },
    );
  });

  it("readModelSourceRuntimeHints rejects relative paths and legacy Bifrost homes (exact or nested) for codex/claude while ignoring external pi runtime_paths", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("byok-home", "gateway-home"),
        fc.constantFrom("", "/nested/profile"),
        fc.boolean(),
        async (legacyLeaf, suffix, makeRelative) => {
          const home = await makeTempDir("linger-hints-");
          const stateDir = localmodelsStateDirectory(home);
          await mkdir(stateDir, { recursive: true });
          const legacyTarget = path.join(stateDir, legacyLeaf) + suffix;
          const safeAbs = path.join(home, "custom-profile");
          const codexVal = makeRelative ? "relative/codex" : legacyTarget;
          const claudeVal = makeRelative ? "relative/claude" : safeAbs;

          const modelSourcePath = path.join(stateDir, "model-source.json");
          await writeFile(
            modelSourcePath,
            JSON.stringify({
              schema: "localmodels.model-source/v1",
              environment: {
                CODEX_HOME: codexVal,
                CLAUDE_CONFIG_DIR: claudeVal,
                PI_CODING_AGENT_DIR: legacyTarget,
              },
              runtime_paths: {
                codex: makeRelative ? "bin/codex" : "/usr/local/bin/codex",
                pi: "/usr/local/bin/pi",
              },
            }),
            { mode: 0o600 },
          );
          await chmod(modelSourcePath, 0o600);

          const hints = await readModelSourceRuntimeHints(home);
          expect(hints.environment.CODEX_HOME).toBeUndefined();
          expect(hints.environment.PI_CODING_AGENT_DIR).toBe(legacyTarget);
          expect(hints.environment.CLAUDE_CONFIG_DIR).toBe(
            makeRelative ? undefined : safeAbs,
          );
          expect(hints.runtimePaths.codex).toBe(
            makeRelative ? undefined : "/usr/local/bin/codex",
          );
          expect(hints.runtimePaths.pi).toBeUndefined();
        },
      ),
      { numRuns: 15 },
    );
  });

  it("resolveTeamhubLocalMediaGatewayFile resolves <daemonStateDirectory>/local-media/gateway.json unless explicitly overridden or blank (ff9acb78f)", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            fc.constantFrom("", "   ", "\t\n"),
            fc
              .array(fc.stringMatching(/^[a-z0-9._-]{1,12}$/u), {
                minLength: 1,
                maxLength: 4,
              })
              .map((segs) => path.join(path.sep, ...segs)),
          ),
          { nil: undefined },
        ),
        fc.option(
          fc.oneof(
            fc.constantFrom("", "   "),
            fc
              .stringMatching(/^[a-z0-9/_.-]{1,24}$/u)
              .map((s) => `/override/${s}`),
          ),
          { nil: undefined },
        ),
        (daemonDir, envOverride) => {
          const env: NodeJS.ProcessEnv =
            envOverride !== undefined
              ? { TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE: envOverride }
              : {};
          const resolved = resolveTeamhubLocalMediaGatewayFile(daemonDir, env);
          if (envOverride && envOverride.trim().length > 0) {
            expect(resolved).toBeUndefined();
          } else if (!daemonDir || daemonDir.trim().length === 0) {
            expect(resolved).toBeUndefined();
          } else {
            expect(resolved).toBe(
              path.join(
                path.resolve(daemonDir.trim()),
                "local-media",
                "gateway.json",
              ),
            );
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
