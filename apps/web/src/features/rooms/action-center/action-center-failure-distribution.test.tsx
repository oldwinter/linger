import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { formatWakeSource } from "@/features/work-items/work-item-external-links";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import dismissZhCN from "@/i18n/locales/lingerx/live-center-dismiss.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ActionCenterDrawer } from "./action-center-drawer";
import {
  formatFailureCodeBadge,
  formatLatestActivityStage,
} from "./action-center-failure-distribution";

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

describe("ActionCenterFailureDistribution", () => {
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

  it("localizes computer_unavailable and reply_undelivered failure codes", async () => {
    await setLanguage("zh-CN");
    expect(formatFailureCodeBadge("computer_unavailable", translate)).toBe(
      zhCN.actionCenter.failureCodeComputerUnavailable,
    );
    expect(formatFailureCodeBadge("computer_unavailable", translate)).toBe(
      "电脑不可用",
    );
    expect(formatFailureCodeBadge("reply_undelivered", translate)).toBe(
      zhCN.actionCenter.failureCodeReplyUndelivered,
    );
    expect(formatFailureCodeBadge("reply_undelivered", translate)).toBe(
      "回复未送达",
    );
    expect(formatFailureCodeBadge("future_custom_fault", translate)).toBe(
      "Future Custom Fault",
    );

    await setLanguage("en");
    expect(formatFailureCodeBadge("computer_unavailable", translate)).toBe(
      "Computer unavailable",
    );
    expect(formatFailureCodeBadge("reply_undelivered", translate)).toBe(
      "Reply undelivered",
    );
    expect(formatFailureCodeBadge("future_custom_fault", translate)).toBe(
      "Future Custom Fault",
    );
  });
});
