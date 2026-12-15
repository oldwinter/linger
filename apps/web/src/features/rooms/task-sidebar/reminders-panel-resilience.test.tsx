// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RemindersPanel } from "./reminders-panel";

afterEach(() => {
  cleanup();
});

describe("RemindersPanel chaos resilience (#1352)", () => {
  it("renders cleanly when list items include null and a once routine has a malformed timestamp", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [
        null as never,
        {
          cadence: {
            kind: "once",
            run_at: "not-a-valid-date",
            timezone: "UTC",
          },
          created_at: "2026-12-01T00:00:00Z",
          created_by_actor_id: "actor-owner",
          enabled: true,
          id: "routine-bad-once",
          instruction: "Send weekly wrap-up",
          name: "Bad Timestamp Reminder",
          next_run_at: "not-a-valid-date",
          revision: 1,
          room_id: "room-1",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    }));

    render(
      <MemoryRouter>
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <RemindersPanel
              mentionOptions={[]}
              roomId="room-1"
              tenantId="tenant-1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Bad Timestamp Reminder")).toBeVisible();
  });
});
