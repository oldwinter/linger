import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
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

interface HolderInfoWire {
  readonly current?: boolean;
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

export function isPtyExhaustedError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof HerdrCoreRpcError) {
    if (error.kind.toLowerCase() === PTY_EXHAUSTED_CODE) return true;
    if (
      matchesPtyExhaustedSignature(error.message) ||
      matchesPtyExhaustedSignature(error.hint ?? "")
    ) {
      return true;
    }
  }
  if (typeof error === "object" && error !== null && "code" in error) {
    const rawCode = (error as { readonly code?: unknown }).code;
    const code = typeof rawCode === "string" ? rawCode.toUpperCase() : "";
    if (code === "ENXIO" || code === "ENOSPC") return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return matchesPtyExhaustedSignature(message);
}

function matchesPtyExhaustedSignature(raw: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (
    lower.includes("pty_exhausted") ||
    lower.includes("os error 6") ||
    lower.includes("enxio") ||
    lower.includes("out of ptys") ||
    lower.includes("no more ptys") ||
    lower.includes("all ptys in use")
  ) {
    return true;
  }
  if (
    (lower.includes("os error 28") || lower.includes("enospc")) &&
    (lower.includes("pty") || lower.includes("ptmx") || lower.includes("tty"))
  ) {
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
  readonly retiredHolderPids: readonly number[];
}

export interface SessionRepairerDeps {
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly queryManagerName?: () => Promise<string>;
  readonly detect?: (
    target: HerdrCoreDialTarget,
  ) => Promise<SessionProbeResult>;
  readonly restart?: (target: HerdrCoreDialTarget) => Promise<void>;
  readonly handoff?: (pids: readonly number[]) => Promise<number>;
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

function collectRetiredHolderPids(
  coreGui: boolean,
  status: StatusHoldersWire | null,
): number[] {
  if (!status) return [];
  const seen = new Set<number>();
  const add = (pid: number | undefined): void => {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) return;
    seen.add(pid);
  };
  for (const holder of status.holders ?? []) {
    if (!holder.terminals || holder.terminals <= 0) continue;
    if (!holder.current || !coreGui) {
      add(holder.pid);
    }
  }
  if (!coreGui && status.holder && (status.holder.terminals ?? 0) > 0) {
    add(status.holder.pid);
  }
  return [...seen];
}

async function defaultHandoffHolders(pids: readonly number[]): Promise<number> {
  let handedOff = 0;
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      process.kill(pid, "SIGHUP");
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

/**
 * Coordinates macOS Aqua login session detection and explicit user-triggered
 * repair with singleflight deduplication, 60-second cooldown, and fail-closed
 * refusal when the host session itself is not Aqua.
 * NEVER triggers automatically.
 */
export class HerdrCoreSessionRepairer {
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  readonly #deps: SessionRepairerDeps;
  #inFlight: Promise<HerdrCoreSessionRepairResult> | null = null;
  #lastRepairAtMs = 0;

  constructor(deps: SessionRepairerDeps = {}) {
    this.#platform = deps.platform ?? process.platform;
    this.#now = deps.now ?? (() => Date.now());
    this.#cooldownMs = Math.max(
      1,
      deps.cooldownMs ?? DEFAULT_SESSION_REPAIR_COOLDOWN_MS,
    );
    this.#deps = deps;
  }

  async detect(
    target: HerdrCoreDialTarget,
  ): Promise<HerdrCoreLoginSession | undefined> {
    if (this.#platform !== "darwin" && !this.#deps.detect) {
      return undefined;
    }
    const probe = await this.#probe(target);
    return probe.status;
  }

  async repair(
    target: HerdrCoreDialTarget,
  ): Promise<HerdrCoreSessionRepairResult> {
    if (this.#inFlight) {
      return this.#inFlight;
    }
    const now = this.#now();
    if (
      this.#lastRepairAtMs > 0 &&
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
    if (this.#platform !== "darwin") {
      return {
        status: {
          gui: true,
          manager_name: this.#platform,
          retired_ssh_holders: 0,
        },
        hostManagerName: this.#platform,
        hostIsGui: true,
        retiredHolderPids: [],
      };
    }

    const hostManager =
      (
        await (
          this.#deps.queryManagerName ?? defaultQueryLaunchctlManagerName
        )()
      ).trim() || "Background";
    const hostIsGui = hostManager.toLowerCase() === "aqua";
    let coreGui = hostIsGui;
    let effectiveManager = hostManager;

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

    if (typeof hello?.login_session?.gui === "boolean") {
      coreGui = hello.login_session.gui;
      effectiveManager = coreGui
        ? effectiveManager.toLowerCase() === "background"
          ? "Aqua"
          : effectiveManager
        : "Background";
    }
    const retiredPids = collectRetiredHolderPids(coreGui, status);

    return {
      status: {
        gui: coreGui,
        manager_name: effectiveManager,
        retired_ssh_holders: retiredPids.length,
      },
      hostManagerName: hostManager,
      hostIsGui,
      retiredHolderPids: retiredPids,
    };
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
        before.status,
      );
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

    if (!before.status.gui) {
      const restartFn =
        this.#deps.restart ??
        (async (dialTarget: HerdrCoreDialTarget) => {
          await callHerdrCoreRpc(dialTarget, "server.restart", {}, 10_000);
        });
      await restartFn(target);
    }

    let handedOff = 0;
    if (before.retiredHolderPids.length > 0) {
      handedOff = await (this.#deps.handoff ?? defaultHandoffHolders)(
        before.retiredHolderPids,
      );
    }

    const after = await this.#probe(target).catch(() => null);
    this.#lastRepairAtMs = this.#now();

    const finalSession: HerdrCoreLoginSession = after?.status ?? {
      gui: true,
      manager_name: "Aqua",
      retired_ssh_holders: Math.max(
        0,
        before.status.retired_ssh_holders - handedOff,
      ),
    };

    return {
      repaired: true,
      ...(handedOff > 0 ? { handed_off_holders: handedOff } : {}),
      message: "Repaired herdr-core into the Aqua GUI login session.",
      login_session: finalSession,
    };
  }
}
