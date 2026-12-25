const recoveredBuildStorageKey = "linger.web.vite-preload-recovery.v1";

let preloadRecoverySuppressionDepth = 0;

let localImports = 0;
const unclaimedFailures = new WeakSet<Error>();

/** Let an optional surface retry its own import without reloading the page. */
export async function withLocalPreloadRetry<T>(
  load: () => Promise<T>,
): Promise<T> {
  localImports++;
  try {
    return await load();
  } catch (error) {
    if (error instanceof Error) unclaimedFailures.delete(error);
    throw error;
  } finally {
    localImports--;
  }
}

export async function withVitePreloadRecoverySuppressed<T>(
  operation: () => Promise<T>,
): Promise<T> {
  preloadRecoverySuppressionDepth += 1;
  try {
    return await operation();
  } finally {
    preloadRecoverySuppressionDepth = Math.max(
      0,
      preloadRecoverySuppressionDepth - 1,
    );
  }
}

interface VitePreloadRecoveryOptions {
  buildId: string;
  eventTarget?: EventTarget;
  reload?: () => void;
  storage?: Storage;
}

export function installVitePreloadRecovery({
  buildId,
  eventTarget = globalThis.window,
  reload = () => globalThis.location.reload(),
  storage: providedStorage,
}: VitePreloadRecoveryOptions) {
  const recover = (event: Event) => {
    try {
      // A browser blocking site data can throw on the getter itself.
      const storage = providedStorage ?? globalThis.sessionStorage;
      if (storage.getItem(recoveredBuildStorageKey) === buildId) {
        return;
      }
      storage.setItem(recoveredBuildStorageKey, buildId);
    } catch {
      return;
    }

    event.preventDefault();
    reload();
  };
  const handlePreloadError = (event: Event) => {
    if (
      preloadRecoverySuppressionDepth > 0 ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return;
    }
    const error = "payload" in event && event.payload;
    if (localImports && error instanceof Error) {
      // Vite dispatches before rejecting with the same error. Allow that
      // rejection through, then recover any unrelated import next turn.
      unclaimedFailures.add(error);
      setTimeout(() => {
        if (unclaimedFailures.delete(error)) recover(event);
      }, 0);
      return;
    }
    recover(event);
  };

  eventTarget.addEventListener("vite:preloadError", handlePreloadError);
  return () =>
    eventTarget.removeEventListener("vite:preloadError", handlePreloadError);
}
