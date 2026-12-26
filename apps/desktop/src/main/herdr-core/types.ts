export interface HerdrCoreDetection {
  readonly installed: boolean;
  readonly running: boolean;
  readonly binaryPath: string | null;
  readonly socketPath: string | null;
  readonly session: string;
  readonly platform: NodeJS.Platform;
  readonly sharedCore: boolean;
  readonly version: string | null;
  readonly installHint: string;
}

export interface HerdrCoreBridgeConnectionInfo {
  readonly running: boolean;
  readonly baseUrl: string | null;
  readonly wsBaseUrl: string | null;
  readonly token: string | null;
  readonly detection: HerdrCoreDetection;
}

export interface HerdrCoreStartServerResult {
  readonly ok: boolean;
  readonly detection: HerdrCoreDetection;
  readonly error?: string;
}

export interface HerdrCoreStatusRecord {
  readonly state?: string | null;
  readonly status?: string | null;
  readonly msg?: string | null;
  readonly kind?: string | null;
  readonly app?: string | null;
  readonly title?: string | null;
  readonly progress?: number | null;
  readonly detail?: string | null;
}

export function terminalStatusWord(
  terminal: Pick<HerdrCoreTerminal, "status">,
): string | null {
  const word = terminal.status?.state ?? terminal.status?.status;
  return typeof word === "string" && word.trim().length > 0
    ? word.trim()
    : null;
}

export type HerdrCoreTerminalHealthKind = "ok" | "disconnected" | "usage_limit";

export type HerdrCoreTerminalHealthWindowKind =
  | "session"
  | "5h"
  | "daily"
  | "weekly"
  | "monthly";

export interface HerdrCoreTerminalHealth {
  readonly kind: HerdrCoreTerminalHealthKind;
  readonly reset_at?: string;
  readonly window_kind?: HerdrCoreTerminalHealthWindowKind;
  readonly resume_cmd?: string;
  readonly message?: string;
}

export interface HerdrCoreLoginSession {
  readonly gui: boolean;
  readonly manager_name: string;
  readonly retired_ssh_holders: number;
}

export interface HerdrCorePtyUsage {
  readonly used: number;
  readonly max: number;
  readonly reserve: number;
}

export interface HerdrCoreSessionRepairResult {
  readonly repaired: boolean;
  readonly already_healthy?: boolean;
  readonly handed_off_holders?: number;
  readonly reason?: string;
  readonly message?: string;
  readonly login_session?: HerdrCoreLoginSession;
}

export interface HerdrCoreTerminal {
  readonly address: string;
  readonly name?: string | null;
  readonly state: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly labels: Readonly<Record<string, string>>;
  readonly parent?: string | null;
  readonly template?: string | null;
  readonly title?: string;
  readonly cols: number;
  readonly rows: number;
  readonly created_ms: number;
  readonly exit_code?: number | null;
  readonly signal?: number | null;
  readonly reason?: string | null;
  readonly pid?: number | null;
  readonly keep?: boolean;
  readonly reported?: boolean;
  readonly turn?: number;
  readonly status?: HerdrCoreStatusRecord | null;
  readonly status_ms?: number | null;
  readonly health?: HerdrCoreTerminalHealth;
  readonly muted?: boolean;
  readonly pinned?: boolean;
  readonly sleeping?: boolean;
  readonly permission_mode?: "ask" | "auto" | "bypass";
  readonly foreground?: {
    readonly pid?: number | null;
    readonly name?: string | null;
    readonly argv?: readonly string[] | null;
    readonly cwd?: string | null;
    readonly command?: string | null;
  } | null;
}

export interface HerdrCoreMachine {
  readonly name: string;
  readonly host?: string | null;
  readonly id?: string | null;
  readonly target?: string | null;
  readonly via?: boolean;
  readonly state?: string | null;
  readonly version?: string | null;
  readonly connected?: boolean;
  readonly needs_login?: boolean;
  readonly keeps_running_after_logout?: boolean | null;
  readonly logout_linger_user?: string | null;
  readonly error?: string | null;
  readonly live_count?: number;
  readonly blocked_count?: number;
}

export interface HerdrCoreTemplate {
  readonly name: string;
  readonly description?: string | null;
  readonly command?: string | readonly string[] | null;
  readonly error?: string | null;
}

export interface HerdrCoreStatusPayload {
  readonly available: boolean;
  readonly version: string | null;
  readonly core_id: string | null;
  readonly core_name: string | null;
  readonly pid: number | null;
  readonly uptime_ms: number | null;
  readonly live_count: number;
  readonly finished_count: number;
  readonly blocked_count: number;
  readonly working_count: number;
  readonly machines: readonly HerdrCoreMachine[];
  readonly shared_core: boolean;
  readonly socket_path: string | null;
  readonly binary_path: string | null;
  readonly features?: readonly string[];
  readonly login_session?: HerdrCoreLoginSession;
  readonly pty_usage?: HerdrCorePtyUsage;
}

export interface HerdrCoreActivityTerminal {
  readonly address: string;
  readonly label: string;
  readonly status: "working" | "blocked";
  readonly detail?: string;
  readonly machine?: string;
  readonly isRemote: boolean;
  readonly progress?: number;
}

export interface HerdrCoreActivitySummary {
  readonly available: boolean;
  readonly workingCount: number;
  readonly blockedCount: number;
  readonly primaryLabel?: string;
  readonly terminals?: readonly HerdrCoreActivityTerminal[];
}

/** Maximum raw byte payload allowed for `terminal.put` (16 MiB). */
export const MAX_HERDR_CORE_PUT_BYTES = 16 * 1024 * 1024;

/** Maximum serialized byte length allowed for `doc.set` (1 MiB, matching herdr-core). */
export const MAX_HERDR_CORE_DOC_BYTES = 1024 * 1024;
