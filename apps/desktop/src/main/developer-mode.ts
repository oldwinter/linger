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
  type DesktopCdpRuntimeSource,
  type DesktopCdpRuntimeStatus,
  type DesktopDeveloperModeState,
} from "../shared/developer-mode-api.js";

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
  readonly hasAddressFlag: boolean;
}

export function parseCliCdpArgs(argv: readonly string[]): ParsedCliCdpArgs {
  let hasPortFlag = false;
  let port: number | undefined;
  let hasAddressFlag = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;

    if (arg === "--remote-debugging-address") {
      hasAddressFlag = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--remote-debugging-address=")) {
      hasAddressFlag = true;
      continue;
    }
    if (arg === "--remote-debugging-port") {
      hasPortFlag = true;
      const next = argv[i + 1];
      if (typeof next === "string") {
        port = parseCdpPortValue(next.trim());
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--remote-debugging-port=")) {
      hasPortFlag = true;
      port = parseCdpPortValue(
        arg.slice("--remote-debugging-port=".length).trim(),
      );
    }
  }

  return {
    hasPortFlag,
    ...(port !== undefined ? { port } : {}),
    hasAddressFlag,
  };
}

/**
 * Synchronously reads persisted developerMode config before `app.whenReady()`.
 * Fails closed to defaults (CDP disabled) if `config.json` is missing,
 * unreadable, corrupt, or contains an invalid port.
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
  const block = (parsed as Record<string, unknown>).developerMode;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return DEFAULT_DEVELOPER_MODE_CONFIG;
  }
  const record = block as Record<string, unknown>;
  const enabled = record.enabled === true;
  const cdpPort = isValidCdpPort(record.cdpPort)
    ? record.cdpPort
    : DEFAULT_DEVELOPER_CDP_PORT;
  // Fail closed when cdpPort is present but invalid so an explicit bad config
  // cannot silently bind a different port.
  const hasExplicitInvalidPort =
    record.cdpPort !== undefined && !isValidCdpPort(record.cdpPort);
  const cdpEnabled = record.cdpEnabled === true && !hasExplicitInvalidPort;
  return { enabled, cdpEnabled, cdpPort };
}

export interface StartupCdpDecision {
  readonly active: boolean;
  readonly source: DesktopCdpRuntimeSource;
  readonly host: typeof DEVELOPER_CDP_HOST;
  readonly port?: number;
  readonly cliPort?: number;
  /** Switches to apply via `app.commandLine.appendSwitch(name, value)` before ready. */
  readonly switches: ReadonlyArray<readonly [name: string, value: string]>;
}

/**
 * Resolves pre-ready Chromium CDP command-line switches.
 * Security contract:
 * - Default OFF unless explicitly enabled by CLI or persisted config.
 * - Always binds strictly to `127.0.0.1` (when CLI omits address, enforces it).
 * - Never appends `--remote-allow-origins` so cross-origin WebSocket upgrades
 *   from arbitrary web pages are rejected by Chromium.
 * - CLI `--remote-debugging-port` takes precedence over persisted config.
 */
export function resolveStartupCdpDecision(options: {
  readonly argv: readonly string[];
  readonly userDataDir: string;
}): StartupCdpDecision {
  const cli = parseCliCdpArgs(options.argv);
  if (cli.hasPortFlag) {
    if (cli.port === undefined) {
      return {
        active: false,
        source: "disabled",
        host: DEVELOPER_CDP_HOST,
        switches: [],
      };
    }
    return {
      active: true,
      source: "cli",
      host: DEVELOPER_CDP_HOST,
      port: cli.port,
      cliPort: cli.port,
      switches: cli.hasAddressFlag
        ? []
        : [["remote-debugging-address", DEVELOPER_CDP_HOST]],
    };
  }

  const persisted = readPersistedDeveloperModeSync(options.userDataDir);
  if (!persisted.cdpEnabled || !isValidCdpPort(persisted.cdpPort)) {
    return {
      active: false,
      source: "disabled",
      host: DEVELOPER_CDP_HOST,
      switches: [],
    };
  }

  return {
    active: true,
    source: "config",
    host: DEVELOPER_CDP_HOST,
    port: persisted.cdpPort,
    switches: [
      ["remote-debugging-address", DEVELOPER_CDP_HOST],
      ["remote-debugging-port", String(persisted.cdpPort)],
    ],
  };
}

export function initialCdpRuntimeStatus(
  decision: StartupCdpDecision,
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
    bindState: "probe_failed",
    ...(decision.cliPort !== undefined ? { cliPort: decision.cliPort } : {}),
  };
}

export interface LoopbackCdpProbeOptions {
  readonly timeoutMs?: number;
  readonly request?: typeof http.request;
}

const DEFAULT_CDP_PROBE_TIMEOUT_MS = 500;
const MAX_CDP_PROBE_BODY_BYTES = 16 * 1024;

/**
 * Pure loopback self-check against `http://127.0.0.1:<port>/json/version`.
 * Sends no `Origin` header, bypasses proxies, and makes zero external calls,
 * keeping it strictly compatible with Air-Gapped Mode.
 */
export function probeLoopbackCdpEndpoint(
  port: number,
  options: LoopbackCdpProbeOptions = {},
): Promise<DesktopCdpBindState> {
  if (!isValidCdpPort(port)) return Promise.resolve("inactive");
  const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_PROBE_TIMEOUT_MS;
  const requestFn = options.request ?? http.request;

  return new Promise<DesktopCdpBindState>((resolve) => {
    let settled = false;
    const finish = (state: DesktopCdpBindState): void => {
      if (settled) return;
      settled = true;
      resolve(state);
    };

    const req = requestFn(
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
        if (res.statusCode !== 200) {
          res.resume();
          finish("port_in_use");
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total <= MAX_CDP_PROBE_BODY_BYTES) {
            chunks.push(buf);
          }
        });
        res.on("end", () => {
          if (total > MAX_CDP_PROBE_BODY_BYTES) {
            finish("port_in_use");
            return;
          }
          try {
            const parsed = JSON.parse(
              Buffer.concat(chunks).toString("utf8"),
            ) as Record<string, unknown>;
            const hasCdpIdentity =
              typeof parsed.webSocketDebuggerUrl === "string" ||
              typeof parsed.Browser === "string";
            finish(hasCdpIdentity ? "listening" : "port_in_use");
          } catch {
            finish("port_in_use");
          }
        });
        res.on("error", () => finish("probe_failed"));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish("probe_failed");
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "EADDRINUSE") {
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
