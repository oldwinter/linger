import type { QueryClient, QueryKey } from "@tanstack/react-query";

export function deskRefresh(cache: QueryClient, keys: readonly QueryKey[]) {
  const before = keys.map(
    (key) => cache.getQueryState(key)?.dataUpdateCount ?? 0,
  );
  function current() {
    return keys.every((key, index) => {
      const state = cache.getQueryState(key);
      return (
        state?.status === "success" && state.dataUpdateCount > before[index]!
      );
    });
  }
  async function refresh() {
    // A cold query otherwise reuses the existing promise, even with the
    // default cancelRefetch option. Discard it before starting any new read.
    await Promise.all(
      keys.map((queryKey) => cache.cancelQueries({ queryKey, exact: true })),
    );
    const refreshing = Promise.all(
      keys.map((queryKey) =>
        cache.refetchQueries({ queryKey, exact: true, type: "active" }),
      ),
    );
    let timer: number | undefined;
    try {
      return await Promise.race([
        refreshing.then(current),
        new Promise<boolean>((resolve) => {
          timer = window.setTimeout(() => resolve(false), 4000);
        }),
      ]);
    } finally {
      window.clearTimeout(timer);
    }
  }
  return { current, refresh };
}
