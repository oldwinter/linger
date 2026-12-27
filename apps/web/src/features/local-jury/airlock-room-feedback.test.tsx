import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import type {
  AirlockAuditEvent,
  PendingAirlockDecision,
  PrivacyRouterClient,
} from "@/features/privacy-router/api";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";

import {
  AgentMessageAirlockReceiptBadge,
  BackendAirlockEventsList,
  ComposerHighRiskSendGuard,
  RoomAirlockDecisionBanner,
} from "./airlock-room-feedback";
import { previewAirlockRedaction } from "./redaction-preview";
import { useRoomAirlockReceiptAttribution } from "./use-room-airlock-receipts";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockRunReceipt,
} from "./volatile-airlock-store";

function wrap(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>;
}

function makeAgentMessage(id: string): TeamHubMessage {
  return {
    id,
    room_id: "room_1",
    room_seq: 10,
    tenant_id: "tenant_1",
    created_at: "2026-12-09T12:00:00Z",
    message_kind: "conversation",
    author: {
      id: "agent_1",
      tenant_id: "tenant_1",
      kind: "agent",
      display_name: "Codex",
    },
    raw_message: "Done.",
    segments: [],
    attachments: [],
  };
}

afterEach(() => {
  purgeVolatileAirlockMessages();
  resetLanguageForTest();
});

describe("Airlock room feedback & receipts", () => {
  it("renders a quiet agent reply receipt badge and expands secret-free category details", () => {
    const { container, rerender } = render(
      <AgentMessageAirlockReceiptBadge messageId="msg_agent_1" />,
    );
    expect(container.firstChild).toBeNull();

    recordVolatileAirlockRunReceipt({
      messageId: "msg_agent_1",
      roomId: "room_1",
      totalMasked: 3,
      totalRehydrated: 2,
      requestCount: 2,
      entityCounts: { API_KEY: 2, INTERNAL_IP: 1 },
    });

    rerender(<AgentMessageAirlockReceiptBadge messageId="msg_agent_1" />);

    const toggle = screen.getByRole("button", {
      name: /Toggle local proxy protection details/i,
    });
    expect(toggle).toHaveTextContent(
      /Protected 3 items before cloud send & restored locally/i,
    );
    expect(screen.queryByText(/API Keys ×2/i)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByText(/API Keys ×2/i)).toBeInTheDocument();
    expect(screen.getByText(/Internal IPs ×1/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Verified by local proxy \(2 requests\)/i),
    ).toBeInTheDocument();
  });

  it("attributes new backend proxy events to newly arrived agent replies without tagging historical messages", () => {
    function Harness({
      agentWorking,
      messages,
      recentEvents,
      roomId = "room_1",
    }: {
      readonly agentWorking: boolean;
      readonly messages: readonly TeamHubMessage[];
      readonly recentEvents: readonly AirlockAuditEvent[] | undefined;
      readonly roomId?: string;
    }) {
      useRoomAirlockReceiptAttribution({
        agentWorking,
        orderedMessages: messages,
        recentEvents,
        roomId,
      });
      return (
        <div>
          {messages.map((msg) => (
            <AgentMessageAirlockReceiptBadge key={msg.id} messageId={msg.id} />
          ))}
        </div>
      );
    }

    const oldMessage = makeAgentMessage("msg_old");
    const historicalEvent: AirlockAuditEvent = {
      id: "ev_hist_1",
      timestamp: "2026-12-09T11:50:00Z",
      action: "pseudonymize",
      endpoint: "/v1/messages",
      total_masked: 4,
      rehydrated_count: 4,
      entity_counts: { EMAIL: 4 },
    };

    const { rerender } = render(
      <Harness
        agentWorking={false}
        messages={[oldMessage]}
        recentEvents={[historicalEvent]}
      />,
    );
    expect(
      screen.queryByRole("button", {
        name: /Toggle local proxy protection details/i,
      }),
    ).not.toBeInTheDocument();

    // New backend masking event arrives while agent is running (e.g. tool read .env).
    const toolEvent: AirlockAuditEvent = {
      id: "ev_new_1",
      timestamp: "2026-12-09T12:01:00Z",
      action: "pseudonymize",
      endpoint: "/v1/messages",
      total_masked: 2,
      rehydrated_count: 1,
      entity_counts: { API_KEY: 1, INTERNAL_IP: 1 },
    };
    rerender(
      <Harness
        agentWorking
        messages={[oldMessage]}
        recentEvents={[toolEvent, historicalEvent]}
      />,
    );
    expect(
      screen.queryByRole("button", {
        name: /Toggle local proxy protection details/i,
      }),
    ).not.toBeInTheDocument();

    // Agent reply arrives -> buffered backend receipt attaches immediately.
    const newReply = makeAgentMessage("msg_new_reply");
    rerender(
      <Harness
        agentWorking={false}
        messages={[oldMessage, newReply]}
        recentEvents={[toolEvent, historicalEvent]}
      />,
    );

    const toggle = screen.getByRole("button", {
      name: /Toggle local proxy protection details/i,
    });
    expect(toggle).toHaveTextContent(
      /Protected 2 items before cloud send & restored locally/i,
    );
  });

  it("renders ComposerHighRiskSendGuard with mask-and-send, edit, and send-original actions", () => {
    const pem =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY-----";
    const preview = previewAirlockRedaction(`Please check:\n${pem}`, {
      policyMode: "standard",
      blockCategories: ["PRIVATE_KEY"],
    });
    const onMaskAndSend = vi.fn();
    const onEditDraft = vi.fn();
    const onSendOriginal = vi.fn();

    render(
      <ComposerHighRiskSendGuard
        channel={{ kind: "protected", via: "byok" }}
        onEditDraft={onEditDraft}
        onMaskAndSend={onMaskAndSend}
        onSendOriginal={onSendOriginal}
        preview={preview}
      />,
    );

    expect(
      screen.getByText(/Paused before sending · 1 high-risk item detected/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Private Keys ×1/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Mask & send/i }));
    expect(onMaskAndSend).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Back to edit/i }));
    expect(onEditDraft).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: /Send original anyway/i }),
    );
    expect(onSendOriginal).toHaveBeenCalledTimes(1);
  });

  it("handles in-flight seamless resume vs verified timed-out auto-resume in RoomAirlockDecisionBanner", async () => {
    const submitDecision = vi
      .fn()
      .mockResolvedValueOnce({
        decision_id: "dec_live_1",
        choice: "pseudonymize_and_send",
        in_flight: true,
        room_id: "room_1",
        run_id: "run_live_1",
        session_id: "sess_1",
        origin_verified: true,
        auto_resume_allowed: false,
        auto_resume_reason: "in_flight_resumed_directly",
      })
      .mockResolvedValueOnce({
        decision_id: "dec_late_2",
        choice: "pseudonymize_and_send",
        in_flight: false,
        room_id: "room_1",
        run_id: "run_late_2",
        session_id: "sess_1",
        origin_verified: true,
        auto_resume_allowed: true,
        auto_resume_reason: "verified_origin",
      });
    const onAutoResume = vi.fn().mockResolvedValue({ resumed: true });
    const client: PrivacyRouterClient = {
      getOverview: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision,
      setReferenceModel: vi.fn(),
    };

    const inFlightDecision: PendingAirlockDecision = {
      decision_id: "dec_live_1",
      session_id: "sess_1",
      room_id: "room_1",
      run_id: "run_live_1",
      origin_verified: true,
      endpoint: "/v1/messages",
      reason: "blocked_category:PRIVATE_KEY",
      entity_counts: { PRIVATE_KEY: 1 },
      choices: ["pseudonymize_and_send", "fallback_local", "abort"],
      in_flight: true,
      created_at: "2026-12-09T12:00:00Z",
    };
    const timedOutDecision: PendingAirlockDecision = {
      decision_id: "dec_late_2",
      session_id: "sess_1",
      room_id: "room_1",
      run_id: "run_late_2",
      origin_verified: true,
      endpoint: "/v1/messages",
      reason: "blocked_category:PRIVATE_KEY",
      entity_counts: { PRIVATE_KEY: 1 },
      choices: ["pseudonymize_and_send", "fallback_local", "abort"],
      in_flight: false,
      created_at: "2026-12-09T12:01:00Z",
    };

    const { rerender } = render(
      wrap(
        <RoomAirlockDecisionBanner
          client={client}
          computerId="comp_1"
          currentRoomId="room_1"
          decisions={[inFlightDecision]}
          onAutoResume={onAutoResume}
          tenantId="tenant_1"
        />,
      ),
    );

    expect(
      screen.getByText(/Cloud request paused for confirmation/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Live · waiting/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Mask & continue/i }));
    await waitFor(() =>
      expect(submitDecision).toHaveBeenCalledWith(
        "dec_live_1",
        "pseudonymize_and_send",
      ),
    );
    // In-flight approval unblocks the held request directly without sending a follow-up turn.
    expect(onAutoResume).not.toHaveBeenCalled();

    rerender(
      wrap(
        <RoomAirlockDecisionBanner
          client={client}
          computerId="comp_1"
          currentRoomId="room_1"
          decisions={[timedOutDecision]}
          onAutoResume={onAutoResume}
          tenantId="tenant_1"
        />,
      ),
    );

    expect(
      screen.getByText(/High-risk cloud request blocked/i),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Mask & auto-resume/i }),
    );
    await waitFor(() =>
      expect(submitDecision).toHaveBeenCalledWith(
        "dec_late_2",
        "pseudonymize_and_send",
      ),
    );
    await waitFor(() =>
      expect(onAutoResume).toHaveBeenCalledWith(
        timedOutDecision,
        expect.objectContaining({
          decision_id: "dec_late_2",
          room_id: "room_1",
          run_id: "run_late_2",
          auto_resume_allowed: true,
        }),
      ),
    );
  });

  it("renders verified backend proxy events list without exposing secrets", () => {
    render(
      <BackendAirlockEventsList
        events={[
          {
            id: "ev_1",
            timestamp: "2026-12-09T12:05:12Z",
            action: "pseudonymize",
            endpoint: "/v1/messages",
            total_masked: 2,
            rehydrated_count: 1,
            entity_counts: { API_KEY: 1, PHONE: 1 },
          },
          {
            id: "ev_2",
            timestamp: "2026-12-09T12:04:00Z",
            action: "block",
            endpoint: "/v1/messages",
            total_masked: 1,
            rehydrated_count: 0,
            entity_counts: { PRIVATE_KEY: 1 },
            blocked_reason: "blocked_category:PRIVATE_KEY",
          },
        ]}
      />,
    );

    expect(
      screen.getByText(/Verified local proxy activity/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Hidden 2 items/i)).toBeInTheDocument();
    expect(screen.getByText(/Restored 1/i)).toBeInTheDocument();
    expect(screen.getByText(/Paused for confirmation/i)).toBeInTheDocument();
    expect(screen.getByText(/API Keys ×1/i)).toBeInTheDocument();
  });

  it("formats BackendAirlockEventsList timestamps across same-day, prior-day, prior-year, and invalid inputs in en and zh-CN (#2171)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-26T08:30:00.000Z"));
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const dtfSpy = vi
      .spyOn(Intl, "DateTimeFormat")
      .mockImplementation(function MockDateTimeFormat(locales, options) {
        return new OriginalDateTimeFormat(locales, {
          timeZone: "Asia/Shanghai",
          ...options,
        });
      });
    try {
      const events: AirlockAuditEvent[] = [
        {
          id: "ev_same",
          timestamp: "2026-12-26T06:15:09.000Z",
          action: "pseudonymize",
          endpoint: "/v1/messages",
          total_masked: 1,
          rehydrated_count: 1,
          entity_counts: { API_KEY: 1 },
        },
        {
          id: "ev_prior_day",
          timestamp: "2026-12-20T06:15:09.000Z",
          action: "block",
          endpoint: "/v1/messages",
          total_masked: 1,
          rehydrated_count: 0,
          entity_counts: { PRIVATE_KEY: 1 },
        },
        {
          id: "ev_prior_year",
          timestamp: "2025-11-15T06:15:09.000Z",
          action: "pseudonymize",
          endpoint: "/v1/messages",
          total_masked: 1,
          rehydrated_count: 0,
          entity_counts: { EMAIL: 1 },
        },
        {
          id: "ev_invalid",
          timestamp: "2026-02-30T01:02:03Z",
          action: "pseudonymize",
          endpoint: "/v1/messages",
          total_masked: 1,
          rehydrated_count: 0,
          entity_counts: { PHONE: 1 },
        },
      ];

      const { container, rerender } = render(
        <BackendAirlockEventsList events={events} />,
      );

      const getTime = (id: string) =>
        container
          .querySelector(`[data-privacy-backend-event-id="${id}"] time`)
          ?.textContent?.trim() ?? null;

      expect(getTime("ev_same")).toBe("14:15:09");
      expect(getTime("ev_prior_day")).toBe("Dec 20, 14:15:09");
      expect(getTime("ev_prior_year")).toBe("Nov 15, 2025, 14:15:09");
      expect(getTime("ev_invalid")).toBeNull();

      await setLanguage("zh-CN");
      rerender(<BackendAirlockEventsList events={events} />);

      expect(getTime("ev_same")).toBe("14:15:09");
      expect(getTime("ev_prior_day")).toBe("12\u670820\u65e5 14:15:09");
      expect(getTime("ev_prior_year")).toBe(
        "2025\u5e7411\u670815\u65e5 14:15:09",
      );
      expect(getTime("ev_invalid")).toBeNull();
    } finally {
      vi.useRealTimers();
      dtfSpy.mockRestore();
    }
  });

  it("deduplicates same-tick double clicks and shows an error toast without unhandled rejection on 500 (#1455)", async () => {
    clearToasts();
    let resolveFirst!: (value: {
      readonly decision_id: string;
      readonly choice: "pseudonymize_and_send";
      readonly in_flight: boolean;
      readonly room_id: string;
      readonly run_id: string;
      readonly session_id: string;
      readonly origin_verified: boolean;
      readonly auto_resume_allowed: boolean;
      readonly auto_resume_reason: "verified_origin";
    }) => void;
    const submitDecision = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const onAutoResume = vi.fn().mockResolvedValue({ resumed: true });
    const client: PrivacyRouterClient = {
      getOverview: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision,
      setReferenceModel: vi.fn(),
    };
    const decision: PendingAirlockDecision = {
      decision_id: "dec_double_1",
      session_id: "sess_1",
      room_id: "room_1",
      run_id: "run_double_1",
      origin_verified: true,
      endpoint: "/v1/messages",
      reason: "blocked_category:PRIVATE_KEY",
      entity_counts: { PRIVATE_KEY: 1 },
      choices: ["pseudonymize_and_send", "fallback_local", "abort"],
      in_flight: false,
      created_at: "2026-12-09T12:01:00Z",
    };

    render(
      wrap(
        <RoomAirlockDecisionBanner
          client={client}
          computerId="comp_1"
          currentRoomId="room_1"
          decisions={[decision]}
          onAutoResume={onAutoResume}
          tenantId="tenant_1"
        />,
      ),
    );

    const approveBtn = screen.getByRole("button", {
      name: /Mask & auto-resume/i,
    });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    await waitFor(() => expect(submitDecision).toHaveBeenCalledTimes(1));

    resolveFirst({
      decision_id: "dec_double_1",
      choice: "pseudonymize_and_send",
      in_flight: false,
      room_id: "room_1",
      run_id: "run_double_1",
      session_id: "sess_1",
      origin_verified: true,
      auto_resume_allowed: true,
      auto_resume_reason: "verified_origin",
    });
    await waitFor(() => expect(onAutoResume).toHaveBeenCalledTimes(1));

    clearToasts();
    submitDecision.mockRejectedValueOnce(
      new Error("Local Airlock daemon unavailable"),
    );
    fireEvent.click(approveBtn);
    await waitFor(() =>
      expect(getToastsSnapshot()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: "Local Airlock daemon unavailable",
            tone: "danger",
          }),
        ]),
      ),
    );
    clearToasts();
  });
});
