// Regression commits: b152feae9, 8f7a6a05f, 6a26e943f, e155bc73d, fa7b0aa5e
import type { ExecFileException } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface PsResult {
  code: number;
  stdout: string;
}

const mockState = vi.hoisted(() => ({
  psHandler: null as ((args: string[]) => PsResult) | null,
  streamHandler: null as ((args: string[]) => PsResult) | null,
  procEntries: new Map<string, string>(),
  procUids: new Map<string, number>(),
  procPids: [] as string[],
  windowsProcs: null as
    | (() => Promise<
        { pid: number; parent: number; created: number; command: string }[]
      >)
    | null,
}));

vi.mock("node:child_process", () => ({
  execFile: (
    _executable: string,
    args: string[],
    _options: unknown,
    callback: (
      error: ExecFileException | null,
      stdout: string,
      stderr: string,
    ) => void,
  ) => {
    const result = mockState.psHandler
      ? mockState.psHandler(args)
      : { code: 0, stdout: "" };
    const err =
      result.code === 0
        ? null
        : (Object.assign(new Error("ps exited"), {
            code: result.code,
          }) as ExecFileException);
    callback(err, result.stdout, "");
  },
  spawn: (_file: string, args: string[]) => {
    const result = mockState.streamHandler
      ? mockState.streamHandler(args)
      : mockState.psHandler
        ? mockState.psHandler(args)
        : { code: 0, stdout: "" };
    const child = new EventEmitter() as EventEmitter & {
      stdout: Readable;
      stderr: Readable;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = Readable.from([result.stdout]);
    child.stderr = Readable.from([]);
    child.kill = vi.fn();
    child.stdout.on("end", () => {
      queueMicrotask(() => child.emit("close", result.code, null));
    });
    return child;
  },
}));

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (
      target: Parameters<typeof actual.readdir>[0],
      opts?: unknown,
    ) => {
      if (target === "/proc" && mockState.procPids.length > 0) {
        return [...mockState.procPids] as unknown as Awaited<
          ReturnType<typeof actual.readdir>
        >;
      }
      return actual.readdir(
        target,
        opts as Parameters<typeof actual.readdir>[1],
      );
    },
    readFile: async (
      target: Parameters<typeof actual.readFile>[0],
      opts?: unknown,
    ) => {
      if (typeof target === "string" && mockState.procEntries.has(target)) {
        return mockState.procEntries.get(target)! as unknown as Awaited<
          ReturnType<typeof actual.readFile>
        >;
      }
      return actual.readFile(
        target,
        opts as Parameters<typeof actual.readFile>[1],
      );
    },
    stat: async (target: Parameters<typeof actual.stat>[0]) => {
      if (typeof target === "string" && mockState.procUids.has(target)) {
        return {
          uid: mockState.procUids.get(target)!,
        } as Awaited<ReturnType<typeof actual.stat>>;
      }
      return actual.stat(target);
    },
  };
});

vi.mock("./process.js", async (original) => ({
  ...(await original<typeof import("./process.js")>()),
  runProcess: async (_command: string, args: string[]) => {
    const result = mockState.psHandler
      ? mockState.psHandler(args)
      : { code: 0, stdout: "" };
    return { code: result.code, stdout: result.stdout, stderr: "" };
  },
}));

vi.mock("./private-files.js", async (original) => ({
  ...(await original<typeof import("./private-files.js")>()),
  readPrivate: (file: string) => readFile(file, "utf8").catch(() => undefined),
}));

vi.mock("./windows-platform-worker.js", async (original) => ({
  ...(await original<typeof import("./windows-platform-worker.js")>()),
  callWindowsProcessSnapshot: async () => {
    if (!mockState.windowsProcs) return { kind: "unavailable" as const };
    const procs = await mockState.windowsProcs();
    return {
      kind: "ok" as const,
      result: {
        processes: procs.map((p) => ({
          pid: p.pid,
          ppid: p.parent,
          created: String(p.created),
          command: p.command,
        })),
        listeners: [],
      },
    };
  },
}));

const { linuxProcessStates, nativeLeaseProcesses, nativeProcessIdentity } =
  await import("./native-process-identity.js");
const { foldersInUse, NATIVE_PROCESS_REPLACED, stopNativeProcess } =
  await import("./native-process.js");

const originalPlatform = process.platform;
const originalGetuid = process.getuid;
const tempDirs: string[] = [];

beforeEach(() => {
  mockState.psHandler = null;
  mockState.streamHandler = null;
  mockState.procEntries.clear();
  mockState.procUids.clear();
  mockState.procPids = [];
  mockState.windowsProcs = null;
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: originalPlatform });
  process.getuid = originalGetuid;
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix = "linger-posix-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("POSIX supervisor self-exit grace window and descendant drain (8f7a6a05f, 6a26e943f)", () => {
  it("never signals supervisor before descendants exit, skips SIGKILL when supervisor self-exits in grace window, and escalates SIGKILL if stuck", async () => {
    const lease = "c".repeat(64);
    const supervisorPid = 50_001;
    const supervisorBirth = `darwin:Wed:Nov:18:06:04:14:2026:501:${supervisorPid}`;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            pid: fc.integer({ min: 51_000, max: 51_050 }),
            exitOnSigint: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.boolean(),
        fc.integer({ min: 0, max: 2 }),
        async (rawDescendants, supervisorSelfExits, selfExitPollDelay) => {
          Object.defineProperty(process, "platform", { value: "darwin" });
          process.getuid = () => 501;

          const root = await makeTempDir("linger-stop-");
          const procDir = path.join(root, "native", "processes");
          await mkdir(procDir, { recursive: true });
          await writeFile(
            path.join(procDir, "web.json"),
            JSON.stringify({
              schemaVersion: 1,
              name: "web",
              pid: supervisorPid,
              birth: supervisorBirth,
              lease,
              configuration: "a".repeat(64),
            }),
          );

          const descendants = new Map<
            number,
            { birth: string; exitOnSigint: boolean; alive: boolean }
          >();
          for (const d of rawDescendants) {
            if (descendants.has(d.pid)) continue;
            descendants.set(d.pid, {
              birth: `darwin:Wed:Nov:18:06:04:15:2026:501:${d.pid}`,
              exitOnSigint: d.exitOnSigint,
              alive: true,
            });
          }

          let supervisorAlive = true;
          let supervisorGraceChecks = 0;
          const signalsSent: { pid: number; signal: string | number }[] = [];

          const allDescendantsGone = () =>
            [...descendants.values()].every((d) => !d.alive);

          const killSpy = vi
            .spyOn(process, "kill")
            .mockImplementation((pid: number, signal?: string | number) => {
              if (signal === 0) {
                if (pid === supervisorPid) {
                  if (allDescendantsGone() && supervisorSelfExits) {
                    supervisorGraceChecks += 1;
                    if (supervisorGraceChecks > selfExitPollDelay) {
                      supervisorAlive = false;
                    }
                  }
                  if (!supervisorAlive) {
                    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
                  }
                  return true;
                }
                const desc = descendants.get(pid);
                if (!desc?.alive) {
                  throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
                }
                return true;
              }
              signalsSent.push({ pid, signal: signal ?? "SIGTERM" });
              if (pid === supervisorPid) {
                if (signal === "SIGKILL") supervisorAlive = false;
                return true;
              }
              const desc = descendants.get(pid);
              if (!desc || !desc.alive) {
                throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
              }
              if (
                signal === "SIGKILL" ||
                (signal === "SIGINT" && desc.exitOnSigint)
              ) {
                desc.alive = false;
              }
              return true;
            });

          const buildPsRow = (pid: number, birth: string) => {
            const parts = birth.split(":");
            // darwin:Wed:Nov:18:06:04:14:2026:501:<pgid>
            const lstart = `${parts[1]} ${parts[2]} ${parts[3]} ${parts[4]}:${parts[5]}:${parts[6]} ${parts[7]}`;
            return `${pid} ${lstart} ${parts[8]} ${parts[9]} Ss node worker LINGER_NATIVE_PROCESS_LEASE=${lease}`;
          };

          mockState.streamHandler = () => {
            const lines: string[] = [];
            if (supervisorAlive) {
              lines.push(buildPsRow(supervisorPid, supervisorBirth));
            }
            for (const [pid, desc] of descendants) {
              if (desc.alive) lines.push(buildPsRow(pid, desc.birth));
            }
            return { code: 0, stdout: `${lines.join("\n")}\n` };
          };

          mockState.psHandler = (args) => {
            if (args.includes("pid=,uid=,pgid=,stat=")) {
              const rows: string[] = [];
              if (supervisorAlive) {
                rows.push(`${supervisorPid} 501 ${supervisorPid} Ss`);
              }
              for (const [pid, desc] of descendants) {
                if (desc.alive) rows.push(`${pid} 501 ${supervisorPid} Ss`);
              }
              return { code: 0, stdout: `${rows.join("\n")}\n` };
            }
            const pIdx = args.indexOf("-p");
            const pArg = pIdx >= 0 ? args[pIdx + 1]! : "";
            const oIdx = args.indexOf("-o");
            const oArg = oIdx >= 0 ? args[oIdx + 1]! : "";

            if (oArg === "pid=,stat=") {
              const requested = pArg.split(",").map(Number);
              const out = requested
                .filter((pid) =>
                  pid === supervisorPid
                    ? supervisorAlive
                    : Boolean(descendants.get(pid)?.alive),
                )
                .map((pid) => `${pid} Ss`)
                .join("\n");
              return { code: out ? 0 : 1, stdout: out };
            }
            const pid = Number(pArg);
            const birth =
              pid === supervisorPid && supervisorAlive
                ? supervisorBirth
                : descendants.get(pid)?.alive
                  ? descendants.get(pid)!.birth
                  : undefined;
            if (!birth) return { code: 1, stdout: "" };
            if (args[0] === "eww") {
              return {
                code: 0,
                stdout: `node worker LINGER_NATIVE_PROCESS_LEASE=${lease}\n`,
              };
            }
            if (oArg === "stat=") return { code: 0, stdout: "Ss\n" };
            if (oArg.startsWith("lstart=")) {
              const parts = birth.split(":");
              return {
                code: 0,
                stdout: `${parts[1]} ${parts[2]} ${parts[3]} ${parts[4]}:${parts[5]}:${parts[6]} ${parts[7]} ${parts[8]} ${parts[9]} Ss\n`,
              };
            }
            return { code: 0, stdout: "" };
          };

          try {
            // Short interruptMs keeps SIGKILL fallback tests fast.
            await stopNativeProcess(root, "web", 30);

            // Invariant 1: Supervisor is NEVER signalled while any descendant was still signalled later.
            const firstSupSig = signalsSent.findIndex(
              (s) => s.pid === supervisorPid,
            );
            let lastDescSig = -1;
            for (let i = signalsSent.length - 1; i >= 0; i -= 1) {
              if (signalsSent[i]!.pid !== supervisorPid) {
                lastDescSig = i;
                break;
              }
            }
            if (firstSupSig !== -1 && lastDescSig !== -1) {
              expect(firstSupSig).toBeGreaterThan(lastDescSig);
            }

            // Invariant 2: Self-exiting supervisor never receives SIGKILL; stuck supervisor DOES receive SIGKILL.
            const supKills = signalsSent.filter(
              (s) => s.pid === supervisorPid && s.signal === "SIGKILL",
            );
            if (supervisorSelfExits) {
              expect(supKills).toEqual([]);
            } else {
              expect(supKills.length).toBeGreaterThanOrEqual(1);
            }

            // Invariant 3: Never signals any PID outside {supervisorPid} U descendants.
            for (const s of signalsSent) {
              expect(s.pid === supervisorPid || descendants.has(s.pid)).toBe(
                true,
              );
            }
          } finally {
            killSpy.mockRestore();
          }
        },
      ),
      { numRuns: 4 },
    );
  }, 15_000);
});

describe("macOS EPERM/UID isolation, groupLive, and streaming PID deduplication (b152feae9, e155bc73d, fa7b0aa5e)", () => {
  it("isolates foreign-UID and zombie processes under EPERM and fails closed on non-{0,1} exit codes or non-numeric UIDs", async () => {
    const lease = "e".repeat(64);
    const targetPid = 60_123;
    const myUid = 501;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          | "foreign_uid"
          | "own_uid_live"
          | "zombie_state"
          | "ps_uid_exit_2"
          | "ps_uid_non_numeric"
          | "group_foreign_only"
          | "group_own_live"
        >(
          "foreign_uid",
          "own_uid_live",
          "zombie_state",
          "ps_uid_exit_2",
          "ps_uid_non_numeric",
          "group_foreign_only",
          "group_own_live",
        ),
        async (scenario) => {
          Object.defineProperty(process, "platform", { value: "darwin" });
          process.getuid = () => myUid;

          const root = await makeTempDir("linger-eperm-");
          const procDir = path.join(root, "native", "processes");
          await mkdir(procDir, { recursive: true });
          await writeFile(
            path.join(procDir, "teamhub.json"),
            JSON.stringify({
              schemaVersion: 1,
              name: "teamhub",
              pid: targetPid,
              birth: `darwin:Wed:Nov:18:06:04:14:2026:${myUid}:${targetPid}`,
              lease,
              configuration: "b".repeat(64),
            }),
          );

          const killSpy = vi
            .spyOn(process, "kill")
            .mockImplementation((_pid: number, sig?: string | number) => {
              if (sig === 0) {
                if (
                  scenario === "group_foreign_only" ||
                  scenario === "group_own_live"
                ) {
                  throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
                }
                throw Object.assign(new Error("EPERM"), { code: "EPERM" });
              }
              throw new Error(
                "Should never send termination signal to unleased PID",
              );
            });

          mockState.streamHandler = () => ({ code: 0, stdout: "" });
          mockState.psHandler = (args) => {
            if (args[0] === "eww") return { code: 1, stdout: "" };
            if (args.includes("lstart=,uid=,pgid=,stat=")) {
              return { code: 1, stdout: "" };
            }
            if (args.includes("stat=")) {
              return {
                code: 0,
                stdout: scenario === "zombie_state" ? "Z+\n" : "Ss\n",
              };
            }
            if (args.includes("uid=")) {
              if (scenario === "foreign_uid")
                return { code: 0, stdout: "502\n" };
              if (scenario === "own_uid_live")
                return { code: 0, stdout: "501\n" };
              if (scenario === "ps_uid_exit_2") return { code: 2, stdout: "" };
              if (scenario === "ps_uid_non_numeric")
                return { code: 0, stdout: "root?\n" };
              return { code: 1, stdout: "" };
            }
            if (args.includes("pid=,uid=,pgid=,stat=")) {
              if (scenario === "group_foreign_only") {
                return {
                  code: 0,
                  stdout: `${targetPid} 502 ${targetPid} Ss\n${targetPid + 1} 501 ${targetPid} Z\n`,
                };
              }
              if (scenario === "group_own_live") {
                return {
                  code: 0,
                  stdout: `${targetPid + 1} 501 ${targetPid} Ss\n`,
                };
              }
              return { code: 0, stdout: "" };
            }
            return { code: 0, stdout: "" };
          };

          try {
            if (
              scenario === "foreign_uid" ||
              scenario === "zombie_state" ||
              scenario === "group_foreign_only"
            ) {
              // Foreign UID or zombie is NOT treated as our live process -> clean stale record!
              await expect(
                stopNativeProcess(root, "teamhub", 20),
              ).resolves.toBeUndefined();
            } else if (
              scenario === "own_uid_live" ||
              scenario === "group_own_live"
            ) {
              // Same UID live process without lease -> refuse with NATIVE_PROCESS_REPLACED!
              await expect(
                stopNativeProcess(root, "teamhub", 20),
              ).rejects.toMatchObject({ code: NATIVE_PROCESS_REPLACED });
            } else {
              // Non-{0,1} exit code or malformed UID must fail closed by throwing!
              await expect(
                stopNativeProcess(root, "teamhub", 20),
              ).rejects.toThrow(/ownership could not be inspected/i);
            }
          } finally {
            killSpy.mockRestore();
          }
        },
      ),
      { numRuns: 21 },
    );
  });

  it("nativeLeaseProcesses deduplicates repeated PIDs from streamed macOS ps output and enforces token boundaries", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 70_000, max: 79_999 }), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.integer({ min: 2, max: 4 }),
        async (pids, repeats) => {
          Object.defineProperty(process, "platform", { value: "darwin" });
          process.getuid = () => 501;
          const lease = "9".repeat(64);
          const marker = `LINGER_NATIVE_PROCESS_LEASE=${lease}`;

          const lines: string[] = [];
          for (const pid of pids) {
            for (let r = 0; r < repeats; r++) {
              lines.push(
                `${pid} Wed Nov 18 06:04:14 2026 501 ${pid} Ss node svc ${marker}`,
              );
            }
          }
          // Add colliding prefix/suffix PIDs that must NOT match.
          lines.push(
            `88881 Wed Nov 18 06:04:14 2026 501 88881 Ss node svc OTHER_${marker}`,
          );
          lines.push(
            `88882 Wed Nov 18 06:04:14 2026 501 88882 Ss node svc ${marker}EXTRA`,
          );

          mockState.streamHandler = () => ({
            code: 0,
            stdout: `${lines.join("\n")}\n`,
          });

          const found = await nativeLeaseProcesses(lease);
          const foundPids = found.map((entry) => entry.pid);
          expect(new Set(foundPids).size).toBe(foundPids.length);
          expect(foundPids.sort((a, b) => a - b)).toEqual(
            [...pids].sort((a, b) => a - b),
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("Linux /proc/<pid>/stat parser & Windows foldersInUse invariants (b152feae9)", () => {
  it("linuxProcessStates and nativeProcessIdentity handle spaces/parens in comm, reject missing ')', non-numeric fields, and zombies", async () => {
    const lease = "7".repeat(64);

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("node (worker) 1", "weird))name (2)", "plain"),
        fc.constantFrom<
          "valid" | "missing_paren" | "bad_pgid" | "bad_start" | "zombie"
        >("valid", "missing_paren", "bad_pgid", "bad_start", "zombie"),
        fc.integer({ min: 200, max: 9000 }),
        async (comm, variant, pid) => {
          Object.defineProperty(process, "platform", { value: "linux" });
          process.getuid = () => 1000;

          mockState.procPids = [String(pid)];
          mockState.procUids.clear();
          mockState.procEntries.clear();
          mockState.procUids.set(`/proc/${pid}`, 1000);

          const stateChar = variant === "zombie" ? "Z" : "S";
          const pgidField = variant === "bad_pgid" ? "notnum" : String(pid);
          const startField = variant === "bad_start" ? "abc" : "123456";
          // Fields after ") ": 0=state, 1=ppid, 2=pgrp, ..., 19=starttime
          const tailFields = Array.from({ length: 22 }, () => "0");
          tailFields[0] = stateChar;
          tailFields[1] = "1";
          tailFields[2] = pgidField;
          tailFields[19] = startField;

          const statLine =
            variant === "missing_paren"
              ? `${pid} (${comm.replaceAll(")", "")} ${tailFields.join(" ")}`
              : `${pid} (${comm}) ${tailFields.join(" ")}`;

          mockState.procEntries.set(`/proc/${pid}/stat`, statLine);
          mockState.procEntries.set(
            `/proc/${pid}/status`,
            "Name:\tnode\nUid:\t1000\t1000\n",
          );
          mockState.procEntries.set(
            `/proc/${pid}/environ`,
            `FOO=1\0LINGER_NATIVE_PROCESS_LEASE=${lease}\0BAR=2`,
          );

          const states = await linuxProcessStates(true);
          for (const s of states) {
            expect(Number.isSafeInteger(s.group)).toBe(true);
            expect(Number.isNaN(s.group)).toBe(false);
          }
          if (variant === "missing_paren" || variant === "bad_pgid") {
            expect(states).toEqual([]);
          } else {
            expect(states).toEqual([{ pid, group: pid, state: stateChar }]);
          }

          const identity = await nativeProcessIdentity(pid, lease, true);
          if (variant === "valid") {
            expect(identity).toBe(`linux:1000:${startField}`);
          } else {
            expect(identity).toBeUndefined();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("foldersInUse matches Windows paths case-insensitively across slash directions/trailing separators and fails closed when listing throws", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "C:\\Linger\\App",
          "c:/linger/app",
          "C:\\LINGER\\APP\\\\",
          "c:/Linger/App///",
        ),
        fc.constantFrom(
          "C:\\Linger\\App\\bin\\node.exe",
          "c:/linger/app/bin/node.exe",
          "C:\\LINGER\\APP\\BIN\\NODE.EXE",
        ),
        fc.boolean(),
        async (folderInput, cmdLine, listingThrows) => {
          Object.defineProperty(process, "platform", { value: "win32" });
          const otherFolder = "D:\\Other\\Unused";

          mockState.windowsProcs = async () => {
            if (listingThrows) throw new Error("CIM unavailable");
            return [{ pid: 1234, parent: 1, created: 1000, command: cmdLine }];
          };

          const inUse = await foldersInUse([folderInput, otherFolder]);
          if (listingThrows) {
            // Fail closed: every folder counts as in use.
            expect(inUse).toEqual(new Set([folderInput, otherFolder]));
          } else {
            expect(inUse.has(folderInput)).toBe(true);
            expect(inUse.has(otherFolder)).toBe(false);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
