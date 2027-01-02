import type { Dispatch, SetStateAction } from "react";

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
): () => void {
  let active = true;
  let off: unknown;
  const finish = () => {
    clearTimeout(settleTimer);
    if (active) setState((cur) => ({ ...cur, settled: true }));
  };
  const apply = (next: unknown) => {
    if (active && next && typeof next === "object") {
      setState((cur) => ({ ...cur, status: next as DesktopComputerStatus }));
    }
  };
  // A status read that never answers must not hold the page back for long.
  const settleTimer = setTimeout(finish, 2_000);
  if (typeof api.getStatus === "function") {
    try {
      void Promise.resolve(api.getStatus())
        .then(apply, () => undefined)
        .finally(finish);
    } catch {
      finish();
    }
  } else {
    finish();
  }
  if (typeof api.onStatus === "function") {
    try {
      off = api.onStatus(apply);
    } catch {
      // Degrade cleanly if preload onStatus throws synchronously.
    }
  }
  return () => {
    active = false;
    clearTimeout(settleTimer);
    if (typeof off === "function") {
      try {
        (off as () => void)();
      } catch {
        // Ignore preload unsubscribe errors on unmount.
      }
    }
  };
}

export async function run(
  api: DesktopComputerMountApi,
  key: DesktopComputerActionKey,
  outcome: Promise<unknown>,
  locks: DesktopComputerActionLocks,
  setState: Dispatch<SetStateAction<DesktopComputerHookState>>,
  messages: DesktopComputerErrorMessages,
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
      if (result && typeof result === "object") {
        patch({ status: result as DesktopComputerStatus });
      }
      return result;
    }
    if (key === "enroll") {
      const computerId = (result as { computerId?: string } | undefined)
        ?.computerId;
      if (locks.m && computerId) {
        setState((cur) =>
          cur.status ? { ...cur, status: { ...cur.status, computerId } } : cur,
        );
      }
      if (typeof api.getStatus === "function") {
        try {
          const next = await api.getStatus();
          if (next && typeof next === "object") {
            patch({
              status:
                computerId && !next.computerId ? { ...next, computerId } : next,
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
