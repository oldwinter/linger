import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubRoutineRun,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoutineRunsDrawer } from "./routine-runs-drawer";

const TENANT_ID = "tenant-test";
const ROOM_ID = "room-1";

function sampleRoutine(): TeamHubRoutine {
  return {
    id: "rt-1",
    room_id: ROOM_ID,
    created_by_actor_id: "actor-1",
    name: "Nightly CI Watch",
    instruction: "Check nightly CI",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 2,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
  };
}

function makeRun(
  id: string,
  overrides: Partial<TeamHubRoutineRun> = {},
): TeamHubRoutineRun {
  return {
    id,
    tenant_id: TENANT_ID,
    room_id: ROOM_ID,
    routine_id: "rt-1",
    trigger_kind: "scheduled",
    status: "succeeded",
    started_at: "2026-12-14T09:00:00Z",
    finished_at: "2026-12-14T09:01:15Z",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:01:15Z",
    ...overrides,
  };
}

describe("RoutineRunsDrawer", () => {
  beforeEach(() => clearToasts());
  afterEach(() => clearToasts());

  it("paginates routine runs, displays statuses/summaries/errors, and handles 202 Accepted and 200 OK cancellations without duplicate POSTs", async () => {
    const runtime = createTestTeamHubRuntime();
    const cancelCalls: string[] = [];
    let resolveAsyncCancel: (() => void) | undefined;

    let page1Runs: TeamHubRoutineRun[] = [
      makeRun("run-live-async", {
        status: "running",
        finished_at: undefined,
        trigger_kind: "watch_pr",
        trigger_payload_summary:
          "GitHub PR oldwinter/linger#1245 checks failed",
      }),
      makeRun("run-live-sync", {
        status: "running",
        finished_at: undefined,
        trigger_kind: "manual",
      }),
      makeRun("run-missed", {
        status: "skipped_missed_grace",
        trigger_kind: "scheduled",
        summary: "Skipped because runner was offline past 30m grace window",
      }),
      makeRun("run-failed", {
        status: "failed",
        trigger_kind: "webhook",
        error_message: "Provider quota exhausted",
      }),
    ];
    const page2Runs: TeamHubRoutineRun[] = [
      makeRun("run-older-canceled", {
        status: "canceled",
        trigger_kind: "app_listener",
        summary: "Canceled by owner",
      }),
    ];

    runtime.server
      .on("GET", "/v0/routines/{routineId}/runs", ({ query }) => {
        const cursor = query.get("cursor");
        if (cursor === "cursor-p2") {
          return { items: page2Runs, page: { has_more: false } };
        }
        return {
          items: page1Runs,
          page: { has_more: true, next_cursor: "cursor-p2" },
        };
      })
      .on(
        "POST",
        "/v0/routines/{routineId}/runs/{runId}/cancel",
        ({ params }) => {
          const runId = params.runId!;
          cancelCalls.push(runId);
          if (runId === "run-live-async") {
            return new Promise<Response>((resolve) => {
              resolveAsyncCancel = () => {
                const updated = makeRun("run-live-async", {
                  status: "running",
                  finished_at: undefined,
                  trigger_kind: "watch_pr",
                  cancellation_requested_at: "2026-12-14T09:02:00Z",
                });
                page1Runs = page1Runs.map((entry) =>
                  entry.id === "run-live-async" ? updated : entry,
                );
                resolve(
                  new Response(JSON.stringify(updated), {
                    status: 202,
                    headers: { "content-type": "application/json" },
                  }),
                );
              };
            });
          }
          const canceled = makeRun("run-live-sync", {
            status: "canceled",
            finished_at: "2026-12-14T09:02:05Z",
            trigger_kind: "manual",
          });
          page1Runs = page1Runs.map((entry) =>
            entry.id === "run-live-sync" ? canceled : entry,
          );
          return new Response(JSON.stringify(canceled), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineRunsDrawer
            client={runtime.client}
            onClose={vi.fn()}
            routine={sampleRoutine()}
            tenantId={TENANT_ID}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const drawer = await screen.findByTestId("routine-runs-drawer-rt-1");
    expect(
      await within(drawer).findByTestId("routine-run-row-run-live-async"),
    ).toBeVisible();
    expect(
      within(drawer).getByText("GitHub PR oldwinter/linger#1245 checks failed"),
    ).toBeVisible();
    expect(within(drawer).getByText("Skipped (missed grace)")).toBeVisible();
    expect(within(drawer).getByText("Provider quota exhausted")).toBeVisible();

    // Load older page via cursor pagination.
    fireEvent.click(
      within(drawer).getByRole("button", { name: "Load older runs" }),
    );
    expect(
      await within(drawer).findByTestId("routine-run-row-run-older-canceled"),
    ).toBeVisible();

    // Click Cancel on async run twice rapidly -> only 1 POST sent.
    const asyncCancelBtn = within(drawer).getByTestId(
      "routine-run-cancel-run-live-async",
    );
    fireEvent.click(asyncCancelBtn);
    fireEvent.click(asyncCancelBtn);
    await waitFor(() =>
      expect(cancelCalls.filter((id) => id === "run-live-async")).toHaveLength(
        1,
      ),
    );
    resolveAsyncCancel?.();
    expect(
      await within(drawer).findByTestId(
        "routine-run-cancel-requested-run-live-async",
      ),
    ).toBeVisible();
    expect(
      getToastsSnapshot().some((toast) =>
        toast.message.includes("Cancellation requested"),
      ),
    ).toBe(true);

    // Click Cancel on sync run -> 200 OK settles immediately to Canceled.
    clearToasts();
    fireEvent.click(
      within(drawer).getByTestId("routine-run-cancel-run-live-sync"),
    );
    await waitFor(() =>
      expect(
        within(
          within(drawer).getByTestId("routine-run-row-run-live-sync"),
        ).getByText("Canceled"),
      ).toBeVisible(),
    );
    expect(
      getToastsSnapshot().some((toast) => toast.message === "Run canceled."),
    ).toBe(true);
  });
});
