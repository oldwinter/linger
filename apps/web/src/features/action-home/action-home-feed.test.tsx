import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  formatLocale,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  BriefingActionHomeBar,
  LiveCenterActionHomeStrip,
  SimpleChatActionStrip,
  SimpleHomeActionDesk,
} from "./action-home-hosts";
import { ActionHomeMuteSettingsSection } from "./action-home-mute-settings";
import { clearAllActionHomeLocalState } from "./action-home-mute-store";
import type { ActionHomeItem, ActionHomeMuteRule } from "./types";

function sampleItems(): ActionHomeItem[] {
  return [
    {
      can_mute: false,
      category: "decision_email",
      context_label: "Another Me",
      created_at: "2026-12-15T09:10:00Z",
      decision: {
        can_quick_approve: true,
        decision_id: "dec_email_1",
        expected_version: 2,
        kind: "connector_write",
        message_id: "msg_email_1",
        room_id: "room_another_me",
        room_name: "Another Me",
      },
      fact: "Send Q4 follow-up email draft to Sarah",
      id: "decision:dec_email_1",
      priority: "urgent",
      secondary_verb_kind: "review",
      source: "needs_you",
      verb_kind: "send_draft",
    },
    {
      can_mute: true,
      category: "code_health",
      context_label: "Another Me",
      created_at: "2026-12-15T09:05:00Z",
      fact: "Organize three scattered meeting notes into one summary",
      id: "look_around:sug_1",
      look_around: {
        agent_actor_id: "actor_agent_1",
        agent_display_name: "Another Me",
        category: "code_health",
        suggestion_id: "sug_1",
      },
      mute_key: "look_around.code_health",
      mute_label: "Cleanup tips",
      priority: "normal",
      source: "look_around",
      verb_kind: "organize",
    },
    {
      can_mute: true,
      category: "connector_expired",
      connector: {
        account_label: "alex@example.com",
        connection_id: "conn_gmail_1",
        display_name: "Gmail",
        provider: "gmail",
        revision: 3,
        status: "expired",
        supports_reauthorization: true,
      },
      context_label: "Gmail",
      created_at: "2026-12-15T09:00:00Z",
      fact: "Gmail (alex@example.com)",
      id: "connector:conn_gmail_1",
      mute_key: "connector_alert.gmail",
      mute_label: "Gmail",
      priority: "high",
      source: "connector_alert",
      verb_kind: "reconnect",
    },
    {
      can_mute: true,
      category: "tracking_todo",
      created_at: "2026-12-15T08:50:00Z",
      due_at: "2026-12-15T11:00:00Z",
      fact: "Confirm invoice receipt with vendor",
      id: "tracking:trk_1",
      mute_key: "due_followup.tracking_todo",
      mute_label: "Due reminders",
      overdue: false,
      priority: "normal",
      secondary_verb_kind: "update_schedule",
      source: "due_followup",
      tracking_item: {
        due_at: "2026-12-15T11:00:00Z",
        kind: "todo",
        revision: 2,
        tracking_item_id: "trk_1",
      },
      verb_kind: "archive_done",
    },
  ];
}

function createHarness(
  initialItems: ActionHomeItem[],
  initialMutes: ActionHomeMuteRule[] = [],
) {
  let currentItems = [...initialItems];
  let currentMutes = [...initialMutes];
  const calls: string[] = [];

  const runtime = createTestTeamHubRuntime();
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
      counts: {
        connector_alert: currentItems.filter(
          (item) => item.source === "connector_alert",
        ).length,
        due_followup: currentItems.filter(
          (item) => item.source === "due_followup",
        ).length,
        look_around: currentItems.filter(
          (item) => item.source === "look_around",
        ).length,
        muted: currentMutes.length,
        needs_you: currentItems.filter((item) => item.source === "needs_you")
          .length,
        total: currentItems.length,
      },
      generated_at: "2026-12-15T09:15:00Z",
      items: currentItems,
      muted_rules: currentMutes,
    }))
    .on("GET", "/v0/tenants/{tenantId}/action-home/mutes", () => ({
      items: currentMutes,
    }))
    .on("POST", "/v0/tenants/{tenantId}/action-home/mutes", ({ body }) => {
      const payload = (body ?? {}) as {
        category?: string;
        label?: string;
        rule_key?: string;
        source?: ActionHomeMuteRule["source"];
      };
      calls.push(`mute:${payload.rule_key}`);
      const rule: ActionHomeMuteRule = {
        category: payload.category ?? "general",
        label: payload.label ?? "Proactive suggestions",
        muted_at: "2026-12-15T09:20:00Z",
        rule_key: payload.rule_key ?? "look_around.general",
        source: payload.source ?? "look_around",
      };
      currentMutes = [
        rule,
        ...currentMutes.filter(
          (existing) => existing.rule_key !== rule.rule_key,
        ),
      ];
      currentItems = currentItems.filter(
        (item) => !(item.can_mute && item.mute_key === rule.rule_key),
      );
      return { items: currentMutes, rule };
    })
    .on(
      "DELETE",
      "/v0/tenants/{tenantId}/action-home/mutes/{ruleKey}",
      ({ params }) => {
        calls.push(`unmute:${params.ruleKey}`);
        currentMutes = currentMutes.filter(
          (rule) => rule.rule_key !== params.ruleKey,
        );
        return { items: currentMutes };
      },
    )
    .on("POST", "/v0/decisions/{decisionId}", ({ body, params }) => {
      const payload = (body ?? {}) as {
        decision?: "approve" | "deny";
        expected_version?: number;
      };
      calls.push(`decide:${params.decisionId}:${payload.decision}`);
      currentItems = currentItems.filter(
        (item) => item.decision?.decision_id !== params.decisionId,
      );
      return {
        author: {
          display_name: "Another Me",
          id: "actor_agent_1",
          kind: "agent" as const,
          tenant_id: "tenant_1",
        },
        card: {
          answer: { decision: payload.decision ?? "approve" },
          card_type: "personal_notice" as const,
          decision_id: params.decisionId,
          decision_owner: {
            display_name: "Alex",
            id: "actor_human_1",
            kind: "human" as const,
          },
          intent: "decision_requested" as const,
          kind: "connector_write" as const,
          requester: {
            display_name: "Another Me",
            id: "actor_agent_1",
            kind: "agent" as const,
          },
          status:
            payload.decision === "deny"
              ? ("denied" as const)
              : ("approved" as const),
          title: "Send Q4 follow-up email draft to Sarah",
          version: (payload.expected_version ?? 2) + 1,
        },
        created_at: "2026-12-15T09:10:00Z",
        id: "msg_email_1",
        raw_message: "Send Q4 follow-up email draft to Sarah",
        room_id: "room_another_me",
        room_seq: 12,
        tenant_id: "tenant_1",
      };
    })
    .on(
      "POST",
      "/v0/tenants/{tenantId}/agents/{agentId}/look-around/suggestions/{suggestionId}/promote",
      ({ params }) => {
        calls.push(`promote:${params.suggestionId}`);
        currentItems = currentItems.filter(
          (item) => item.look_around?.suggestion_id !== params.suggestionId,
        );
        return {
          suggestion: {
            agent_actor_id: params.agentId,
            category: "code_health" as const,
            created_at: "2026-12-15T09:05:00Z",
            dedupe_key: "sug_1",
            id: params.suggestionId,
            priority: "normal" as const,
            promoted_work_item_id: "wi_promoted_1",
            rationale: "Keeps notes tidy",
            status: "promoted" as const,
            summary: "Organize notes",
            tenant_id: params.tenantId,
            title: "Organize three scattered meeting notes into one summary",
            updated_at: "2026-12-15T09:20:00Z",
          },
          work_item_id: "wi_promoted_1",
          work_item_number: 42,
        };
      },
    )
    .on(
      "POST",
      "/v0/external-connections/{externalConnectionId}/reauthorizations",
      ({ params }) => {
        calls.push(`reauth:${params.externalConnectionId}`);
        return {
          account_id: "acc_1",
          auto_reminders: false,
          created_at: "2026-12-15T08:00:00Z",
          default_write_policy: "always_ask" as const,
          id: params.externalConnectionId,
          provider: "gmail",
          reauthorization_connect_expires_at: "2026-12-15T10:00:00Z",
          reauthorization_connect_url: "https://auth.example.com/reconnect",
          reauthorizing: true,
          revision: 4,
          status: "expired" as const,
          updated_at: "2026-12-15T09:20:00Z",
        };
      },
    )
    .on(
      "POST",
      "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
      ({ body, params }) => {
        const payload = (body ?? {}) as {
          action?: "complete" | "reopen" | "reschedule";
          due_at?: string;
          expected_revision?: number;
        };
        calls.push(`tracking:${params.trackingItemId}:${payload.action}`);
        if (payload.action === "complete") {
          currentItems = currentItems.filter(
            (item) =>
              item.tracking_item?.tracking_item_id !== params.trackingItemId,
          );
        } else if (payload.action === "reopen") {
          const original = sampleItems().find(
            (item) =>
              item.tracking_item?.tracking_item_id === params.trackingItemId,
          );
          if (
            original &&
            !currentItems.some((item) => item.id === original.id)
          ) {
            currentItems = [...currentItems, original];
          }
        }
        return {
          due_at: payload.due_at ?? "2026-12-15T11:00:00Z",
          revision: (payload.expected_revision ?? 2) + 1,
          status: payload.action === "complete" ? "done" : "open",
          tracking_item_id: params.trackingItemId,
        };
      },
    );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const renderWithProviders = (ui: React.ReactNode) =>
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>{ui}</MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

  return { calls, queryClient, renderWithProviders, runtime };
}

describe("Action Home feed, in-place verb actions, and mute learning", () => {
  beforeEach(() => {
    clearAllActionHomeLocalState();
  });

  afterEach(() => {
    resetLanguageForTest();
    vi.restoreAllMocks();
    clearAllActionHomeLocalState();
  });

  it("scrolls eight chat cards independently of both toggles and localizes system waits", async () => {
    await setLanguage("zh-CN");
    const iso = "2026-12-19T22:15:38Z";
    const reasons = [
      `Antigravity subscription quota resets at ${iso}`,
      "Interrupted by LingerX update, restart, or Computer reconnect (process_interrupted); waiting to resume automatically.",
      `Other Provider subscription quota resets at ${iso}`,
      "Waiting for a document",
      "Claude subscription quota resets at an unknown time",
    ];
    const items = Array.from(
      { length: 8 },
      (_, i): ActionHomeItem => ({
        can_mute: false,
        category: "waiting_work_item",
        created_at: "2026-12-15T09:10:00Z",
        fact: `Project — Task ${i} — ${reasons[i] ?? "Review"}`,
        id: `waiting:${i}`,
        priority: "high",
        source: "needs_you",
        verb_kind: "resume",
        work_item: { state: "waiting", version: 1, work_item_id: String(i) },
      }),
    );
    const harness = createHarness(items);
    harness.renderWithProviders(<SimpleChatActionStrip tenantId="tenant_1" />);
    const section = await screen.findByTestId("action-home-section");
    const list = await screen.findByTestId("action-home-card-list");
    const scroller = list.parentElement!;
    const toggle = screen.getByTestId("action-home-expand-toggle");
    expect(section).toHaveClass(
      "max-h-[38dvh]",
      "sm:max-h-[42dvh]",
      "shrink-0",
      "overflow-hidden",
    );
    expect(scroller).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");
    expect(scroller).not.toContainElement(
      screen.getByTestId("action-home-strip-toggle"),
    );
    expect(scroller).not.toContainElement(toggle);
    expect(list.children).toHaveLength(2);
    fireEvent.click(toggle);
    expect(list.children).toHaveLength(8);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const localTime = new Date(iso).toLocaleString(formatLocale("zh-CN"), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    for (const [index, provider] of [
      [0, "Antigravity"],
      [2, "Other Provider"],
    ] as const) {
      expect(list.children[index]).toHaveTextContent(
        zhCN.actionHome.factQuotaReset
          .replace("{title}", `Project — Task ${index}`)
          .replace("{provider}", provider)
          .replace("{time}", localTime),
      );
    }
    expect(list.children[1]).toHaveTextContent(
      zhCN.actionHome.factInterrupted.replace("{title}", "Project — Task 1"),
    );
    expect(list).not.toHaveTextContent(iso);
    expect(list).not.toHaveTextContent("process_interrupted");
    expect(list.children[3]).toHaveTextContent(items[3]!.fact);
    expect(list.children[4]).toHaveTextContent(items[4]!.fact);
    fireEvent.click(toggle);
    expect(list.children).toHaveLength(2);
  });

  it("renders all four sources with verb buttons and executes actions in place with undo", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const harness = createHarness(sampleItems());
    harness.renderWithProviders(<SimpleHomeActionDesk tenantId="tenant_1" />);

    expect(
      await screen.findByTestId("action-home-card-decision:dec_email_1"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("action-home-card-look_around:sug_1"),
    ).toBeNull();
    expect(
      screen.getByTestId("action-home-card-connector:conn_gmail_1"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("action-home-expand-toggle"));
    expect(
      screen.getByTestId("action-home-card-look_around:sug_1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("action-home-card-connector:conn_gmail_1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("action-home-card-tracking:trk_1"),
    ).toBeInTheDocument();

    // 1. Send draft (Needs You)
    fireEvent.click(
      screen.getByTestId("action-home-primary-decision:dec_email_1"),
    );
    await waitFor(() => {
      expect(harness.calls).toContain("decide:dec_email_1:approve");
    });
    expect(await screen.findByTestId("action-home-receipt")).toHaveTextContent(
      /Draft approved/i,
    );

    // 2. Tidy up (Look Around)
    fireEvent.click(
      screen.getByTestId("action-home-primary-look_around:sug_1"),
    );
    await waitFor(() => {
      expect(harness.calls).toContain("promote:sug_1");
    });

    // 3. Reconnect (Connector Alert)
    fireEvent.click(
      screen.getByTestId("action-home-primary-connector:conn_gmail_1"),
    );
    await waitFor(() => {
      expect(harness.calls).toContain("reauth:conn_gmail_1");
    });
    expect(openSpy).toHaveBeenCalledWith(
      "https://auth.example.com/reconnect",
      expect.any(String),
      expect.any(String),
    );

    // 4. Archive done (Due Follow-up) + 1-click Undo
    fireEvent.click(screen.getByTestId("action-home-primary-tracking:trk_1"));
    await waitFor(() => {
      expect(harness.calls).toContain("tracking:trk_1:complete");
    });
    const undoBtn = await screen.findByTestId("action-home-undo");
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(harness.calls).toContain("tracking:trk_1:reopen");
    });
    expect(
      await screen.findByTestId("action-home-card-tracking:trk_1"),
    ).toBeInTheDocument();
  });

  it("supports Ignore once with undo and persists Mute similar manageable in Settings", async () => {
    const harness = createHarness(sampleItems().slice(1, 3));
    harness.renderWithProviders(
      <>
        <BriefingActionHomeBar tenantId="tenant_1" />
        <ActionHomeMuteSettingsSection tenantId="tenant_1" />
      </>,
    );

    expect(
      await screen.findByTestId("action-home-card-look_around:sug_1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("action-home-card-connector:conn_gmail_1"),
    ).toBeInTheDocument();

    // Ignore connector card once -> hides immediately -> undo brings it back.
    fireEvent.click(
      screen.getByTestId("action-home-ignore-connector:conn_gmail_1"),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("action-home-card-connector:conn_gmail_1"),
      ).not.toBeInTheDocument();
    });
    fireEvent.click(await screen.findByTestId("action-home-undo"));
    expect(
      await screen.findByTestId("action-home-card-connector:conn_gmail_1"),
    ).toBeInTheDocument();

    // Mute similar on Look Around cleanup card -> persists and appears in Settings.
    fireEvent.click(screen.getByTestId("action-home-mute-look_around:sug_1"));
    await waitFor(() => {
      expect(harness.calls).toContain("mute:look_around.code_health");
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("action-home-card-look_around:sug_1"),
      ).not.toBeInTheDocument();
    });

    const muteRow = await screen.findByTestId(
      "action-home-mute-row-look_around.code_health",
    );
    expect(muteRow).toBeInTheDocument();

    // Unmute from Settings -> restores reminders.
    fireEvent.click(
      screen.getByTestId("action-home-unmute-look_around.code_health"),
    );
    await waitFor(() => {
      expect(harness.calls).toContain("unmute:look_around.code_health");
    });
    expect(
      await screen.findByTestId("action-home-mutes-empty"),
    ).toBeInTheDocument();
  });

  it("shows a serene calm empty state with zero noise when no actions are pending", async () => {
    const harness = createHarness([]);
    harness.renderWithProviders(
      <>
        <SimpleHomeActionDesk tenantId="tenant_1" />
        <BriefingActionHomeBar tenantId="tenant_1" />
        <LiveCenterActionHomeStrip tenantId="tenant_1" />
      </>,
    );

    expect(
      await screen.findByTestId("action-home-calm-empty"),
    ).toBeInTheDocument();
    expect(
      document.querySelector('[data-action-home-variant="home"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-action-home-variant="live-center"]'),
    ).toBeNull();
    expect(screen.getAllByText(/All clear for today/i)).toHaveLength(1);
  });

  it("keeps live-center quiet when empty (or muted-only / receipt-only) so it never renders a contradictory calm banner (#1716)", async () => {
    const mutedRule: ActionHomeMuteRule = {
      category: "code_health",
      label: "Cleanup tips",
      muted_at: "2026-12-15T09:00:00Z",
      rule_key: "look_around.code_health",
      source: "look_around",
    };
    const mutedHarness = createHarness([], [mutedRule]);
    const mutedView = mutedHarness.renderWithProviders(
      <LiveCenterActionHomeStrip tenantId="tenant_1" />,
    );

    expect(
      await screen.findByTestId("action-home-manage-mutes"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("action-home-section")).toBeNull();
    expect(screen.queryByTestId("action-home-calm-empty")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();
    expect(
      document.querySelector('[data-action-home-state="calm"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-action-home-state="muted"]'),
    ).toBeInTheDocument();
    mutedView.unmount();

    const singleItemHarness = createHarness([sampleItems()[3]!]);
    singleItemHarness.renderWithProviders(
      <LiveCenterActionHomeStrip tenantId="tenant_1" />,
    );
    fireEvent.click(
      await screen.findByTestId("action-home-primary-tracking:trk_1"),
    );
    expect(await screen.findByTestId("action-home-receipt")).toBeVisible();
    expect(screen.queryByTestId("action-home-calm-empty")).toBeNull();
    expect(screen.queryByText(/All clear for today/i)).toBeNull();
    expect(
      document.querySelector('[data-action-home-state="calm"]'),
    ).toBeNull();
  });

  it("renders cards with unknown forward source enum and null mute items without crashing (#1520)", async () => {
    const unknownSourceItem: ActionHomeItem = {
      can_mute: false,
      category: "calendar_conflict",
      created_at: "2026-12-15T09:00:00Z",
      fact: "Two meetings overlap at 14:00",
      id: "future:cal_1",
      priority: "normal",
      source: "calendar_conflict_v2" as ActionHomeItem["source"],
      verb_kind: "review",
    };
    const harness = createHarness([unknownSourceItem]);
    harness.renderWithProviders(<SimpleHomeActionDesk tenantId="tenant_1" />);

    fireEvent.click(await screen.findByTestId("action-home-expand-toggle"));
    expect(
      await screen.findByTestId("action-home-card-future:cal_1"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Two meetings overlap at 14:00"),
    ).toBeInTheDocument();
  });

  it("handles unmute 500 with error rollback, guards invalid muted_at, locks double-click restore, and collapses chat-strip on <640px (#1530)", async () => {
    const runtime = createTestTeamHubRuntime();
    let deleteCalls = 0;
    const deleteGate: { resolve?: () => void } = {};
    const badDateRule: ActionHomeMuteRule = {
      category: "code_health",
      label: "Cleanup tips",
      muted_at: "not-a-valid-date",
      rule_key: "look_around.code_health",
      source: "look_around",
    };
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home/mutes", () => ({
        items: [badDateRule],
      }))
      .on(
        "DELETE",
        "/v0/tenants/{tenantId}/action-home/mutes/{ruleKey}",
        async () => {
          deleteCalls += 1;
          await new Promise<void>((resolve) => {
            deleteGate.resolve = resolve;
          });
          return teamHubErrorResponse(500, "INTERNAL", "Server failed");
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ActionHomeMuteSettingsSection tenantId="tenant_500" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const row = await screen.findByTestId(
      "action-home-mute-row-look_around.code_health",
    );
    expect(row.textContent).not.toContain("Invalid Date");

    const restoreBtn = screen.getByTestId(
      "action-home-unmute-look_around.code_health",
    );
    fireEvent.click(restoreBtn);
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(deleteCalls).toBe(1));
    deleteGate.resolve?.();

    expect(await screen.findByTestId("action-home-mutes-error")).toBeVisible();
    // Rule must stay preserved after rollback on 500.
    expect(
      screen.getByTestId("action-home-mute-row-look_around.code_health"),
    ).toBeVisible();
    expect(deleteCalls).toBe(1);

    // Narrow mobile viewport (<640px) defaults SimpleChatActionStrip collapsed.
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
      writable: true,
    });
    try {
      const harness = createHarness(sampleItems());
      harness.renderWithProviders(
        <SimpleChatActionStrip tenantId="tenant_mobile" />,
      );
      const section = await screen.findByTestId("action-home-section");
      expect(section).toBeVisible();
      expect(
        screen.queryByTestId("action-home-card-decision:dec_email_1"),
      ).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: previousWidth,
        writable: true,
      });
    }
  });
});
