// Regression commits: b152feae9, e155bc73d, fa7b0aa5e, d7f6f84e1, 4999b196b, 9b702999b
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { InstallerEvent } from "./events.js";
import { renameRetrying } from "./fs-retry.js";
import { ensureLocalmodelsTool } from "./localmodels-tool.js";
import {
  darwinProcessIdentity,
  parseDarwinLeaseLine,
  windowsLeaseTree,
  type WindowsProcess,
  type WindowsSnapshot,
} from "./native-process-identity.js";
import {
  nativeConfigurationChanged,
  nativeSupervisorsStale,
  startNativeProcess,
  stopNativeProcess,
  windowsOrphans,
} from "./native-process.js";
import { runProcess, windowsTreeTermination } from "./process.js";
import { REGION_SCHEMA, regionFile } from "./region.js";
import {
  createWindowsPrivateClient,
  type WindowsPrivateWorkerOptions,
} from "./windows-private.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }),
  );
});

async function makeTempDir(prefix = "linger-proc-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildMinimalKitTarGz(
  entries: readonly { name: string; content: string; mode?: number }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write(
      `${(entry.mode ?? 0o644).toString(8).padStart(7, "0")}\0`,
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
  return gzipSync(Buffer.concat(blocks));
}

describe("ensureLocalmodelsTool singleflight abort and listener isolation (b152feae9)", () => {
  const sha256Hex = (data: string | Buffer) =>
    createHash("sha256").update(data).digest("hex");

  function makeKitArchive() {
    const manifest = {
      schemaVersion: 1,
      platform: process.platform,
      arch: process.arch,
      sourceCommit: "a".repeat(40),
      python: "python/python",
      moduleDir: "modules",
      assets: {
        "python/python": sha256Hex("python"),
        "modules/localmodels/__init__.py": sha256Hex("package"),
      },
    };
    const manifestBody = JSON.stringify(manifest);
    const bytes = buildMinimalKitTarGz([
      { name: "package/tool.json", content: manifestBody, mode: 0o600 },
      { name: "package/python/python", content: "python", mode: 0o700 },
      {
        name: "package/modules/localmodels/__init__.py",
        content: "package",
        mode: 0o644,
      },
    ]);
    const source = {
      url: "https://releases.example.org/kit.tgz",
      sha256: sha256Hex(bytes),
      bytes: bytes.length,
      manifestSha256: sha256Hex(manifestBody),
      sourceCommit: "a".repeat(40),
    };
    return { bytes, source };
  }

  it("isolates per-caller aborts, refcounts shared listeners, isolates throwing sinks, and aborts shared fetch only when all callers abort", async () => {
    const { bytes, source } = makeKitArchive();

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            abort: fc.boolean(),
            throwingListener: fc.boolean(),
            shareListener: fc.boolean(),
          }),
          { minLength: 2, maxLength: 5 },
        ),
        async (callers) => {
          const home = await makeTempDir("linger-sf-");
          await mkdir(path.dirname(regionFile(home)), { recursive: true });
          await writeFile(
            regionFile(home),
            JSON.stringify({
              schema: REGION_SCHEMA,
              region: "global",
              resolved_at: new Date().toISOString(),
              method: "probe",
            }),
          );

          let fetchCount = 0;
          let sharedSignal: AbortSignal | undefined;
          let releaseFetch!: () => void;
          let fetchStarted!: () => void;
          const startedPromise = new Promise<void>((resolve) => {
            fetchStarted = resolve;
          });

          const fetcher: typeof fetch = async (_url, init) => {
            fetchCount += 1;
            sharedSignal = init?.signal ?? undefined;
            fetchStarted();
            await new Promise<void>((resolve, reject) => {
              releaseFetch = resolve;
              init?.signal?.addEventListener(
                "abort",
                () =>
                  reject(
                    init.signal?.reason ??
                      new DOMException("Aborted", "AbortError"),
                  ),
                { once: true },
              );
            });
            return new Response(new Uint8Array(bytes));
          };

          const sharedEvents: InstallerEvent[] = [];
          const sharedListener = (event: InstallerEvent) => {
            sharedEvents.push(event);
          };
          const perCallerEvents: InstallerEvent[][] = callers.map(() => []);
          const controllers = callers.map(() => new AbortController());

          const promises = callers.map((spec, idx) => {
            const onEvent = spec.throwingListener
              ? () => {
                  throw new Error(`listener-${idx}-boom`);
                }
              : spec.shareListener
                ? sharedListener
                : (event: InstallerEvent) => {
                    perCallerEvents[idx]!.push(event);
                  };
            return ensureLocalmodelsTool(
              home,
              { signal: controllers[idx]!.signal, onEvent },
              { source, fetcher },
            );
          });

          await startedPromise;
          expect(fetchCount).toBe(1);

          // Abort every caller marked with abort=true.
          const allAbort = callers.every((c) => c.abort);
          callers.forEach((spec, idx) => {
            if (spec.abort) {
              controllers[idx]!.abort(new Error(`caller-${idx}-abort`));
            }
          });

          if (allAbort) {
            const settled = await Promise.allSettled(promises);
            expect(settled.every((r) => r.status === "rejected")).toBe(true);
            expect(sharedSignal?.aborted).toBe(true);
            // Evicted in-flight entry allows a fresh caller to start fetch #2 cleanly.
            const nextRes = await ensureLocalmodelsTool(
              home,
              {},
              {
                source,
                fetcher: async () => {
                  fetchCount += 1;
                  return new Response(new Uint8Array(bytes));
                },
              },
            );
            expect(fetchCount).toBe(2);
            expect(nextRes.sourceCommit).toBe(source.sourceCommit);
          } else {
            // Wait a microtask for aborted callers to reject; shared fetch must remain alive.
            await Promise.allSettled(
              promises.filter((_, idx) => callers[idx]!.abort),
            );
            expect(sharedSignal?.aborted).toBe(false);
            releaseFetch();
            const settled = await Promise.allSettled(promises);
            callers.forEach((spec, idx) => {
              const outcome = settled[idx]!;
              if (spec.abort) {
                expect(outcome.status).toBe("rejected");
              } else {
                expect(outcome.status).toBe("fulfilled");
                if (outcome.status === "fulfilled") {
                  expect(outcome.value.sourceCommit).toBe(source.sourceCommit);
                }
              }
            });
            expect(fetchCount).toBe(1);
            // If at least one non-aborting non-throwing caller used sharedListener,
            // it must remain subscribed until completion despite aborted peer refs.
            const hasSurvivingShared = callers.some(
              (c) => !c.abort && !c.throwingListener && c.shareListener,
            );
            if (hasSurvivingShared) {
              expect(sharedEvents.length).toBeGreaterThan(0);
            }
          }
        },
      ),
      { numRuns: 14 },
    );
  });
});

describe("windowsLeaseTree and windowsOrphans graph invariants (b152feae9)", () => {
  const leaseHex = "f".repeat(64);
  const rootDir = "C:\\Users\\test\\linger";

  it("windowsLeaseTree terminates on cycles, never descends from created<=0 or into older children, and excludes inspection commands", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.array(
          fc.record({
            pid: fc.integer({ min: 100, max: 140 }),
            parentIdx: fc.integer({ min: 0, max: 10 }),
            created: fc.oneof(
              fc.constantFrom(-1, 0),
              fc.integer({ min: 1, max: 500 }),
            ),
            isInspector: fc.boolean(),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (ownerCreatedMode, rawNodes) => {
          const ownerCreated = ownerCreatedMode === 0 ? 0 : 100;
          const owner: WindowsProcess = {
            pid: 50,
            parent: 1,
            created: ownerCreated,
            command: `node.exe native-process-worker.mjs ${rootDir}\\native\\processes\\web.${leaseHex}.job`,
          };
          const processes: WindowsProcess[] = [owner];
          const usedPids = new Set([50]);

          for (const node of rawNodes) {
            if (usedPids.has(node.pid)) continue;
            usedPids.add(node.pid);
            const parent = processes[node.parentIdx % processes.length]!.pid;
            const command = node.isInspector
              ? node.pid % 2 === 0
                ? "powershell.exe -Command Get-CimInstance Win32_Process"
                : "linger-computer-daemon.exe platform snapshot"
              : `node.exe worker-${node.pid}.js`;
            processes.push({
              pid: node.pid,
              parent,
              created: node.created,
              command,
            });
          }

          // Inject an explicit parent cycle among non-owner processes if >= 3 exist.
          if (processes.length >= 3) {
            processes[1]!.parent = processes[2]!.pid;
          }

          const tree = windowsLeaseTree(processes, leaseHex);
          // No duplicates; owner is always first.
          const pids = tree.map((p) => p.pid);
          expect(new Set(pids).size).toBe(pids.length);
          expect(tree[0]).toBe(owner);

          // If owner.created <= 0, no children may ever be descended.
          if (ownerCreated <= 0) {
            expect(tree).toEqual([owner]);
          }

          const byPid = new Map(tree.map((p) => [p.pid, p]));
          for (const entry of tree.slice(1)) {
            // Inspection commands must never appear.
            expect(entry.command).not.toContain(
              "Get-CimInstance Win32_Process",
            );
            expect(entry.command).not.toMatch(
              /linger-computer-daemon.*platform/i,
            );
            const parent = byPid.get(entry.parent);
            expect(parent).toBeDefined();
            expect(parent!.created).toBeGreaterThan(0);
            expect(entry.created).toBeGreaterThanOrEqual(parent!.created);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("windowsOrphans never targets self, ancestors of self, or active leased trees, respects created guards, and orders deepest-first", () => {
    const activeLease = "a".repeat(64);
    const orphanLease = "b".repeat(64);

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1 }),
        fc.boolean(),
        fc.array(
          fc.record({
            pid: fc.integer({ min: 400, max: 430 }),
            parentKind: fc.constantFrom<
              "orphan_sup" | "orphan_child" | "active_sup" | "self"
            >("orphan_sup", "orphan_child", "active_sup", "self"),
            created: fc.oneof(
              fc.constant(0),
              fc.integer({ min: 10, max: 500 }),
            ),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (orphanSupCreatedFlag, listenerOnOrphanPort, extras) => {
          const selfAncestor: WindowsProcess = {
            pid: 10,
            parent: 1,
            created: 50,
            command: `${rootDir}\\desktop.exe`,
          };
          const selfProc: WindowsProcess = {
            pid: 11,
            parent: 10,
            created: 60,
            command: `${rootDir}\\installer.exe`,
          };
          const activeSup: WindowsProcess = {
            pid: 100,
            parent: 1,
            created: 100,
            command: `node.exe native-process-worker.mjs ${rootDir}\\native\\processes\\teamhub.${activeLease}.job`,
          };
          const activeChild: WindowsProcess = {
            pid: 101,
            parent: 100,
            created: 120,
            command: `${rootDir}\\teamhub.exe`,
          };
          const orphanSup: WindowsProcess = {
            pid: 200,
            parent: 1,
            created: orphanSupCreatedFlag === 0 ? 0 : 150,
            command: `node.exe native-process-worker.mjs ${rootDir}\\native\\processes\\web.${orphanLease}.job`,
          };
          const orphanChild: WindowsProcess = {
            pid: 201,
            parent: 200,
            created: 200,
            command: `${rootDir}\\web.exe`,
          };

          const processes: WindowsProcess[] = [
            selfAncestor,
            selfProc,
            activeSup,
            activeChild,
            orphanSup,
            orphanChild,
          ];
          const seen = new Set(processes.map((p) => p.pid));
          for (const extra of extras) {
            if (seen.has(extra.pid)) continue;
            seen.add(extra.pid);
            const parent =
              extra.parentKind === "orphan_sup"
                ? orphanSup.pid
                : extra.parentKind === "orphan_child"
                  ? orphanChild.pid
                  : extra.parentKind === "active_sup"
                    ? activeSup.pid
                    : selfProc.pid;
            processes.push({
              pid: extra.pid,
              parent,
              created: extra.created,
              command: `${rootDir}\\worker-${extra.pid}.exe`,
            });
          }

          const listeners = new Map<number, number>();
          if (listenerOnOrphanPort) {
            listeners.set(3000, orphanChild.pid);
          }
          const snapshot: WindowsSnapshot = { processes, listeners };
          const records = [
            {
              pid: activeSup.pid,
              birth: `win32:${activeSup.pid}:${activeSup.created}`,
              lease: activeLease,
            },
          ];

          const result = windowsOrphans(snapshot, records, {
            root: rootDir,
            ports: [3000],
            paths: [rootDir],
            self: selfProc.pid,
          });

          // Deduplicated.
          expect(new Set(result).size).toBe(result.length);
          // Never includes self, ancestors of self, or active recorded tree.
          expect(result).not.toContain(selfProc.pid);
          expect(result).not.toContain(selfAncestor.pid);
          expect(result).not.toContain(activeSup.pid);
          expect(result).not.toContain(activeChild.pid);
          // Orphan supervisor itself is always reclaimed.
          expect(result).toContain(orphanSup.pid);
          // If orphanSup.created <= 0 and not listening, orphanChild cannot be reached via orphanSup!
          if (orphanSup.created <= 0 && !listenerOnOrphanPort) {
            expect(result).not.toContain(orphanChild.pid);
          }
          // When both orphanChild and orphanSup are reclaimed from orphanSup's tree (created > 0),
          // deepest-first order places orphanChild before orphanSup.
          if (
            orphanSup.created > 0 &&
            result.includes(orphanChild.pid) &&
            result.includes(orphanSup.pid)
          ) {
            expect(result.indexOf(orphanChild.pid)).toBeLessThan(
              result.indexOf(orphanSup.pid),
            );
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("windowsTreeTermination and runProcess settlement invariants (b152feae9)", () => {
  it("windowsTreeTermination validates pid, skips exited processes, and always returns a rooted taskkill.exe path", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.oneof(
            fc.constantFrom(
              -10,
              -1,
              0,
              1.5,
              Number.NaN,
              Number.POSITIVE_INFINITY,
            ),
            fc.integer({ min: 1, max: 100_000 }),
          ),
          { nil: undefined },
        ),
        fc.option(fc.integer({ min: 0, max: 255 }), { nil: null }),
        fc.option(fc.constantFrom<NodeJS.Signals>("SIGTERM", "SIGKILL"), {
          nil: null,
        }),
        fc.option(fc.constantFrom("", "D:\\Win", "C:\\Windows"), {
          nil: undefined,
        }),
        (pid, exitCode, signalCode, systemRoot) => {
          const child = { pid, exitCode, signalCode };
          if (pid === undefined || exitCode !== null || signalCode !== null) {
            expect(windowsTreeTermination(child, systemRoot)).toBeUndefined();
            return;
          }
          if (!Number.isSafeInteger(pid) || pid <= 0) {
            expect(() => windowsTreeTermination(child, systemRoot)).toThrow(
              "Invalid owned process identifier",
            );
            return;
          }
          const result = windowsTreeTermination(child, systemRoot);
          expect(result).toBeDefined();
          expect(path.win32.isAbsolute(result!.command)).toBe(true);
          expect(result!.command).toMatch(/\\System32\\taskkill\.exe$/);
          if (!systemRoot) {
            expect(result!.command).toBe("C:\\Windows\\System32\\taskkill.exe");
          }
          expect(result!.args).toEqual(["/PID", String(pid), "/T", "/F"]);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("runProcess settles promptly under abort/timeout even with detached grandchildren holding stdio open and preserves the first failure", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"abort" | "timeout" | "callback_throw">(
          "abort",
          "timeout",
          "callback_throw",
        ),
        async (mode) => {
          const controller = new AbortController();
          // Direct child spawns a detached grandchild inheriting stdout, prints READY, then waits.
          const script = [
            "const { spawn } = require('node:child_process');",
            "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { detached: true, stdio: ['ignore', 1, 2] });",
            "gc.unref();",
            "process.stdout.write('READY\\n');",
            "setInterval(() => {}, 1000);",
          ].join(" ");

          const startedAt = performance.now();
          let caught: unknown;
          try {
            await runProcess(process.execPath, ["-e", script], {
              signal: controller.signal,
              ...(mode === "timeout" ? { timeoutMs: 120 } : {}),
              onOutput: (chunk) => {
                if (chunk.includes("READY")) {
                  if (mode === "abort") {
                    controller.abort();
                  } else if (mode === "callback_throw") {
                    throw new Error("first-callback-error");
                  }
                }
              },
            });
          } catch (error) {
            caught = error;
          }
          const elapsed = performance.now() - startedAt;
          // Must settle well before the 5000ms grandchild exits.
          expect(elapsed).toBeLessThan(2_500);
          expect(caught).toBeInstanceOf(Error);
          if (mode === "abort") {
            expect((caught as Error).name).toBe("AbortError");
          } else if (mode === "timeout") {
            expect((caught as { code?: unknown }).code).toBe("COMMAND_TIMEOUT");
          } else {
            expect((caught as Error).message).toBe("first-callback-error");
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});

describe("renameRetrying backoff, timeout, and abort invariants (b152feae9)", () => {
  it("retries only win32 lock errors with capped exponential backoff, preserves timeout error metadata, and aborts sleeps immediately", async () => {
    const lockCodes = ["EPERM", "EACCES", "EBUSY"] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<NodeJS.Platform>("win32", "darwin", "linux"),
        fc.array(
          fc.constantFrom<"EPERM" | "EACCES" | "EBUSY" | "ENOENT" | "EXDEV">(
            "EPERM",
            "EACCES",
            "EBUSY",
            "ENOENT",
            "EXDEV",
          ),
          { minLength: 1, maxLength: 8 },
        ),
        fc.integer({ min: 40, max: 4000 }),
        fc.constantFrom<"none" | "before" | "mid_sleep">(
          "none",
          "before",
          "mid_sleep",
        ),
        async (platform, errors, timeoutMs, abortMode) => {
          let clock = 1_000;
          const sleeps: number[] = [];
          let attemptIdx = 0;
          const controller = new AbortController();
          if (abortMode === "before") {
            controller.abort(new DOMException("Pre-aborted", "AbortError"));
          }

          let caught: unknown;
          try {
            await renameRetrying("/tmp/from", "/tmp/to", {
              platform,
              timeoutMs,
              signal: controller.signal,
              now: () => clock,
              rename: async () => {
                if (attemptIdx < errors.length) {
                  const code = errors[attemptIdx++]!;
                  throw Object.assign(new Error(`fail-${code}`), {
                    code,
                    syscall: "rename",
                    path: "/tmp/from",
                  });
                }
              },
              sleep: async (ms) => {
                sleeps.push(ms);
                if (abortMode === "mid_sleep") {
                  controller.abort(new DOMException("Mid-sleep", "AbortError"));
                  throw controller.signal.reason;
                }
                clock += ms;
              },
            });
          } catch (error) {
            caught = error;
          }

          if (abortMode === "before") {
            expect(attemptIdx).toBe(0);
            expect(sleeps).toEqual([]);
            expect((caught as Error).name).toBe("AbortError");
            return;
          }

          // Every recorded sleep must follow capped exponential sequence 50,100,200,400,800,1000...
          let expectedWait = 50;
          let elapsed = 0;
          for (const slept of sleeps) {
            expect(slept).toBe(expectedWait);
            expect(elapsed + slept).toBeLessThanOrEqual(timeoutMs);
            elapsed += slept;
            expectedWait = Math.min(expectedWait * 2, 1_000);
          }

          const firstErr = errors[0]!;
          const isLock = (lockCodes as readonly string[]).includes(firstErr);
          if (platform !== "win32" || !isLock) {
            expect(sleeps).toEqual([]);
            expect((caught as NodeJS.ErrnoException).code).toBe(firstErr);
          } else if (abortMode === "mid_sleep" && sleeps.length > 0) {
            expect((caught as Error).name).toBe("AbortError");
          } else if (caught) {
            const errnoErr = caught as NodeJS.ErrnoException;
            expect(errnoErr.syscall).toBe("rename");
            expect(errnoErr.path).toBe("/tmp/from");
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("createWindowsPrivateClient queue, spawn throw recovery, and idle teardown invariants (b152feae9)", () => {
  it("resolves every queued request in strict FIFO order across spawn throws, OK/ERR/desync, stdin throws, exits, and re-arms idle teardown", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<
            | "ok"
            | "err"
            | "desync"
            | "spawn_throw"
            | "stdin_throw"
            | "exit"
            | "timeout"
          >(
            "ok",
            "err",
            "desync",
            "spawn_throw",
            "stdin_throw",
            "exit",
            "timeout",
          ),
          { minLength: 1, maxLength: 6 },
        ),
        async (outcomes) => {
          let outcomeIdx = 0;
          let workerAliveCount = 0;
          let killOrEndCount = 0;
          const actualKinds: string[] = [];
          const client = createWindowsPrivateClient({
            timeoutMs: 60,
            idleMs: 20,
            spawnWorker: () => {
              const next = outcomes[outcomeIdx];
              if (next === "spawn_throw") {
                outcomeIdx += 1;
                actualKinds.push("spawn_throw");
                throw Object.assign(new Error("spawn failed"), {
                  code: "ENOENT",
                });
              }
              workerAliveCount += 1;
              const child = new EventEmitter();
              const stdout = new PassThrough();
              type MockWorker = ReturnType<
                NonNullable<WindowsPrivateWorkerOptions["spawnWorker"]>
              >;
              const stdinEmitter = new EventEmitter();
              const stdin = Object.assign(stdinEmitter, {
                writable: true,
                write: (_chunk: unknown) => {
                  const rawAction = outcomes[outcomeIdx++] ?? "ok";
                  // If worker is already warm, treat spawn_throw as a normal ok reply.
                  const action = rawAction === "spawn_throw" ? "ok" : rawAction;
                  actualKinds.push(action);
                  if (action === "stdin_throw") {
                    throw Object.assign(new Error("EPIPE"), { code: "EPIPE" });
                  }
                  if (action === "timeout") {
                    return true;
                  }
                  queueMicrotask(() => {
                    if (action === "ok") {
                      stdout.write("__LINGER_ACL_OK__\n");
                    } else if (action === "err") {
                      stdout.write('__LINGER_ACL_ERR__:{"code":"SYMLINK"}\n');
                    } else if (action === "desync") {
                      stdout.write("unexpected banner\n");
                    } else if (action === "exit") {
                      child.emit("close", 7, null);
                    }
                  });
                  return true;
                },
                end: () => {
                  killOrEndCount += 1;
                  stdout.end();
                },
              });
              const kill = () => {
                killOrEndCount += 1;
                stdout.end();
              };
              return Object.assign(child, {
                stdin,
                stdout,
                kill,
              }) as unknown as MockWorker;
            },
          });

          const completionOrder: number[] = [];
          const results = await Promise.all(
            outcomes.map((_action, idx) =>
              client.execute(`req-${idx}`).then((res) => {
                completionOrder.push(idx);
                return res;
              }),
            ),
          );

          // Strict FIFO completion order.
          expect(completionOrder).toEqual(outcomes.map((_, idx) => idx));
          actualKinds.forEach((action, idx) => {
            const res = results[idx]!;
            if (action === "ok") {
              expect(res.code).toBe(0);
            } else if (action === "err") {
              expect(res.code).toBe(1);
              expect(res.stdout).toBe('{"code":"SYMLINK"}');
            } else {
              expect(res.code).toBe(1);
              expect(res.workerDiagnostic).toMatch(/^worker=/);
            }
          });

          // Idle timer must tear down any still-active worker (proving inFlight === 0).
          if (workerAliveCount > 0) {
            await new Promise((resolve) => setTimeout(resolve, 45));
            expect(killOrEndCount).toBeGreaterThanOrEqual(workerAliveCount);
          }
          client.close();
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("parseDarwinLeaseLine and darwinProcessIdentity invariants (e155bc73d, fa7b0aa5e)", () => {
  const leaseArb = fc
    .string({
      unit: fc.constantFrom(..."0123456789abcdef".split("")),
      minLength: 8,
      maxLength: 16,
    })
    .map((s) => `lease${s}`);

  const nonWsCharArb = fc.constantFrom(
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-=:/.".split(
      "",
    ),
  );

  it("matches only whole whitespace-delimited lease tokens, filters selfPid/foreign UID/zombies, and emits fallback on non-C-locale prefixes", () => {
    fc.assert(
      fc.property(
        leaseArb,
        fc.integer({ min: 2, max: 99_999 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.integer({ min: 100, max: 1000 }),
        fc.constantFrom("S", "Ss", "R+", "Z", "Z+", "ZN"),
        fc.boolean(),
        fc.constantFrom<
          "exact" | "prefix_collide" | "suffix_collide" | "both" | "absent"
        >("exact", "prefix_collide", "suffix_collide", "both", "absent"),
        nonWsCharArb,
        fc.boolean(),
        (
          lease,
          pid,
          uid,
          expectedUid,
          statFlag,
          isSelf,
          tokenMode,
          collisionChar,
          useCLocale,
        ) => {
          const selfPid = isSelf ? pid : pid + 1;
          const marker = `LINGER_NATIVE_PROCESS_LEASE=${lease}`;
          const cmd =
            tokenMode === "exact"
              ? `node app.js ${marker} PATH=/usr/bin`
              : tokenMode === "prefix_collide"
                ? `node app.js ${collisionChar}${marker} PATH=/usr/bin`
                : tokenMode === "suffix_collide"
                  ? `node app.js ${marker}${collisionChar} PATH=/usr/bin`
                  : tokenMode === "both"
                    ? `node app.js ${collisionChar}${marker} ${marker}${collisionChar} ${marker}`
                    : `node app.js OTHER_VAR=1`;

          const prefix = useCLocale
            ? `Wed Nov 18 06:04:14 2026 ${uid} ${pid} ${statFlag}`
            : `2026/11/18 06:04:14 ${uid} ${pid} ${statFlag}`;
          const line = `  ${pid} ${prefix} ${cmd}`;

          const parsed = parseDarwinLeaseLine(
            line,
            lease,
            expectedUid,
            selfPid,
          );
          const hasExact = tokenMode === "exact" || tokenMode === "both";

          if (!hasExact || isSelf) {
            expect(parsed).toBeUndefined();
            return;
          }
          if (!useCLocale) {
            // Unexpected prefix layout must return { pid } without birth for fallback verification.
            expect(parsed).toEqual({ pid });
            return;
          }
          if (uid !== expectedUid || statFlag.startsWith("Z")) {
            expect(parsed).toBeUndefined();
            return;
          }
          const expectedId = darwinProcessIdentity(prefix);
          expect(expectedId).toBeDefined();
          expect(parsed).toEqual({ pid, birth: expectedId!.birth });
        },
      ),
      { numRuns: 150 },
    );

    // Arbitrary random lines must never throw.
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), leaseArb, (line, lease) => {
        const res = parseDarwinLeaseLine(line, lease, 501, 9999);
        expect(res === undefined || typeof res.pid === "number").toBe(true);
      }),
      { numRuns: 80 },
    );
  });
});

describe("native supervisor identity staleness and IPC/SIGTERM lifecycle invariants (d7f6f84e1, 4999b196b, 9b702999b)", () => {
  it("nativeSupervisorsStale safely ignores malformed supervisor records and detects mismatched script/executable/digest on live services", async () => {
    const root = await makeTempDir("linger-stale-");
    const procDir = path.join(root, "native", "processes");
    await mkdir(procDir, { recursive: true, mode: 0o700 });

    // Start one real lightweight service so we can mutate its lease supervisor metadata.
    const opts = {
      root,
      name: "web" as const,
      executable: process.execPath,
      args: ["-e", "setInterval(()=>{}, 1000)"],
      cwd: root,
      env: process.env,
    };
    const started = await startNativeProcess(opts);
    try {
      const recordPath = path.join(procDir, "web.json");
      const originalRaw = await readFile(recordPath, "utf8");
      const original = JSON.parse(originalRaw) as Record<string, unknown>;

      // Freshly started supervisor is NOT stale.
      expect(await nativeSupervisorsStale(root)).toBe(false);
      expect(await nativeConfigurationChanged(opts)).toBe(false);

      const validSup = original.supervisor as {
        script: string;
        executable: string;
        digest: string;
      };

      const malformedSupervisorArb = fc.oneof(
        fc.constant(null),
        fc.array(fc.string(), { maxLength: 3 }),
        fc.string(),
        fc.integer(),
        fc.record({
          script: fc.constant(""),
          executable: fc.constant(validSup.executable),
          digest: fc.constant(validSup.digest),
        }),
        fc.record({
          script: fc.constant(validSup.script),
          executable: fc.constant(""),
          digest: fc.constant(validSup.digest),
        }),
        fc.record({
          script: fc.constant(validSup.script),
          executable: fc.constant(validSup.executable),
          digest: fc.constantFrom(
            "abc",
            "Z".repeat(64),
            "a".repeat(63),
            "a".repeat(65),
          ),
        }),
      );

      const staleMutationArb = fc.constantFrom<
        "missing" | "script" | "executable" | "digest" | "exact"
      >("missing", "script", "executable", "digest", "exact");

      await fc.assert(
        fc.asyncProperty(
          malformedSupervisorArb,
          staleMutationArb,
          fc.string({
            unit: fc.constantFrom(
              ..."abcdefghijklmnopqrstuvwxyz012345".split(""),
            ),
            minLength: 2,
            maxLength: 8,
          }),
          async (badSupervisor, mutation, suffix) => {
            // Malformed supervisor on another slot must never crash nativeSupervisorsStale.
            const badPath = path.join(procDir, "livekit.json");
            await writeFile(
              badPath,
              JSON.stringify({
                ...original,
                name: "livekit",
                supervisor: badSupervisor,
              }),
              { mode: 0o600 },
            );

            const mutated = { ...original };
            if (mutation === "missing") {
              delete mutated.supervisor;
            } else if (mutation === "script") {
              mutated.supervisor = {
                ...validSup,
                script: `${validSup.script}.${suffix}`,
              };
            } else if (mutation === "executable") {
              mutated.supervisor = {
                ...validSup,
                executable: `${validSup.executable}.${suffix}`,
              };
            } else if (mutation === "digest") {
              const altDigest =
                validSup.digest[0] === "0"
                  ? `1${validSup.digest.slice(1)}`
                  : `0${validSup.digest.slice(1)}`;
              mutated.supervisor = { ...validSup, digest: altDigest };
            } else {
              mutated.supervisor = { ...validSup };
            }

            await writeFile(recordPath, JSON.stringify(mutated), {
              mode: 0o600,
            });
            const expectedStale = mutation !== "exact";
            expect(await nativeSupervisorsStale(root)).toBe(expectedStale);
            expect(await nativeConfigurationChanged(opts)).toBe(expectedStale);
            await rm(badPath, { force: true });
          },
        ),
        { numRuns: 15 },
      );

      // Restore original record before stopping cleanly.
      await writeFile(recordPath, originalRaw, { mode: 0o600 });
    } finally {
      await stopNativeProcess(root, "web", 300).catch(() => {});
      expect(started.pid).toBeGreaterThan(0);
    }
  });

  it("startNativeProcess handles rapid startup aborts/disconnects cleanly without uncaught IPC errors or leaked processes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 35 }),
        async (abortDelayMs) => {
          const root = await makeTempDir("linger-ipc-race-");
          const controller = new AbortController();
          const timer =
            abortDelayMs === 0
              ? (controller.abort(new DOMException("Instant", "AbortError")),
                undefined)
              : setTimeout(
                  () =>
                    controller.abort(new DOMException("Race", "AbortError")),
                  abortDelayMs,
                );
          try {
            let outcome: "started" | "aborted" = "started";
            try {
              await startNativeProcess({
                root,
                name: "teamhub",
                executable: process.execPath,
                args: ["-e", "setInterval(()=>{}, 1000)"],
                cwd: root,
                env: process.env,
                signal: controller.signal,
              });
            } catch (error) {
              outcome = "aborted";
              // Must never leak raw ERR_IPC_DISCONNECTED / ERR_IPC_CHANNEL_CLOSED.
              const code = (error as NodeJS.ErrnoException)?.code;
              expect(code).not.toBe("ERR_IPC_DISCONNECTED");
              expect(code).not.toBe("ERR_IPC_CHANNEL_CLOSED");
            }
            if (outcome === "started") {
              await stopNativeProcess(root, "teamhub", 300);
            }
          } finally {
            if (timer) clearTimeout(timer);
            await stopNativeProcess(root, "teamhub", 300).catch(() => {});
          }
        },
      ),
      { numRuns: 4 },
    );
  }, 15_000);
});
