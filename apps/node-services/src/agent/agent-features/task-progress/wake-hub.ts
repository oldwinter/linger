/**
 * Lightweight per-Context event hub delivering TeamHub `task.progress` wake
 * hints to active Meta Context `task-progress` features without polling.
 */
export interface TaskProgressWakeRegistrar {
  register(contextKey: string, onWake: () => void): () => void;
}

export interface TaskProgressWakeHub extends TaskProgressWakeRegistrar {
  notify(contextKey: string): void;
  notifyAll(): void;
}

export function createTaskProgressWakeHub(): TaskProgressWakeHub {
  const listeners = new Map<string, Set<() => void>>();
  return {
    register(contextKey, onWake) {
      let bucket = listeners.get(contextKey);
      if (!bucket) {
        bucket = new Set();
        listeners.set(contextKey, bucket);
      }
      bucket.add(onWake);
      return () => {
        const current = listeners.get(contextKey);
        if (!current) return;
        current.delete(onWake);
        if (current.size === 0) listeners.delete(contextKey);
      };
    },
    notify(contextKey) {
      const bucket = listeners.get(contextKey);
      if (!bucket) return;
      for (const listener of [...bucket]) listener();
    },
    notifyAll() {
      for (const bucket of [...listeners.values()]) {
        for (const listener of [...bucket]) listener();
      }
    },
  };
}
