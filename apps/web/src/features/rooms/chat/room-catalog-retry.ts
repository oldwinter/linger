import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";

let roomCatalogRetryDelayForTest: ((attemptIndex: number) => number) | null =
  null;

export function setRoomCatalogRetryDelayForTest(
  delay: ((attemptIndex: number) => number) | null,
): void {
  roomCatalogRetryDelayForTest = delay;
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    roomCatalogRetryDelayForTest = null;
  });
}

/** Only opt-in catalog reads: never apply this policy to mutations. */
export const roomCatalogRetry = {
  retry: (failureCount: number, error: unknown) =>
    failureCount < 2 &&
    (error instanceof TeamHubTransportError ||
      (error instanceof TeamHubError &&
        [502, 503, 504].includes(error.status) &&
        // A search TeamHub stopped at its time limit would only time out again.
        error.code !== "SEARCH_TIMEOUT")),
  retryDelay: (attemptIndex: number) =>
    import.meta.env.MODE === "test" && roomCatalogRetryDelayForTest !== null
      ? roomCatalogRetryDelayForTest(attemptIndex)
      : 1_000 * 2 ** attemptIndex,
};
