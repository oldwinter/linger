import { afterEach, describe, expect, it } from "vitest";

import { setLanguage, translate } from "@/i18n/language";

import type { DecisionMessageCard } from "../cards/room-message-card-contract";

import {
  buildExpiredApprovalDraft,
  isRawInternalToolName,
  resolveExpiredApprovalTitle,
  sanitizeDraftLabel,
} from "./expired-approval-draft";
import {
  formatWithdrawnPreview,
  normalizeWithdrawnMessageDraft,
  shouldRestoreWithdrawnDraft,
  truncateCodePointsSafe,
} from "./queued-withdraw-recovery";

const ACTOR_ALICE = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human" as const,
};

const ACTOR_CODEX = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent" as const,
};

function makeBaseCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-secret-998877",
    decision_owner: ACTOR_ALICE,
    expires_at: "2026-12-19T12:00:00Z",
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest: "sha256:deadbeef0123456789abcdef",
    requester: ACTOR_CODEX,
    status: "expired",
    title: "Send Q4 summary",
    version: 1,
    ...overrides,
  };
}

describe("expired-approval-draft", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("generates sanitized bilingual drafts across all 6 approval card types and fallback", async () => {
    const cards: readonly {
      readonly card: DecisionMessageCard;
      readonly expectedEn: RegExp;
      readonly expectedZh: RegExp;
      readonly isCli?: boolean;
      readonly summaryTitle?: string;
    }[] = [
      {
        card: makeBaseCard({
          connector_write: {
            account: "alice@example.com",
            app: "gmail",
            can_remember: false,
            input: "{}",
            kind: "message",
            message: {
              body: "Hello team",
              format: "text",
              subject: "Q4 Launch Recap",
              to: ["team@example.com"],
            },
            title: "Send email via GMAIL_SEND_EMAIL",
            tool: "GMAIL_SEND_EMAIL",
          },
          kind: "connector_write",
        }),
        expectedEn: /Q4 Launch Recap.*fresh confirmation/i,
        expectedZh:
          /Q4 Launch Recap.*\u91cd\u65b0\u53d1\u8d77\u4e00\u6b21\u786e\u8ba4/u,
      },
      {
        card: makeBaseCard({
          connector_write: {
            account: "ops-workspace",
            app: "slack",
            can_remember: false,
            input: "{}",
            kind: "change",
            title: "Post release note to #ops",
            tool: "SLACK_POST_MESSAGE",
          },
          kind: "connector_write",
        }),
        expectedEn: /Post release note to #ops.*fresh confirmation/i,
        expectedZh: /Post release note to #ops.*\u786e\u8ba4/u,
      },
      {
        card: makeBaseCard({
          kind: "runtime_permission",
          runtime_permission: {
            input: "{}",
            kind: "code",
            rationale: "Export nightly metrics",
            title: "Run nightly export script",
            tool: "RUN_SHELL_COMMAND",
          },
        }),
        expectedEn: /Run nightly export script.*permission/i,
        expectedZh: /Run nightly export script.*\u6743\u9650\u786e\u8ba4/u,
      },
      {
        card: makeBaseCard({
          cli_action_confirmation: {
            action_code: "privacy.mode.downgrade",
            action_digest: "sha256:99887766554433221100",
            can_remember: false,
            domain: "privacy",
            risk_flags: ["security_downgrade"],
            risk_level: "high",
            target_summary: "Standard mode",
          },
          kind: "cli_action_confirmation" as DecisionMessageCard["kind"],
          title: "Downgrade privacy",
        } as unknown as Partial<DecisionMessageCard>),
        expectedEn: /high-risk confirmation.*new confirmation card/i,
        expectedZh:
          /\u9ad8\u5371\u64cd\u4f5c\u786e\u8ba4.*\u65b0\u7684\u786e\u8ba4\u5361\u7247/u,
        isCli: true,
      },
      {
        card: makeBaseCard({
          agent_change: {
            action: "update",
            agent_name: "Release Assistant",
            changes: [{ after: "Updated prompt", field: "prompt" }],
          },
          kind: "agent_change",
        }),
        expectedEn: /Agent update confirmation.*Update Release Assistant/i,
        expectedZh: /Update Release Assistant.*Agent \u4fee\u6539\u786e\u8ba4/u,
        summaryTitle: "Update Release Assistant",
      },
      {
        card: makeBaseCard({
          kind: "room_creation",
          room_creation: {
            initial_message_segments: [],
            member_ids: ["actor-alice", "actor-codex"],
            name: "Incident Bridge",
            origin_room_id: "room-ops",
          },
        }),
        expectedEn: /Room creation request.*New Room: Incident Bridge/i,
        expectedZh:
          /New Room: Incident Bridge.*\u521b\u5efa Room \u8bf7\u6c42/u,
        summaryTitle: "New Room: Incident Bridge",
      },
      {
        card: makeBaseCard({
          external_access_request: {
            agent_actor_id: "actor-codex",
            agent_display_name: "Codex",
            external_display_name: "Jordan Lee",
            external_user_id: "U12345",
            prompt: "Allow Jordan Lee to message Codex",
            provider: "slack",
            workspace_id: "ws-1",
            workspace_name: "Acme HQ",
          },
          kind: "external_access_request",
        }),
        expectedEn: /external access request.*Jordan Lee/i,
        expectedZh: /Jordan Lee.*\u5916\u90e8\u8bbf\u95ee\u8bf7\u6c42/u,
        summaryTitle: "Jordan Lee on Slack",
      },
      {
        card: makeBaseCard({
          kind: "connector_write",
          title: "Custom follow-up action",
        }),
        expectedEn: /Custom follow-up action.*fresh request/i,
        expectedZh:
          /Custom follow-up action.*\u91cd\u65b0\u53d1\u8d77\u4e00\u6b21/u,
      },
    ];

    for (const entry of cards) {
      await setLanguage("en");
      const enDraft = buildExpiredApprovalDraft({
        card: entry.card,
        isCliAction: entry.isCli,
        summaryTitle: entry.summaryTitle,
        t: translate,
      });
      expect(enDraft).toMatch(entry.expectedEn);
      expect(enDraft).not.toContain("GMAIL_SEND_EMAIL");
      expect(enDraft).not.toContain("SLACK_POST_MESSAGE");
      expect(enDraft).not.toContain("RUN_SHELL_COMMAND");
      expect(enDraft).not.toContain("privacy.mode.downgrade");
      expect(enDraft).not.toContain("sha256:");
      expect(enDraft).not.toContain("dec-secret-998877");

      await setLanguage("zh-CN");
      const zhDraft = buildExpiredApprovalDraft({
        card: entry.card,
        isCliAction: entry.isCli,
        summaryTitle: entry.summaryTitle,
        t: translate,
      });
      expect(zhDraft).toMatch(entry.expectedZh);
      expect(zhDraft).not.toContain("GMAIL_SEND_EMAIL");
      expect(zhDraft).not.toContain("sha256:");
      expect(zhDraft).not.toContain("dec-secret-998877");
    }
  });

  it("redacts Bearer tokens, API keys, cookies, hashes, decision IDs, and raw tool names", () => {
    const dirtyTitle = [
      "Send report",
      "Bearer secret_tok_123",
      "sk-live-abcdef1234567890",
      "ghp_1234567890abcdef",
      "xoxb-12345-67890-abcdef",
      "sha256:deadbeef0123456789abcdef",
      "decision_id=dec-secret-998877",
      "Cookie: sid=abc123; csrf=xyz789",
      "GMAIL_SEND_EMAIL",
      "for Q4",
    ].join(" ");

    const card = makeBaseCard({
      connector_write: {
        account: "alice@example.com",
        app: "gmail",
        can_remember: false,
        input: "{}",
        kind: "change",
        title: dirtyTitle,
        tool: "GMAIL_SEND_EMAIL",
      },
      title: dirtyTitle,
    });

    const draft = buildExpiredApprovalDraft({ card, t: translate });
    expect(draft).toContain("Send report");
    expect(draft).toContain("for Q4");
    expect(draft).not.toContain("secret_tok_123");
    expect(draft).not.toContain("sk-live-abcdef1234567890");
    expect(draft).not.toContain("ghp_1234567890abcdef");
    expect(draft).not.toContain("xoxb-12345-67890-abcdef");
    expect(draft).not.toContain("sha256:");
    expect(draft).not.toContain("deadbeef0123456789abcdef");
    expect(draft).not.toContain("dec-secret-998877");
    expect(draft).not.toContain("decision_id");
    expect(draft).not.toContain("sid=abc123");
    expect(draft).not.toContain("csrf=xyz789");
    expect(draft).not.toContain("GMAIL_SEND_EMAIL");
  });

  it("redacts multi-token Authorization headers, space-separated sensitive key-values, whsec_ prefixes, and embedded-credential URLs", () => {
    const cases: readonly {
      readonly input: string;
      readonly mustContain: readonly string[];
      readonly mustNotContain: readonly string[];
    }[] = [
      {
        input: "Sync via Authorization: Bearer raw_opaque_tok_987654 for Q4",
        mustContain: ["Sync via", "for Q4"],
        mustNotContain: ["raw_opaque_tok_987654", "Bearer"],
      },
      {
        input: "Fetch Authorization: Basic dXNlcjpwYXNz report",
        mustContain: ["Fetch", "report"],
        mustNotContain: ["dXNlcjpwYXNz", "Basic"],
      },
      {
        input: "Call Authorization: Token 9944abcdef endpoint",
        mustContain: ["Call", "endpoint"],
        mustNotContain: ["9944abcdef"],
      },
      {
        input:
          "Auth Authorization: Digest digest_val_1 and Authorization: OAuth oauth_val_2 and Authorization: ApiKey api_val_3 and Authorization: AWS4-HMAC-SHA256 Credential=AKIA1234567890 done",
        mustContain: ["Auth", "done"],
        mustNotContain: [
          "digest_val_1",
          "oauth_val_2",
          "api_val_3",
          "AKIA1234567890",
          "Credential=",
        ],
      },
      {
        input:
          "Header Authorization = Bearer spaced_tok_111 and Authorization:Bearer compact_tok_222 ok",
        mustContain: ["Header", "ok"],
        mustNotContain: ["spaced_tok_111", "compact_tok_222"],
      },
      {
        input:
          "Check api_key: live_key_999 password: hunter2 decision_id: dec_abc_123 payload_digest: 9b34d01ef8a decision_id = dec_999 ok",
        mustContain: ["Check", "ok"],
        mustNotContain: [
          "live_key_999",
          "hunter2",
          "dec_abc_123",
          "9b34d01ef8a",
          "dec_999",
        ],
      },
      {
        input:
          "Webhook token: whsec_1234567890 and standalone whsec_abcdef987654 ready",
        mustContain: ["Webhook", "ready"],
        mustNotContain: ["whsec_1234567890", "whsec_abcdef987654"],
      },
      {
        input:
          "Headers X-API-Key: secret_header_val_42 X-Auth-Token: tok_999 private_key: abc_priv_val client_secret: xyz_client_val sent",
        mustContain: ["Headers", "sent"],
        mustNotContain: [
          "secret_header_val_42",
          "tok_999",
          "abc_priv_val",
          "xyz_client_val",
        ],
      },
      {
        input:
          "Export https://admin:superpass123@db.acme.example/export and postgres://svc:s3cr3t@10.0.0.5:5432/prod?ssl=1 and https://admin:p@ss:123@db.acme.example/v2 done",
        mustContain: ["Export", "done"],
        mustNotContain: [
          "superpass123",
          "s3cr3t",
          "p@ss:123",
          "db.acme.example",
        ],
      },
      {
        input:
          "Read https://docs.acme.example/guide?contact=alice@acme.example safely",
        mustContain: [
          "Read",
          "https://docs.acme.example/guide?contact=alice@acme.example",
          "safely",
        ],
        mustNotContain: ["[redacted]"],
      },
    ];

    for (const testCase of cases) {
      const sanitized = sanitizeDraftLabel(testCase.input, 160);
      for (const expected of testCase.mustContain) {
        expect(sanitized).toContain(expected);
      }
      for (const forbidden of testCase.mustNotContain) {
        expect(sanitized).not.toContain(forbidden);
      }
    }
  });

  it("falls back to plain label when title is only a raw tool name or redacted secret", () => {
    const rawToolCard = makeBaseCard({
      kind: "runtime_permission",
      runtime_permission: {
        input: "{}",
        kind: "code",
        rationale: "Run command",
        title: "RUN_SHELL_COMMAND",
        tool: "RUN_SHELL_COMMAND",
      },
      title: "RUN_SHELL_COMMAND",
    });
    expect(
      resolveExpiredApprovalTitle({ card: rawToolCard, t: translate }),
    ).toBe("this action");

    expect(sanitizeDraftLabel("Bearer secret_token_value")).toBe("");
    expect(sanitizeDraftLabel("Cookie: session=abc; token=xyz")).toBe("");
    expect(isRawInternalToolName("GMAIL_SEND_EMAIL")).toBe(true);
    expect(isRawInternalToolName("Gmail")).toBe(false);
  });

  it("runs in strict O(n) linear time (< 500 ms) on 10,000-character adversarial inputs", () => {
    const adversarialInputs = [
      `${" ".repeat(5_000)}Bearer ${"a".repeat(5_000)}`,
      `Authorization: Bearer ${"b".repeat(10_000)}`,
      `https://${"u".repeat(4_000)}:${"p".repeat(4_000)}@${"h".repeat(2_000)}/path`,
      `# ${" ".repeat(10_000)}!`,
      `${"(\u00a0".repeat(5_000)}GMAIL_SEND_EMAIL`,
      `${"x".repeat(10_000)}`,
      `${"line\r\n".repeat(2_000)}`,
    ];

    const startedAt = performance.now();
    for (const input of adversarialInputs) {
      sanitizeDraftLabel(input, 96);
      normalizeWithdrawnMessageDraft(input);
      formatWithdrawnPreview(input, 64);
    }
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(500);
  });

  it("preserves multiline + non-BMP emoji text losslessly and truncates with zero lone surrogates", () => {
    const multilineEmoji =
      "Line 1 \u{1F680}\u{1F4CC}\r\n\r\n- Line 2 \u2705\u{1F6E1}\uFE0F\t\u4e2d\u6587\u6d4b\u8bd5";
    const normalized = normalizeWithdrawnMessageDraft(
      `  \n${multilineEmoji}\n  `,
    );
    expect(normalized).toBe(
      "Line 1 \u{1F680}\u{1F4CC}\n\n- Line 2 \u2705\u{1F6E1}\uFE0F\t\u4e2d\u6587\u6d4b\u8bd5",
    );
    expect(() => encodeURIComponent(normalized)).not.toThrow();

    const longEmoji = "\u{1F680}\u{1F4CC}\u2705\u{1F6E1}\uFE0F".repeat(40);
    for (const limit of [1, 2, 3, 5, 11, 64, 96]) {
      const truncated = truncateCodePointsSafe(longEmoji, limit);
      expect(() => encodeURIComponent(truncated)).not.toThrow();
      const preview = formatWithdrawnPreview(longEmoji, limit);
      expect(() => encodeURIComponent(preview)).not.toThrow();
      const label = sanitizeDraftLabel(longEmoji, limit);
      expect(() => encodeURIComponent(label)).not.toThrow();
    }

    // Strips pre-existing lone surrogates safely so URI encoding never throws.
    const withLoneSurrogates = `Hello \ud83d world \ude80 \u{1F680}`;
    const cleanedDraft = normalizeWithdrawnMessageDraft(withLoneSurrogates);
    expect(() => encodeURIComponent(cleanedDraft)).not.toThrow();
    expect(cleanedDraft).toContain("\u{1F680}");
  });

  it("only approves draft restoration on confirmed canceled outcome with non-empty text", () => {
    expect(shouldRestoreWithdrawnDraft("canceled", "Keep this text")).toBe(
      true,
    );
    expect(shouldRestoreWithdrawnDraft("canceled", "   \n\t  ")).toBe(false);
    expect(
      shouldRestoreWithdrawnDraft("already_claimed", "Keep this text"),
    ).toBe(false);
    expect(shouldRestoreWithdrawnDraft("not_queued", "Keep this text")).toBe(
      false,
    );
    expect(shouldRestoreWithdrawnDraft("failed", "Keep this text")).toBe(false);
    expect(shouldRestoreWithdrawnDraft("stale_room", "Keep this text")).toBe(
      false,
    );
    expect(shouldRestoreWithdrawnDraft(undefined, "Keep this text")).toBe(
      false,
    );
  });
});
