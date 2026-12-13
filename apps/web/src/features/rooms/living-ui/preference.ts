import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { Variant } from "./layout";

export interface LayoutChoice {
  variant: Variant;
  reveal: boolean;
  expiresAt: number | null;
}

export const trialDuration = 24 * 60 * 60 * 1000;
const change = "linger:agent-layout-changed";

export function layoutKey(
  tenant: string,
  account: string | undefined,
  computer: string | undefined,
) {
  return (
    "linger:agent-layout:v1:" + JSON.stringify([tenant, account, computer])
  );
}

export function parseChoice(raw: string | null): LayoutChoice | null {
  try {
    if (!raw) return null;
    const choice = JSON.parse(raw);
    if (
      (choice?.variant === "A" || choice?.variant === "B") &&
      typeof choice.reveal === "boolean" &&
      (choice.expiresAt === null ||
        (Number.isSafeInteger(choice.expiresAt) &&
          choice.expiresAt > 0 &&
          choice.expiresAt <= 8.64e15))
    ) {
      return choice;
    }
  } catch {
    // Invalid local data should leave the original sidebar intact.
  }
  return null;
}

function subscribe(update: () => void) {
  window.addEventListener(change, update);
  window.addEventListener("storage", update);
  return () => {
    window.removeEventListener(change, update);
    window.removeEventListener("storage", update);
  };
}

export function useLayoutPreference(key: string, enabled = true) {
  const raw = useSyncExternalStore(
    subscribe,
    () => {
      if (!enabled) return null;
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    () => null,
  );
  const choice = useMemo(
    () => (enabled ? parseChoice(raw) : null),
    [enabled, raw],
  );
  const expiresAt = enabled ? choice?.expiresAt : undefined;
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!enabled || !expiresAt) return;
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const left = expiresAt! - Date.now();
      if (left > 0)
        timer = window.setTimeout(check, Math.min(left, trialDuration));
      else refresh((n) => n + 1);
    }
    if (expiresAt > Date.now()) check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled, expiresAt]);
  const save = useCallback(
    (value: LayoutChoice | null) => {
      try {
        if (value) window.localStorage.setItem(key, JSON.stringify(value));
        else window.localStorage.removeItem(key);
        window.dispatchEvent(new Event(change));
        return true;
      } catch {
        return false;
      }
    },
    [key],
  );
  return {
    choice,
    expired: Boolean(expiresAt && expiresAt <= Date.now()),
    save,
  };
}

export function useRevealHeld(enabled: boolean) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    function release() {
      setHeld(false);
    }
    function down(event: KeyboardEvent) {
      if (
        event.key === "Alt" &&
        !event.isComposing &&
        !event.getModifierState("AltGraph")
      )
        setHeld(true);
    }
    function up(event: KeyboardEvent) {
      if (event.key === "Alt" || !event.altKey) release();
    }
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", release);
      release();
    };
  }, [enabled]);
  return enabled && held;
}
