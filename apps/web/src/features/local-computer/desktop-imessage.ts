// Pure status types, preload bridge reader, and payload normalizers for the
// macOS desktop iMessage IPC bridge (`window.lingerDesktop.imessage`).
// Kept free of React hooks so non-Settings room/sidebar modules never pull in
// the Settings-only `useDesktopIMessage` hook (`./desktop-imessage-hook`).

export interface DesktopIMessageStatus {
  readonly enabled: boolean;
  readonly handles: readonly string[];
  readonly runtime: "missing" | "installing" | "ready" | "failed";
  readonly runtimeError?:
    | "download_failed"
    | "checksum_mismatch"
    | "extract_failed"
    | "executable_missing";
  readonly fullDisk: "granted" | "denied" | "unknown" | "messagesNotSetUp";
  readonly messagesAutomation: "granted" | "denied" | "unknown";
  readonly iMessageSignedIn: "yes" | "no" | "unknown";
  readonly iMessageAccount?: string;
  readonly ready: boolean;
  // A one-time code the person texts from their phone; the handle it comes
  // from is added. Present until it is used or expires.
  // `sameAppleId`: the code came back from this Mac's own Apple ID.
  readonly pairing?: {
    readonly code: string;
    readonly expiresAt: string;
    readonly sameAppleId?: boolean;
  };
  readonly bridge:
    | "stopped"
    | "starting"
    | "running"
    | "signed_out"
    | "no_another_me"
    | "error";
}

export interface DesktopIMessagePatch {
  readonly enabled?: boolean;
  readonly handles?: readonly string[];
}

export type DesktopIMessageSetResult =
  | { readonly ok: true; readonly status: DesktopIMessageStatus }
  | {
      readonly ok: false;
      readonly code: "invalid_handle" | "too_many_handles";
      readonly message: string;
    };

// Why the last change or action did not go through, worded by the page.
export type DesktopIMessageError =
  | "invalid_handle"
  | "too_many_handles"
  | "failed";

export type DesktopIMessageAction =
  | "request_automation"
  | "open_full_disk_settings"
  | "open_automation_settings"
  | "open_messages"
  | "retry_install"
  | "start_pairing";

export interface DesktopIMessageBridgeApi {
  getStatus(): Promise<DesktopIMessageStatus>;
  onStatus(callback: (status: DesktopIMessageStatus) => void): () => void;
}

export interface DesktopIMessageApi extends DesktopIMessageBridgeApi {
  set(patch: DesktopIMessagePatch): Promise<DesktopIMessageSetResult>;
  act(action: DesktopIMessageAction): Promise<DesktopIMessageStatus>;
}

export interface DesktopIMessage {
  readonly status: DesktopIMessageStatus | undefined;
  readonly error: DesktopIMessageError | undefined;
  readonly pending: boolean;
  set(patch: DesktopIMessagePatch): Promise<boolean>;
  act(action: DesktopIMessageAction): Promise<void>;
  clearError(): void;
}

const VALID_RUNTIMES = new Set<DesktopIMessageStatus["runtime"]>([
  "missing",
  "installing",
  "ready",
  "failed",
]);

const VALID_RUNTIME_ERRORS = new Set<
  NonNullable<DesktopIMessageStatus["runtimeError"]>
>([
  "download_failed",
  "checksum_mismatch",
  "extract_failed",
  "executable_missing",
]);

const VALID_FULL_DISK = new Set<DesktopIMessageStatus["fullDisk"]>([
  "granted",
  "denied",
  "unknown",
  "messagesNotSetUp",
]);

const VALID_MESSAGES_AUTOMATION = new Set<
  DesktopIMessageStatus["messagesAutomation"]
>(["granted", "denied", "unknown"]);

const VALID_SIGNED_IN = new Set<DesktopIMessageStatus["iMessageSignedIn"]>([
  "yes",
  "no",
  "unknown",
]);

const VALID_BRIDGES = new Set<DesktopIMessageStatus["bridge"]>([
  "stopped",
  "starting",
  "running",
  "signed_out",
  "no_another_me",
  "error",
]);

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pickEnum<T extends string, F = T>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: F,
): T | F {
  return typeof value === "string" && allowed.has(value as T)
    ? (value as T)
    : fallback;
}

export function readDesktopIMessageBridge():
  | DesktopIMessageBridgeApi
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate: unknown = (
    window as { lingerDesktop?: { imessage?: unknown } }
  ).lingerDesktop?.imessage;
  if (
    !isPlainRecord(candidate) ||
    typeof candidate.getStatus !== "function" ||
    typeof candidate.onStatus !== "function"
  ) {
    return undefined;
  }
  return candidate as unknown as DesktopIMessageBridgeApi;
}

function normalizePairing(
  raw: unknown,
): DesktopIMessageStatus["pairing"] | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.code !== "string" || raw.code.length === 0) return undefined;
  const expiresAt = typeof raw.expiresAt === "string" ? raw.expiresAt : "";
  return typeof raw.sameAppleId === "boolean"
    ? { code: raw.code, expiresAt, sameAppleId: raw.sameAppleId }
    : { code: raw.code, expiresAt };
}

// Normalizes untrusted preload IPC payloads into a valid status shape so
// malformed fields from older or newer desktop shells never crash rendering.
export function normalizeDesktopIMessageStatus(
  raw: unknown,
): DesktopIMessageStatus | null {
  if (
    !isPlainRecord(raw) ||
    raw.ok === false ||
    typeof raw.enabled !== "boolean"
  )
    return null;
  const runtime = pickEnum(raw.runtime, VALID_RUNTIMES, undefined);
  const bridge = pickEnum(raw.bridge, VALID_BRIDGES, undefined);
  if (!runtime && !bridge) return null;
  const handles = Array.isArray(raw.handles)
    ? raw.handles.filter(
        (handle): handle is string => typeof handle === "string",
      )
    : [];
  const runtimeError = pickEnum(
    raw.runtimeError,
    VALID_RUNTIME_ERRORS,
    undefined,
  );
  const iMessageAccount =
    typeof raw.iMessageAccount === "string" ? raw.iMessageAccount : undefined;
  const pairing = normalizePairing(raw.pairing);
  return {
    enabled: raw.enabled,
    handles,
    runtime: runtime ?? "missing",
    ...(runtimeError !== undefined ? { runtimeError } : {}),
    fullDisk: pickEnum(raw.fullDisk, VALID_FULL_DISK, "unknown"),
    messagesAutomation: pickEnum(
      raw.messagesAutomation,
      VALID_MESSAGES_AUTOMATION,
      "unknown",
    ),
    iMessageSignedIn: pickEnum(
      raw.iMessageSignedIn,
      VALID_SIGNED_IN,
      "unknown",
    ),
    ...(iMessageAccount !== undefined ? { iMessageAccount } : {}),
    ready: raw.ready === true,
    ...(pairing !== undefined ? { pairing } : {}),
    bridge: bridge ?? "stopped",
  };
}
