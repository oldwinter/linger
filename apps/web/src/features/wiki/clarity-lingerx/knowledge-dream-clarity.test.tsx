import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearTeamHubQueries,
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";

import type {
  PersonalMomentsEdition,
  PersonalPulseDreamCurationStatus,
} from "@/features/personal-pulse/queries";
import { personalPulseV2Messages as v2m } from "@/features/personal-pulse/v2-lingerx/personal-pulse-v2.messages";
import { LivePanelBlockView } from "@/features/pinned-widgets/live-panel-blocks";
import { LivePanelCard } from "@/features/pinned-widgets/live-panel-card";
import type { PinnedWidget } from "@/features/pinned-widgets/pinned-widgets-api";
import { PinnedWidgetsPage } from "@/features/pinned-widgets/pinned-widgets-page";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  RecoverySnapshotListResponse,
  VaultMirrorClient,
  VaultMirrorTreeResponse,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { VaultRecoveryPage } from "@/features/vault-recovery/vault-recovery-page";
import { WikiHomePage } from "@/features/wiki/wiki-home-page";
import {
  serveWikiDocuments,
  wikiDocument,
} from "@/features/wiki/wiki.test-support";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { DreamCurationCard } from "./dream-curation-card";
import {
  deriveDreamCurationSummary,
  extractSafeUnicodeInitials,
  parseValidRecoveryTriggerParam,
  sanitizeDreamExcerpt,
} from "./dream-curation-model";
import { knowledgeDreamClarityMessages as m } from "./knowledge-dream-clarity.messages";

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function makeCurationStatus(
  overrides: Partial<PersonalPulseDreamCurationStatus> = {},
): PersonalPulseDreamCurationStatus {
  return {
    active_proactive_rules: 2,
    auto_nightly_enabled: true,
    clues_count: 2,
    dreaming_rules: [
      {
        id: "rule_1",
        source: "learned",
        status: "active",
        text: "Keep weekly notes concise",
      },
      {
        id: "rule_2",
        source: "learned",
        status: "active",
        text: "Group architecture notes under ADRs",
      },
      {
        id: "rule_3",
        source: "learned",
        status: "shadow",
        text: "Remind before archiving stale runbooks",
      },
    ],
    generating: false,
    last_synthesized_at: "2026-12-20T06:00:00.000Z",
    local_morning_hour: 7,
    shadow_proactive_rules: 1,
    timezone: "UTC",
    ...overrides,
  };
}

function makeEdition(
  overrides: Partial<PersonalMomentsEdition> = {},
): PersonalMomentsEdition {
  return {
    clues_count: 2,
    dreaming_rules: [
      {
        id: "rule_1",
        source: "learned",
        status: "active",
        text: "Keep weekly notes concise",
      },
      {
        id: "rule_2",
        source: "learned",
        status: "active",
        text: "Group architecture notes under ADRs",
      },
      {
        id: "rule_3",
        source: "learned",
        status: "shadow",
        text: "Remind before archiving stale runbooks",
      },
    ],
    edition_slot: "morning",
    focus_priorities: [],
    generated_at: "2026-12-20T06:00:00.000Z",
    headline: "Morning brief",
    metrics: {
      active_goals: 1,
      active_proactive_rules: 2,
      completed_work_items: 2,
      fresh_ideas: 1,
      locked_contracts: 0,
      verified_checkpoints: 1,
    },
    moments: [],
    reference_day: "2026-12-20",
    summary_narration: "Workspace notes are organized.",
    ...overrides,
  };
}

function makeSnapshots(
  overrides: Partial<RecoverySnapshotListResponse> = {},
): RecoverySnapshotListResponse {
  return {
    has_more: false,
    items: [
      {
        asset_count: 14,
        assets_summary: ["wiki/projects/atlas.md"],
        composite_sha256: "a".repeat(64),
        created_at: "2026-12-20T03:05:00.000Z",
        id: "snap_nightly_1",
        note: "Nightly curation: distilled 4 workspace takeaways",
        pinned: false,
        redaction_count: 0,
        scope: "workspace",
        total_bytes: 58320,
        trigger: "nightly_dreaming",
      },
    ],
    total_bytes: 58320,
    total_count: 1,
    ...overrides,
  };
}

type InterfaceContextValue = Parameters<
  typeof InterfaceContext.Provider
>[0]["value"];

function makeInterfaceContextValue(simple: boolean): InterfaceContextValue {
  return {
    mode: simple ? "simple" : "expert",
    simple,
  } as unknown as InterfaceContextValue;
}

function createQueryClient(options?: { readonly seedAuth?: boolean }) {
  const client = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
  if (options?.seedAuth !== false) {
    client.setQueryData(teamHubSessionQueryKey, {
      account_id: "acc_wiki_default",
      created_at: "2026-12-27T00:00:00Z",
      expires_at: "2027-01-27T00:00:00Z",
      id: "sess_wiki_default",
    });
    client.setQueryData(teamHubIdentityQueryKey, {
      account: {
        created_at: "2026-12-01T00:00:00Z",
        display_name: "Wiki User",
        email: "wiki@example.test",
        id: "acc_wiki_default",
        updated_at: "2026-12-01T00:00:00Z",
      },
      actors: [],
    });
  }
  return client;
}

function makeMockVaultClient(): {
  client: VaultMirrorClient;
  listSnapshotsSpy: ReturnType<typeof vi.fn>;
} {
  const listSnapshotsSpy = vi.fn().mockResolvedValue(makeSnapshots());
  const tree: VaultMirrorTreeResponse = {
    entries: [],
    status: {
      auto_sync: true,
      conflict_count: 0,
      file_count: 14,
      is_local_installation: true,
      last_synced_at: "2026-12-20T03:05:00.000Z",
      local_mirror_path: "/Users/alex/.lingerx/vault-mirror/ten_1",
      local_recovery_path: "/Users/alex/.lingerx/local-recovery/ten_1",
      owner_actor_id: "act_owner",
      pending_external_edits: 0,
      policy: {
        auto_sync: true,
        debounce_ms: 1500,
        max_snapshots: 200,
        max_total_bytes: 100 * 1024 * 1024,
        retention_days: 30,
      },
      recovery_total_bytes: 58320,
      redaction_count: 0,
      snapshot_count: 1,
      tenant_id: "ten_1",
      total_mirror_bytes: 58320,
    },
  };
  const client = {
    applyEdits: vi.fn(),
    createSnapshot: vi.fn(),
    deleteSnapshot: vi.fn(),
    diffSnapshot: vi.fn(),
    discardEdits: vi.fn(),
    downloadArchive: vi.fn(),
    getFile: vi.fn(),
    getSnapshot: vi.fn(),
    getStatus: vi.fn().mockResolvedValue(tree.status),
    getTree: vi.fn().mockResolvedValue(tree),
    listSnapshots: listSnapshotsSpy,
    restoreSnapshot: vi.fn(),
    syncNow: vi.fn(),
    updateSettings: vi.fn(),
    updateSnapshot: vi.fn(),
  } as unknown as VaultMirrorClient;
  return { client, listSnapshotsSpy };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dream-curation-model pure functions", () => {
  it("runs sanitizeDreamExcerpt in linear O(n) time on 10,000+ char inputs", () => {
    const repeated = "dream ".repeat(2000);
    const controlHeavy = "\t\n\u200b".repeat(3500) + "summary";

    const startA = performance.now();
    const outA = sanitizeDreamExcerpt(repeated, 96);
    const elapsedA = performance.now() - startA;

    const startB = performance.now();
    const outB = sanitizeDreamExcerpt(controlHeavy, 96);
    const elapsedB = performance.now() - startB;

    expect(elapsedA).toBeLessThan(500);
    expect(elapsedB).toBeLessThan(500);
    expect(outA.endsWith("\u2026")).toBe(true);
    expect([...outA].length).toBeLessThanOrEqual(97);
    expect(outB).toBe("summary");
  });

  it("preserves non-BMP emojis without splitting surrogate pairs and strips lone surrogates", () => {
    const emojiPlan = "\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0F Plan";
    const rocketAlpha = "\u{1F680} Alpha";
    const loneSurrogate = "\uD83Dorphan";

    const initPlan = extractSafeUnicodeInitials(emojiPlan);
    const initRocket = extractSafeUnicodeInitials(rocketAlpha);
    const initLone = extractSafeUnicodeInitials(loneSurrogate);
    const initEmpty = extractSafeUnicodeInitials("\u0000\u200b   ");

    expect(initPlan).toBe("\u{1F680}P");
    expect(initRocket).toBe("\u{1F680}A");
    expect(initLone).toBe("OR");
    expect(initEmpty).toBe("?");
    expect(hasLoneSurrogate(initPlan)).toBe(false);
    expect(hasLoneSurrogate(initRocket)).toBe(false);
    expect(hasLoneSurrogate(initLone)).toBe(false);
    expect(initPlan).not.toContain("\uFFFD");

    const cleanEmoji = sanitizeDreamExcerpt(emojiPlan, 64);
    const cleanLone = sanitizeDreamExcerpt(loneSurrogate, 64);
    expect(cleanEmoji).toBe(emojiPlan);
    expect(cleanLone).toBe("orphan");
    expect(hasLoneSurrogate(cleanEmoji)).toBe(false);
    expect(hasLoneSurrogate(cleanLone)).toBe(false);
    expect(cleanLone).not.toContain("\uFFFD");
  });

  it("redacts glued env vars, header assignments, standalone prefixes, JWTs, and PEM private keys", () => {
    const gluedCases: readonly [string, string][] = [
      ["OPENAI_API_KEY=sk-proj-1234567890abcdef", "sk-proj"],
      ['OPENAI_API_KEY="sk-proj-1234567890abcdef"', "sk-proj"],
      ["GITHUB_TOKEN=ghp_1234567890abcdef123456", "ghp_"],
      ["AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
      ["DB_PASSWORD=hunter2_secret", "hunter2_secret"],
      ["(DB_PASSWORD=hunter2_secret)", "hunter2_secret"],
      ["MY_SECRET=super_secret_val_999", "super_secret_val_999"],
      ["X-Custom:sk-proj-1234567890abcdef", "sk-proj"],
    ];
    for (const [input, secretFragment] of gluedCases) {
      const sanitized = sanitizeDreamExcerpt(`Saved ${input} note`);
      expect(sanitized).toContain("[redacted]");
      expect(sanitized).not.toContain(secretFragment);
    }

    const standaloneSecrets = [
      "sk-proj-1234567890abcdef",
      "sk_live_1234567890abcdef",
      "rk_live_1234567890abcdef",
      "pk_live_1234567890abcdef",
      "ghp_1234567890abcdef123456",
      "gho_1234567890abcdef123456",
      "ghu_1234567890abcdef123456",
      "ghs_1234567890abcdef123456",
      "ghr_1234567890abcdef123456",
      "github_pat_11ABCDEF0123456789",
      "glpat-1234567890abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "ASIAIOSFODNN7EXAMPLE",
      "npm_1234567890abcdef123456",
      "whsec_1234567890abcdef123456",
      "xoxb-1234567890-abcdef",
      "xoxp-1234567890-abcdef",
      "AIzaSyD-1234567890abcdef",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature",
    ];
    for (const secret of standaloneSecrets) {
      const sanitized = sanitizeDreamExcerpt(`Found ${secret} in note`);
      expect(sanitized).toBe("Found [redacted] in note");
      expect(sanitized).not.toContain(secret.slice(0, 8));
    }

    const pemInput =
      "Key -----BEGIN PRIVATE KEY----- MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj -----END PRIVATE KEY----- done";
    const pemSanitized = sanitizeDreamExcerpt(pemInput);
    expect(pemSanitized).toBe("Key [redacted] done");
    expect(pemSanitized).not.toContain("BEGIN PRIVATE KEY");
    expect(pemSanitized).not.toContain("MIIEvQ");

    const pemNoEnd =
      "-----BEGIN RSA PRIVATE KEY----- MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj";
    const pemNoEndSanitized = sanitizeDreamExcerpt(pemNoEnd);
    expect(pemNoEndSanitized).toBe("[redacted]");
    expect(pemNoEndSanitized).not.toContain("BEGIN");
    expect(pemNoEndSanitized).not.toContain("MIIEvQ");
  });

  it("redacts multi-protocol Authorization headers, short Bearer tokens, and space-separated sensitive pairs", () => {
    const authCases: readonly [string, string][] = [
      ["Authorization: Bearer abcdef1", "abcdef1"],
      ["Authorization : Bearer abcdef1", "abcdef1"],
      ["Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["Authorization: Token tok_123456", "tok_123456"],
      ["Authorization: Digest username=admin", "username=admin"],
      ["Authorization: OAuth oauth_tok_123", "oauth_tok_123"],
      ["Authorization: ApiKey key_123456", "key_123456"],
      [
        "Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261220/us-east-1/s3/aws4_request, Signature=deadbeef1234",
        "AKIAIOSFODNN7EXAMPLE",
      ],
      ["Bearer abcdef1", "abcdef1"],
      ["Auth header Bearer eyJhbGciOiJIUzI1NiJ9_secret ok", "eyJhbGci"],
    ];
    for (const [input, secretFragment] of authCases) {
      const sanitized = sanitizeDreamExcerpt(input);
      expect(sanitized).toContain("[redacted]");
      expect(sanitized).not.toContain(secretFragment);
    }

    const spacedPairs: readonly [string, string][] = [
      ["api_key: mykey_12345", "mykey_12345"],
      ["password: hunter2_secret", "hunter2_secret"],
      ["token: tok_99999", "tok_99999"],
      ["secret: sec_99999", "sec_99999"],
      ["x-api-key: key_999", "key_999"],
      ["x-auth-token: tok_888", "tok_888"],
      ["private_key: priv_777", "priv_777"],
      ["client_secret: csec_666", "csec_666"],
      ["api_key = mykey_12345", "mykey_12345"],
    ];
    for (const [input, secretFragment] of spacedPairs) {
      const sanitized = sanitizeDreamExcerpt(`Check ${input} ok`);
      expect(sanitized).toContain("[redacted]");
      expect(sanitized).not.toContain(secretFragment);
    }
  });

  it("redacts URL embedded credentials, colon-less PAT URLs, query params, and fragments", () => {
    const urlCases: readonly [string, string][] = [
      ["https://admin:superpass123@db.acme.example/export", "superpass123"],
      [
        "https://ghp_1234567890abcdef@github.com/org/repo.git",
        "ghp_1234567890abcdef",
      ],
      [
        "https://glpat-1234567890abcdef@gitlab.com/org/repo.git",
        "glpat-1234567890abcdef",
      ],
      ["https://api.example.com/hook?key=whsec_1234567890", "whsec_1234567890"],
      [
        "https://api.example.com/v1?auth=eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.sig",
        "eyJhbGci",
      ],
      ["https://app.example.com/cb#access_token=topsecret999", "topsecret999"],
      [
        "https://api.example.com/v1?token=sk-proj-abc%2Fdef123456",
        "sk-proj-abc",
      ],
      ["https://api.example.com/v1?auth=Bearer%20abcdef1", "abcdef1"],
      [
        "[export](https://admin:superpass123@db.acme.example/export)",
        "superpass123",
      ],
    ];
    for (const [input, secretFragment] of urlCases) {
      const sanitized = sanitizeDreamExcerpt(`Link ${input} saved`);
      expect(sanitized).toBe("Link [redacted] saved");
      expect(sanitized).not.toContain(secretFragment);
    }
  });

  it("never leaks half-secrets across the maxCodePoints truncation boundary", () => {
    const urlBoundary = sanitizeDreamExcerpt(
      `${"A".repeat(78)} https://admin:superpass123@db.acme.example/export`,
      96,
    );
    expect(urlBoundary).not.toContain("super");
    expect(urlBoundary).not.toContain("sup");
    expect(urlBoundary).not.toContain("admin:");

    const tightUrlBoundary = sanitizeDreamExcerpt(
      `${"A".repeat(90)} https://admin:superpass123@db.acme.example/export`,
      96,
    );
    expect(tightUrlBoundary).not.toContain("http");
    expect(tightUrlBoundary).not.toContain("admin");
    expect(tightUrlBoundary).not.toContain("sup");
    expect(tightUrlBoundary.endsWith("\u2026")).toBe(true);

    const authBoundary = sanitizeDreamExcerpt(
      `${"A".repeat(76)} Authorization: Bearer supersecret99`,
      96,
    );
    expect(authBoundary).not.toContain("super");

    const spacedKeyBoundary = sanitizeDreamExcerpt(
      `${"A".repeat(82)} api_key: supersecret99`,
      96,
    );
    expect(spacedKeyBoundary).not.toContain("super");

    const gluedBoundary = sanitizeDreamExcerpt(
      `${"A".repeat(82)} OPENAI_API_KEY=sk-proj-secret999999`,
      96,
    );
    expect(gluedBoundary).not.toContain("sk-proj");
    expect(gluedBoundary).not.toContain("secret");
  });

  it("preserves benign config pairs, emails, SSH URLs, and normal snapshot notes with zero false positives", () => {
    const safeInputs = [
      "mode=strict",
      "timeout=30s",
      "port=8080",
      "https://example.com?contact=alice@acme.example",
      "ssh://git@github.com/org/repo.git",
      "alice@acme.example",
      "Nightly consolidation of 4 project notes",
      "Nightly curation: consolidated design token guidelines",
    ];
    for (const input of safeInputs) {
      expect(sanitizeDreamExcerpt(input)).toBe(input);
    }
  });

  it("runs sanitizeDreamExcerpt in linear O(n) time on 50,000-char adversarial inputs", () => {
    const oversizedUrl = `https://admin:pass@${"a".repeat(50_000)}.example`;
    const oversizedAssignment = `OPENAI_API_KEY=${"x".repeat(50_000)}`;
    const oversizedPem = `-----BEGIN PRIVATE KEY----- ${"MIIEvQIB".repeat(6000)} -----END PRIVATE KEY-----`;
    const oversizedParams = `https://api.example.com/v1?${"a=1&".repeat(12_000)}token=secret999`;

    const start = performance.now();
    const r1 = sanitizeDreamExcerpt(oversizedUrl, 96);
    const r2 = sanitizeDreamExcerpt(oversizedAssignment, 96);
    const r3 = sanitizeDreamExcerpt(oversizedPem, 96);
    const r4 = sanitizeDreamExcerpt(oversizedParams, 96);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(500);
    expect(r1).toBe("[redacted]");
    expect(r2).toBe("[redacted]");
    expect(r3).toBe("[redacted]");
    expect(r4).toBe("[redacted]");
  });

  it("validates recovery trigger query parameters strictly against the allowlist", () => {
    expect(parseValidRecoveryTriggerParam("nightly_dreaming")).toBe(
      "nightly_dreaming",
    );
    expect(parseValidRecoveryTriggerParam("  manual  ")).toBe("manual");
    expect(parseValidRecoveryTriggerParam("../../bad")).toBe("");
    expect(parseValidRecoveryTriggerParam("javascript:alert(1)")).toBe("");
    expect(parseValidRecoveryTriggerParam(null)).toBe("");
    expect(parseValidRecoveryTriggerParam(undefined)).toBe("");
  });

  it("projects all 4 discriminated states in deriveDreamCurationSummary", () => {
    expect(deriveDreamCurationSummary({}).kind).toBe("loading");
    expect(deriveDreamCurationSummary({ runtimeAvailable: false }).kind).toBe(
      "unavailable",
    );
    expect(
      deriveDreamCurationSummary({
        editionError: new Error("500"),
        snapshotsError: new Error("500"),
      }).kind,
    ).toBe("unavailable");

    const quiet = deriveDreamCurationSummary({
      edition: makeEdition({ clues_count: 0, dreaming_rules: [] }),
      snapshots: makeSnapshots({ items: [], total_count: 0 }),
    });
    expect(quiet.kind).toBe("quiet_empty");

    const active = deriveDreamCurationSummary({
      edition: makeEdition(),
      snapshots: makeSnapshots(),
    });
    expect(active.kind).toBe("active");
    if (active.kind === "active") {
      expect(active.activeRuleCount).toBe(2);
      expect(active.shadowRuleCount).toBe(1);
      expect(active.cluesCount).toBe(2);
      expect(active.nightlySnapshotCount).toBe(1);
      expect(active.latestSnapshotAssetCount).toBe(14);
      expect(active.latestSnapshotNote).toContain("distilled 4 workspace");
    }
    const activeFromStatus = deriveDreamCurationSummary({
      curationStatus: makeCurationStatus({
        auto_nightly_enabled: false,
        dreaming_rules:
          null as unknown as PersonalPulseDreamCurationStatus["dreaming_rules"],
      }),
      snapshots: makeSnapshots(),
    });
    expect(activeFromStatus.kind).toBe("active");
    if (activeFromStatus.kind === "active") {
      expect(activeFromStatus.activeRuleCount).toBe(2);
      expect(activeFromStatus.shadowRuleCount).toBe(1);
      expect(activeFromStatus.cluesCount).toBe(2);
      expect(activeFromStatus.autoNightlyEnabled).toBe(false);
      expect(activeFromStatus.localMorningHour).toBe(7);
    }
  });
});

describe("DreamCurationCard states, modes, degradation, and tenant isolation", () => {
  function renderCard({
    runtime,
    simple,
    tenantId = "ten_1",
    queryClient = createQueryClient(),
  }: {
    runtime?: ReturnType<typeof createTestTeamHubRuntime>;
    simple: boolean;
    tenantId?: string;
    queryClient?: QueryClient;
  }) {
    const content = (
      <InterfaceContext.Provider value={makeInterfaceContextValue(simple)}>
        <MemoryRouter>
          <DreamCurationCard tenantId={tenantId} />
        </MemoryRouter>
      </InterfaceContext.Provider>
    );
    return {
      queryClient,
      ...render(
        <QueryClientProvider client={queryClient}>
          {runtime ? (
            <TeamHubRuntimeProvider runtime={runtime}>
              {content}
            </TeamHubRuntimeProvider>
          ) : (
            content
          )}
        </QueryClientProvider>,
      ),
    };
  }

  it("renders Simple active state via /dream-curation-status with calm dot, plain language, zero /moments calls, and read-only link", async () => {
    const runtime = createTestTeamHubRuntime();
    let momentsCalls = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => {
        momentsCalls += 1;
        return makeEdition();
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => makeCurationStatus(),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      makeSnapshots(),
    );

    renderCard({ runtime, simple: true, tenantId: "ten_1" });

    const card = await screen.findByTestId("wiki-dream-curation-card");
    expect(card.tagName).toBe("SECTION");
    expect(card).not.toHaveAttribute("role", "status");
    expect(within(card).queryByRole("status")).toBeNull();
    expect(momentsCalls).toBe(0);

    const dot = card.querySelector("[data-calm-status='online']");
    expect(dot).not.toBeNull();
    expect(card).toHaveTextContent(translate(m.simpleRunningTitle));
    expect(card).toHaveTextContent(
      translate(v2m.wikiDreamAutoNightlySchedule, { time: "07:00" }),
    );
    expect(card.textContent).not.toMatch(
      /dreaming_rules|clues_count|nightly_dreaming/i,
    );

    const link = within(card).getByRole("link", {
      name: translate(m.viewSnapshotsLink),
    });
    expect(link).toHaveAttribute(
      "href",
      "/t/ten_1/settings/recovery?tab=snapshots&trigger=nightly_dreaming",
    );
    expect(link).not.toHaveAttribute("data-voice-risk");
  });

  it("renders Expert active state with rule counts, clues, snapshot metadata, note excerpt, and both links", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => makeCurationStatus(),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      makeSnapshots(),
    );

    renderCard({ runtime, simple: false, tenantId: "ten_1" });

    const card = await screen.findByTestId("wiki-dream-curation-card");
    expect(card.tagName).toBe("SECTION");
    expect(within(card).queryByRole("status")).toBeNull();
    expect(card).toHaveTextContent("2 active rules");
    expect(card).toHaveTextContent("1 observing");
    expect(card).toHaveTextContent("2 queued clues");
    expect(card).toHaveTextContent("14 files");
    expect(card).toHaveTextContent(
      "Nightly curation: distilled 4 workspace takeaways",
    );
    expect(card.querySelector(".tabular-nums")).not.toBeNull();

    const snapshotsLink = within(card).getByRole("link", {
      name: translate(m.viewSnapshotsLink),
    });
    const rulesLink = within(card).getByRole("link", {
      name: translate(m.manageRulesLink),
    });
    expect(snapshotsLink).toHaveAttribute(
      "href",
      "/t/ten_1/settings/recovery?tab=snapshots&trigger=nightly_dreaming",
    );
    expect(rulesLink).toHaveAttribute("href", "/t/ten_1/settings/my-rules");
    expect(snapshotsLink).not.toHaveAttribute("data-voice-risk");
    expect(rulesLink).not.toHaveAttribute("data-voice-risk");
  });

  it("renders paused schedule and handles Go null dreaming_rules cleanly when auto_nightly_enabled is false", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () =>
        makeCurationStatus({
          active_proactive_rules: 1,
          auto_nightly_enabled: false,
          clues_count: 0,
          dreaming_rules:
            null as unknown as PersonalPulseDreamCurationStatus["dreaming_rules"],
          shadow_proactive_rules: 0,
        }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      makeSnapshots({ items: [], total_count: 0 }),
    );

    renderCard({ runtime, simple: true, tenantId: "ten_1" });

    const card = await screen.findByTestId("wiki-dream-curation-card");
    expect(card).toHaveTextContent(translate(v2m.wikiDreamAutoNightlyPaused));
    expect(within(card).queryByRole("status")).toBeNull();
  });

  it("renders gentle quiet_empty standby state when both endpoints return zero activity", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () =>
        makeCurationStatus({
          active_proactive_rules: 0,
          clues_count: 0,
          dreaming_rules: [],
          shadow_proactive_rules: 0,
        }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      makeSnapshots({ items: [], total_count: 0 }),
    );

    renderCard({ runtime, simple: true, tenantId: "ten_1" });

    const card = await screen.findByTestId("wiki-dream-curation-card");
    expect(card).toHaveAttribute("data-dream-state", "quiet_empty");
    expect(card.querySelector("[data-calm-status='idle']")).not.toBeNull();
    expect(card).toHaveTextContent(translate(m.simpleIdleTitle));
  });

  it("degrades partially without red error banner when snapshots endpoint fails", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => makeCurationStatus(),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      teamHubErrorResponse(500, "INTERNAL", "Snapshots offline"),
    );

    renderCard({ runtime, simple: false, tenantId: "ten_1" });

    const card = await screen.findByTestId("wiki-dream-curation-card");
    expect(card).toHaveTextContent("2 active rules");
    await waitFor(() =>
      expect(card).toHaveTextContent(translate(m.expertSnapshotUnavailable)),
    );
    expect(within(card).queryByRole("alert")).toBeNull();
  });

  it("degrades silently to null when both endpoints fail or runtime is absent", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => teamHubErrorResponse(500, "INTERNAL", "Status offline"),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      teamHubErrorResponse(404, "NOT_FOUND", "Snapshots unavailable"),
    );

    const { container } = renderCard({
      runtime,
      simple: false,
      tenantId: "ten_1",
    });
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement();
    });

    const noRuntime = renderCard({ simple: true, tenantId: "ten_1" });
    expect(noRuntime.container).toBeEmptyDOMElement();
  });

  it("never flashes stale tenant-a metrics when switching to tenant-b", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveTenantBStatus:
      | ((val: PersonalPulseDreamCurationStatus) => void)
      | null = null;
    let resolveTenantBSnapshots:
      | ((val: RecoverySnapshotListResponse) => void)
      | null = null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      ({ params }) => {
        if (params.tenantId === "tenant-a") {
          return makeCurationStatus({
            active_proactive_rules: 3,
            clues_count: 5,
            dreaming_rules: [
              { id: "r1", source: "learned", status: "active", text: "A1" },
              { id: "r2", source: "learned", status: "active", text: "A2" },
              { id: "r3", source: "learned", status: "active", text: "A3" },
            ],
            shadow_proactive_rules: 0,
          });
        }
        return new Promise<PersonalPulseDreamCurationStatus>((resolve) => {
          resolveTenantBStatus = resolve;
        });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/recovery/snapshots",
      ({ params }) => {
        if (params.tenantId === "tenant-a") {
          return makeSnapshots();
        }
        return new Promise<RecoverySnapshotListResponse>((resolve) => {
          resolveTenantBSnapshots = resolve;
        });
      },
    );

    const queryClient = createQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
            <MemoryRouter>
              <DreamCurationCard tenantId="tenant-a" />
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const cardA = await screen.findByTestId("wiki-dream-curation-card");
    expect(cardA).toHaveTextContent("3 active rules");
    expect(cardA).toHaveTextContent("5 queued clues");

    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
            <MemoryRouter>
              <DreamCurationCard tenantId="tenant-b" />
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Immediately while tenant-b is loading, tenant-a data must NOT flash.
    expect(screen.queryByTestId("wiki-dream-curation-card")).toBeNull();
    expect(screen.queryByText("3 active rules")).toBeNull();

    await waitFor(() => {
      expect(resolveTenantBStatus).not.toBeNull();
      expect(resolveTenantBSnapshots).not.toBeNull();
    });

    await act(async () => {
      resolveTenantBStatus?.(
        makeCurationStatus({
          active_proactive_rules: 0,
          clues_count: 0,
          dreaming_rules: [],
          shadow_proactive_rules: 0,
        }),
      );
      resolveTenantBSnapshots?.(makeSnapshots({ items: [], total_count: 0 }));
    });

    const cardB = await screen.findByTestId("wiki-dream-curation-card");
    expect(cardB).toHaveAttribute("data-dream-state", "quiet_empty");
    expect(cardB).toHaveTextContent("0 active rules");
    expect(cardB).not.toHaveTextContent("3 active rules");
  });
});

describe("cross-tenant isolation, visual hierarchy, and voice-risk markers across modified pages", () => {
  it("WikiHomePage uses bg-app-canvas, resets search on tenantId change, marks page refresh voice-risk=never, and has zero pulse", async () => {
    const runtime = createTestTeamHubRuntime();
    serveWikiDocuments(runtime).mockImplementation(({ params }) => {
      const tid = params.tenantId ?? "tenant-a";
      const page = wikiDocument(`doc-${tid}`, "Launch.md", "wiki_page");
      page.tenant_id = tid;
      page.owner = { ...page.owner, tenant_id: tid };
      page.creator = { ...page.creator, tenant_id: tid };
      page.from[0]!.page_key = "projects/launch.md";
      return {
        items: [page],
        page: { has_more: false },
      };
    });
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => makeCurationStatus(),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/recovery/snapshots", () =>
      makeSnapshots(),
    );

    let navigateFn: ((to: string) => void) | null = null;
    function RouteHarness({ children }: { children: ReactNode }) {
      const navigate = useNavigate();
      navigateFn = (to) => {
        void navigate(to);
      };
      return <>{children}</>;
    }

    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider value={makeInterfaceContextValue(true)}>
            <MemoryRouter
              initialEntries={["/t/tenant-a/library/wiki?tab=wiki"]}
            >
              <RouteHarness>
                <Routes>
                  <Route
                    element={<WikiHomePage />}
                    path="/t/:tenantId/library/wiki"
                  />
                </Routes>
              </RouteHarness>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const searchInput = await screen.findByRole("searchbox");
    const main = container.querySelector("main");
    expect(main?.className).toContain("bg-app-canvas");
    expect(container.querySelector(".animate-pulse, .animate-ping")).toBeNull();

    const refreshBtn = screen.getByRole("button", { name: "Refresh Launch" });
    expect(refreshBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.change(searchInput, { target: { value: "Launch" } });
    expect(searchInput).toHaveValue("Launch");

    await act(async () => {
      navigateFn?.("/t/tenant-b/library/wiki?tab=wiki");
    });

    await waitFor(() => {
      expect(screen.getByRole("searchbox")).toHaveValue("");
    });
  });

  it("PinnedWidgetsPage uses bg-app-canvas, resets creator/banner on tenant change, flattens LivePanelBlockView, and sets voice-risk=never on mutating controls", async () => {
    const runtime = createTestTeamHubRuntime();
    const htmlWidget: PinnedWidget = {
      created_at: "2026-12-19T00:00:00Z",
      desktop_pinned: true,
      html_fragment: "<p>Snapshot</p>",
      id: "wid_html_1",
      owner_actor_id: "act_owner",
      panel_kind: "widget",
      size_preset: "medium",
      source_message_id: "msg_1",
      source_room_id: "room_1",
      summary_json: {},
      tenant_id: "tenant-a",
      title: "Status Tile",
      updated_at: "2026-12-20T00:00:00Z",
    };
    const liveWidget: PinnedWidget = {
      created_at: "2026-12-19T00:00:00Z",
      desktop_pinned: false,
      dock_home: false,
      dock_sidebar: false,
      html_fragment: "",
      id: "wid_live_1",
      owner_actor_id: "act_owner",
      panel_kind: "live_panel",
      panel_spec: {
        blocks: [
          {
            body: "Flat surface check",
            id: "blk_1",
            kind: "markdown_note",
            replies: [],
            title: "Briefing Note",
          },
        ],
        template_kind: "daily_todo",
        version: 1,
      },
      refresh_status: "idle",
      size_preset: "wide",
      source_message_id: "msg_2",
      source_room_id: "room_1",
      summary_json: {},
      tenant_id: "tenant-a",
      title: "Focus Panel",
      updated_at: "2026-12-20T00:00:00Z",
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/pinned-widgets",
      ({ params }) => ({
        desktop_pinned_count: 1,
        items: params.tenantId === "tenant-a" ? [liveWidget, htmlWidget] : [],
        max_desktop_pinned: 4,
        max_widgets: 20,
      }),
    );

    let navigateFn: ((to: string) => void) | null = null;
    function RouteHarness({ children }: { children: ReactNode }) {
      const navigate = useNavigate();
      navigateFn = (to) => {
        void navigate(to);
      };
      return <>{children}</>;
    }

    const { container } = render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/library/pinned-cards"]}>
            <RouteHarness>
              <Routes>
                <Route
                  element={<PinnedWidgetsPage />}
                  path="/t/:tenantId/library/pinned-cards"
                />
              </Routes>
            </RouteHarness>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const liveCard = await screen.findByTestId("live-panel-card-wid_live_1");
    const main = container.querySelector("main");
    expect(main?.className).toContain("bg-app-canvas");
    expect(container.querySelector(".animate-pulse, .animate-ping")).toBeNull();

    const blockEl = screen.getByTestId("live-panel-block-blk_1");
    expect(blockEl.className).toContain("bg-app-surface-soft/55");
    expect(blockEl.className).toContain("border-border/45");

    // Mutating buttons on LivePanelCard carry data-voice-risk="never".
    expect(screen.getByTestId("live-panel-refresh-wid_live_1")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(
      within(liveCard).getByRole("button", { name: /Home/i }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(liveCard).getByRole("button", { name: /Sidebar/i }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(liveCard).getByRole("button", { name: /Float panel/i }),
    ).toHaveAttribute("data-voice-risk", "never");

    // Mutating rename save and size preset buttons on PinnedWidgetCardTile carry data-voice-risk="never".
    const htmlCard = screen.getByTestId("pinned-widget-card-wid_html_1");
    const renameBtn = within(htmlCard).getByRole("button", {
      name: /^Rename pinned card:/,
    });
    fireEvent.click(renameBtn);
    expect(
      within(htmlCard).getByRole("button", { name: "Save" }),
    ).toHaveAttribute("data-voice-risk", "never");
    const sizeButtons = within(htmlCard)
      .getByRole("group")
      .querySelectorAll("button");
    expect(sizeButtons.length).toBeGreaterThan(0);
    for (const btn of sizeButtons) {
      expect(btn).toHaveAttribute("data-voice-risk", "never");
    }

    // Open creator dialog, then switch tenant -> creator dialog closes cleanly.
    fireEvent.click(screen.getByTestId("pinned-widgets-new-live-panel"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    await act(async () => {
      navigateFn?.("/t/tenant-b/library/pinned-cards");
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("LivePanelBlockView standalone renders flattened L2 surface tokens with zero pulse", () => {
    const { container } = render(
      <LivePanelBlockView
        actionBusyId={null}
        block={{
          body: "Solo note",
          id: "blk_solo",
          kind: "markdown_note",
          replies: [],
          title: "Summary",
        }}
        onSubmitReply={vi.fn()}
        onToggleReply={vi.fn()}
        pendingApproval={null}
        replyBusy={false}
        replyError={null}
        replyOpen={false}
      />,
    );
    const blockEl = screen.getByTestId("live-panel-block-blk_solo");
    expect(blockEl.className).toContain("bg-app-surface-soft/55");
    expect(blockEl.className).toContain("border-border/45");
    expect(container.querySelector(".animate-pulse, .animate-ping")).toBeNull();
  });

  it("LivePanelCard standalone renders flat card without shadow-xs", () => {
    const runtime = createTestTeamHubRuntime();
    const widget: PinnedWidget = {
      created_at: "2026-12-19T00:00:00Z",
      desktop_pinned: false,
      html_fragment: "",
      id: "wid_standalone",
      owner_actor_id: "act_owner",
      panel_kind: "live_panel",
      panel_spec: {
        blocks: [],
        template_kind: "daily_todo",
        version: 1,
      },
      refresh_status: "idle",
      size_preset: "medium",
      source_message_id: "msg_s",
      source_room_id: "room_1",
      summary_json: {},
      tenant_id: "ten_1",
      title: "Standalone",
      updated_at: "2026-12-20T00:00:00Z",
    };
    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <LivePanelCard
              desktopAvailable={false}
              desktopFloating={false}
              onNotify={vi.fn()}
              tenantId="ten_1"
              widget={widget}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const card = screen.getByTestId("live-panel-card-wid_standalone");
    expect(card.className).not.toContain("shadow-xs");
  });

  it("VaultRecoveryPage pre-filters valid ?trigger=nightly_dreaming and safely ignores invalid ?trigger=../../bad", async () => {
    const { client, listSnapshotsSpy } = makeMockVaultClient();

    const first = render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter
          initialEntries={[
            "/t/ten_1/settings/recovery?tab=snapshots&trigger=nightly_dreaming",
          ]}
        >
          <Routes>
            <Route
              element={<VaultRecoveryPage client={client} isExpertOverride />}
              path="/t/:tenantId/settings/recovery"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(listSnapshotsSpy).toHaveBeenCalledWith(
        "ten_1",
        expect.objectContaining({ trigger: "nightly_dreaming" }),
      );
    });
    first.unmount();

    const { client: clientBad, listSnapshotsSpy: badSpy } =
      makeMockVaultClient();
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter
          initialEntries={[
            "/t/ten_1/settings/recovery?tab=snapshots&trigger=../../bad",
          ]}
        >
          <Routes>
            <Route
              element={
                <VaultRecoveryPage client={clientBad} isExpertOverride />
              }
              path="/t/:tenantId/settings/recovery"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(badSpy).toHaveBeenCalledWith(
        "ten_1",
        expect.objectContaining({ trigger: undefined }),
      );
    });
  });

  it("R3 P1-3: isolates Wiki DreamCurationCard nightly-snapshots across same-tenant account switches under StrictMode, remount, and clearTeamHubQueries with 0 Moments calls", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount = "acc-a";
    let wikiMomentsCalls = 0;
    let snapshotCalls = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => {
        wikiMomentsCalls += 1;
        return makeEdition();
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () =>
        makeCurationStatus({
          local_morning_hour: currentAccount === "acc-a" ? 7 : 11,
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/recovery/snapshots",
      () => {
        snapshotCalls += 1;
        return makeSnapshots({
          items: [
            {
              asset_count: currentAccount === "acc-a" ? 4 : 9,
              assets_summary: [],
              composite_sha256: "b".repeat(64),
              created_at: "2026-12-27T03:05:00.000Z",
              id: `snap_${currentAccount}`,
              note:
                currentAccount === "acc-a"
                  ? "Account A private planning note"
                  : "Account B fresh planning note",
              pinned: false,
              redaction_count: 0,
              scope: "workspace",
              total_bytes: 12000,
              trigger: "nightly_dreaming",
            },
          ],
        });
      },
    );

    const queryClient = createQueryClient();
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acc-a",
      created_at: "2026-12-27T00:00:00Z",
      expires_at: "2027-01-27T00:00:00Z",
      id: "sess-a",
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: {
        created_at: "2026-12-01T00:00:00Z",
        display_name: "Account A",
        email: "a@example.test",
        id: "acc-a",
        updated_at: "2026-12-01T00:00:00Z",
      },
      actors: [],
    });

    const renderCard = () =>
      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <InterfaceContext.Provider
                value={makeInterfaceContextValue(false)}
              >
                <MemoryRouter initialEntries={[`/t/${tenantId}/library/wiki`]}>
                  <DreamCurationCard tenantId={tenantId} />
                </MemoryRouter>
              </InterfaceContext.Provider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

    const viewA = renderCard();
    expect(
      await screen.findByText("Account A private planning note"),
    ).toBeVisible();
    const callsAfterA = snapshotCalls;
    expect(callsAfterA).toBeGreaterThanOrEqual(1);
    viewA.unmount();

    // Switch to Account B via clearTeamHubQueries + new session/identity -> MUST refetch snapshots
    currentAccount = "acc-b";
    act(() => {
      clearTeamHubQueries(queryClient);
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "acc-b",
        created_at: "2026-12-27T00:00:00Z",
        expires_at: "2027-01-27T00:00:00Z",
        id: "sess-b",
      });
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        account: {
          created_at: "2026-12-01T00:00:00Z",
          display_name: "Account B",
          email: "b@example.test",
          id: "acc-b",
          updated_at: "2026-12-01T00:00:00Z",
        },
        actors: [],
      });
    });

    const viewB = renderCard();
    expect(
      await screen.findByText("Account B fresh planning note"),
    ).toBeVisible();
    expect(screen.queryByText("Account A private planning note")).toBeNull();
    expect(snapshotCalls).toBeGreaterThan(callsAfterA);
    expect(wikiMomentsCalls).toBe(0);
    viewB.unmount();
  });

  it("R4 P1-3: mounted cache clear with delayed authentication never retains Account A private snapshot note once Account B hydrates and keeps wikiMomentsCalls at 0", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount: "acc-a" | "acc-b" = "acc-a";
    let snapshotCalls = 0;
    let wikiMomentsCalls = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => {
        wikiMomentsCalls += 1;
        return makeEdition();
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () =>
        makeCurationStatus({
          local_morning_hour: currentAccount === "acc-a" ? 7 : 11,
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/recovery/snapshots",
      () => {
        snapshotCalls += 1;
        return makeSnapshots({
          items: [
            {
              asset_count: currentAccount === "acc-a" ? 4 : 9,
              assets_summary: [],
              composite_sha256: "b".repeat(64),
              created_at: "2026-12-27T07:00:00.000Z",
              id: `snap_${currentAccount}_${snapshotCalls}`,
              note:
                currentAccount === "acc-a"
                  ? "Private note A"
                  : "Fresh note for Account B",
              pinned: false,
              redaction_count: 0,
              scope: "workspace",
              total_bytes: 8000,
              trigger: "nightly_dreaming",
            },
          ],
        });
      },
    );

    const queryClient = createQueryClient();
    queryClient.setQueryData(teamHubSessionQueryKey, {
      account_id: "acc-a",
      created_at: "2026-12-27T00:00:00Z",
      expires_at: "2027-01-27T00:00:00Z",
      id: "sess-a",
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: {
        created_at: "2026-12-01T00:00:00Z",
        display_name: "Account A",
        email: "a@example.test",
        id: "acc-a",
        updated_at: "2026-12-01T00:00:00Z",
      },
      actors: [],
    });

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/library/wiki`]}>
                <DreamCurationCard tenantId={tenantId} />
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("Private note A")).toBeVisible();
    const callsBeforeClear = snapshotCalls;

    // Mounted cache clear WITHOUT immediately hydrating Account B (delayed auth)
    act(() => {
      queryClient.clear();
    });
    // Account A's note must disappear and NOT reload pre-auth while awaiting principal
    await waitFor(() => {
      expect(screen.queryByText("Private note A")).toBeNull();
    });

    // Now Account B hydrates later on the SAME mounted card
    currentAccount = "acc-b";
    act(() => {
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: "acc-b",
        created_at: "2026-12-27T00:00:00Z",
        expires_at: "2027-01-27T00:00:00Z",
        id: "sess-b",
      });
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        account: {
          created_at: "2026-12-01T00:00:00Z",
          display_name: "Account B",
          email: "b@example.test",
          id: "acc-b",
          updated_at: "2026-12-01T00:00:00Z",
        },
        actors: [],
      });
    });

    expect(await screen.findByText("Fresh note for Account B")).toBeVisible();
    expect(screen.queryByText("Private note A")).toBeNull();
    expect(snapshotCalls).toBeGreaterThan(callsBeforeClear);
    expect(wikiMomentsCalls).toBe(0);
    view.unmount();
  });

  it("R5 P1-3: enforces order-independent post-clear boundaries across both insertion orders, 2 consecutive clear cycles, and blocks cold unowned Wiki reads with 0 Moments calls", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let currentAccount: "acc-a" | "acc-b" | "acc-c" = "acc-a";
    let snapshotCalls = 0;
    let statusCalls = 0;
    let wikiMomentsCalls = 0;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => {
        wikiMomentsCalls += 1;
        return makeEdition();
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
      () => {
        statusCalls += 1;
        return makeCurationStatus({
          local_morning_hour:
            currentAccount === "acc-a"
              ? 7
              : currentAccount === "acc-b"
                ? 11
                : 15,
        });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/recovery/snapshots",
      () => {
        snapshotCalls += 1;
        const note =
          currentAccount === "acc-a"
            ? "Note for A"
            : currentAccount === "acc-b"
              ? "Note for B"
              : "Note for C";
        return makeSnapshots({
          items: [
            {
              asset_count: 5,
              assets_summary: [],
              composite_sha256: "c".repeat(64),
              created_at: "2026-12-27T07:00:00.000Z",
              id: `snap_${currentAccount}_${snapshotCalls}`,
              note,
              pinned: false,
              redaction_count: 0,
              scope: "workspace",
              total_bytes: 8000,
              trigger: "nightly_dreaming",
            },
          ],
        });
      },
    );

    const seedAccount = (
      qc: QueryClient,
      accountId: "acc-a" | "acc-b" | "acc-c",
      sessionId: string,
    ) => {
      qc.setQueryData(teamHubSessionQueryKey, {
        account_id: accountId,
        created_at: "2026-12-27T00:00:00Z",
        expires_at: "2027-01-27T00:00:00Z",
        id: sessionId,
      });
      qc.setQueryData(teamHubIdentityQueryKey, {
        account: {
          created_at: "2026-12-01T00:00:00Z",
          display_name: accountId,
          email: `${accountId}@example.test`,
          id: accountId,
          updated_at: "2026-12-01T00:00:00Z",
        },
        actors: [],
      });
    };

    // Order 1: Mount Wiki BEFORE any auth queries exist (sentinel inserted FIRST)
    const qcOrder1 = createQueryClient({ seedAuth: false });
    const view1 = render(
      <StrictMode>
        <QueryClientProvider client={qcOrder1}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/library/wiki`]}>
                <DreamCurationCard tenantId={tenantId} />
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    // Cold unowned client MUST NOT issue private Wiki reads before auth resolves
    await act(async () => {
      await Promise.resolve();
    });
    expect(statusCalls).toBe(0);
    expect(snapshotCalls).toBe(0);
    expect(screen.queryByTestId("wiki-dream-curation-card")).toBeNull();

    // Hydrate Account A -> loads Note for A
    currentAccount = "acc-a";
    act(() => {
      seedAccount(qcOrder1, "acc-a", "sess-a1");
    });
    expect(await screen.findByText("Note for A")).toBeVisible();
    const callsAfterA1 = snapshotCalls;

    // 1st queryClient.clear() (sentinel removed BEFORE A in insertion order!)
    act(() => {
      qcOrder1.clear();
    });
    await waitFor(() => expect(screen.queryByText("Note for A")).toBeNull());
    expect(snapshotCalls).toBe(callsAfterA1);

    // Hydrate Account B -> loads Note for B
    currentAccount = "acc-b";
    act(() => {
      seedAccount(qcOrder1, "acc-b", "sess-b1");
    });
    expect(await screen.findByText("Note for B")).toBeVisible();
    expect(screen.queryByText("Note for A")).toBeNull();
    const callsAfterB1 = snapshotCalls;
    expect(callsAfterB1).toBeGreaterThan(callsAfterA1);

    // 2nd consecutive queryClient.clear() on the SAME continuously mounted Wiki card!
    act(() => {
      qcOrder1.clear();
    });
    await waitFor(() => expect(screen.queryByText("Note for B")).toBeNull());
    expect(snapshotCalls).toBe(callsAfterB1);

    // Hydrate Account C -> loads Note for C
    currentAccount = "acc-c";
    act(() => {
      seedAccount(qcOrder1, "acc-c", "sess-c1");
    });
    expect(await screen.findByText("Note for C")).toBeVisible();
    expect(screen.queryByText("Note for B")).toBeNull();
    expect(snapshotCalls).toBeGreaterThan(callsAfterB1);
    view1.unmount();

    // Order 2: Auth seeded BEFORE Wiki mounts -> 2 consecutive clearTeamHubQueries cycles
    currentAccount = "acc-a";
    const qcOrder2 = createQueryClient({ seedAuth: false });
    seedAccount(qcOrder2, "acc-a", "sess-a2");
    const view2 = render(
      <StrictMode>
        <QueryClientProvider client={qcOrder2}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
              <MemoryRouter initialEntries={[`/t/${tenantId}/library/wiki`]}>
                <DreamCurationCard tenantId={tenantId} />
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
    expect(await screen.findByText("Note for A")).toBeVisible();
    const callsAfterA2 = snapshotCalls;

    // 1st clearTeamHubQueries() (cleaners run BEFORE removeQueries!)
    act(() => {
      clearTeamHubQueries(qcOrder2);
    });
    await waitFor(() => expect(screen.queryByText("Note for A")).toBeNull());
    expect(snapshotCalls).toBe(callsAfterA2);

    currentAccount = "acc-b";
    act(() => {
      seedAccount(qcOrder2, "acc-b", "sess-b2");
    });
    expect(await screen.findByText("Note for B")).toBeVisible();
    const callsAfterB2 = snapshotCalls;
    expect(callsAfterB2).toBeGreaterThan(callsAfterA2);

    // 2nd consecutive clearTeamHubQueries() on the same continuously mounted card
    act(() => {
      clearTeamHubQueries(qcOrder2);
    });
    await waitFor(() => expect(screen.queryByText("Note for B")).toBeNull());
    expect(snapshotCalls).toBe(callsAfterB2);

    currentAccount = "acc-c";
    act(() => {
      seedAccount(qcOrder2, "acc-c", "sess-c2");
    });
    expect(await screen.findByText("Note for C")).toBeVisible();
    expect(snapshotCalls).toBeGreaterThan(callsAfterB2);
    expect(wikiMomentsCalls).toBe(0);
    view2.unmount();
  });
});
