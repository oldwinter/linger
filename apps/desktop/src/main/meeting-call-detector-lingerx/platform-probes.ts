// Metadata-only OS microphone occupancy, active meeting app, and Do-Not-Disturb
// probes for Anarlog Wave 2 PR-W2-B3.
//
// CRITICAL PRIVACY INVARIANT:
// This module ONLY reads OS metadata (CoreAudio/IOAudioEngine & pmset state on
// macOS, CapabilityAccessManager microphone registry on Windows, PulseAudio /
// PipeWire source-output client listings on Linux). It NEVER opens an audio
// input stream, NEVER buffers audio samples, and NEVER spawns audio recording
// tools.
//
// PROCESS HYGIENE INVARIANT:
// Every probe child process rejects pre-aborted signals before spawning, passes
// explicit `windowsHide: true`, bounds stdout/stderr and execution duration,
// escalates `SIGTERM -> SIGKILL` across its process group on timeout/abort, and
// awaits bounded exit during teardown so zero probe processes ever leak.

import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  DetectedMeetingApp,
  MeetingCallDetectorPlatformCapability,
} from "../../shared/meeting-call-detector-api.js";
import type { Logger } from "../log.js";
import { matchMeetingApp, type RawActiveMicClient } from "./catalog.js";

export const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_PROBE_SIGKILL_GRACE_MS = 500;
export const DEFAULT_PROBE_EXIT_WAIT_MS = 1_000;
export const DEFAULT_WIN32_TREE_KILL_TIMEOUT_MS = 1_500;
const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;
const MAX_DND_FILE_BYTES = 128 * 1024;

export class CallProbeAbortedError extends Error {
  constructor(message = "Meeting call probe was aborted.") {
    super(message);
    this.name = "CallProbeAbortedError";
  }
}

export class CallProbeTimeoutError extends Error {
  constructor(command: string, timeoutMs: number) {
    super(`Meeting call probe "${command}" timed out after ${timeoutMs}ms.`);
    this.name = "CallProbeTimeoutError";
  }
}

export interface MeetingCallProbeResult {
  readonly micActive: boolean;
  readonly activeApps: readonly DetectedMeetingApp[];
  readonly dndActive: boolean;
  readonly rawClientCount: number;
}

export interface MeetingCallPlatformProbe {
  readonly platform: NodeJS.Platform;
  getCapability(
    signal?: AbortSignal,
  ): Promise<MeetingCallDetectorPlatformCapability>;
  probe(signal?: AbortSignal): Promise<MeetingCallProbeResult>;
  dispose(): Promise<void>;
}

export interface BoundedCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export type ProbeSpawnFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly stdio: ["ignore", "pipe", "pipe"];
    readonly detached: boolean;
    readonly windowsHide: true;
  },
) => ChildProcess;

export type ProbeKillProcessGroupFn = (
  pid: number,
  signal: NodeJS.Signals,
) => void;

export type ProbeKillWindowsTreeFn = (
  pid: number,
  timeoutMs: number,
) => Promise<void>;

export interface BoundedCommandRunnerOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly sigkillGraceMs?: number;
  readonly exitWaitMs?: number;
  readonly win32TreeKillTimeoutMs?: number;
  readonly spawnImpl?: ProbeSpawnFn;
  readonly killProcessGroup?: ProbeKillProcessGroupFn;
  readonly killWindowsTree?: ProbeKillWindowsTreeFn;
}

export interface BoundedCommandRunner {
  run(
    file: string,
    args: readonly string[],
    options?: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<BoundedCommandResult>;
  dispose(): Promise<void>;
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Child already exited.
    }
  }
}

function createDefaultWindowsTreeKiller(
  spawnFn: ProbeSpawnFn,
): ProbeKillWindowsTreeFn {
  return (pid: number, timeoutMs: number): Promise<void> => {
    if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        resolve();
      };

      let killer: ChildProcess;
      try {
        killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: ["ignore", "pipe", "pipe"],
          detached: false,
          windowsHide: true,
        });
      } catch {
        finish();
        return;
      }

      killer.once("error", finish);
      killer.once("close", finish);
      killTimer = setTimeout(
        () => {
          try {
            killer.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          finish();
        },
        Math.max(50, Math.round(timeoutMs)),
      );
      killTimer.unref?.();
    });
  };
}

/**
 * Creates a process-hygienic command runner shared by all platform probes:
 * - Pre-spawn AbortSignal rejection (never spawns if already aborted/disposed)
 * - Explicit `windowsHide: true` on every spawn
 * - Bounded stdout/stderr memory cap
 * - Bounded execution timeout + POSIX `SIGTERM -> SIGKILL` process-group
 *   escalation and Windows `taskkill /PID <pid> /T /F` process-tree teardown
 * - Tracked active children so `dispose()` aborts and awaits clean teardown
 */
export function createBoundedCommandRunner(
  options: BoundedCommandRunnerOptions = {},
): BoundedCommandRunner {
  const platform = options.platform ?? process.platform;
  const defaultTimeoutMs = Math.max(
    50,
    Math.round(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
  );
  const sigkillGraceMs = Math.max(
    10,
    Math.round(options.sigkillGraceMs ?? DEFAULT_PROBE_SIGKILL_GRACE_MS),
  );
  const exitWaitMs = Math.max(
    20,
    Math.round(options.exitWaitMs ?? DEFAULT_PROBE_EXIT_WAIT_MS),
  );
  const win32TreeKillTimeoutMs = Math.max(
    50,
    Math.round(
      options.win32TreeKillTimeoutMs ?? DEFAULT_WIN32_TREE_KILL_TIMEOUT_MS,
    ),
  );
  const spawnFn: ProbeSpawnFn =
    options.spawnImpl ??
    ((file, args, spawnOpts) =>
      spawn(file, [...args], {
        stdio: spawnOpts.stdio,
        detached: spawnOpts.detached,
        windowsHide: true,
      }));
  const killProcessGroup = options.killProcessGroup ?? defaultKillProcessGroup;
  const killWindowsTree =
    options.killWindowsTree ?? createDefaultWindowsTreeKiller(spawnFn);

  let disposed = false;
  const activeTerminators = new Set<() => Promise<void>>();

  const run: BoundedCommandRunner["run"] = (file, args, callOpts) => {
    const signal = callOpts?.signal;
    if (disposed || signal?.aborted) {
      return Promise.reject(new CallProbeAbortedError());
    }

    const timeoutMs = Math.max(
      50,
      Math.round(callOpts?.timeoutMs ?? defaultTimeoutMs),
    );

    return new Promise<BoundedCommandResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawnFn(file, args, {
          stdio: ["ignore", "pipe", "pipe"],
          detached: platform !== "win32",
          windowsHide: true,
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      let settled = false;
      let exited = child.exitCode !== null || child.signalCode !== null;
      let terminating = false;
      let terminatePromise: Promise<void> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      let exitWaitTimer: ReturnType<typeof setTimeout> | undefined;

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((res) => {
        resolveExit = res;
      });
      if (exited) resolveExit();

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;

      const clearTimeoutTimer = (): void => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
      };

      const cleanupTimers = (): void => {
        clearTimeoutTimer();
        if (sigkillTimer) {
          clearTimeout(sigkillTimer);
          sigkillTimer = undefined;
        }
        if (exitWaitTimer) {
          clearTimeout(exitWaitTimer);
          exitWaitTimer = undefined;
        }
      };

      const terminateChild = (): Promise<void> => {
        if (terminatePromise) return terminatePromise;
        terminating = true;
        terminatePromise = (async () => {
          if (exited) return;
          try {
            if (platform === "win32") {
              // On Windows, `child.kill()` alone does not terminate descendant
              // processes spawned by PowerShell. Terminate the entire process
              // tree with bounded hidden `taskkill /PID <pid> /T /F` alongside
              // `child.kill()` and await both tree-kill and bounded child exit.
              const treeKillPromise =
                typeof child.pid === "number" && child.pid > 0
                  ? killWindowsTree(child.pid, win32TreeKillTimeoutMs)
                  : Promise.resolve();
              try {
                child.kill("SIGTERM");
              } catch {
                // Already exited.
              }
              sigkillTimer = setTimeout(() => {
                if (!exited) {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // Already exited.
                  }
                }
              }, sigkillGraceMs);
              sigkillTimer.unref?.();

              const boundedExit = new Promise<void>((res) => {
                exitWaitTimer = setTimeout(
                  res,
                  Math.max(sigkillGraceMs + exitWaitMs, win32TreeKillTimeoutMs),
                );
                exitWaitTimer.unref?.();
              });
              await Promise.allSettled([
                treeKillPromise,
                Promise.race([exitPromise, boundedExit]),
              ]);
              return;
            }

            const sendSignal = (sig: NodeJS.Signals): void => {
              if (typeof child.pid === "number") {
                killProcessGroup(child.pid, sig);
              } else {
                try {
                  child.kill(sig);
                } catch {
                  // Already exited.
                }
              }
            };

            sendSignal("SIGTERM");
            sigkillTimer = setTimeout(() => {
              if (!exited) sendSignal("SIGKILL");
            }, sigkillGraceMs);
            sigkillTimer.unref?.();

            const boundedExit = new Promise<void>((res) => {
              exitWaitTimer = setTimeout(res, sigkillGraceMs + exitWaitMs);
              exitWaitTimer.unref?.();
            });
            await Promise.race([exitPromise, boundedExit]);
          } finally {
            if (sigkillTimer) {
              clearTimeout(sigkillTimer);
              sigkillTimer = undefined;
            }
            if (exitWaitTimer) {
              clearTimeout(exitWaitTimer);
              exitWaitTimer = undefined;
            }
          }
        })();
        return terminatePromise;
      };

      const cancelForDispose = (): Promise<void> => {
        clearTimeoutTimer();
        return terminateChild().finally(() => {
          finishReject(new CallProbeAbortedError());
        });
      };

      const onAbort = (): void => {
        clearTimeoutTimer();
        void terminateChild().finally(() => {
          finishReject(new CallProbeAbortedError());
        });
      };

      const cleanupListeners = (): void => {
        activeTerminators.delete(cancelForDispose);
        signal?.removeEventListener("abort", onAbort);
        cleanupTimers();
      };

      const finishResolve = (result: BoundedCommandResult): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(result);
      };

      const finishReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(error);
      };

      activeTerminators.add(cancelForDispose);
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes >= MAX_PROBE_OUTPUT_BYTES) return;
        const remaining = MAX_PROBE_OUTPUT_BYTES - stdoutBytes;
        const slice =
          chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= MAX_PROBE_OUTPUT_BYTES) return;
        const remaining = MAX_PROBE_OUTPUT_BYTES - stderrBytes;
        const slice =
          chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });

      child.once("error", (error) => {
        exited = true;
        resolveExit();
        finishReject(error);
      });

      child.once("close", (exitCode) => {
        exited = true;
        resolveExit();
        if (terminating) return;
        finishResolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
        });
      });

      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        void terminateChild().finally(() => {
          finishReject(new CallProbeTimeoutError(file, timeoutMs));
        });
      }, timeoutMs);
      timeoutTimer.unref?.();
    });
  };

  const dispose = async (): Promise<void> => {
    disposed = true;
    const pending = [...activeTerminators].map((terminate) => terminate());
    await Promise.allSettled(pending);
  };

  return { run, dispose };
}

// =============================================================================
// Pure Platform Output Parsers (100% deterministic unit tests)
// =============================================================================

/**
 * Parses macOS `ioreg -r -w0 -c IOAudioEngine` and `pmset -g assertions`
 * metadata to determine whether microphone audio input is currently active
 * (strictly excluding output-only playback like music or video).
 */
export function parseMacMicOccupancy(
  ioregOutput: string,
  pmsetOutput: string,
): { readonly micActive: boolean; readonly assertionPids: readonly number[] } {
  let micActive = false;

  // Split ioreg output per top-level audio engine block (covering subclasses
  // such as AppleHDAEngineInput / AppleUSBAudioEngine while keeping nested
  // `+-o IOAudioStream` children inside their parent engine block) so output-
  // only playback on one engine never combines with an idle input engine.
  const engineBlocks = ioregOutput.split(
    /^(?=[ \t]*\+-o\s+(?!IOAudioStream\b))/mu,
  );
  for (const block of engineBlocks) {
    if (!/\+-o\s+/u.test(block)) continue;
    const isRunning = /"IOAudioEngineState"\s*=\s*1\b/u.test(block);
    const hasInputDirection =
      /"IOAudioStreamDirection"\s*=\s*1\b/u.test(block) ||
      /"IOAudioEngineInputChannelLayout"\s*=/u.test(block) ||
      /EngineInput\b/u.test(block);
    if (isRunning && hasInputDirection) {
      micActive = true;
      break;
    }
  }

  // Fallback for Apple Silicon HAL audio-input assertions in `pmset -g assertions`:
  // coreaudiod posts `audio-in` / microphone input assertions while a mic is open.
  const assertionPids = new Set<number>();
  for (const line of pmsetOutput.split(/\r?\n/u)) {
    const pidMatch = /pid\s+(\d+)\(([^)]+)\):/u.exec(line);
    if (!pidMatch) continue;
    const pid = Number.parseInt(pidMatch[1]!, 10);
    const procName = (pidMatch[2] ?? "").toLowerCase();
    const lowerLine = line.toLowerCase();

    if (
      procName === "coreaudiod" &&
      (lowerLine.includes("audio-in") ||
        lowerLine.includes("builtinmicrophonedevice") ||
        lowerLine.includes("applehdaengineinput") ||
        lowerLine.includes("microphone"))
    ) {
      micActive = true;
    }
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      procName !== "coreaudiod" &&
      (lowerLine.includes("preventuseridledisplaysleep") ||
        lowerLine.includes("preventuseridlesystemsleep") ||
        lowerLine.includes("noidlesleepassertion") ||
        lowerLine.includes("audio") ||
        lowerLine.includes("call") ||
        lowerLine.includes("meeting"))
    ) {
      assertionPids.add(pid);
    }
  }

  return { micActive, assertionPids: [...assertionPids] };
}

/**
 * Parses JSON output from macOS read-only NSWorkspace runningApplications JXA
 * query and filters to recognized meeting apps, prioritizing apps holding active
 * pmset call/display assertions when multiple meeting apps are open.
 */
export function parseMacRunningApps(
  rawJson: string,
  assertionPids: readonly number[] = [],
): readonly DetectedMeetingApp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const assertionSet = new Set(assertionPids);
  const prioritized: DetectedMeetingApp[] = [];
  const fallback: DetectedMeetingApp[] = [];
  const seenIds = new Set<string>();

  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const pid =
      typeof record.pid === "number" && Number.isInteger(record.pid)
        ? record.pid
        : undefined;
    const matched = matchMeetingApp({
      ...(typeof record.name === "string" ? { name: record.name } : {}),
      ...(typeof record.bundleId === "string"
        ? { bundleId: record.bundleId }
        : {}),
      ...(typeof record.executable === "string"
        ? { executable: record.executable }
        : {}),
      ...(typeof record.windowTitle === "string"
        ? { windowTitle: record.windowTitle }
        : {}),
      ...(pid !== undefined ? { pid } : {}),
    });
    if (!matched || seenIds.has(matched.id)) continue;
    seenIds.add(matched.id);
    if (pid !== undefined && assertionSet.has(pid)) {
      prioritized.push(matched);
    } else {
      fallback.push(matched);
    }
  }

  return [...prioritized, ...fallback];
}

/**
 * Parses macOS `~/Library/DoNotDisturb/DB/Assertions.json` (Sonoma/Sequoia)
 * read-only Focus / Do-Not-Disturb assertion state.
 */
export function parseMacDndAssertions(rawJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawJson.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const data = (parsed as Record<string, unknown>).data;
    if (!Array.isArray(data)) return false;
    for (const entry of data) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const records = (entry as Record<string, unknown>).storeAssertionRecords;
      if (Array.isArray(records) && records.length > 0) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export type WindowsProbeFailureReason =
  | "exit_nonzero"
  | "empty_stdout"
  | "invalid_json"
  | "spawn_error"
  | "timeout";

// Strictly allowlisted .NET / PowerShell exception type tokens ordered from
// most specific to most general. Diagnostic logs only ever emit a compile-time
// literal from this list (or "unknown") — never free-form stderr/stdout text.
const ALLOWLISTED_POWERSHELL_ERROR_CLASSES = [
  "ArgumentNullException",
  "ArgumentException",
  "UnauthorizedAccessException",
  "PSSecurityException",
  "SecurityException",
  "CommandNotFoundException",
  "IncompleteParseException",
  "ParseException",
  "ItemNotFoundException",
  "PropertyNotFoundException",
  "InvalidOperationException",
  "TimeoutException",
  "OutOfMemoryException",
  "Win32Exception",
  "IOException",
  "MethodInvocationException",
  "RuntimeException",
] as const;

export type WindowsProbeErrorClass =
  | (typeof ALLOWLISTED_POWERSHELL_ERROR_CLASSES)[number]
  | "unknown";

const ALLOWLISTED_ERROR_CLASS_PATTERNS: ReadonlyArray<{
  readonly token: (typeof ALLOWLISTED_POWERSHELL_ERROR_CLASSES)[number];
  readonly pattern: RegExp;
}> = ALLOWLISTED_POWERSHELL_ERROR_CLASSES.map((token) => ({
  token,
  pattern: new RegExp(`(?:^|[^A-Za-z0-9_])${token}(?:$|[^A-Za-z0-9_])`),
}));

export function classifyWindowsProbeErrorClass(
  stderr: string,
): WindowsProbeErrorClass {
  if (!stderr) return "unknown";
  for (const entry of ALLOWLISTED_ERROR_CLASS_PATTERNS) {
    if (entry.pattern.test(stderr)) {
      return entry.token;
    }
  }
  return "unknown";
}

type ParsedWindowsCallProbe =
  | { readonly ok: true; readonly result: MeetingCallProbeResult }
  | { readonly ok: false; readonly result: MeetingCallProbeResult };

const EMPTY_CALL_PROBE_RESULT: MeetingCallProbeResult = {
  micActive: false,
  activeApps: [],
  dndActive: false,
  rawClientCount: 0,
};

function tryParseWindowsCallProbeOutput(
  rawJson: string,
): ParsedWindowsCallProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.replace(/^\uFEFF/u, "").trim());
  } catch {
    return { ok: false, result: EMPTY_CALL_PROBE_RESULT };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, result: EMPTY_CALL_PROBE_RESULT };
  }
  const obj = parsed as Record<string, unknown>;
  const dndActive = obj.dndActive === true;
  // PowerShell 5.1 ConvertTo-Json can serialize a 1-element array as a single
  // object; accept both arrays and single object payloads cleanly.
  const rawApps: readonly unknown[] = Array.isArray(obj.apps)
    ? obj.apps
    : obj.apps && typeof obj.apps === "object"
      ? [obj.apps]
      : [];
  const activeApps: DetectedMeetingApp[] = [];
  const seenIds = new Set<string>();
  let rawClientCount = 0;

  for (const item of rawApps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : undefined;
    const bundleId =
      typeof rec.bundleId === "string" ? rec.bundleId : undefined;
    const executable =
      typeof rec.executable === "string" ? rec.executable : undefined;
    const windowTitle =
      typeof rec.windowTitle === "string" ? rec.windowTitle : undefined;
    if (
      !name?.trim() &&
      !bundleId?.trim() &&
      !executable?.trim() &&
      !windowTitle?.trim()
    ) {
      continue;
    }
    rawClientCount += 1;
    const matched = matchMeetingApp({
      ...(name !== undefined ? { name } : {}),
      ...(bundleId !== undefined ? { bundleId } : {}),
      ...(executable !== undefined ? { executable } : {}),
      ...(windowTitle !== undefined ? { windowTitle } : {}),
    });
    if (!matched || seenIds.has(matched.id)) continue;
    seenIds.add(matched.id);
    activeApps.push(matched);
  }

  const micActive = obj.micActive === true || rawClientCount > 0;
  return {
    ok: true,
    result: {
      micActive,
      activeApps,
      dndActive,
      rawClientCount,
    },
  };
}

/**
 * Parses Windows PowerShell read-only CapabilityAccessManager microphone
 * session & Focus Assist JSON output.
 */
export function parseWindowsCallProbeOutput(
  rawJson: string,
): MeetingCallProbeResult {
  return tryParseWindowsCallProbeOutput(rawJson).result;
}

/**
 * Parses Linux `pactl list source-outputs` metadata output (PulseAudio and
 * PipeWire-Pulse). Skips corked/suspended streams and loopback monitor streams.
 */
export function parsePactlSourceOutputs(
  rawStdout: string,
): readonly RawActiveMicClient[] {
  const clients: RawActiveMicClient[] = [];
  const blocks = rawStdout.split(/^Source Output #\d+/mu);

  for (let i = 1; i < blocks.length; i += 1) {
    const block = blocks[i] ?? "";
    // Skip paused / corked source outputs.
    if (/^\s*Corked:\s*yes\b/imu.test(block)) continue;
    // Skip PulseAudio peak-detect / volume-meter monitor probes.
    if (/application\.id\s*=\s*"org\.PulseAudio\.pavucontrol"/iu.test(block)) {
      continue;
    }
    const mediaName = /media\.name\s*=\s*"([^"]*)"/u.exec(block)?.[1]?.trim();
    if (mediaName && /^peak detect$/iu.test(mediaName)) continue;

    const appName = /application\.name\s*=\s*"([^"]*)"/u
      .exec(block)?.[1]
      ?.trim();
    const binary = /application\.process\.binary\s*=\s*"([^"]*)"/u
      .exec(block)?.[1]
      ?.trim();
    const pidRaw = /application\.process\.id\s*=\s*"(\d+)"/u.exec(block)?.[1];
    const pid = pidRaw ? Number.parseInt(pidRaw, 10) : undefined;

    if (!appName && !binary && !mediaName) continue;
    clients.push({
      ...(appName ? { name: appName } : {}),
      ...(binary ? { executable: binary } : {}),
      ...(mediaName ? { mediaName } : {}),
      ...(pid !== undefined && Number.isInteger(pid) ? { pid } : {}),
    });
  }

  return clients;
}

/**
 * Parses Linux `wpctl status` metadata output (PipeWire WirePlumber fallback)
 * for active capture/input streams under the `Audio` -> `Streams` section.
 */
export function parseWpctlStatus(
  rawStdout: string,
): readonly RawActiveMicClient[] {
  const clients: RawActiveMicClient[] = [];
  const lines = rawStdout.split(/\r?\n/u);
  let inAudio = false;
  let inStreams = false;
  let currentApp: string | undefined;
  let currentHasInput = false;

  const flushCurrent = (): void => {
    if (currentApp && currentHasInput) {
      clients.push({ name: currentApp, executable: currentApp });
    }
    currentApp = undefined;
    currentHasInput = false;
  };

  for (const line of lines) {
    if (/^Audio\s*$/u.test(line.trim())) {
      inAudio = true;
      inStreams = false;
      continue;
    }
    if (/^(?:Video|Settings)\s*$/u.test(line.trim())) {
      flushCurrent();
      inAudio = false;
      inStreams = false;
      continue;
    }
    if (!inAudio) continue;
    if (/Streams:/u.test(line)) {
      inStreams = true;
      continue;
    }
    if (!inStreams) continue;

    if (currentApp && /input_[A-Za-z0-9]+.*<|\bcapture\b/iu.test(line)) {
      currentHasInput = true;
      continue;
    }
    // Skip output/playback port lines (`82. output_FL > ...`) which also start
    // with a numeric WirePlumber node id but are not stream headers.
    if (/[<>]/u.test(line)) continue;
    const streamHeader = /^\s*(\d+)\.\s+(.+?)\s*$/u.exec(line);
    if (streamHeader) {
      flushCurrent();
      currentApp = streamHeader[2]!.trim();
    }
  }
  flushCurrent();
  return clients;
}

// =============================================================================
// Platform Probe Implementations
// =============================================================================

const MAC_RUNNING_APPS_JXA = [
  'ObjC.import("AppKit");',
  "const apps = ObjC.unwrap($.NSWorkspace.sharedWorkspace.runningApplications);",
  "const out = [];",
  "for (let i = 0; i < apps.length; i++) {",
  "  const a = apps[i];",
  "  if (Number(a.activationPolicy) !== 0) continue;",
  "  const bundleId = a.bundleIdentifier ? ObjC.unwrap(a.bundleIdentifier) : '';",
  "  const name = a.localizedName ? ObjC.unwrap(a.localizedName) : '';",
  "  const exeUrl = a.executableURL ? ObjC.unwrap(a.executableURL.path) : '';",
  "  out.push({ pid: Number(a.processIdentifier), bundleId: String(bundleId), name: String(name), executable: String(exeUrl) });",
  "}",
  "JSON.stringify(out);",
].join(" ");

// High-confidence packaged MSIX/UWP package-name -> normalized process-name
// allowlist used ONLY when a running process's `.Path` is unreadable (e.g.
// elevated/PPL). Short/generic single-token PFNs (e.g. `teams_...`, `app_...`,
// `chat_...`, `meet_...`) are intentionally excluded so unrelated pathless
// processes can never cause false-positive active-call detection.
export const WINDOWS_PACKAGED_PATHLESS_ALLOWLIST: Readonly<
  Record<string, readonly string[]>
> = {
  msteams: ["msteams"],
  microsoftteams: ["msteams", "microsoftteams"],
  "microsoft.teams": ["msteams", "microsoftteams"],
  "zoomvideocommunications.zoomworkplace": ["zoom", "zoomworkplace"],
  "zoom.workplace": ["zoom", "zoomworkplace"],
  "zoomvideocommunications.zoommeetings": ["zoom", "zoommeetings"],
  ciscowebexmeetings: ["webex", "ciscowebexstart", "ciscocollabhost"],
  "cisco.webex": ["webex", "ciscowebexstart", "ciscocollabhost"],
  webex: ["webex", "ciscowebexstart", "ciscocollabhost"],
  "91750d7e.slack": ["slack"],
  "com.slack.slack": ["slack"],
  "microsoft.skypeapp": ["skype", "skypeapp"],
};

const WINDOWS_PATHLESS_DOTTED_PACKAGE_PATTERN =
  "^[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+$";
const WINDOWS_PATHLESS_MIN_NORM_LENGTH = 10;
const WINDOWS_PATHLESS_GENERIC_LEAF_PATTERN =
  "^(application|background|backgroundhost|backgroundtask|runtimebroker|servicehost|desktopapp|clientapp|helperapp|launcherapp|messenger|connector|framework|extension|component)$";

const WINDOWS_KNOWN_PACKAGED_PROC_MAP_PS = Object.entries(
  WINDOWS_PACKAGED_PATHLESS_ALLOWLIST,
)
  .map(([pkg, procs]) => `'${pkg}' = '${procs.join(",")}'`)
  .join("; ");

// Read-only Windows PowerShell 5.1-safe query of CapabilityAccessManager
// microphone consent store (LastUsedTimeStop == 0 indicates an active mic
// consumer) plus live process confirmation for BOTH NonPackaged Win32 apps and
// packaged UWP/MSIX apps, and Quiet Hours / Focus Assist registry status.
//
// PowerShell 5.1 invariants:
// - Materializes `$script:apps.ToArray()` into a plain `[object[]]` variable
//   before constructing `[PSCustomObject]@{}` (avoids PS 5.1
//   `System.ArgumentException: Argument types do not match` on `@($list)`).
// - Uses targeted `-ErrorAction SilentlyContinue` and `try { ... } catch {}`
//   around registry/process reads instead of global `$ErrorActionPreference`
//   suppression so serialization or script errors surface cleanly.
// - Uses single-quoted literals only (no `"` for `powershell.exe -Command`
//   safety), zero PowerShell 7-only operators, and zero `Add-Type`.
// - NEVER opens any audio device or capture stream.
export const WINDOWS_CALL_PROBE_PS = [
  "$base = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone';",
  "function Has-Prop($o, [string]$n) { return ($null -ne $o -and $null -ne $o.PSObject.Properties[$n]) };",
  "$script:candidates = New-Object System.Collections.Generic.List[object];",
  "function Collect-MicCandidates([string]$root, [bool]$nonPackaged) {",
  "  $children = Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue;",
  "  if ($null -eq $children) { return };",
  "  foreach ($child in $children) {",
  "    $rawKey = [string]$child.PSChildName;",
  "    if (-not $rawKey -or -not $child.PSPath) { continue };",
  "    if (-not $nonPackaged -and $rawKey -eq 'NonPackaged') { continue };",
  "    $props = Get-ItemProperty -LiteralPath $child.PSPath -ErrorAction SilentlyContinue;",
  "    if (-not (Has-Prop $props 'LastUsedTimeStart')) { continue };",
  "    $start = [int64]0; $stop = [int64]-1;",
  "    try {",
  "      $start = [int64]$props.LastUsedTimeStart;",
  "      if (Has-Prop $props 'LastUsedTimeStop') { $stop = [int64]$props.LastUsedTimeStop } else { $stop = [int64]0 }",
  "    } catch { continue };",
  "    if ($start -gt 0 -and $stop -eq 0) {",
  "      $cand = [PSCustomObject]@{ rawKey = $rawKey; nonPackaged = $nonPackaged };",
  "      $script:candidates.Add($cand);",
  "    };",
  "  };",
  "};",
  "Collect-MicCandidates $base $false;",
  "Collect-MicCandidates (Join-Path $base 'NonPackaged') $true;",
  "$script:apps = New-Object System.Collections.Generic.List[object];",
  "if ($script:candidates.Count -gt 0) {",
  "  $hasPackaged = $false;",
  "  foreach ($c in $script:candidates) { if (-not $c.nonPackaged) { $hasPackaged = $true; break } };",
  "  $byName = @{};",
  "  $userProcs = New-Object System.Collections.Generic.List[object];",
  "  $curSid = [int]0;",
  "  try { $curSid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId } catch {};",
  "  $rawProcs = Get-Process -ErrorAction SilentlyContinue;",
  "  if ($null -ne $rawProcs) {",
  "    foreach ($p in $rawProcs) {",
  "      $pName = ''; try { $pName = [string]$p.ProcessName } catch {};",
  "      if (-not $pName) { continue };",
  "      $pSid = [int]-1; try { $pSid = [int]$p.SessionId } catch {};",
  "      if ($curSid -ne 0 -and $pSid -ge 0 -and $pSid -ne $curSid) { continue };",
  "      $wt = ''; try { $wt = [string]$p.MainWindowTitle } catch {};",
  "      $pPath = '';",
  "      if ($hasPackaged) { try { if ($null -ne $p.Path) { $pPath = [string]$p.Path } } catch {} };",
  "      $pInfo = [PSCustomObject]@{ name = $pName; path = $pPath; title = $wt };",
  "      $k = $pName.ToLowerInvariant();",
  "      if (-not $byName.ContainsKey($k)) { $byName[$k] = New-Object System.Collections.Generic.List[object] };",
  "      $byName[$k].Add($pInfo);",
  "      if ($hasPackaged) { $userProcs.Add($pInfo) };",
  "    };",
  "  };",
  "  $repoLoaded = $false; $repoPkgKeys = $null;",
  `  $knownPkgProcs = @{ ${WINDOWS_KNOWN_PACKAGED_PROC_MAP_PS} };`,
  "  foreach ($cand in $script:candidates) {",
  "    $rawKey = [string]$cand.rawKey;",
  "    if ($cand.nonPackaged) {",
  "      $exe = $rawKey -replace '#', '\\';",
  "      $leaf = ($exe -replace '[/\\\\]+$', '') -replace '^.*[/\\\\]', '';",
  "      $cleanName = $leaf -replace '(?i)\\.(exe|com|bat|cmd|msi|msix)$', '';",
  "      $procKey = $cleanName.ToLowerInvariant();",
  "      if (-not $procKey -or -not $byName.ContainsKey($procKey)) { continue };",
  "      $matched = $byName[$procKey];",
  "      if ($matched.Count -eq 0) { continue };",
  "      $title = '';",
  "      foreach ($mp in $matched) { if ($mp.title) { $title = $mp.title; break } };",
  "      $entry = [PSCustomObject]@{ name = $cleanName; bundleId = ''; executable = $exe; windowTitle = $title };",
  "      $script:apps.Add($entry);",
  "      continue;",
  "    };",
  "    $idx = $rawKey.LastIndexOf('_'); $pkgName = $rawKey; $pubId = '';",
  "    if ($idx -gt 0 -and $idx -lt ($rawKey.Length - 1)) {",
  "      $pkgName = $rawKey.Substring(0, $idx); $pubId = $rawKey.Substring($idx + 1);",
  "    };",
  "    $cleanName = $pkgName -replace '(?i)\\.(exe|com|bat|cmd|msi|msix)$', '';",
  "    $matched = New-Object System.Collections.Generic.List[object];",
  "    $escPkg = [regex]::Escape($pkgName);",
  "    if ($pubId) { $winAppsRe = '(?i)\\\\WindowsApps\\\\' + $escPkg + '(?:_[^\\\\]*)?_' + [regex]::Escape($pubId) + '\\\\' } else { $winAppsRe = '(?i)\\\\WindowsApps\\\\' + $escPkg + '(?:_[^\\\\]*)?\\\\' };",
  "    foreach ($up in $userProcs) { if ($up.path -and ($up.path -match $winAppsRe)) { $matched.Add($up) } };",
  "    if ($matched.Count -eq 0) {",
  "      if (-not $repoLoaded) {",
  "        $repoLoaded = $true;",
  "        $repoPkgKeys = Get-ChildItem -LiteralPath 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages' -ErrorAction SilentlyContinue;",
  "      };",
  "      if ($null -ne $repoPkgKeys) {",
  "        if ($pubId) { $fullRe = '(?i)^' + $escPkg + '(?:_.*)?_' + [regex]::Escape($pubId) + '$' } else { $fullRe = '(?i)^' + $escPkg + '(?:_|$)' };",
  "        $prefixes = New-Object System.Collections.Generic.List[string];",
  "        foreach ($rk in $repoPkgKeys) {",
  "          if (-not $rk.PSPath -or ([string]$rk.PSChildName -notmatch $fullRe)) { continue };",
  "          $rProps = Get-ItemProperty -LiteralPath $rk.PSPath -ErrorAction SilentlyContinue;",
  "          if (Has-Prop $rProps 'PackageRootFolder') {",
  "            $rf = [string]$rProps.PackageRootFolder;",
  "            if ($rf) { $prefixes.Add(($rf -replace '\\\\+$', '') + '\\') };",
  "          };",
  "        };",
  "        if ($prefixes.Count -gt 0) {",
  "          foreach ($up in $userProcs) {",
  "            if (-not $up.path) { continue };",
  "            foreach ($pref in $prefixes) {",
  "              if ($up.path.StartsWith($pref, [System.StringComparison]::OrdinalIgnoreCase)) { $matched.Add($up); break };",
  "            };",
  "          };",
  "        };",
  "      };",
  "    };",
  "    if ($matched.Count -eq 0) {",
  "      $allowedNorms = New-Object System.Collections.Generic.List[string];",
  "      $pkgLower = $cleanName.ToLowerInvariant();",
  "      if ($knownPkgProcs.ContainsKey($pkgLower)) {",
  "        foreach ($tok in ([string]$knownPkgProcs[$pkgLower]).Split(',')) { if ($tok) { $allowedNorms.Add($tok) } };",
  `      } elseif ($cleanName -match '${WINDOWS_PATHLESS_DOTTED_PACKAGE_PATTERN}') {`,
  "        $normFull = ($cleanName -replace '[^A-Za-z0-9]+', '').ToLowerInvariant();",
  `        if ($normFull.Length -ge ${WINDOWS_PATHLESS_MIN_NORM_LENGTH}) { $allowedNorms.Add($normFull) };`,
  "        $candLeaf = (($cleanName -replace '^.*\\.', '') -replace '[^A-Za-z0-9]+', '').ToLowerInvariant();",
  `        if ($candLeaf.Length -ge ${WINDOWS_PATHLESS_MIN_NORM_LENGTH} -and ($candLeaf -notmatch '${WINDOWS_PATHLESS_GENERIC_LEAF_PATTERN}')) { $allowedNorms.Add($candLeaf) };`,
  "      };",
  "      if ($allowedNorms.Count -gt 0) {",
  "        foreach ($up in $userProcs) {",
  "          if ($up.path) { continue };",
  "          $upNorm = ($up.name -replace '[^A-Za-z0-9]+', '').ToLowerInvariant();",
  "          if ($upNorm -and $allowedNorms.Contains($upNorm)) { $matched.Add($up) };",
  "        };",
  "      };",
  "    };",
  "    if ($matched.Count -eq 0) { continue };",
  "    $title = ''; $exeOut = '';",
  "    foreach ($mp in $matched) {",
  "      if ($mp.title) { $title = $mp.title; if ($mp.path) { $exeOut = $mp.path } elseif ($mp.name) { $exeOut = $mp.name }; break };",
  "    };",
  "    if (-not $exeOut) { foreach ($mp in $matched) { if ($mp.path) { $exeOut = $mp.path; break } } };",
  "    if (-not $exeOut) { foreach ($mp in $matched) { if ($mp.name) { $exeOut = $mp.name; break } } };",
  "    if (-not $exeOut) { $exeOut = $rawKey };",
  "    $entry = [PSCustomObject]@{ name = $cleanName; bundleId = $rawKey; executable = $exeOut; windowTitle = $title };",
  "    $script:apps.Add($entry);",
  "  };",
  "};",
  "$dnd = $false;",
  "$notif = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings' -ErrorAction SilentlyContinue;",
  "if ((Has-Prop $notif 'NOC_GLOBAL_SETTING_TOASTS_ENABLED') -and 0 -eq $notif.NOC_GLOBAL_SETTING_TOASTS_ENABLED) { $dnd = $true };",
  "$qh = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\QuietHours' -ErrorAction SilentlyContinue;",
  "if ((Has-Prop $qh 'Enable') -and 1 -eq $qh.Enable) { $dnd = $true };",
  "[object[]]$appsArr = $script:apps.ToArray();",
  "[PSCustomObject]@{ micActive = ($appsArr.Length -gt 0); apps = $appsArr; dndActive = [bool]$dnd } | ConvertTo-Json -Compress -Depth 4;",
]
  .map((line) => line.trim())
  .join(" ");

function readBoundedPrivateText(filePath: string): string | undefined {
  try {
    const stat = lstatSync(filePath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_DND_FILE_BYTES
    ) {
      return undefined;
    }
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Awaits every promise in a fixed-arity tuple via `Promise.allSettled` before
 * rethrowing the first rejection. Used by parallel OS probes so sibling child
 * processes always finish terminating before an abort or failure propagates.
 */
async function awaitAllSettledTuple<
  const T extends readonly Promise<unknown>[],
>(promises: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(promises);
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  return results.map((result) =>
    result.status === "fulfilled" ? result.value : undefined,
  ) as { -readonly [K in keyof T]: Awaited<T[K]> };
}

export interface DefaultPlatformProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly runner?: BoundedCommandRunner;
  readonly homeDir?: string;
  readonly readDndFile?: (filePath: string) => string | undefined;
  readonly log?: Pick<Logger, "warn">;
}

export function createDefaultMeetingCallProbe(
  options: DefaultPlatformProbeOptions = {},
): MeetingCallPlatformProbe {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? createBoundedCommandRunner({ platform });
  const homeDir = options.homeDir ?? os.homedir();
  const readDndFile = options.readDndFile ?? readBoundedPrivateText;
  const log = options.log;
  let disposed = false;

  if (platform === "darwin") {
    const capability: MeetingCallDetectorPlatformCapability = {
      supported: true,
      platform: "darwin",
      mode: "native_coreaudio_probe",
    };

    const readMacDnd = async (signal?: AbortSignal): Promise<boolean> => {
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      const assertionsPath = path.join(
        homeDir,
        "Library",
        "DoNotDisturb",
        "DB",
        "Assertions.json",
      );
      const raw = readDndFile(assertionsPath);
      if (raw !== undefined) {
        return parseMacDndAssertions(raw);
      }
      // Best-effort fallback for older macOS notification center state.
      try {
        const res = await runner.run(
          "defaults",
          [
            "-currentHost",
            "read",
            "com.apple.notificationcenterui",
            "doNotDisturb",
          ],
          { timeoutMs: 1_000, ...(signal ? { signal } : {}) },
        );
        return res.exitCode === 0 && res.stdout.trim() === "1";
      } catch (error) {
        if (error instanceof CallProbeAbortedError) throw error;
        return false;
      }
    };

    return {
      platform,
      getCapability: async (signal?: AbortSignal) => {
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        return capability;
      },
      probe: async (signal?: AbortSignal): Promise<MeetingCallProbeResult> => {
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        const swallowNonAbort = (error: unknown): BoundedCommandResult => {
          if (error instanceof CallProbeAbortedError) throw error;
          return { stdout: "", stderr: "", exitCode: 1 };
        };
        const [ioregRes, pmsetRes, dndActive] = await awaitAllSettledTuple([
          runner
            .run("ioreg", ["-r", "-w0", "-c", "IOAudioEngine"], {
              ...(signal ? { signal } : {}),
            })
            .catch(swallowNonAbort),
          runner
            .run("pmset", ["-g", "assertions"], {
              ...(signal ? { signal } : {}),
            })
            .catch(swallowNonAbort),
          readMacDnd(signal),
        ]);

        const { micActive, assertionPids } = parseMacMicOccupancy(
          ioregRes.stdout,
          pmsetRes.stdout,
        );
        if (!micActive) {
          return {
            micActive: false,
            activeApps: [],
            dndActive,
            rawClientCount: 0,
          };
        }

        const appsRes = await runner
          .run("osascript", ["-l", "JavaScript", "-e", MAC_RUNNING_APPS_JXA], {
            ...(signal ? { signal } : {}),
          })
          .catch((error: unknown) => {
            if (error instanceof CallProbeAbortedError) throw error;
            return { stdout: "[]", stderr: "", exitCode: 1 };
          });

        const activeApps = parseMacRunningApps(appsRes.stdout, assertionPids);
        return {
          micActive: true,
          activeApps,
          dndActive,
          rawClientCount: activeApps.length,
        };
      },
      dispose: () => {
        disposed = true;
        return runner.dispose();
      },
    };
  }

  if (platform === "win32") {
    const capability: MeetingCallDetectorPlatformCapability = {
      supported: true,
      platform: "win32",
      mode: "windows_audio_session_probe",
    };
    let lastFailureKey: string | undefined;

    const logWin32FailureOnce = (fields: {
      readonly reason: WindowsProbeFailureReason;
      readonly exitCode: number | null;
      readonly stdoutBytes: number;
      readonly stderrBytes: number;
      readonly errorClass?: WindowsProbeErrorClass;
    }): void => {
      const key = `${fields.reason}:${fields.exitCode ?? "null"}:${fields.errorClass ?? "none"}`;
      if (lastFailureKey === key) return;
      lastFailureKey = key;
      log?.warn("meeting_call_detector.win32_probe_failed", {
        reason: fields.reason,
        exitCode: fields.exitCode,
        stdoutBytes: fields.stdoutBytes,
        stderrBytes: fields.stderrBytes,
        ...(fields.errorClass !== undefined
          ? { errorClass: fields.errorClass }
          : {}),
      });
    };

    return {
      platform,
      getCapability: async (signal?: AbortSignal) => {
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        return capability;
      },
      probe: async (signal?: AbortSignal): Promise<MeetingCallProbeResult> => {
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        let runnerFailureReason: "timeout" | "spawn_error" | undefined;
        const res = await runner
          .run(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              WINDOWS_CALL_PROBE_PS,
            ],
            { timeoutMs: 2_500, ...(signal ? { signal } : {}) },
          )
          .catch((error: unknown) => {
            if (error instanceof CallProbeAbortedError) throw error;
            runnerFailureReason =
              error instanceof CallProbeTimeoutError
                ? "timeout"
                : "spawn_error";
            return { stdout: "", stderr: "", exitCode: null };
          });
        const stdoutBytes = Buffer.byteLength(res.stdout, "utf8");
        const stderrBytes = Buffer.byteLength(res.stderr, "utf8");
        const errorClass =
          stderrBytes > 0
            ? classifyWindowsProbeErrorClass(res.stderr)
            : undefined;
        if (runnerFailureReason !== undefined) {
          logWin32FailureOnce({
            reason: runnerFailureReason,
            exitCode: null,
            stdoutBytes: 0,
            stderrBytes: 0,
          });
          return EMPTY_CALL_PROBE_RESULT;
        }
        const stdoutTrimmed = res.stdout.trim();
        if (res.exitCode !== 0) {
          logWin32FailureOnce({
            reason: "exit_nonzero",
            exitCode: res.exitCode,
            stdoutBytes,
            stderrBytes,
            errorClass: errorClass ?? "unknown",
          });
          return EMPTY_CALL_PROBE_RESULT;
        }
        if (!stdoutTrimmed) {
          logWin32FailureOnce({
            reason: "empty_stdout",
            exitCode: res.exitCode,
            stdoutBytes,
            stderrBytes,
            ...(errorClass !== undefined ? { errorClass } : {}),
          });
          return EMPTY_CALL_PROBE_RESULT;
        }
        const parsed = tryParseWindowsCallProbeOutput(res.stdout);
        if (!parsed.ok) {
          logWin32FailureOnce({
            reason: "invalid_json",
            exitCode: res.exitCode,
            stdoutBytes,
            stderrBytes,
            ...(errorClass !== undefined ? { errorClass } : {}),
          });
          return parsed.result;
        }
        lastFailureKey = undefined;
        return parsed.result;
      },
      dispose: () => {
        disposed = true;
        lastFailureKey = undefined;
        return runner.dispose();
      },
    };
  }

  if (platform === "linux") {
    let cachedBackend: "pactl" | "wpctl" | "none" | undefined;

    const detectLinuxBackend = async (
      signal?: AbortSignal,
    ): Promise<"pactl" | "wpctl" | "none"> => {
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      if (cachedBackend !== undefined) return cachedBackend;
      try {
        const pactlRes = await runner.run("pactl", ["info"], {
          timeoutMs: 1_200,
          ...(signal ? { signal } : {}),
        });
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        if (pactlRes.exitCode === 0) {
          cachedBackend = "pactl";
          return cachedBackend;
        }
      } catch (error) {
        if (error instanceof CallProbeAbortedError) throw error;
        // Fall through to wpctl check.
      }
      try {
        const wpctlRes = await runner.run("wpctl", ["status"], {
          timeoutMs: 1_200,
          ...(signal ? { signal } : {}),
        });
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        if (wpctlRes.exitCode === 0) {
          cachedBackend = "wpctl";
          return cachedBackend;
        }
      } catch (error) {
        if (error instanceof CallProbeAbortedError) throw error;
        // Neither tool available.
      }
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      cachedBackend = "none";
      return cachedBackend;
    };

    const readLinuxDnd = async (signal?: AbortSignal): Promise<boolean> => {
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      try {
        const res = await runner.run(
          "gsettings",
          ["get", "org.gnome.desktop.notifications", "show-banners"],
          { timeoutMs: 800, ...(signal ? { signal } : {}) },
        );
        return res.exitCode === 0 && res.stdout.trim() === "false";
      } catch (error) {
        if (error instanceof CallProbeAbortedError) throw error;
        return false;
      }
    };

    return {
      platform,
      getCapability: async (
        signal?: AbortSignal,
      ): Promise<MeetingCallDetectorPlatformCapability> => {
        const backend = await detectLinuxBackend(signal);
        if (backend === "none") {
          return {
            supported: false,
            platform: "linux",
            mode: "unsupported",
            reason:
              "Neither pactl (PulseAudio/PipeWire-Pulse) nor wpctl (PipeWire) is available.",
          };
        }
        return {
          supported: true,
          platform: "linux",
          mode: "linux_pipewire_pulse_probe",
        };
      },
      probe: async (signal?: AbortSignal): Promise<MeetingCallProbeResult> => {
        if (disposed || signal?.aborted) throw new CallProbeAbortedError();
        const backend = await detectLinuxBackend(signal);
        if (backend === "none") {
          return {
            micActive: false,
            activeApps: [],
            dndActive: false,
            rawClientCount: 0,
          };
        }
        const swallowNonAbort = (error: unknown): BoundedCommandResult => {
          if (error instanceof CallProbeAbortedError) throw error;
          return { stdout: "", stderr: "", exitCode: 1 };
        };
        const [rawClients, dndActive] = await awaitAllSettledTuple([
          (async (): Promise<readonly RawActiveMicClient[]> => {
            if (backend === "pactl") {
              const res = await runner
                .run("pactl", ["list", "source-outputs"], {
                  ...(signal ? { signal } : {}),
                })
                .catch(swallowNonAbort);
              return res.exitCode === 0
                ? parsePactlSourceOutputs(res.stdout)
                : [];
            }
            const res = await runner
              .run("wpctl", ["status"], { ...(signal ? { signal } : {}) })
              .catch(swallowNonAbort);
            return res.exitCode === 0 ? parseWpctlStatus(res.stdout) : [];
          })(),
          readLinuxDnd(signal),
        ]);

        const activeApps: DetectedMeetingApp[] = [];
        const seenIds = new Set<string>();
        for (const client of rawClients) {
          const matched = matchMeetingApp(client);
          if (!matched || seenIds.has(matched.id)) continue;
          seenIds.add(matched.id);
          activeApps.push(matched);
        }

        return {
          micActive: rawClients.length > 0,
          activeApps,
          dndActive,
          rawClientCount: rawClients.length,
        };
      },
      dispose: () => {
        disposed = true;
        cachedBackend = undefined;
        return runner.dispose();
      },
    };
  }

  return {
    platform,
    getCapability: async (signal?: AbortSignal) => {
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      return {
        supported: false,
        platform,
        mode: "unsupported",
        reason: `OS call auto-detection is not supported on platform "${platform}".`,
      };
    },
    probe: async (signal?: AbortSignal) => {
      if (disposed || signal?.aborted) throw new CallProbeAbortedError();
      return {
        micActive: false,
        activeApps: [],
        dndActive: false,
        rawClientCount: 0,
      };
    },
    dispose: () => {
      disposed = true;
      return runner.dispose();
    },
  };
}
