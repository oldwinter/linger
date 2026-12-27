import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, ToastViewport } from "@/components/ui/toast";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import {
  inTurn,
  offDevice,
  requests,
  totals,
  useActivity,
} from "@/features/system-monitor/network-activity";
import NetworkActivityPanel from "@/features/system-monitor/network-activity-panel";
import {
  browserRecords,
  observeBrowser,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import receiptZh from "@/i18n/locales/lingerx/action-receipt.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import { ActionReceiptBar } from "./action-receipt-bar";
import {
  collapseReceiptSamples,
  deriveRoomActionReceipts,
  formatReceiptBytes,
} from "./action-receipt-model";
import {
  ACTION_RECEIPT_VISIBILITY_STORAGE_KEY,
  hasActionReceiptOffDeviceEgress,
  readActionReceiptVisibility,
  shouldShowActionReceipt,
  writeActionReceiptVisibility,
} from "./action-receipt-preference";
import { AgentMessageActionReceiptSlot } from "./action-receipt-slot";
import {
  clearActionReceiptNetwork,
  purgeMessageActionReceipts,
  upsertMessageActionReceipts,
  useMessageActionReceipt,
  type MessageActionReceipt,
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

function makeLocalReceipt(messageId: string): MessageActionReceipt {
  return {
    externalAppActions: [],
    inboundBytes: 0,
    messageId,
    outboundBytes: 0,
    outboundEstimated: false,
    outboundTargets: [],
    sentTargets: [],
    readItems: [{ count: 2, kind: "files", samples: ["Q4-budget.csv"] }],
    roomId: "room_1",
    runId: `run_${messageId}`,
    totalSteps: 2,
    untouched: [
      "local_files",
      "external_messages",
      "system_commands",
      "off_device",
    ],
    writeItems: [],
  };
}

function makeOffDeviceReceipt(messageId: string): MessageActionReceipt {
  return {
    externalAppActions: [
      {
        appKey: "gmail",
        appName: "Gmail",
        count: 1,
        samples: ["Send email to bob@example.com"],
      },
    ],
    inboundBytes: 4096,
    messageId,
    outboundBytes: 1229,
    outboundEstimated: false,
    outboundTargets: ["gmail.googleapis.com"],
    sentTargets: ["gmail.googleapis.com"],
    readItems: [
      { count: 1, kind: "search", samples: ["Q4 release highlights"] },
    ],
    roomId: "room_1",
    runId: `run_${messageId}`,
    totalSteps: 2,
    untouched: ["local_files", "system_commands"],
    writeItems: [],
  };
}

function mockTeamHubClient() {
  return createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest: vi.fn(async () =>
      Response.json({ confirm: false, events: [], pending: [] }),
    ),
  });
}

afterEach(async () => {
  await setLanguage("en");
  localStorage.clear();
  writeActionReceiptVisibility("always");
  clearToasts();
  purgeMessageActionReceipts();
});

describe("Semantic Action Receipt model", () => {
  it("formats byte counts in beginner-friendly units", () => {
    expect(formatReceiptBytes(0)).toBe("0 B");
    expect(formatReceiptBytes(512)).toBe("512 B");
    expect(formatReceiptBytes(1229)).toBe("1.2 KB");
    expect(formatReceiptBytes(2 * 1024 * 1024 + 512 * 1024)).toBe("2.5 MB");
  });

  it("deduplicates and folds repeated tool names within and across buckets", () => {
    expect(
      collapseReceiptSamples([
        { samples: ["exec_command"] },
        { samples: ["exec_command"] },
      ]),
    ).toEqual(["exec_command ×2"]);

    expect(
      collapseReceiptSamples([
        { sampleCounts: { exec_command: 2 }, samples: ["exec_command"] },
        { samples: ["exec_command"] },
      ]),
    ).toEqual(["exec_command ×3"]);

    expect(
      collapseReceiptSamples([
        { samples: ["  exec_command  ", "exec_command", "git   status"] },
        { samples: ["README.md", "package.json"] },
      ]),
    ).toEqual(["exec_command ×2", "git status", "README.md"]);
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
      networkEvents: [netEvent({ boundary: "local", turn: "run_local" })],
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

  it("separates unsuccessful and unconfirmed attempts from completed steps across replays", async () => {
    const input = {
      messages: [agentMessage("mixed", "2026-12-15T10:00:08Z")],
      networkEvents: [netEvent({ turn: "mixed", sent: 0, received: 512 })],
      networkObserved: true,
      roomId: "room_1",
      runStatuses: [completedRun("mixed")],
    };
    const started = activityEvent(
      "mixed",
      1,
      {
        type: "activity.started",
        activity_id: "edit",
        kind: "file_change",
        title: "Report draft",
      },
      "mixed",
    );
    const records = [
      started,
      activityEvent("mixed", 2, {
        type: "activity.finished",
        activity_id: "edit",
        outcome: "failed",
      }),
      started,
      activityEvent("mixed", 3, {
        type: "activity.started",
        activity_id: "send",
        kind: "message",
        title: "Share sample",
      }),
      activityEvent("mixed", 4, {
        type: "activity.finished",
        activity_id: "send",
        outcome: "declined",
      }),
      activityEvent("mixed", 5, {
        type: "activity.started",
        activity_id: "preview",
        kind: "command",
        title: "Render preview",
      }),
      activityEvent("mixed", 6, {
        type: "activity.started",
        activity_id: "retry",
        kind: "file_change",
        title: "Retry edit",
      }),
      activityEvent("mixed", 7, {
        type: "activity.finished",
        activity_id: "retry",
        outcome: "succeeded",
      }),
      activityEvent("mixed", 8, {
        type: "activity.started",
        activity_id: "recovery",
        kind: "recovery",
        title: "Recovery",
      }),
      activityEvent("mixed", 9, {
        type: "activity.started",
        activity_id: "cancel",
        kind: "message",
        title: "Canceled",
      }),
      activityEvent("mixed", 10, {
        type: "activity.finished",
        activity_id: "cancel",
        outcome: "canceled",
      }),
    ];
    const [receipt] = deriveRoomActionReceipts({
      ...input,
      runtimePresentationEventsByRunStatusId: { mixed: records },
    });
    expect(receipt?.totalSteps).toBe(4);
    expect(receipt?.outboundBytes).toBe(0);
    expect(receipt?.inboundBytes).toBe(512);
    expect(shouldShowActionReceipt(receipt!, "egress_only")).toBe(false);
    upsertMessageActionReceipts([receipt!]);
    render(<ActionReceiptBar messageId="mixed" />);
    const toggle = screen.getByTestId("action-receipt-toggle");
    expect(toggle).not.toHaveTextContent("Wrote/Sent");
    expect(toggle).toHaveTextContent(
      "1 failed · 1 declined · 1 unconfirmed · 1 succeeded",
    );
    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("Write / send attempts");
    expect(details).toHaveTextContent("1 failed · Report draft");
    expect(details).toHaveTextContent("1 declined · Share sample");
    expect(details).toHaveTextContent("1 unconfirmed · Render preview");
    expect(details).toHaveTextContent("0 B sent · 512 B received");
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(toggle).toHaveTextContent(
      receiptZh.receiptOutcomes.failed.replace("{count}", "1"),
    );
    expect(details).toHaveTextContent(
      receiptZh.receiptOutcomes.unconfirmed.replace("{count}", "1"),
    );
  });

  it("tracks repeated exec_command tool titles across command and message buckets cleanly", () => {
    const receipts = deriveRoomActionReceipts({
      messages: [agentMessage("msg_dup", "2026-12-15T10:00:08Z")],
      networkEvents: [],
      networkObserved: true,
      roomId: "room_1",
      runStatuses: [completedRun("run_dup")],
      runtimePresentationEventsByRunStatusId: {
        run_dup: [
          activityEvent("run_dup", 1, {
            activity_id: "c1",
            kind: "command",
            title: "exec_command",
            type: "activity.started",
          }),
          activityEvent("run_dup", 2, {
            activity_id: "c2",
            kind: "command",
            title: "exec_command",
            type: "activity.started",
          }),
          activityEvent("run_dup", 3, {
            activity_id: "m1",
            kind: "message",
            title: "exec_command",
            type: "activity.started",
          }),
          activityEvent(
            "run_dup",
            4,
            {
              output_id: "msg_dup",
              output_kind: "message",
              surface: "room_timeline",
              type: "presentation.output_created",
            },
            "msg_dup",
          ),
        ],
      },
    });

    expect(receipts).toHaveLength(1);
    upsertMessageActionReceipts(receipts);
    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_dup" tenantId="tenant_1" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(within(details).getByText("exec_command ×3")).toBeVisible();
    expect(details.textContent).not.toContain("exec_command · exec_command");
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

    const input = {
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
    };
    const receipts = deriveRoomActionReceipts(input);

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

    const local = deriveRoomActionReceipts({
      ...input,
      networkEvents: input.networkEvents.slice(1),
    })[0]!;
    expect(local.outboundBytes).toBe(0);
    expect(local.untouched).not.toContain("off_device");
    expect(shouldShowActionReceipt(local, "egress_only")).toBe(true);
    upsertMessageActionReceipts([local]);
    render(<ActionReceiptBar messageId="msg_done" />);
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    expect(screen.getByTestId("action-receipt-details")).not.toHaveTextContent(
      "stayed on this device",
    );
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
        sentTargets: ["api.openai.com"],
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
        sentTargets: [],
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

describe("Action receipt network evidence", () => {
  const proxy = netEvent({
    boundary: "proxy",
    kind: "unknown",
    received: 0,
    sent: 1024,
    source: "model",
    state: "complete",
    target: "proxy.invalid",
  });
  const internet = {
    ...proxy,
    id: "remote",
    boundary: "internet",
    target: "example.org",
  };
  const local = { ...proxy, boundary: "local" };
  const unknown = { ...proxy, boundary: "unknown" };
  const zeroProxy = { ...proxy, sent: 0, received: 512 };
  const incoming = { ...internet, sent: 0, received: 512 };
  const failed = { ...internet, sent: 0, state: "failed" };

  function receiptFor(
    networkEvents: ActivityEvent[],
    networkObserved = true,
    steps = 2,
    kind: "read" | "tool" | "message_read" = "read",
  ) {
    return deriveRoomActionReceipts({
      messages: [agentMessage("reply", "2026-12-15T10:00:08Z")],
      networkEvents,
      networkObserved,
      roomId: "room_1",
      runStatuses: [completedRun("run_2")],
      runtimePresentationEventsByRunStatusId: {
        run_2: [1, 2].slice(0, steps).map((i) =>
          activityEvent(
            "run_2",
            i,
            {
              activity_id: String(i),
              kind,
              title: "notes.md",
              type: "activity.started",
            },
            "reply",
          ),
        ),
      },
    })[0]!;
  }

  it.each([
    ["local", [{ ...proxy, boundary: "local" }], 0],
    ["empty observation window", [], null],
    ["proxy", [proxy], null],
    [
      "three proxies",
      [proxy, { ...proxy, id: "two" }, { ...proxy, id: "three" }],
      null,
    ],
    ["unknown", [{ ...proxy, boundary: "unknown" }], null],
    ["blocked before send", [{ ...internet, state: "blocked", sent: 0 }], 0],
    ["Internet", [internet], 1024],
    ["LAN", [{ ...internet, boundary: "lan" }], 1024],
    ["mixed", [proxy, internet], 1024],
    [
      "another room or turn",
      [
        { ...proxy, room: "other" },
        { ...internet, turn: "other" },
      ],
      null,
    ],
  ] as const)("matches Network activity for %s", (_, events, expected) => {
    const receipt = receiptFor([...events]);
    const confirmed = events.filter(
      (e) => inTurn(e, { room: "room_1", turn: "run_2" }) && offDevice(e),
    );
    expect(receipt.outboundBytes).toBe(expected);
    expect(receipt.outboundBytes ?? 0).toBe(totals(confirmed).up);
    expect(receipt.outboundTargets).toEqual(confirmed.map((e) => e.target));
    expect(receipt.untouched.includes("off_device")).toBe(expected === 0);
    expect(shouldShowActionReceipt(receipt, "egress_only")).toBe(
      expected === 1024,
    );
    expect(shouldShowActionReceipt(receipt, "always")).toBe(true);
    expect(shouldShowActionReceipt(receipt, "hidden")).toBe(false);
  });

  it.each(["lan", "internet"])(
    "distinguishes %s receives from local activity and outbound traffic",
    (boundary) => {
      const sample = { ...incoming, boundary };
      const receipt = receiptFor([sample, { ...sample }, local]);
      expect(receipt).toMatchObject({
        outboundBytes: 0,
        inboundBytes: 512,
        outboundTargets: ["example.org"],
      });
      expect(shouldShowActionReceipt(receipt, "egress_only")).toBe(false);
      expect(receipt.untouched).not.toContain("off_device");
      upsertMessageActionReceipts([
        receiptFor([local]),
        receipt,
        receiptFor([local]),
        receiptFor([]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      expect(screen.getByTestId("agent-action-receipt")).toHaveAttribute(
        "data-egress-tone",
        "inbound",
      );
      const toggle = screen.getByTestId("action-receipt-toggle");
      expect(toggle).toHaveAccessibleDescription("Received 512 B");
      fireEvent.click(toggle);
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("0 B sent · 512 B received");
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).toHaveTextContent("Read-only");
      expect(details).not.toHaveTextContent(
        /stayed on this device|off-device uploads/,
      );
    },
  );

  it("keeps receives separate from unresolved traffic in both languages", async () => {
    const receipt = receiptFor([
      { ...incoming, estimated: true },
      zeroProxy,
      unknown,
    ]);
    expect(receipt.outboundBytes).toBeNull();
    expect(shouldShowActionReceipt(receipt, "egress_only")).toBe(false);
    upsertMessageActionReceipts([receipt, receiptFor([local]), receiptFor([])]);
    render(<ActionReceiptBar messageId="reply" />);
    const toggle = screen.getByTestId("action-receipt-toggle");
    expect(toggle).toHaveAccessibleDescription(
      "Received 512 B (est.) · Route unknown",
    );
    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("Hosts: example.org");
    expect(details).toHaveTextContent("Another destination is unknown");
    expect(details).not.toHaveTextContent(
      /Only the local proxy|proxy.invalid|0 B sent/,
    );
    await act(() => setLanguage("zh-CN"));
    const label = receiptZh.receiptNetwork.received.replace(
      "{traffic}",
      "512 B",
    );
    expect(toggle).toHaveAccessibleDescription(
      receiptZh.receiptNetwork.receivedUnknown.replace(
        "{traffic}",
        "512 B" + zhCN.actionReceipt.outboundEstimatedSuffix,
      ),
    );
    expect(details).toHaveTextContent(receiptZh.receiptNetwork.otherUnknown);
    expect(details).toHaveTextContent(label);
    expect(details).toHaveTextContent(receiptZh.receiptNetwork.proxyObserved);
    expect(details).toHaveTextContent(
      receiptZh.receiptNetwork.hosts.replace("{hosts}", "example.org"),
    );
  });

  it.each([internet, unknown])(
    "does not call a zero-send proxy the only route alongside $boundary",
    (other) => {
      upsertMessageActionReceipts([
        receiptFor([other, zeroProxy]),
        receiptFor([zeroProxy]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      fireEvent.click(screen.getByTestId("action-receipt-toggle"));
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent(/local proxy/i);
      expect(details).toHaveTextContent(/destination is unknown/i);
      expect(details).not.toHaveTextContent(
        /Only the local proxy|512 B|proxy.invalid/,
      );
      if (other === internet)
        expect(details).toHaveTextContent("1.0 KB sent · 0 B received");
      else expect(details).toHaveTextContent("Another destination is unknown");
    },
  );

  it("retains an observed local zero through empty snapshots only within its turn", () => {
    upsertMessageActionReceipts([
      receiptFor([local]),
      receiptFor([]),
      receiptFor([], false),
    ]);
    render(<ActionReceiptBar messageId="reply" />);
    const toggle = screen.getByTestId("action-receipt-toggle");
    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("0 B (stayed on this device)");
    expect(details).toHaveTextContent("off-device uploads");
    act(() =>
      upsertMessageActionReceipts([receiptFor([zeroProxy]), receiptFor([])]),
    );
    expect(toggle).toHaveTextContent("Destination unknown");
    expect(details).not.toHaveTextContent("stayed on this device");
    for (const scope of [{ roomId: "other" }, { runId: "other" }]) {
      act(() =>
        upsertMessageActionReceipts([
          receiptFor([local]),
          { ...receiptFor([]), ...scope },
        ]),
      );
      expect(toggle).toHaveTextContent("Outbound traffic unavailable");
    }
    act(() =>
      upsertMessageActionReceipts([
        receiptFor([local]),
        receiptFor([unknown]),
        receiptFor([]),
      ]),
    );
    expect(toggle).toHaveTextContent("Destination unknown");
    expect(details).not.toHaveTextContent("stayed on this device");
  });

  it("does not label a receive-only peer as an upload destination after partial expiry", () => {
    const send = { ...internet, target: "upload.invalid" };
    upsertMessageActionReceipts([
      receiptFor([incoming, send]),
      receiptFor([send]),
    ]);
    render(<ActionReceiptBar messageId="reply" />);
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("1.0 KB sent · 512 B received");
    expect(details).toHaveTextContent("Hosts: example.org, upload.invalid");
  });

  it.each([incoming, { ...incoming, boundary: "lan" }, zeroProxy, unknown])(
    "shows a single read with $boundary activity only in always mode",
    (event) => {
      const receipt = receiptFor([event], true, 1);
      expect(receipt).toBeDefined();
      expect(shouldShowActionReceipt(receipt, "egress_only")).toBe(false);
      upsertMessageActionReceipts([receipt]);
      render(<ActionReceiptBar messageId="reply" />);
      expect(
        screen.getByTestId("action-receipt-toggle"),
      ).toHaveAccessibleDescription(
        offDevice(event) ? "Received 512 B" : "Destination unknown",
      );
      expect(receiptFor([local], true, 1)).toBeUndefined();
      expect(receiptFor([event], true, 0)).toBeUndefined();
    },
  );

  it.each([
    ["read", failed, true],
    ["read", failed, false],
    ["tool", { ...failed, state: "complete" }, true],
    ["message_read", { ...failed, boundary: "lan", state: "complete" }, true],
  ] as const)(
    "shows a single %s with a zero-byte %j connection (observed: %s)",
    (kind, peer, observed) => {
      const receipt = receiptFor([peer], observed, 1, kind);
      expect(receipt).toBeDefined();
      expect(receipt.outboundBytes).toBe(observed ? 0 : null);
      expect(receipt.untouched).not.toContain("off_device");
      expect(shouldShowActionReceipt(receipt, "egress_only")).toBe(false);
      upsertMessageActionReceipts([receipt]);
      render(<ActionReceiptBar messageId="reply" />);
      const toggle = screen.getByTestId("action-receipt-toggle");
      expect(toggle).toHaveAccessibleDescription(
        observed ? "Outbound 0 B" : "Outbound traffic unavailable",
      );
      fireEvent.click(toggle);
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).not.toHaveTextContent(
        /stayed on this device|Destinations:/,
      );
      expect(
        receiptFor([{ ...peer, state: "blocked" }], observed, 1, kind),
      ).toBeUndefined();
      expect(receiptFor([peer], observed, 0, kind)).toBeUndefined();
    },
  );

  it("keeps a later failed peer separate from a single read's upload", () => {
    const upload = { ...internet, target: "upload.invalid" };
    upsertMessageActionReceipts([receiptFor([upload], true, 1)]);
    const late = receiptFor([failed], true, 1);
    expect(late).toBeDefined();
    upsertMessageActionReceipts([late]);
    render(<ActionReceiptBar messageId="reply" />);
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("1.0 KB sent");
    expect(details).toHaveTextContent("Hosts: upload.invalid, example.org");
    expect(details).not.toHaveTextContent("Destinations:");
  });

  it.each(["send first", "receive first"])(
    "keeps one confirmed destination across partial expiry and late events (%s)",
    (order) => {
      const send = { ...internet, at: internet.at - 1000, state: "sent" };
      const both = receiptFor([send, incoming]);
      const receive = receiptFor([incoming]);
      upsertMessageActionReceipts([
        ...(order === "send first" ? [both, receive] : [receive, both]),
        receiptFor([]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      fireEvent.click(screen.getByTestId("action-receipt-toggle"));
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("1.0 KB sent · 512 B received");
      expect(details).toHaveTextContent("Destinations: example.org");
      act(() => clearActionReceiptNetwork());
      act(() => upsertMessageActionReceipts([receive]));
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).not.toHaveTextContent("Destinations:");
    },
  );

  it.each([incoming, failed])(
    "does not attribute a redacted upload to a $state peer with no sends",
    (peer) => {
      const upload = { ...internet, id: "upload", target: "…" };
      upsertMessageActionReceipts([
        receiptFor([upload, peer]),
        receiptFor([upload]),
        receiptFor([]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      fireEvent.click(screen.getByTestId("action-receipt-toggle"));
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("1.0 KB sent");
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).not.toHaveTextContent("Destinations:");
    },
  );

  it.each([incoming, failed])(
    "keeps $received B received without inventing a zero send during interruption",
    (peer) => {
      const interrupted = receiptFor([peer], false);
      expect(interrupted.outboundBytes).toBeNull();
      expect(interrupted.inboundBytes).toBe(peer.received);
      expect(shouldShowActionReceipt(interrupted, "egress_only")).toBe(false);
      upsertMessageActionReceipts([
        receiptFor([local]),
        interrupted,
        receiptFor([local]),
        receiptFor([], false),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      const toggle = screen.getByTestId("action-receipt-toggle");
      expect(toggle).toHaveAccessibleDescription(
        peer.received ? "Received 512 B" : "Outbound traffic unavailable",
      );
      fireEvent.click(toggle);
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).not.toHaveTextContent(
        /0 B sent|stayed on this device|off-device uploads/,
      );
      if (peer.received) expect(details).toHaveTextContent("Received 512 B");
      act(() => clearActionReceiptNetwork());
      expect(details).not.toHaveTextContent(/example.org|512 B/);
      act(() =>
        upsertMessageActionReceipts([receiptFor([incoming, internet], false)]),
      );
      expect(details).toHaveTextContent("1.0 KB sent");
      expect(details).toHaveTextContent("Destinations: example.org");
    },
  );

  it.each([unknown, zeroProxy])(
    "retains a known host for a zero-byte connection alongside $boundary",
    (other) => {
      upsertMessageActionReceipts([
        receiptFor([local]),
        receiptFor([failed, other]),
        receiptFor([]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      fireEvent.click(screen.getByTestId("action-receipt-toggle"));
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("Hosts: example.org");
      expect(details).toHaveTextContent(
        other === unknown ? "Another destination is unknown" : "local proxy",
      );
      expect(details).not.toHaveTextContent(
        /0 B sent|stayed on this device|proxy.invalid/,
      );
    },
  );

  it("keeps the same receipt for replays but updates a changed route", () => {
    upsertMessageActionReceipts([receiptFor([incoming])]);
    const { result } = renderHook(() => useMessageActionReceipt("reply"));
    const first = result.current;
    act(() =>
      upsertMessageActionReceipts([
        receiptFor([{ ...incoming }]),
        receiptFor([]),
      ]),
    );
    expect(result.current).toBe(first);
    act(() => upsertMessageActionReceipts([receiptFor([zeroProxy])]));
    expect(result.current).toMatchObject({
      outboundBytes: null,
      inboundBytes: 512,
      proxy: { sent: 0 },
    });
    expect(result.current).not.toBe(first);
  });

  it("keeps proxy sends separate from a confirmed receive", () => {
    upsertMessageActionReceipts([
      receiptFor([incoming, proxy]),
      receiptFor([]),
    ]);
    render(<ActionReceiptBar messageId="reply" />);
    const toggle = screen.getByTestId("action-receipt-toggle");
    expect(toggle).toHaveAccessibleDescription(
      "Received 512 B · Route unknown",
    );
    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("1.0 KB reached the local proxy");
    expect(details).not.toHaveTextContent("0 B sent");
  });

  it("clears expired receives and local zeros without hiding a connector write", () => {
    const connector = {
      ...receiptFor([incoming]),
      externalAppActions: makeOffDeviceReceipt("reply").externalAppActions,
    };
    expect(shouldShowActionReceipt(connector, "egress_only")).toBe(true);
    upsertMessageActionReceipts([
      connector,
      { ...receiptFor([local]), messageId: "local" },
      { ...receiptFor([]), externalAppActions: connector.externalAppActions },
      { ...receiptFor([]), messageId: "local" },
    ]);
    render(
      <>
        <ActionReceiptBar messageId="reply" />
        <ActionReceiptBar messageId="local" />
      </>,
    );
    const [remoteToggle, localToggle] = screen.getAllByTestId(
      "action-receipt-toggle",
    );
    expect(remoteToggle).toHaveTextContent("Received 512 B");
    expect(localToggle).toHaveTextContent("Outbound 0 B");
    act(() => clearActionReceiptNetwork());
    expect(remoteToggle).toHaveTextContent("Outbound traffic unavailable");
    expect(localToggle).toHaveTextContent("Outbound traffic unavailable");
    act(() => writeActionReceiptVisibility("egress_only"));
    expect(screen.getByTestId("action-receipt-toggle")).toHaveTextContent(
      "Gmail",
    );
  });

  it("keeps missing measurements unknown and connector writes independent", () => {
    expect(receiptFor([], false).outboundBytes).toBeNull();
    const receipt = receiptFor([proxy], false);
    expect(receipt.outboundBytes).toBeNull();
    expect(
      shouldShowActionReceipt(
        {
          ...receipt,
          externalAppActions: makeOffDeviceReceipt("reply").externalAppActions,
        },
        "egress_only",
      ),
    ).toBe(true);
  });

  it.each([unknown, { ...unknown, sent: 0 }, zeroProxy])(
    "distinguishes an unresolved $boundary ($sent B) from missing data",
    (event) => {
      upsertMessageActionReceipts([receiptFor([event])]);
      render(<ActionReceiptBar messageId="reply" />);
      const toggle = screen.getByTestId("action-receipt-toggle");
      expect(toggle).toHaveAccessibleDescription("Destination unknown");
      fireEvent.click(toggle);
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent(/destination is unknown/i);
      if (event.boundary === "proxy")
        expect(details).toHaveTextContent("local proxy");
      act(() => upsertMessageActionReceipts([receiptFor([event, internet])]));
      expect(toggle).toHaveTextContent("Confirmed outbound 1.0 KB");
      expect(details).toHaveTextContent(/destination is unknown/i);
      expect(details).not.toHaveTextContent("proxy.invalid");
    },
  );

  it.each([unknown, zeroProxy])(
    "never declares $boundary safe after partial or complete expiry",
    (event) => {
      upsertMessageActionReceipts([
        receiptFor([event, local]),
        receiptFor([local]),
        receiptFor([]),
      ]);
      render(<ActionReceiptBar messageId="reply" />);
      const toggle = screen.getByTestId("action-receipt-toggle");
      expect(toggle).toHaveTextContent("Destination unknown");
      fireEvent.click(toggle);
      expect(
        screen.getByTestId("action-receipt-details"),
      ).not.toHaveTextContent(
        /stayed on this device|off-device uploads|Nothing modified or sent/,
      );
    },
  );

  it("keeps confirmed and proxy totals, destinations and estimates as samples age out", () => {
    const first = {
      ...internet,
      id: "first",
      estimated: true,
      target: "first.invalid",
      received: 512,
    };
    const earlyProxy = { ...proxy, id: "early", estimated: true };
    upsertMessageActionReceipts([
      receiptFor([first, internet, earlyProxy, proxy]),
      receiptFor([internet, proxy]),
      receiptFor([]),
    ]);
    render(<ActionReceiptBar messageId="reply" />);
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("2.0 KB sent");
    expect(details).toHaveTextContent("512 B received");
    expect(details).toHaveTextContent("first.invalid, example.org");
    expect(details).toHaveTextContent("About 2.0 KB reached the local proxy");
    expect(screen.getByTestId("action-receipt-toggle")).toHaveTextContent(
      "2.0 KB (est.)",
    );
  });

  it("forgets network details on Clear records even if a stale snapshot returns", async ({
    onTestFinished,
  }) => {
    // The jsdom worker shares its in-memory browser observations across files.
    browserRecords(true);
    onTestFinished(() => {
      browserRecords(true);
    });
    observeBrowser(new URL("http://127.0.0.1"), "sync")("complete", 12);
    const events = [proxy, internet];
    const client = createHttpTeamHubClient({
      baseUrl: "http://127.0.0.1",
      fetchRequest: async () =>
        Response.json({ confirm: false, events, pending: [] }),
    });
    const cache = new QueryClient();
    function Controls() {
      const { query, control } = useActivity(client, "tenant_1", {
        pollIntervalMs: false,
      });
      return (
        <button onClick={() => control.mutate({ action: "clear" })}>
          {control.status} {query.data?.events.length}
        </button>
      );
    }
    upsertMessageActionReceipts([receiptFor(events)]);
    render(
      <QueryClientProvider client={cache}>
        <Controls />
        <ActionReceiptBar messageId="reply" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("example.org");
    fireEvent.click(await screen.findByText("idle 3"));
    await screen.findByText(/success/);
    expect(details).toHaveTextContent("Outbound traffic unavailable");
    expect(details).not.toHaveTextContent(
      /example.org|local proxy|off-device uploads|stayed on this device|1.0 KB/,
    );
    expect(screen.getByText("success 0")).toBeVisible();
    expect(browserRecords()).toEqual([]);
    act(() => upsertMessageActionReceipts([receiptFor([])]));
    expect(details).toHaveTextContent("Outbound traffic unavailable");
  });

  it.each(["internet", "lan"])(
    "does not deny sending data on a read-only %s turn",
    (boundary) => {
      upsertMessageActionReceipts([receiptFor([{ ...internet, boundary }])]);
      render(<ActionReceiptBar messageId="reply" />);
      fireEvent.click(screen.getByTestId("action-receipt-toggle"));
      const details = screen.getByTestId("action-receipt-details");
      expect(details).toHaveTextContent("1.0 KB sent");
      expect(details).toHaveTextContent("Read-only");
      expect(details).not.toHaveTextContent("Nothing modified or sent");
    },
  );

  it("folds replays in Network activity totals and request rows as well as receipts", () => {
    const samples = [
      internet,
      { ...internet },
      { ...internet, at: internet.at + 1 },
    ];
    expect(receiptFor(samples).outboundBytes).toBe(2048);
    expect(totals(samples).up).toBe(2048);
    expect(requests(samples)).toMatchObject([{ sent: 2048 }]);
    expect(totals([internet, { ...internet, turn: "other" }]).up).toBe(2048);
  });

  it("counts same-millisecond deltas with distinct estimate flags consistently", () => {
    const samples = [internet, { ...internet, estimated: true }];
    expect(receiptFor(samples)).toMatchObject({
      outboundBytes: 2048,
      outboundEstimated: true,
    });
    expect(totals(samples)).toEqual({ up: 2048, down: 0, estimate: true });
    expect(requests(samples)).toMatchObject([{ sent: 2048, estimated: true }]);
  });

  it("counts distinct samples once and keeps proxy estimates out of confirmed traffic", () => {
    const estimated = { ...proxy, estimated: true, received: 128 };
    const receipt = receiptFor([
      estimated,
      { ...estimated },
      { ...proxy, id: "two" },
      { ...proxy, id: "three" },
      internet,
      { ...internet },
    ]);
    expect(receipt).toMatchObject({
      outboundBytes: 1024,
      inboundBytes: 0,
      outboundEstimated: false,
      outboundTargets: ["example.org"],
      proxy: { sent: 3072, estimated: true },
    });
    expect(
      receiptFor([proxy, { ...internet, estimated: true }]).outboundEstimated,
    ).toBe(true);
    expect(
      receiptFor([internet, { ...internet, at: internet.at + 1 }])
        .outboundBytes,
    ).toBe(2048);
    upsertMessageActionReceipts([receipt]);
    render(<ActionReceiptBar messageId="reply" />);
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("1.0 KB sent");
    expect(details).toHaveTextContent("About 3.0 KB reached the local proxy");
    expect(details).not.toHaveTextContent("proxy.invalid");
  });

  it("preserves proxy uncertainty through expiry without carrying it to other rooms or runs", () => {
    upsertMessageActionReceipts([receiptFor([proxy]), receiptFor([])]);
    render(<ActionReceiptBar messageId="reply" />);
    const toggle = screen.getByRole("button", {
      name: "Show action receipt details",
    });
    expect(toggle).toHaveTextContent("Destination unknown");
    expect(toggle).toHaveAccessibleDescription("Destination unknown");
    fireEvent.click(toggle);
    const details = screen.getByTestId("action-receipt-details");
    expect(details).toHaveTextContent("1.0 KB reached the local proxy");
    expect(details).not.toHaveTextContent(
      /stayed on this device|off-device uploads|Nothing modified or sent/,
    );
    act(() =>
      upsertMessageActionReceipts([
        receiptFor([proxy, { ...proxy, id: "two" }]),
      ]),
    );
    expect(details).toHaveTextContent("2.0 KB reached the local proxy");
    for (const scope of [{ roomId: "other" }, { runId: "other" }]) {
      act(() =>
        upsertMessageActionReceipts([
          receiptFor([proxy, internet]),
          { ...receiptFor([local]), ...scope },
        ]),
      );
      expect(toggle).toHaveTextContent("Outbound 0 B");
      expect(details).not.toHaveTextContent("local proxy");
    }
  });
});

describe("Action Receipt visibility preference & egress predicate", () => {
  it("persists non-default visibility modes, prunes default always, and ignores corrupt values", () => {
    expect(readActionReceiptVisibility()).toBe("always");
    expect(
      localStorage.getItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY),
    ).toBeNull();

    writeActionReceiptVisibility("egress_only");
    expect(readActionReceiptVisibility()).toBe("egress_only");
    expect(localStorage.getItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY)).toBe(
      "egress_only",
    );

    writeActionReceiptVisibility("hidden");
    expect(readActionReceiptVisibility()).toBe("hidden");
    expect(localStorage.getItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY)).toBe(
      "hidden",
    );

    writeActionReceiptVisibility("always");
    expect(readActionReceiptVisibility()).toBe("always");
    expect(
      localStorage.getItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY),
    ).toBeNull();

    localStorage.setItem(ACTION_RECEIPT_VISIBILITY_STORAGE_KEY, "invalid-mode");
    expect(readActionReceiptVisibility()).toBe("always");
  });

  it("classifies off-device egress accurately for egress_only and hidden modes", () => {
    const localZero = makeLocalReceipt("msg_zero");
    const unobservedLocal: MessageActionReceipt = {
      ...localZero,
      messageId: "msg_null",
      outboundBytes: null,
      writeItems: [{ count: 1, kind: "messages", samples: ["exec_command"] }],
    };
    const offDeviceBytes: MessageActionReceipt = {
      ...localZero,
      messageId: "msg_bytes",
      outboundBytes: 256,
    };
    const connectorWriteOnly: MessageActionReceipt = {
      ...localZero,
      externalAppActions: [
        { appKey: "gmail", appName: "Gmail", count: 1, samples: ["Send mail"] },
      ],
      messageId: "msg_conn",
      outboundBytes: null,
    };

    expect(hasActionReceiptOffDeviceEgress(localZero)).toBe(false);
    expect(hasActionReceiptOffDeviceEgress(unobservedLocal)).toBe(false);
    expect(hasActionReceiptOffDeviceEgress(offDeviceBytes)).toBe(true);
    expect(hasActionReceiptOffDeviceEgress(connectorWriteOnly)).toBe(true);

    expect(shouldShowActionReceipt(localZero, "always")).toBe(true);
    expect(shouldShowActionReceipt(localZero, "egress_only")).toBe(false);
    expect(shouldShowActionReceipt(unobservedLocal, "egress_only")).toBe(false);
    expect(shouldShowActionReceipt(offDeviceBytes, "egress_only")).toBe(true);
    expect(shouldShowActionReceipt(connectorWriteOnly, "egress_only")).toBe(
      true,
    );
    expect(shouldShowActionReceipt(offDeviceBytes, "hidden")).toBe(false);
  });

  it("synchronizes visibility across tabs via storage events", () => {
    upsertMessageActionReceipts([
      makeLocalReceipt("msg_tab_local"),
      makeOffDeviceReceipt("msg_tab_egress"),
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_tab_local" tenantId="tenant_1" />
        <ActionReceiptBar messageId="msg_tab_egress" tenantId="tenant_1" />
      </MemoryRouter>,
    );

    expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(2);

    act(() => {
      localStorage.setItem(
        ACTION_RECEIPT_VISIBILITY_STORAGE_KEY,
        "egress_only",
      );
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: ACTION_RECEIPT_VISIBILITY_STORAGE_KEY,
          newValue: "egress_only",
        }),
      );
    });

    expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(1);
    expect(screen.getByTestId("agent-action-receipt")).toHaveAttribute(
      "data-egress-tone",
      "off-device",
    );
  });
});

describe("ActionReceiptBar UI & synchronized visibility controls", () => {
  it("renders a compact 1-line summary with quiet local vs emphasized off-device tones and expands into a 4-row breakdown", () => {
    upsertMessageActionReceipts([
      makeLocalReceipt("msg_ui_local"),
      makeOffDeviceReceipt("msg_ui_egress"),
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_ui_local" tenantId="tenant_1" />
        <ActionReceiptBar messageId="msg_ui_egress" tenantId="tenant_1" />
      </MemoryRouter>,
    );

    const receipts = screen.getAllByTestId("agent-action-receipt");
    expect(receipts[0]).toHaveAttribute("data-egress-tone", "local");
    expect(receipts[1]).toHaveAttribute("data-egress-tone", "off-device");

    const localToggle = within(receipts[0]!).getByTestId(
      "action-receipt-toggle",
    );
    expect(localToggle.innerHTML).not.toContain("text-app-success");
    expect(localToggle).toHaveTextContent(
      "Read 2 files · Read-only·Outbound 0 B",
    );

    const egressToggle = within(receipts[1]!).getByTestId(
      "action-receipt-toggle",
    );
    expect(egressToggle).toHaveAttribute("aria-expanded", "false");
    expect(egressToggle).toHaveTextContent(
      "Read 1 web search · Wrote/Sent Gmail·Outbound 1.2 KB",
    );
    expect(
      screen.queryByTestId("action-receipt-details"),
    ).not.toBeInTheDocument();

    fireEvent.click(egressToggle);
    expect(egressToggle).toHaveAttribute("aria-expanded", "true");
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

    fireEvent.click(egressToggle);
    expect(egressToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("action-receipt-details"),
    ).not.toBeInTheDocument();
  });

  it("switches to egress_only from collapsed quick menu, shows Undo toast with recovery hint, and restores on Undo", () => {
    upsertMessageActionReceipts([
      makeLocalReceipt("msg_quick_local"),
      makeOffDeviceReceipt("msg_quick_egress"),
    ]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_quick_local" tenantId="tenant_1" />
        <ActionReceiptBar messageId="msg_quick_egress" tenantId="tenant_1" />
        <ToastViewport />
      </MemoryRouter>,
    );

    const quickTriggers = screen.getAllByRole("button", {
      name: "Action receipt display options",
    });
    fireEvent.click(quickTriggers[0]!);
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /Off-device only/ }),
    );

    expect(readActionReceiptVisibility()).toBe("egress_only");
    expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(1);
    expect(
      screen.getByText(/Settings → System → Network activity/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(readActionReceiptVisibility()).toBe("always");
    expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(2);
  });

  it("hides receipts from expanded card footer and restores via Undo toast", () => {
    upsertMessageActionReceipts([makeOffDeviceReceipt("msg_footer_egress")]);

    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg_footer_egress" tenantId="tenant_1" />
        <ToastViewport />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    fireEvent.click(screen.getByRole("button", { name: /Display: Always/ }));
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: /Hide action receipts/ }),
    );

    expect(readActionReceiptVisibility()).toBe("hidden");
    expect(
      screen.queryByTestId("agent-action-receipt"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Action receipts hidden in chat/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(readActionReceiptVisibility()).toBe("always");
    expect(screen.getByTestId("agent-action-receipt")).toBeVisible();
  });

  it("synchronizes immediately across ComposerNetwork popover, NetworkActivityPanel settings, and AgentMessageActionReceiptSlot", async () => {
    upsertMessageActionReceipts([
      makeLocalReceipt("msg_sync_local"),
      makeOffDeviceReceipt("msg_sync_egress"),
    ]);
    const client = mockTeamHubClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentMessageActionReceiptSlot
            messageId="msg_sync_local"
            tenantId="tenant_1"
          />
          <AgentMessageActionReceiptSlot
            messageId="msg_sync_egress"
            tenantId="tenant_1"
          />
          <ComposerNetwork
            client={client}
            localInference={true}
            model="Qwen3"
            room="room_1"
            tenantId="tenant_1"
          />
          <NetworkActivityPanel client={client} tenantId="tenant_1" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(2),
    );

    // Toggle to Hidden from Composer Network popover (`popover="auto"` stays
    // hidden in jsdom because jsdom lacks the Popover API).
    const composerSection = screen.getByTestId(
      "composer-action-receipt-visibility",
    );
    fireEvent.click(
      within(composerSection).getByRole("radio", {
        hidden: true,
        name: "Hidden",
      }),
    );
    expect(readActionReceiptVisibility()).toBe("hidden");
    expect(
      screen.queryByTestId("agent-action-receipt"),
    ).not.toBeInTheDocument();

    // Settings panel radio reflects Hidden immediately; keyboard ArrowLeft switches back to Off-device only
    const settingsSection = screen.getByTestId(
      "network-action-receipt-settings",
    );
    const settingsHidden = within(settingsSection).getByRole("radio", {
      name: "Hidden",
    });
    expect(settingsHidden).toHaveAttribute("aria-checked", "true");

    fireEvent.keyDown(settingsHidden, { key: "ArrowLeft" });
    expect(readActionReceiptVisibility()).toBe("egress_only");
    expect(
      within(composerSection).getByRole("radio", {
        hidden: true,
        name: "Off-device",
      }),
    ).toHaveAttribute("aria-checked", "true");
    await waitFor(() =>
      expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(1),
    );

    // Recover back to Always from Settings -> System -> Network activity
    fireEvent.click(
      within(settingsSection).getByRole("radio", { name: "Always show" }),
    );
    expect(readActionReceiptVisibility()).toBe("always");
    await waitFor(() =>
      expect(screen.getAllByTestId("agent-action-receipt")).toHaveLength(2),
    );
  });

  it("renders beginner-friendly zh-CN receipt, controls, and Undo toast copy", async () => {
    await setLanguage("zh-CN");
    upsertMessageActionReceipts([makeLocalReceipt("msg_zh_1")]);
    const client = mockTeamHubClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ActionReceiptBar messageId="msg_zh_1" tenantId="tenant_1" />
          <ComposerNetwork
            client={client}
            localInference={true}
            room="room_1"
            tenantId="tenant_1"
          />
          <NetworkActivityPanel client={client} tenantId="tenant_1" />
          <ToastViewport />
        </MemoryRouter>
      </QueryClientProvider>,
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

    const settingsSection = screen.getByTestId(
      "network-action-receipt-settings",
    );
    expect(
      within(settingsSection).getByText(zhCN.actionReceipt.visibilityTitle),
    ).toBeVisible();
    expect(
      within(settingsSection).getByText(
        zhCN.actionReceipt.visibilityDescription,
      ),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: zhCN.actionReceipt.visibilityMenuAria,
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", {
        name: new RegExp(zhCN.actionReceipt.visibilityEgressOnly),
      }),
    );

    expect(screen.getByText(zhCN.actionReceipt.toastEgressOnly)).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.actionReceipt.toastUndo }),
    ).toBeVisible();
  });
});
