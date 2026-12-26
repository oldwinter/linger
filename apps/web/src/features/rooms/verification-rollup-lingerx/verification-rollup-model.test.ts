// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import type {
  TeamHubMessage,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import {
  clearLocalQueuedPromptsStorage,
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "../room-drafts";
import { readSourceJumpNonce } from "../source-jump";
import {
  buildReturnToSourceNavigation,
  clearVerificationFollowUpState,
  consumePendingVerificationFollowUp,
  getPendingVerificationFollowUp,
  stageVerificationFollowUp,
} from "./verification-rollup-followup-store";
import {
  buildVerificationRollupProjection,
  redactGluedSecretsLinear,
  sanitizeVerificationExternalUrl,
  sanitizeVerificationText,
} from "./verification-rollup-model";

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

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> & { id: string },
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-25T10:00:00Z",
    run_state: "idle",
    side_chat_kind: "standard",
    side_chat_of_room_id: "room-main",
    tenant_id: "tenant-1",
    title: "Verification thread",
    unread_message_count: 0,
    updated_at: "2026-12-25T10:05:00Z",
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<TeamHubMessage> & { id: string; room_id: string },
): TeamHubMessage {
  const raw = overrides.raw_message ?? "Checked endpoints and tests passed.";
  return {
    attachments: [],
    author: {
      display_name: "Verifier Agent",
      id: "agent-verifier",
      kind: "agent",
      tenant_id: overrides.tenant_id ?? "tenant-1",
    },
    created_at: "2026-12-25T10:04:00Z",
    message_kind: "conversation",
    raw_message: raw,
    segments: [{ content: raw, type: "text" }],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

function makeWorkItem(
  overrides: Partial<TeamHubWorkItem> & { id: string; title: string },
): TeamHubWorkItem {
  return {
    created_at: "2026-12-25T10:00:00Z",
    description: "Verified schema compatibility.",
    origin_room_id: "room-main",
    state: "resolved",
    resolution: "completed",
    tenant_id: "tenant-1",
    updated_at: "2026-12-25T10:06:00Z",
    ...overrides,
  } as TeamHubWorkItem;
}

beforeEach(() => {
  window.localStorage.clear();
  clearVerificationFollowUpState();
});

describe("verification-rollup-model projection & scope isolation", () => {
  it("pairs each delegated message with its own Room across cache states", () => {
    const workItem = makeWorkItem({
      id: "wi-1",
      title: "Verify the contract",
      work_room_id: "room-work",
      origin_message_id: "msg-origin",
    });
    const cached = makeMessage({ id: "msg-work", room_id: "room-work" });
    const project = (wi: TeamHubWorkItem, messages: TeamHubMessage[]) =>
      buildVerificationRollupProjection({
        accountId: "acc-1",
        cachedMessagesByRoomId: new Map([["room-work", messages]]),
        roomId: "room-work",
        tenantId: "tenant-1",
        workItems: [wi],
      }).items[0]!;
    expect(project(workItem, []).evidenceAnchor).toMatchObject({
      href: "/t/tenant-1/rooms/room-main/chat?message=msg-origin",
      message: { id: "msg-origin", room_id: "room-main" },
    });
    expect(project(workItem, [cached]).evidenceAnchor).toMatchObject({
      href: "/t/tenant-1/rooms/room-work/chat?message=msg-work",
      message: cached,
    });
    expect(
      project({ ...workItem, origin_room_id: undefined }, []).canFollowUp,
    ).toBe(false);
  });

  it("sets shouldRender=false when fewer than 2 items exist and true at >= 2 with accurate counts", () => {
    const single = buildVerificationRollupProjection({
      accountId: "acc-1",
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          id: "sc-1",
          latest_message: {
            author: {
              display_name: "Security Bot",
              id: "agent-1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "msg-1",
            raw_message: "All auth guards verified.",
            room_seq: 1,
          },
          title: "Security audit",
        }),
      ],
      tenantId: "tenant-1",
    });
    expect(single.shouldRender).toBe(false);
    expect(single.items).toHaveLength(1);

    const multi = buildVerificationRollupProjection({
      accountId: "acc-1",
      failedRooms: [
        {
          agent_actor_id: "agent-2",
          agent_display_name: "Perf Bot",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-25T10:07:00Z",
          room_id: "sc-2",
          run_id: "run-fail-2",
        },
      ],
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          id: "sc-1",
          latest_message: {
            author: {
              display_name: "Security Bot",
              id: "agent-1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "msg-1",
            raw_message: "All auth guards verified.",
            room_seq: 1,
          },
          title: "Security audit",
        }),
        makeSideChat({
          id: "sc-2",
          latest_message: {
            author: {
              display_name: "Perf Bot",
              id: "agent-2",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:06:00Z",
            id: "msg-2",
            raw_message: "P99 latency regressed under load.",
            room_seq: 2,
          },
          title: "Perf check",
        }),
        makeSideChat({
          id: "sc-3",
          title: "Unfinished migration check",
        }),
        makeSideChat({
          id: "sc-4",
          run_state: "running",
          title: "Mobile layout check",
        }),
      ],
      tenantId: "tenant-1",
    });

    expect(multi.shouldRender).toBe(true);
    expect(multi.counts).toEqual({
      consensus: 1,
      divergence: 1,
      gap: 1,
      inProgress: 1,
      total: 4,
    });
    expect(multi.items.map((item) => item.status)).toEqual([
      "diverged",
      "gap",
      "in_progress",
      "verified",
    ]);
  });

  it("strictly filters out cross-tenant, cross-room, /btw, and ephemeral sessions", () => {
    const projection = buildVerificationRollupProjection({
      accountId: "acc-1",
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          id: "sc-valid-1",
          latest_message: {
            author: {
              display_name: "Bot A",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:01:00Z",
            id: "m1",
            raw_message: "Checked A",
            room_seq: 1,
          },
        }),
        makeSideChat({
          id: "sc-wrong-tenant",
          tenant_id: "tenant-other",
        }),
        makeSideChat({
          id: "sc-wrong-room",
          side_chat_of_room_id: "room-other",
        }),
        makeSideChat({
          id: "sc-btw",
          side_chat_kind: "btw",
        }),
        makeSideChat({
          ephemeral: true,
          id: "sc-ephemeral",
        }),
      ],
      tenantId: "tenant-1",
      workItems: [
        makeWorkItem({
          id: "wi-other-room",
          origin_room_id: "room-other",
          title: "Other room task",
        }),
        makeWorkItem({
          id: "wi-other-tenant",
          origin_room_id: "room-main",
          tenant_id: "tenant-other",
          title: "Other tenant task",
        }),
      ],
    });

    expect(projection.shouldRender).toBe(false);
    expect(projection.items.map((item) => item.id)).toEqual([
      "side-chat:sc-valid-1",
    ]);
  });

  it("degrades archived, read-only, offline, and empty-cache sources safely", () => {
    const archivedAndEmpty = buildVerificationRollupProjection({
      accountId: "acc-1",
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          archived_at: "2026-12-25T10:08:00Z",
          id: "sc-archived",
          latest_message: {
            author: {
              display_name: "Audit Bot",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "m-arch",
            raw_message: "Cached summary from archived thread.",
            room_seq: 1,
          },
          title: "Archived audit",
        }),
        makeSideChat({
          id: "sc-empty-cache",
          title: "Uncached helper",
        }),
      ],
      tenantId: "tenant-1",
    });

    const archivedItem = archivedAndEmpty.items.find(
      (i) => i.id === "side-chat:sc-archived",
    );
    expect(archivedItem?.sourceState).toBe("archived");
    expect(archivedItem?.canFollowUp).toBe(false);
    expect(archivedItem?.followUpDisabledReason).toBe("archived");
    expect(archivedItem?.conclusionSummary).toContain(
      "Cached summary from archived thread",
    );

    const emptyItem = archivedAndEmpty.items.find(
      (i) => i.id === "side-chat:sc-empty-cache",
    );
    expect(emptyItem?.sourceState).toBe("empty_cache");
    expect(emptyItem?.canFollowUp).toBe(false);
    expect(emptyItem?.followUpDisabledReason).toBe("empty_cache");

    const readOnlyProj = buildVerificationRollupProjection({
      accountId: "acc-1",
      canCompose: false,
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          id: "sc-ro-1",
          latest_message: {
            author: {
              display_name: "Bot 1",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "m1",
            raw_message: "Summary 1",
            room_seq: 1,
          },
        }),
        makeSideChat({
          id: "sc-ro-2",
          latest_message: {
            author: {
              display_name: "Bot 2",
              id: "a2",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:06:00Z",
            id: "m2",
            raw_message: "Summary 2",
            room_seq: 2,
          },
        }),
      ],
      tenantId: "tenant-1",
    });
    expect(readOnlyProj.items.every((i) => i.sourceState === "read_only")).toBe(
      true,
    );
    expect(
      readOnlyProj.items.every(
        (i) => !i.canFollowUp && i.followUpDisabledReason === "read_only",
      ),
    ).toBe(true);

    const offlineProj = buildVerificationRollupProjection({
      accountId: "acc-1",
      isOffline: true,
      roomId: "room-main",
      sideChats: [
        makeSideChat({
          id: "sc-off-1",
          latest_message: {
            author: {
              display_name: "Bot 1",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "m1",
            raw_message: "Offline cached summary 1",
            room_seq: 1,
          },
        }),
        makeSideChat({
          id: "sc-off-2",
          latest_message: {
            author: {
              display_name: "Bot 2",
              id: "a2",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:06:00Z",
            id: "m2",
            raw_message: "Offline cached summary 2",
            room_seq: 2,
          },
        }),
      ],
      tenantId: "tenant-1",
    });
    expect(
      offlineProj.items.every(
        (i) =>
          i.sourceState === "offline_cached" &&
          !i.canFollowUp &&
          i.followUpDisabledReason === "offline",
      ),
    ).toBe(true);
  });
});

describe("adversarial O(n) sanitization, URL safety & UTF-16 surrogate safety", () => {
  it("redacts glued secrets, API keys, JWTs, PEM blocks, embedded URL creds, and illegal schemes", () => {
    const payload = [
      "checked=sk-proj-abc1234567890xyz",
      "gh:ghp_1234567890abcdefghij",
      "slack:xoxb-1234567890-abcdef",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "gcp=AIzaSyD1234567890abcdef",
      "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig12345678",
      "pem=-----BEGIN RSA PRIVATE KEY-----MIIEpAIBAAKCAQEAtoken-----END RSA PRIVATE KEY-----",
      "auth=Bearer secret_token_999",
      "api_key=superSecretKey999",
      "password=hunter2_secret",
      "db=https://admin:s3cr3tPass@internal.corp.local/db",
      "xss=javascript:alert(1)",
      "data=data:text/html,<script>alert(1)</script>",
      "vbs=vbscript:msgbox(1)",
      "emptyMail=mailto:?subject=leak",
      "clean summary retained",
    ].join(" ");

    const cleaned = sanitizeVerificationText(payload, { maxCodePoints: 500 });
    expect(cleaned).toContain("clean summary retained");
    expect(cleaned).not.toContain("sk-proj-");
    expect(cleaned).not.toContain("ghp_");
    expect(cleaned).not.toContain("xoxb-");
    expect(cleaned).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(cleaned).not.toContain("AIzaSyD");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(cleaned).not.toContain("secret_token_999");
    expect(cleaned).not.toContain("superSecretKey999");
    expect(cleaned).not.toContain("hunter2_secret");
    expect(cleaned).not.toContain("s3cr3tPass");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).not.toContain("data:text/html");
    expect(cleaned).not.toContain("vbscript:");
    expect(cleaned).not.toContain("mailto:?subject=leak");
  });

  it("rejects unsafe and secret-bearing external URLs (returning null) while allowing clean http(s) URLs", () => {
    expect(sanitizeVerificationExternalUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeVerificationExternalUrl("java\tscript:alert(1)")).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "data:text/html,<script>alert(1)</script>",
      ),
    ).toBeNull();
    expect(sanitizeVerificationExternalUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeVerificationExternalUrl("mailto:")).toBeNull();
    expect(sanitizeVerificationExternalUrl("mailto:?subject=empty")).toBeNull();
    expect(
      sanitizeVerificationExternalUrl("https://user:pass@example.com/secret"),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://opaque_pat_987654321@github.com/org/repo",
      ),
    ).toBeNull();
    // Secret-bearing query / fragment parameters must return null (no clickable <a href>).
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?api_key=abc123456",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?token=tok_xyz987",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?auth=secret_auth_val",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?key=secret_key_val",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?sig=deadbeef1234",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report#access_token=tok_frag_123",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?ref=ghp_1234567890abcdefghij",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report#glpat-1234567890abcdef",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?id=sk-live1234567890",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report?id=AKIAIOSFODNN7EXAMPLE",
      ),
    ).toBeNull();
    expect(
      sanitizeVerificationExternalUrl(
        "https://api.example.com/report#eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig12345678",
      ),
    ).toBeNull();
    // Clean http(s) URLs remain allowed.
    expect(
      sanitizeVerificationExternalUrl(
        "https://github.com/oldwinter/linger/pull/2237?tab=checks#summary",
      ),
    ).toBe("https://github.com/oldwinter/linger/pull/2237?tab=checks#summary");
  });

  it("blocks all 14 credential redaction bypass vectors while preserving benign text and ssh://git@github.com", () => {
    const vectors: readonly {
      readonly input: string;
      readonly forbidden: readonly string[];
    }[] = [
      // 1. Authorization: Token
      {
        forbidden: ["tok_auth_header_999"],
        input: "Authorization: Token tok_auth_header_999",
      },
      // 2. Authorization: ApiKey
      {
        forbidden: ["ak_auth_header_888"],
        input: "Authorization: ApiKey ak_auth_header_888",
      },
      // 3. Authorization: OAuth
      {
        forbidden: ["oauth_tok_777", "oauth_sig_666"],
        input:
          'Authorization: OAuth oauth_consumer_key="ck_1", oauth_token="oauth_tok_777", oauth_signature="oauth_sig_666"',
      },
      // 4. Authorization: Digest with response="..."
      {
        forbidden: ["Mufasa", "6629fae49393a05397450978507c4ef1"],
        input:
          'Authorization: Digest username="Mufasa", realm="testrealm@host.com", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", response="6629fae49393a05397450978507c4ef1"',
      },
      // 5. Standalone Basic <base64>
      {
        forbidden: ["dXNlcjpwYXNz"],
        input: "Sent Basic dXNlcjpwYXNz to staging endpoint",
      },
      // 6. Unclosed multi-line PEM private key (no -----END marker)
      {
        forbidden: [
          "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
          "vX9k2l3m4n5o6p7q8r9s0t1u2v3w4x5y6z7A8B9C0D1E2F3G4H5I",
          "shortTail==",
        ],
        input: [
          "Key dump:",
          "-----BEGIN PRIVATE KEY-----",
          "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
          "vX9k2l3m4n5o6p7q8r9s0t1u2v3w4x5y6z7A8B9C0D1E2F3G4H5I",
          "shortTail==",
          "",
          "Post-key note kept",
        ].join("\n"),
      },
      // 7. AWS_SECRET_ACCESS_KEY env var
      {
        forbidden: ["wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
        input: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      // 8. camelCase accessToken= & refreshToken= & sessionToken=
      {
        forbidden: ["at_camel_111", "rt_camel_222", "st_camel_333"],
        input:
          'accessToken="at_camel_111" refreshToken=rt_camel_222 sessionToken:st_camel_333',
      },
      // 9. camelCase clientSecret= & dbPassword= & apiKey= & privateKey= (including JSON format)
      {
        forbidden: [
          "cs_camel_444",
          "db_pw_555",
          "ak_camel_666",
          "pk_camel_777",
        ],
        input:
          '{"clientSecret": "cs_camel_444", "dbPassword": "db_pw_555"} apiKey=ak_camel_666 privateKey:pk_camel_777',
      },
      // 10. Colon-less PAT URL
      {
        forbidden: ["opaque_pat_987654321"],
        input: "Cloned https://opaque_pat_987654321@github.com/org/repo ok",
      },
      // 11. Query secrets (?auth=, ?key=, ?token=, ?api_key=)
      {
        forbidden: ["q_auth_111", "q_key_222", "q_tok_333", "q_api_444"],
        input:
          "Checked https://api.example.com/v1?auth=q_auth_111&key=q_key_222&token=q_tok_333&api_key=q_api_444&page=2",
      },
      // 12. Fragment secret (#access_token=)
      {
        forbidden: ["frag_tok_555"],
        input:
          "Redirected to https://app.example.com/cb#access_token=frag_tok_555&state=ok",
      },
      // 13. Control/tab-obfuscated URI scheme (java\tscript:)
      {
        forbidden: ["alert(1)", "script:"],
        input: "Payload java\tscript:alert(1) blocked",
      },
      // 14. CR/LF-obfuscated URI scheme (da\r\nta:)
      {
        forbidden: ["text/html", "alert(2)"],
        input: "Payload da\r\nta:text/html,<script>alert(2)</script> blocked",
      },
    ];

    for (const { forbidden, input } of vectors) {
      const scrubbed = redactGluedSecretsLinear(input);
      const sanitized = sanitizeVerificationText(input, { maxCodePoints: 400 });
      for (const secret of forbidden) {
        expect(scrubbed).not.toContain(secret);
        expect(sanitized).not.toContain(secret);
      }
    }

    // Confirm post-key note after unclosed PEM blank line survives.
    const pemWithNote = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "",
      "Post-key note kept",
    ].join("\n");
    expect(sanitizeVerificationText(pemWithNote)).toContain(
      "Post-key note kept",
    );

    // Benign whitelist: normal prose, Basic check, ssh://git@github.com, clean HTTPS URLs remain intact.
    const benign =
      "Basic verification passed for ssh://git@github.com/oldwinter/linger and https://github.com/oldwinter/linger/pull/2240?tab=checks";
    const benignOut = sanitizeVerificationText(benign, { maxCodePoints: 300 });
    expect(benignOut).toContain("Basic verification passed");
    expect(benignOut).toContain("ssh://git@github.com/oldwinter/linger");
    expect(benignOut).toContain(
      "https://github.com/oldwinter/linger/pull/2240?tab=checks",
    );
  });

  it("preserves UTF-16 surrogate pairs on truncation and strips lone surrogates", () => {
    const emojiText = "Checked 🚀🧪🦊🎯🔥✅🎉✨🚀🧪🦊🎯";
    for (let max = 1; max <= 20; max += 1) {
      const truncated = sanitizeVerificationText(emojiText, {
        maxCodePoints: max,
      });
      expect(hasLoneSurrogate(truncated)).toBe(false);
    }

    const withLoneSurrogates = `Good \ud83d text \udc00 🚀 done`;
    const cleaned = sanitizeVerificationText(withLoneSurrogates);
    expect(hasLoneSurrogate(cleaned)).toBe(false);
    expect(cleaned).toContain("🚀");
  });

  it("processes 50,000 adversarial characters in linear O(n) time without ReDoS", () => {
    const hostile =
      "[".repeat(12_000) +
      "token=".repeat(3_000) +
      "a".repeat(20_000) +
      "sk-live-secret123456789 " +
      "javascript:alert(1) " +
      "ok tail";
    expect(hostile.length).toBeGreaterThan(50_000);

    const start = performance.now();
    const scrubbed = redactGluedSecretsLinear(hostile);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(scrubbed).not.toContain("sk-live-secret123456789");
    expect(scrubbed).not.toContain("javascript:alert(1)");
    expect(scrubbed).toContain("ok tail");
  });
});

describe("return-to-source navigation and lossless draft follow-up staging", () => {
  it("builds monotonic sourceJumpNonce routes and stages contextMessages without touching existing draft body", () => {
    const targetScope = {
      accountId: "acc-1",
      roomId: "sc-target",
      tenantId: "tenant-1",
    };

    writeRoomComposerDraft(targetScope, {
      body: "Existing unsent draft that must never be overwritten",
      documentContexts: [],
      documentReferences: [],
      mentions: [
        {
          display_name: "Verifier",
          id: "agent-v",
          kind: "agent",
          tenant_id: "tenant-1",
        },
      ],
      skillReferences: [],
    });

    const nav1 = buildReturnToSourceNavigation({
      messageId: "msg-ev-1",
      roomId: "sc-target",
      tenantId: "tenant-1",
    });
    const nav2 = buildReturnToSourceNavigation({
      messageId: "msg-ev-1",
      roomId: "sc-target",
      tenantId: "tenant-1",
    });

    expect(nav1.href).toBe("/t/tenant-1/rooms/sc-target/chat?message=msg-ev-1");
    expect(readSourceJumpNonce(nav1.state)).toBeGreaterThan(0);
    expect(readSourceJumpNonce(nav2.state)).toBeGreaterThan(
      readSourceJumpNonce(nav1.state)!,
    );

    const evidenceMsg = makeMessage({
      id: "msg-ev-1",
      raw_message: "Latency check found cache miss spike.",
      room_id: "sc-target",
    });

    const staged = stageVerificationFollowUp({
      accountId: "acc-1",
      helperName: "Perf Bot",
      jumpNonce: nav1.state.sourceJumpNonce,
      message: evidenceMsg,
      roomId: "sc-target",
      tenantId: "tenant-1",
    });
    expect(staged).not.toBeNull();

    const afterDraft = readRoomComposerDraft(targetScope);
    expect(afterDraft.body).toBe(
      "Existing unsent draft that must never be overwritten",
    );
    expect(afterDraft.mentions).toHaveLength(1);
    expect(afterDraft.contextMessages?.map((m) => m.id)).toEqual(["msg-ev-1"]);

    const pending = getPendingVerificationFollowUp(targetScope);
    expect(pending?.id).toBe(staged?.id);

    const consumed = consumePendingVerificationFollowUp(
      targetScope,
      staged!.id,
    );
    expect(consumed?.message.id).toBe("msg-ev-1");
    expect(getPendingVerificationFollowUp(targetScope)).toBeNull();
  });

  it("sanitizes secrets before persisting to localStorage, forbids cross-account/empty-account matching, and wipes on logout", () => {
    const accountAScope = {
      accountId: "acc-a",
      roomId: "sc-target",
      tenantId: "tenant-1",
    };
    const accountBScope = {
      accountId: "acc-b",
      roomId: "sc-target",
      tenantId: "tenant-1",
    };

    // Empty accountId must NEVER stage or match across accounts.
    const emptyStaged = stageVerificationFollowUp({
      accountId: "",
      helperName: "Perf Bot",
      jumpNonce: 1,
      message: makeMessage({
        id: "msg-empty-acc",
        raw_message: "Should not stage",
        room_id: "sc-target",
      }),
      roomId: "sc-target",
      tenantId: "tenant-1",
    });
    expect(emptyStaged).toBeNull();
    expect(getPendingVerificationFollowUp(accountAScope)).toBeNull();

    // Pre-persistence sanitization: raw secrets must never reach localStorage.
    writeRoomComposerDraft(accountAScope, {
      body: "Account A existing draft",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });

    const stagedA = stageVerificationFollowUp({
      accountId: "acc-a",
      helperName: "Sec Bot",
      jumpNonce: 2,
      message: makeMessage({
        id: "msg-secret-1",
        raw_message:
          "Checked Authorization: Token leak_tok_999 and dbPassword=super_secret_pw ok",
        room_id: "sc-target",
      }),
      roomId: "sc-target",
      tenantId: "tenant-1",
    });
    expect(stagedA).not.toBeNull();

    // Verify localStorage does NOT contain raw secrets.
    const rawStorageDump = Object.keys(window.localStorage)
      .map((k) => window.localStorage.getItem(k) ?? "")
      .join("\n");
    expect(rawStorageDump).not.toContain("leak_tok_999");
    expect(rawStorageDump).not.toContain("super_secret_pw");
    expect(rawStorageDump).toContain("Account A existing draft");

    // Account B cannot see or consume Account A's staged follow-up.
    expect(getPendingVerificationFollowUp(accountBScope)).toBeNull();
    expect(
      consumePendingVerificationFollowUp(accountBScope, stagedA!.id),
    ).toBeNull();
    expect(getPendingVerificationFollowUp(accountAScope)?.id).toBe(stagedA!.id);

    // Logout (`clearLocalQueuedPromptsStorage` -> `subscribeQueueAuth`) wipes BOTH in-memory and persisted follow-up context.
    clearLocalQueuedPromptsStorage();
    expect(getPendingVerificationFollowUp(accountAScope)).toBeNull();
    const draftAfterLogout = readRoomComposerDraft(accountAScope);
    expect(draftAfterLogout.contextMessages).toBeUndefined();
    expect(draftAfterLogout.body).toBe("Account A existing draft");
  });
});
