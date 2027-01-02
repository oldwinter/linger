import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// The iMessage part of the desktop shell API (`window.lingerDesktop.imessage`),
// present only in the macOS desktop app.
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

export interface DesktopIMessageApi {
  getStatus(): Promise<DesktopIMessageStatus>;
  onStatus(callback: (status: DesktopIMessageStatus) => void): () => void;
  set(patch: DesktopIMessagePatch): Promise<DesktopIMessageSetResult>;
  act(action: DesktopIMessageAction): Promise<DesktopIMessageStatus>;
}

function desktopIMessageApi(): DesktopIMessageApi | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate: unknown = (
    window as { lingerDesktop?: { imessage?: unknown } }
  ).lingerDesktop?.imessage;
  if (
    !isPlainRecord(candidate) ||
    typeof candidate.getStatus !== "function" ||
    typeof candidate.onStatus !== "function" ||
    typeof candidate.set !== "function" ||
    typeof candidate.act !== "function"
  ) {
    return undefined;
  }
  return candidate as unknown as DesktopIMessageApi;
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

const VALID_ERRORS = new Set<DesktopIMessageError>([
  "invalid_handle",
  "too_many_handles",
  "failed",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickEnum<T extends string, F = T>(
  value: unknown,
  allowed: ReadonlySet<T>,
  fallback: F,
): T | F {
  return typeof value === "string" && allowed.has(value as T)
    ? (value as T)
    : fallback;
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

export function normalizeDesktopIMessageError(
  raw: unknown,
): DesktopIMessageError {
  return pickEnum(raw, VALID_ERRORS, "failed");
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

// iMessage on this Mac, or undefined in a browser and off macOS. The main
// process checks again on every status read, so the status refreshes on
// mount and whenever the window regains focus (after System Settings).
export function useDesktopIMessage(): DesktopIMessage | undefined {
  const [api] = useState(desktopIMessageApi);
  const [status, setStatus] = useState<DesktopIMessageStatus>();
  const [error, setError] = useState<DesktopIMessageError>();
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const setInFlightRef = useRef(false);
  const epochRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const inFlightActions = useRef(
    new Map<DesktopIMessageAction, Promise<void>>(),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    const applyPush = (next: unknown): void => {
      const normalized = normalizeDesktopIMessageStatus(next);
      if (!active || !normalized) return;
      epochRef.current += 1;
      mutationEpochRef.current += 1;
      setStatus(normalized);
    };
    const refresh = (): void => {
      const reqEpoch = ++epochRef.current;
      try {
        void Promise.resolve(api.getStatus())
          .then((next) => {
            if (!active || epochRef.current !== reqEpoch) return;
            const normalized = normalizeDesktopIMessageStatus(next);
            if (normalized) setStatus(normalized);
          })
          .catch(() => undefined);
      } catch {
        // Fail closed when the preload bridge throws synchronously.
      }
    };
    refresh();
    let off: unknown;
    try {
      off = api.onStatus(applyPush);
    } catch {
      off = undefined;
    }
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      if (typeof off === "function") {
        try {
          off();
        } catch {
          // Ignore disposer errors during unmount.
        }
      }
    };
  }, [api]);

  const clearError = useCallback(() => {
    if (mountedRef.current) setError(undefined);
  }, []);

  const set = useCallback(
    async (patch: DesktopIMessagePatch): Promise<boolean> => {
      if (!api || setInFlightRef.current) return false;
      setInFlightRef.current = true;
      epochRef.current += 1;
      const writeEpoch = ++mutationEpochRef.current;
      if (mountedRef.current) {
        setPending(true);
        setError(undefined);
      }
      try {
        const result: unknown = await Promise.resolve(api.set(patch));
        if (!isPlainRecord(result) || result.ok !== true) {
          const rawCode = isPlainRecord(result) ? result.code : undefined;
          if (mountedRef.current) {
            setError(normalizeDesktopIMessageError(rawCode));
          }
          return false;
        }
        const normalized = normalizeDesktopIMessageStatus(result.status);
        if (!normalized) {
          if (mountedRef.current) setError("failed");
          return false;
        }
        if (mountedRef.current && mutationEpochRef.current === writeEpoch) {
          epochRef.current += 1;
          setStatus(normalized);
        }
        return true;
      } catch {
        if (mountedRef.current) setError("failed");
        return false;
      } finally {
        setInFlightRef.current = false;
        if (mountedRef.current) {
          setPending(false);
        }
      }
    },
    [api],
  );

  const act = useCallback(
    (action: DesktopIMessageAction): Promise<void> => {
      if (!api) return Promise.resolve();
      const existing = inFlightActions.current.get(action);
      if (existing) return existing;
      epochRef.current += 1;
      const writeEpoch = ++mutationEpochRef.current;
      if (mountedRef.current) setError(undefined);
      let call: Promise<unknown>;
      try {
        call = Promise.resolve(api.act(action));
      } catch {
        if (mountedRef.current) setError("failed");
        return Promise.resolve();
      }
      const promise = call
        .then((next: unknown) => {
          if (!mountedRef.current) return;
          if (isPlainRecord(next) && next.ok === false) {
            setError(normalizeDesktopIMessageError(next.code));
            return;
          }
          const normalized = normalizeDesktopIMessageStatus(next);
          if (!normalized) {
            setError("failed");
            return;
          }
          if (mutationEpochRef.current === writeEpoch) {
            epochRef.current += 1;
            setStatus(normalized);
          }
        })
        .catch(() => {
          if (mountedRef.current) setError("failed");
        })
        .finally(() => {
          inFlightActions.current.delete(action);
        });
      inFlightActions.current.set(action, promise);
      return promise;
    },
    [api],
  );

  return useMemo(
    () => (api ? { status, error, pending, set, act, clearError } : undefined),
    [api, status, error, pending, set, act, clearError],
  );
}
