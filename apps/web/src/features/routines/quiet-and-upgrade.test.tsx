import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { RoomEventUpgradeBanner } from "@/features/rooms/chat/room-event-upgrade-banner";
import RoutineDialogContent from "@/features/rooms/task-sidebar/routine-dialog-content";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoutine,
  TeamHubRoutineRun,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  EventUpgradeAdvisorCard,
  EventUpgradeRollbackStrip,
} from "./event-upgrade-advisor-card";
import { RoutineListRow } from "./routine-list-row";
import { RoutineRunsDrawer } from "./routine-runs-drawer";

const TENANT_ID = "tenant-test";
const ROOM_ID = "room-1";

function wrap(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  ui: React.ReactNode,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>{ui}</TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function makeScheduledRoutine(
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    id: "rt-quiet-1",
    room_id: ROOM_ID,
    created_by_actor_id: "actor-1",
    name: "Poll GitHub PR #42",
    instruction:
      "Check oldwinter/linger#42 for new CI failures every 10 minutes",
    cadence: {
      kind: "every_n_minutes",
      interval_minutes: 10,
      timezone: "Asia/Shanghai",
    },
    enabled: true,
    quiet_when_unchanged: true,
    fail_loud_on_missing_source: true,
    revision: 3,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

const SAMPLE_SUGGESTION: NonNullable<
  TeamHubRoutine["event_upgrade_suggestion"]
> = {
  source_kind: "github",
  source_label: "GitHub",
  matched_target: "oldwinter/linger#42",
  reason_code: "github_pr_polling",
  wait_event_source: "github",
  wait_event_key: "oldwinter/linger#42",
  wait_event_kinds: ["ci_failed", "pr_merged"],
  estimated_daily_runs_saved: 144,
  recommended_event_rule: {
    source: "github",
    event: "ci_failed",
    subject: "oldwinter/linger#42",
  },
};

describe("Quiet Automation contract & Schedule -> Event Upgrade Advisor", () => {
  beforeEach(() => clearToasts());
  afterEach(() => clearToasts());

  it("defaults quiet_when_unchanged and fail_loud_on_missing_source ON in RoutineDialog and serializes toggles on create", async () => {
    const runtime = createTestTeamHubRuntime();
    const capturedBodies: Array<Record<string, unknown>> = [];
    const onSaved = vi.fn(async () => {});

    runtime.server.on("POST", "/v0/rooms/{roomId}/routines", ({ body }) => {
      const parsed = (body ?? {}) as Record<string, unknown>;
      capturedBodies.push(parsed);
      return makeScheduledRoutine({
        id: "rt-created",
        quiet_when_unchanged: Boolean(parsed.quiet_when_unchanged),
        fail_loud_on_missing_source: Boolean(
          parsed.fail_loud_on_missing_source,
        ),
      });
    });

    wrap(
      runtime,
      <RoutineDialogContent
        client={runtime.client}
        mentionOptions={[]}
        onClose={() => {}}
        onSaved={onSaved}
        roomId={ROOM_ID}
        tenantId={TENANT_ID}
      />,
    );

    const quietSwitch = await screen.findByTestId(
      "routine-quiet-when-unchanged-switch",
    );
    const failLoudSwitch = screen.getByTestId(
      "routine-fail-loud-on-missing-source-switch",
    );
    expect(quietSwitch.getAttribute("aria-checked")).toBe("true");
    expect(failLoudSwitch.getAttribute("aria-checked")).toBe("true");

    // Toggle quiet off while keeping fail-loud on.
    fireEvent.click(quietSwitch);
    expect(quietSwitch.getAttribute("aria-checked")).toBe("false");

    const textarea = screen.getByRole("textbox", { name: /instruction/i });
    fireEvent.change(textarea, {
      target: { value: "Check nightly release status" },
    });

    fireEvent.click(screen.getByRole("button", { name: /^create$/i }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]?.quiet_when_unchanged).toBe(false);
    expect(capturedBodies[0]?.fail_loud_on_missing_source).toBe(true);
  });

  it("renders last_quiet_run_at, missing-source reconnect alert, and one-click upgrade + rollback on RoutineListRow", async () => {
    const runtime = createTestTeamHubRuntime();
    const appliedBodies: unknown[] = [];
    const rolledBackBodies: unknown[] = [];
    const dismissedBodies: unknown[] = [];

    const routine = makeScheduledRoutine({
      last_fire_status: "failed_missing_source",
      last_fire_at: "2026-12-14T08:00:00Z",
      last_fire_detail: "GitHub OAuth token expired",
      last_quiet_run_at: "2026-12-14T07:30:00Z",
      event_upgrade_suggestion: SAMPLE_SUGGESTION,
    });

    runtime.server
      .on(
        "POST",
        "/v0/routines/{routineId}/event-upgrade/apply",
        ({ body }) => {
          appliedBodies.push(body);
          return makeScheduledRoutine({
            revision: 4,
            cadence: {
              kind: "once_wait",
              timezone: "Asia/Shanghai",
              wait_event_source: "github",
              wait_event_key: "oldwinter/linger#42",
            },
            event_upgrade_suggestion: undefined,
            event_upgrade_rollback_available: true,
          });
        },
      )
      .on(
        "POST",
        "/v0/routines/{routineId}/event-upgrade/rollback",
        ({ body }) => {
          rolledBackBodies.push(body);
          return makeScheduledRoutine({
            revision: 5,
            event_upgrade_rollback_available: false,
          });
        },
      )
      .on(
        "POST",
        "/v0/routines/{routineId}/event-upgrade/dismiss",
        ({ body }) => {
          dismissedBodies.push(body);
          return makeScheduledRoutine({
            revision: 4,
            event_upgrade_suggestion: undefined,
            event_upgrade_dismissed_at: "2026-12-14T08:05:00Z",
          });
        },
      );

    wrap(
      runtime,
      <ul>
        <RoutineListRow
          client={runtime.client}
          context={{
            isArchived: false,
            isDirect: false,
            roomId: ROOM_ID,
            roomName: "Engineering",
          }}
          deleting={false}
          nowMs={Date.parse("2026-12-14T08:10:00Z")}
          onDelete={() => {}}
          onEdit={() => {}}
          onOpenHistory={() => {}}
          onRunNow={() => {}}
          onToggle={() => {}}
          routine={routine}
          running={false}
          showRoomBadge={false}
          tenantId={TENANT_ID}
          toggling={false}
        />
      </ul>,
    );

    expect(
      screen.getByTestId(`global-routine-last-quiet-${routine.id}`),
    ).toBeTruthy();
    const missingAlert = screen.getByTestId(
      `global-routine-missing-source-${routine.id}`,
    );
    expect(missingAlert).toHaveAttribute(
      "data-diagnostic-kind",
      "auth_credential",
    );
    expect(missingAlert.textContent).toContain(
      "Last run could not verify source authorization.",
    );
    expect(missingAlert.textContent).not.toContain(
      "GitHub OAuth token expired",
    );
    expect(
      missingAlert.querySelector(`a[href="/t/${TENANT_ID}/settings/apps"]`),
    ).not.toBeNull();
    fireEvent.click(
      screen.getByTestId(`global-routine-missing-source-toggle-${routine.id}`),
    );
    expect(
      screen.getByTestId(`global-routine-missing-source-detail-${routine.id}`)
        .textContent,
    ).toContain("GitHub OAuth token expired");

    // One-click apply triggers POST /event-upgrade/apply and offers rollback toast.
    fireEvent.click(screen.getByTestId(`event-upgrade-apply-${routine.id}`));
    await waitFor(() => expect(appliedBodies).toHaveLength(1));
    expect(appliedBodies[0]).toEqual({ expected_revision: 3 });

    const toast = getToastsSnapshot().find((entry) => entry.action != null);
    expect(toast).toBeDefined();
    toast?.action?.onClick();
    await waitFor(() => expect(rolledBackBodies).toHaveLength(1));
    expect(rolledBackBodies[0]).toEqual({ expected_revision: 4 });

    // Dismiss button triggers POST /event-upgrade/dismiss.
    fireEvent.click(screen.getByTestId(`event-upgrade-dismiss-${routine.id}`));
    await waitFor(() => expect(dismissedBodies).toHaveLength(1));
    expect(dismissedBodies[0]).toEqual({ expected_revision: 3 });
  });

  it("renders skipped_quiet and failed_missing_source runs with last_quiet_run_at banner and reconnect link in RoutineRunsDrawer", async () => {
    const runtime = createTestTeamHubRuntime();
    const routine = makeScheduledRoutine({
      last_quiet_run_at: "2026-12-14T07:30:00Z",
    });
    const runs: TeamHubRoutineRun[] = [
      {
        id: "run-quiet",
        tenant_id: TENANT_ID,
        room_id: ROOM_ID,
        routine_id: routine.id,
        trigger_kind: "scheduled",
        status: "skipped_quiet",
        started_at: "2026-12-14T07:30:00Z",
        finished_at: "2026-12-14T07:30:05Z",
        summary: "No new changes detected",
        created_at: "2026-12-14T07:30:00Z",
        updated_at: "2026-12-14T07:30:05Z",
      },
      {
        id: "run-missing",
        tenant_id: TENANT_ID,
        room_id: ROOM_ID,
        routine_id: routine.id,
        trigger_kind: "scheduled",
        status: "failed_missing_source",
        started_at: "2026-12-14T08:00:00Z",
        finished_at: "2026-12-14T08:00:02Z",
        error_message: "Linear API credential revoked",
        created_at: "2026-12-14T08:00:00Z",
        updated_at: "2026-12-14T08:00:02Z",
      },
    ];

    runtime.server.on("GET", "/v0/routines/{routineId}/runs", () => ({
      items: runs,
      page: { has_more: false },
    }));

    wrap(
      runtime,
      <RoutineRunsDrawer
        client={runtime.client}
        onClose={() => {}}
        routine={routine}
        tenantId={TENANT_ID}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("routine-runs-list")).toBeTruthy(),
    );
    expect(screen.getByTestId("routine-runs-last-quiet-banner")).toBeTruthy();
    expect(screen.getByText(/quiet \(no change\)/i)).toBeTruthy();
    expect(screen.getByText(/source disconnected/i)).toBeTruthy();
    expect(screen.getByText(/reconnect or troubleshoot source/i)).toBeTruthy();
  });

  it("shows RoomEventUpgradeBanner inside a Room conversation when a Room routine has an upgrade suggestion", async () => {
    const runtime = createTestTeamHubRuntime();
    const routine = makeScheduledRoutine({
      event_upgrade_suggestion: SAMPLE_SUGGESTION,
    });

    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [routine],
    }));

    wrap(
      runtime,
      <RoomEventUpgradeBanner
        client={runtime.client}
        roomId={ROOM_ID}
        tenantId={TENANT_ID}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("room-event-upgrade-banner")).toBeTruthy(),
    );
    expect(
      screen.getByTestId(`event-upgrade-advisor-card-${routine.id}`),
    ).toBeTruthy();
  });

  it.each(["en", "zh-CN"] as const)(
    "names event actions by automation while keeping button text compact (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const apply = zh
        ? "\u4e00\u952e\u5207\u6362\u4e3a\u4e8b\u4ef6\u89e6\u53d1"
        : "Switch to event trigger";
      const dismiss = zh
        ? "\u4fdd\u6301\u5b9a\u65f6\u3001\u4e0d\u518d\u63d0\u793a"
        : "Keep schedule, don't ask again";
      const rollback = zh
        ? "\u4e00\u952e\u56de\u9000\u5230\u5b9a\u65f6"
        : "Roll back to schedule";
      const untitled = zh
        ? "\u672a\u547d\u540d\u81ea\u52a8\u5316"
        : "Untitled automation";
      const runtime = createTestTeamHubRuntime();
      const names = ["Release watch", "Build watch", ""];
      const props = { client: runtime.client, tenantId: TENANT_ID };
      for (const [index, name] of names.entries()) {
        wrap(
          runtime,
          <>
            <EventUpgradeAdvisorCard
              {...props}
              routine={makeScheduledRoutine({
                id: `scheduled-${index}`,
                name,
                event_upgrade_suggestion: SAMPLE_SUGGESTION,
              })}
            />
            <EventUpgradeRollbackStrip
              {...props}
              routine={makeScheduledRoutine({
                id: `upgraded-${index}`,
                name,
                event_upgrade_rollback_available: true,
              })}
            />
          </>,
        );
      }

      for (const name of names) {
        for (const action of [apply, dismiss, rollback]) {
          const button = screen.getByRole("button", {
            name: `${action} ${name || untitled}`,
          });
          expect(button.textContent).toBe(action);
          expect(button).toHaveAttribute("data-voice-risk", "never");
        }
      }
    },
  );

  it("uses the resolved row target for duplicate event upgrade actions", async () => {
    const runtime = createTestTeamHubRuntime();
    const calls: string[] = [];
    runtime.server.on(
      "POST",
      "/v0/routines/{routineId}/event-upgrade/apply",
      ({ params }) => {
        calls.push(params.routineId!);
        return makeScheduledRoutine({ id: params.routineId! });
      },
    );
    wrap(
      runtime,
      <ul>
        {["Atlas", "Nova"].map((roomId) => (
          <RoutineListRow
            actionTarget={`Build watch · ${roomId}`}
            client={runtime.client}
            context={{
              isArchived: false,
              isDirect: false,
              roomId,
              roomName: roomId,
            }}
            deleting={false}
            key={roomId}
            nowMs={0}
            onDelete={vi.fn()}
            onEdit={vi.fn()}
            onOpenHistory={vi.fn()}
            onRunNow={vi.fn()}
            onToggle={vi.fn()}
            routine={makeScheduledRoutine({
              id: "rt-" + roomId,
              room_id: roomId,
              name: "Build watch",
              event_upgrade_suggestion: SAMPLE_SUGGESTION,
              event_upgrade_rollback_available: true,
            })}
            running={false}
            showRoomBadge
            tenantId={TENANT_ID}
            toggling={false}
          />
        ))}
      </ul>,
    );
    for (const action of [
      "Switch to event trigger",
      "Keep schedule, don't ask again",
      "Roll back to schedule",
    ]) {
      for (const room of ["Atlas", "Nova"]) {
        expect(
          screen.getByRole("button", {
            name: `${action} Build watch · ${room}`,
          }),
        ).toHaveTextContent(action);
      }
    }
    fireEvent.click(
      screen.getByRole("button", {
        name: "Switch to event trigger Build watch · Nova",
      }),
    );
    await waitFor(() => expect(calls).toEqual(["rt-Nova"]));
  });

  it("omits EventUpgradeAdvisorCard when a routine has no suggestion", () => {
    const runtime = createTestTeamHubRuntime();
    const routine = makeScheduledRoutine({
      event_upgrade_suggestion: undefined,
    });

    const { container } = wrap(
      runtime,
      <EventUpgradeAdvisorCard
        client={runtime.client}
        routine={routine}
        tenantId={TENANT_ID}
      />,
    );
    expect(container.textContent).toBe("");
  });

  it("never renders literal 'null' when suggestion source_label is null (#1555)", () => {
    const runtime = createTestTeamHubRuntime();
    const routineWithTarget = makeScheduledRoutine({
      id: "rt-null-source-target",
      event_upgrade_suggestion: {
        ...SAMPLE_SUGGESTION,
        source_label: null as unknown as string,
        matched_target: "oldwinter/linger#42",
      },
    });
    const routineNoTarget = makeScheduledRoutine({
      id: "rt-null-source-bare",
      event_upgrade_suggestion: {
        ...SAMPLE_SUGGESTION,
        source_label: null as unknown as string,
        matched_target: undefined as unknown as string,
        wait_event_key: null as unknown as string,
      },
    });

    const first = wrap(
      runtime,
      <EventUpgradeAdvisorCard
        client={runtime.client}
        routine={routineWithTarget}
        tenantId={TENANT_ID}
      />,
    );
    expect(first.container.textContent).toContain("oldwinter/linger#42");
    expect(first.container.textContent).not.toContain("null");
    first.unmount();

    const second = wrap(
      runtime,
      <EventUpgradeAdvisorCard
        client={runtime.client}
        routine={routineNoTarget}
        tenantId={TENANT_ID}
      />,
    );
    expect(second.container.textContent).not.toContain("null");
  });

  it("locks apply, dismiss, rollback strip, and post-apply toast rollback synchronously against same-tick double-clicks (#1554)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveApply!: (value: TeamHubRoutine) => void;
    let resolveDismiss!: (value: TeamHubRoutine) => void;
    let resolveRollback!: (value: TeamHubRoutine) => void;
    let applyCount = 0;
    let dismissCount = 0;
    let rollbackCount = 0;

    const baseRoutine = makeScheduledRoutine({
      id: "rt-lock-1",
      revision: 3,
      event_upgrade_suggestion: SAMPLE_SUGGESTION,
    });
    const upgradedRoutine = makeScheduledRoutine({
      id: "rt-lock-1",
      revision: 4,
      event_upgrade_suggestion: undefined,
      event_upgrade_rollback_available: true,
    });

    runtime.server.on(
      "POST",
      "/v0/routines/{routineId}/event-upgrade/apply",
      () => {
        applyCount += 1;
        return new Promise((resolve) => {
          resolveApply = resolve;
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/routines/{routineId}/event-upgrade/dismiss",
      () => {
        dismissCount += 1;
        return new Promise((resolve) => {
          resolveDismiss = resolve;
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/routines/{routineId}/event-upgrade/rollback",
      () => {
        rollbackCount += 1;
        return new Promise((resolve) => {
          resolveRollback = resolve;
        });
      },
    );

    const view = wrap(
      runtime,
      <EventUpgradeAdvisorCard
        client={runtime.client}
        routine={baseRoutine}
        tenantId={TENANT_ID}
      />,
    );

    const applyBtn = screen.getByTestId("event-upgrade-apply-rt-lock-1");
    const dismissBtn = screen.getByTestId("event-upgrade-dismiss-rt-lock-1");
    // Same-tick double-click apply + immediate cross-action dismiss
    applyBtn.click();
    applyBtn.click();
    dismissBtn.click();
    await waitFor(() => expect(applyCount).toBe(1));
    expect(dismissCount).toBe(0);
    await waitFor(() =>
      expect(applyBtn).toHaveAccessibleName("Switching… Poll GitHub PR #42"),
    );

    resolveApply(upgradedRoutine);
    await waitFor(() => {
      const toast = getToastsSnapshot().at(-1);
      expect(toast?.action).toBeDefined();
    });
    const toastAction = getToastsSnapshot().at(-1)!.action!;

    // Unmount card, then same-tick double-click global toast rollback action
    view.unmount();
    toastAction.onClick();
    toastAction.onClick();
    await waitFor(() => expect(rollbackCount).toBe(1));
    resolveRollback(baseRoutine);

    // Separate card: verify dismiss same-tick double-click lock
    const view2 = wrap(
      runtime,
      <EventUpgradeAdvisorCard
        client={runtime.client}
        routine={baseRoutine}
        tenantId={TENANT_ID}
      />,
    );
    const dismissBtn2 = screen.getByTestId("event-upgrade-dismiss-rt-lock-1");
    dismissBtn2.click();
    dismissBtn2.click();
    await waitFor(() => expect(dismissCount).toBe(1));
    await waitFor(() =>
      expect(dismissBtn2).toHaveAccessibleName("Saving… Poll GitHub PR #42"),
    );
    resolveDismiss(baseRoutine);
    view2.unmount();

    // Separate rollback strip: verify rollback strip same-tick double-click lock
    const prevRollbackCount = rollbackCount;
    const view3 = wrap(
      runtime,
      <EventUpgradeRollbackStrip
        client={runtime.client}
        routine={upgradedRoutine}
        tenantId={TENANT_ID}
      />,
    );
    const stripBtn = screen.getByTestId("event-upgrade-rollback-rt-lock-1");
    stripBtn.click();
    stripBtn.click();
    await waitFor(() => expect(rollbackCount).toBe(prevRollbackCount + 1));
    await waitFor(() =>
      expect(stripBtn).toHaveAccessibleName("Rolling back… Poll GitHub PR #42"),
    );
    resolveRollback(baseRoutine);
    view3.unmount();
  });

  it("collapses RoomEventUpgradeBanner to a compact single-row strip on 390px mobile viewports (#1555)", async () => {
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query: string) => ({
        matches: query.includes("max-width"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }));

    try {
      const runtime = createTestTeamHubRuntime();
      const routine = makeScheduledRoutine({
        event_upgrade_suggestion: SAMPLE_SUGGESTION,
      });
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [null as never, routine],
      }));

      wrap(
        runtime,
        <RoomEventUpgradeBanner
          client={runtime.client}
          roomId={ROOM_ID}
          tenantId={TENANT_ID}
        />,
      );

      const toggle = await screen.findByTestId(
        "room-event-upgrade-banner-toggle",
      );
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByTestId(`event-upgrade-advisor-card-${routine.id}`),
      ).toBeNull();

      fireEvent.click(toggle);
      expect(
        screen.getByTestId(`event-upgrade-advisor-card-${routine.id}`),
      ).toBeVisible();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });
});
