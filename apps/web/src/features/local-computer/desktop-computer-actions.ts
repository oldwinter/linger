import type { Dispatch, SetStateAction } from "react";

import { invokeBridge, subscribeBridge } from "@/app/desktop-shell";
import type { Message } from "@/i18n/messages";

export interface DesktopComputerStatus {
  readonly bridge: string;
  readonly runtime: string;
  readonly computerId?: string;
  readonly activeOperations: number;
}

export interface DesktopComputerHookState {
  readonly status: DesktopComputerStatus | undefined;
  readonly settled: boolean;
  readonly connecting: boolean;
  readonly refreshing: boolean;
  readonly error: Message<string> | null;
}

export interface DesktopComputerActionLocks {
  m: boolean;
  rev: number;
  enroll?: boolean;
  getStatus?: boolean;
  recheckRuntimeHealth?: boolean;
}

export interface DesktopComputerErrorMessages {
  readonly couldNotCheck: Message<string>;
  readonly couldNotConnect: Message<string>;
}

export type DesktopComputerActionKey =
  | "enroll"
  | "getStatus"
  | "recheckRuntimeHealth";

interface DesktopComputerMountApi {
  getStatus?: () => Promise<DesktopComputerStatus>;
  onStatus?: (callback: (status: DesktopComputerStatus) => void) => () => void;
}

function isPlainStatusObject(value: unknown): value is DesktopComputerStatus {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Maps an Electron IPC error from `window.lingerDesktop.computer` to a
 * localized message via a strict structured error-code allowlist so raw
 * `error.message` strings (host paths, loopback URLs, Bearer tokens, or
 * Electron IPC prefixes) never reach UI alerts.
 */
export function resolveDesktopComputerError(
  error: unknown,
  fallback: "connect" | "check",
  messages: DesktopComputerErrorMessages,
): Message<string> {
  const raw = (error as { code?: unknown } | null | undefined)?.code;
  const code = typeof raw === "string" ? raw.trim() : "";
  return code === "COMPUTER_CONNECT_FAILED" ||
    (code !== "COMPUTER_STATUS_CHECK_FAILED" && fallback === "connect")
    ? messages.couldNotConnect
    : messages.couldNotCheck;
}

export function mount(
  api: DesktopComputerMountApi,
  setState: Dispatch<SetStateAction<DesktopComputerHookState>>,
  locks: DesktopComputerActionLocks = { m: true, rev: 0 },
): () => void {
  let active = true;
  const finish = () => {
    clearTimeout(settleTimer);
    if (active) setState((cur) => ({ ...cur, settled: true }));
  };
  const applyPush = (next: unknown) => {
    if (active && isPlainStatusObject(next)) {
      locks.rev += 1;
      setState((cur) => ({ ...cur, status: next }));
    }
  };
  // A status read that never answers must not hold the page back for long.
  const settleTimer = setTimeout(finish, 2_000);
  const reqRev = locks.rev;
  const off = subscribeBridge(() => api.onStatus?.(applyPush));
  if (typeof api.getStatus === "function") {
    void invokeBridge(() => api.getStatus!())
      .then(
        (next) => {
          if (active && locks.rev === reqRev && isPlainStatusObject(next)) {
            locks.rev += 1;
            setState((cur) => ({ ...cur, status: next }));
          }
        },
        () => undefined,
      )
      .finally(finish);
  } else {
    finish();
  }
  return () => {
    active = false;
    clearTimeout(settleTimer);
    off();
  };
}

export async function run(
  api: DesktopComputerMountApi,
  key: DesktopComputerActionKey,
  outcome: Promise<unknown>,
  locks: DesktopComputerActionLocks,
  setState: Dispatch<SetStateAction<DesktopComputerHookState>>,
  messages: DesktopComputerErrorMessages,
  startRev = locks.rev,
): Promise<unknown> {
  const busyKey =
    key === "enroll"
      ? "connecting"
      : key === "getStatus"
        ? "refreshing"
        : undefined;
  const patch = (next: Partial<DesktopComputerHookState>) => {
    if (locks.m) setState((cur) => ({ ...cur, ...next }));
  };
  if (busyKey) patch({ [busyKey]: true, error: null });
  try {
    const result = await outcome;
    if (key === "getStatus") {
      if (isPlainStatusObject(result) && locks.rev === startRev) {
        locks.rev += 1;
        patch({ status: result });
      }
      return result;
    }
    if (key === "enroll") {
      const computerId =
        result && typeof result === "object" && !Array.isArray(result)
          ? (result as { computerId?: unknown }).computerId
          : undefined;
      const validComputerId =
        typeof computerId === "string" && computerId ? computerId : undefined;
      if (locks.m && validComputerId) {
        locks.rev += 1;
        setState((cur) =>
          cur.status
            ? { ...cur, status: { ...cur.status, computerId: validComputerId } }
            : cur,
        );
      }
      if (typeof api.getStatus === "function") {
        const followUpRev = locks.rev;
        try {
          const next = await invokeBridge(() => api.getStatus!());
          if (isPlainStatusObject(next) && locks.rev === followUpRev) {
            locks.rev += 1;
            patch({
              status:
                validComputerId && !next.computerId
                  ? { ...next, computerId: validComputerId }
                  : next,
            });
          }
        } catch {
          // Keep the enrolled computerId even if an immediate status read fails.
        }
      }
      return undefined;
    }
    return (result as { queued?: boolean } | undefined)?.queued === true;
  } catch (reason: unknown) {
    patch({
      error: resolveDesktopComputerError(
        reason,
        key === "enroll" ? "connect" : "check",
        messages,
      ),
    });
    return key === "recheckRuntimeHealth" ? false : undefined;
  } finally {
    locks[key] = false;
    if (busyKey) patch({ [busyKey]: false });
  }
}
