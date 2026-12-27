import { storedPreferenceKeys } from "./local-preference-keys";

/**
 * A failed write can leave a readable, stale value behind. Keep that key's
 * latest value (including a removal) for this tab until a write succeeds.
 */
export function createPreferenceStorage(getStorage: () => Storage) {
  const local = new Map<string, { value: string | null; pending: boolean }>();

  function remember(key: string, value: string | null) {
    if (value === null) local.delete(key);
    else local.set(key, { value, pending: false });
  }

  function read(key: string): string | null {
    const cached = local.get(key);
    if (cached?.pending) return cached.value;
    try {
      const value = getStorage().getItem(key);
      if (value !== (cached?.value ?? null)) remember(key, value);
      return value;
    } catch {
      return cached?.value ?? null;
    }
  }

  function write(key: string, value: string | null): boolean {
    try {
      if (value === null) getStorage().removeItem(key);
      else getStorage().setItem(key, value);
    } catch {
      local.set(key, { value, pending: true });
      return false;
    }
    remember(key, value);
    return true;
  }

  function keys(prefix: string) {
    const matches = new Set(storedPreferenceKeys([prefix], getStorage));
    for (const key of local.keys()) {
      if (key.startsWith(prefix)) matches.add(key);
    }
    return matches;
  }

  return {
    read,
    write,
    hasAny(prefix: string) {
      for (const key of keys(prefix)) {
        if (read(key) !== null) return true;
      }
      return false;
    },
    clear(prefix: string) {
      for (const key of keys(prefix)) write(key, null);
    },
  };
}
