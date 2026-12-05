const teamHubCacheCleaners = new Set<() => void>();

/**
 * Registers a feature-owned in-memory cache cleaner that runs whenever
 * TeamHub query caches are cleared (for example on sign-out or 401 recovery).
 * Using a registration hook keeps optional feature caches off the initial
 * entry bundle until the feature itself is loaded.
 */
export function registerTeamHubCacheCleaner(cleaner: () => void): () => void {
  teamHubCacheCleaners.add(cleaner);
  return () => {
    teamHubCacheCleaners.delete(cleaner);
  };
}

export function runTeamHubCacheCleaners(): void {
  for (const cleaner of [...teamHubCacheCleaners]) {
    cleaner();
  }
}
