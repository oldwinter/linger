import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  LIVE_TELEMETRY_REFETCH_INTERVAL_MS,
  useWrappedLocalTelemetryQuery,
} from "./wrapped-queries";

describe("Wrapped telemetry polling", () => {
  it.each([
    ["airgap", 401],
    ["airgap", 403],
    ["airgap", 429],
    ["network-activity", 401],
    ["network-activity", 403],
    ["network-activity", 429],
  ] as const)(
    "stops on %s HTTP %i even if the other probe succeeds",
    async (endpoint, status) => {
      vi.useFakeTimers();
      try {
        const runtime = createTestTeamHubRuntime();
        const client = new QueryClient();
        const airgap = vi.fn(() =>
          endpoint === "airgap"
            ? new Response(null, { status })
            : { enabled: false },
        );
        const network = vi.fn(() =>
          endpoint === "network-activity"
            ? new Response(null, { status })
            : { events: [] },
        );
        runtime.server
          .on("GET", "/v0/local/airgap", airgap)
          .on("GET", "/v0/local/network-activity", network);

        const { result, unmount } = renderHook(
          () => useWrappedLocalTelemetryQuery("tenant-1"),
          {
            wrapper: ({ children }) => (
              <QueryClientProvider client={client}>
                <TeamHubRuntimeProvider runtime={runtime}>
                  {children}
                </TeamHubRuntimeProvider>
              </QueryClientProvider>
            ),
          },
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(
            4 * LIVE_TELEMETRY_REFETCH_INTERVAL_MS,
          );
        });
        expect(result.current.error).toMatchObject({ status });
        expect(airgap).toHaveBeenCalledTimes(1);
        expect(network).toHaveBeenCalledTimes(endpoint === "airgap" ? 0 : 1);
        unmount();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
