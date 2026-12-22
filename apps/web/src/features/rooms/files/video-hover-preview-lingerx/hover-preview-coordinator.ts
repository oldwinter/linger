export interface HoverPreviewEntry {
  readonly id: string;
  readonly stop: () => void;
}

export interface HoverPreviewCoordinator {
  claim(entry: HoverPreviewEntry): void;
  getActiveId(): string | null;
  release(id: string): void;
  stopAll(): void;
}

/**
 * Coordinates inline video hover previews across the entire chat stream so at
 * most one attachment previews at a time, and immediately tears down any active
 * preview when the tab hides or the window loses focus.
 */
export function createHoverPreviewCoordinator(): HoverPreviewCoordinator {
  let active: HoverPreviewEntry | null = null;
  let listenersAttached = false;

  const stopAll = () => {
    const current = active;
    if (!current) return;
    active = null;
    detachGlobalListeners();
    current.stop();
  };

  const handleVisibilityChange = () => {
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      stopAll();
    }
  };

  const handleWindowBlur = () => {
    stopAll();
  };

  function attachGlobalListeners() {
    if (listenersAttached) return;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("blur", handleWindowBlur);
    }
    listenersAttached = true;
  }

  function detachGlobalListeners() {
    if (!listenersAttached) return;
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("blur", handleWindowBlur);
    }
    listenersAttached = false;
  }

  return {
    claim(entry) {
      const previous = active && active.id !== entry.id ? active : null;
      active = entry;
      attachGlobalListeners();
      if (previous) {
        previous.stop();
      }
    },
    getActiveId() {
      return active?.id ?? null;
    },
    release(id) {
      if (active?.id !== id) return;
      active = null;
      detachGlobalListeners();
    },
    stopAll,
  };
}

export const videoHoverPreviewCoordinator: HoverPreviewCoordinator =
  createHoverPreviewCoordinator();
