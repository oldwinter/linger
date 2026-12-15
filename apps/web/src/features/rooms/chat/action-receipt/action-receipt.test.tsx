import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import type { ActivityEvent } from "@/features/teamhub/network-observation";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ActionReceiptBar } from "./action-receipt-bar";
import {
  deriveRoomActionReceipts,
  formatReceiptBytes,
} from "./action-receipt-model";
import {
  purgeMessageActionReceipts,
  upsertMessageActionReceipts,
} from "./action-receipt-store";

const agentActor = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
  tenant_id: "tenant_1",
};

const humanActor = {
  display_name: "Leo",
  id: "actor_leo",
  kind: "human" as const,
  tenant_id: "tenant_1",
};

function agentMessage(
  id: string,
  createdAt: string,
  overrides: Partial<TeamHubMessage> = {},
): TeamHubMessage {
  return {
    attachments: [],
    author: agentActor,
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: "Done.",
    room_id: "room_1",
    segments: [{ content: "Done.", type: "text" }],
    tenant_id: "tenant_1",
    ...overrides,
  };
}

function completedRun(
  runId: string,
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: {
      display_name: agentActor.display_name,
      id: agentActor.id,
      kind: "agent",
    },
    created_at: "2026-12-15T10:00:00Z",
    finished_at: "2026-12-15T10:00:10Z",
    id: runId,
    replied: true,
    revision: 5,
    room_id: "room_1",
    run_id: runId,
    status: "completed",
    updated_at: "2026-12-15T10:00:10Z",
    ...overrides,
  };
}

function activityEvent(
  runId: string,
  ordinal: number,
  event: TeamHubRuntimePresentationEventRecord["event"],
  messageId?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: String(ordinal),
    ...(messageId ? { message_id: messageId } : {}),
    segment_id: `seg_${runId}`,
  };
}

function netEvent(overrides: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    at: Date.parse("2026-12-15T10:00:05Z"),
    boundary: "internet",
    estimated: false,
    id: "net_1",
    kind: "connector",
    received: 4096,
    room: "room_1",
    sent: 1229,
    source: "sync",
    state: "done",
    target: "gmail.googleapis.com",
    turn: "run_2",
    ...overrides,
  };
}

afterEach(async () => {
  await setLanguage("en");
  purgeMessageActionReceipts();
});

describe("Semantic Action Receipt model", () => {
  it("formats byte counts in beginner-friendly units", () => {
    expect(formatReceiptBytes(0)).toBe("0 B");
    expect(formatReceiptBytes(512)).toBe("512 B");
    expect(formatReceiptBytes(1229)).toBe("1.2 KB");
    expect(formatReceiptBytes(2 * 1024 * 1024 + 512 * 1024)).toBe("2.5 MB");
  });

  it("suppresses trivial replies and still-working runs", () => {
    const receipts = deriveRoomActionReceipts({
      messages: [
        agentMessage("msg_trivial", "2026-12-15T10:00:05Z"),
        agentMessage("msg_working", "2026-12-15T10:00:06Z"),
      ],
      networkEvents: [],
      networkObserved: true,
      roomId: "room_1",
      runStatuses: [
        completedRun("run_trivial"),
        completedRun("run_working", { replied: false, status: "active" }),
      ],
      runtimePresentationEventsByRunStatusId: {
        run_trivial: [
          activityEvent(
            "run_trivial",
            1,
            {
              kind: "response",
              title: "responding",
              type: "activity.started",
              activity_id: "a0",
            },
            "msg_trivial",
          ),
        ],
        run_working: [
          activityEvent(
            "run_working",
            1,
            {
              activity_id: "a1",
              kind: "read",
              title: "README.md",
              type: "activity.started",
            },
            "msg_working",
          ),
          activityEvent(
            "run_working",
            2,
            {
              activity_id: "a2",
              kind: "read",
              title: "package.json",
              type: "activity.started",
            },
            "msg_working",
          ),
        ],
      },
    });

    expect(receipts).toEqual([]);
  });

  it("derives a zero-outbound local multi-step read receipt", () => {
    const receipts = deriveRoomActionReceipts({
      messages: [agentMessage("msg_local", "2026-12-15T10:00:08Z")],
      networkEvents: [],
      networkObserved: true,
      roomId: "room_1",
      runStatuses: [completedRun("run_local")],
      runtimePresentationEventsByRunStatusId: {
        run_local: [
          activityEvent("run_local", 1, {
            activity_id: "r1",
            kind: "read",
            title: "Q4-budget.csv",
            type: "activity.started",
          }),
          activityEvent("run_local", 2, {
            activity_id: "r2",
            kind: "read",
            title: "notes.md",
            type: "activity.started",
          }),
          activityEvent(
            "run_local",
            3,
            {
              output_id: "msg_local",
              output_kind: "message",
              surface: "room_timeline",
              type: "presentation.output_created",
            },
            "msg_local",
          ),
        ],
      },
    });

    expect(receipts).toHaveLength(1);
    const receipt = receipts[0]!;
    expect(receipt.messageId).toBe("msg_local");
    expect(receipt.totalSteps).toBe(2);
    expect(receipt.readItems).toEqual([
      { count: 2, kind: "files", samples: ["Q4-budget.csv", "notes.md"] },
    ]);
    expect(receipt.writeItems).toEqual([]);
    expect(receipt.externalAppActions).toEqual([]);
    expect(receipt.outboundBytes).toBe(0);
    expect(receipt.untouched).toEqual([
      "local_files",
      "external_messages",
      "system_commands",
      "off_device",
    ]);
  });

  it("links cross-account connector writes and off-device network activity bytes", () => {
    const settledMailCard: TeamHubMessage = {
      attachments: [],
      author: agentActor,
      card: {
        card_type: "personal_notice",
        connector_write: {
          account: "alice@example.com",
          app: "gmail",
          input: "{}",
          kind: "message",
          message: {
            body: "Sent summary.",
            format: "text",
            subject: "Weekly recap",
            to: ["bob@example.com"],
          },
          title: "Send email to bob@example.com",
          tool: "GMAIL_SEND_EMAIL",
        },
        decided_at: "2026-12-15T10:00:06Z",
        decided_by: {
          display_name: humanActor.display_name,
          id: humanActor.id,
          kind: "human",
        },
        decision_id: "dec_mail_1",
        decision_owner: {
          display_name: humanActor.display_name,
          id: humanActor.id,
          kind: "human",
        },
        intent: "decision_requested",
        kind: "connector_write",
        requester: {
          display_name: agentActor.display_name,
          id: agentActor.id,
          kind: "agent",
        },
        status: "succeeded",
        title: "Send email to bob@example.com",
        version: 2,
      },
      created_at: "2026-12-15T10:00:04Z",
      id: "msg_card_mail",
      message_kind: "conversation",
      raw_message: "Send email",
      room_id: "room_1",
      segments: [{ content: "Send email", type: "text" }],
      tenant_id: "tenant_1",
    };

    const receipts = deriveRoomActionReceipts({
      messages: [
        settledMailCard,
        agentMessage("msg_done", "2026-12-15T10:00:09Z"),
      ],
      networkEvents: [
        netEvent({ turn: "run_2", sent: 1229, received: 4096 }),
        // Local traffic must be excluded from outbound totals.
        netEvent({
          boundary: "local",
          id: "net_local",
          sent: 99999,
          target: "127.0.0.1",
          turn: "run_2",
        }),
      ],
      networkObserved: true,
      roomId: "room_1",
      runStatuses: [completedRun("run_2")],
      runtimePresentationEventsByRunStatusId: {
        run_2: [
          activityEvent("run_2", 1, {
            activity_id: "s1",
            kind: "search",
            title: "Q4 release highlights",
            type: "activity.started",
          }),
          activityEvent(
            "run_2",
            2,
            {
              output_id: "msg_done",
              output_kind: "message",
              surface: "room_timeline",
              type: "presentation.output_created",
            },
            "msg_done",
          ),
        ],
      },
    });

    expect(receipts).toHaveLength(1);
    const receipt = receipts[0]!;
    expect(receipt.readItems).toEqual([
      { count: 1, kind: "search", samples: ["Q4 release highlights"] },
    ]);
    expect(receipt.externalAppActions).toEqual([
      {
        appKey: "gmail",
        appName: "Gmail",
        count: 1,
        samples: ["Send email to bob@example.com"],
      },
    ]);
    expect(receipt.outboundBytes).toBe(1229);
    expect(receipt.inboundBytes).toBe(4096);
    expect(receipt.outboundTargets).toEqual(["gmail.googleapis.com"]);
    expect(receipt.untouched).toEqual(["local_files", "system_commands"]);
  });

  it("retains observed outbound traffic after network activity rolling window expires", () => {
    upsertMessageActionReceipts([
      {
        externalAppActions: [],
        inboundBytes: 4096,
        messageId: "msg_keep",
        outboundBytes: 1229,
        outboundEstimated: false,
        outboundTargets: ["api.openai.com"],
        readItems: [{ count: 2, kind: "files", samples: ["a.ts", "b.ts"] }],
        roomId: "room_1",
        runId: "run_keep",
        totalSteps: 2,
        untouched: ["local_files", "external_messages", "system_commands"],
        writeItems: [],
      },
    ]);

    // Later derivation after Network Activity buffer rolled over reports 0 B.
    upsertMessageActionReceipts([
      {
        externalAppActions: [],
        inboundBytes: 0,
        messageId: "msg_keep",
        outboundBytes: 0,
        outboundEstimated: false,
        outboundTargets: [],
        readItems: [{ count: 2, kind: "files", samples: ["a.ts", "b.ts"] }],
        roomId: "room_1",
        runId: "run_keep",
        totalSteps: 2,
        untouched: [
          "local_files",
          "external_messages",
          "system_commands",
          "off_device",
        ],
        writeItems: [],
      },
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_keep" tenantId="tenant_1" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("action-receipt-toggle")).toHaveTextContent(
      "Outbound 1.2 KB",
    );
  });
});

describe("ActionReceiptBar UI", () => {
  it("renders a compact 1-line summary and expands into a 4-row breakdown", () => {
    upsertMessageActionReceipts([
      {
        externalAppActions: [
          {
            appKey: "gmail",
            appName: "Gmail",
            count: 1,
            samples: ["Send email to bob@example.com"],
          },
        ],
        inboundBytes: 4096,
        messageId: "msg_ui_1",
        outboundBytes: 1229,
        outboundEstimated: false,
        outboundTargets: ["gmail.googleapis.com"],
        readItems: [
          { count: 1, kind: "search", samples: ["Q4 release highlights"] },
        ],
        roomId: "room_1",
        runId: "run_ui_1",
        totalSteps: 2,
        untouched: ["local_files", "system_commands"],
        writeItems: [],
      },
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_ui_1" tenantId="tenant_1" />
      </MemoryRouter>,
    );

    const toggle = screen.getByTestId("action-receipt-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent(
      "Read 1 web search · Wrote/Sent Gmail · Untouched: local files, system commands · Outbound 1.2 KB",
    );
    expect(
      screen.queryByTestId("action-receipt-details"),
    ).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = screen.getByTestId("action-receipt-details");
    expect(within(details).getByText("Read")).toBeVisible();
    expect(within(details).getByText("Q4 release highlights")).toBeVisible();
    expect(within(details).getByText("Wrote / Sent")).toBeVisible();
    expect(
      within(details).getByText("Send email to bob@example.com"),
    ).toBeVisible();
    expect(within(details).getByText("Untouched")).toBeVisible();
    expect(
      within(details).getByText("local files, system commands"),
    ).toBeVisible();
    expect(
      within(details).getByText("1.2 KB sent · 4.0 KB received"),
    ).toBeVisible();
    expect(
      within(details).getByText("Destinations: gmail.googleapis.com"),
    ).toBeVisible();
    expect(
      within(details).getByRole("link", { name: /Network activity/ }),
    ).toHaveAttribute("href", "/t/tenant_1/settings/system?tab=network");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("action-receipt-details"),
    ).not.toBeInTheDocument();
  });

  it("renders beginner-friendly zh-CN zero-outbound receipt copy", async () => {
    await setLanguage("zh-CN");
    upsertMessageActionReceipts([
      {
        externalAppActions: [],
        inboundBytes: 0,
        messageId: "msg_zh_1",
        outboundBytes: 0,
        outboundEstimated: false,
        outboundTargets: [],
        readItems: [{ count: 2, kind: "files", samples: ["Q4-budget.csv"] }],
        roomId: "room_1",
        runId: "run_zh_1",
        totalSteps: 2,
        untouched: [
          "local_files",
          "external_messages",
          "system_commands",
          "off_device",
        ],
        writeItems: [],
      },
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_zh_1" tenantId="tenant_1" />
      </MemoryRouter>,
    );

    const toggle = screen.getByTestId("action-receipt-toggle");
    expect(toggle).toHaveTextContent(zhCN.actionReceipt.summaryWroteNone);
    expect(toggle).toHaveTextContent(
      zhCN.actionReceipt.summaryOutbound.replace("{traffic}", "0 B"),
    );

    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(
      within(details).getByText(zhCN.actionReceipt.labelRead),
    ).toBeVisible();
    expect(
      within(details).getByText(zhCN.actionReceipt.labelWrote),
    ).toBeVisible();
    expect(
      within(details).getByText(zhCN.actionReceipt.labelUntouched),
    ).toBeVisible();
    expect(
      within(details).getByText(zhCN.actionReceipt.labelOutbound),
    ).toBeVisible();
    expect(
      within(details).getByText(zhCN.actionReceipt.outboundZeroLocal),
    ).toBeVisible();
  });
});
