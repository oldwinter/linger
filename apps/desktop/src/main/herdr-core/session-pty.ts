import { execFile } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

import {
  callHerdrCoreRpc,
  HerdrCoreRpcError,
  type HerdrCoreDialTarget,
} from "./protocol.js";
import type {
  HerdrCoreLoginSession,
  HerdrCorePtyUsage,
  HerdrCoreSessionRepairResult,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const PTY_EXHAUSTED_CODE = "pty_exhausted";
export const DEFAULT_SESSION_REPAIR_COOLDOWN_MS = 60_000;
const MIN_PTY_RESERVE = 96;
const LAUNCHCTL_TIMEOUT_MS = 2_000;
const SYSCTL_TIMEOUT_MS = 2_000;
const PS_TIMEOUT_MS = 2_000;
const MAX_DARWIN_PID = 0x7fffffff;
const DEFAULT_VERIFY_ATTEMPTS = 32;
const DEFAULT_VERIFY_INTERVAL_MS = 250;
const RESTART_STOP_WAIT_TIMEOUT_MS = 1_500;
const RESTART_STOP_POLL_INTERVAL_MS = 100;
const SERVER_START_TIMEOUT_MS = 10_000;
const SERVER_START_RETRY_DELAY_MS = 250;

const OS_ERROR_6_PATTERN = /\b(?:os\s+error\s+6|errno\s*=?\s*6)\b/iu;
const ENXIO_PATTERN = /\benxio\b/iu;
const ENOSPC_PATTERN = /\b(?:enospc|os\s+error\s+28|errno\s*=?\s*28)\b/iu;
const PTY_CONTEXT_PATTERN =
  /(?:\b(?:pty|ptys|ptmx|tty|openpty|pseudoterminal)\b|\/dev\/(?:pts|ptmx|tty))/iu;

interface HolderInfoWire {
  readonly current?: boolean;
  readonly instance?: string;
  readonly pid?: number;
  readonly terminals?: number;
}

interface HelloLoginSessionWire {
  readonly login_session?: {
    readonly gui?: boolean;
  } | null;
}

interface StatusHoldersWire {
  readonly holder?: HolderInfoWire | null;
  readonly holders?: readonly HolderInfoWire[];
  readonly live?: number;
}

export interface ProcessIdentity {
  readonly uid: number;
  readonly startTime: string;
  readonly comm: string;
}

export interface RetiredHolderTarget {
  readonly pid: number;
  readonly instance?: string;
  readonly terminals: number;
  readonly uid?: number;
  readonly startTime?: string;
}

export function computePtyReserve(maxPtys: number): number {
  if (!Number.isFinite(maxPtys) || maxPtys <= 0) return 0;
  const maxInt = Math.trunc(maxPtys);
  const reserve = Math.max(MIN_PTY_RESERVE, Math.floor(maxInt / 5));
  return Math.min(maxInt, reserve);
}

let cachedDarwinPtmxMax: number | null = null;

export interface PtyUsageDeps {
  readonly platform?: NodeJS.Platform;
  readonly readDarwinMax?: () => Promise<number | null>;
  readonly readDevNames?: () => readonly string[];
  readonly readFileText?: (filePath: string) => string;
}

async function defaultReadDarwinPtmxMax(): Promise<number | null> {
  if (cachedDarwinPtmxMax !== null) return cachedDarwinPtmxMax;
  try {
    const res = await execFileAsync(
      "/usr/sbin/sysctl",
      ["-n", "kern.tty.ptmx_max"],
      {
        timeout: SYSCTL_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    const parsed = Number.parseInt(String(res.stdout ?? "").trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      cachedDarwinPtmxMax = parsed;
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function isDarwinTtysDevice(name: string): boolean {
  if (!name.startsWith("ttys") || name.length <= 4) return false;
  for (let i = 4; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

export async function readHostPtyUsage(
  deps: PtyUsageDeps = {},
): Promise<HerdrCorePtyUsage | null> {
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") {
    const maxPtys = await (deps.readDarwinMax ?? defaultReadDarwinPtmxMax)();
    if (maxPtys === null || maxPtys <= 0) return null;
    try {
      const names = (deps.readDevNames ?? (() => readdirSync("/dev")))();
      let used = 0;
      for (const name of names) {
        if (isDarwinTtysDevice(name)) used += 1;
      }
      return {
        used,
        max: maxPtys,
        reserve: computePtyReserve(maxPtys),
      };
    } catch {
      return null;
    }
  }
  if (platform === "linux") {
    const readText =
      deps.readFileText ?? ((p: string) => readFileSync(p, "utf8"));
    try {
      const used = Number.parseInt(
        readText("/proc/sys/kernel/pty/nr").trim(),
        10,
      );
      const maxPtys = Number.parseInt(
        readText("/proc/sys/kernel/pty/max").trim(),
        10,
      );
      if (
        !Number.isFinite(used) ||
        used < 0 ||
        !Number.isFinite(maxPtys) ||
        maxPtys <= 0
      ) {
        return null;
      }
      return {
        used,
        max: maxPtys,
        reserve: computePtyReserve(maxPtys),
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Classifies errors from a PTY allocation path (POST /terminals -> terminal.run)
 * as PTY exhaustion using structured error kinds and word-boundary errno matches
 * so unrelated errors like "connection refused (os error 61)" or ordinary disk
 * ENOSPC are never misclassified.
 */
export function isPtyExhaustedError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof HerdrCoreRpcError) {
    if (error.kind.toLowerCase() === PTY_EXHAUSTED_CODE) return true;
    return (
      matchesPtyExhaustedSignature(error.message) ||
      matchesPtyExhaustedSignature(error.hint ?? "")
    );
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (typeof error === "object" && error !== null && "code" in error) {
    const rawCode = (error as { readonly code?: unknown }).code;
    const code = typeof rawCode === "string" ? rawCode.toUpperCase() : "";
    if (code === "ENXIO") return true;
    if (code === "ENOSPC") {
      const rawPath =
        "path" in error &&
        typeof (error as { readonly path?: unknown }).path === "string"
          ? (error as { readonly path: string }).path
          : "";
      return (
        PTY_CONTEXT_PATTERN.test(message) || PTY_CONTEXT_PATTERN.test(rawPath)
      );
    }
  }
  return matchesPtyExhaustedSignature(message);
}

function matchesPtyExhaustedSignature(raw: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (
    lower.includes(PTY_EXHAUSTED_CODE) ||
    lower.includes("out of ptys") ||
    lower.includes("no more ptys") ||
    lower.includes("all ptys in use") ||
    ENXIO_PATTERN.test(raw) ||
    OS_ERROR_6_PATTERN.test(raw)
  ) {
    return true;
  }
  if (ENOSPC_PATTERN.test(raw) && PTY_CONTEXT_PATTERN.test(raw)) {
    return true;
  }
  return false;
}

export function formatPtyExhaustedMessage(
  usage: HerdrCorePtyUsage | null,
): string {
  if (usage && usage.max > 0) {
    return `Host PTY limit reached (${usage.used}/${usage.max} PTYs in use; safety reserve ${usage.reserve}). Close unused terminals before starting a new one.`;
  }
  return "Host PTY limit reached. Close unused terminals before starting a new one.";
}

export class SessionRepairError extends Error {
  readonly status: number;
  readonly code: string;
  readonly loginSession?: HerdrCoreLoginSession;

  constructor(
    status: number,
    code: string,
    message: string,
    loginSession?: HerdrCoreLoginSession,
  ) {
    super(message);
    this.name = "SessionRepairError";
    this.status = status;
    this.code = code;
    this.loginSession = loginSession;
  }
}

export interface SessionProbeResult {
  readonly status: HerdrCoreLoginSession;
  readonly hostManagerName: string;
  readonly hostIsGui: boolean;
  /** True only when herdr-core explicitly returned hello.login_session.gui and server.status. */
  readonly coreConfirmed: boolean;
  /** True when server.status omitted the authoritative holders array (for example {"live": 1}). */
  readonly holdersUnconfirmed?: boolean;
  readonly liveTerminals?: number;
  readonly retiredHolders: readonly RetiredHolderTarget[];
}

export interface SessionRepairerDeps {
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly verifyAttempts?: number;
  readonly verifyIntervalMs?: number;
  readonly selfPid?: number;
  readonly selfUid?: number;
  readonly queryManagerName?: () => Promise<string>;
  readonly inspectProcess?: (pid: number) => Promise<ProcessIdentity | null>;
  readonly signalHup?: (pid: number) => void;
  readonly startServer?: (target: HerdrCoreDialTarget) => Promise<void>;
  readonly socketExists?: (socketPath: string) => boolean;
  readonly detect?: (
    target: HerdrCoreDialTarget,
  ) => Promise<SessionProbeResult>;
  readonly restart?: (target: HerdrCoreDialTarget) => Promise<void>;
  readonly handoff?: (
    targets: readonly RetiredHolderTarget[],
  ) => Promise<number>;
}

async function defaultQueryLaunchctlManagerName(): Promise<string> {
  try {
    const res = await execFileAsync("/bin/launchctl", ["managername"], {
      timeout: LAUNCHCTL_TIMEOUT_MS,
      windowsHide: true,
    });
    return String(res.stdout ?? "").trim();
  } catch {
    return "Background";
  }
}

export function isValidDarwinPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1 && pid <= MAX_DARWIN_PID;
}

function isHerdrCoreHolderComm(comm: string): boolean {
  const lower = comm.trim().toLowerCase();
  if (!lower) return false;
  const base = lower.split("/").pop() ?? lower;
  return base === "hc" || base.includes("herdr");
}

async function defaultInspectDarwinProcess(
  pid: number,
): Promise<ProcessIdentity | null> {
  if (!isValidDarwinPid(pid)) return null;
  try {
    const res = await execFileAsync(
      "/bin/ps",
      ["-o", "uid=,lstart=,comm=", "-p", String(pid)],
      {
        timeout: PS_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    const line = String(res.stdout ?? "")
      .trim()
      .split(/\r?\n/u)[0]
      ?.trim();
    if (!line) return null;
    // Format: "<uid> <Day> <Mon> <DD> <HH:MM:SS> <YYYY> <comm...>"
    const match =
      /^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(
        line,
      );
    if (!match) return null;
    const uid = Number.parseInt(match[1]!, 10);
    if (!Number.isInteger(uid) || uid < 0) return null;
    return {
      uid,
      startTime: match[2]!.trim(),
      comm: match[3]!.trim(),
    };
  } catch {
    return null;
  }
}

async function collectRetiredHolderTargets(
  coreGui: boolean,
  status: StatusHoldersWire | null,
  selfUid: number,
  inspectProcess: (pid: number) => Promise<ProcessIdentity | null>,
): Promise<RetiredHolderTarget[]> {
  if (!status || !Array.isArray(status.holders)) return [];
  const seen = new Set<number>();
  const rawHolders: HolderInfoWire[] = [];
  const consider = (holder: HolderInfoWire | null | undefined): void => {
    if (!holder || !holder.terminals || holder.terminals <= 0) return;
    const pid = holder.pid;
    if (typeof pid !== "number" || !isValidDarwinPid(pid) || seen.has(pid)) {
      return;
    }
    seen.add(pid);
    rawHolders.push(holder);
  };
  for (const holder of status.holders) {
    if (!holder.current || !coreGui) {
      consider(holder);
    }
  }
  if (!coreGui && status.holder) {
    consider(status.holder);
  }
  const targets: RetiredHolderTarget[] = [];
  for (const holder of rawHolders) {
    const pid = holder.pid!;
    const ident = await inspectProcess(pid).catch(() => null);
    const verifiedIdentity =
      ident !== null &&
      Boolean(ident.startTime) &&
      (selfUid < 0 || ident.uid === selfUid) &&
      isHerdrCoreHolderComm(ident.comm);
    targets.push({
      pid,
      ...(typeof holder.instance === "string" && holder.instance.trim()
        ? { instance: holder.instance.trim() }
        : {}),
      terminals: holder.terminals ?? 0,
      ...(verifiedIdentity
        ? { uid: ident.uid, startTime: ident.startTime }
        : {}),
    });
  }
  return targets;
}

export async function handoffRetiredHoldersVerified(
  targets: readonly RetiredHolderTarget[],
  deps: {
    readonly selfPid?: number;
    readonly selfUid?: number;
    readonly inspectProcess?: (pid: number) => Promise<ProcessIdentity | null>;
    readonly signalHup?: (pid: number) => void;
  } = {},
): Promise<number> {
  const selfPid = deps.selfPid ?? process.pid;
  const selfUid =
    deps.selfUid ??
    (typeof process.getuid === "function" ? process.getuid() : -1);
  const inspect = deps.inspectProcess ?? defaultInspectDarwinProcess;
  const signalHup =
    deps.signalHup ?? ((pid: number) => process.kill(pid, "SIGHUP"));

  let handedOff = 0;
  for (const target of targets) {
    if (!isValidDarwinPid(target.pid) || target.pid === selfPid) continue;
    if (selfUid < 0) continue;
    // Never signal a holder lacking a verified pre-restart continuity fingerprint.
    if (!target.startTime) continue;
    if (target.uid !== undefined && target.uid !== selfUid) continue;
    const ident = await inspect(target.pid).catch(() => null);
    if (!ident) continue;
    if (ident.uid !== selfUid) continue;
    if (!isHerdrCoreHolderComm(ident.comm)) continue;
    if (ident.startTime !== target.startTime) continue;
    try {
      signalHup(target.pid);
      handedOff += 1;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { readonly code?: unknown }).code)
          : "";
      if (code === "ESRCH") continue;
      throw error;
    }
  }
  return handedOff;
}

function countUnverifiedRetiredHolders(
  targets: readonly RetiredHolderTarget[],
  reportedCount: number,
): number {
  let unverified = 0;
  for (const target of targets) {
    if (!target.startTime) {
      unverified += 1;
    }
  }
  if (reportedCount > targets.length) {
    unverified += reportedCount - targets.length;
  }
  return unverified;
}

function filterVerifiedRetiredHolders(
  targets: readonly RetiredHolderTarget[],
): RetiredHolderTarget[] {
  return targets.filter((target) => Boolean(target.startTime));
}

function matchRemainingRetiredHolders(
  before: readonly RetiredHolderTarget[],
  after: readonly RetiredHolderTarget[],
): RetiredHolderTarget[] {
  if (before.length === 0 || after.length === 0) return [];
  const beforeByPid = new Map<number, RetiredHolderTarget>();
  for (const target of before) {
    if (!target.startTime) continue;
    beforeByPid.set(target.pid, target);
  }
  if (beforeByPid.size === 0) return [];
  const matched: RetiredHolderTarget[] = [];
  for (const current of after) {
    const prev = beforeByPid.get(current.pid);
    if (!prev) {
      // Never signal a PID that only appeared after restart.
      continue;
    }
    if (
      (prev.instance || current.instance) &&
      prev.instance !== current.instance
    ) {
      continue;
    }
    if (
      prev.uid !== undefined &&
      current.uid !== undefined &&
      prev.uid !== current.uid
    ) {
      continue;
    }
    if (current.startTime && current.startTime !== prev.startTime) {
      continue;
    }
    matched.push({
      ...current,
      startTime: prev.startTime,
      ...(prev.uid !== undefined ? { uid: prev.uid } : {}),
    });
  }
  return matched;
}

function defaultSocketExists(socketPath: string): boolean {
  try {
    return lstatSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

async function defaultStartHerdrCoreServer(
  target: HerdrCoreDialTarget,
): Promise<void> {
  const binaryPath = target.binaryPath?.trim();
  if (!binaryPath) {
    throw new Error("herdr-core binary path is unavailable");
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...target.env,
  };
  if (target.session && target.session !== "default") {
    env.HC_SESSION = target.session;
  }
  await execFileAsync(binaryPath, ["server", "start"], {
    env,
    timeout: SERVER_START_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
}

/**
 * Coordinates macOS Aqua login session detection and explicit user-triggered
 * repair with singleflight deduplication, monotonic 60-second cooldown,
 * verified holder handoff, post-repair confirmation, and fail-closed refusal
 * when the host session itself is not Aqua. NEVER triggers automatically.
 */
export class HerdrCoreSessionRepairer {
  readonly #platform: NodeJS.Platform;
  readonly #supported: boolean;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  readonly #verifyAttempts: number;
  readonly #verifyIntervalMs: number;
  readonly #deps: SessionRepairerDeps;
  #inFlight: Promise<HerdrCoreSessionRepairResult> | null = null;
  #lastRepairAtMs: number | null = null;

  constructor(deps: SessionRepairerDeps = {}) {
    this.#platform = deps.platform ?? process.platform;
    this.#supported = this.#platform === "darwin" || Boolean(deps.detect);
    this.#now = deps.now ?? (() => performance.now());
    this.#cooldownMs = Math.max(
      1,
      deps.cooldownMs ?? DEFAULT_SESSION_REPAIR_COOLDOWN_MS,
    );
    this.#verifyAttempts = Math.max(
      1,
      deps.verifyAttempts ?? DEFAULT_VERIFY_ATTEMPTS,
    );
    this.#verifyIntervalMs = Math.max(
      0,
      deps.verifyIntervalMs ?? (deps.detect ? 0 : DEFAULT_VERIFY_INTERVAL_MS),
    );
    this.#deps = deps;
  }

  async detect(
    target: HerdrCoreDialTarget,
  ): Promise<HerdrCoreLoginSession | undefined> {
    if (!this.#supported) {
      return undefined;
    }
    const probe = await this.#probe(target);
    if (!probe.coreConfirmed) {
      return undefined;
    }
    return probe.status;
  }

  async repair(
    target: HerdrCoreDialTarget,
  ): Promise<HerdrCoreSessionRepairResult> {
    if (!this.#supported) {
      throw new SessionRepairError(
        501,
        "HERDR_CORE_SESSION_REPAIR_UNSUPPORTED",
        "herdr-core login session repair is only supported on macOS.",
      );
    }
    if (this.#inFlight) {
      return this.#inFlight;
    }
    const now = this.#now();
    if (
      this.#lastRepairAtMs !== null &&
      now - this.#lastRepairAtMs < this.#cooldownMs
    ) {
      const remainingSec = Math.max(
        1,
        Math.ceil((this.#cooldownMs - (now - this.#lastRepairAtMs)) / 1000),
      );
      throw new SessionRepairError(
        429,
        "HERDR_CORE_REPAIR_COOLDOWN",
        `Session repair cooldown active; retry in ${remainingSec}s.`,
      );
    }
    const flight = this.#executeRepair(target).finally(() => {
      if (this.#inFlight === flight) {
        this.#inFlight = null;
      }
    });
    this.#inFlight = flight;
    return flight;
  }

  async #probe(target: HerdrCoreDialTarget): Promise<SessionProbeResult> {
    if (this.#deps.detect) {
      return this.#deps.detect(target);
    }

    const hostManager =
      (
        await (
          this.#deps.queryManagerName ?? defaultQueryLaunchctlManagerName
        )()
      ).trim() || "Background";
    const hostIsGui = hostManager.toLowerCase() === "aqua";

    const [hello, status] = await Promise.all([
      callHerdrCoreRpc<HelloLoginSessionWire>(
        target,
        "hello",
        { generation: 1, framed: false },
        3_000,
      ).catch(() => null),
      callHerdrCoreRpc<StatusHoldersWire>(
        target,
        "server.status",
        {},
        3_000,
      ).catch(() => null),
    ]);

    const hasCoreGui = typeof hello?.login_session?.gui === "boolean";
    const hasCoreStatus = status !== null;
    const holdersUnconfirmed = !Array.isArray(status?.holders);
    const liveTerminals =
      typeof status?.live === "number" && Number.isFinite(status.live)
        ? Math.max(0, Math.trunc(status.live))
        : 0;
    const coreGui = hasCoreGui ? Boolean(hello?.login_session?.gui) : false;
    const effectiveManager = hasCoreGui
      ? coreGui
        ? "Aqua"
        : "Background"
      : "unknown";
    const selfUid =
      this.#deps.selfUid ??
      (typeof process.getuid === "function" ? process.getuid() : -1);
    const inspectProcess =
      this.#deps.inspectProcess ?? defaultInspectDarwinProcess;
    const retiredHolders =
      hasCoreGui && hasCoreStatus && !holdersUnconfirmed
        ? await collectRetiredHolderTargets(
            coreGui,
            status,
            selfUid,
            inspectProcess,
          )
        : [];

    return {
      status: {
        gui: coreGui,
        manager_name: effectiveManager,
        retired_ssh_holders: retiredHolders.length,
      },
      hostManagerName: hostManager,
      hostIsGui,
      coreConfirmed: hasCoreGui && hasCoreStatus,
      holdersUnconfirmed,
      liveTerminals,
      retiredHolders,
    };
  }

  async #pollConfirm(
    target: HerdrCoreDialTarget,
    ready: (probe: SessionProbeResult) => boolean,
  ): Promise<{
    readonly probe: SessionProbeResult | null;
    readonly ok: boolean;
  }> {
    let lastProbe: SessionProbeResult | null = null;
    for (let attempt = 0; attempt < this.#verifyAttempts; attempt += 1) {
      const probe = await this.#probe(target).catch(() => null);
      if (probe) {
        lastProbe = probe;
        if (ready(probe)) {
          return { probe, ok: true };
        }
      }
      if (attempt + 1 < this.#verifyAttempts && this.#verifyIntervalMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#verifyIntervalMs);
          timer.unref?.();
        });
      }
    }
    return { probe: lastProbe, ok: false };
  }

  async #defaultRestartIntoAqua(target: HerdrCoreDialTarget): Promise<void> {
    let restartError: Error | null = null;
    try {
      await callHerdrCoreRpc(
        target,
        "server.restart",
        {},
        SERVER_START_TIMEOUT_MS,
      );
    } catch (error) {
      restartError =
        error instanceof Error
          ? error
          : new Error(
              typeof error === "string" ? error : "herdr-core restart failed",
            );
    }

    const hasBinary = Boolean(target.binaryPath?.trim());
    if (!hasBinary && !this.#deps.startServer) {
      if (restartError) {
        throw restartError;
      }
      return;
    }

    const socketExists = this.#deps.socketExists ?? defaultSocketExists;
    const socketPath = target.socketPath?.trim() ?? "";
    if (socketPath) {
      const deadline = this.#now() + RESTART_STOP_WAIT_TIMEOUT_MS;
      while (socketExists(socketPath) && this.#now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, RESTART_STOP_POLL_INTERVAL_MS);
          timer.unref?.();
        });
      }
    }

    const startFn = this.#deps.startServer ?? defaultStartHerdrCoreServer;
    let startError: Error | null = null;
    try {
      await startFn(target);
    } catch (firstErr) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SERVER_START_RETRY_DELAY_MS);
        timer.unref?.();
      });
      try {
        await startFn(target);
      } catch (secondErr) {
        const rawErr = secondErr ?? firstErr;
        startError =
          rawErr instanceof Error
            ? rawErr
            : new Error(
                typeof rawErr === "string"
                  ? rawErr
                  : "herdr-core server start failed",
              );
      }
    }

    if (startError) {
      if (socketPath && socketExists(socketPath)) {
        return;
      }
      throw startError;
    }
  }

  async #executeRepair(
    target: HerdrCoreDialTarget,
  ): Promise<HerdrCoreSessionRepairResult> {
    const before = await this.#probe(target);
    if (!before.hostIsGui) {
      throw new SessionRepairError(
        409,
        "HERDR_CORE_NON_GUI_SESSION",
        `Refusing repair: host session manager is "${before.hostManagerName}" (not Aqua GUI). Run from a macOS desktop login session.`,
        before.coreConfirmed ? before.status : undefined,
      );
    }
    if (!before.coreConfirmed || before.holdersUnconfirmed) {
      return {
        repaired: false,
        reason: "unconfirmed_session",
        message:
          "Cannot confirm herdr-core login session and holder inventory; refusing to claim healthy or mutate state blindly.",
      };
    }
    if (before.status.gui && before.status.retired_ssh_holders === 0) {
      return {
        repaired: false,
        already_healthy: true,
        message:
          "herdr-core is already running in an Aqua GUI login session with no retired SSH holders.",
        login_session: before.status,
      };
    }

    let mutated = false;
    let restarted = false;
    try {
      if (!before.status.gui) {
        mutated = true;
        restarted = true;
        const restartFn =
          this.#deps.restart ??
          ((dialTarget: HerdrCoreDialTarget) =>
            this.#defaultRestartIntoAqua(dialTarget));
        await restartFn(target);
      }

      let currentProbe: SessionProbeResult = before;
      if (restarted) {
        const confirmed = await this.#pollConfirm(
          target,
          (probe) =>
            probe.coreConfirmed &&
            !probe.holdersUnconfirmed &&
            probe.status.gui,
        );
        if (!confirmed.ok) {
          if (confirmed.probe?.coreConfirmed && !confirmed.probe.status.gui) {
            return {
              repaired: false,
              reason: "still_background",
              message:
                "Restart completed, but herdr-core still reports a non-GUI Background login session.",
              login_session: confirmed.probe.status,
            };
          }
          if (
            confirmed.probe?.coreConfirmed &&
            confirmed.probe.holdersUnconfirmed
          ) {
            return {
              repaired: false,
              reason: "verification_failed",
              message:
                "Restart completed, but herdr-core server.status omitted authoritative holder inventory; cannot confirm retired holders.",
            };
          }
          return {
            repaired: false,
            reason: "verification_failed",
            message:
              "Restart completed, but herdr-core did not confirm an Aqua GUI login session within the verification window.",
          };
        }
        currentProbe = confirmed.probe!;
      }

      const skippedUncertainHolders = countUnverifiedRetiredHolders(
        before.retiredHolders,
        before.status.retired_ssh_holders,
      );

      const targetsToHandoff = restarted
        ? matchRemainingRetiredHolders(
            before.retiredHolders,
            currentProbe.retiredHolders,
          )
        : filterVerifiedRetiredHolders(before.retiredHolders);

      let handedOff = 0;
      if (targetsToHandoff.length > 0) {
        mutated = true;
        const handoffFn =
          this.#deps.handoff ??
          ((targets: readonly RetiredHolderTarget[]) =>
            handoffRetiredHoldersVerified(targets, {
              selfPid: this.#deps.selfPid,
              selfUid: this.#deps.selfUid,
              inspectProcess: this.#deps.inspectProcess,
              signalHup: this.#deps.signalHup,
            }));
        handedOff = await handoffFn(targetsToHandoff);
      }

      let finalProbe: SessionProbeResult | null = currentProbe;
      const alreadyFinal =
        currentProbe.coreConfirmed &&
        !currentProbe.holdersUnconfirmed &&
        currentProbe.status.gui &&
        currentProbe.status.retired_ssh_holders === 0;
      if (!alreadyFinal) {
        const confirmed = await this.#pollConfirm(
          target,
          (probe) =>
            probe.coreConfirmed &&
            !probe.holdersUnconfirmed &&
            probe.status.gui &&
            probe.status.retired_ssh_holders === 0,
        );
        finalProbe = confirmed.probe;
      }

      if (!finalProbe?.coreConfirmed || finalProbe.holdersUnconfirmed) {
        return {
          repaired: false,
          ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
          reason: "verification_failed",
          message:
            "Could not confirm post-repair herdr-core login session and authoritative holder inventory.",
        };
      }

      if (!finalProbe.status.gui) {
        return {
          repaired: false,
          ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
          reason: "still_background",
          message:
            "herdr-core still reports a non-GUI Background login session after repair.",
          login_session: finalProbe.status,
        };
      }

      if (finalProbe.status.retired_ssh_holders > 0) {
        return {
          repaired: false,
          ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
          reason: "holders_remaining",
          message: `herdr-core is in Aqua, but ${finalProbe.status.retired_ssh_holders} retired SSH holder(s) still host active terminals.`,
          login_session: finalProbe.status,
        };
      }

      if (skippedUncertainHolders > 0) {
        return {
          repaired: false,
          ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
          reason: "unverified_holders_skipped",
          message: `herdr-core is in Aqua, but ${skippedUncertainHolders} pre-restart retired SSH holder(s) lacked verified identity fingerprints and were skipped without signaling.`,
          login_session: finalProbe.status,
        };
      }

      return {
        repaired: true,
        ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
        message: "Repaired herdr-core into the Aqua GUI login session.",
        login_session: finalProbe.status,
      };
    } finally {
      if (mutated) {
        this.#lastRepairAtMs = this.#now();
      }
    }
  }
}
