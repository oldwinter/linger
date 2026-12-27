// @vitest-environment jsdom
import { StrictMode } from "react";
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

import type { EnterpriseSecurityPolicy } from "@/features/enterprise/enterprise-discovery";
import type {
  PrivacyRouterClient,
  PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { PrivacyAirlockSettingsPanel } from "@/features/privacy-router/privacy-shield-popover";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComposerPrivacyShield } from "./composer-privacy-shield";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockMessage,
  useRoomVolatileAirlockMessages,
} from "./volatile-airlock-store";

afterEach(() => {
  cleanup();
  purgeVolatileAirlockMessages();
  vi.restoreAllMocks();
});

const EMPTY_SAVINGS = {
  monthKey: "2026-12",
  referenceModelId: "gpt-5",
  month_saved_usd: 0,
  total_saved_tokens: 0,
  local_offload_ratio_pct: 0,
  month_cloud_spent_usd: 0,
  total_local_calls: 1,
  total_cloud_calls: 2,
  total_escalated_calls: 0,
  per_task: [],
  updated_at: "2026-12-25T10:00:00Z",
};

function sampleOverview(
  overrides: Partial<PrivacyRouterOverview> = {},
): PrivacyRouterOverview {
  return {
    computer_id: "comp-1",
    session_audit: {
      session_id: "sess-1",
      total_requests: 3,
      pseudonymized_count: 2,
      blocked_count: 1,
      allowed_count: 0,
      total_masked: 2,
      total_rehydrated: 1,
      entity_counts: { COMPANY: 1, PRIVATE_KEY: 1 },
      last_activity: "2026-12-25T10:00:00Z",
    },
    policy: {
      mode: "strict",
      block_categories: ["PRIVATE_KEY"],
      max_high_risk_before_block: 0,
      local_classifier_enabled: false,
      classifier_engine: "l1_only",
    },
    glossary: [
      { term: "Project Helios", category: "COMPANY", whole_word: true },
      { term: "Personal Alias", category: "COMPANY", whole_word: true },
    ],
    pending_decisions: [
      {
        decision_id: "dec-1",
        session_id: "sess-1",
        endpoint: "/v1/messages",
        reason: "blocked_category:PRIVATE_KEY",
        entity_counts: { PRIVATE_KEY: 1 },
        choices: ["pseudonymize_and_send", "fallback_local", "abort"],
        created_at: "2026-12-25T10:01:00Z",
      },
    ],
    recent_events: [],
    savings: EMPTY_SAVINGS,
    pricing_models: [],
    ...overrides,
  };
}

function makeLockedEnterprisePolicy(): EnterpriseSecurityPolicy {
  return {
    org_id: "org-ten-ent",
    tenant_id: "ten-ent",
    policy_version: 4,
    airgap_zero_egress: false,
    block_public_cloud_models: false,
    allowed_model_providers: [],
    allowed_egress_cidrs: [],
    allow_external_mcp: true,
    allowed_mcp_servers: [],
    allow_web_search: true,
    allow_mobile_relay: true,
    allow_skill_external_install: true,
    require_sso_login: false,
    max_session_ttl_hours: 72,
    audit_retention_days: 365,
    dlp_redact_secrets: true,
    locked_fields: ["privacy_min_mode", "privacy_org_glossary"],
    custom_rules: {
      network_mode: "unrestricted",
      privacy_airlock_locked: false,
      privacy_min_mode: "strict",
      privacy_required_block_categories: ["PRIVATE_KEY"],
      privacy_org_glossary: [
        { term: "Project Helios", category: "COMPANY", whole_word: true },
      ],
    },
    updated_at: "2026-12-25T10:00:00Z",
  };
}

function VolatileCountProbe({ roomId }: { roomId: string }) {
  const rows = useRoomVolatileAirlockMessages(roomId);
  return <span data-testid="volatile-count">{rows.length}</span>;
}

describe("ComposerPrivacyShield & PrivacyAirlockControls Enterprise org locks and mutation error loops", () => {
  it("enforces Enterprise org policy locks, disables locked controls, blocks downgrade/org-glossary removal, and never shows false Removed/Undo", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/enterprise/security-policy",
      () => makeLockedEnterprisePolicy(),
    );

    const updatePrivacyPolicy = vi.fn();
    const updateGlossary = vi.fn();
    const clientOverride: PrivacyRouterClient = {
      getOverview: vi.fn(async () => sampleOverview()),
      updatePrivacyPolicy,
      updateGlossary,
      purgeSessionVault: vi.fn(async () => undefined),
      submitDecision: vi.fn(async () => undefined),
      setReferenceModel: vi.fn(async () => EMPTY_SAVINGS),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ComposerPrivacyShield
            channelOverride={{
              kind: "protected",
              via: "byok",
            }}
            client={clientOverride}
            computerId="comp-1"
            draftBody=""
            roomId="room-1"
            teamHubClient={runtime.client}
            tenantId="ten-ent"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    // Org lock banner appears.
    await waitFor(() => {
      expect(document.querySelector("[data-privacy-org-lock]")).not.toBeNull();
    });

    // Modes below "strict" ("standard", "off") are disabled by org policy lock.
    const standardBtn = document.querySelector(
      '[data-policy-mode-option="standard"]',
    ) as HTMLButtonElement;
    const offBtn = document.querySelector(
      '[data-policy-mode-option="off"]',
    ) as HTMLButtonElement;
    expect(standardBtn.disabled).toBe(true);
    expect(offBtn.disabled).toBe(true);

    // Org-locked glossary term displays "Org locked" and omits remove button; personal term keeps remove button.
    const lockedTermItem = document.querySelector(
      '[data-privacy-org-locked-term="true"]',
    ) as HTMLElement;
    expect(lockedTermItem).not.toBeNull();
    expect(within(lockedTermItem).getByText("Project Helios")).toBeVisible();
    expect(within(lockedTermItem).getByText("Org locked")).toBeVisible();
    expect(
      screen.queryByRole("button", {
        name: /Remove glossary term Project Helios/i,
      }),
    ).toBeNull();
    expect(
      screen.getByRole("button", {
        name: /Remove glossary term Personal Alias/i,
      }),
    ).toBeVisible();
    expect(document.querySelector("[data-privacy-glossary-undo]")).toBeNull();
    expect(updatePrivacyPolicy).not.toHaveBeenCalled();
    expect(updateGlossary).not.toHaveBeenCalled();
  });

  it("surfaces explicit error alerts on all 4 mutation failure paths, never shows Removed/Undo on glossary error, and preserves volatile receipts when purgeSession rejects", async () => {
    recordVolatileAirlockMessage({
      roomId: "room-err",
      messageId: "msg-v1",
      originalText: "Secret token sk-1234",
      preview: {
        policyMode: "standard",
        segments: [],
        redactedText: "Secret token [API_KEY_1]",
        totalMasked: 1,
        blockedCount: 0,
        entityCounts: { API_KEY: 1 },
        truncatedScan: false,
      },
    });

    const clientOverride: PrivacyRouterClient = {
      getOverview: vi.fn(async () =>
        sampleOverview({
          policy: {
            mode: "standard",
            block_categories: ["PRIVATE_KEY"],
            max_high_risk_before_block: 0,
            local_classifier_enabled: false,
            classifier_engine: "l1_only",
          },
        }),
      ),
      updatePrivacyPolicy: vi.fn(async () => {
        throw new Error("Policy endpoint 500");
      }),
      updateGlossary: vi.fn(async () => {
        throw new Error("Glossary locked by policy");
      }),
      submitDecision: vi.fn(async () => {
        throw new Error("Decision expired");
      }),
      purgeSessionVault: vi.fn(async () => {
        throw new Error("Vault purge failed");
      }),
      setReferenceModel: vi.fn(async () => EMPTY_SAVINGS),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <VolatileCountProbe roomId="room-err" />
          <ComposerPrivacyShield
            channelOverride={{
              kind: "protected",
              via: "byok",
            }}
            client={clientOverride}
            computerId="comp-1"
            draftBody=""
            roomId="room-err"
            tenantId="ten-err"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("volatile-count")).toHaveTextContent("1");

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    // 1. updatePolicy failure -> inline alert shown.
    const strictBtn = document.querySelector(
      '[data-policy-mode-option="strict"]',
    ) as HTMLButtonElement;
    fireEvent.click(strictBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Policy endpoint 500/i,
    );

    // 2. updateGlossary failure -> inline alert shown AND NO "Removed · Undo" banner!
    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove glossary term Personal Alias/i,
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Glossary locked by policy/i,
    );
    expect(document.querySelector("[data-privacy-glossary-undo]")).toBeNull();

    // 3. submitDecision failure -> inline alert shown.
    fireEvent.click(screen.getByRole("button", { name: /Fallback to local/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Decision expired/i,
    );

    // 4. purgeSession failure -> inline alert shown AND volatile receipts remain intact!
    const purgeTrigger = document.querySelector(
      "[data-privacy-purge-vault]",
    ) as HTMLButtonElement;
    fireEvent.click(purgeTrigger);
    const confirmDialog = await screen.findByRole("dialog", {
      name: /Purge session vault/i,
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: /Purge|Clear/i }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Vault purge failed/i,
    );
    expect(screen.getByTestId("volatile-count")).toHaveTextContent("1");
  });

  it("PrivacyAirlockSettingsPanel never renders Removed/Undo when glossary removal is rejected", async () => {
    render(
      <PrivacyAirlockSettingsPanel
        glossary={[
          { term: "Personal Term", category: "COMPANY", whole_word: true },
        ]}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={vi.fn(async () => false)}
        pendingDecisions={[]}
        policy={{
          mode: "standard",
          block_categories: ["PRIVATE_KEY"],
          max_high_risk_before_block: 0,
          local_classifier_enabled: false,
        }}
        sessionAudit={sampleOverview().session_audit}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove glossary term Personal Term/i,
      }),
    );
    await waitFor(() => {
      expect(document.querySelector("[data-privacy-glossary-undo]")).toBeNull();
    });
  });

  it("returns null under StrictMode when idle with policy off or no sensitive match and no pending decision", async () => {
    const clientOverride: PrivacyRouterClient = {
      getOverview: vi.fn(async () =>
        sampleOverview({
          pending_decisions: [],
          policy: {
            mode: "off",
            block_categories: [],
            max_high_risk_before_block: 0,
            local_classifier_enabled: false,
            classifier_engine: "l1_only",
          },
        }),
      ),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision: vi.fn(),
      setReferenceModel: vi.fn(),
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ComposerPrivacyShield
              channelOverride={{ kind: "protected", via: "byok" }}
              client={clientOverride}
              computerId="comp-1"
              draftBody=""
              roomId="room-idle-off"
              tenantId="ten-1"
            />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(clientOverride.getOverview).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });
});
