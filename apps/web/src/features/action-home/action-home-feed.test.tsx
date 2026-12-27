import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  formatLocale,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import uxA11yW2ZhCN from "@/i18n/locales/lingerx/ux-a11y-w2.zh-CN.json";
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

  return {
    calls,
    queryClient,
    renderWithProviders,
    runtime,
    setItems(items: ActionHomeItem[]) {
      currentItems = items;
    },
  };
}

function expectStaticTotal(count: number, label: string) {
  const section = within(screen.getByTestId("action-home-section"));
  const badge = section.getByTestId("action-home-count");
  expect(badge.textContent).toBe(String(count));
  expect(badge).toHaveAttribute("aria-hidden", "true");
  const text = section.getByText(label);
  expect(
    section.getByRole("heading", { level: 2 }).parentElement,
  ).toContainElement(text);
  expect(
    text.closest(
      '[aria-hidden="true"], [aria-live], [role="status"], [role="alert"]',
    ),
  ).toBeNull();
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

  it.each(["en", "zh-CN"] as const)(
    "reports the card total without promising one-click completion after refresh (%s, #2078)",
    async (language) => {
      await setLanguage(language);
      const items = sampleItems();
      const decision = items[0]!;
      const reviewOnly: ActionHomeItem = {
        ...decision,
        decision: { ...decision.decision!, can_quick_approve: false },
        secondary_verb_kind: undefined,
        verb_kind: "review",
      };
      const harness = createHarness([reviewOnly, ...items.slice(1)]);
      harness.renderWithProviders(
        <BriefingActionHomeBar tenantId="tenant_1" />,
      );

      const zh = language === "zh-CN";
      const oneItem = zh
        ? zhCN.workItems.itemCount.other.replace("{count}", "1")
        : "1 item";
      const badge = await screen.findByTestId("action-home-count");
      // Briefing Action Home defaults to a compact 1-line strip; expand to inspect cards.
      expect(screen.queryAllByRole("article")).toHaveLength(0);
      fireEvent.click(screen.getByTestId("action-home-strip-toggle"));
      expect(screen.getAllByRole("article")).toHaveLength(4);
      expect(
        screen.getByTestId(`action-home-primary-${decision.id}`),
      ).toHaveTextContent(zh ? zhCN.actionHome.verbReview : "Review details");
      expect(
        screen.queryByTestId(`action-home-secondary-${decision.id}`),
      ).toBeNull();
      expect(screen.getByRole("region")).not.toHaveTextContent(
        zh
          ? zhCN.actionHome.sectionSubtitle.replace("{count}", "4")
          : "one-click",
      );
      expectStaticTotal(
        4,
        zh ? zhCN.workItems.itemCount.other.replace("{count}", "4") : "4 items",
      );

      harness.setItems([reviewOnly]);
      fireEvent.click(screen.getByTestId("action-home-refresh"));
      await waitFor(() => expect(badge).toHaveTextContent(/^1$/));
      expect(screen.getByRole("region")).not.toHaveTextContent(
        zh ? zhCN.actionHome.sectionSubtitleSingle : "one-click",
      );
      expectStaticTotal(1, oneItem);
      expect(screen.queryByRole("status")).toBeNull();

      harness.setItems([]);
      fireEvent.click(screen.getByTestId("action-home-refresh"));
      await waitFor(() =>
        expect(screen.queryByTestId("action-home-section")).toBeNull(),
      );
      expect(screen.queryByTestId("action-home-count")).toBeNull();
      expect(screen.queryByText(oneItem)).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      expect(harness.calls).toEqual([]);
    },
  );

  it("announces only the archive receipt when an approval remains in Live Center (#2078)", async () => {
    const items = sampleItems();
    const tracking = items[3]!;
    const approval: ActionHomeItem = { ...items[0]!, verb_kind: "approve" };
    const harness = createHarness([tracking, approval]);
    harness.renderWithProviders(
      <LiveCenterActionHomeStrip tenantId="tenant_1" />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /^Archive done:/ }),
    );
    const receipt = await screen.findByTestId("action-home-receipt");
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toBe(receipt);
    expect(
      screen.getByRole("button", { name: /^Approve & run:/ }),
    ).toBeEnabled();
    expectStaticTotal(1, "1 item");
    expect(harness.calls).toEqual(["tracking:trk_1:complete"]);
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
    expect(screen.queryByTestId("action-home-card-list")).toBeNull();
    fireEvent.click(screen.getByTestId("action-home-strip-toggle"));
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
    expectStaticTotal(
      8,
      zhCN.workItems.itemCount.other.replace("{count}", "8"),
    );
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
    expectStaticTotal(4, "4 items");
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
    await waitFor(() => expectStaticTotal(3, "3 items"));
    expect(screen.getByRole("status")).toBe(
      screen.getByTestId("action-home-receipt"),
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

    const briefingToggle = await screen.findByTestId(
      "action-home-strip-toggle",
    );
    fireEvent.click(briefingToggle);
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

  it("stays quiet with zero empty noise across home, briefing, chat-strip, and live-center when no actions are pending", async () => {
    const harness = createHarness([]);
    harness.renderWithProviders(
      <>
        <SimpleHomeActionDesk tenantId="tenant_1" />
        <BriefingActionHomeBar tenantId="tenant_1" />
        <SimpleChatActionStrip tenantId="tenant_1" />
        <LiveCenterActionHomeStrip tenantId="tenant_1" />
      </>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("action-home-section")).toBeNull();
    });
    expect(screen.queryByTestId("action-home-calm-empty")).toBeNull();
    expect(
      document.querySelector('[data-action-home-variant="home"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-action-home-variant="briefing"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-action-home-variant="live-center"]'),
    ).toBeNull();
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
    const archive = await screen.findByTestId(
      "action-home-primary-tracking:trk_1",
    );
    expectStaticTotal(1, "1 item");
    expect(screen.getByRole("region")).not.toHaveTextContent("one-click");
    fireEvent.click(archive);
    expect(await screen.findByTestId("action-home-receipt")).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByTestId("action-home-count")).toBeNull(),
    );
    expect(screen.queryByText("1 item")).toBeNull();
    expect(screen.getByRole("status")).toBe(
      screen.getByTestId("action-home-receipt"),
    );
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
      expectStaticTotal(4, "4 items");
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

  it("self-heals stale 409 conflicts with a detail link and surfaces acceptance/open-work guidance instead of a generic error", async () => {
    const waitingCard: ActionHomeItem = {
      can_mute: true,
      category: "waiting_work_item",
      context_label: "Edge AI Lead",
      created_at: "2026-12-20T09:00:00Z",
      fact: "Fix Compute Mesh localization",
      id: "waiting:wi_stale_1",
      mute_key: "needs_you.waiting_work_item",
      mute_label: "Waiting follow-ups",
      priority: "high",
      secondary_verb_kind: "archive_done",
      source: "needs_you",
      verb_kind: "resume",
      work_item: {
        number: 532,
        room_id: "room_1",
        room_name: "Edge AI Lead",
        state: "waiting",
        version: 2,
        work_item_id: "wi_stale_1",
      },
    };
    let currentItems: ActionHomeItem[] = [waitingCard];
    let feedFetches = 0;
    let mode: "conflict" | "acceptance" | "open_work" = "conflict";

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        feedFetches += 1;
        return {
          counts: {
            connector_alert: 0,
            due_followup: 0,
            look_around: 0,
            muted: 0,
            needs_you: currentItems.length,
            total: currentItems.length,
          },
          generated_at: "2026-12-20T09:02:00Z",
          items: currentItems,
          muted_rules: [],
        };
      })
      .on("POST", "/v0/work-items/{workItemId}/transitions", () => {
        if (mode === "conflict") {
          currentItems = [];
          return teamHubErrorResponse(
            409,
            "WORK_ITEM_CONFLICT",
            "Work Item state conflicts with the request",
          );
        }
        if (mode === "acceptance") {
          return teamHubErrorResponse(
            409,
            "WORK_ITEM_ACCEPTANCE_REQUIRED",
            "Review and confirm the acceptance checklist in Work Item details",
          );
        }
        return teamHubErrorResponse(
          409,
          "WORK_ITEM_HAS_OPEN_WORK",
          "work item has open work blocking close",
        );
      });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterActionHomeStrip tenantId="tenant_1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const primaryBtn = await screen.findByTestId(
      "action-home-primary-waiting:wi_stale_1",
    );
    expect(feedFetches).toBe(1);

    // 1. Stale 409 WORK_ITEM_CONFLICT -> refreshes feed, removes stale card, shows specific guidance + detail link.
    fireEvent.click(primaryBtn);
    const receipt = await screen.findByTestId("action-home-receipt");
    expect(receipt).toHaveTextContent(/status changed/i);
    expect(receipt).not.toHaveTextContent(/Could not complete that action/i);
    expect(screen.getByTestId("action-home-receipt-link")).toHaveAttribute(
      "href",
      "/t/tenant_1/dashboard/wi_stale_1",
    );
    await waitFor(() => {
      expect(feedFetches).toBeGreaterThanOrEqual(2);
      expect(
        screen.queryByTestId("action-home-card-waiting:wi_stale_1"),
      ).toBeNull();
    });

    // 2. Manual refresh clears stale danger receipt and loads updated items.
    currentItems = [waitingCard];
    mode = "acceptance";
    fireEvent.click(screen.getByTestId("action-home-refresh"));
    await screen.findByTestId("action-home-card-waiting:wi_stale_1");
    await waitFor(() => {
      expect(screen.queryByTestId("action-home-receipt")).toBeNull();
    });

    // 3. Acceptance checklist blocker -> shows clear acceptance message + detail link.
    fireEvent.click(
      screen.getByTestId("action-home-secondary-waiting:wi_stale_1"),
    );
    expect(await screen.findByTestId("action-home-receipt")).toHaveTextContent(
      /acceptance checklist/i,
    );
    expect(screen.getByRole("alert")).toBe(
      screen.getByTestId("action-home-receipt"),
    );
    expect(screen.queryByRole("status")).toBeNull();
    expectStaticTotal(1, "1 item");

    // 4. Open work close guard -> shows open-work guidance + detail link.
    mode = "open_work";
    fireEvent.click(
      screen.getByTestId("action-home-secondary-waiting:wi_stale_1"),
    );
    await waitFor(() => {
      expect(screen.getByTestId("action-home-receipt")).toHaveTextContent(
        /active work or pending approvals/i,
      );
    });
  });

  it("uses valid two-step undo for ordinary waiting work items and omits invalid undo for waiting managed tasks", async () => {
    const ordinaryCard: ActionHomeItem = {
      can_mute: true,
      category: "waiting_work_item",
      created_at: "2026-12-20T09:00:00Z",
      fact: "Confirm partner sign-off",
      id: "waiting:wi_ord_1",
      mute_key: "needs_you.waiting_work_item",
      priority: "high",
      secondary_verb_kind: "archive_done",
      source: "needs_you",
      verb_kind: "resume",
      work_item: {
        number: 201,
        state: "waiting",
        version: 3,
        work_item_id: "wi_ord_1",
      },
    };
    const managedCard: ActionHomeItem = {
      can_mute: true,
      category: "waiting_work_item",
      created_at: "2026-12-20T09:00:00Z",
      fact: "Interrupted managed task",
      id: "waiting:wi_mgr_1",
      mute_key: "needs_you.waiting_work_item",
      priority: "high",
      secondary_verb_kind: "archive_done",
      source: "needs_you",
      verb_kind: "review",
      work_item: {
        number: 532,
        state: "waiting",
        version: 2,
        work_item_id: "wi_mgr_1",
      },
    };

    const transitions: Array<{
      expected_version?: number;
      id: string;
      resolution?: string;
      state?: string;
    }> = [];
    let currentItems: ActionHomeItem[] = [ordinaryCard, managedCard];
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => ({
        counts: {
          connector_alert: 0,
          due_followup: 0,
          look_around: 0,
          muted: 0,
          needs_you: currentItems.length,
          total: currentItems.length,
        },
        generated_at: "2026-12-20T09:02:00Z",
        items: currentItems,
        muted_rules: [],
      }))
      .on(
        "POST",
        "/v0/work-items/{workItemId}/transitions",
        ({ body, params }) => {
          const workItemId = params.workItemId ?? "";
          const payload = (body ?? {}) as {
            expected_version?: number;
            resolution?: string;
            state?: string;
          };
          transitions.push({
            expected_version: payload.expected_version,
            id: workItemId,
            resolution: payload.resolution,
            state: payload.state,
          });
          const isManaged = workItemId === "wi_mgr_1";
          if (payload.state === "resolved") {
            currentItems = currentItems.filter(
              (it) => it.work_item?.work_item_id !== workItemId,
            );
          } else if (payload.state === "waiting" && !isManaged) {
            currentItems = [ordinaryCard, ...currentItems];
          }
          return {
            assignees: [],
            created_at: "2026-12-20T08:00:00Z",
            created_by: {
              display_name: "Alex",
              id: "actor_human_1",
              kind: "human" as const,
              tenant_id: "tenant_1",
            },
            description: "",
            explicit_access_grants: [],
            id: workItemId,
            kind: isManaged ? ("task" as const) : ("issue" as const),
            number: isManaged ? 532 : 201,
            priority: "high" as const,
            referenced_actors: [],
            state: (payload.state ?? "resolved") as
              | "open"
              | "in_progress"
              | "waiting"
              | "resolved",
            ...(isManaged
              ? {
                  task_execution: {
                    control_revision: 0,
                    control_settled_revision: 0,
                    desired_control: "run" as const,
                    execution_revision: 6,
                    execution_updated_at: "2026-12-20T08:00:00Z",
                    generation: 1,
                    pending_control: false,
                    status: "idle" as const,
                  },
                }
              : {}),
            tenant_id: "tenant_1",
            title: isManaged
              ? "Interrupted managed task"
              : "Confirm partner sign-off",
            updated_at: "2026-12-20T09:02:00Z",
            updated_by: {
              display_name: "Alex",
              id: "actor_human_1",
              kind: "human" as const,
              tenant_id: "tenant_1",
            },
            version: (payload.expected_version ?? 1) + 1,
          };
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LiveCenterActionHomeStrip tenantId="tenant_1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Archive ordinary waiting item -> Undo must reopen to "open" (v4) then return to "waiting" (v5).
    fireEvent.click(
      await screen.findByTestId("action-home-secondary-waiting:wi_ord_1"),
    );
    const undoBtn = await screen.findByTestId("action-home-undo");
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(transitions).toEqual([
        {
          expected_version: 3,
          id: "wi_ord_1",
          resolution: "completed",
          state: "resolved",
        },
        {
          expected_version: 4,
          id: "wi_ord_1",
          resolution: undefined,
          state: "open",
        },
        {
          expected_version: 5,
          id: "wi_ord_1",
          resolution: undefined,
          state: "waiting",
        },
      ]);
    });

    // 2. Archive waiting managed task -> succeeds without offering an invalid resolved->waiting Undo button.
    fireEvent.click(
      await screen.findByTestId("action-home-secondary-waiting:wi_mgr_1"),
    );
    const receipt = await screen.findByTestId("action-home-receipt");
    expect(receipt).toHaveTextContent(/Completed and archived/i);
    expect(screen.queryByTestId("action-home-undo")).toBeNull();
    expect(screen.getByTestId("action-home-receipt-link")).toHaveAttribute(
      "href",
      "/t/tenant_1/dashboard/wi_mgr_1",
    );
  });

  it("renders non-urgent items on home desk, defaults chat-strip collapsed on desktop and mobile, and demotes live-center CTAs to calm secondary tone", async () => {
    const nonUrgentOnly = sampleItems().filter(
      (item) => item.source === "look_around" || item.source === "due_followup",
    );
    expect(nonUrgentOnly).toHaveLength(2);

    const homeHarness = createHarness(nonUrgentOnly);
    const homeView = homeHarness.renderWithProviders(
      <SimpleHomeActionDesk tenantId="tenant_non_urgent" />,
    );
    const homeList = await screen.findByTestId("action-home-card-list");
    expect(screen.getByTestId("action-home-count")).toHaveTextContent("2");
    expect(
      within(homeList).getByTestId("action-home-card-look_around:sug_1"),
    ).toBeVisible();
    expect(
      within(homeList).getByTestId("action-home-card-tracking:trk_1"),
    ).toBeVisible();
    homeView.unmount();

    // Verify chat-strip defaults to a slim 1-line collapsed strip on desktop
    // too and expands on demand to reveal cards.
    const stripHarness = createHarness(nonUrgentOnly);
    const stripView = stripHarness.renderWithProviders(
      <SimpleChatActionStrip tenantId="tenant_desktop_collapsed" />,
    );
    expect(await screen.findByTestId("action-home-count")).toHaveTextContent(
      "2",
    );
    expect(
      screen.queryByTestId("action-home-card-look_around:sug_1"),
    ).toBeNull();
    const stripToggle = screen.getByTestId("action-home-strip-toggle");
    expect(stripToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(stripToggle);
    expect(stripToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      await screen.findByTestId("action-home-card-look_around:sug_1"),
    ).toBeVisible();
    stripView.unmount();

    // Verify Live Center demotes competing primary CTAs to calm secondary tone.
    const liveHarness = createHarness(nonUrgentOnly);
    liveHarness.renderWithProviders(
      <LiveCenterActionHomeStrip tenantId="tenant_live_calm" />,
    );
    const liveList = await screen.findByTestId("action-home-card-list");
    expect(liveList).toHaveAttribute("data-action-home-cta-tone", "secondary");
  });

  it.each(["en", "zh-CN"] as const)(
    "gives repeated ActionHomeCard actions and ActionHomeMuteSettingsSection restore buttons unique target-scoped aria-labels with safe blank-title fallbacks (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const items: ActionHomeItem[] = [
        {
          can_mute: true,
          category: "decision_review",
          context_label: "Ops",
          created_at: "2026-12-15T09:10:00Z",
          fact: "Approve Q4 release checklist",
          id: "decision:dec_a",
          mute_key: "needs_you.release",
          priority: "urgent",
          secondary_verb_kind: "review",
          source: "needs_you",
          verb_kind: "approve",
        },
        {
          can_mute: true,
          category: "decision_review",
          context_label: "Billing",
          created_at: "2026-12-15T09:05:00Z",
          fact: "Verify vendor wire invoice",
          id: "decision:dec_b",
          mute_key: "needs_you.billing",
          priority: "urgent",
          secondary_verb_kind: "review",
          source: "needs_you",
          verb_kind: "approve",
        },
        {
          can_mute: true,
          category: "decision_review",
          created_at: "2026-12-15T09:00:00Z",
          fact: "   ",
          id: "decision:dec_blank",
          mute_key: "needs_you.blank",
          priority: "high",
          secondary_verb_kind: "review",
          source: "needs_you",
          verb_kind: "approve",
        },
      ];
      const mutedRules: ActionHomeMuteRule[] = [
        {
          category: "code_health",
          label: "Cleanup tips",
          muted_at: "2026-12-15T09:00:00Z",
          rule_key: "look_around.code_health",
          source: "look_around",
        },
        {
          category: "connector_expired",
          label: "Gmail",
          muted_at: "2026-12-15T08:50:00Z",
          rule_key: "connector_alert.gmail",
          source: "connector_alert",
        },
        {
          category: "custom_empty",
          label: "   ",
          muted_at: "2026-12-15T08:40:00Z",
          rule_key: "custom.empty",
          source: "unknown_source" as ActionHomeMuteRule["source"],
        },
      ];

      const harness = createHarness(items, mutedRules);
      harness.renderWithProviders(
        <>
          <BriefingActionHomeBar tenantId="tenant_a11y" />
          <ActionHomeMuteSettingsSection tenantId="tenant_a11y" />
        </>,
      );

      // Briefing Action Home defaults to a compact 1-line strip; expand to inspect cards.
      fireEvent.click(await screen.findByTestId("action-home-strip-toggle"));

      const cardA = await screen.findByTestId(
        "action-home-card-decision:dec_a",
      );
      const cardB = screen.getByTestId("action-home-card-decision:dec_b");
      const cardBlank = screen.getByTestId(
        "action-home-card-decision:dec_blank",
      );

      const visibleApprove = zh ? zhCN.actionHome.verbApprove : "Approve & run";
      const visibleReview = zh ? zhCN.actionHome.verbReview : "Review details";
      const visibleIgnore = zh ? zhCN.actionHome.ignoreOnce : "Ignore once";
      const visibleMute = zh
        ? zhCN.actionHome.muteSimilar
        : "Don't remind me about this";
      const baseMoreActions = zh
        ? zhCN.actionHome.moreCardActions
        : "More options for this card";

      const expectedTargetA = "Approve Q4 release checklist";
      const expectedTargetB = "Verify vendor wire invoice";
      const formatActionTarget = (action: string, target: string) =>
        zh
          ? uxA11yW2ZhCN.uxA11yW2.actionOnTarget
              .replace("{action}", action)
              .replace("{target}", target)
          : `${action}: ${target}`;
      const formatMoreTarget = (target: string) =>
        zh
          ? uxA11yW2ZhCN.uxA11yW2.moreActionsTarget.replace("{target}", target)
          : `More actions for ${target}`;

      // Repeated cards keep compact visible labels while exposing unique aria-labels.
      for (const [card, id, target] of [
        [cardA, "decision:dec_a", expectedTargetA],
        [cardB, "decision:dec_b", expectedTargetB],
      ] as const) {
        const primary = within(card).getByTestId(`action-home-primary-${id}`);
        const secondary = within(card).getByTestId(
          `action-home-secondary-${id}`,
        );
        const ignore = within(card).getByTestId(`action-home-ignore-${id}`);
        const mute = within(card).getByTestId(`action-home-mute-${id}`);
        const moreMenu = within(card).getByRole("button", {
          name: formatMoreTarget(target),
        });

        expect(primary.textContent?.trim()).toBe(visibleApprove);
        expect(primary).toHaveAttribute(
          "aria-label",
          formatActionTarget(visibleApprove, target),
        );
        expect(secondary.textContent?.trim()).toBe(visibleReview);
        expect(secondary).toHaveAttribute(
          "aria-label",
          formatActionTarget(visibleReview, target),
        );
        expect(ignore.textContent?.trim()).toBe(visibleIgnore);
        expect(ignore.getAttribute("aria-label")).toContain(target);
        expect(mute.textContent?.trim()).toBe(visibleMute);
        expect(mute.getAttribute("aria-label")).toContain(target);
        expect(moreMenu).toHaveAttribute(
          "aria-label",
          formatMoreTarget(target),
        );
      }

      // Blank fact falls back cleanly to base labels without dangling punctuation or undefined.
      const blankPrimary = within(cardBlank).getByTestId(
        "action-home-primary-decision:dec_blank",
      );
      const blankSecondary = within(cardBlank).getByTestId(
        "action-home-secondary-decision:dec_blank",
      );
      const blankIgnore = within(cardBlank).getByTestId(
        "action-home-ignore-decision:dec_blank",
      );
      const blankMute = within(cardBlank).getByTestId(
        "action-home-mute-decision:dec_blank",
      );
      const blankMore = within(cardBlank).getByRole("button", {
        name: baseMoreActions,
      });
      expect(blankPrimary.getAttribute("aria-label")).toBeNull();
      expect(blankPrimary.textContent?.trim()).toBe(visibleApprove);
      expect(blankSecondary.getAttribute("aria-label")).toBeNull();
      expect(blankSecondary.textContent?.trim()).toBe(visibleReview);
      expect(blankIgnore).toHaveAttribute("aria-label", visibleIgnore);
      expect(blankMute).toHaveAttribute("aria-label", visibleMute);
      expect(blankMore).toHaveAttribute("aria-label", baseMoreActions);

      // Mute settings rows keep compact Restore copy and unique target-scoped aria-labels.
      const visibleRestore = zh
        ? zhCN.actionHome.settingsRestoreOne
        : "Restore";
      const unmuteCleanup = await screen.findByTestId(
        "action-home-unmute-look_around.code_health",
      );
      const unmuteGmail = screen.getByTestId(
        "action-home-unmute-connector_alert.gmail",
      );
      expect(unmuteCleanup.textContent?.trim()).toBe(visibleRestore);
      expect(unmuteGmail.textContent?.trim()).toBe(visibleRestore);
      expect(unmuteCleanup.getAttribute("aria-label")).not.toBe(
        unmuteGmail.getAttribute("aria-label"),
      );
      expect(unmuteGmail.getAttribute("aria-label")).toContain("Gmail");
    },
  );
});
