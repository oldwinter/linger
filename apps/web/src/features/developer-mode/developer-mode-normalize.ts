import type {
  DesktopCdpBindState,
  DesktopCdpCliOverrideExitHint,
  DesktopCdpRuntimeSource,
  DesktopCdpRuntimeStatus,
  DesktopDeveloperModeState,
} from "@/app/desktop-shell";

export const DEFAULT_CDP_PORT = 9222;
export const MIN_CDP_PORT = 1024;
export const MAX_CDP_PORT = 65534;
export const DEVELOPER_MODE_STORAGE_KEY = "linger.developerMode.v1";
export const CLIENT_ID_STORAGE_KEY = "linger.clientId.v1";

export type DeveloperModeLoadStatus = "loading" | "ready" | "error";

export interface DeveloperModeState extends DesktopDeveloperModeState {
  readonly isDesktop: boolean;
  readonly loadStatus: DeveloperModeLoadStatus;
}

const INACTIVE_CDP_RUNTIME: DesktopCdpRuntimeStatus = {
  active: false,
  host: "127.0.0.1",
  source: "disabled",
  bindState: "inactive",
};

const CDP_RUNTIME_SOURCES = new Set<DesktopCdpRuntimeSource>([
  "cli",
  "config",
  "disabled",
]);
const CDP_BIND_STATES = new Set<DesktopCdpBindState>([
  "inactive",
  "pending",
  "listening",
  "port_in_use",
  "not_listening",
  "probe_failed",
]);
const CDP_CLI_EXIT_HINTS = new Set<DesktopCdpCliOverrideExitHint>([
  "restart_clears_cli",
  "relaunch_without_cli",
]);

type MutableCdpRuntime = {
  -readonly [K in keyof DesktopCdpRuntimeStatus]: DesktopCdpRuntimeStatus[K];
};

export function isValidCdpPort(value: number): boolean {
  return (
    Number.isInteger(value) && value >= MIN_CDP_PORT && value <= MAX_CDP_PORT
  );
}

export function formatCdpAddress(port: number): string {
  return `127.0.0.1:${port}`;
}

function generateLocalUuid(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let cachedWebClientId: string | undefined;

export function resetCachedWebClientId(): void {
  cachedWebClientId = undefined;
}

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Returns a stable browser-local UUID for pure Web sessions. Never uploaded by
 * default; Desktop sessions use `config.installId` via IPC and never write
 * `linger.clientId.v1` to localStorage.
 */
export function getOrCreateWebClientId(): string {
  if (cachedWebClientId) return cachedWebClientId;
  try {
    const storage = browserStorage();
    const existing = storage?.getItem(CLIENT_ID_STORAGE_KEY)?.trim();
    if (existing && existing.length >= 8 && existing.length <= 128) {
      cachedWebClientId = existing;
      return existing;
    }
    const created = generateLocalUuid();
    storage?.setItem(CLIENT_ID_STORAGE_KEY, created);
    cachedWebClientId = created;
    return created;
  } catch {
    const ephemeral = generateLocalUuid();
    cachedWebClientId = ephemeral;
    return ephemeral;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function readWebDeveloperModeEnabled(): boolean {
  try {
    const raw = browserStorage()?.getItem(DEVELOPER_MODE_STORAGE_KEY);
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) && parsed.enabled === true;
  } catch {
    return false;
  }
}

export function writeWebDeveloperModeEnabled(enabled: boolean): void {
  try {
    browserStorage()?.setItem(
      DEVELOPER_MODE_STORAGE_KEY,
      JSON.stringify({ version: 1, enabled }),
    );
  } catch {
    // Private browsing or quota errors degrade to in-memory state.
  }
}

function makeDeveloperModeState(
  overrides: Partial<DeveloperModeState>,
): DeveloperModeState {
  return {
    enabled: false,
    cdpEnabled: false,
    cdpPort: DEFAULT_CDP_PORT,
    savedCdpAddress: formatCdpAddress(DEFAULT_CDP_PORT),
    clientId: "",
    cdpRuntime: INACTIVE_CDP_RUNTIME,
    restartRequired: false,
    devToolsAvailable: false,
    isDesktop: true,
    loadStatus: "ready",
    ...overrides,
  };
}

function pickAllowed<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
): T | undefined {
  return typeof raw === "string" && allowed.has(raw as T)
    ? (raw as T)
    : undefined;
}

function normalizeCdpRuntime(raw: unknown): DesktopCdpRuntimeStatus {
  if (!isPlainObject(raw)) return INACTIVE_CDP_RUNTIME;
  const normalized: MutableCdpRuntime = {
    active: raw.active === true,
    host: INACTIVE_CDP_RUNTIME.host,
    source:
      pickAllowed(raw.source, CDP_RUNTIME_SOURCES) ??
      INACTIVE_CDP_RUNTIME.source,
    bindState:
      pickAllowed(raw.bindState, CDP_BIND_STATES) ??
      INACTIVE_CDP_RUNTIME.bindState,
  };
  if (typeof raw.port === "number" && Number.isFinite(raw.port)) {
    normalized.port = raw.port;
  }
  if (typeof raw.address === "string" && raw.address.length > 0) {
    normalized.address = raw.address;
  }
  if (typeof raw.cliPort === "number" && Number.isFinite(raw.cliPort)) {
    normalized.cliPort = raw.cliPort;
  }
  const exitHint = pickAllowed(raw.cliOverrideExitHint, CDP_CLI_EXIT_HINTS);
  if (exitHint) normalized.cliOverrideExitHint = exitHint;
  return normalized;
}

export function makeDesktopPendingState(
  loadStatus: "loading" | "error",
): DeveloperModeState {
  return makeDeveloperModeState({ loadStatus });
}

export function makeWebFallbackState(
  enabled = readWebDeveloperModeEnabled(),
): DeveloperModeState {
  return makeDeveloperModeState({
    enabled,
    clientId: getOrCreateWebClientId(),
    isDesktop: false,
  });
}

export function normalizeDesktopDeveloperModeState(
  raw: unknown,
): DeveloperModeState {
  try {
    if (!isPlainObject(raw)) return makeDesktopPendingState("error");
    const next = raw as Partial<DesktopDeveloperModeState>;
    const cdpPort =
      typeof next.cdpPort === "number" && isValidCdpPort(next.cdpPort)
        ? next.cdpPort
        : DEFAULT_CDP_PORT;
    const savedCdpAddress =
      typeof next.savedCdpAddress === "string" && next.savedCdpAddress
        ? next.savedCdpAddress
        : formatCdpAddress(cdpPort);
    const clientId = typeof next.clientId === "string" ? next.clientId : "";
    return makeDeveloperModeState({
      enabled: next.enabled === true,
      cdpEnabled: next.cdpEnabled === true,
      cdpPort,
      savedCdpAddress,
      clientId,
      cdpRuntime: normalizeCdpRuntime(next.cdpRuntime),
      restartRequired: next.restartRequired === true,
      devToolsAvailable: next.devToolsAvailable === true,
    });
  } catch {
    return makeDesktopPendingState("error");
  }
}
