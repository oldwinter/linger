import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  PrivacyRouterClient,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { MessageComposer } from "@/features/rooms/chat/message-composer";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  ComposerAirlockDraftBar,
  ComposerLiveAirlockBar,
  ComposerPrivacyShield,
  MessageAirlockDualViewBadge,
  recordSentAirlockPreview,
} from "./composer-privacy-shield";
import {
  LocalJuryApiError,
  type JuryMemoryGuardStatus,
  type JuryVerdictCard,
  type LocalJuryClient,
} from "./jury-api";
import { JuryComposerDialog } from "./jury-composer-dialog";
import { JuryVerdictCardView } from "./jury-verdict-card";
import { previewAirlockRedaction } from "./redaction-preview";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockMessage,
} from "./volatile-airlock-store";

function wrap(children: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );
}

const sampleGuard: JuryMemoryGuardStatus = {
  host_total_memory_bytes: 24 * 1024 ** 3,
  constrained_16gb: false,
  constrained_24gb: true,
  max_active_debates: 1,
  active_debates: 0,
  max_concurrency: 2,
  max_distinct_local_models: 1,
  active_local_model_bytes: 6 * 1024 ** 3,
  heavy_model_single_concurrency: false,
  default_max_tokens_per_turn: 384,
  hard_max_tokens_per_turn: 512,
  default_max_total_tokens: 4000,
  hard_max_total_tokens: 6000,
  estimated_kv_budget_ceiling_mib: 307,
};

const sampleCard: JuryVerdictCard = {
  schema_version: 1,
  debate_id: "deb_42",
  topic: "Adopt single-card verdicts?",
  jury_mode: "single_local_multi_persona",
  summary: "Strong consensus to ship a compact collapsed card.",
  verdict_label: "consensus",
  tallies: { support: 2, caution: 1, oppose: 0, abstain: 0 },
  jurors: [
    {
      persona_id: "sharp_pm",
      name: "Sharp PM",
      role_label: "Product",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "support",
      light: "green",
      headline: "Keeps chat readable.",
      latency_ms: 412.4,
    },
    {
      persona_id: "paranoid_security",
      name: "Paranoid Security",
      role_label: "Security",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "caution",
      light: "amber",
      headline: "Scan payload before posting.",
      latency_ms: 520.2,
    },
  ],
  consensus: ["Default collapsed details keep threads clean."],
  divergences: [
    {
      topic: "Hybrid cloud fallback",
      positions: [
        { personaId: "paranoid_security", stance: "Require Airlock enabled" },
      ],
    },
  ],
  recommended_next_steps: ["Enable symmetric mobile allowlist"],
  rounds_completed: 1,
  total_tokens: 510,
  budget_exhausted: false,
  parse_mode: "structured",
  memory_guard: {
    constrained_24gb: true,
    max_active_debates: 1,
    effective_concurrency: 2,
    active_local_model_id: "qwen3.5-9b",
    multi_local_blocked: true,
    shared_prefix_cache_enabled: true,
    estimated_kv_delta_mib: 142,
  },
  details_collapsed_by_default: true,
  created_at: "2026-12-08T00:10:00Z",
  airlock_redacted_count: 2,
};

function makeOverview(): PrivacyRouterOverview {
  return {
    computer_id: "comp_1",
    policy: {
      mode: "standard",
      block_categories: ["PRIVATE_KEY"],
      max_high_risk_before_block: 3,
      local_classifier_enabled: false,
    },
    glossary: [{ term: "Northstar", category: "COMPANY", whole_word: true }],
    session_audit: {
      session_id: "sess_1",
      total_requests: 5,
      pseudonymized_count: 2,
      blocked_count: 0,
      allowed_count: 3,
      total_masked: 4,
      total_rehydrated: 4,
      entity_counts: { EMAIL: 2, COMPANY: 2 },
      last_activity: "2026-12-08T00:05:00Z",
    },
    pending_decisions: [],
    savings: {
      monthKey: "2026-12",
      referenceModelId: "claude-sonnet-4-6",
      month_saved_usd: 18.42,
      total_saved_tokens: 1_250_000,
      local_offload_ratio_pct: 74.5,
      month_cloud_spent_usd: 6.1,
      total_local_calls: 42,
      total_cloud_calls: 11,
      total_escalated_calls: 2,
      per_task: [
        {
          taskKind: "interactive_chat",
          localCalls: 30,
          cloudCalls: 5,
          escalatedCalls: 1,
          localInputTokens: 500_000,
          localOutputTokens: 200_000,
          cloudInputTokens: 100_000,
          cloudOutputTokens: 40_000,
          savedUsd: 12.5,
          cloudSpentUsd: 4.0,
        },
      ],
      updated_at: "2026-12-08T00:05:00Z",
    },
    pricing_models: [],
    runtime_availability: {
      localModelAvailable: true,
      memoryArbiterYielded: false,
      effectiveLocalAvailable: true,
      privacyAirlockEnabled: true,
      activeLocalModelId: "qwen3.5-9b",
      activeLocalModelBytes: 6 * 1024 ** 3,
      updatedAt: "2026-12-08T00:05:00Z",
    },
  };
}

function makePrivacyClient(
  overview: PrivacyRouterOverview,
): PrivacyRouterClient {
  return {
    getOverview: vi.fn().mockResolvedValue(overview),
    updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
    updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
    purgeSessionVault: vi.fn().mockResolvedValue(undefined),
    submitDecision: vi.fn().mockResolvedValue(undefined),
    setReferenceModel: vi.fn(),
  };
}

beforeEach(() => {
  purgeVolatileAirlockMessages();
});

describe("JuryVerdictCardView", () => {
  it("renders traffic-light verdict, responsive tallies, footer telemetry, and collapsed details by default", () => {
    const { container } = render(<JuryVerdictCardView card={sampleCard} />);
    expect(screen.getByText("Adopt single-card verdicts?")).toBeInTheDocument();
    expect(screen.getAllByText("Consensus").length).toBeGreaterThanOrEqual(2);

    const header = container.querySelector("header")!;
    expect(within(header).getByText("Consensus")).toBeInTheDocument();
    expect(
      within(header).getByText("Single local · multi-persona"),
    ).toBeInTheDocument();
    expect(within(header).getByText("Protected 2")).toBeInTheDocument();
    expect(within(header).queryByText("oMLX prefix cache")).toBeNull();
    expect(within(header).queryByText("1r · 510 tok")).toBeNull();

    const tallies = container.querySelector(
      '[data-jury-verdict-tallies="true"]',
    )!;
    expect(tallies).toHaveClass("grid-cols-2", "sm:grid-cols-4");

    const telemetry = container.querySelector<HTMLElement>(
      'footer[data-jury-verdict-telemetry="true"]',
    )!;
    expect(telemetry).not.toBeNull();
    expect(within(telemetry).getByText("1r · 510 tok")).toBeInTheDocument();
    expect(within(telemetry).getByText("KV +142 MiB")).toBeInTheDocument();
    expect(
      within(telemetry).getByText("oMLX prefix cache"),
    ).toBeInTheDocument();

    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(screen.getByText("Require Airlock enabled")).toBeInTheDocument();
  });
});

describe("JuryComposerDialog", () => {
  it("loads 24 GB guard, runs single-local debate, and posts single verdict card", async () => {
    const runDebate = vi.fn().mockResolvedValue({
      debateId: "deb_42",
      topic: sampleCard.topic,
      verdict_card: sampleCard,
    });
    const postRoomVerdict = vi.fn().mockResolvedValue({
      message: { id: "msg_verdict_1", room_id: "room_1" },
      format: "html_card",
      verdict_card: sampleCard,
    });
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
      runDebate,
      postRoomVerdict,
    };
    const onClose = vi.fn();
    const onPosted = vi.fn();

    render(
      <JuryComposerDialog
        activeLocalModelId="qwen3.5-9b"
        client={client}
        initialTopic="Adopt single-card verdicts?"
        onClose={onClose}
        onPosted={onPosted}
        roomId="room_1"
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText("24 GB guard · max 1 active · concurrency 2"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/undefined|NaN/i)).not.toBeInTheDocument();
    expect(screen.getByText("oMLX prefix cache")).toBeInTheDocument();
    expect(screen.getByText("27 / 500")).toBeInTheDocument();

    // MIN_JURY_PERSONAS = 2 prevents unchecking down to a single juror.
    fireEvent.click(screen.getByRole("button", { name: /Sharp PM/i }));
    expect(screen.getByText("Jurors (2 selected)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Paranoid Security/i }));
    expect(screen.getByText("Jurors (2 selected)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Sharp PM/i }));
    expect(screen.getByText("Jurors (3 selected)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Run jury/i }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Post single card to room/i }),
      ).toBeInTheDocument();
    });
    expect(runDebate).toHaveBeenCalledTimes(1);
    const debateArgs = runDebate.mock.calls[0]![0];
    expect(
      debateArgs.personas.every(
        (p: { provider: string; modelId: string }) =>
          p.provider === "local" && p.modelId === "qwen3.5-9b",
      ),
    ).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: /Post single card to room/i }),
    );
    await waitFor(() => {
      expect(onPosted).toHaveBeenCalledWith("msg_verdict_1");
    });
    expect(
      postRoomVerdict.mock.calls[0]![0].verdictCard.jurors[0].latency_ms,
    ).toBe(412);
    expect(onClose).toHaveBeenCalled();
  });

  it("maps 429 jury_busy into an actionable 24 GB guard error message", async () => {
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
      runDebate: vi.fn().mockRejectedValue(
        new LocalJuryApiError({
          status: 429,
          code: "jury_busy",
          message: "busy",
        }),
      ),
      postRoomVerdict: vi.fn(),
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Test busy handling"
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/24 GB guard/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Run jury/i }));
    await waitFor(() => {
      expect(
        screen.getByText(/Another jury deliberation is already running/i),
      ).toBeInTheDocument();
    });
  });

  it("maps 503 NODE_SERVICES_UNAVAILABLE in single-local MAGI mode to service-unavailable copy with a single alert icon", async () => {
    const runDebate = vi.fn().mockRejectedValue(
      new LocalJuryApiError({
        status: 503,
        code: "NODE_SERVICES_UNAVAILABLE",
        message: "Local AI service is unavailable",
      }),
    );
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockRejectedValue(
        new LocalJuryApiError({
          status: 503,
          code: "NODE_SERVICES_UNAVAILABLE",
          message: "Local AI service is unavailable",
        }),
      ),
      runDebate,
      postRoomVerdict: vi.fn(),
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Compare SQLite vs Postgres"
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Nightly MAGI Reading" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Run jury/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Local AI service is unavailable right now. Start Local AI services and try again.",
    );
    expect(alert).not.toHaveTextContent(/hybrid jury/i);
    expect(alert.querySelectorAll("svg")).toHaveLength(1);
  });

  it("maps generic 503 without code to service-unavailable in single-local mode and cloud-unavailable only in hybrid mode or explicit cloud_caller_unavailable", async () => {
    const runDebate = vi
      .fn()
      .mockRejectedValueOnce(
        new LocalJuryApiError({
          status: 503,
          message: "Service Unavailable",
        }),
      )
      .mockRejectedValueOnce(
        new LocalJuryApiError({
          status: 503,
          code: "cloud_caller_unavailable",
          message: "No cloud caller",
        }),
      );
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
      runDebate,
      postRoomVerdict: vi.fn(),
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Test 503 mapping"
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/24 GB guard/)).toBeInTheDocument();
    });

    // Single-local generic 503 must not blame hybrid cloud caller.
    fireEvent.click(screen.getByRole("button", { name: /Run jury/i }));
    const firstAlert = await screen.findByRole("alert");
    expect(firstAlert).toHaveTextContent(
      "Local AI service is unavailable right now. Start Local AI services and try again.",
    );
    expect(firstAlert.querySelectorAll("svg")).toHaveLength(1);

    // Explicit cloud_caller_unavailable shows hybrid cloud caller guidance.
    fireEvent.click(screen.getByRole("button", { name: /Run jury/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "No cloud model caller is configured for hybrid jury right now. Switch to single local multi-persona mode.",
      );
    });
    expect(screen.getByRole("alert").querySelectorAll("svg")).toHaveLength(1);
  });

  it("renders GiB memory and max_concurrency cleanly on unconstrained hosts (>24 GiB)", async () => {
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue({
        ...sampleGuard,
        host_total_memory_bytes: 64 * 1024 ** 3,
        constrained_24gb: false,
        max_active_debates: 2,
        max_concurrency: 4,
        max_distinct_local_models: null,
      }),
      runDebate: vi.fn(),
      postRoomVerdict: vi.fn(),
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Standard host guard display"
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByText("64 GiB host · concurrency 4"),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText(/undefined|NaN/i)).not.toBeInTheDocument();
  });

  it("autofocuses topic and supports IME-safe Cmd/Ctrl+Enter submission from topic and context textareas", async () => {
    const runDebate = vi.fn().mockResolvedValue({
      debateId: "deb_42",
      topic: sampleCard.topic,
      verdict_card: sampleCard,
    });
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
      runDebate,
      postRoomVerdict: vi.fn(),
    };

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Adopt single-card verdicts?"
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );

    const topicInput = screen.getByLabelText("Topic or decision");
    expect(topicInput).toHaveAttribute("data-autofocus", "");

    // IME composing Cmd+Enter or keyCode 229 must not trigger deliberation.
    fireEvent.keyDown(topicInput, {
      isComposing: true,
      key: "Enter",
      metaKey: true,
    });
    fireEvent.keyDown(topicInput, {
      ctrlKey: true,
      key: "Enter",
      keyCode: 229,
    });
    expect(runDebate).not.toHaveBeenCalled();

    // Non-composing Ctrl+Enter from optional context triggers deliberation.
    const contextInput = screen.getByLabelText("Optional context");
    fireEvent.change(contextInput, {
      target: { value: "Mobile-first layout" },
    });
    fireEvent.keyDown(contextInput, { ctrlKey: true, key: "Enter" });

    await waitFor(() => expect(runDebate).toHaveBeenCalledTimes(1));
  });
});

describe("ComposerPrivacyShield and dual-view previews", () => {
  it("hides when idle with no active risk and surfaces immediately into a single-card privacy popover when sensitive text appears", async () => {
    const overview = makeOverview();
    const client = makePrivacyClient(overview);

    const { rerender } = render(
      wrap(
        <ComposerPrivacyShield
          channelOverride={{ kind: "protected", via: "byok" }}
          client={client}
          computerId="comp_1"
          draftBody=""
          roomId="room_1"
          tenantId="tenant_1"
        />,
      ),
    );

    await waitFor(() => {
      expect(client.getOverview).toHaveBeenCalled();
    });
    // Idle empty chat renders zero hollow shield trigger.
    expect(
      screen.queryByRole("button", {
        name: /Privacy protection status and controls/i,
      }),
    ).toBeNull();

    // Typing sensitive content surfaces the active trigger and shows live {{CATEGORY_N}} preview.
    rerender(
      wrap(
        <ComposerPrivacyShield
          channelOverride={{ kind: "protected", via: "byok" }}
          client={client}
          computerId="comp_1"
          draftBody="Share Northstar plan with alice@example.com"
          roomId="room_1"
          tenantId="tenant_1"
        />,
      ),
    );

    const activeTrigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    expect(activeTrigger).toHaveAttribute(
      "data-composer-privacy-shield-state",
      "active",
    );
    expect(activeTrigger).toHaveTextContent("2 protected");

    fireEvent.click(activeTrigger);
    expect(screen.getByText("Protecting this chat")).toBeInTheDocument();
    expect(screen.getByText("{{EMAIL_1}}")).toBeInTheDocument();
    expect(screen.getByText("{{COMPANY_1}}")).toBeInTheDocument();
    // Single-card popover keeps Savings link compact instead of 3 cluttered tabs.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText(/Saved \$18\.42 this month/i)).toBeInTheDocument();
  });

  it("stays honest on direct runtimes like Antigravity and supports one-click draft masking without recording fake sent badges", async () => {
    const overview = makeOverview();
    const client = makePrivacyClient(overview);
    const onReplaceDraftBody = vi.fn();

    render(
      wrap(
        <>
          <ComposerPrivacyShield
            channelOverride={{ kind: "direct", runtimeLabel: "Antigravity" }}
            client={client}
            computerId="comp_1"
            draftBody="Test key sk-proj-abcdefghijklmnop123456"
            onReplaceDraftBody={onReplaceDraftBody}
            roomId="room_direct"
            tenantId="tenant_1"
          />
          <ComposerLiveAirlockBar
            channel={{ kind: "direct", runtimeLabel: "Antigravity" }}
            draftBody="Test key sk-proj-abcdefghijklmnop123456"
            onMaskInDraft={onReplaceDraftBody}
            overview={overview}
          />
        </>,
      ),
    );

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    expect(trigger).toHaveAttribute(
      "data-composer-privacy-shield-state",
      "active",
    );

    fireEvent.click(trigger);
    expect(screen.getByText("Direct via Antigravity")).toBeInTheDocument();

    // Direct channel draft bar warns honestly and lets the user mask in place.
    const maskButton = document.querySelector<HTMLButtonElement>(
      '[data-airlock-mask-draft="true"]',
    )!;
    fireEvent.click(maskButton);
    expect(onReplaceDraftBody).toHaveBeenCalledWith("Test key {{API_KEY_1}}");

    // Sent messages over direct or local channels must not record fake Airlock badges.
    recordSentAirlockPreview({
      channel: { kind: "direct", runtimeLabel: "Antigravity" },
      messageId: "msg_direct_1",
      roomId: "room_direct",
      originalText: "Ping alice@example.com",
      overview,
    });
    recordSentAirlockPreview({
      channel: { kind: "local" },
      messageId: "msg_local_1",
      roomId: "room_direct",
      originalText: "Ping alice@example.com",
      overview,
    });
    const { container } = render(
      <>
        <MessageAirlockDualViewBadge messageId="msg_direct_1" />
        <MessageAirlockDualViewBadge messageId="msg_local_1" />
      </>,
    );
    expect(container.textContent).toBe("");
  });

  it("stays silent on local models without showing false-alarm draft redaction bars", () => {
    const overview = makeOverview();
    const { container } = render(
      <ComposerLiveAirlockBar
        channel={{ kind: "local" }}
        draftBody="Call 13800138000 with sk-proj-abcdefghijklmnop123456"
        overview={overview}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("switches ComposerAirlockDraftBar and MessageAirlockDualViewBadge cleanly without hover/click XOR inversion", () => {
    const preview = previewAirlockRedaction("Ping alice@example.com", {
      policyMode: "standard",
    });
    const { container, unmount } = render(
      <ComposerAirlockDraftBar preview={preview} />,
    );
    expect(screen.getByText("{{EMAIL_1}}")).toBeInTheDocument();

    const bar = container.querySelector('[data-airlock-draft-bar="true"]')!;
    const previewBox = container.querySelector(
      '[data-airlock-draft-preview="true"]',
    )!;
    const toggle = container.querySelector(
      '[data-airlock-draft-toggle="true"]',
    )!;

    // Hovering the bar header/toggle must not flip the preview.
    fireEvent.mouseEnter(bar);
    expect(screen.getByText("{{EMAIL_1}}")).toBeInTheDocument();
    fireEvent.mouseLeave(bar);

    // Hovering the preview text peeks original, and leaving restores cloud-masked.
    fireEvent.mouseEnter(previewBox);
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    fireEvent.mouseLeave(previewBox);
    expect(screen.getByText("{{EMAIL_1}}")).toBeInTheDocument();

    // Clicking toggle pins original, and hovering the preview stays original (no XOR flip).
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    fireEvent.mouseEnter(previewBox);
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
    fireEvent.mouseLeave(previewBox);
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();

    // Clicking toggle again unpins cleanly back to cloud-masked.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("{{EMAIL_1}}")).toBeInTheDocument();
    unmount();

    recordVolatileAirlockMessage({
      messageId: "msg_sent_1",
      roomId: "room_1",
      originalText: "Ping alice@example.com",
      preview,
    });
    render(<MessageAirlockDualViewBadge messageId="msg_sent_1" />);
    const badge = screen.getByRole("button", {
      name: /Toggle original and cloud-masked message view/i,
    });
    fireEvent.click(badge);
    expect(screen.getByText("Ping {{EMAIL_1}}")).toBeInTheDocument();
  });

  it("clamps the Privacy Shield popover within a narrow composer column without right-edge overflow", async () => {
    const overview = makeOverview();
    const client = makePrivacyClient(overview);
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("message-composer-box")) {
          return new DOMRect(300, 500, 420, 80);
        }
        if (
          this.querySelector('[data-composer-privacy-shield-trigger="true"]')
        ) {
          return new DOMRect(560, 540, 96, 28);
        }
        return new DOMRect(0, 0, 0, 0);
      });

    try {
      const sentPreviewRecord = previewAirlockRedaction(
        "Email bob@example.com",
        { policyMode: "standard" },
      );
      recordVolatileAirlockMessage({
        messageId: "msg_sent_narrow",
        roomId: "room_narrow",
        originalText: "Email bob@example.com",
        preview: sentPreviewRecord,
      });

      const { container } = render(
        wrap(
          <div className="message-composer-box">
            <ComposerPrivacyShield
              channelOverride={{ kind: "protected", via: "byok" }}
              client={client}
              computerId="comp_1"
              draftBody="Ping alice@example.com"
              roomId="room_narrow"
              tenantId="tenant_1"
            />
          </div>,
        ),
      );

      const trigger = await screen.findByRole("button", {
        name: /Privacy protection status and controls/i,
      });
      fireEvent.click(trigger);

      const popover = container.querySelector<HTMLElement>(
        '[data-composer-privacy-shield-popover="true"]',
      )!;
      expect(popover).not.toBeNull();
      // Trigger sits at x=560 inside [300..720]; a 368px popover must shift left to x=352 (-208px).
      expect(popover.style.left).toBe("-208px");
      expect(popover.style.width).toBe("368px");

      // Popover draft preview also avoids XOR inversion when pinned and hovered.
      const popoverToggle = container.querySelector(
        '[data-airlock-popover-draft-toggle="true"]',
      )!;
      const popoverPreview = container.querySelector<HTMLElement>(
        '[data-airlock-popover-draft-preview="true"]',
      )!;
      fireEvent.click(popoverToggle);
      expect(popoverToggle).toHaveAttribute("aria-pressed", "true");
      expect(
        within(popoverPreview).getByText("alice@example.com"),
      ).toBeInTheDocument();
      fireEvent.mouseEnter(popoverPreview);
      expect(
        within(popoverPreview).getByText("alice@example.com"),
      ).toBeInTheDocument();

      // Recent sent record preview also peeks on text hover and stays pinned without XOR flip.
      const sentToggle = container.querySelector(
        '[data-airlock-sent-toggle="true"]',
      )!;
      const sentPreview = container.querySelector<HTMLElement>(
        '[data-airlock-sent-preview="true"]',
      )!;
      expect(sentPreview).toHaveTextContent("Email {{EMAIL_1}}");
      fireEvent.mouseEnter(sentPreview);
      expect(sentPreview).toHaveTextContent("Email bob@example.com");
      fireEvent.mouseLeave(sentPreview);
      expect(sentPreview).toHaveTextContent("Email {{EMAIL_1}}");
      fireEvent.click(sentToggle);
      expect(sentToggle).toHaveAttribute("aria-pressed", "true");
      expect(sentPreview).toHaveTextContent("Email bob@example.com");
      fireEvent.mouseEnter(sentPreview);
      expect(sentPreview).toHaveTextContent("Email bob@example.com");
    } finally {
      rectSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }
  });

  it("hides fake $0.00 savings badge and destructive clear button when session is clean", async () => {
    const baseOverview = makeOverview();
    const zeroOverview: PrivacyRouterOverview = {
      ...baseOverview,
      session_audit: {
        ...baseOverview.session_audit,
        total_masked: 0,
        total_rehydrated: 0,
        entity_counts: {},
      },
      savings: {
        ...baseOverview.savings,
        month_saved_usd: 0,
        total_saved_tokens: 0,
        local_offload_ratio_pct: 0,
        month_cloud_spent_usd: 0,
        total_local_calls: 0,
        total_cloud_calls: 0,
        total_escalated_calls: 0,
        per_task: [],
      },
    };
    const client = makePrivacyClient(zeroOverview);

    render(
      wrap(
        <ComposerPrivacyShield
          channelOverride={{ kind: "protected", via: "byok" }}
          client={client}
          computerId="comp_1"
          draftBody="Reach alice@example.com"
          roomId="room_zero"
          tenantId="tenant_1"
        />,
      ),
    );

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    expect(screen.queryByText(/\$0\.00/)).toBeNull();
    expect(
      document.querySelector('[data-privacy-purge-vault="true"]'),
    ).toBeNull();

    // Custom protected glossary heading stacks cleanly above its hint, and the
    // category select keeps a crisp bordered field aligned with the input and + button.
    const glossaryHeader = document.querySelector(
      '[data-privacy-glossary-header="true"]',
    );
    expect(glossaryHeader).not.toBeNull();
    expect(glossaryHeader).toHaveClass("flex-col", "gap-1");

    const glossaryRow = document.querySelector(
      '[data-privacy-glossary-row="true"]',
    );
    expect(glossaryRow).not.toBeNull();
    expect(glossaryRow).toHaveClass("flex", "items-center", "gap-2");
    const categorySelect = screen.getByRole("combobox", {
      name: /Select glossary category/i,
    });
    expect(categorySelect).toHaveClass(
      "h-8",
      "min-h-8",
      "w-full",
      "border",
      "border-border",
    );
    const addButton = screen.getByRole("button", { name: /Add term/i });
    expect(addButton).toHaveClass("ui-button-compact", "shrink-0");
  });

  it("survives overview responses omitting policy across ComposerPrivacyShield, ComposerLiveAirlockBar, and recordSentAirlockPreview (#631)", async () => {
    const baseOverview = makeOverview();
    const overviewWithoutPolicy = {
      ...baseOverview,
      policy: undefined,
    } as unknown as PrivacyRouterOverview;
    const client = makePrivacyClient(overviewWithoutPolicy);

    render(
      wrap(
        <>
          <ComposerPrivacyShield
            client={client}
            computerId="comp_1"
            draftBody="Ping alice@example.com"
            roomId="room_no_policy"
            tenantId="tenant_1"
          />
          <ComposerLiveAirlockBar
            draftBody="Ping alice@example.com"
            overview={overviewWithoutPolicy}
          />
        </>,
      ),
    );

    await waitFor(() => {
      expect(client.getOverview).toHaveBeenCalled();
    });
    expect(
      screen.queryByRole("button", {
        name: /Privacy protection status and controls/i,
      }),
    ).toBeNull();
    expect(() =>
      recordSentAirlockPreview({
        messageId: "msg_no_policy",
        roomId: "room_no_policy",
        originalText: "Ping alice@example.com",
        overview: overviewWithoutPolicy,
      }),
    ).not.toThrow();
  });

  it("lays out custom protected glossary controls without a cramped w-24 select wrapper and adds terms cleanly", async () => {
    const overview = makeOverview();
    const client = makePrivacyClient(overview);

    const { container } = render(
      wrap(
        <ComposerPrivacyShield
          channelOverride={{ kind: "direct", runtimeLabel: "Codex" }}
          client={client}
          computerId="comp_1"
          draftBody="Reach alice@example.com"
          roomId="room_glossary"
          tenantId="tenant_1"
        />,
      ),
    );

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    const form = container.querySelector<HTMLElement>(
      '[data-privacy-glossary-form="true"]',
    )!;
    expect(form).not.toBeNull();
    expect(form.querySelector(".w-24")).toBeNull();

    const termInput = within(form).getByLabelText("Protected term");
    const categorySelect = within(form).getByRole("combobox", {
      name: "Select glossary category",
    });
    const addButton = within(form).getByRole("button", { name: "Add term" });

    expect(categorySelect).toHaveClass("w-full");
    expect(addButton).toBeDisabled();
    expect(addButton).not.toHaveClass("ui-button-icon-compact");
    expect(addButton).toHaveClass("disabled:bg-muted");

    fireEvent.change(termInput, { target: { value: "Project Nightingale" } });
    expect(addButton).toBeEnabled();
    fireEvent.click(addButton);

    await waitFor(() => {
      expect(client.updateGlossary).toHaveBeenCalledWith([
        { term: "Northstar", category: "COMPANY", whole_word: true },
        {
          term: "Project Nightingale",
          category: "COMPANY",
          whole_word: true,
        },
      ]);
    });
    expect(termInput).toHaveValue("");
  });
});

describe("MessageComposer layered slash menu", () => {
  it("opens Room actions menu on leading / when slashCommands are provided and invokes /jury on Enter", async () => {
    const onSelectJury = vi.fn();
    const onSend = vi.fn();
    render(
      <MessageComposer
        onSend={onSend}
        slashCommands={[
          {
            id: "jury",
            command: "/jury",
            title: "Local Jury",
            description: "Run a 1-card traffic-light verdict",
            onSelect: onSelectJury,
          },
        ]}
        slashSectionLabel="Room actions"
      />,
    );

    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, { target: { value: "/ju", selectionStart: 3 } });
    expect(await screen.findByText("Room actions")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/jury/i })).toBeInTheDocument();

    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onSelectJury).toHaveBeenCalledWith("");
    expect(onSend).not.toHaveBeenCalled();
    expect(editor).toHaveValue("");
  });

  it("localizes the default slash menu section heading when slashSectionLabel is omitted", async () => {
    await setLanguage("zh-CN");
    try {
      render(
        <MessageComposer
          onSend={vi.fn()}
          slashCommands={[
            {
              id: "jury",
              command: "/jury",
              title: "Local Jury",
              description: "Run a verdict",
              onSelect: vi.fn(),
            },
          ]}
        />,
      );
      const editor = screen.getByRole("textbox");
      fireEvent.change(editor, { target: { value: "/", selectionStart: 1 } });
      expect(
        await screen.findByText(zhCN.composer.roomActions),
      ).toBeInTheDocument();
    } finally {
      resetLanguageForTest();
    }
  });

  it("labels multi_local jury mode distinctly and survives unknown enums or missing arrays", () => {
    const multiLocalCard = {
      topic: "Ship single-card verdicts",
      summary: "Consensus reached across local models.",
      verdict_label: "deadlock",
      jury_mode: "multi_local",
      jurors: [
        {
          persona_id: "p1",
          model_id: "m1",
          name: "Analyst",
          role_label: "Systems",
          provider: "local",
          stance: "undecided",
          light: "purple",
          latency_ms: 120,
          headline: "Needs one more check",
        },
      ],
      tallies: undefined,
      consensus: undefined,
      divergences: undefined,
      recommended_next_steps: null,
      memory_guard: undefined,
      rounds_completed: 1,
      total_tokens: 240,
      details_collapsed_by_default: true,
    } as unknown as Parameters<typeof JuryVerdictCardView>[0]["card"];

    render(<JuryVerdictCardView card={multiLocalCard} />);
    expect(screen.getByText("Multi-local")).toBeInTheDocument();
    expect(screen.getByText("deadlock")).toBeInTheDocument();
    expect(screen.getByText("undecided")).toBeInTheDocument();
  });

  it("keeps draft intact when onSend returns false for a pre-send high-risk guard", async () => {
    const onSend = vi.fn().mockReturnValue(false);
    render(<MessageComposer onSend={onSend} />);

    const editor = screen.getByRole("textbox");
    fireEvent.change(editor, {
      target: { value: "Secret draft body", selectionStart: 17 },
    });
    fireEvent.keyDown(editor, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(editor).toHaveValue("Secret draft body");
  });

  it("supports 1-click Nightly MAGI Reading preset pack, honest direct-cloud Hybrid warning, live SSE progress, and capped 3-proposition verdict card", async () => {
    const magiCard: JuryVerdictCard = {
      ...sampleCard,
      debate_id: "deb_magi_1",
      topic: "Overnight MAGI Reading: Adaptive KV Compression",
      verdict_label: "split",
      tallies: { support: 2, caution: 0, oppose: 1, abstain: 0 },
      jurors: [
        {
          persona_id: "magi_melchior",
          name: "MELCHIOR",
          role_label: "Empirical Verifier",
          model_id: "qwen3.5-9b",
          provider: "local",
          stance: "support",
          light: "green",
          headline: "Verified 1.7x decode throughput in section 4.2.",
          latency_ms: 490,
        },
        {
          persona_id: "magi_balthasar",
          name: "BALTHASAR",
          role_label: "Personal Vault Skeptic",
          model_id: "qwen3.5-9b",
          provider: "local",
          stance: "oppose",
          light: "red",
          headline: "Conflicts with [[2026-11-oMLX-Bench]] 32k recall test.",
          latency_ms: 520,
        },
        {
          persona_id: "magi_casper",
          name: "CASPER",
          role_label: "Migration Architect",
          model_id: "qwen3.5-9b",
          provider: "local",
          stance: "support",
          light: "green",
          headline: "Run a 15-minute 16k replay tomorrow morning.",
          latency_ms: 460,
        },
      ],
      divergences: [
        {
          topic: "32k context recall regression",
          positions: [
            {
              personaId: "magi_balthasar",
              stance: "Observed drop in [[2026-11-oMLX-Bench]].",
            },
          ],
        },
      ],
      recommended_next_steps: [
        "[Adopt into Wiki] Record section 4.2 latency benchmarks.",
        "[Mark for Experiment] Replay 16k recall test.",
        "[Reject & Archive] Skip custom CUDA kernel patch.",
        "[Reject & Archive] Overflow fourth item must not render visibly.",
      ],
    };

    const streamDebate = vi.fn().mockImplementation(async (_input, opts) => {
      opts?.onProgress?.({
        kind: "round_started",
        debateId: "deb_magi_1",
        roundNumber: 1,
        totalRounds: 1,
      });
      opts?.onProgress?.({
        kind: "turn_completed",
        debateId: "deb_magi_1",
        turn: {
          personaId: "magi_melchior",
          personaName: "MELCHIOR",
          modelId: "qwen3.5-9b",
          latencyMs: 490,
        },
        totalTokensUsed: 180,
      });
      return {
        debateId: "deb_magi_1",
        topic: magiCard.topic,
        verdict_card: magiCard,
      };
    });
    const client: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
      runDebate: vi.fn(),
      streamDebate,
      postRoomVerdict: vi.fn(),
    };

    const { baseElement } = render(
      <JuryComposerDialog
        activeLocalModelId="qwen3.5-9b"
        client={client}
        initialTopic={magiCard.topic}
        onClose={vi.fn()}
        roomId="room_1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/24 GB guard/)).toBeInTheDocument();
    });

    // Hybrid mode shows honest direct-cloud warning (no fake Airlock claim, no ignored cloud model ID input).
    const hybridBtn = screen.getByRole("button", {
      name: "Hybrid · local + direct cloud",
    });
    fireEvent.click(hybridBtn);
    expect(hybridBtn).toHaveAttribute("aria-pressed", "true");
    expect(
      baseElement.querySelector('[data-jury-hybrid-direct-warning="true"]'),
    ).not.toBeNull();
    expect(screen.queryByLabelText("Cloud juror model ID")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Nightly MAGI Reading" }),
    );
    expect(hybridBtn).toBeDisabled();
    expect(hybridBtn).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.queryByLabelText("Personal Wiki & Obsidian grounding scope"),
    ).toBeNull();

    expect(screen.getByText("MELCHIOR")).toBeInTheDocument();
    expect(screen.getByText("BALTHASAR")).toBeInTheDocument();
    expect(screen.getByText("CASPER")).toBeInTheDocument();
    expect(
      baseElement.querySelector('[data-jury-magi-isolation="true"]'),
    ).not.toBeNull();

    const contextInput = screen.getByLabelText("Optional context");
    fireEvent.change(contextInput, {
      target: { value: "Obsidian oMLX benchmark notes" },
    });
    fireEvent.keyDown(contextInput, { ctrlKey: true, key: "Enter" });

    await waitFor(() => expect(streamDebate).toHaveBeenCalledTimes(1));
    const callArgs = streamDebate.mock.calls[0]![0];
    expect(callArgs.presetPack).toBe("magi_reading_club");
    expect(callArgs.modelId).toBe("qwen3.5-9b");
    expect(callArgs.personas).toBeUndefined();
    expect(callArgs.moderatorProvider).toBe("local");
    expect(callArgs.context).toBe("Obsidian oMLX benchmark notes");

    // Compact MAGI verdict card renders sync badge + strictly <=3 propositions + collapsed details without duplicating propositions.
    await waitFor(() => {
      expect(
        baseElement.querySelector('[data-magi-sync-badge="true"]'),
      ).toHaveTextContent(
        "Nightly MAGI Reading · 2/3 Consensus · 1 Divergence",
      );
    });
    const propList = baseElement.querySelector(
      '[data-magi-propositions-list="true"]',
    )!;
    expect(propList.querySelectorAll("li")).toHaveLength(3);
    expect(propList).not.toHaveTextContent("Overflow fourth item");
    const detailsEl = baseElement.querySelector("details")!;
    expect(detailsEl.open).toBe(false);
    expect(detailsEl).not.toHaveTextContent("Recommended next steps");
    expect(detailsEl).not.toHaveTextContent("Replay 16k recall test.");
  });

  it("renders accurate MAGI sync rate badges for 3/3 support, 2/3 caution/oppose, 1-1-1 split, and 0/3 abstain in EN and zh-CN", async () => {
    const baseMagiJurors: JuryVerdictCard["jurors"] = [
      {
        persona_id: "magi_melchior",
        name: "MELCHIOR",
        role_label: "Empirical Verifier",
        model_id: "qwen3.5-9b",
        provider: "local",
        stance: "support",
        light: "green",
        headline: "Verified.",
        latency_ms: 400,
      },
      {
        persona_id: "magi_balthasar",
        name: "BALTHASAR",
        role_label: "Personal Vault Skeptic",
        model_id: "qwen3.5-9b",
        provider: "local",
        stance: "caution",
        light: "amber",
        headline: "Recall risk.",
        latency_ms: 420,
      },
      {
        persona_id: "magi_casper",
        name: "CASPER",
        role_label: "Migration Architect",
        model_id: "qwen3.5-9b",
        provider: "local",
        stance: "oppose",
        light: "red",
        headline: "Defer.",
        latency_ms: 410,
      },
    ];

    const scenarios = [
      {
        tallies: { support: 3, caution: 0, oppose: 0, abstain: 0 },
        divergences: [],
        en: "Nightly MAGI Reading · 3/3 Consensus",
        zh: "\u6df1\u591c\u7cbe\u8bfb\u4f1a \u00b7 3/3 \u5171\u8bc6",
      },
      {
        tallies: { support: 1, caution: 2, oppose: 0, abstain: 0 },
        divergences: [],
        en: "Nightly MAGI Reading · 2/3 aligned (caution) · 1 Divergence",
        zh: "\u6df1\u591c\u7cbe\u8bfb\u4f1a \u00b7 2/3 \u540c\u9891\uff08\u8c28\u614e\uff09 \u00b7 1 \u9879\u5206\u6b67",
      },
      {
        tallies: { support: 1, caution: 0, oppose: 2, abstain: 0 },
        divergences: [],
        en: "Nightly MAGI Reading · 2/3 aligned (oppose) · 1 Divergence",
        zh: "\u6df1\u591c\u7cbe\u8bfb\u4f1a \u00b7 2/3 \u540c\u9891\uff08\u53cd\u5bf9\uff09 \u00b7 1 \u9879\u5206\u6b67",
      },
      {
        tallies: { support: 1, caution: 1, oppose: 1, abstain: 0 },
        divergences: [],
        en: "Nightly MAGI Reading · No consensus",
        zh: "\u6df1\u591c\u7cbe\u8bfb\u4f1a \u00b7 \u4e09\u65b9\u5206\u6b67",
      },
      {
        tallies: { support: 0, caution: 0, oppose: 0, abstain: 3 },
        divergences: [],
        en: "Nightly MAGI Reading · No votes",
        zh: "\u6df1\u591c\u7cbe\u8bfb\u4f1a \u00b7 \u6682\u65e0\u8868\u51b3",
      },
    ];

    for (const scenario of scenarios) {
      const card: JuryVerdictCard = {
        ...sampleCard,
        jurors: baseMagiJurors,
        tallies: scenario.tallies,
        divergences: scenario.divergences,
      };
      const { container, unmount } = render(
        <JuryVerdictCardView card={card} />,
      );
      expect(
        container.querySelector('[data-magi-sync-badge="true"]'),
      ).toHaveTextContent(scenario.en);
      expect(
        container.querySelector('[data-magi-sync-badge="true"]'),
      ).not.toHaveTextContent("1/3 Consensus");
      expect(
        container.querySelector('[data-magi-sync-badge="true"]'),
      ).not.toHaveTextContent("0/3 Consensus");
      unmount();
    }

    await setLanguage("zh-CN");
    try {
      for (const scenario of scenarios) {
        const card: JuryVerdictCard = {
          ...sampleCard,
          jurors: baseMagiJurors,
          tallies: scenario.tallies,
          divergences: scenario.divergences,
        };
        const { container, unmount } = render(
          <JuryVerdictCardView card={card} />,
        );
        expect(
          container.querySelector('[data-magi-sync-badge="true"]'),
        ).toHaveTextContent(scenario.zh);
        unmount();
      }
    } finally {
      resetLanguageForTest();
    }
  });

  it("localizes Nightly MAGI Reading in zh-CN with zero exclamation marks", async () => {
    await setLanguage("zh-CN");
    try {
      const client: LocalJuryClient = {
        getGuardStatus: vi.fn().mockResolvedValue(sampleGuard),
        runDebate: vi.fn(),
        postRoomVerdict: vi.fn(),
      };
      render(
        <JuryComposerDialog
          client={client}
          initialTopic="MAGI zh-CN check"
          onClose={vi.fn()}
          roomId="room_1"
        />,
      );
      const magiBtn = screen.getByRole("button", {
        name: "\u6df1\u591c\u7cbe\u8bfb\u4f1a",
      });
      fireEvent.click(magiBtn);
      expect(
        screen.getByText(zhCN.localJury.juryMagiIsolationHint),
      ).toBeInTheDocument();
      for (const value of Object.values(zhCN.localJury)) {
        const texts =
          typeof value === "string" ? [value] : Object.values(value);
        for (const text of texts) {
          expect(text).not.toContain("!");
          expect(text).not.toContain("\uff01");
        }
      }
    } finally {
      resetLanguageForTest();
    }
  });

  it("synchronously scans against an explicit cloud channel override even while current shield channel is still local (P1-3)", async () => {
    const overview: PrivacyRouterOverview = {
      available: true,
      computer_id: "comp-1",
      gateway_healthy: true,
      glossary: [],
      pending_decisions: [],
      policy: {
        block_categories: ["EMAIL", "API_KEY"],
        mode: "strict",
      },
      recent_events: [],
      savings: {
        calls_local: 0,
        calls_remote: 0,
        estimated_saved_usd: 0,
        tokens_masked: 0,
      },
    } as unknown as PrivacyRouterOverview;
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSession: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePolicy: vi.fn(),
    } as unknown as PrivacyRouterClient;

    let syncedChecker:
      | ((
          body: string,
          channelOverride?: {
            readonly kind: "direct";
            readonly runtimeLabel: string;
          },
        ) => ReturnType<typeof previewAirlockRedaction>)
      | null = null;

    render(
      wrap(
        <ComposerPrivacyShield
          channelOverride={{ kind: "local" }}
          client={client}
          computerId="comp-1"
          draftBody="Reach out to alice@example.com"
          onDraftCheckerSync={(checker) => {
            syncedChecker = checker;
          }}
          roomId="room-local-to-cloud"
          tenantId="tenant-1"
        />,
      ),
    );

    await waitFor(() => {
      expect(syncedChecker).not.toBeNull();
      // Wait for overview policy (block_categories: ["EMAIL", "API_KEY"]) to hydrate into syncedChecker.
      expect(
        syncedChecker!("Reach out to alice@example.com", {
          kind: "direct",
          runtimeLabel: "OpenAI",
        }).policyMode,
      ).toBe("strict");
    });
    // Default local channel produces 0 blocks.
    expect(syncedChecker!("Reach out to alice@example.com").blockedCount).toBe(
      0,
    );
    // Synchronously overriding to direct cloud (e.g. immediately after local->cloud recovery switch)
    // MUST catch and block the sensitive email without waiting for a React passive effect re-sync!
    const cloudPreview = syncedChecker!("Reach out to alice@example.com", {
      kind: "direct",
      runtimeLabel: "OpenAI",
    });
    expect(cloudPreview.blockedCount).toBeGreaterThan(0);
    expect(cloudPreview.entityCounts.EMAIL).toBe(1);
  });
});
