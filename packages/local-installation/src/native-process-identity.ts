import { execFile, spawn, type ExecFileException } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { excerptLine, redact } from "@linger/local-installation/redaction";
import {
  callWindowsProcessSnapshot,
  type GoProcessSnapshot,
} from "@linger/local-installation/windows-platform-worker";

// The source supervisor imports this module directly, before any build, so
// intra-package imports use the package self-reference in exports.
const leaseKey = "LINGER_NATIVE_PROCESS_LEASE";
const MAX_INSPECTION_BUFFER = 16 * 1024 * 1024;

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

function decodeClixml(text: string): string {
  const errorStreams = [...text.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)]
    .map((match) => match[1] ?? "")
    .join(" ");
  const source = errorStreams || text.replace(/^#<\s*CLIXML\s*/i, "");
  return source
    .replace(/<[^>]+>/g, " ")
    .replace(/_x000[da]_/gi, " ")
    .replace(/_x0009_/gi, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

/** Condenses and redacts inspector stderr so failure messages stay safe and readable. */
export function sanitizeInspectionStderr(stderr = ""): string {
  const raw = stderr.trimStart().startsWith("#< CLIXML")
    ? decodeClixml(stderr)
    : stderr;
  return excerptLine(redact(raw).replace(/\s+/g, " ").trim());
}

function formatInspectionFailure(
  error: ExecFileException,
  stderr: string,
): string {
  const parts: string[] = [];
  if (typeof error.code === "string" && error.code) parts.push(error.code);
  else if (typeof error.code === "number") parts.push(`exit ${error.code}`);
  if (error.killed && error.signal) parts.push(`timed out (${error.signal})`);
  else if (error.signal) parts.push(`signal ${error.signal}`);
  const detail = sanitizeInspectionStderr(stderr);
  if (parts.length && detail) return `${parts.join(", ")}: ${detail}`;
  return parts.length ? parts.join(", ") : detail;
}

function runProcess(
  executable: string,
  args: string[],
  options: {
    timeoutMs: number;
    locale?: "c" | "inherited";
    stepName?: string;
    signal?: AbortSignal;
  },
): Promise<ProcessResult> {
  // Inspectors must not inherit the lease and appear among the owned processes.
  // ps prints lstart in the caller's locale (a zh-CN Mac prints a different
  // number of fields), and a recorded birth must read the same from every
  // process that checks it, so inspectors run in the C locale.
  const env: NodeJS.ProcessEnv =
    options.locale === "inherited"
      ? { ...process.env }
      : { ...process.env, LC_ALL: "C", LANG: "C" };
  delete env[leaseKey];
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs));
  const startedAt = performance.now();
  return new Promise<ProcessResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        options.signal.reason instanceof Error
          ? options.signal.reason
          : Object.assign(new Error("The operation was aborted."), {
              name: "AbortError",
              code: "ABORT_ERR",
            }),
      );
      return;
    }
    execFile(
      executable,
      args,
      // Inspectors run in the background, including during Windows startup.
      {
        ...(options.signal ? { signal: options.signal } : {}),
        env,
        timeout: timeoutMs,
        maxBuffer: MAX_INSPECTION_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error && error.code !== 1) {
          if (
            options.signal?.aborted ||
            error.name === "AbortError" ||
            error.code === "ABORT_ERR"
          ) {
            reject(
              error instanceof Error
                ? error
                : new Error("The operation was aborted."),
            );
            return;
          }
          const elapsedMs = Math.max(
            0,
            Math.round(performance.now() - startedAt),
          );
          if (error.killed && error.signal) {
            const detail = formatInspectionFailure(error, stderr);
            const substep = options.stepName ?? "native_process_identity";
            const commandName = path.basename(executable);
            const timeoutError = Object.assign(
              new Error(
                detail
                  ? `Native process identity could not be inspected (${detail}).`
                  : `Native process identity inspection timed out (${substep}, ${elapsedMs}ms / ${timeoutMs}ms).`,
                { cause: error },
              ),
              {
                code: "COMMAND_TIMEOUT" as const,
                substep,
                commandName,
                elapsedMs,
                timeoutMs,
                retryable: true,
              },
            );
            reject(timeoutError);
            return;
          }
          const detail = formatInspectionFailure(error, stderr);
          reject(
            new Error(
              detail
                ? `Native process identity could not be inspected (${detail}).`
                : "Native process identity could not be inspected.",
              { cause: error },
            ),
          );
        } else resolve({ code: error ? 1 : 0, stdout, stderr });
      },
    );
  });
}
// Windows has no process groups and no readable foreign environment. The
// supervisor carries the lease in its command line (the job file name), and
// what it starts is found through parent links; a creation time older than
// the parent's means a reused PID, never a child. Protected, system, and
// exiting processes can return a null CreationDate, so guard before calling
// ToFileTimeUtc and project only the fields needed.
export const WINDOWS_PROCESSES = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$p = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,CommandLine | ForEach-Object {
  $c = if ($_.CreationDate -is [datetime]) { $_.CreationDate.ToFileTimeUtc() } else { 0 }
  [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; c = $c; l = [string]$_.CommandLine }
})
[pscustomobject]@{ p = $p } | ConvertTo-Json -Compress -Depth 3
`;
export interface WindowsProcess {
  pid: number;
  parent: number;
  created: number;
  command: string;
}
export interface WindowsSnapshot {
  processes: WindowsProcess[];
  /**
   * Listening TCP port to the owning PID, for the addresses the services
   * bind and check: 127.0.0.1, or every IPv4 address. Another program on
   * ::1 neither blocks them nor answers their health checks.
   */
  listeners: Map<number, number>;
}
type Rows<T> = T | T[] | null | undefined;
const rows = <T>(value: Rows<T>): T[] =>
  value == null ? [] : Array.isArray(value) ? value : [value];

/** Parses the compact JSON process listing returned by `WINDOWS_PROCESSES`. */
export function parseWindowsProcesses(stdout: string): WindowsProcess[] {
  const parsed = JSON.parse(stdout) as {
    p: Rows<{ p: number; q: number; c: number | null; l: string | null }>;
  };
  if (!parsed || parsed.p == null)
    throw new Error("Native processes could not be enumerated.");
  return rows(parsed.p).map((row) => ({
    pid: row.p,
    parent: row.q,
    created: typeof row.c === "number" && Number.isFinite(row.c) ? row.c : 0,
    command: row.l ?? "",
  }));
}

/** Resolves the system Windows PowerShell path so restricted PATH environments still work. */
export function windowsPowerShellExecutable(
  systemRoot = process.env.SystemRoot ?? "C:\\Windows",
): string {
  return path.win32.join(
    systemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function addWindowsListener(listeners: Map<number, number>, line: string) {
  // A listening TCP row has no remote peer. The state text is localized.
  const match =
    /^\s*TCP\s+(127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+0\.0\.0\.0:0\s+.+?\s+(\d+)\s*$/.exec(
      line,
    );
  if (!match) return;
  const [, ip, portText, pidText] = match;
  const port = Number(portText);
  const pid = Number(pidText);
  if (port < 1 || port > 65535 || pid < 1 || pid > 0xffffffff) return;
  // A specific loopback bind takes precedence over an IPv4 wildcard.
  if (ip === "127.0.0.1" || !listeners.has(port)) listeners.set(port, pid);
}

/** The IPv4 listeners a service's loopback health check can reach. */
export async function parseWindowsListeners(
  lines: AsyncIterable<string> | Iterable<string>,
): Promise<Map<number, number>> {
  const listeners = new Map<number, number>();
  for await (const line of lines) addWindowsListener(listeners, line);
  return listeners;
}

/**
 * Converts a Win32 FILETIME integer string to the microsecond-truncated
 * numeric FileTime produced by PowerShell CIM (`Win32_Process.CreationDate`),
 * keeping recorded `win32:<pid>:<created>` identities identical across Go and
 * PowerShell inspection backends and across upgrades.
 */
export function fileTimeStringToWindowsCreated(value: string): number {
  if (!/^\d+$/.test(value)) return 0;
  const ticks = BigInt(value);
  if (ticks <= 0n) return 0;
  return Number(ticks - (ticks % 10n));
}

function mapGoSnapshot(snapshot: GoProcessSnapshot): WindowsSnapshot {
  const processes: WindowsProcess[] = snapshot.processes.map((entry) => ({
    pid: entry.pid,
    parent: entry.ppid,
    created: fileTimeStringToWindowsCreated(entry.created),
    command: entry.command,
  }));
  const listeners = new Map<number, number>();
  const loopbackPorts = new Set<number>();
  for (const row of snapshot.listeners ?? []) {
    if (row.port < 1 || row.port > 65535 || row.pid < 1 || row.pid > 0xffffffff)
      continue;
    if (row.address === "127.0.0.1") {
      listeners.set(row.port, row.pid);
      loopbackPorts.add(row.port);
    } else if (row.address === "0.0.0.0" && !loopbackPorts.has(row.port)) {
      listeners.set(row.port, row.pid);
    }
  }
  return { processes, listeners };
}

async function windowsProcessesPowerShell(
  systemRoot?: string,
): Promise<WindowsProcess[]> {
  const result = await runProcess(
    windowsPowerShellExecutable(systemRoot),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESSES],
    { timeoutMs: 15_000 },
  );
  if (result.code !== 0) {
    const detail = sanitizeInspectionStderr(result.stderr);
    throw new Error(
      detail
        ? `Native processes could not be enumerated (exit ${result.code}: ${detail}).`
        : `Native processes could not be enumerated (exit ${result.code}).`,
    );
  }
  return parseWindowsProcesses(result.stdout);
}

export async function windowsProcesses(
  systemRoot?: string,
): Promise<WindowsProcess[]> {
  const native = await callWindowsProcessSnapshot(false);
  if (native.kind === "ok") return mapGoSnapshot(native.result).processes;
  return windowsProcessesPowerShell(systemRoot);
}

async function windowsListeners(
  systemRoot: string,
): Promise<Map<number, number>> {
  const env = { ...process.env };
  delete env[leaseKey];
  const child = spawn(
    path.win32.join(systemRoot || "C:\\Windows", "System32", "netstat.exe"),
    ["-ano", "-p", "TCP"],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  // Established and TIME_WAIT rows can exceed execFile's buffer. Consume
  // lines as they arrive and retain only the small index of listeners.
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let sawOutput = false;
  lines.on("line", () => (sawOutput = true));
  const status = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [listeners, code] = await Promise.all([
      parseWindowsListeners(lines),
      status,
    ]);
    if (code !== 0 || !sawOutput)
      throw new Error("Native TCP listeners could not be enumerated.");
    return listeners;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

export async function windowsSnapshot(
  systemRoot: string,
): Promise<WindowsSnapshot> {
  const native = await callWindowsProcessSnapshot(true);
  if (native.kind === "ok") return mapGoSnapshot(native.result);
  const [processes, listeners] = await Promise.all([
    windowsProcessesPowerShell(systemRoot),
    windowsListeners(systemRoot),
  ]);
  return { processes, listeners };
}
/**
 * The inspector a supervisor starts to take this snapshot is its own child.
 * Counted as a service process, it kept every Windows supervisor alive after
 * its service died, so the record still claimed a running service. Releases
 * before this one ran the PowerShell CIM query, while newer releases run the
 * Go daemon `platform` helper.
 */
function processInspection(candidate: WindowsProcess): boolean {
  return (
    (/\bpowershell(?:\.exe)?\b/i.test(candidate.command) &&
      candidate.command.includes("Get-CimInstance Win32_Process")) ||
    (/\blinger-computer-daemon(?:\.exe)?\b/i.test(candidate.command) &&
      /\bplatform\b/i.test(candidate.command))
  );
}
/** The supervisor holding the lease and everything it started, alive now. */
export function windowsLeaseTree(
  processes: WindowsProcess[],
  lease: string,
): WindowsProcess[] {
  const owner = processes.find((candidate) =>
    candidate.command.includes(`.${lease}.job`),
  );
  if (!owner) return [];
  const tree = [owner];
  for (let index = 0; index < tree.length; index++) {
    const parent = tree[index]!;
    for (const candidate of processes)
      if (
        parent.created > 0 &&
        candidate.parent === parent.pid &&
        candidate.created >= parent.created &&
        !processInspection(candidate) &&
        !tree.includes(candidate)
      )
        tree.push(candidate);
  }
  return tree;
}
/** Linux reads /proc directly: minimal hosts and containers often lack procps. */
export async function linuxProcessStates(
  ownedOnly = false,
): Promise<Array<{ pid: number; group: number; state: string }>> {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const states = await Promise.all(
    pids.map(async (pid) => {
      try {
        if (
          ownedOnly &&
          (await stat(`/proc/${pid}`)).uid !== process.getuid?.()
        )
          return undefined;
        const line = await readFile(`/proc/${pid}/stat`, "utf8");
        const closeParen = line.lastIndexOf(")");
        if (closeParen < 0) return undefined;
        const fields = line.slice(closeParen + 2).split(" ");
        const rawGroup = fields[2];
        if (!fields[0] || !rawGroup || !/^\d+$/.test(rawGroup))
          return undefined;
        const group = Number(rawGroup);
        if (!Number.isSafeInteger(group)) return undefined;
        return {
          pid: Number(pid),
          group,
          state: fields[0],
        };
      } catch {
        return undefined; // Exited while listing.
      }
    }),
  );
  return states.filter((state) => state !== undefined);
}
/**
 * Reads one `ps -o lstart=,uid=,pgid=,stat=` line. The start time is every
 * field before the last three, so its word count never shifts the others.
 */
export function darwinProcessIdentity(
  line: string,
): { birth: string; uid: number; group: number; state: string } | undefined {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 4) return;
  const [uid, group, state] = parts.slice(-3) as [string, string, string];
  if (!/^\d+$/.test(uid) || !/^\d+$/.test(group)) return;
  return {
    birth: `darwin:${parts.slice(0, -1).join(":")}`,
    uid: Number(uid),
    group: Number(group),
    state,
  };
}
/**
 * The birth of a macOS process as Linger 0.1.2 recorded it: lstart in the
 * locale the installer ran in, not the C locale every check now uses. Only
 * for converting such a record; undefined elsewhere.
 */
export function legacyDarwinIdentity(
  pid: number,
  lease: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | undefined> {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  return nativeProcessIdentity(pid, lease, true, "inherited", options);
}
/** Whether a recorded macOS birth reads lstart in the C locale. */
export function darwinBirthInCLocale(birth: string): boolean {
  return /^darwin:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat):(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec):\d{1,2}:\d{2}:\d{2}:\d{2}:\d{4}:\d+:\d+$/.test(
    birth,
  );
}
export async function nativeProcessIdentity(
  pid: number,
  lease: string,
  requireLeader = true,
  locale: "c" | "inherited" = "c",
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string | undefined> {
  options?.signal?.throwIfAborted();
  try {
    if (process.platform === "win32") {
      const tree = windowsLeaseTree(await windowsProcesses(), lease);
      const found = tree.find((candidate) => candidate.pid === pid);
      if (!found || (requireLeader && found !== tree[0])) return;
      return `win32:${found.pid}:${found.created}`;
    }
    if (process.platform === "linux") {
      const readOpts = options?.signal
        ? { encoding: "utf8" as const, signal: options.signal }
        : ("utf8" as const);
      const [stat, status, environment] = await Promise.all([
        readFile(`/proc/${pid}/stat`, readOpts),
        readFile(`/proc/${pid}/status`, readOpts),
        readFile(`/proc/${pid}/environ`, readOpts),
      ]);
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return;
      const fields = stat.slice(closeParen + 2).split(" ");
      const startTime = fields[19];
      if (
        !fields[0] ||
        fields[0] === "Z" ||
        !startTime ||
        !/^\d+$/.test(startTime) ||
        (requireLeader && Number(fields[2]) !== pid)
      )
        return;
      const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
      if (!uid || Number(uid) !== process.getuid?.()) return;
      if (!environment.split("\0").includes(`${leaseKey}=${lease}`)) return;
      return `linux:${uid}:${startTime}`;
    }
    if (process.platform === "darwin") {
      const timeoutMs =
        options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
          ? Math.min(15_000, Math.max(1, Math.floor(options.timeoutMs)))
          : 15_000;
      const [identity, environment] = await Promise.all([
        runProcess(
          "/bin/ps",
          ["-p", String(pid), "-o", "lstart=,uid=,pgid=,stat="],
          {
            timeoutMs,
            locale,
            stepName: "native_process_identity_birth",
            signal: options?.signal,
          },
        ),
        // Read only this candidate. Never print the output: it contains
        // environment values. The unguessable launch lease survives execve.
        runProcess("/bin/ps", ["eww", "-p", String(pid), "-o", "command="], {
          timeoutMs,
          stepName: "native_process_identity_lease",
          signal: options?.signal,
        }),
      ]);
      if (
        identity.code !== 0 ||
        environment.code !== 0 ||
        !hasDarwinLeaseToken(environment.stdout, `${leaseKey}=${lease}`)
      )
        return;
      const parsed = darwinProcessIdentity(identity.stdout);
      if (
        !parsed ||
        parsed.uid !== process.getuid?.() ||
        (requireLeader && parsed.group !== pid) ||
        parsed.state.startsWith("Z")
      )
        return;
      return parsed.birth;
    }
  } catch (error) {
    // Distinguish an indeterminate inspector timeout or caller abort from a
    // confirmed absent process so callers never treat an alive service as
    // missing or enqueue it for rollback termination.
    if (
      options?.signal?.aborted ||
      (error &&
        typeof error === "object" &&
        ((error as { code?: unknown }).code === "COMMAND_TIMEOUT" ||
          (error as { code?: unknown }).code === "ABORT_ERR" ||
          (error as { name?: unknown }).name === "AbortError"))
    ) {
      throw error;
    }
    return;
  }
}

const DARWIN_LEASE_ROW =
  /^\s*(\d+)\s+((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s+\d+\s+\d+\s+\S+)\s+(.*)$/;

/** Checks that `marker` appears as a whole whitespace-delimited token in macOS `ps eww` output. */
function hasDarwinLeaseToken(text: string, marker: string): boolean {
  let start = text.indexOf(marker);
  while (start !== -1) {
    const before = start === 0 ? "" : text[start - 1]!;
    const after = text[start + marker.length] ?? "";
    const leftOk = before === "" || /\s/.test(before);
    const rightOk = after === "" || /\s/.test(after);
    if (leftOk && rightOk) return true;
    start = text.indexOf(marker, start + 1);
  }
  return false;
}

/**
 * Parses one line from macOS `ps ewwx -o pid=,lstart=,uid=,pgid=,stat=,command=`
 * in the C locale, returning a verified lease match or a PID needing fallback
 * inspection when the lease appears on a line with an unexpected prefix.
 */
export function parseDarwinLeaseLine(
  line: string,
  lease: string,
  expectedUid: number | undefined,
  selfPid: number,
): { pid: number; birth?: string } | undefined {
  const marker = `${leaseKey}=${lease}`;
  if (!hasDarwinLeaseToken(line, marker)) return;
  const match = DARWIN_LEASE_ROW.exec(line);
  if (match) {
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid === selfPid) return;
    if (!match[3] || !hasDarwinLeaseToken(match[3], marker)) return;
    const parsed = darwinProcessIdentity(match[2]!);
    if (!parsed) return;
    if (expectedUid !== undefined && parsed.uid !== expectedUid) return;
    if (parsed.state.startsWith("Z")) return;
    return { pid, birth: parsed.birth };
  }
  const fallbackPid = /^\s*(\d+)\s/.exec(line)?.[1];
  if (!fallbackPid) return;
  const pid = Number(fallbackPid);
  if (!Number.isSafeInteger(pid) || pid === selfPid) return;
  return { pid };
}

/**
 * Streams macOS processes for the current user in one `ps ewwx` invocation so
 * busy hosts (~1,000+ processes) avoid dozens of concurrent `ps -p` waves and
 * `kern.procargs2` contention while keeping memory bounded regardless of total
 * environment size.
 */
async function darwinLeaseProcesses(lease: string): Promise<{
  owned: Array<{ pid: number; birth: string }>;
  fallbackPids: number[];
}> {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  delete env[leaseKey];
  const uid = process.getuid?.();
  const args =
    uid !== undefined
      ? [
          "ewwx",
          "-U",
          String(uid),
          "-o",
          "pid=,lstart=,uid=,pgid=,stat=,command=",
        ]
      : ["ewwx", "-ao", "pid=,lstart=,uid=,pgid=,stat=,command="];
  const child = spawn("/bin/ps", args, {
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk;
  });
  let timedOut = false;
  const status = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, 15_000);
  const owned: Array<{ pid: number; birth: string }> = [];
  const fallbackPids: number[] = [];
  const seenPids = new Set<number>();
  try {
    const consume = (async () => {
      for await (const line of lines) {
        const match = parseDarwinLeaseLine(line, lease, uid, process.pid);
        if (!match || seenPids.has(match.pid)) continue;
        seenPids.add(match.pid);
        if (match.birth) owned.push({ pid: match.pid, birth: match.birth });
        else fallbackPids.push(match.pid);
      }
    })();
    const [, exit] = await Promise.all([consume, status]);
    if (timedOut) {
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const detail = sanitizeInspectionStderr(stderr);
      throw Object.assign(
        new Error(
          detail
            ? `Native process identity could not be inspected (timed out (SIGTERM): ${detail}).`
            : "Native process identity could not be inspected (timed out (SIGTERM)).",
        ),
        {
          code: "COMMAND_TIMEOUT" as const,
          substep: "native_process_lease_scan",
          commandName: "ps",
          elapsedMs,
          timeoutMs: 15_000,
          retryable: true,
        },
      );
    }
    if (exit.code !== 0 && exit.code !== 1) {
      const parts: string[] = [];
      if (exit.code !== null) parts.push(`exit ${exit.code}`);
      if (exit.signal) parts.push(`signal ${exit.signal}`);
      const detail = sanitizeInspectionStderr(stderr);
      const summary =
        parts.length && detail
          ? `${parts.join(", ")}: ${detail}`
          : parts.join(", ") || detail;
      throw new Error(
        summary
          ? `Native process identity could not be inspected (${summary}).`
          : "Native process identity could not be inspected.",
      );
    }
    return { owned, fallbackPids };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.startsWith("Native process identity could not be inspected")
    )
      throw error;
    const detail =
      error instanceof Error
        ? formatInspectionFailure(error as ExecFileException, stderr)
        : "";
    throw new Error(
      detail
        ? `Native process identity could not be inspected (${detail}).`
        : "Native process identity could not be inspected.",
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

export async function nativeLeaseProcesses(
  lease: string,
): Promise<Array<{ pid: number; birth: string }>> {
  if (process.platform === "win32")
    // Descendants that outlive their parent keep a dead parent PID and drop
    // out of the tree; Windows does not reparent them.
    return windowsLeaseTree(await windowsProcesses(), lease).flatMap(
      (candidate) =>
        candidate.pid === process.pid
          ? []
          : [
              {
                pid: candidate.pid,
                birth: `win32:${candidate.pid}:${candidate.created}`,
              },
            ],
    );
  if (process.platform === "darwin") {
    const { owned, fallbackPids } = await darwinLeaseProcesses(lease);
    for (let offset = 0; offset < fallbackPids.length; offset += 8) {
      const batch = await Promise.all(
        fallbackPids.slice(offset, offset + 8).map(async (pid) => {
          const birth = await nativeProcessIdentity(pid, lease, false);
          return birth ? { pid, birth } : undefined;
        }),
      );
      for (const value of batch) if (value) owned.push(value);
    }
    return owned;
  }
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    const marker = Buffer.from(`${leaseKey}=${lease}`);
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      entries = [];
    }
    const matchedPids: number[] = [];
    for (const entry of entries) {
      const first = entry.charCodeAt(0);
      if (first < 48 || first > 57 || !/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      const info = statSync(`/proc/${entry}`, { throwIfNoEntry: false });
      if (!info || (uid !== undefined && info.uid !== uid)) continue;
      try {
        if (readFileSync(`/proc/${entry}/environ`).includes(marker)) {
          matchedPids.push(pid);
        }
      } catch {
        // Process exited or permission changed while scanning.
      }
    }
    const owned: Array<{ pid: number; birth: string }> = [];
    for (const pid of matchedPids) {
      const birth = await nativeProcessIdentity(pid, lease, false);
      if (birth) owned.push({ pid, birth });
    }
    return owned;
  }
  const result = await runProcess("/bin/ps", ["-axo", "pid=,uid=,stat="], {
    timeoutMs: 15_000,
  });
  if (result.code !== 0)
    throw new Error("Native processes could not be enumerated.");
  const candidates = result.stdout
    .trim()
    .split("\n")
    .flatMap((line) => {
      const [pid, uid, state] = line.trim().split(/\s+/);
      return Number(uid) === process.getuid?.() &&
        Number(pid) !== process.pid &&
        !state?.startsWith("Z")
        ? [Number(pid)]
        : [];
    });
  const owned: Array<{ pid: number; birth: string }> = [];
  // Bound ps concurrency on hosts with many processes; their environment stays private.
  for (let offset = 0; offset < candidates.length; offset += 8) {
    const batch = await Promise.all(
      candidates.slice(offset, offset + 8).map(async (pid) => {
        const birth = await nativeProcessIdentity(pid, lease, false);
        return birth ? { pid, birth } : undefined;
      }),
    );
    for (const value of batch) if (value) owned.push(value);
  }
  return owned;
}

/** Extracts the single-character process state from a `/proc/<pid>/stat` line. */
export function parseLinuxProcStatState(line: string): string | undefined {
  const closeParen = line.lastIndexOf(")");
  if (closeParen < 0) return undefined;
  return line.slice(closeParen + 2).split(" ")[0] || undefined;
}

/**
 * Targeted POSIX liveness check for known PIDs, excluding zombies. Used while
 * draining signaled processes so every poll tick avoids a full-system scan.
 */
export async function posixLivePids(
  pids: readonly number[],
): Promise<Set<number>> {
  const unique = [
    ...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
  ];
  const live = new Set<number>();
  if (!unique.length) return live;
  if (process.platform === "linux") {
    await Promise.all(
      unique.map(async (pid) => {
        try {
          const line = await readFile(`/proc/${pid}/stat`, "utf8");
          const state = parseLinuxProcStatState(line);
          if (state && state !== "Z") live.add(pid);
        } catch {
          // Process exited or /proc entry disappeared.
        }
      }),
    );
    return live;
  }
  if (process.platform === "darwin") {
    const result = await runProcess(
      "/bin/ps",
      ["-p", unique.join(","), "-o", "pid=,stat="],
      { timeoutMs: 15_000 },
    );
    if (result.code !== 0) return live;
    for (const line of result.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\S+)/.exec(line);
      if (match && !match[2]!.startsWith("Z")) live.add(Number(match[1]));
    }
    return live;
  }
  return live;
}
