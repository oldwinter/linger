import type { ExecFileException } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface PsResult {
  code: number;
  stdout: string;
  timedOut?: boolean;
}

const calls = vi.hoisted(
  () =>
    [] as Array<{
      args: string[];
      env: NodeJS.ProcessEnv;
      timeout?: number;
      signal?: AbortSignal;
    }>,
);
const spawnCalls = vi.hoisted(
  () => [] as Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }>,
);
const output = vi.hoisted(() => ({
  identity: "",
  environment: "",
  stream: "",
  psHandler: null as ((args: string[]) => PsResult) | null,
}));
vi.mock("node:child_process", () => ({
  execFile: (
    _executable: string,
    args: string[],
    options: {
      env: NodeJS.ProcessEnv;
      timeout?: number;
      signal?: AbortSignal;
    },
    callback: (error: ExecFileException | null, stdout: string) => void,
  ) => {
    calls.push({
      args,
      env: options.env,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (output.psHandler) {
      const result = output.psHandler(args);
      if (result.timedOut) {
        const timeoutErr: ExecFileException = Object.assign(
          new Error("timed out"),
          {
            cmd: "/bin/ps",
            killed: true,
            signal: "SIGTERM" as const,
          },
        );
        callback(timeoutErr, "");
        return;
      }
      const error =
        result.code === 0
          ? null
          : (Object.assign(new Error("ps exited"), {
              code: result.code,
            }) as ExecFileException);
      callback(error, result.stdout);
      return;
    }
    callback(null, args[0] === "eww" ? output.environment : output.identity);
  },
  spawn: (
    file: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
  ) => {
    spawnCalls.push({ file, args, env: options.env });
    const result = output.psHandler
      ? output.psHandler(args)
      : { code: 0, stdout: output.stream };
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
vi.mock("./process.js", async (original) => ({
  ...(await original<typeof import("./process.js")>()),
  runProcess: async (_command: string, args: string[]) => {
    calls.push({ args, env: {} });
    if (output.psHandler) {
      const result = output.psHandler(args);
      return { code: result.code, stdout: result.stdout, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
}));
vi.mock("./private-files.js", async (original) => ({
  ...(await original<typeof import("./private-files.js")>()),
  readPrivate: (file: string) => readFile(file, "utf8").catch(() => undefined),
}));

const {
  darwinProcessIdentity,
  nativeLeaseProcesses,
  nativeProcessIdentity,
  parseDarwinLeaseLine,
  posixLivePids,
} = await import("./native-process-identity.js");
const { NATIVE_PROCESS_REPLACED, inspectNativeProcess, stopNativeProcess } =
  await import("./native-process.js");

const lease = "a".repeat(64);
// What ps prints for lstart on a zh-CN Mac: four fields, not five.
const zhStart = `${String.fromCodePoint(0x4e09)} 11${String.fromCodePoint(0x6708)}/18 06:04:14 2026`;

describe("darwinProcessIdentity", () => {
  it("keeps the C-locale birth every recorded identity uses", () => {
    expect(
      darwinProcessIdentity("Wed Nov 18 06:04:14 2026   501 73285 Ss\n"),
    ).toEqual({
      birth: "darwin:Wed:Nov:18:06:04:14:2026:501:73285",
      uid: 501,
      group: 73285,
      state: "Ss",
    });
  });

  it("reads uid, group and state after a localized start time", () => {
    expect(darwinProcessIdentity(`${zhStart}   501 73285 Ss`)).toMatchObject({
      uid: 501,
      group: 73285,
      state: "Ss",
    });
  });

  it("rejects a line without numeric uid and group", () => {
    expect(darwinProcessIdentity("Wed Nov 18 06:04:14 2026")).toBeUndefined();
  });
});

describe("nativeProcessIdentity on macOS", () => {
  const platform = process.platform;
  const getuid = process.getuid;
  beforeEach(() => {
    calls.length = 0;
    spawnCalls.length = 0;
    output.stream = "";
    output.psHandler = null;
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.getuid = () => 501;
    process.env.LC_ALL = "zh_CN.UTF-8";
    process.env.LANG = "zh_CN.UTF-8";
    process.env.LINGER_NATIVE_PROCESS_LEASE = lease;
  });
  afterEach(() => {
    output.psHandler = null;
    Object.defineProperty(process, "platform", { value: platform });
    process.getuid = getuid;
    delete process.env.LC_ALL;
    delete process.env.LANG;
    delete process.env.LINGER_NATIVE_PROCESS_LEASE;
  });

  it("runs every ps in the C locale without the lease", async () => {
    output.identity = "Wed Nov 18 06:04:14 2026   501 73285 Ss\n";
    output.environment = `node worker.mjs LINGER_NATIVE_PROCESS_LEASE=${lease}\n`;
    await expect(nativeProcessIdentity(73285, lease)).resolves.toBe(
      "darwin:Wed:Nov:18:06:04:14:2026:501:73285",
    );
    expect(calls).toHaveLength(2);
    for (const { env } of calls) {
      expect(env).toMatchObject({ LC_ALL: "C", LANG: "C" });
      expect(env.LINGER_NATIVE_PROCESS_LEASE).toBeUndefined();
    }
  });

  it("verifies a process whose start time still prints localized", async () => {
    output.identity = `${zhStart}   501 73285 Ss\n`;
    output.environment = `node worker.mjs LINGER_NATIVE_PROCESS_LEASE=${lease}\n`;
    await expect(nativeProcessIdentity(73285, lease)).resolves.toBe(
      `darwin:${zhStart.split(" ").join(":")}:501:73285`,
    );
  });

  it("streams macOS user processes in one ps ewwx call and filters uid, self, and zombies", async () => {
    output.stream = [
      `  73285 Wed Nov 18 06:04:14 2026       501 73285 Ss   node worker.mjs LINGER_NATIVE_PROCESS_LEASE=${lease}`,
      `  73286 Wed Nov 18 06:04:15 2026       501 73285 S    /opt/postgres/bin/postgres LINGER_NATIVE_PROCESS_LEASE=${lease}`,
      `  73287 Wed Nov 18 06:04:16 2026       501 73285 Z    defunct LINGER_NATIVE_PROCESS_LEASE=${lease}`,
      `  73288 Wed Nov 18 06:04:17 2026         0 73288 Ss   root-proc LINGER_NATIVE_PROCESS_LEASE=${lease}`,
      `  ${process.pid} Wed Nov 18 06:04:18 2026       501 ${process.pid} S    self LINGER_NATIVE_PROCESS_LEASE=${lease}`,
      `  73289 Wed Nov 18 06:04:19 2026       501 73289 S    unrelated-browser-tab`,
      "",
    ].join("\n");

    await expect(nativeLeaseProcesses(lease)).resolves.toEqual([
      { pid: 73285, birth: "darwin:Wed:Nov:18:06:04:14:2026:501:73285" },
      { pid: 73286, birth: "darwin:Wed:Nov:18:06:04:15:2026:501:73285" },
    ]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]).toMatchObject({
      file: "/bin/ps",
      args: [
        "ewwx",
        "-U",
        "501",
        "-o",
        "pid=,lstart=,uid=,pgid=,stat=,command=",
      ],
    });
    expect(spawnCalls[0]?.env).toMatchObject({ LC_ALL: "C", LANG: "C" });
    expect(spawnCalls[0]?.env.LINGER_NATIVE_PROCESS_LEASE).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("falls back to single-PID verification if a lease line has an unexpected date layout", async () => {
    output.stream = `  73290 ${zhStart} 501 73290 S node worker.mjs LINGER_NATIVE_PROCESS_LEASE=${lease}\n`;
    output.identity = "Wed Nov 18 06:04:14 2026   501 73290 S\n";
    output.environment = `node worker.mjs LINGER_NATIVE_PROCESS_LEASE=${lease}\n`;
    await expect(nativeLeaseProcesses(lease)).resolves.toEqual([
      { pid: 73290, birth: "darwin:Wed:Nov:18:06:04:14:2026:501:73290" },
    ]);
    expect(calls).toHaveLength(2);
  });
});

describe("parseDarwinLeaseLine", () => {
  it("extracts pid and C-locale birth for valid user lines", () => {
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026       502 9100 S    node app.js LINGER_NATIVE_PROCESS_LEASE=${lease}`,
        lease,
        502,
        1,
      ),
    ).toEqual({
      pid: 9101,
      birth: "darwin:Thu:Nov:26:03:43:27:2026:502:9100",
    });
  });

  it("ignores lines without the lease, zombies, other UIDs, and self", () => {
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 502 9100 S node app.js`,
        lease,
        502,
        1,
      ),
    ).toBeUndefined();
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 502 9100 Z node app.js LINGER_NATIVE_PROCESS_LEASE=${lease}`,
        lease,
        502,
        1,
      ),
    ).toBeUndefined();
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 0 9100 S node app.js LINGER_NATIVE_PROCESS_LEASE=${lease}`,
        lease,
        502,
        1,
      ),
    ).toBeUndefined();
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 502 9100 S node app.js LINGER_NATIVE_PROCESS_LEASE=${lease}`,
        lease,
        502,
        9101,
      ),
    ).toBeUndefined();
    // Prefix or suffix collisions on the lease token must not match.
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 502 9100 S node app.js LINGER_NATIVE_PROCESS_LEASE=${lease}extra`,
        lease,
        502,
        1,
      ),
    ).toBeUndefined();
    expect(
      parseDarwinLeaseLine(
        `  9101 Thu Nov 26 03:43:27 2026 502 9100 S node app.js OTHER_LINGER_NATIVE_PROCESS_LEASE=${lease}`,
        lease,
        502,
        1,
      ),
    ).toBeUndefined();
  });
});

describe("posixLivePids on macOS", () => {
  const platform = process.platform;
  beforeEach(() => {
    calls.length = 0;
    output.psHandler = null;
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.env.LINGER_NATIVE_PROCESS_LEASE = lease;
  });
  afterEach(() => {
    output.psHandler = null;
    Object.defineProperty(process, "platform", { value: platform });
    delete process.env.LINGER_NATIVE_PROCESS_LEASE;
  });

  it("checks targeted PIDs in one ps call, excluding zombies and preserving C locale without lease", async () => {
    output.psHandler = () => ({
      code: 0,
      stdout: "  101 Ss\n  102 Z+\n  103 R\n",
    });
    const live = await posixLivePids([101, 102, 103, 101]);
    expect([...live].sort((a, b) => a - b)).toEqual([101, 103]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["-p", "101,102,103", "-o", "pid=,stat="]);
    expect(calls[0]?.env).toMatchObject({ LC_ALL: "C", LANG: "C" });
    expect(calls[0]?.env.LINGER_NATIVE_PROCESS_LEASE).toBeUndefined();
  });

  it("returns an empty set when ps exits 1 because none of the PIDs exist", async () => {
    output.psHandler = () => ({ code: 1, stdout: "" });
    expect(await posixLivePids([99998, 99999])).toEqual(new Set());
  });
});

interface SimulatedDarwinProcess {
  pid: number;
  pgid: number;
  uid: number;
  state: string;
  start: string;
  lease?: string;
}

describe("stopLease on macOS", () => {
  const platform = process.platform;
  const getuid = process.getuid;
  let root = "";
  let table: SimulatedDarwinProcess[] = [];
  let signalled: Array<{ pid: number; signal: string | number | undefined }> =
    [];

  function installDarwinTable(
    onSignal?: (pid: number, signal: string | number | undefined) => void,
  ) {
    output.psHandler = (args: string[]) => {
      if (args[0] === "ewwx") {
        return {
          code: 0,
          stdout: table
            .map((entry) => {
              const env = entry.lease
                ? `LINGER_NATIVE_PROCESS_LEASE=${entry.lease}`
                : "";
              return `  ${entry.pid} ${entry.start} ${entry.uid} ${entry.pgid} ${entry.state} node ${env}`;
            })
            .join("\n"),
        };
      }
      if (args[0] === "-axo" && args[1] === "pid=,uid=,stat=") {
        return {
          code: 0,
          stdout: table
            .map((entry) => `${entry.pid} ${entry.uid} ${entry.state}`)
            .join("\n"),
        };
      }
      if (args[0] === "-axo" && args[1] === "pid=,uid=,pgid=,stat=") {
        return {
          code: 0,
          stdout: table
            .map(
              (entry) =>
                `${entry.pid} ${entry.uid} ${entry.pgid} ${entry.state}`,
            )
            .join("\n"),
        };
      }
      if (args[0] === "-p" && args[3] === "uid=") {
        const pid = Number(args[1]);
        const entry = table.find((candidate) => candidate.pid === pid);
        if (!entry) return { code: 1, stdout: "" };
        return { code: 0, stdout: `${entry.uid}\n` };
      }
      if (args[0] === "eww" && args[1] === "-p") {
        const requested = new Set(args[2]!.split(",").map(Number));
        const matched = table.filter((entry) => requested.has(entry.pid));
        if (!matched.length) return { code: 1, stdout: "" };
        const withPid = args[4] === "pid=,command=";
        return {
          code: 0,
          stdout: matched
            .map((entry) => {
              const env = entry.lease
                ? `LINGER_NATIVE_PROCESS_LEASE=${entry.lease}`
                : "";
              return withPid ? `${entry.pid} node ${env}` : `node ${env}`;
            })
            .join("\n"),
        };
      }
      if (args[0] === "-p" && args[3] === "lstart=,uid=,pgid=,stat=") {
        const pid = Number(args[1]);
        const entry = table.find((candidate) => candidate.pid === pid);
        if (!entry) return { code: 1, stdout: "" };
        return {
          code: 0,
          stdout: `${entry.start} ${entry.uid} ${entry.pgid} ${entry.state}\n`,
        };
      }
      if (args[0] === "-p" && args[3] === "pid=,stat=") {
        const requested = new Set(args[1]!.split(",").map(Number));
        const matched = table.filter((entry) => requested.has(entry.pid));
        if (!matched.length) return { code: 1, stdout: "" };
        return {
          code: 0,
          stdout: matched
            .map((entry) => `${entry.pid} ${entry.state}`)
            .join("\n"),
        };
      }
      if (args[0] === "-p" && args[3] === "stat=") {
        const pid = Number(args[1]);
        const entry = table.find((candidate) => candidate.pid === pid);
        if (!entry) return { code: 1, stdout: "" };
        return { code: 0, stdout: `${entry.state}\n` };
      }
      return { code: 1, stdout: "" };
    };
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0) {
        if (table.some((entry) => entry.pid === pid)) return true;
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      signalled.push({ pid, signal });
      onSignal?.(pid, signal);
      return true;
    });
  }

  async function writeLeaseRecord(pid: number, start: string) {
    const birth = `darwin:${start.split(" ").join(":")}:501:${pid}`;
    await mkdir(path.join(root, "native", "processes"), { recursive: true });
    await writeFile(
      path.join(root, "native", "processes", "web.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "web",
        pid,
        birth,
        lease,
        configuration: "b".repeat(64),
      }),
    );
  }

  beforeEach(async () => {
    calls.length = 0;
    spawnCalls.length = 0;
    output.stream = "";
    output.psHandler = null;
    signalled = [];
    table = [];
    root = await mkdtemp(path.join(tmpdir(), "linger-darwin-stop-"));
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.getuid = () => 501;
  });

  afterEach(async () => {
    output.psHandler = null;
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", { value: platform });
    process.getuid = getuid;
    await rm(root, { recursive: true, force: true });
  });

  it("polls targeted PIDs while draining and skips the redundant post-break scan", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(200, start);
    table = [
      { pid: 200, pgid: 200, uid: 501, state: "Ss", start, lease },
      { pid: 201, pgid: 200, uid: 501, state: "S", start, lease },
    ];
    let targetedChecks = 0;
    installDarwinTable((pid, signal) => {
      if (pid === 200 && signal === "SIGKILL") {
        table = table.filter((entry) => entry.pid !== 200);
      }
    });
    const baseHandler = output.psHandler!;
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[3] === "pid=,stat=") {
        targetedChecks += 1;
        // Child finishes draining on the third targeted poll (~140ms), without
        // triggering full-system `eww` sweeps on the earlier ticks.
        if (targetedChecks >= 3) {
          table = table.filter((entry) => entry.pid !== 201);
        }
      }
      return baseHandler(args);
    };

    await stopNativeProcess(root, "web", 2_000);

    const fullSystemScans = spawnCalls.filter(
      (call) => call.args[0] === "ewwx",
    );
    const groupScans = calls.filter(
      (call) =>
        call.args[0] === "-axo" && call.args[1] === "pid=,uid=,pgid=,stat=",
    );
    // 1 initial scan + 1 confirmation after child drains + 1 post-supervisor check (no redundant post-break scan).
    expect(targetedChecks).toBe(3);
    expect(fullSystemScans).toHaveLength(3);
    expect(groupScans).toHaveLength(1);
    expect(signalled).toEqual([
      { pid: 201, signal: "SIGINT" },
      { pid: 200, signal: "SIGKILL" },
    ]);
  });

  it("lets a supervisor self-exit after its child drains without sending SIGKILL", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(250, start);
    table = [
      { pid: 250, pgid: 250, uid: 501, state: "Ss", start, lease },
      { pid: 251, pgid: 250, uid: 501, state: "S", start, lease },
    ];
    let supervisorStatusChecks = 0;
    installDarwinTable((pid, signal) => {
      if (pid === 251 && signal === "SIGINT") {
        table = table.filter((entry) => entry.pid !== 251);
      }
    });
    const baseHandler = output.psHandler!;
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[1] === "250" && args[3] === "stat=") {
        supervisorStatusChecks += 1;
        // Supervisor finishes flushing logs and self-exits before the grace window ends.
        if (supervisorStatusChecks >= 2) {
          table = table.filter((entry) => entry.pid !== 250);
        }
      }
      return baseHandler(args);
    };

    await stopNativeProcess(root, "web", 2_000);

    expect(supervisorStatusChecks).toBeGreaterThanOrEqual(2);
    expect(signalled).toEqual([{ pid: 251, signal: "SIGINT" }]);
  });

  it("catches a newly spawned descendant during confirmation and treats zombies as exited", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(300, start);
    table = [
      { pid: 300, pgid: 300, uid: 501, state: "Ss", start, lease },
      { pid: 301, pgid: 300, uid: 501, state: "S", start, lease },
    ];
    installDarwinTable((pid, signal) => {
      if (pid === 301 && signal === "SIGINT") {
        // Original child becomes a zombie and spawns a replacement descendant.
        table = [
          { pid: 300, pgid: 300, uid: 501, state: "Ss", start, lease },
          { pid: 301, pgid: 300, uid: 501, state: "Z+", start, lease },
          { pid: 302, pgid: 302, uid: 501, state: "S", start, lease },
        ];
      } else if (pid === 302 && signal === "SIGINT") {
        table = table.filter((entry) => entry.pid !== 302);
      } else if (pid === 300 && signal === "SIGKILL") {
        table = [];
      }
    });

    await stopNativeProcess(root, "web", 2_000);

    expect(signalled).toEqual([
      { pid: 301, signal: "SIGINT" },
      { pid: 302, signal: "SIGINT" },
      { pid: 300, signal: "SIGKILL" },
    ]);
  });

  it("waits for the supervisor to self-exit after descendants drain instead of sending SIGKILL", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(250, start);
    table = [
      { pid: 250, pgid: 250, uid: 501, state: "Ss", start, lease },
      { pid: 251, pgid: 250, uid: 501, state: "S", start, lease },
    ];
    let supervisorPolls = 0;
    installDarwinTable((pid, signal) => {
      if (pid === 251 && signal === "SIGINT") {
        table = table.filter((entry) => entry.pid !== 251);
      }
    });
    const baseHandler = output.psHandler!;
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[1] === "250" && args[3] === "stat=") {
        supervisorPolls += 1;
        // Supervisor finishes flushing logs and exits on its own on the second poll.
        if (supervisorPolls >= 2) {
          table = table.filter((entry) => entry.pid !== 250);
        }
      }
      return baseHandler(args);
    };

    await stopNativeProcess(root, "web", 2_000);

    expect(supervisorPolls).toBe(2);
    expect(signalled).toEqual([{ pid: 251, signal: "SIGINT" }]);
  });

  it("refuses with NATIVE_PROCESS_REPLACED when the recorded PID belongs to another process", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(400, start);
    table = [
      {
        pid: 400,
        pgid: 400,
        uid: 501,
        state: "Ss",
        start: "Thu Nov 19 09:00:00 2026",
      },
    ];
    installDarwinTable();

    await expect(stopNativeProcess(root, "web", 500)).rejects.toMatchObject({
      code: NATIVE_PROCESS_REPLACED,
    });
    expect(signalled).toEqual([]);
  });

  it("ignores a foreign-UID reused PID (EPERM) and foreign-UID group members on macOS", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    await writeLeaseRecord(410, start);
    table = [
      {
        pid: 410,
        pgid: 410,
        uid: 0,
        state: "Ss",
        start: "Thu Nov 19 09:00:00 2026",
      },
    ];
    installDarwinTable();
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0 && pid === 410) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      if (signal === 0) {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      signalled.push({ pid, signal });
      return true;
    });

    await stopNativeProcess(root, "web", 500);
    expect(signalled).toEqual([]);
  });

  it("fails closed on macOS when /bin/ps times out or exits abnormally during EPERM ownership check", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    const recordPath = path.join(root, "native", "processes", "web.json");

    // Case 1: /bin/ps times out during uid lookup -> must throw and retain record.
    await writeLeaseRecord(411, start);
    table = [
      {
        pid: 411,
        pgid: 411,
        uid: 0,
        state: "Ss",
        start: "Thu Nov 19 09:00:00 2026",
      },
    ];
    installDarwinTable();
    const baseHandler = output.psHandler!;
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[1] === "411" && args[3] === "uid=") {
        throw Object.assign(new Error("ps timed out"), {
          code: "COMMAND_TIMEOUT",
        });
      }
      return baseHandler(args);
    };
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal === 0 && pid === 411) {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      }
      if (signal === 0) {
        throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      }
      signalled.push({ pid, signal });
      return true;
    });

    await expect(stopNativeProcess(root, "web", 500)).rejects.toMatchObject({
      code: "COMMAND_TIMEOUT",
    });
    expect(await readFile(recordPath, "utf8")).toContain('"pid":411');
    expect(signalled).toEqual([]);

    // Case 2: /bin/ps exits with code > 1 -> must throw and retain record.
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[1] === "411" && args[3] === "uid=") {
        return { code: 2, stdout: "" };
      }
      return baseHandler(args);
    };
    await expect(stopNativeProcess(root, "web", 500)).rejects.toThrow(
      "Native process ownership could not be inspected; identity record retained.",
    );
    expect(await readFile(recordPath, "utf8")).toContain('"pid":411');
    expect(signalled).toEqual([]);

    // Case 3: /bin/ps exits 1 (PID genuinely vanished) -> treated as gone.
    output.psHandler = (args) => {
      if (args[0] === "-p" && args[1] === "411" && args[3] === "uid=") {
        return { code: 1, stdout: "" };
      }
      return baseHandler(args);
    };
    table = [];
    await stopNativeProcess(root, "web", 500);
    expect(signalled).toEqual([]);
  });

  it("propagates structured COMMAND_TIMEOUT on Darwin identity timeout without marking existing postgres missing or replacing it (#1993)", async () => {
    const start = "Wed Nov 18 06:04:14 2026";
    const recordDir = path.join(root, "native", "processes");
    await mkdir(recordDir, { recursive: true });
    const recordPath = path.join(recordDir, "postgres.json");

    // 1. Absent record -> cleanly not running.
    expect(await inspectNativeProcess(root, "postgres")).toEqual({
      running: false,
    });

    const record = {
      schemaVersion: 1,
      name: "postgres",
      pid: 73285,
      birth: `darwin:${start.replace(/\s+/g, ":")}:501:73285`,
      lease,
      configuration: "b".repeat(64),
    };
    await writeFile(recordPath, `${JSON.stringify(record)}\n`);

    // 2. Explicit ps exit 1 (stale PID after crash/reboot) -> cleanly not running.
    output.psHandler = () => ({ code: 1, stdout: "" });
    expect(await inspectNativeProcess(root, "postgres")).toMatchObject({
      running: false,
      pid: 73285,
    });

    // 3. Timed-out /bin/ps identity probe -> indeterminate COMMAND_TIMEOUT,
    //    never downgraded to running=false and never deletes or stops the record.
    output.psHandler = (args) => {
      if (args[0] === "eww") {
        return {
          code: 0,
          stdout: `postgres LINGER_NATIVE_PROCESS_LEASE=${lease}\n`,
        };
      }
      return { code: 0, stdout: "", timedOut: true };
    };
    await expect(inspectNativeProcess(root, "postgres")).rejects.toMatchObject({
      code: "COMMAND_TIMEOUT",
      substep: "native_process_identity_birth",
      commandName: "ps",
      timeoutMs: 15_000,
      retryable: true,
    });
    expect(await readFile(recordPath, "utf8")).toContain('"pid":73285');
    expect(signalled).toEqual([]);

    // 4. Positive remaining budget clamps Darwin /bin/ps timeout and forwards signal.
    const mono = 10_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => mono);
    try {
      calls.length = 0;
      const controller = new AbortController();
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 1_250,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        code: "COMMAND_TIMEOUT",
        timeoutMs: 1_250,
      });
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(call.timeout).toBe(1_250);
        expect(call.signal).toBe(controller.signal);
      }

      // 5. Never passes <= 0 timeout (which Node execFile treats as unbounded) and aborts immediately when signal is already aborted.
      calls.length = 0;
      await expect(
        inspectNativeProcess(root, "postgres", { timeoutMs: 0 }),
      ).rejects.toMatchObject({
        code: "COMMAND_TIMEOUT",
        timeoutMs: 1,
      });
      expect(calls.every((call) => call.timeout === 1)).toBe(true);

      calls.length = 0;
      controller.abort(new DOMException("Cancelled", "AbortError"));
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 1_250,
          signal: controller.signal,
        }),
      ).rejects.toThrow("Cancelled");
      expect(calls).toHaveLength(0);
    } finally {
      perfSpy.mockRestore();
    }
  });

  it("shares monotonic deadline and AbortSignal across legacy Darwin birth adoption (R3 P2-B Appendix J)", async () => {
    const dir = path.join(root, "native", "processes");
    await mkdir(dir, { recursive: true });
    const legacyBirth = `darwin:${zhStart.split(" ").join(":")}:501:73285`;
    await writeFile(
      path.join(dir, "postgres.json"),
      JSON.stringify({
        name: "postgres",
        schemaVersion: 1,
        pid: 73285,
        birth: legacyBirth,
        lease,
        configuration: "b".repeat(64),
      }),
    );
    output.psHandler = () => ({ code: 0, stdout: "", timedOut: true });
    const files = await import("./private-files.js");
    const originalReadPrivate = files.readPrivate;
    let mono = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => mono);
    const readSpy = vi
      .spyOn(files, "readPrivate")
      .mockImplementation(async (file) => {
        const data = await originalReadPrivate(file);
        mono += 100;
        return data;
      });
    const ctrl = new AbortController();
    try {
      calls.length = 0;
      // 750ms budget minus 100ms spent reading legacy record leaves strictly 650ms for ps.
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 750,
          signal: ctrl.signal,
        }),
      ).rejects.toMatchObject({
        code: "COMMAND_TIMEOUT",
        timeoutMs: 650,
      });
      expect(calls.map((c) => [c.timeout, c.signal === ctrl.signal])).toEqual([
        [650, true],
        [650, true],
      ]);

      calls.length = 0;
      ctrl.abort(new DOMException("Cancelled", "AbortError"));
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 750,
          signal: ctrl.signal,
        }),
      ).rejects.toThrow("Cancelled");
      expect(calls).toHaveLength(0);
    } finally {
      readSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });

  it("fails immediately with 0 ps calls when reading a C-locale lease consumes the remaining monotonic budget (R3 P2-B Appendix J)", async () => {
    const dir = path.join(root, "native", "processes");
    await mkdir(dir, { recursive: true });
    const cBirth = "darwin:Wed:Nov:18:06:04:14:2026:501:73285";
    await writeFile(
      path.join(dir, "postgres.json"),
      JSON.stringify({
        name: "postgres",
        schemaVersion: 1,
        pid: 73285,
        birth: cBirth,
        lease,
        configuration: "b".repeat(64),
      }),
    );
    output.psHandler = () => ({ code: 0, stdout: "", timedOut: true });
    const files = await import("./private-files.js");
    const originalReadPrivate = files.readPrivate;
    let mono = 0;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => mono);
    const readSpy = vi
      .spyOn(files, "readPrivate")
      .mockImplementation(async (file) => {
        const data = await originalReadPrivate(file);
        mono += 850;
        return data;
      });
    const ctrl = new AbortController();
    try {
      calls.length = 0;
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 750,
          signal: ctrl.signal,
        }),
      ).rejects.toMatchObject({
        code: "COMMAND_TIMEOUT",
        substep: "native_process_identity_record",
        timeoutMs: 750,
        elapsedMs: 850,
      });
      expect(calls).toHaveLength(0);

      calls.length = 0;
      ctrl.abort(new DOMException("Cancelled", "AbortError"));
      await expect(
        inspectNativeProcess(root, "postgres", {
          timeoutMs: 750,
          signal: ctrl.signal,
        }),
      ).rejects.toThrow("Cancelled");
      expect(calls).toHaveLength(0);
    } finally {
      readSpy.mockRestore();
      perfSpy.mockRestore();
    }
  });
});
