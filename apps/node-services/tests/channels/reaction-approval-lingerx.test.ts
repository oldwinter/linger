import { describe, expect, it, vi } from "vitest";

import type {
  AdapterRunContext,
  ChannelAdapter,
  OutboundChannelMessage,
  SendOutcome,
} from "../../src/channels/adapter.js";
import {
  attachPendingApprovalReactionMeta,
  ChannelReactionApprovalHook,
  parseApprovalReactionEmoji,
} from "../../src/channels/reaction-approval-lingerx.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelDecisionRequest,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const VALID_DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;

function noopLogger() {
  const logger = {
    log: vi.fn(),
    child() {
      return logger;
    },
  };
  return logger;
}

class FakeChannelAdapter implements ChannelAdapter {
  readonly provider = "wechat" as const;
  readonly capabilities = { maxTextChars: 4000, supportsTyping: true };
  ctx: AdapterRunContext | undefined;
  readonly sent: OutboundChannelMessage[] = [];
  nextExternalMessageId = "ext_card_100";

  async start(ctx: AdapterRunContext): Promise<void> {
    this.ctx = ctx;
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) {
        resolve();
        return;
      }
      ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }

  async sendText(message: OutboundChannelMessage): Promise<SendOutcome> {
    this.sent.push(message);
    return {
      ok: true,
      externalMessageId: this.nextExternalMessageId,
    };
  }
}

describe("parseApprovalReactionEmoji", () => {
  it("accepts thumbs-up and thumbs-down Unicode reactions including skin tones", () => {
    expect(parseApprovalReactionEmoji("👍")).toBe("approve");
    expect(parseApprovalReactionEmoji("👍🏽")).toBe("approve");
    expect(parseApprovalReactionEmoji("👍️")).toBe("approve");
    expect(parseApprovalReactionEmoji("👎")).toBe("deny");
    expect(parseApprovalReactionEmoji("👎🏻")).toBe("deny");
  });

  it("supports platform shortcodes only when allowShortcodes is enabled", () => {
    expect(parseApprovalReactionEmoji("+1", { allowShortcodes: true })).toBe(
      "approve",
    );
    expect(
      parseApprovalReactionEmoji(":thumbsup:", { allowShortcodes: true }),
    ).toBe("approve");
    expect(
      parseApprovalReactionEmoji("thumbsdown", { allowShortcodes: true }),
    ).toBe("deny");
    expect(
      parseApprovalReactionEmoji("+1", { allowShortcodes: false }),
    ).toBeUndefined();
    expect(
      parseApprovalReactionEmoji("thumbsup", { allowShortcodes: false }),
    ).toBeUndefined();
  });

  it("never matches natural-language words or unrelated emojis", () => {
    for (const raw of [
      "ok",
      "yes",
      "approve",
      "good",
      "no",
      "❤️",
      "😂",
      "👍 ok",
    ]) {
      expect(
        parseApprovalReactionEmoji(raw, { allowShortcodes: true }),
      ).toBeUndefined();
    }
  });
});

describe("ChannelReactionApprovalHook", () => {
  it("enforces owner identity, payload_digest lock, target correlation, expiry, and Tier C refusal", async () => {
    const decisions: Array<{
      decisionId: string;
      req: InternalIMChannelDecisionRequest;
    }> = [];
    const reports: InternalIMChannelStatusReport[] = [];
    const notices: string[] = [];
    const nowMs = Date.parse("2026-12-15T10:00:00Z");

    const teamHub: ChannelsTeamHubClient = {
      async listEnabledBindings() {
        return [];
      },
      async reportStatus(_id, report) {
        reports.push(report);
        return true;
      },
      async ingestInbound() {
        return { ok: true, value: { accepted: true, kind: "message" } };
      },
      async decideCard(_id, decisionId, req) {
        decisions.push({ decisionId, req });
        return "ok";
      },
      async listOutbound() {
        return undefined;
      },
    };

    const hook = new ChannelReactionApprovalHook({
      teamHub,
      logger: noopLogger(),
      nowMs: () => nowMs,
    });

    const makeRunner = (overrides?: {
      ownerExternalId?: string;
      decisionKind?: string;
      payloadDigest?: string;
      expiresAt?: string;
      outboundExternalMessageId?: string;
    }) => {
      const baseCard = attachPendingApprovalReactionMeta(
        {
          kind: "approval",
          decisionId: "dec_draft_1",
          version: 2,
          title: "Send email to bob@example.com",
          decisionKind: overrides?.decisionKind ?? "connector_write",
        },
        {
          payloadDigest:
            overrides && "payloadDigest" in overrides
              ? overrides.payloadDigest
              : VALID_DIGEST,
          ...(overrides?.expiresAt ? { expiresAt: overrides.expiresAt } : {}),
          outboundExternalMessageId:
            overrides?.outboundExternalMessageId ?? "ext_msg_1",
        },
      );
      return {
        bindingId: "bind_1",
        provider: "telegram",
        ownerExternalId:
          overrides && "ownerExternalId" in overrides
            ? overrides.ownerExternalId
            : "owner_42",
        pendingCard: baseCard,
        sendNotice: async (text: string) => {
          notices.push(text);
        },
      };
    };

    // 1. Non-owner sender rejected silently.
    const rNonOwner = await hook.handleReaction(makeRunner(), {
      reactionEventId: "rx_1",
      senderExternalId: "stranger_99",
      emoji: "👍",
      targetExternalMessageId: "ext_msg_1",
      receivedAtMs: nowMs,
    });
    expect(rNonOwner.outcome).toBe("rejected_owner_mismatch");
    expect(decisions).toHaveLength(0);

    // 2. Unbound channel rejected fail-closed.
    const rUnbound = await hook.handleReaction(
      makeRunner({ ownerExternalId: undefined }),
      {
        reactionEventId: "rx_2",
        senderExternalId: "owner_42",
        emoji: "👍",
        receivedAtMs: nowMs,
      },
    );
    expect(rUnbound.outcome).toBe("rejected_owner_mismatch");

    // 3. Tier C cli_action_confirmation refused.
    const rCli = await hook.handleReaction(
      makeRunner({ decisionKind: "cli_action_confirmation" }),
      {
        reactionEventId: "rx_3",
        senderExternalId: "owner_42",
        emoji: "👍",
        receivedAtMs: nowMs,
      },
    );
    expect(rCli.outcome).toBe("rejected_unsupported_card");

    // 4. Missing payload_digest fails closed on approve.
    const rMissingDigest = await hook.handleReaction(
      makeRunner({ payloadDigest: undefined }),
      {
        reactionEventId: "rx_4",
        senderExternalId: "owner_42",
        emoji: "👍",
        receivedAtMs: nowMs,
      },
    );
    expect(rMissingDigest.outcome).toBe("rejected_missing_digest");

    // 5. Mismatched expectedPayloadDigest fails closed.
    const rBadDigest = await hook.handleReaction(makeRunner(), {
      reactionEventId: "rx_5",
      senderExternalId: "owner_42",
      emoji: "👍",
      expectedPayloadDigest: OTHER_DIGEST,
      receivedAtMs: nowMs,
    });
    expect(rBadDigest.outcome).toBe("rejected_digest_mismatch");

    // 6. Wrong target external message ID rejected.
    const rWrongTarget = await hook.handleReaction(makeRunner(), {
      reactionEventId: "rx_6",
      senderExternalId: "owner_42",
      emoji: "👍",
      targetExternalMessageId: "ext_msg_old",
      receivedAtMs: nowMs,
    });
    expect(rWrongTarget.outcome).toBe("rejected_target_mismatch");

    // 7. Expired background approval fails closed and notifies owner.
    const expiredRunner = makeRunner({
      expiresAt: "2026-12-15T09:59:00Z",
    });
    const rExpired = await hook.handleReaction(expiredRunner, {
      reactionEventId: "rx_7",
      senderExternalId: "owner_42",
      emoji: "👍",
      targetExternalMessageId: "ext_msg_1",
      receivedAtMs: nowMs,
    });
    expect(rExpired.outcome).toBe("rejected_expired");
    expect(expiredRunner.pendingCard).toBeUndefined();
    expect(notices.at(-1)).toContain("expired");
    expect(decisions).toHaveLength(0);

    // 8. Bound owner + matching digest + matching target approves cleanly!
    const validRunner = makeRunner({
      expiresAt: "2026-12-15T10:30:00Z",
    });
    const rApproved = await hook.handleReaction(validRunner, {
      reactionEventId: "rx_8",
      senderExternalId: "owner_42",
      emoji: "👍",
      targetExternalMessageId: "ext_msg_1",
      expectedPayloadDigest: VALID_DIGEST,
      receivedAtMs: nowMs,
    });
    expect(rApproved.handled).toBe(true);
    expect(rApproved.outcome).toBe("approved");
    expect(validRunner.pendingCard).toBeUndefined();
    expect(decisions).toEqual([
      {
        decisionId: "dec_draft_1",
        req: {
          expected_version: 2,
          decision: "approve",
          sender_external_id: "owner_42",
          source: "emoji_reaction",
          expected_payload_digest: VALID_DIGEST,
        },
      },
    ]);

    // 9. Duplicate reaction event ID is deduplicated.
    const rDup = await hook.handleReaction(makeRunner(), {
      reactionEventId: "rx_8",
      senderExternalId: "owner_42",
      emoji: "👍",
      receivedAtMs: nowMs,
    });
    expect(rDup.outcome).toBe("duplicate");
    expect(decisions).toHaveLength(1);
    expect(
      reports.some((r) => r.clear_pending_card_decision_id === "dec_draft_1"),
    ).toBe(true);
  });
});

describe("ChannelSupervisor reaction approval integration", () => {
  it("binds outbound approval payload_digest and approves via structured 👍 reaction or bare emoji reply", async () => {
    const adapter = new FakeChannelAdapter();
    const decisions: Array<{
      decisionId: string;
      req: InternalIMChannelDecisionRequest;
    }> = [];
    const inbounds: string[] = [];
    const binding: InternalIMChannelBinding = {
      id: "bind_wx",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "act_human",
      provider: "wechat",
      enabled: true,
      credentials: { bot_token: "tok" },
      config: { remote_user_id: "owner@im.wechat" },
      adapter_state: {},
      another_me_actor_id: "act_am",
      another_me_room_id: "room_wx",
      outbound_room_id: "room_wx",
      outbound_room_seq: 10,
      runtime_status: "connected",
    };

    let outboundPages: InternalIMChannelOutboundPage[] = [
      {
        room_id: "room_wx",
        another_me_actor_id: "act_am",
        human_actor_id: "act_human",
        latest_room_seq: 11,
        has_more: false,
        items: [
          {
            room_seq: 11,
            event_type: "message_created",
            message_id: "msg_card_1",
            author_actor_id: "act_am",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message:
              "@Alice Approval needed: Send email to bob@example.com",
            card: {
              kind: "connector_write",
              status: "pending",
              title: "Send email to bob@example.com",
              decision_id: "dec_wx_1",
              version: 1,
              payload_digest: VALID_DIGEST,
              decision_owner: { id: "act_human" },
              connector_write: { title: "Send email to bob@example.com" },
            },
          },
        ],
      },
    ];

    const teamHub: ChannelsTeamHubClient = {
      async listEnabledBindings() {
        return [binding];
      },
      async reportStatus() {
        return true;
      },
      async ingestInbound(_id, req) {
        inbounds.push(req.text ?? "");
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_wx" },
        };
      },
      async decideCard(_id, decisionId, req) {
        decisions.push({ decisionId, req });
        return "ok";
      },
      async listOutbound() {
        return (
          outboundPages.shift() ?? {
            room_id: "room_wx",
            another_me_actor_id: "act_am",
            human_actor_id: "act_human",
            latest_room_seq: 11,
            has_more: false,
            items: [],
          }
        );
      },
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: noopLogger(),
      createAdapter: () => adapter,
    });
    await supervisor.reconcile();
    await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThan(0));

    // Stranger reaction must be silently rejected.
    await adapter.ctx!.onReaction!({
      reactionEventId: "evt_stranger",
      senderExternalId: "stranger@im.wechat",
      emoji: "👍",
      targetExternalMessageId: "ext_card_100",
      receivedAtMs: Date.now(),
    });
    expect(decisions).toHaveLength(0);

    // Owner structured 👍 reaction approves with locked payload_digest.
    await adapter.ctx!.onReaction!({
      reactionEventId: "evt_owner_approve",
      senderExternalId: "owner@im.wechat",
      emoji: "👍",
      targetExternalMessageId: "ext_card_100",
      receivedAtMs: Date.now(),
    });
    expect(decisions).toEqual([
      {
        decisionId: "dec_wx_1",
        req: {
          expected_version: 1,
          decision: "approve",
          sender_external_id: "owner@im.wechat",
          source: "emoji_reaction",
          expected_payload_digest: VALID_DIGEST,
        },
      },
    ]);
    expect(inbounds).toHaveLength(0);

    // Deliver a second pending card and test bare 👎 plain-text fallback.
    outboundPages = [
      {
        room_id: "room_wx",
        another_me_actor_id: "act_am",
        human_actor_id: "act_human",
        latest_room_seq: 12,
        has_more: false,
        items: [
          {
            room_seq: 12,
            event_type: "message_created",
            message_id: "msg_card_2",
            author_actor_id: "act_am",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message: "@Alice Approval needed: Post to Slack",
            card: {
              kind: "connector_write",
              status: "pending",
              title: "Post to Slack",
              decision_id: "dec_wx_2",
              version: 1,
              payload_digest: OTHER_DIGEST,
              decision_owner: { id: "act_human" },
              connector_write: { title: "Post to Slack" },
            },
          },
        ],
      },
    ];
    supervisor.wakeRoom("room_wx");
    await vi.waitFor(() => expect(adapter.sent.length).toBeGreaterThan(1));

    await adapter.ctx!.onInbound({
      externalId: "wx_deny_emoji",
      senderExternalId: "owner@im.wechat",
      text: "👎",
      receivedAtMs: Date.now(),
    });
    expect(decisions).toHaveLength(2);
    expect(decisions[1]).toEqual({
      decisionId: "dec_wx_2",
      req: {
        expected_version: 1,
        decision: "deny",
        sender_external_id: "owner@im.wechat",
        source: "emoji_reaction",
        expected_payload_digest: OTHER_DIGEST,
      },
    });
    expect(inbounds).toHaveLength(0);

    await supervisor.stop();
  });

  it("blocks non-owner text replies without wiping pendingCard, preserves pendingCard on 403 forbidden, and fails closed on missing outbound IDs while supporting multi-chunk cards (#1484)", async () => {
    // 1. Reaction Gate 3 fail-closed when outboundExternalMessageId/Ids are missing.
    const hookDecisions: string[] = [];
    const hookReports: InternalIMChannelStatusReport[] = [];
    let hookDecideOutcome: "ok" | "forbidden" = "ok";
    const hook = new ChannelReactionApprovalHook({
      teamHub: {
        async listEnabledBindings() {
          return [];
        },
        async reportStatus(_id, report) {
          hookReports.push(report);
          return true;
        },
        async ingestInbound() {
          return { ok: true, value: { accepted: true, kind: "message" } };
        },
        async decideCard(_id, decisionId) {
          hookDecisions.push(decisionId);
          return hookDecideOutcome;
        },
        async listOutbound() {
          return undefined;
        },
      },
      logger: noopLogger(),
      nowMs: () => Date.parse("2026-12-15T10:00:00Z"),
    });

    const untrackedCard = attachPendingApprovalReactionMeta(
      {
        kind: "approval",
        decisionId: "dec_untracked",
        version: 1,
        title: "Dangerous write",
        decisionKind: "connector_write",
      },
      { payloadDigest: VALID_DIGEST },
    );
    const untrackedRunner = {
      bindingId: "bind_untracked",
      provider: "telegram",
      ownerExternalId: "owner_42",
      pendingCard: untrackedCard,
      sendNotice: async () => undefined,
    };
    const rUnrelated = await hook.handleReaction(untrackedRunner, {
      reactionEventId: "rx_unrelated_1",
      senderExternalId: "owner_42",
      emoji: "👍",
      targetExternalMessageId: "historical_msg_999",
      receivedAtMs: Date.parse("2026-12-15T10:00:00Z"),
    });
    expect(rUnrelated.outcome).toBe("rejected_target_mismatch");
    expect(hookDecisions).toHaveLength(0);
    expect(untrackedRunner.pendingCard?.decisionId).toBe("dec_untracked");

    // 2. Reaction forbidden (403) MUST NOT wipe runner.pendingCard or send clear_pending_card.
    hookDecideOutcome = "forbidden";
    const trackedCard = attachPendingApprovalReactionMeta(
      {
        kind: "approval",
        decisionId: "dec_403_keep",
        version: 1,
        title: "Protected write",
        decisionKind: "connector_write",
      },
      {
        payloadDigest: VALID_DIGEST,
        outboundExternalMessageIds: ["ext_chunk_1", "ext_chunk_2"],
      },
    );
    const forbiddenRunner = {
      bindingId: "bind_403",
      provider: "telegram",
      ownerExternalId: "owner_42",
      pendingCard: trackedCard,
      sendNotice: async () => undefined,
    };
    const rForbidden = await hook.handleReaction(forbiddenRunner, {
      reactionEventId: "rx_403",
      senderExternalId: "owner_42",
      emoji: "👍",
      targetExternalMessageId: "ext_chunk_1",
      receivedAtMs: Date.parse("2026-12-15T10:00:00Z"),
    });
    expect(rForbidden.outcome).toBe("forbidden");
    expect(forbiddenRunner.pendingCard?.decisionId).toBe("dec_403_keep");
    expect(hookReports.some((r) => r.clear_pending_card)).toBe(false);

    // 3. Multi-chunk outbound approval card accepts 👍 on chunk 1 (not just last chunk!).
    class MultiChunkAdapter extends FakeChannelAdapter {
      override readonly capabilities = {
        maxTextChars: 60,
        supportsTyping: true,
      };
      chunkCounter = 0;
      override async sendText(
        message: OutboundChannelMessage,
      ): Promise<SendOutcome> {
        this.sent.push(message);
        this.chunkCounter += 1;
        return {
          ok: true,
          externalMessageId: `ext_chunk_${String(this.chunkCounter)}`,
        };
      }
    }

    const multiAdapter = new MultiChunkAdapter();
    const supDecisions: Array<{
      decisionId: string;
      req: InternalIMChannelDecisionRequest;
    }> = [];
    const supReports: InternalIMChannelStatusReport[] = [];
    let supDecideOutcome: "ok" | "forbidden" = "ok";

    const multiBinding: InternalIMChannelBinding = {
      id: "bind_1484",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "act_human",
      provider: "wechat",
      enabled: true,
      credentials: { bot_token: "tok" },
      config: { remote_user_id: "owner@im.wechat" },
      adapter_state: {},
      another_me_actor_id: "act_am",
      another_me_room_id: "room_1484",
      outbound_room_id: "room_1484",
      outbound_room_seq: 1,
      runtime_status: "connected",
    };

    const longBody =
      "Please carefully review this multi-chunk approval card summary before approving execution on the connected service.";
    const multiOutboundPages: InternalIMChannelOutboundPage[] = [
      {
        room_id: "room_1484",
        another_me_actor_id: "act_am",
        human_actor_id: "act_human",
        latest_room_seq: 2,
        has_more: false,
        items: [
          {
            room_seq: 2,
            event_type: "message_created",
            message_id: "msg_multi_1",
            author_actor_id: "act_am",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message: longBody,
            card: {
              kind: "connector_write",
              status: "pending",
              title: "Send production announcement to all customers",
              decision_id: "dec_multi_chunk",
              version: 1,
              payload_digest: VALID_DIGEST,
              decision_owner: { id: "act_human" },
              connector_write: {
                title: "Send production announcement to all customers",
              },
            },
          },
        ],
      },
    ];

    const multiSupervisor = new ChannelSupervisor({
      teamHub: {
        async listEnabledBindings() {
          return [multiBinding];
        },
        async reportStatus(_id, report) {
          supReports.push(report);
          return true;
        },
        async ingestInbound() {
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_1484" },
          };
        },
        async decideCard(_id, decisionId, req) {
          supDecisions.push({ decisionId, req });
          return supDecideOutcome;
        },
        async listOutbound() {
          return (
            multiOutboundPages.shift() ?? {
              room_id: "room_1484",
              another_me_actor_id: "act_am",
              human_actor_id: "act_human",
              latest_room_seq: 2,
              has_more: false,
              items: [],
            }
          );
        },
      },
      logger: noopLogger(),
      createAdapter: () => multiAdapter,
    });

    await multiSupervisor.reconcile();
    await vi.waitFor(() =>
      expect(supReports.some((r) => Boolean(r.pending_card))).toBe(true),
    );
    expect(multiAdapter.sent.length).toBeGreaterThan(1);
    const reportsBeforeReplies = supReports.length;

    // Non-owner text reply "1" MUST be ignored without calling decideCard or clearing pendingCard.
    await multiAdapter.ctx!.onInbound({
      externalId: "evt_stranger_text",
      senderExternalId: "attacker@im.wechat",
      text: "1",
      receivedAtMs: Date.now(),
    });
    expect(supDecisions).toHaveLength(0);
    expect(
      supReports
        .slice(reportsBeforeReplies)
        .filter((r) => r.clear_pending_card),
    ).toEqual([]);

    // Even if TeamHub returns 403 forbidden for a text reply, pendingCard MUST NOT be wiped.
    supDecideOutcome = "forbidden";
    await multiAdapter.ctx!.onInbound({
      externalId: "evt_owner_403",
      senderExternalId: "owner@im.wechat",
      text: "1",
      receivedAtMs: Date.now(),
    });
    expect(supDecisions).toHaveLength(1);
    expect(
      supReports
        .slice(reportsBeforeReplies)
        .filter((r) => r.clear_pending_card),
    ).toEqual([]);

    // Owner reacts 👍 on CHUNK 1 (ext_chunk_1) — card is still intact and chunk 1 ID is accepted!
    supDecideOutcome = "ok";
    await multiAdapter.ctx!.onReaction!({
      reactionEventId: "evt_chunk1_thumbsup",
      senderExternalId: "owner@im.wechat",
      emoji: "👍",
      targetExternalMessageId: "ext_chunk_1",
      receivedAtMs: Date.now(),
    });
    expect(supDecisions).toHaveLength(2);
    expect(supDecisions[1]).toEqual({
      decisionId: "dec_multi_chunk",
      req: {
        expected_version: 1,
        decision: "approve",
        sender_external_id: "owner@im.wechat",
        source: "emoji_reaction",
        expected_payload_digest: VALID_DIGEST,
      },
    });

    await multiSupervisor.stop();
  });
});
