import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { tenantUsageSummaryQueryKey } from "@/features/usage-telemetry/usage-telemetry-queries";
import { formatWakeSource } from "@/features/work-items/work-item-external-links";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import dismissZhCN from "@/i18n/locales/lingerx/live-center-dismiss.zh-CN.json";
import failureCodesZhCN from "@/i18n/locales/lingerx/live-center-failure-codes.zh-CN.json";
import failureScopeZhCN from "@/i18n/locales/lingerx/live-center-failure-scope.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { emptyTenantUsageSummary } from "@/test/teamhub-usage-summary-fixture";

import type { RuntimeExecutionFailure } from "../runtime-status/runtime-presentation-events";
import { ActionCenterDrawer } from "./action-center-drawer";
import {
  formatFailureCodeBadge,
  formatLatestActivityStage,
} from "./action-center-failure-distribution";
import { LiveCenterPanel } from "./live-center-panel";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-26T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-26T10:00:00Z",
    ...overrides,
  };
}

const codes = [
  "rate_limited",
  "execution_failed",
  "interrupted",
  "computer_unavailable",
  "reply_undelivered",
  "model_unavailable",
  "reply_not_sent",
  "network_error",
  "model_service_error",
];

function failureRows(counts: number[]) {
  return counts.map((count, i) => ({ code: codes[i], count })).reverse();
}

async function renderWeeklyDistribution(
  rows: unknown,
  failed: unknown,
  overrides: Record<string, unknown> = {},
) {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const queryClient = new QueryClient();
  const summary = emptyTenantUsageSummary(tenantId, "7d");
  queryClient.setQueryData(tenantUsageSummaryQueryKey(tenantId), {
    ...summary,
    kpi: { ...summary.kpi, failed_runs: failed, total_runs: failed },
    by_failure_code: rows,
    ...overrides,
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <LiveCenterPanel
            failedRoomIds={[]}
            rooms={[]}
            runningRoomIds={[]}
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await waitFor(() =>
    expect(screen.queryByTestId("live-center-loading")).toBeNull(),
  );
}

describe("ActionCenterFailureDistribution", () => {
  it.each([
    { total: 396, counts: [170, 134, 40, 22, 16, 7, 4, 2, 1], omitted: 7 },
    { total: 375, counts: [157, 134, 40, 22, 16, 3, 2, 1], omitted: 3 },
    { total: 390, counts: [170, 134, 40, 22, 16, 7, 1], omitted: 1 },
  ])(
    "explains the unlisted share of $total failures on both tabs (#2060)",
    async ({ total, counts, omitted }) => {
      await renderWeeklyDistribution(failureRows(counts), total);
      const note = `Top 6 error codes shown. ${omitted} ${omitted === 1 ? "failure" : "failures"} not listed.`;
      for (const tab of ["all", "needs-you"]) {
        fireEvent.click(screen.getByTestId(`live-center-tab-${tab}`));
        const strip = screen.getByTestId("action-center-failure-distribution");
        expect(strip).toHaveTextContent(`${total} failures`);
        expect(within(strip).getByText(note)).toBeVisible();
        const bar = within(strip).getByRole("img");
        expect(bar.getAttribute("aria-label")).toContain(note);
        const segments = bar.querySelectorAll<HTMLElement>("[data-segment-id]");
        expect(segments).toHaveLength(6);
        expect(
          within(strip).getAllByTestId(/^action-center-failure-code-/),
        ).toHaveLength(6);
        segments.forEach((segment, i) => {
          expect(segment.dataset.segmentId).toBe(codes[i]);
          expect(parseFloat(segment.style.width)).toBeCloseTo(
            (counts[i]! / total) * 100,
          );
          expect(
            within(strip).getByTestId(`action-center-failure-code-${codes[i]}`),
          ).toHaveTextContent(String(counts[i]));
        });
      }
    },
  );

  it("keeps the same localized scope in the legend and accessible name", async () => {
    await setLanguage("zh-CN");
    await renderWeeklyDistribution(
      failureRows([170, 134, 40, 22, 16, 7, 4, 2, 1]),
      396,
    );
    const note = failureScopeZhCN.liveCenterFailureScopeLingerx.unlisted.other
      .replace("{visible}", "6")
      .replace("{count}", "7");
    for (const tab of ["all", "needs-you"]) {
      fireEvent.click(screen.getByTestId(`live-center-tab-${tab}`));
      const strip = screen.getByTestId("action-center-failure-distribution");
      expect(within(strip).getByText(note)).toBeVisible();
      expect(
        within(strip).getByRole("img").getAttribute("aria-label"),
      ).toContain(note);
    }
  });

  it.each([
    { counts: [9, 8, 7, 6, 5, 4], total: 39 },
    { counts: [9, 8], total: 17 },
    { counts: [9, 8], total: 20 },
  ])(
    "does not infer omitted categories from $counts and KPI $total",
    async ({ counts, total }) => {
      await renderWeeklyDistribution(failureRows(counts), total);
      const strip = screen.getByTestId("action-center-failure-distribution");
      expect(strip).not.toHaveTextContent("error codes shown");
      expect(within(strip).getByRole("img")).not.toHaveAccessibleName(
        /shown|not listed/,
      );
    },
  );

  it.each(["weekly", "local"])(
    "preserves distinct case-sensitive %s codes with the same display label",
    async (source) => {
      const rows = [
        { code: "Custom_A", count: 2 },
        { code: "custom_a", count: 1 },
      ];
      if (source === "weekly") {
        await renderWeeklyDistribution(rows, 3);
      } else {
        // Simulate a newer runtime sending codes outside today's local enum.
        const failures = rows.flatMap(({ code, count }) =>
          Array.from({ length: count }, (_, i) => ({
            agent_actor_id: "agent-1",
            agent_display_name: "Builder",
            attempt_count: 1,
            event_ordinal: 1,
            failed_at: "2026-12-22T08:00:00Z",
            failure: { code: code as RuntimeExecutionFailure["code"] },
            room_id: `room-${code}-${i}`,
            run_id: `run-${code}-${i}`,
          })),
        );
        render(
          <MemoryRouter>
            <LiveCenterPanel
              failedRoomIds={failures.map((run) => run.room_id)}
              failedRoomsByRoomId={
                new Map(failures.map((run) => [run.room_id, run]))
              }
              rooms={failures.map((run) => makeRoom(run.room_id))}
              runningRoomIds={[]}
              tenantId="tenant-northstar"
            />
          </MemoryRouter>,
        );
      }
      for (const tab of ["all", "needs-you"]) {
        fireEvent.click(screen.getByTestId(`live-center-tab-${tab}`));
        const strip = screen.getByTestId("action-center-failure-distribution");
        expect(strip).toHaveTextContent("3 failures");
        expect(within(strip).getByRole("img")).toHaveAccessibleName(
          "7-day failed runs grouped by error code: Custom A 2, Custom A 1",
        );
        const segments = strip.querySelectorAll("[data-segment-id]");
        expect(segments).toHaveLength(rows.length);
        rows.forEach(({ code, count }, index) => {
          const badge = within(strip).getByTestId(
            `action-center-failure-code-${code}`,
          );
          expect(badge).toHaveAttribute("title", code);
          expect(badge).toHaveTextContent(`Custom A${count}`);
          expect(segments[index]).toHaveAttribute("data-segment-id", code);
          expect(segments[index]).toHaveAttribute(
            "title",
            `Custom A: ${count} (${code})`,
          );
        });
      }
    },
  );

  it.each([undefined, null, 0, -1, 34, 36, 35.5, "35", Number.NaN, Infinity])(
    "does not quantify an unverified remainder with failed_runs=%s",
    async (failed) => {
      await renderWeeklyDistribution(
        failureRows([8, 7, 6, 5, 4, 3, 2]),
        failed,
      );
      const strip = screen.getByTestId("action-center-failure-distribution");
      expect(strip).toHaveTextContent("35 failures");
      expect(strip).toHaveTextContent("6 error codes shown.");
      expect(strip).not.toHaveTextContent("not listed");
      expect(within(strip).getByRole("img")).not.toHaveAccessibleName(
        /not listed/,
      );
    },
  );

  it.each([
    { rows: [], failed: 0 },
    { rows: undefined, failed: 35 },
    { rows: null, failed: 35 },
    { rows: [{ code: "timeout", count: 0 }], failed: 0 },
    { overrides: { tenant_id: "other" } },
    { overrides: { range: "30d" } },
    ...[
      null,
      { count: 2 },
      { code: " ", count: 2 },
      { code: "timeout" },
      { code: "rate_limited", count: 2 },
      { code: " rate_limited ", count: 2 },
      ...[0, -2, 1.5, "2", Number.NaN, Infinity, Number.MAX_SAFE_INTEGER].map(
        (count) => ({ code: "timeout", count }),
      ),
    ].map((row) => ({ rows: [...failureRows([8, 7, 6, 5, 4, 3, 2]), row] })),
  ])(
    "rejects an empty, invalid or out-of-scope distribution %j",
    async (sample) => {
      await renderWeeklyDistribution(
        "rows" in sample ? sample.rows : failureRows([8, 7, 6, 5, 4, 3, 2]),
        "failed" in sample ? sample.failed : 35,
        "overrides" in sample ? sample.overrides : {},
      );
      expect(
        screen.queryByTestId("action-center-failure-distribution"),
      ).toBeNull();
    },
  );

  it("renders a 7-day failure code distribution strip above failed rooms", () => {
    const failedRoomA = makeRoom("room-fail-a", { name: "Deploy Ops" });
    const failedRoomB = makeRoom("room-fail-b", { name: "Release Check" });
    const failedRoomsByRoomId = new Map([
      [
        failedRoomA.id,
        {
          agent_actor_id: "agent-1",
          agent_display_name: "Builder",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-12T08:00:00Z",
          failure: {
            code: "rate_limited" as const,
            detail: "Rate limit hit",
          },
          room_id: failedRoomA.id,
          run_id: "run-fail-1",
          status_id: "rs-1",
        },
      ],
      [
        failedRoomB.id,
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Reviewer",
          attempt_count: 2,
          event_ordinal: 2,
          failed_at: "2026-12-12T08:05:00Z",
          failure: {
            code: "network_error" as const,
            detail: "Upstream reset",
          },
          room_id: failedRoomB.id,
          run_id: "run-fail-2",
          status_id: "rs-2",
        },
      ],
    ]);

    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[failedRoomA.id, failedRoomB.id]}
          failedRoomsByRoomId={failedRoomsByRoomId}
          onClose={vi.fn()}
          rooms={[failedRoomA, failedRoomB]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const strip = screen.getByTestId("action-center-failure-distribution");
    expect(strip).toHaveTextContent("7-day failure distribution");
    expect(strip).toHaveTextContent("2 failures");
    expect(
      screen.getByTestId("action-center-failure-code-rate_limited"),
    ).toHaveTextContent("Rate limited");
    expect(
      screen.getByTestId("action-center-failure-code-network_error"),
    ).toHaveTextContent("Network error");
  });

  it("localizes 7-day failure distribution labels, interrupt recovery wake source, and bare runtime stages in zh-CN (#1346, #1536)", async () => {
    await setLanguage("zh-CN");
    const failedRoomA = makeRoom("room-fail-zh-a", { name: "Ops A" });
    const failedRoomB = makeRoom("room-fail-zh-b", { name: "Ops B" });
    const failedRoomC = makeRoom("room-fail-zh-c", { name: "Ops C" });
    const failedRoomsByRoomId = new Map([
      [
        failedRoomA.id,
        {
          agent_actor_id: "agent-1",
          agent_display_name: "Builder",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-12T08:00:00Z",
          failure: { code: "rate_limited" as const, detail: "429" },
          latest_activity: "responding",
          room_id: failedRoomA.id,
          run_id: "run-1",
          status_id: "rs-1",
        },
      ],
      [
        failedRoomB.id,
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Reviewer",
          attempt_count: 1,
          event_ordinal: 2,
          failed_at: "2026-12-12T08:01:00Z",
          failure: { code: "model_not_offered" as const, detail: "404" },
          room_id: failedRoomB.id,
          run_id: "run-2",
          status_id: "rs-2",
        },
      ],
      [
        failedRoomC.id,
        {
          agent_actor_id: "agent-3",
          agent_display_name: "Tester",
          attempt_count: 1,
          event_ordinal: 3,
          failed_at: "2026-12-12T08:02:00Z",
          failure: { code: "future_custom_fault" as never, detail: "500" },
          room_id: failedRoomC.id,
          run_id: "run-3",
          status_id: "rs-3",
        },
      ],
    ]);

    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[failedRoomA.id, failedRoomB.id, failedRoomC.id]}
          failedRoomsByRoomId={failedRoomsByRoomId}
          onClose={vi.fn()}
          rooms={[failedRoomA, failedRoomB, failedRoomC]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const rateBadge = screen.getByTestId(
      "action-center-failure-code-rate_limited",
    );
    expect(rateBadge).toHaveTextContent(
      zhCN.actionCenter.failureCodeRateLimited,
    );
    expect(rateBadge).toHaveAttribute("title", "rate_limited");
    expect(
      screen.getByTestId("action-center-failure-code-model_not_offered"),
    ).toHaveTextContent(zhCN.actionCenter.failureCodeModelNotOffered);
    expect(
      screen.getByTestId("action-center-failure-code-future_custom_fault"),
    ).toHaveTextContent("Future Custom Fault");

    expect(formatFailureCodeBadge("unclassified", translate)).toBe(
      zhCN.actionCenter.failureCodeUnclassified,
    );
    expect(formatFailureCodeBadge("execution_failed", translate)).toBe(
      zhCN.actionCenter.failureCodeExecutionFailed,
    );
    expect(formatFailureCodeBadge("interrupted", translate)).toBe(
      zhCN.actionCenter.failureCodeInterrupted,
    );
    expect(formatFailureCodeBadge("authentication_required", translate)).toBe(
      zhCN.actionCenter.failureCodeAuthExpired,
    );
    expect(formatWakeSource("interrupt_recovery", translate)).toBe(
      zhCN.actionCenter.wakeSourceInterruptRecovery,
    );
    expect(formatWakeSource("restart_recovery", translate)).toBe(
      zhCN.actionCenter.wakeSourceInterruptRecovery,
    );
    expect(formatLatestActivityStage("responding", translate)).toBe(
      dismissZhCN.liveCenterDismissLingerx.failedStageResponding,
    );
    expect(formatLatestActivityStage("responding", translate)).not.toBe(
      zhCN.actionCenter.activityStageResponding,
    );
    expect(formatLatestActivityStage("Checking CI on PR #731", translate)).toBe(
      "Checking CI on PR #731",
    );
  });

  it("localizes computer_unavailable and reply_undelivered across legend badges, segmented bar aria-label, and segment tooltips in zh-CN on All and Needs you tabs (#2025)", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const roomA = makeRoom("room-comp-unavail", {
      name: "Release Ops",
      tenant_id: tenantId,
    });
    const roomB = makeRoom("room-reply-undelivered", {
      name: "Nightly Verification",
      tenant_id: tenantId,
    });
    const failedRoomsByRoomId = new Map([
      [
        roomA.id,
        {
          agent_actor_id: "agent-1",
          agent_display_name: "Builder",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-22T08:00:00Z",
          failure: {
            code: "computer_unavailable" as const,
            detail: "Runner offline",
          },
          room_id: roomA.id,
          run_id: "run-comp-1",
          status_id: "rs-comp-1",
        },
      ],
      [
        roomB.id,
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Reviewer",
          attempt_count: 1,
          event_ordinal: 2,
          failed_at: "2026-12-22T08:05:00Z",
          failure: {
            code: "reply_undelivered" as const,
            detail: "Room post failed",
          },
          room_id: roomB.id,
          run_id: "run-reply-2",
          status_id: "rs-reply-2",
        },
      ],
    ]);

    runtime.server.on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
      ...emptyTenantUsageSummary(tenantId, "7d"),
      by_failure_code: [
        { code: "rate_limited", count: 140 },
        { code: "execution_failed", count: 85 },
        { code: "interrupted", count: 40 },
        { code: "model_unavailable", count: 24 },
        { code: "computer_unavailable", count: 22 },
        { code: "reply_undelivered", count: 16 },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const fmZh = failureCodesZhCN.liveCenterFailureCodesLingerx;
    const expectedCompTitle = fmZh.failureDistributionSegmentTitle
      .replace("{label}", fmZh.failureCodeComputerUnavailable)
      .replace("{count}", "22")
      .replace("{code}", "computer_unavailable");
    const expectedReplyTitle = fmZh.failureDistributionSegmentTitle
      .replace("{label}", fmZh.failureCodeReplyUndelivered)
      .replace("{count}", "16")
      .replace("{code}", "reply_undelivered");

    const assertLocalizedStrip = async () => {
      const strip = await screen.findByTestId(
        "action-center-failure-distribution",
      );
      await vi.waitFor(() => {
        expect(strip).toHaveTextContent("327");
      });

      const compBadge = within(strip).getByTestId(
        "action-center-failure-code-computer_unavailable",
      );
      expect(compBadge).toHaveTextContent(fmZh.failureCodeComputerUnavailable);
      expect(compBadge).toHaveTextContent("22");
      expect(compBadge).toHaveAttribute("title", "computer_unavailable");

      const replyBadge = within(strip).getByTestId(
        "action-center-failure-code-reply_undelivered",
      );
      expect(replyBadge).toHaveTextContent(fmZh.failureCodeReplyUndelivered);
      expect(replyBadge).toHaveTextContent("16");
      expect(replyBadge).toHaveAttribute("title", "reply_undelivered");

      expect(strip).not.toHaveTextContent("Computer Unavailable");
      expect(strip).not.toHaveTextContent("Reply Undelivered");

      const bar = within(strip).getByRole("img");
      const barAriaLabel = bar.getAttribute("aria-label") ?? "";
      expect(barAriaLabel).toContain(fmZh.failureCodeComputerUnavailable);
      expect(barAriaLabel).toContain("22");
      expect(barAriaLabel).toContain(fmZh.failureCodeReplyUndelivered);
      expect(barAriaLabel).toContain("16");
      expect(barAriaLabel).toContain(fmZh.failureDistributionAriaSeparator);
      expect(barAriaLabel).not.toContain("Computer Unavailable");
      expect(barAriaLabel).not.toContain("Reply Undelivered");

      const compSegment = strip.querySelector(
        '[data-segment-id="computer_unavailable"]',
      );
      expect(compSegment).not.toBeNull();
      expect(compSegment).toHaveAttribute("title", expectedCompTitle);

      const replySegment = strip.querySelector(
        '[data-segment-id="reply_undelivered"]',
      );
      expect(replySegment).not.toBeNull();
      expect(replySegment).toHaveAttribute("title", expectedReplyTitle);
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <LiveCenterPanel
              failedRoomIds={[roomA.id, roomB.id]}
              failedRoomsByRoomId={failedRoomsByRoomId}
              rooms={[roomA, roomB]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Default "All" tab in Expert Mode sidebar
    await assertLocalizedStrip();

    // Switch to "Needs you" tab and verify identical localized distribution
    const tabs = screen.getAllByRole("tab");
    fireEvent.click(tabs[1]!);
    await assertLocalizedStrip();

    // Verify historical-only distribution (no active failed rooms) across both tabs
    cleanup();
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <ActionCenterDrawer
              failedRoomIds={[]}
              onClose={vi.fn()}
              rooms={[roomA, roomB]}
              runningRoomIds={[]}
              tenantId={tenantId}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    await assertLocalizedStrip();
    const drawerTabs = screen.getAllByRole("tab");
    fireEvent.click(drawerTabs[1]!);
    await assertLocalizedStrip();
  });

  it("renders English labels, raw diagnostic titles, and unknown-code title-casing fallback consistently (#2025)", () => {
    const roomComp = makeRoom("room-en-comp", { name: "Build Node" });
    const roomReply = makeRoom("room-en-reply", { name: "Chat Relay" });
    const roomUnknown = makeRoom("room-en-unknown", { name: "Custom Check" });
    const failedRoomsByRoomId = new Map([
      [
        roomComp.id,
        {
          agent_actor_id: "agent-1",
          agent_display_name: "Builder",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-22T08:00:00Z",
          failure: {
            code: "computer_unavailable" as const,
            detail: "Offline",
          },
          room_id: roomComp.id,
          run_id: "run-en-1",
          status_id: "rs-en-1",
        },
      ],
      [
        roomReply.id,
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Reviewer",
          attempt_count: 1,
          event_ordinal: 2,
          failed_at: "2026-12-22T08:05:00Z",
          failure: {
            code: "reply_undelivered" as const,
            detail: "Post rejected",
          },
          room_id: roomReply.id,
          run_id: "run-en-2",
          status_id: "rs-en-2",
        },
      ],
      [
        roomUnknown.id,
        {
          agent_actor_id: "agent-3",
          agent_display_name: "Verifier",
          attempt_count: 1,
          event_ordinal: 3,
          failed_at: "2026-12-22T08:10:00Z",
          failure: {
            code: "future_custom_fault" as never,
            detail: "Unexpected",
          },
          room_id: roomUnknown.id,
          run_id: "run-en-3",
          status_id: "rs-en-3",
        },
      ],
    ]);

    render(
      <MemoryRouter>
        <ActionCenterDrawer
          failedRoomIds={[roomComp.id, roomReply.id, roomUnknown.id]}
          failedRoomsByRoomId={failedRoomsByRoomId}
          onClose={vi.fn()}
          rooms={[roomComp, roomReply, roomUnknown]}
          runningRoomIds={[]}
          tenantId="tenant-northstar"
        />
      </MemoryRouter>,
    );

    const strip = screen.getByTestId("action-center-failure-distribution");
    expect(strip).toHaveTextContent("3 failures");

    const compBadge = within(strip).getByTestId(
      "action-center-failure-code-computer_unavailable",
    );
    expect(compBadge).toHaveTextContent("Computer unavailable1");
    expect(compBadge).toHaveAttribute("title", "computer_unavailable");

    const replyBadge = within(strip).getByTestId(
      "action-center-failure-code-reply_undelivered",
    );
    expect(replyBadge).toHaveTextContent("Reply undelivered1");
    expect(replyBadge).toHaveAttribute("title", "reply_undelivered");

    const unknownBadge = within(strip).getByTestId(
      "action-center-failure-code-future_custom_fault",
    );
    expect(unknownBadge).toHaveTextContent("Future Custom Fault1");
    expect(unknownBadge).toHaveAttribute("title", "future_custom_fault");

    const bar = within(strip).getByRole("img");
    expect(bar).toHaveAttribute(
      "aria-label",
      "7-day failed runs grouped by error code: Computer unavailable 1, Future Custom Fault 1, Reply undelivered 1",
    );

    expect(
      strip.querySelector('[data-segment-id="computer_unavailable"]'),
    ).toHaveAttribute(
      "title",
      "Computer unavailable: 1 (computer_unavailable)",
    );
    expect(
      strip.querySelector('[data-segment-id="reply_undelivered"]'),
    ).toHaveAttribute("title", "Reply undelivered: 1 (reply_undelivered)");
    expect(
      strip.querySelector('[data-segment-id="future_custom_fault"]'),
    ).toHaveAttribute("title", "Future Custom Fault: 1 (future_custom_fault)");
  });

  it("covers every OpenAPI RuntimeExecutionFailure code and telemetry alias in zh-CN and en, with safe unknown and prototype fallbacks", async () => {
    const fmZh = failureCodesZhCN.liveCenterFailureCodesLingerx;
    const expectedZhByRuntimeCode: Record<
      RuntimeExecutionFailure["code"],
      string
    > = {
      airgap_cloud_model_blocked: fmZh.failureCodeAirgapCloudModelBlocked,
      authentication_required: zhCN.actionCenter.failureCodeAuthExpired,
      byok_authentication_failed: fmZh.failureCodeByokAuthenticationFailed,
      cleanup_unconfirmed: fmZh.failureCodeCleanupUnconfirmed,
      computer_unavailable: fmZh.failureCodeComputerUnavailable,
      context_too_long: zhCN.actionCenter.failureCodeContextOverflow,
      execution_failed: zhCN.actionCenter.failureCodeExecutionFailed,
      execution_outcome_unknown: fmZh.failureCodeExecutionOutcomeUnknown,
      interrupted: zhCN.actionCenter.failureCodeInterrupted,
      local_model_unavailable: fmZh.failureCodeLocalModelUnavailable,
      model_gateway_unavailable: fmZh.failureCodeModelGatewayUnavailable,
      model_not_offered: zhCN.actionCenter.failureCodeModelNotOffered,
      model_service_error: fmZh.failureCodeModelServiceError,
      model_unavailable: zhCN.actionCenter.failureCodeModelNotOffered,
      network_error: zhCN.actionCenter.failureCodeNetworkError,
      protocol_incompatible: fmZh.failureCodeProtocolIncompatible,
      rate_limited: zhCN.actionCenter.failureCodeRateLimited,
      reply_not_sent: fmZh.failureCodeReplyNotSent,
      reply_undelivered: fmZh.failureCodeReplyUndelivered,
      response_too_large: fmZh.failureCodeResponseTooLarge,
      session_not_found: fmZh.failureCodeSessionNotFound,
      timeout: zhCN.actionCenter.failureCodeTimeout,
      unclassified: zhCN.actionCenter.failureCodeUnclassified,
      waiting_background_timeout: zhCN.actionCenter.failureCodeTimeout,
    };

    await setLanguage("zh-CN");
    for (const [code, expected] of Object.entries(expectedZhByRuntimeCode)) {
      expect(formatFailureCodeBadge(code, translate)).toBe(expected);
    }

    // Telemetry/SQL aliases and case/whitespace normalization
    expect(formatFailureCodeBadge(" Computer_Unavailable ", translate)).toBe(
      fmZh.failureCodeComputerUnavailable,
    );
    expect(formatFailureCodeBadge("REPLY_UNDELIVERED", translate)).toBe(
      fmZh.failureCodeReplyUndelivered,
    );
    expect(formatFailureCodeBadge("unknown_error", translate)).toBe(
      zhCN.actionCenter.failureCodeUnclassified,
    );
    expect(formatFailureCodeBadge("rate_limit_exceeded", translate)).toBe(
      zhCN.actionCenter.failureCodeRateLimited,
    );
    expect(formatFailureCodeBadge("context_window_overflow", translate)).toBe(
      zhCN.actionCenter.failureCodeContextOverflow,
    );
    expect(formatFailureCodeBadge("provider_error", translate)).toBe(
      fmZh.failureCodeProviderError,
    );

    // Unknown codes and Object.prototype keys fall back safely to title casing
    expect(formatFailureCodeBadge("future_custom_fault", translate)).toBe(
      "Future Custom Fault",
    );
    expect(formatFailureCodeBadge("constructor", translate)).toBe(
      "Constructor",
    );
    expect(formatFailureCodeBadge("toString", translate)).toBe("Tostring");
    expect(formatFailureCodeBadge("__proto__", translate)).toBe("Proto");

    // English labels stay clean and consistent
    await setLanguage("en");
    expect(formatFailureCodeBadge("computer_unavailable", translate)).toBe(
      "Computer unavailable",
    );
    expect(formatFailureCodeBadge("reply_undelivered", translate)).toBe(
      "Reply undelivered",
    );
    expect(formatFailureCodeBadge("reply_not_sent", translate)).toBe(
      "Reply not sent",
    );
    expect(formatFailureCodeBadge("context_too_long", translate)).toBe(
      "Context limit",
    );
    expect(formatFailureCodeBadge("unknown_error", translate)).toBe(
      "Unclassified",
    );
  });
});
