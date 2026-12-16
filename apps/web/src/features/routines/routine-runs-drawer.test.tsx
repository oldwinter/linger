import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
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
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { RoutineRunsDrawer } from "./routine-runs-drawer";
import { mergeRoutineRunUpdate } from "./routine-runs-drawer-content";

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

  it("converges a 202 Accepted canceling run to terminal Canceled via bounded polling and stops once terminal", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const runtime = createTestTeamHubRuntime();
      let getCount = 0;
      let runState: TeamHubRoutineRun = makeRun("run-conv-1", {
        status: "running",
        finished_at: undefined,
        trigger_kind: "watch_pr",
        updated_at: "2026-12-14T09:00:05Z",
      });

      runtime.server
        .on("GET", "/v0/routines/{routineId}/runs", () => {
          getCount += 1;
          // After the 202 cancel ack, the next convergence poll observes terminal canceled state.
          if (runState.cancellation_requested_at && getCount >= 3) {
            runState = makeRun("run-conv-1", {
              status: "canceled",
              finished_at: "2026-12-14T09:02:10Z",
              trigger_kind: "watch_pr",
              updated_at: "2026-12-14T09:02:10Z",
            });
          }
          return { items: [runState], page: { has_more: false } };
        })
        .on("POST", "/v0/routines/{routineId}/runs/{runId}/cancel", () => {
          runState = makeRun("run-conv-1", {
            status: "running",
            finished_at: undefined,
            trigger_kind: "watch_pr",
            cancellation_requested_at: "2026-12-14T09:02:00Z",
            updated_at: "2026-12-14T09:02:00Z",
          });
          return new Response(JSON.stringify(runState), {
            status: 202,
            headers: { "content-type": "application/json" },
          });
        });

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
      const cancelBtn = await within(drawer).findByTestId(
        "routine-run-cancel-run-conv-1",
      );
      fireEvent.click(cancelBtn);
      expect(
        await within(drawer).findByTestId(
          "routine-run-cancel-requested-run-conv-1",
        ),
      ).toBeVisible();

      // Bounded polling fires and converges to terminal Canceled.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
      });
      await waitFor(() =>
        expect(
          within(
            within(drawer).getByTestId("routine-run-row-run-conv-1"),
          ).getByText("Canceled"),
        ).toBeVisible(),
      );

      // Once all runs are terminal, polling stops completely (0 extra fetches).
      const countAtTerminal = getCount;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(getCount).toBe(countAtTerminal);
    } finally {
      vi.useRealTimers();
    }
  });

  it("awaits refresh before unlocking on 409 CONFLICT and ignores out-of-order 202 over an already-terminal run", async () => {
    const runtime = createTestTeamHubRuntime();
    let getAttempt = 0;
    let resolveConflictRefresh!: () => void;
    let resolveLate202!: () => void;

    let currentRuns: TeamHubRoutineRun[] = [
      makeRun("run-409", {
        status: "running",
        finished_at: undefined,
        updated_at: "2026-12-14T09:00:00Z",
      }),
      makeRun("run-ooo", {
        status: "running",
        finished_at: undefined,
        updated_at: "2026-12-14T09:00:00Z",
      }),
    ];

    runtime.server
      .on("GET", "/v0/routines/{routineId}/runs", () => {
        getAttempt += 1;
        // 2nd GET is triggered by 409 error recovery: hold it open to prove lock stays held.
        if (getAttempt === 2) {
          return new Promise((resolve) => {
            resolveConflictRefresh = () => {
              resolve({ items: currentRuns, page: { has_more: false } });
            };
          });
        }
        return { items: currentRuns, page: { has_more: false } };
      })
      .on(
        "POST",
        "/v0/routines/{routineId}/runs/{runId}/cancel",
        ({ params }) => {
          if (params.runId === "run-409") {
            return teamHubErrorResponse(
              409,
              "CONFLICT",
              "Run is already finished",
            );
          }
          return new Promise<Response>((resolve) => {
            resolveLate202 = () => {
              const late202 = makeRun("run-ooo", {
                status: "running",
                finished_at: undefined,
                cancellation_requested_at: "2026-12-14T09:01:00Z",
                updated_at: "2026-12-14T09:01:00Z",
              });
              resolve(
                new Response(JSON.stringify(late202), {
                  status: 202,
                  headers: { "content-type": "application/json" },
                }),
              );
            };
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
    const conflictBtn = await within(drawer).findByTestId(
      "routine-run-cancel-run-409",
    );

    // 1. Trigger 409 -> button stays disabled/locked while refresh GET is in flight.
    fireEvent.click(conflictBtn);
    await waitFor(() => expect(getAttempt).toBe(2));
    expect(conflictBtn).toBeDisabled();

    // Once refreshed state settles as terminal succeeded, Cancel disappears.
    currentRuns = currentRuns.map((entry) =>
      entry.id === "run-409"
        ? makeRun("run-409", {
            status: "succeeded",
            finished_at: "2026-12-14T09:00:30Z",
            updated_at: "2026-12-14T09:00:30Z",
          })
        : entry,
    );
    await act(async () => {
      resolveConflictRefresh();
    });
    await waitFor(() =>
      expect(
        within(drawer).queryByTestId("routine-run-cancel-run-409"),
      ).toBeNull(),
    );
    expect(
      within(within(drawer).getByTestId("routine-run-row-run-409")).getByText(
        "Succeeded",
      ),
    ).toBeVisible();

    // 2. Start cancel on run-ooo, then refresh delivers terminal Canceled BEFORE 202 resolves.
    const oooBtn = within(drawer).getByTestId("routine-run-cancel-run-ooo");
    fireEvent.click(oooBtn);
    currentRuns = currentRuns.map((entry) =>
      entry.id === "run-ooo"
        ? makeRun("run-ooo", {
            status: "canceled",
            finished_at: "2026-12-14T09:01:05Z",
            updated_at: "2026-12-14T09:01:05Z",
          })
        : entry,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(
        within(within(drawer).getByTestId("routine-run-row-run-ooo")).getByText(
          "Canceled",
        ),
      ).toBeVisible(),
    );

    // Late 202 response resolves now -> must NOT regress Canceled back to Canceling.
    await act(async () => {
      resolveLate202();
    });
    await waitFor(() =>
      expect(
        within(within(drawer).getByTestId("routine-run-row-run-ooo")).getByText(
          "Canceled",
        ),
      ).toBeVisible(),
    );
    expect(
      within(drawer).queryByTestId("routine-run-cancel-requested-run-ooo"),
    ).toBeNull();

    // Unit check for mergeRoutineRunUpdate updated_at & terminal precedence.
    const terminalRun = makeRun("r1", {
      status: "failed",
      updated_at: "2026-12-14T09:00:10Z",
    });
    const staleRunning = makeRun("r1", {
      status: "running",
      cancellation_requested_at: "2026-12-14T09:00:20Z",
      updated_at: "2026-12-14T09:00:20Z",
    });
    expect(mergeRoutineRunUpdate(terminalRun, staleRunning)).toEqual(
      terminalRun,
    );
    const newerRunning = makeRun("r1", {
      status: "running",
      cancellation_requested_at: "2026-12-14T09:00:25Z",
      updated_at: "2026-12-14T09:00:25Z",
    });
    expect(mergeRoutineRunUpdate(newerRunning, staleRunning)).toEqual(
      newerRunning,
    );
  });

  it("renders event_listener trigger label and folded follow-up event badge across 0, 1 (singular), and 20 (cap) boundaries", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => ({
      items: [
        makeRun("run-folded-one", {
          status: "running",
          trigger_kind: "event_listener",
          folded_event_count: 1,
          finished_at: undefined,
          summary: "folded #1 github.comment oldwinter/linger#42",
        }),
        makeRun("run-folded-cap", {
          status: "running",
          trigger_kind: "event_listener",
          folded_event_count: 20,
          finished_at: undefined,
          summary: "folded #20 github.comment oldwinter/linger#42",
        }),
        makeRun("run-plain", {
          status: "succeeded",
          trigger_kind: "event_listener",
          folded_event_count: 0,
        }),
      ],
      page: { has_more: false },
    }));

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
    const oneRow = await within(drawer).findByTestId(
      "routine-run-row-run-folded-one",
    );
    expect(within(oneRow).getByText("Event listener")).toBeVisible();
    expect(
      within(oneRow).getByTestId("routine-run-folded-run-folded-one"),
    ).toHaveTextContent(/^Folded 1 follow-up event$/);

    const capRow = within(drawer).getByTestId("routine-run-row-run-folded-cap");
    expect(
      within(capRow).getByTestId("routine-run-folded-run-folded-cap"),
    ).toHaveTextContent(/^Folded 20 follow-up events$/);

    const plainRow = within(drawer).getByTestId("routine-run-row-run-plain");
    expect(within(plainRow).getByText("Event listener")).toBeVisible();
    expect(
      within(plainRow).queryByTestId("routine-run-folded-run-plain"),
    ).toBeNull();
    expect(
      within(plainRow).queryByText(/Folded \d+ follow-up event/),
    ).toBeNull();
  });

  it("renders external delivery status pills and redacts token-shaped fragments from external_delivery_detail", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => ({
      items: [
        makeRun("run-ext-ok", {
          status: "succeeded",
          trigger_kind: "event_listener",
          folded_event_count: 2,
          external_delivery_status: "delivered",
          external_delivery_detail: "Posted to Slack #ops-alerts",
        }),
        makeRun("run-ext-airgap", {
          status: "succeeded",
          trigger_kind: "scheduled",
          external_delivery_status: "blocked_airgap",
          external_delivery_detail:
            "Blocked in flight mode (token wh_0123456789abcdef /ingest/secret-path)",
        }),
      ],
      page: { has_more: false },
    }));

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
    const okRow = await within(drawer).findByTestId(
      "routine-run-row-run-ext-ok",
    );
    expect(
      within(okRow).getByTestId("routine-run-folded-run-ext-ok"),
    ).toHaveTextContent("Folded 2 follow-up events");
    expect(
      within(okRow).getByTestId("routine-run-external-delivery-run-ext-ok"),
    ).toHaveTextContent("Delivered externally");
    expect(
      within(okRow).getByText("Posted to Slack #ops-alerts"),
    ).toBeVisible();

    const airgapRow = within(drawer).getByTestId(
      "routine-run-row-run-ext-airgap",
    );
    expect(
      within(airgapRow).getByTestId(
        "routine-run-external-delivery-run-ext-airgap",
      ),
    ).toHaveTextContent("Delivery blocked (Air-Gapped)");
    expect(airgapRow.textContent).not.toContain("wh_0123456789abcdef");
    expect(airgapRow.textContent).not.toContain("/ingest/secret-path");
  });
});
