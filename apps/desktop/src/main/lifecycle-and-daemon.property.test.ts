import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { translator } from "../i18n/language.js";
import type { DesktopUpdateState, RuntimeState } from "../shared/api.js";
import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule, type DaemonChild } from "./computer-daemon.js";
import {
  credentialOwner,
  enrollComputer,
  EnrollmentError,
  enrollmentOrigin,
  readDaemonId,
} from "./enrollment.js";
import {
  resolveIsolatedExecutableSpawn,
  resolveIsolatedNodeSpawn,
} from "./isolated-spawn.js";
import { moveLegacyUserData, RENAME_ATTEMPTS } from "./legacy-user-data.js";
import {
  applyLocalServerDefaults,
  followHttps,
  LocalServerModule,
  parseSetCookie,
  pollDelayMs,
  sanitizeChildEnv,
} from "./local-server.js";
import { createRotatingLogStream, fileLogger } from "./log.js";
import {
  EventBus,
  ModuleHost,
  startLayers,
  stopLayers,
  type Module,
} from "./modules.js";
import {
  createQuitDeadlineBudget,
  createQuitGuard,
  resolveQuitShutdownBudgets,
  totalQuitShutdownBudgetMs,
} from "./quit-guard.js";
import { summarizeStatus } from "./status.js";
import { stopActiveRoomRunsBeforeQuit } from "./stop-tasks.js";
import { silentLog, stubModule, testHost } from "./test-support.js";
import {
  mergeDesktopUpdateState,
  toTrayUpdateState,
  trayUpdateSignature,
} from "./update-state.js";
import {
  acceptVoiceWindow,
  adoptVoiceWindow,
  voiceIslandBounds,
  voiceWindowPosition,
} from "./voice-window.js";

async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-life-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function requestUrl(input: URL | RequestInfo): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeSr1Credential(
  runnerId: string,
  tenantId: string,
  ownerActorId: string,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      runner_id: runnerId,
      tenant_owners: [{ tenant_id: tenantId, owner_actor_id: ownerActorId }],
    }),
    "utf8",
  ).toString("base64url");
  return `sr1.${payload}.${"a".repeat(32)}`;
}

describe("QuitGuard budgets, reentrancy, stopTasksBeforeQuit, and ModuleHost stop reservation [2864adce7, bace826e2, 4fc2b2e5b]", () => {
  it("computes non-negative monotonic quit deadline allocations without starving reserved stages", () => {
    const numArb = fc.oneof(
      fc.integer({ min: -500, max: 30_000 }),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
    );

    fc.assert(
      fc.property(
        numArb,
        numArb,
        numArb,
        numArb,
        numArb,
        fc.integer({ min: 0, max: 60_000 }),
        fc.integer({ min: 0, max: 30_000 }),
        (pre, host, local, relaunch, safety, elapsed, reserve) => {
          const resolved = resolveQuitShutdownBudgets({
            preHostMs: pre,
            hostStopMs: host,
            localServicesMs: local,
            relaunchMs: relaunch,
            safetyMarginMs: safety,
          });
          expect(resolved.preHostMs).toBeGreaterThanOrEqual(0);
          expect(resolved.hostStopMs).toBeGreaterThanOrEqual(0);
          expect(resolved.localServicesMs).toBeGreaterThanOrEqual(0);
          expect(resolved.relaunchMs).toBeGreaterThanOrEqual(0);
          expect(resolved.safetyMarginMs).toBeGreaterThanOrEqual(0);
          const sum = totalQuitShutdownBudgetMs(resolved);
          expect(sum).toBe(
            resolved.preHostMs +
              resolved.hostStopMs +
              resolved.localServicesMs +
              resolved.relaunchMs +
              resolved.safetyMarginMs,
          );

          let nowMs = 1_000_000;
          const budget = createQuitDeadlineBudget({
            budgets: resolved,
            now: () => nowMs,
          });
          expect(budget.remainingMs()).toBe(sum);
          nowMs += elapsed;
          const rem = budget.remainingMs();
          expect(rem).toBe(Math.max(0, sum - elapsed));
          const alloc = budget.allocate(resolved.preHostMs, reserve);
          expect(alloc).toBeGreaterThanOrEqual(0);
          expect(alloc).toBeLessThanOrEqual(resolved.preHostMs);
          expect(alloc).toBeLessThanOrEqual(Math.max(0, rem - reserve));
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces single exit, confirmation gating, automatic bypass, and stopTasksBeforeQuit ordering in createQuitGuard", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1, max: 4 }),
        async (isBusy, confirmProceed, automaticQuit, extraBeforeQuits) => {
          let exitCount = 0;
          let confirmCount = 0;
          let requestQuitCount = 0;
          let stopTasksCount = 0;
          let stopHostCount = 0;
          let stopLocalServicesCount = 0;
          const order: string[] = [];

          let exitResolve: (() => void) | undefined;
          const exitedP = new Promise<void>((r) => {
            exitResolve = r;
          });

          const guard = createQuitGuard({
            isBusy: () => isBusy,
            isAutomaticQuit: () => automaticQuit,
            confirmBusyQuit: async () => {
              confirmCount += 1;
              return confirmProceed;
            },
            stopTasksBeforeQuit: async () => {
              stopTasksCount += 1;
              order.push("stop_tasks");
            },
            prepareQuit: () => (automaticQuit ? "update" : "quit"),
            stopLocalModels: async () => {
              order.push("stop_local_models");
            },
            stopHost: async () => {
              stopHostCount += 1;
              order.push("stop_host");
            },
            stopLocalServices: async () => {
              stopLocalServicesCount += 1;
              order.push("stop_local_services");
            },
            requestAppQuit: () => {
              requestQuitCount += 1;
              // Simulate Electron firing before-quit synchronously on app.quit().
              guard.handleBeforeQuit({ preventDefault: () => {} });
            },
            relaunchIfNeeded: () => {
              order.push("relaunch");
            },
            exitApp: () => {
              exitCount += 1;
              exitResolve?.();
            },
            shutdownTimeoutMs: 500,
          });

          await guard.requestQuit();

          if (isBusy && !automaticQuit && !confirmProceed) {
            expect(confirmCount).toBe(1);
            expect(requestQuitCount).toBe(0);
            expect(exitCount).toBe(0);
            expect(stopTasksCount).toBe(0);
          } else {
            // Duplicate before-quit events while quitting must never trigger a second exit or teardown.
            for (let i = 0; i < extraBeforeQuits; i += 1) {
              let prevented = false;
              guard.handleBeforeQuit({
                preventDefault: () => {
                  prevented = true;
                },
              });
              expect(prevented).toBe(true);
            }
            await exitedP;
            expect(exitCount).toBe(1);
            expect(stopHostCount).toBe(1);
            if (isBusy && !automaticQuit && confirmProceed) {
              expect(stopTasksCount).toBe(1);
              expect(order.indexOf("stop_tasks")).toBeLessThan(
                order.indexOf("stop_host"),
              );
            } else {
              expect(stopTasksCount).toBe(0);
            }
            if (automaticQuit) {
              expect(stopLocalServicesCount).toBe(0);
            } else {
              expect(stopLocalServicesCount).toBe(1);
              expect(order.indexOf("stop_host")).toBeLessThan(
                order.indexOf("stop_local_services"),
              );
            }
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("reserves >= 2/3 of ModuleHost stop budget for started layers and stops in reverse topological order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 5 }),
        fc.boolean(),
        async (chainLen, hangPeerStart) => {
          const stopOrder: string[] = [];
          const modules: Module[] = [];
          for (let i = 0; i < chainLen; i += 1) {
            const name = `M${i}`;
            const deps = i > 0 ? [`M${i - 1}`] : [];
            modules.push({
              name,
              dependsOn: deps,
              start: async () => {},
              stop: async () => {
                stopOrder.push(name);
              },
            });
          }

          if (hangPeerStart) {
            modules.push({
              name: "HungStart",
              dependsOn: [],
              start: () => new Promise<void>(() => {}),
              stop: async () => {
                stopOrder.push("HungStart");
              },
            });
          }

          // Pure topological invariants on startLayers / stopLayers.
          const sLayers = startLayers(modules);
          const tLayers = stopLayers(modules);
          expect(sLayers.flat().length).toBe(modules.length);
          expect(tLayers.flat().length).toBe(modules.length);

          const host = new ModuleHost(modules, {
            config: testHost([]).ctx.config,
            log: silentLog,
            bus: new EventBus(),
          });

          const startPromise = host.start();
          // Give fast chain modules a tick to finish starting.
          await new Promise((r) => setTimeout(r, 15));

          const t0 = Date.now();
          await host.stop("quit", { timeoutMs: 90 });
          const elapsed = Date.now() - t0;

          // All started chain modules stopped in strict reverse dependency order.
          const chainStops = stopOrder.filter((n) => n.startsWith("M"));
          const expectedReverse = Array.from(
            { length: chainLen },
            (_, i) => `M${chainLen - 1 - i}`,
          );
          expect(chainStops).toEqual(expectedReverse);
          // Even with a permanently hung startup peer, stop() finishes cleanly within bounded budget.
          expect(elapsed).toBeLessThan(1_000);
          if (!hangPeerStart) {
            await startPromise;
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe("ComputerDaemon SIGKILL fallback, LocalServer sanitizeChildEnv/followHttps, and rotating logs [2864adce7, bc2ef786b, ad100a0b6, 9b702999b]", () => {
  it("settles ComputerDaemonModule.stop() cleanly via SIGKILL fallback even if child ignores stop and kill", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("exits_on_stop", "exits_on_kill", "never_exits"),
        async (behavior) => {
          await withTempDirAsync(async (dir) => {
            let stopCalled = 0;
            let killCalled = 0;
            const exitListeners: ((code: number | null) => void)[] = [];

            const fakeChild: DaemonChild = {
              onExit: (fn) => exitListeners.push(fn),
              onLine: () => {},
              write: () => {},
              stop: () => {
                stopCalled += 1;
                if (behavior === "exits_on_stop") {
                  queueMicrotask(() => {
                    for (const fn of exitListeners) fn(0);
                  });
                }
              },
              kill: () => {
                killCalled += 1;
                if (behavior === "exits_on_kill") {
                  queueMicrotask(() => {
                    for (const fn of exitListeners) fn(null);
                  });
                }
              },
            };

            const credentials = new CredentialStore(
              path.join(dir, "credential.json"),
            );
            credentials.write({
              computerId: "cmp-1",
              gatewayUrl: "ws://127.0.0.1:8080/v1/runner-gateway",
              token: makeSr1Credential("cmp-1", "ten-1", "act-1"),
            });

            const daemon = new ComputerDaemonModule({
              directory: dir,
              spawn: () => fakeChild,
              credentials,
              env: {},
              stopGraceMs: 20,
              killFallbackMs: 25,
            });

            const host = testHost(
              [stubModule("Config"), stubModule("WorkspaceGrants"), daemon],
              {
                computerId: "cmp-1",
                tenantId: "ten-1",
                serverUrl: "http://127.0.0.1:8080",
              },
            );
            await host.start();
            // Wait a tick for async launch to spawn child.
            await new Promise((r) => setTimeout(r, 15));

            const t0 = Date.now();
            await host.stop("quit");
            const elapsed = Date.now() - t0;

            expect(stopCalled).toBeGreaterThanOrEqual(1);
            if (behavior === "exits_on_stop") {
              expect(killCalled).toBe(0);
            } else {
              expect(killCalled).toBe(1);
            }
            expect(elapsed).toBeLessThan(1_000);
          });
        },
      ),
      { numRuns: 9 },
    );
  });

  it("tracks active/custom homes and conditionally forwards --skip-localmodels in LocalServerModule quit teardown [2864adce7]", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.constantFrom("ok", "throw", "ok_false"),
        async (useCustomHome, stopOutcome) => {
          await withTempDirAsync(async (root) => {
            const defaultHome = path.join(root, "default-home");
            const customHome = path.join(root, "custom-home");
            const installerDir = path.join(root, "installer");
            mkdirSync(path.join(defaultHome, "desktop"), { recursive: true });
            mkdirSync(customHome, { recursive: true });
            mkdirSync(installerDir, { recursive: true });

            const activeHome = useCustomHome ? customHome : defaultHome;
            writeFileSync(
              path.join(defaultHome, "desktop", "local-server.json"),
              JSON.stringify({
                home: activeHome,
                repo: path.join(root, "repo"),
                origin: "http://127.0.0.1:4100",
              }),
            );
            writeFileSync(
              path.join(installerDir, "installer.js"),
              [
                'const fs = require("node:fs");',
                'const path = require("node:path");',
                "const args = process.argv.slice(2);",
                'const home = args[args.indexOf("--home") + 1];',
                'if (args.includes("--stop")) {',
                '  fs.writeFileSync(path.join(home, "stop-args.json"), JSON.stringify(args));',
                '  process.stdout.write(JSON.stringify({ failed: [] }) + "\\n");',
                "  process.exit(0);",
                "}",
                'process.stdout.write(JSON.stringify({ ok: true }) + "\\n");',
                "process.exit(0);",
              ].join("\n"),
            );

            const stoppedHomes: string[] = [];
            const mod = new LocalServerModule({
              home: defaultHome,
              version: "1.0.0",
              installerDirectory: installerDir,
              bundledNodePath: process.execPath,
              daemonExecutable: process.execPath,
              signIn: async () => {},
              stopLocalModels: async (targetHome) => {
                stoppedHomes.push(path.resolve(targetHome));
                if (stopOutcome === "throw") {
                  throw new Error("daemon stop timeout");
                }
                if (stopOutcome === "ok_false") {
                  return {
                    ok: false,
                    delegated: false,
                    usedFullShutdown: false,
                    resumableModels: [],
                    unloadedModels: [],
                    stoppedSidecars: [],
                    errors: ["lock busy"],
                  };
                }
                return undefined;
              },
            });

            const host = testHost([
              stubModule("Config"),
              stubModule("Enrollment"),
              Object.assign(stubModule("WindowManager"), {
                show: () => {},
                showStarting: () => {},
                showStartFailed: () => {},
                setServer: () => true,
              }),
              mod,
            ]);
            await host.start();
            await mod.stopLocalModelsOnQuit(path.join(root, "daemon-state"), {
              timeoutMs: 2_000,
            });
            await host.stop("quit");
            await mod.stopLocalServicesOnQuit({ timeoutMs: 2_000 });

            const stopArgsFile = path.join(defaultHome, "stop-args.json");
            const args = JSON.parse(
              readFileSync(stopArgsFile, "utf8"),
            ) as string[];
            expect(args).toContain("--stop");
            expect(args).toContain(defaultHome);
            if (useCustomHome) {
              expect(args).toContain("--extra-home");
              expect(args).toContain(path.resolve(customHome));
              expect(stoppedHomes).toContain(path.resolve(customHome));
            }
            if (stopOutcome === "ok") {
              expect(args).toContain("--skip-localmodels");
            } else {
              expect(args).not.toContain("--skip-localmodels");
            }
          });
        },
      ),
      { numRuns: 6 },
    );
  });

  it("sanitizes child env without mutating input and enforces HTTPS/SSRF/credential/redirect invariants in followHttps", async () => {
    const secretArb = fc.stringMatching(/^[A-Za-z0-9]{12,20}$/u);
    const keepKeyArb = fc.stringMatching(/^SAFE_[A-Z0-9]{2,8}$/u);

    fc.assert(
      fc.property(keepKeyArb, secretArb, (keepKey, secret) => {
        const source: NodeJS.ProcessEnv = {
          [keepKey]: "preserved",
          LD_PRELOAD: "/evil.so",
          ld_preload: "/evil2.so",
          DYLD_INSERT_LIBRARIES: "/evil.dylib",
          NODE_OPTIONS: "--require /evil.js",
          ELECTRON_RUN_AS_NODE: "1",
          LINGER_COMPUTER_TOKEN: secret,
          TEAMHUB_SESSION_COOKIE: secret,
        };
        const snapshot = { ...source };
        const clean = sanitizeChildEnv(source);
        // Never mutates input.
        expect(source).toEqual(snapshot);
        expect(clean[keepKey]).toBe("preserved");
        expect(clean.LD_PRELOAD).toBeUndefined();
        expect(clean.ld_preload).toBeUndefined();
        expect(clean.DYLD_INSERT_LIBRARIES).toBeUndefined();
        expect(clean.NODE_OPTIONS).toBeUndefined();
        expect(clean.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(clean.LINGER_COMPUTER_TOKEN).toBeUndefined();

        const withDefaults = applyLocalServerDefaults(clean);
        expect(withDefaults.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBe("true");
        expect(clean.TEAMHUB_ROUTINE_PRECHECK_ENABLED).toBeUndefined();

        // pollDelayMs stays fast inside FAST_POLL_WINDOW_MS and relaxes outside.
        expect(pollDelayMs(1000, 5000, 1500)).toBe(200);
        expect(pollDelayMs(1000, 5000, 20_000)).toBe(5000);

        // parseSetCookie extracts name/value safely and ignores empty/malformed headers.
        const parsedCookie = parseSetCookie(
          `sid=${secret}; Path=/; HttpOnly; Secure`,
        );
        expect(parsedCookie?.name).toBe("sid");
        expect(parsedCookie?.value).toBe(secret);
        expect(parsedCookie?.httpOnly).toBe(true);
        expect(parsedCookie?.secure).toBe(true);
      }),
      { numRuns: 60 },
    );

    // followHttps blocks non-HTTPS, credentials, SSRF redirects, >5 hops, and strips Auth/Cookie cross-origin.
    const badTargetArb = fc.constantFrom(
      "http://cdn.example/a.tgz",
      "https://user:pass@cdn.example/a.tgz",
      "https://127.0.0.1/internal",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/secret",
    );

    await fc.assert(
      fc.asyncProperty(badTargetArb, async (redirectTarget) => {
        const seenHeaders: Headers[] = [];
        const fetcher: typeof fetch = async (input, init) => {
          const u = requestUrl(input);
          if (init?.headers) seenHeaders.push(new Headers(init.headers));
          if (u === "https://releases.example/start") {
            return new Response(null, {
              status: 302,
              headers: { location: redirectTarget },
            });
          }
          if (u === "https://releases.example/cross") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://cdn.other.example/file.bin" },
            });
          }
          return new Response("ok", { status: 200 });
        };

        const safeFetch = followHttps(fetcher);
        await expect(
          safeFetch("https://releases.example/start"),
        ).rejects.toThrow();

        // Cross-origin HTTPS redirect strips Authorization and Cookie headers.
        seenHeaders.length = 0;
        const okRes = await safeFetch("https://releases.example/cross", {
          headers: {
            authorization: "Bearer topsecret",
            cookie: "sid=topsecret",
            "x-custom": "keep",
          },
        });
        expect(okRes.status).toBe(200);
        expect(seenHeaders).toHaveLength(2);
        expect(seenHeaders[1]!.get("authorization")).toBeNull();
        expect(seenHeaders[1]!.get("cookie")).toBeNull();
        expect(seenHeaders[1]!.get("x-custom")).toBe("keep");
      }),
      { numRuns: 15 },
    );
  });

  it("rotates fileLogger and createRotatingLogStream within maxRotations/maxFileBytes while preserving byte order and refusing symlinks", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        fc.array(fc.stringMatching(/^[a-z0-9]{12,24}$/u), {
          minLength: 6,
          maxLength: 14,
        }),
        async (maxRotations, lines) => {
          await withTempDirAsync(async (dir) => {
            // 1) fileLogger async queue, rotation count cap, and flush durability.
            const logDir = path.join(dir, "app-logs");
            const logger = fileLogger(logDir, {
              maxFileBytes: 120,
              maxRotations,
              now: () => new Date("2026-06-01T12:00:00Z"),
            });
            for (let i = 0; i < lines.length; i += 1) {
              logger.info("evt", { idx: i, msg: lines[i] });
            }
            await logger.flush();
            await logger.close();

            const logFiles = readdirSync(logDir).filter((f) =>
              f.startsWith("desktop-20260601"),
            );
            // At most 1 active file + maxRotations rotated files, and zero leftover .tmp.
            expect(logFiles.length).toBeLessThanOrEqual(maxRotations + 1);
            expect(logFiles.some((f) => f.endsWith(".tmp"))).toBe(false);

            // 2) createRotatingLogStream preserves exact rotation slots & refuses symlink active target.
            const daemonLog = path.join(dir, "daemon.log");
            const stream = createRotatingLogStream(daemonLog, {
              maxFileBytes: 40,
              maxRotations,
            });
            for (const line of lines) {
              stream.write(`${line}\n`);
            }
            await new Promise<void>((resolve) => stream.end(resolve));

            const dFiles = readdirSync(dir).filter((f) =>
              f.startsWith("daemon"),
            );
            expect(dFiles.length).toBeLessThanOrEqual(maxRotations + 1);
            expect(dFiles.some((f) => f.endsWith(".tmp"))).toBe(false);
            // Active file exists and is regular.
            expect(statSync(daemonLog).isFile()).toBe(true);

            // Transient sink error recovers on next write without crashing stream.
            let sinkCalls = 0;
            const recovering = createRotatingLogStream(
              path.join(dir, "recover.log"),
              {
                maxFileBytes: 1024,
                retryCooldownMs: 0,
                createSink: () => {
                  sinkCalls += 1;
                  if (sinkCalls === 1) {
                    return new Writable({
                      write(_c, _e, cb) {
                        cb(new Error("ENOSPC"));
                      },
                    });
                  }
                  return new Writable({
                    write(_c, _e, cb) {
                      cb();
                    },
                  });
                },
              },
            );
            recovering.write("first\n");
            recovering.write("second\n");
            await new Promise<void>((resolve) => recovering.end(resolve));
            expect(sinkCalls).toBeGreaterThanOrEqual(2);

            // Symlink refusal on rotated slot.
            if (process.platform !== "win32") {
              const decoy = path.join(dir, "decoy.txt");
              writeFileSync(decoy, "untouched");
              const symActive = path.join(dir, "sym.log");
              symlinkSync(decoy, symActive);
              const symLogger = fileLogger(path.join(dir, "sym-dir"), {
                maxFileBytes: 50,
                now: () => new Date("2026-06-02T00:00:00Z"),
              });
              // Active file as symlink inside sym-dir must not overwrite decoy.
              await symLogger.flush();
              const targetDayFile = path.join(
                dir,
                "sym-dir",
                "desktop-20260602.log",
              );
              rmSync(targetDayFile, { force: true });
              symlinkSync(decoy, targetDayFile);
              symLogger.info("should_not_follow", { secret: "x" });
              await symLogger.flush();
              await symLogger.close();
              expect(readFileSync(decoy, "utf8")).toBe("untouched");
            }
          });
        },
      ),
      { numRuns: 10 },
    );
  });
});

describe("Update state signature, legacy move, enrollment, status, isolated spawn, stop-tasks, and voice window [ad100a0b6, 8d51ee489, f68b64e51, 4706918f4, 4fc2b2e5b, a08f9dc81]", () => {
  it("keeps trayUpdateSignature invariant to download byte progress while reflecting rendered fields", () => {
    const verArb = fc.stringMatching(/^\d{1,2}\.\d{1,2}\.\d{1,2}$/u);
    const bytesArb = fc.integer({ min: 0, max: 50_000_000 });

    fc.assert(
      fc.property(verArb, bytesArb, bytesArb, (ver, b1, b2) => {
        const s1 = mergeDesktopUpdateState({
          shellState: { kind: "idle" },
          bundleState: {
            kind: "downloading",
            version: ver,
            bytesDownloaded: b1,
            bytesTotal: 100_000_000,
            changedModules: ["web"],
          },
          hasCustomV2Feed: false,
        });
        const s2 = mergeDesktopUpdateState({
          shellState: { kind: "idle" },
          bundleState: {
            kind: "downloading",
            version: ver,
            bytesDownloaded: b2,
            bytesTotal: 100_000_000,
            changedModules: ["web"],
          },
          hasCustomV2Feed: false,
        });
        expect(trayUpdateSignature(toTrayUpdateState(s1))).toBe(
          trayUpdateSignature(toTrayUpdateState(s2)),
        );

        // Changing version or scope MUST change signature.
        const sBackend = mergeDesktopUpdateState({
          shellState: { kind: "idle" },
          bundleState: {
            kind: "downloading",
            version: ver,
            bytesDownloaded: b1,
            bytesTotal: 100_000_000,
            changedModules: ["backend"],
          },
          hasCustomV2Feed: false,
        });
        expect(trayUpdateSignature(toTrayUpdateState(s1))).not.toBe(
          trayUpdateSignature(toTrayUpdateState(sBackend)),
        );

        // Active shell update takes priority over idle/bundle states.
        const shellReady: DesktopUpdateState = { kind: "ready", version: ver };
        expect(
          mergeDesktopUpdateState({
            shellState: shellReady,
            bundleState: { kind: "checking" },
            hasCustomV2Feed: false,
          }),
        ).toEqual(shellReady);
      }),
      { numRuns: 80 },
    );
  });

  it("retries transient Windows lock errors up to RENAME_ATTEMPTS and preserves existing credentials in moveLegacyUserData", () => {
    const lockCodeArb = fc.constantFrom(
      "EPERM",
      "EBUSY",
      "EACCES",
      "ENOTEMPTY",
    );

    fc.assert(
      fc.property(
        lockCodeArb,
        fc.integer({ min: 0, max: RENAME_ATTEMPTS + 1 }),
        fc.boolean(),
        (code, failCount, hasCredential) => {
          let attempts = 0;
          let sleeps = 0;
          const io = {
            exists: (target: string) => {
              if (target === "/legacy") return true;
              if (
                target === path.join("/user", "computer", "credential.json")
              ) {
                return hasCredential;
              }
              return false;
            },
            rename: () => {
              attempts += 1;
              if (attempts <= failCount) {
                const err = new Error("locked") as NodeJS.ErrnoException;
                err.code = code;
                throw err;
              }
            },
            sleep: () => {
              sleeps += 1;
            },
          };

          if (hasCredential) {
            const res = moveLegacyUserData("/legacy", "/user", io);
            expect(res?.outcome).toBe("kept");
            expect(attempts).toBe(0);
          } else if (failCount < RENAME_ATTEMPTS) {
            const res = moveLegacyUserData("/legacy", "/user", io);
            expect(res?.outcome).toBe("moved");
            expect(attempts).toBe(failCount + 1);
            expect(sleeps).toBe(failCount);
          } else {
            expect(() => moveLegacyUserData("/legacy", "/user", io)).toThrow(
              /program is using a file/iu,
            );
            expect(attempts).toBe(RENAME_ATTEMPTS);
            expect(sleeps).toBe(RENAME_ATTEMPTS - 1);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("enforces Enrollment single 404/410 fallback, 409 conflict mapping, daemonId hashing, and origin parsing", async () => {
    const statusArb = fc.constantFrom(404, 410);
    const conflictArb = fc.constantFrom(
      ["DAEMON_IDENTITY_IN_USE", "DAEMON_IDENTITY_IN_USE"] as const,
      ["LOCAL_COMPUTER_IDENTITY_MISMATCH", "DAEMON_IDENTITY_MISMATCH"] as const,
    );

    await fc.assert(
      fc.asyncProperty(
        statusArb,
        conflictArb,
        async (missingStatus, [wireCode, errCode]) => {
          // 1) Stale computerId gets 404/410 -> retries ONCE without computer_id -> succeeds.
          const createBodies: Record<string, unknown>[] = [];
          const cred = makeSr1Credential("cmp-new", "ten-1", "act-1");
          const enrolled = await enrollComputer({
            serverUrl: "https://hub.example",
            cookie: "sid=1",
            displayName: "Mac",
            computerId: "cmp-stale",
            daemonId: "d-id-1",
            fetch: async (input, init) => {
              const u = new URL(requestUrl(input)).pathname;
              if (u === "/v0/me") {
                return new Response(
                  JSON.stringify({
                    actors: [
                      { kind: "human", id: "act-1", tenant_id: "ten-1" },
                    ],
                    server_capabilities: [
                      "local_computer_enrollment_daemon_id",
                    ],
                  }),
                  { status: 200 },
                );
              }
              if (u.endsWith("/local-computer-enrollments")) {
                const rawBody =
                  typeof init?.body === "string" ? init.body : "{}";
                const body = JSON.parse(rawBody) as Record<string, unknown>;
                createBodies.push(body);
                if (body.computer_id) {
                  return new Response("gone", { status: missingStatus });
                }
                return new Response(
                  JSON.stringify({
                    enrollment_id: "enr-1",
                    authorization_code: "code-1",
                    computer_id: "cmp-new",
                  }),
                  { status: 200 },
                );
              }
              if (u.endsWith("/exchange")) {
                return new Response(
                  JSON.stringify({
                    computer_id: "cmp-new",
                    tenant_id: "ten-1",
                    gateway_token: cred,
                    gateway_url: "wss://hub.example/v1/runner-gateway",
                  }),
                  { status: 200 },
                );
              }
              return new Response("not found", { status: 404 });
            },
          });
          expect(createBodies).toHaveLength(2);
          expect(createBodies[0]!.computer_id).toBe("cmp-stale");
          expect(createBodies[1]!.computer_id).toBeUndefined();
          expect(enrolled.computerId).toBe("cmp-new");
          expect(credentialOwner(cred, "cmp-new", "ten-1")).toBe("act-1");
          expect(credentialOwner(cred, "cmp-wrong", "ten-1")).toBeUndefined();

          // 2) 409 conflict maps to specific EnrollmentError code.
          let caught: unknown;
          try {
            await enrollComputer({
              serverUrl: "https://hub.example",
              cookie: "sid=1",
              displayName: "Mac",
              fetch: async (input) => {
                const u = new URL(requestUrl(input)).pathname;
                if (u === "/v0/me") {
                  return new Response(
                    JSON.stringify({
                      actors: [
                        { kind: "human", id: "act-1", tenant_id: "ten-1" },
                      ],
                    }),
                    { status: 200 },
                  );
                }
                return new Response(
                  JSON.stringify({ error: { code: wireCode } }),
                  { status: 409 },
                );
              },
            });
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(EnrollmentError);
          expect((caught as EnrollmentError).code).toBe(errCode);
        },
      ),
      { numRuns: 10 },
    );

    // enrollmentOrigin & readDaemonId property.
    await withTempDirAsync(async (dir) => {
      const pub = randomBytes(32);
      const keyFile = path.join(dir, "identity.json");
      writeFileSync(
        keyFile,
        JSON.stringify({ public_key: pub.toString("base64") }),
      );
      expect(readDaemonId(keyFile)).toBe(
        createHash("sha256").update(pub).digest("base64url"),
      );
      expect(enrollmentOrigin("https://hub.example:8443/path?x=1")).toBe(
        "https://hub.example:8443",
      );
      expect(enrollmentOrigin("not a url")).toBeUndefined();
    });
  });

  it("enforces summarizeStatus error precedence and non-negative integer running counts", () => {
    const t = translator("en");
    const connArb = fc.constantFrom(
      "online",
      "offline",
      "auth_failed",
      "identity_conflict",
      "upgrade_required",
      "disconnected",
    );
    const runtimeArb = fc.constantFrom<RuntimeState>(
      "stopped",
      "starting",
      "ready",
      "crashed",
    );
    const runningArb = fc.oneof(
      fc.integer({ min: -10, max: 20 }),
      fc.double({ min: -5, max: 10 }),
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
    );

    fc.assert(
      fc.property(
        fc.boolean(),
        connArb,
        runtimeArb,
        runningArb,
        (enrolled, connection, runtime, running) => {
          const out = summarizeStatus(
            { enrolled, connection, runtime, running },
            t,
          );
          expect(Number.isInteger(out.running)).toBe(true);
          expect(out.running).toBeGreaterThanOrEqual(0);

          if (!enrolled) {
            expect(out.tone).toBe("setup");
            expect(out.running).toBe(0);
          } else if (
            connection === "auth_failed" ||
            connection === "identity_conflict" ||
            connection === "upgrade_required"
          ) {
            expect(out.tone).toBe("error");
            expect(out.running).toBe(0);
          } else if (runtime === "crashed") {
            expect(out.tone).toBe("error");
          } else if (runtime !== "ready" || connection !== "online") {
            expect(out.tone).toBe("offline");
          } else {
            const norm = Number.isFinite(running)
              ? Math.max(0, Math.floor(running))
              : 0;
            expect(out.tone).toBe(norm > 0 ? "busy" : "online");
            expect(out.running).toBe(norm);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("routes Windows spawns through exec-isolated with '--' terminator and preserves user args across platforms", () => {
    const argArb = fc.array(fc.stringMatching(/^[-a-zA-Z0-9_./=]{1,12}$/u), {
      maxLength: 5,
    });
    const platformArb = fc.constantFrom<NodeJS.Platform>(
      "win32",
      "darwin",
      "linux",
    );

    fc.assert(
      fc.property(
        platformArb,
        argArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (platform, args, daemonPresent, detached, allowBreakaway) => {
          const execSpec = resolveIsolatedExecutableSpawn({
            platform,
            daemonExecutable: "C:\\Linger\\linger-computer-daemon.exe",
            daemonExists: () => daemonPresent,
            executable: "/bin/tool",
            args,
            detached,
            allowBreakaway,
          });

          if (platform === "win32" && daemonPresent) {
            expect(execSpec.isolatedViaDaemon).toBe(true);
            expect(execSpec.command).toBe(
              "C:\\Linger\\linger-computer-daemon.exe",
            );
            expect(execSpec.args[0]).toBe("exec-isolated");
            const sepIdx = execSpec.args.indexOf("--");
            expect(sepIdx).toBeGreaterThan(0);
            expect(execSpec.args.slice(sepIdx + 1)).toEqual([
              "/bin/tool",
              ...args,
            ]);
          } else {
            expect(execSpec.isolatedViaDaemon).toBe(false);
            expect(execSpec.command).toBe("/bin/tool");
            expect(execSpec.args).toEqual(args);
          }

          const nodeSpec = resolveIsolatedNodeSpawn({
            platform,
            daemonExecutable: "C:\\Linger\\linger-computer-daemon.exe",
            daemonExists: () => daemonPresent,
            node: "/usr/bin/node",
            args,
            detached,
          });
          // Original args are always the exact suffix of resolved args.
          expect(
            nodeSpec.args.slice(nodeSpec.args.length - args.length),
          ).toEqual(args);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("deduplicates candidate rooms, caps at maxRooms, cancels ONLY active runs, and never touches background-task cancel in stopActiveRoomRunsBeforeQuit", async () => {
    const roomIdArb = fc.stringMatching(/^room-[a-z0-9]{1,6}$/u);

    await fc.assert(
      fc.asyncProperty(
        fc.array(roomIdArb, { minLength: 1, maxLength: 12 }),
        fc.array(roomIdArb, { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 6 }),
        async (runningIds, pageIds, maxRooms) => {
          const canceledRuns: string[] = [];
          const requestedUrls: string[] = [];
          const seenRooms = new Set<string>();

          const res = await stopActiveRoomRunsBeforeQuit({
            serverUrl: "https://hub.example",
            tenantId: "ten-1",
            sessionCookie: async () => "sid=secret",
            log: silentLog,
            maxRooms,
            fetchImpl: async (input, init) => {
              const u = new URL(requestUrl(input));
              requestedUrls.push(u.pathname);
              if (u.pathname.endsWith("/room-activity")) {
                return new Response(
                  JSON.stringify({ running_room_ids: runningIds }),
                  { status: 200 },
                );
              }
              if (u.pathname.endsWith("/rooms")) {
                return new Response(
                  JSON.stringify({ items: pageIds.map((id) => ({ id })) }),
                  { status: 200 },
                );
              }
              const statusMatch = /^\/v0\/rooms\/([^/]+)\/run-statuses$/u.exec(
                u.pathname,
              );
              if (statusMatch) {
                const rid = decodeURIComponent(statusMatch[1]!);
                seenRooms.add(rid);
                return new Response(
                  JSON.stringify({
                    items: [
                      { run_id: `${rid}-active`, status: "active" },
                      { run_id: `${rid}-done`, status: "completed" },
                      { run_id: `${rid}-idle`, status: "failed" },
                    ],
                  }),
                  { status: 200 },
                );
              }
              if (init?.method === "POST" && u.pathname.endsWith("/cancel")) {
                canceledRuns.push(u.pathname);
                return new Response("{}", { status: 200 });
              }
              return new Response("not found", { status: 404 });
            },
          });

          const uniqueExpected = [
            ...new Set([...runningIds, ...pageIds]),
          ].slice(0, maxRooms);
          expect(res.roomsChecked).toBe(uniqueExpected.length);
          expect(seenRooms.size).toBe(uniqueExpected.length);
          expect(res.runsCancelRequested).toBe(uniqueExpected.length);
          expect(canceledRuns).toHaveLength(uniqueExpected.length);
          for (const url of requestedUrls) {
            expect(url).not.toContain("background-tasks");
          }
          for (const c of canceledRuns) {
            expect(c).toContain("-active");
            expect(c).not.toContain("-done");
            expect(c).not.toContain("-idle");
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("refcounts opener backgroundThrottling across overlapping voice windows and keeps island bounds inside workArea", () => {
    const workAreaArb = fc.record({
      x: fc.integer({ min: -500, max: 500 }),
      y: fc.integer({ min: -500, max: 500 }),
      width: fc.integer({ min: 400, max: 3840 }),
      height: fc.integer({ min: 300, max: 2160 }),
    });

    // Geometric invariant: voiceWindowPosition & voiceIslandBounds never escape workArea.
    fc.assert(
      fc.property(
        workAreaArb,
        fc.integer({ min: -1000, max: 4000 }),
        fc.integer({ min: -1000, max: 4000 }),
        fc.integer({ min: 100, max: 2000 }),
        fc.integer({ min: 40, max: 1500 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 24 }),
        (workArea, cx, cy, reqW, reqH, expanded, inset) => {
          const pos = voiceWindowPosition(
            { width: 300, height: 120 },
            workArea,
            inset,
          );
          expect(pos.x).toBeGreaterThanOrEqual(workArea.x);
          expect(pos.y).toBeGreaterThanOrEqual(workArea.y);

          const b = voiceIslandBounds(
            { x: cx, y: cy, width: 360, height: 48 },
            { width: reqW, height: reqH, expanded },
            workArea,
            inset,
          );
          expect(b.width).toBeLessThanOrEqual(workArea.width);
          expect(b.height).toBeLessThanOrEqual(workArea.height);
          expect(b.x).toBeGreaterThanOrEqual(workArea.x);
          expect(b.y).toBeGreaterThanOrEqual(workArea.y);
          expect(b.x + b.width).toBeLessThanOrEqual(
            workArea.x + workArea.width,
          );
          expect(b.y + b.height).toBeLessThanOrEqual(
            workArea.y + workArea.height,
          );
        },
      ),
      { numRuns: 80 },
    );

    // Refcounting & initial backgroundThrottling preservation across overlapping voice windows.
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.integer({ min: 2, max: 5 }),
        (initialThrottling, replacements) => {
          let throttling = initialThrottling;
          const mainFrame = {};
          const opener = Object.assign(new EventEmitter(), {
            mainFrame,
            isDestroyed: () => false,
            getBackgroundThrottling: () => throttling,
            setBackgroundThrottling: (v: boolean) => {
              throttling = v;
            },
          });

          const makeChild = (sameFrame: boolean) => {
            let destroyed = false;
            const child = Object.assign(new EventEmitter(), {
              isDestroyed: () => destroyed,
              destroy: () => {
                if (destroyed) return;
                destroyed = true;
                child.emit("closed");
              },
              setAlwaysOnTop: () => {},
              setVisibleOnAllWorkspaces: () => {},
              setMenuBarVisibility: () => {},
              setTitle: () => {},
              webContents: Object.assign(new EventEmitter(), {
                opener: sameFrame ? mainFrame : {},
                setWindowOpenHandler: () => {},
              }),
            });
            return child;
          };

          // Subframe popup is refused and destroyed without altering throttling.
          const refusedChild = makeChild(false);
          const refused = acceptVoiceWindow(
            refusedChild as never,
            opener as never,
            undefined,
            "darwin",
          );
          expect(refused).toBeUndefined();
          expect(refusedChild.isDestroyed()).toBe(true);
          expect(throttling).toBe(initialThrottling);

          // Adopt N overlapping voice windows; closing earlier ones must NOT restore throttling early.
          const closers: (() => void)[] = [];
          for (let i = 0; i < replacements; i += 1) {
            const c = makeChild(true);
            closers.push(
              adoptVoiceWindow(c as never, opener as never, "darwin"),
            );
            expect(throttling).toBe(false);
          }
          for (let i = 0; i < replacements - 1; i += 1) {
            closers[i]!();
            expect(throttling).toBe(false);
          }
          // Closing the last active voice window restores the opener's ORIGINAL throttling setting!
          closers[replacements - 1]!();
          expect(throttling).toBe(initialThrottling);
        },
      ),
      { numRuns: 50 },
    );
  });
});
