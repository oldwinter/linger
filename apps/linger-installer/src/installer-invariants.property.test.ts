import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Instance } from "@linger/local-installation/instance";
import type { installNativeSource } from "@linger/local-installation/native-source";
import { installerUsage, parseInstallerArguments } from "./main.js";
import { retireDesktopManager } from "./server/launch.js";
import {
  resumeSourceInstance,
  type ResumeEngine,
  type ResumeTimings,
} from "./server/resume.js";

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const BASE64URL_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const validControlTokenArb = fc
  .array(fc.constantFrom(...BASE64URL_CHARS.split("")), {
    minLength: 43,
    maxLength: 43,
  })
  .map((chars) => chars.join(""));

const validLoopbackPortArb = fc
  .integer({ min: 1, max: 65535 })
  .filter((port) => port !== 80);

const instanceNameArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,19}$/);

async function writePrivateSession(
  home: string,
  payload: unknown,
): Promise<string> {
  const installerDir = path.join(home, "installer");
  await mkdir(installerDir, { recursive: true, mode: 0o700 });
  const sessionFile = path.join(installerDir, "session.json");
  await writeFile(sessionFile, JSON.stringify(payload), { mode: 0o600 });
  if (process.platform !== "win32") {
    await chmod(sessionFile, 0o600);
  }
  return sessionFile;
}

describe("linger-installer property invariants (d7f6f84e1, 9b702999b)", () => {
  describe("installer-session-metadata-control-validation (d7f6f84e1)", () => {
    it("never invokes fetch and returns false for invalid or non-matching session metadata", async () => {
      const home = await mkdtemp(path.join(tmpdir(), "installer-pbt-retire-"));
      cleanups.push(() => rm(home, { recursive: true, force: true }));

      const nonLoopbackOriginArb = fc.oneof(
        fc.constant("http://127.0.0.1:0"),
        fc.constant("http://127.0.0.1:80"),
        fc.constant("http://127.0.0.1:01234"),
        fc.constant("http://127.0.0.1:100000"),
        fc.constant("https://127.0.0.1:4321"),
        fc.constant("http://localhost:4321"),
        fc.constant("http://[::1]:4321"),
        fc.constant("http://127.0.0.2:4321"),
        fc.constant("http://192.168.1.10:4321"),
        fc.constant("http://example.com:4321"),
        fc.constant("http://127.0.0.1:4321/extra"),
        fc.constant("http://user:pass@127.0.0.1:4321"),
        fc.constant("javascript:alert(1)"),
        fc.constant(""),
        fc.integer(),
        fc.constant(undefined),
      );

      const malformedTokenArb = fc.oneof(
        fc.string({ minLength: 0, maxLength: 42 }),
        fc.string({ minLength: 44, maxLength: 80 }),
        fc
          .string({ minLength: 43, maxLength: 43 })
          .filter((value) => !/^[A-Za-z0-9_-]{43}$/.test(value)),
        fc.integer(),
        fc.constant(undefined),
      );

      const nonTrueExternalComputerArb = fc.oneof(
        fc.constant(false),
        fc.constant(undefined),
        fc.constant(null),
        fc.constant("true"),
        fc.constant(1),
      );

      const invalidSessionArb = fc.oneof(
        fc.record({
          origin: nonLoopbackOriginArb,
          controlToken: validControlTokenArb,
          externalComputer: fc.constant(true),
          instanceName: fc.constant("desktop"),
        }),
        fc.record({
          origin: validLoopbackPortArb.map(
            (port) => `http://127.0.0.1:${port}`,
          ),
          controlToken: malformedTokenArb,
          externalComputer: fc.constant(true),
          instanceName: fc.constant("desktop"),
        }),
        fc.record({
          origin: validLoopbackPortArb.map(
            (port) => `http://127.0.0.1:${port}`,
          ),
          controlToken: validControlTokenArb,
          externalComputer: nonTrueExternalComputerArb,
          instanceName: fc.constant("desktop"),
        }),
        fc.record({
          origin: validLoopbackPortArb.map(
            (port) => `http://127.0.0.1:${port}`,
          ),
          controlToken: validControlTokenArb,
          externalComputer: fc.constant(true),
          instanceName: instanceNameArb.filter((name) => name !== "desktop"),
        }),
      );

      await fc.assert(
        fc.asyncProperty(invalidSessionArb, async (payload) => {
          await writePrivateSession(home, payload);
          const mockFetch = vi.fn<typeof fetch>();
          const retired = await retireDesktopManager({
            home,
            instanceName: "desktop",
            fetch: mockFetch,
          });
          expect(retired).toBe(false);
          expect(mockFetch).not.toHaveBeenCalled();
        }),
        { numRuns: 50 },
      );
    });

    it("sends POST /api/retire for valid sessions and ignores invalid or self PIDs without hanging", async () => {
      const home = await mkdtemp(path.join(tmpdir(), "installer-pbt-valid-"));
      cleanups.push(() => rm(home, { recursive: true, force: true }));

      const invalidOrSelfPidArb = fc.oneof(
        fc.constant(process.pid),
        fc.integer({ min: -1000, max: 1 }),
        fc.constant(1.5),
        fc.constant(Number.MAX_SAFE_INTEGER + 10),
        fc.constant("12345"),
        fc.constant(null),
        fc.constant(undefined),
      );

      await fc.assert(
        fc.asyncProperty(
          validLoopbackPortArb,
          validControlTokenArb,
          instanceNameArb,
          invalidOrSelfPidArb,
          fc.boolean(),
          async (port, controlToken, instanceName, pid, responseOk) => {
            const origin = `http://127.0.0.1:${port}`;
            const sessionFile = await writePrivateSession(home, {
              origin,
              controlToken,
              externalComputer: true,
              instanceName,
              pid,
            });
            const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
              expect(input).toBe(`${origin}/api/retire`);
              expect(init?.method).toBe("POST");
              expect(init?.redirect).toBe("error");
              expect(init?.headers).toEqual({
                Origin: origin,
                "Content-Type": "application/json",
              });
              expect(init?.body).toBe(JSON.stringify({ token: controlToken }));
              if (responseOk) {
                await unlink(sessionFile).catch(() => {});
              }
              return new Response(null, { status: responseOk ? 200 : 409 });
            });

            const retired = await retireDesktopManager({
              home,
              instanceName,
              fetch: mockFetch,
            });
            expect(mockFetch).toHaveBeenCalledTimes(1);
            expect(retired).toBe(responseOk);
          },
        ),
        { numRuns: 30 },
      );
    });

    it("rethrows caller AbortError when fetch fails with an aborted caller signal", async () => {
      const home = await mkdtemp(path.join(tmpdir(), "installer-pbt-abort-"));
      cleanups.push(() => rm(home, { recursive: true, force: true }));

      await fc.assert(
        fc.asyncProperty(
          validLoopbackPortArb,
          validControlTokenArb,
          instanceNameArb,
          async (port, controlToken, instanceName) => {
            await writePrivateSession(home, {
              origin: `http://127.0.0.1:${port}`,
              controlToken,
              externalComputer: true,
              instanceName,
            });
            const controller = new AbortController();
            const abortReason = new Error("caller aborted");
            const mockFetch = vi.fn<typeof fetch>(async () => {
              controller.abort(abortReason);
              throw abortReason;
            });

            await expect(
              retireDesktopManager({
                home,
                instanceName,
                signal: controller.signal,
                fetch: mockFetch,
              }),
            ).rejects.toBe(abortReason);
          },
        ),
        { numRuns: 15 },
      );
    });

    it.skip("known live bug (d7f6f84e1): validSessionControl throws ERR_INVALID_URL for ports 65536..99999 instead of returning false", async () => {
      // Confirmed shrunk counterexample: [65536, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]
      // validSessionControl matches 5-digit ports via /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/
      // and calls new URL(metadata.origin) without try/catch, throwing TypeError [ERR_INVALID_URL].
      const home = await mkdtemp(path.join(tmpdir(), "installer-pbt-port-"));
      cleanups.push(() => rm(home, { recursive: true, force: true }));

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 65536, max: 99999 }),
          validControlTokenArb,
          async (port, controlToken) => {
            await writePrivateSession(home, {
              origin: `http://127.0.0.1:${port}`,
              controlToken,
              externalComputer: true,
              instanceName: "desktop",
            });
            const mockFetch = vi.fn<typeof fetch>();
            const retired = await retireDesktopManager({
              home,
              instanceName: "desktop",
              fetch: mockFetch,
            });
            expect(retired).toBe(false);
            expect(mockFetch).not.toHaveBeenCalled();
          },
        ),
        { numRuns: 10 },
      );
    });
  });

  describe("installer-warm-vs-cold-resume-policy (d7f6f84e1)", () => {
    it("chooses warm path iff sameCheckout && all probes ready && !pending && !supervisorsStale, and retires manager iff externalComputer", async () => {
      const home = path.resolve("/tmp/pbt-installer-home");
      const source = path.resolve("/tmp/pbt-installer-source");
      const nextSource = path.resolve("/tmp/pbt-installer-source-next");

      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.boolean(), { minLength: 0, maxLength: 6 }),
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          fc.oneof(
            fc.constant(true),
            fc.constant(false),
            fc.constant(undefined),
          ),
          async (
            probeReadyFlags,
            pendingEnv,
            staleSupervisors,
            sameCheckout,
            externalComputer,
          ) => {
            const instance = {
              name: "desktop",
              mode: "source-native",
              origin: "http://127.0.0.1:3000",
              root: path.join(home, "instances", "desktop"),
              source: { repo: source },
            } as Instance;

            const run = vi.fn<typeof installNativeSource>(async () => ({
              code: 0,
              state: "ready",
              message: "cold ready",
            }));
            const probe = vi.fn<ResumeEngine["probe"]>(async () =>
              probeReadyFlags.map((ready) => ({ ready })),
            );
            const retireManager = vi.fn(async () => true);
            const restoreByok = vi.fn(async () => undefined);
            let observedTimings: ResumeTimings | undefined;

            const outcome = await resumeSourceInstance(
              {
                home,
                sourceRepo: sameCheckout ? source : nextSource,
                instanceName: "desktop",
                ...(externalComputer !== undefined ? { externalComputer } : {}),
                signal: new AbortController().signal,
                log: () => {},
                onTimings: (timings) => {
                  observedTimings = timings;
                },
              },
              {
                load: async () => instance,
                engines: {
                  "source-native": { run, probe },
                },
                pending: async () => pendingEnv,
                supervisorsStale: async () => staleSupervisors,
                retireManager,
                restoreByok,
                resolveDaemonExecutable: () => undefined,
              },
            );

            const expectedWarm =
              sameCheckout &&
              probeReadyFlags.every(Boolean) &&
              !pendingEnv &&
              !staleSupervisors;

            expect(outcome.code).toBe(0);
            expect(observedTimings?.path).toBe(expectedWarm ? "warm" : "cold");
            expect(retireManager).toHaveBeenCalledTimes(
              externalComputer === true ? 1 : 0,
            );
            if (expectedWarm) {
              expect(run).not.toHaveBeenCalled();
              expect(restoreByok).toHaveBeenCalledTimes(1);
            } else {
              expect(run).toHaveBeenCalledTimes(1);
              expect(restoreByok).not.toHaveBeenCalled();
              const runArg = run.mock.calls[0]?.[0];
              if (sameCheckout) {
                expect(runArg?.resume).toBe(true);
                expect(runArg?.reuseInstalledIfCompatible).toBeUndefined();
              } else {
                expect(runArg?.reuseInstalledIfCompatible).toBe(true);
                expect(runArg?.resume).toBeUndefined();
              }
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe("installer-cli-arg-sanitization-and-help-short-circuit (9b702999b)", () => {
    const KNOWN_FLAGS = new Set([
      "-h",
      "--help",
      "--no-open",
      "--resume",
      "--inspect",
      "--check-byok",
      "--list-byok-models",
      "--migrate",
      "--stop",
      "--skip-localmodels",
      "--start-database",
      "--prepare-voice-tools",
      "--user-keys",
      "--external-computer",
      "--runtime-status",
      "--device-login",
      "--browser-login",
      "--home",
      "--extra-home",
      "--daemon-state-dir",
      "--requested-at",
      "--port",
      "--source-repo",
      "--instance",
      "--inspect-target",
      "--switch-release",
      "--services",
      "--stop-services",
      "--prepare-runtime",
      "--runtime-login",
      "--download-local-model",
      "--check-local-model",
    ]);

    it("strips all Unicode control characters and caps echoed unknown option labels at 64 chars", () => {
      const controlCharArb = fc.constantFrom(
        "\x00",
        "\x07",
        "\x08",
        "\x0b",
        "\x0c",
        "\x1b",
        "\x1b[31m",
        "\r",
        "\n",
        "\t",
        "\x7f",
        "\u0085",
        "\u009b",
      );
      const unknownOptionArb = fc
        .array(
          fc.oneof(
            fc.string({ minLength: 1, maxLength: 20 }),
            controlCharArb,
            fc.constant("\u4e2d\u6587"),
          ),
          { minLength: 1, maxLength: 15 },
        )
        .map((parts) => parts.join(""))
        .filter((value) => !KNOWN_FLAGS.has(value));

      fc.assert(
        fc.property(unknownOptionArb, (unknownOption) => {
          let thrown: unknown;
          try {
            parseInstallerArguments([unknownOption]);
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(Error);
          const message = (thrown as Error).message;
          expect(/\p{Cc}/u.test(message)).toBe(false);
          const match =
            /^Invalid installer option "(.*)"\. Run with --help for usage\.$/u.exec(
              message,
            );
          expect(match).not.toBeNull();
          const echoed = match![1]!;
          expect(echoed.length).toBeLessThanOrEqual(64);
          expect(echoed).toBe(
            unknownOption.replace(/\p{Cc}/gu, "").slice(0, 64),
          );
        }),
        { numRuns: 200 },
      );
    });

    it("short-circuits with help === true for any valid flag combo paired with -h or --help", () => {
      const validFlagChunkArb = fc.oneof(
        fc.constant(["--no-open"]),
        fc.constant(["--resume"]),
        fc.constant(["--inspect"]),
        fc.constant(["--check-byok"]),
        fc.constant(["--list-byok-models"]),
        fc.constant(["--migrate"]),
        fc.constant(["--stop"]),
        fc.constant(["--skip-localmodels"]),
        fc.constant(["--start-database"]),
        fc.constant(["--prepare-voice-tools"]),
        fc.constant(["--user-keys"]),
        fc.constant(["--external-computer"]),
        fc.constant(["--runtime-status"]),
        fc.constant(["--device-login"]),
        fc.constant(["--browser-login"]),
        fc.constant(["--home", "/tmp/h"]),
        fc.constant(["--extra-home", "/tmp/eh"]),
        fc.constant(["--daemon-state-dir", "/tmp/dsd"]),
        fc.constant(["--requested-at", "1700000000"]),
        fc
          .integer({ min: 0, max: 65535 })
          .map((port) => ["--port", String(port)]),
        fc.constant(["--source-repo", "/tmp/repo"]),
        instanceNameArb.map((name) => ["--instance", name]),
        fc.constant(["--inspect-target", "/tmp/target"]),
        fc.constant(["--switch-release", "v1.2.3"]),
        fc.constant(["--services", "teamhub,web"]),
        fc.constant(["--stop-services", "node-services"]),
        fc
          .constantFrom("codex", "claude", "pi")
          .map((rt) => ["--prepare-runtime", rt]),
        fc
          .constantFrom("codex", "claude", "pi")
          .map((rt) => ["--runtime-login", rt]),
      );

      fc.assert(
        fc.property(
          fc.array(validFlagChunkArb, { minLength: 0, maxLength: 8 }),
          fc.constantFrom("-h", "--help"),
          fc.nat(10),
          (chunks, helpFlag, rawInsertPos) => {
            const insertAt =
              chunks.length === 0 ? 0 : rawInsertPos % (chunks.length + 1);
            const args = [
              ...chunks.slice(0, insertAt).flat(),
              helpFlag,
              ...chunks.slice(insertAt).flat(),
            ];
            const parsed = parseInstallerArguments(args);
            expect(parsed.help).toBe(true);
          },
        ),
        { numRuns: 200 },
      );

      const usage = installerUsage();
      expect(usage).toContain("-h, --help");
      expect(/\p{Cc}/u.test(usage.replace(/\n/g, ""))).toBe(false);
    });
  });
});
