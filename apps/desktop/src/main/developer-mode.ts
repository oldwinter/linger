// Pure main-process logic for LingerX Developer Mode and Local Automation (CDP).
// Kept free of runtime "electron" imports so it stays unit-tested and satisfies
// desktop IPC/import boundary invariants.

import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  DEFAULT_DEVELOPER_CDP_PORT,
  DEVELOPER_CDP_HOST,
  MAX_DEVELOPER_CDP_PORT,
  MIN_DEVELOPER_CDP_PORT,
  type DesktopCdpBindState,
  type DesktopCdpCliOverrideExitHint,
  type DesktopCdpRuntimeSource,
  type DesktopCdpRuntimeStatus,
  type DesktopDeveloperModeState,
} from "../shared/developer-mode-api.js";
import { desktopConfig, developerModeConfigSchema } from "./config.js";

export interface PersistedDeveloperModeConfig {
  readonly enabled: boolean;
  readonly cdpEnabled: boolean;
  readonly cdpPort: number;
}

export const DEFAULT_DEVELOPER_MODE_CONFIG: PersistedDeveloperModeConfig = {
  enabled: false,
  cdpEnabled: false,
  cdpPort: DEFAULT_DEVELOPER_CDP_PORT,
};

export const SANITIZED_CDP_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-address",
  "remote-allow-origins",
] as const;

const STRICT_DIGITS_RE = /^[0-9]{4,5}$/;

export function isValidCdpPort(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_DEVELOPER_CDP_PORT &&
    value <= MAX_DEVELOPER_CDP_PORT
  );
}

export function parseCdpPortValue(raw: string): number | undefined {
  if (!STRICT_DIGITS_RE.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return isValidCdpPort(parsed) ? parsed : undefined;
}

export function formatCdpAddress(port: number): string {
  return `${DEVELOPER_CDP_HOST}:${port}`;
}

export interface ParsedCliCdpArgs {
  readonly hasPortFlag: boolean;
  readonly port?: number;
  readonly invalidPortFlag: boolean;
  readonly hasAddressFlag: boolean;
  readonly hasAllowOriginsFlag: boolean;
}

/**
 * Strictly parses Chromium remote debugging CLI flags from `argv`.
 * - Stops at the `--` end-of-options sentinel.
 * - Accepts `--remote-debugging-port=<port>` and `--remote-debugging-port <port>`
 *   only when `<port>` is an integer in `1024..65534`.
 * - Marks missing, non-numeric, out-of-range, or conflicting repeated port flags
 *   as invalid so startup fails closed instead of leaving bad flags on Chromium.
 */
export function parseCliCdpArgs(argv: readonly string[]): ParsedCliCdpArgs {
  let hasPortFlag = false;
  let port: number | undefined;
  let invalidPortFlag = false;
  let hasAddressFlag = false;
  let hasAllowOriginsFlag = false;

  const recordPortCandidate = (rawValue: string | undefined): void => {
    hasPortFlag = true;
    if (typeof rawValue !== "string") {
      invalidPortFlag = true;
      port = undefined;
      return;
    }
    const parsed = parseCdpPortValue(rawValue.trim());
    if (parsed === undefined) {
      invalidPortFlag = true;
      port = undefined;
      return;
    }
    if (port !== undefined && port !== parsed) {
      invalidPortFlag = true;
      port = undefined;
      return;
    }
    if (!invalidPortFlag) {
      port = parsed;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    if (arg === "--") break;

    if (arg === "--remote-debugging-address") {
      hasAddressFlag = true;
      const next = argv[i + 1];
      if (typeof next === "string" && !next.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--remote-debugging-address=")) {
      hasAddressFlag = true;
      continue;
    }
    if (arg === "--remote-allow-origins") {
      hasAllowOriginsFlag = true;
      const next = argv[i + 1];
      if (typeof next === "string" && !next.startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--remote-allow-origins=")) {
      hasAllowOriginsFlag = true;
      continue;
    }
    if (arg === "--remote-debugging-port") {
      const next = argv[i + 1];
      if (typeof next === "string" && !next.startsWith("-")) {
        recordPortCandidate(next);
        i += 1;
      } else {
        recordPortCandidate(undefined);
      }
      continue;
    }
    if (arg.startsWith("--remote-debugging-port=")) {
      recordPortCandidate(arg.slice("--remote-debugging-port=".length));
    }
  }

  return {
    hasPortFlag,
    ...(!invalidPortFlag && port !== undefined ? { port } : {}),
    invalidPortFlag,
    hasAddressFlag,
    hasAllowOriginsFlag,
  };
}

/**
 * Synchronously reads and validates persisted developerMode config before
 * `app.whenReady()`, using the exact same `desktopConfig` schema as
 * `ConfigStore`. Fails closed (CDP disabled) if `config.json` is missing,
 * unreadable, corrupt, has any invalid top-level field, or has any invalid
 * `developerMode` field.
 */
export function readPersistedDeveloperModeSync(
  userDataDir: string,
): PersistedDeveloperModeConfig {
  if (!userDataDir) return DEFAULT_DEVELOPER_MODE_CONFIG;
  let raw: string;
  try {
    raw = readFileSync(path.join(userDataDir, "config.json"), "utf8");
  } catch {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/u, ""));
  } catch {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }

  // Must match ConfigStore's top-level schema so an unreadable config never
  // activates CDP before ConfigStore rejects it.
  const fullConfig = desktopConfig.safeParse(parsed);
  if (!fullConfig.success) {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }

  const rawDeveloperMode = (parsed as Record<string, unknown>).developerMode;
  if (rawDeveloperMode === undefined) {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }

  // Validate developerMode strictly without `.catch(undefined)` masking bad types.
  const devResult = developerModeConfigSchema.safeParse(rawDeveloperMode);
  if (!devResult.success) {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }

  return devResult.data;
}

export interface StartupCdpDecision {
  readonly active: boolean;
  readonly source: DesktopCdpRuntimeSource;
  readonly host: typeof DEVELOPER_CDP_HOST;
  readonly port?: number;
  readonly cliPort?: number;
  /** Switches to strip via `app.commandLine.removeSwitch(name)` before appending. */
  readonly removeSwitches: readonly string[];
  /** Switches to apply via `app.commandLine.appendSwitch(name, value)` before ready. */
  readonly switches: ReadonlyArray<readonly [name: string, value: string]>;
}

/**
 * Resolves pre-ready Chromium CDP command-line switches.
 * Security contract:
 * - Always strips any pre-existing `remote-debugging-port`,
 *   `remote-debugging-address`, and `remote-allow-origins` switches first.
 * - Default OFF unless explicitly enabled by a valid CLI port or valid config.
 * - Always writes back ONLY `remote-debugging-address=127.0.0.1` and
 *   `remote-debugging-port=<port>` (`1024..65534`), never `0.0.0.0` or
 *   `--remote-allow-origins=*`.
 * - CLI `--remote-debugging-port` takes precedence over persisted config; an
 *   explicit invalid or conflicting CLI port fails closed instead of falling
 *   back to config.
 */
export function resolveStartupCdpDecision(options: {
  readonly argv: readonly string[];
  readonly userDataDir: string;
}): StartupCdpDecision {
  const cli = parseCliCdpArgs(options.argv);
  if (cli.hasPortFlag) {
    if (cli.invalidPortFlag || cli.port === undefined) {
      return {
        active: false,
        source: "disabled",
        host: DEVELOPER_CDP_HOST,
        removeSwitches: SANITIZED_CDP_SWITCHES,
        switches: [],
      };
    }
    return {
      active: true,
      source: "cli",
      host: DEVELOPER_CDP_HOST,
      port: cli.port,
      cliPort: cli.port,
      removeSwitches: SANITIZED_CDP_SWITCHES,
      switches: [
        ["remote-debugging-address", DEVELOPER_CDP_HOST],
        ["remote-debugging-port", String(cli.port)],
      ],
    };
  }

  const persisted = readPersistedDeveloperModeSync(options.userDataDir);
  if (!persisted.cdpEnabled || !isValidCdpPort(persisted.cdpPort)) {
    return {
      active: false,
      source: "disabled",
      host: DEVELOPER_CDP_HOST,
      removeSwitches: SANITIZED_CDP_SWITCHES,
      switches: [],
    };
  }

  return {
    active: true,
    source: "config",
    host: DEVELOPER_CDP_HOST,
    port: persisted.cdpPort,
    removeSwitches: SANITIZED_CDP_SWITCHES,
    switches: [
      ["remote-debugging-address", DEVELOPER_CDP_HOST],
      ["remote-debugging-port", String(persisted.cdpPort)],
    ],
  };
}

export interface StartupCommandLineLike {
  removeSwitch(switchName: string): void;
  appendSwitch(switchName: string, value?: string): void;
}

/**
 * Scrubs all remote debugging switches from Chromium's command line and then
 * writes back only validated loopback switches when CDP is active.
 */
export function applyStartupCdpSwitches(
  commandLine: StartupCommandLineLike,
  decision: StartupCdpDecision,
): void {
  for (const name of decision.removeSwitches) {
    commandLine.removeSwitch(name);
  }
  if (!decision.active || !isValidCdpPort(decision.port)) {
    return;
  }
  for (const [name, value] of decision.switches) {
    commandLine.appendSwitch(name, value);
  }
}

export function resolveCliOverrideExitHint(options?: {
  readonly platform?: NodeJS.Platform;
  readonly isPackaged?: boolean;
}): DesktopCdpCliOverrideExitHint {
  if (options?.platform === "darwin" && options?.isPackaged) {
    return "restart_clears_cli";
  }
  return "relaunch_without_cli";
}

export function initialCdpRuntimeStatus(
  decision: StartupCdpDecision,
  runtimeEnv?: {
    readonly platform?: NodeJS.Platform;
    readonly isPackaged?: boolean;
  },
): DesktopCdpRuntimeStatus {
  if (!decision.active || decision.port === undefined) {
    return {
      active: false,
      host: DEVELOPER_CDP_HOST,
      source: "disabled",
      bindState: "inactive",
    };
  }
  return {
    active: true,
    host: DEVELOPER_CDP_HOST,
    port: decision.port,
    address: formatCdpAddress(decision.port),
    source: decision.source,
    bindState: "pending",
    ...(decision.cliPort !== undefined
      ? {
          cliPort: decision.cliPort,
          cliOverrideExitHint: resolveCliOverrideExitHint(runtimeEnv),
        }
      : {}),
  };
}

export interface LoopbackCdpProbeOptions {
  readonly timeoutMs?: number;
  readonly request?: typeof http.request;
  readonly signal?: AbortSignal;
}

const DEFAULT_CDP_PROBE_TIMEOUT_MS = 500;
const MAX_CDP_PROBE_BODY_BYTES = 16 * 1024;

function isValidLoopbackCdpVersionPayload(
  parsed: unknown,
  expectedPort: number,
): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  const wsUrlRaw = record.webSocketDebuggerUrl;
  const protocolVersion = record["Protocol-Version"];
  if (typeof wsUrlRaw !== "string" || typeof protocolVersion !== "string") {
    return false;
  }
  if (protocolVersion.trim().length === 0) {
    return false;
  }
  let wsUrl: URL;
  try {
    wsUrl = new URL(wsUrlRaw);
  } catch {
    return false;
  }
  return (
    wsUrl.protocol === "ws:" &&
    wsUrl.hostname === DEVELOPER_CDP_HOST &&
    Number(wsUrl.port) === expectedPort &&
    wsUrl.pathname.startsWith("/devtools/")
  );
}

/**
 * Pure loopback self-check against `http://127.0.0.1:<port>/json/version`.
 * - Enforces an absolute wall-clock deadline (`timeoutMs`) so slow-drip
 *   streaming responses cannot bypass timeout.
 * - Sends no `Origin` header, bypasses proxies, and makes zero external calls
 *   (strictly compatible with Air-Gapped Mode).
 * - Distinguishes confirmed loopback CDP (`listening`), non-CDP listener or
 *   address collision (`port_in_use`), no listener (`not_listening`), and
 *   timeout/transport errors (`probe_failed`).
 */
export function probeLoopbackCdpEndpoint(
  port: number,
  options: LoopbackCdpProbeOptions = {},
): Promise<DesktopCdpBindState> {
  if (!isValidCdpPort(port)) return Promise.resolve("inactive");
  if (options.signal?.aborted) return Promise.resolve("probe_failed");

  const timeoutMs = Math.max(
    1,
    options.timeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS,
  );
  const requestFn = options.request ?? http.request;

  return new Promise<DesktopCdpBindState>((resolve) => {
    let settled = false;
    let activeRes: http.IncomingMessage | undefined;
    let req: http.ClientRequest | undefined;

    const cleanup = (): void => {
      clearTimeout(deadlineTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (state: DesktopCdpBindState): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(state);
    };

    const abortTransport = (state: DesktopCdpBindState): void => {
      if (settled) return;
      try {
        activeRes?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      finish(state);
    };

    const onAbort = (): void => {
      abortTransport("probe_failed");
    };

    const deadlineTimer = setTimeout(() => {
      abortTransport("probe_failed");
    }, timeoutMs);
    deadlineTimer.unref?.();

    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      req = requestFn(
        {
          hostname: DEVELOPER_CDP_HOST,
          port,
          path: "/json/version",
          method: "GET",
          headers: {
            Host: formatCdpAddress(port),
            Accept: "application/json",
          },
          agent: false,
        },
        (res) => {
          activeRes = res;
          if (settled) {
            res.destroy();
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            finish("port_in_use");
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > MAX_CDP_PROBE_BODY_BYTES) {
              abortTransport("port_in_use");
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            if (settled) return;
            try {
              const parsed: unknown = JSON.parse(
                Buffer.concat(chunks).toString("utf8"),
              );
              finish(
                isValidLoopbackCdpVersionPayload(parsed, port)
                  ? "listening"
                  : "port_in_use",
              );
            } catch {
              finish("port_in_use");
            }
          });
          res.on("error", () => finish("probe_failed"));
        },
      );
    } catch {
      finish("probe_failed");
      return;
    }

    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") {
        finish("not_listening");
        return;
      }
      if (error.code === "EADDRINUSE") {
        finish("port_in_use");
        return;
      }
      finish("probe_failed");
    });
    req.end();
  });
}

export function computeDeveloperModeRestartRequired(
  saved: Pick<PersistedDeveloperModeConfig, "cdpEnabled" | "cdpPort">,
  runtime: DesktopCdpRuntimeStatus,
): boolean {
  if (runtime.source === "cli") {
    return false;
  }
  if (saved.cdpEnabled !== runtime.active) {
    return true;
  }
  return saved.cdpEnabled && saved.cdpPort !== runtime.port;
}

export function buildDeveloperModeState(options: {
  readonly saved: PersistedDeveloperModeConfig;
  readonly clientId: string;
  readonly cdpRuntime: DesktopCdpRuntimeStatus;
  readonly devToolsAvailable: boolean;
}): DesktopDeveloperModeState {
  const cdpPort = isValidCdpPort(options.saved.cdpPort)
    ? options.saved.cdpPort
    : DEFAULT_DEVELOPER_CDP_PORT;
  const saved: PersistedDeveloperModeConfig = {
    enabled: options.saved.enabled,
    cdpEnabled: options.saved.cdpEnabled,
    cdpPort,
  };
  return {
    enabled: saved.enabled,
    cdpEnabled: saved.cdpEnabled,
    cdpPort,
    savedCdpAddress: formatCdpAddress(cdpPort),
    clientId: options.clientId,
    cdpRuntime: options.cdpRuntime,
    restartRequired: computeDeveloperModeRestartRequired(
      saved,
      options.cdpRuntime,
    ),
    devToolsAvailable: options.devToolsAvailable,
  };
}
