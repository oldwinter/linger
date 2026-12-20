import { describe, expect, it } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import zhCN from "@/i18n/locales/zh-CN.json";
import { translate } from "@/i18n/language";

import { actionHomeMessages } from "./action-home.messages";
import {
  computeTomorrowMorningIso,
  filterVisibleActionHomeItems,
  formatActionHomeFact,
  localizeActionHomeMuteLabel,
  mergeActionHomeMuteRules,
  normalizeActionHomeFeed,
  normalizeActionHomeMuteRules,
  resolveActionHomeDetailPath,
  resolveActionHomeError,
  unwrapTeamHubError,
} from "./action-home-model";
import type { ActionHomeItem, ActionHomeMuteRule } from "./types";

const FORBIDDEN_TECHNICAL_JARGON =
  /\b(?:git|repo|repository|branch|commit|project|daemon|pull\s+request|pr|ci|routine|routines)\b/iu;
// Forbidden zh-CN legacy/jargon terms (encoded as Unicode escapes for the English-only repo rule).
const FORBIDDEN_ZH_TERMS =
  /(?:\u4f8b\u7a0b|\u4f8b\u884c|\u5b9a\u65f6\u4efb\u52a1|\u667a\u80fd\u4f53|\u623f\u95f4|\u60a8|\u5b88\u62a4\u8fdb\u7a0b|\u4ee3\u7801\u4ed3\u5e93|\u5206\u652f)/u;

describe("action-home model and terminology guards", () => {
  it("keeps all English and zh-CN Action Home copy free of git, project, daemon, and legacy glossary jargon", () => {
    const enEntries: readonly [string, string][] = Object.entries(
      actionHomeMessages,
    ).map(([key, msg]) => [key, String(msg.source)]);
    const zhCatalog = zhCN.actionHome as Record<string, string> | undefined;
    expect(zhCatalog).toBeDefined();

    for (const [key, text] of enEntries) {
      expect(
        FORBIDDEN_TECHNICAL_JARGON.test(text),
        `English key actionHome.${key} leaked forbidden jargon: ${text}`,
      ).toBe(false);
    }
    for (const [key, text] of Object.entries(zhCatalog ?? {})) {
      expect(
        FORBIDDEN_TECHNICAL_JARGON.test(text),
        `zh-CN key actionHome.${key} leaked forbidden English jargon: ${text}`,
      ).toBe(false);
      expect(
        FORBIDDEN_ZH_TERMS.test(text),
        `zh-CN key actionHome.${key} leaked forbidden Chinese jargon: ${text}`,
      ).toBe(false);
    }
  });

  it("formats only waiting work item system suffixes and keeps other facts verbatim", () => {
    const fact =
      "Task — Codex subscription quota resets at 2026-12-19T22:15:38Z";
    const item: ActionHomeItem = {
      can_mute: false,
      category: "waiting_work_item",
      created_at: "2026-12-15T09:10:00Z",
      fact,
      id: "waiting:a",
      priority: "high",
      source: "needs_you",
      verb_kind: "resume",
    };
    const formatted = formatActionHomeFact(item, translate, "en-US");
    expect(formatted).toContain("Task — Codex subscription quota resets at ");
    expect(formatted).not.toContain("T22:15:38Z");
    expect(
      formatActionHomeFact({ ...item, category: "decision_email" }, translate),
    ).toBe(fact);
    expect(
      formatActionHomeFact({ ...item, source: "look_around" }, translate),
    ).toBe(fact);
  });

  it("defensively normalizes Go-null slices and partial feed responses", () => {
    const normalized = normalizeActionHomeFeed({
      counts: {
        connector_alert: 0,
        due_followup: 0,
        look_around: 0,
        muted: 0,
        needs_you: 0,
        total: 0,
      },
      generated_at: "2026-12-15T09:00:00Z",
      items: null as unknown as ActionHomeItem[],
      muted_rules: null as unknown as ActionHomeMuteRule[],
    });
    expect(normalized.items).toEqual([]);
    expect(normalized.muted_rules).toEqual([]);
    expect(normalized.counts.total).toBe(0);
  });

  it("filters muted proactive categories and session-ignored items without silencing non-mutable approvals", () => {
    const decisionItem: ActionHomeItem = {
      can_mute: false,
      category: "decision_email",
      created_at: "2026-12-15T09:00:00Z",
      fact: "Send recap email to Sarah",
      id: "decision:dec_1",
      priority: "urgent",
      source: "needs_you",
      verb_kind: "send_draft",
    };
    const lookAroundItem: ActionHomeItem = {
      can_mute: true,
      category: "code_health",
      created_at: "2026-12-15T08:50:00Z",
      fact: "Tidy up loose follow-up notes",
      id: "look_around:sug_1",
      mute_key: "look_around.code_health",
      priority: "normal",
      source: "look_around",
      verb_kind: "organize",
    };
    const connectorItem: ActionHomeItem = {
      can_mute: true,
      category: "connector_expired",
      connector: {
        connection_id: "conn_1",
        display_name: "Gmail",
        provider: "gmail",
        revision: 2,
        status: "expired",
        supports_reauthorization: true,
      },
      created_at: "2026-12-15T08:40:00Z",
      fact: "Gmail",
      id: "connector:conn_1",
      mute_key: "connector_alert.gmail",
      priority: "high",
      source: "connector_alert",
      verb_kind: "reconnect",
    };

    const visible = filterVisibleActionHomeItems({
      ignoredIds: ["connector:conn_1"],
      items: [decisionItem, lookAroundItem, connectorItem],
      mutedRules: [
        {
          category: "code_health",
          label: "Cleanup tips",
          muted_at: "2026-12-15T09:01:00Z",
          rule_key: "look_around.code_health",
          source: "look_around",
        },
      ],
    });
    expect(visible.map((item) => item.id)).toEqual(["decision:dec_1"]);
  });

  it("formats structured connector alert facts and localized mute labels", () => {
    const expiredConnector: ActionHomeItem = {
      can_mute: true,
      category: "connector_expired",
      connector: {
        account_label: "alex@example.com",
        connection_id: "conn_1",
        display_name: "Gmail",
        provider: "gmail",
        revision: 2,
        status: "expired",
        supports_reauthorization: true,
      },
      created_at: "2026-12-15T08:40:00Z",
      fact: "Gmail",
      id: "connector:conn_1",
      mute_key: "connector_alert.gmail",
      priority: "high",
      source: "connector_alert",
      verb_kind: "reconnect",
    };
    expect(formatActionHomeFact(expiredConnector, translate)).toContain(
      "Gmail (alex@example.com)",
    );
    expect(
      localizeActionHomeMuteLabel(
        {
          category: "stale_branch",
          label: "stale_branch",
          rule_key: "look_around.stale_branch",
          source: "look_around",
        },
        translate,
      ),
    ).toBe("Cleanup tips");
  });

  it("merges mute rules deduplicated by rule_key and computes future tomorrow morning timestamps", () => {
    const merged = mergeActionHomeMuteRules(
      [
        {
          category: "code_health",
          label: "Cleanup tips",
          muted_at: "2026-12-15T09:05:00Z",
          rule_key: "look_around.code_health",
          source: "look_around",
        },
      ],
      [
        {
          category: "code_health",
          label: "Old label",
          muted_at: "2026-12-15T09:00:00Z",
          rule_key: "look_around.code_health",
          source: "look_around",
        },
        {
          category: "tracking_meeting",
          label: "Schedule follow-ups",
          muted_at: "2026-12-15T09:10:00Z",
          rule_key: "due_followup.tracking_meeting",
          source: "due_followup",
        },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.rule_key).toBe("due_followup.tracking_meeting");
    expect(merged[1]?.label).toBe("Cleanup tips");

    const now = new Date("2026-12-15T10:00:00Z");
    const tomorrow = new Date(computeTomorrowMorningIso(now));
    expect(tomorrow.getTime()).toBeGreaterThan(now.getTime());

    expect(
      resolveActionHomeDetailPath("ten_1", {
        can_mute: false,
        category: "decision_email",
        created_at: "2026-12-15T09:00:00Z",
        decision: {
          can_quick_approve: true,
          decision_id: "dec_1",
          expected_version: 1,
          kind: "connector_write",
          message_id: "msg_1",
          room_id: "room_1",
          room_name: "Another Me",
        },
        fact: "Send draft",
        id: "decision:dec_1",
        priority: "urgent",
        source: "needs_you",
        verb_kind: "send_draft",
      }),
    ).toBe("/t/ten_1/rooms/room_1/chat?message=msg_1");
  });

  it("handles null muted_at, null label, and null entries in mute rules safely (#1520)", () => {
    const normalized = normalizeActionHomeMuteRules([
      null,
      {
        category: "connector_expired",
        label: null as unknown as string,
        muted_at: null as unknown as string,
        rule_key: "connector_alert.gmail",
        source: "connector_alert",
      },
    ]);
    expect(normalized).toHaveLength(1);
    expect(localizeActionHomeMuteLabel(normalized[0]!, translate)).toBeTruthy();

    const merged = mergeActionHomeMuteRules(
      [
        {
          category: "connector_expired",
          label: null as unknown as string,
          muted_at: null as unknown as string,
          rule_key: "connector_alert.gmail",
          source: "connector_alert",
        },
      ],
      [
        {
          category: "code_health",
          label: "Cleanup",
          muted_at: "2026-12-15T09:00:00Z",
          rule_key: "look_around.code_health",
          source: "look_around",
        },
      ],
    );
    expect(merged).toHaveLength(2);
  });

  it("maps structured TeamHub error codes and statuses into actionable feedback with refresh hints", () => {
    const workItemCard: ActionHomeItem = {
      can_mute: true,
      category: "waiting_work_item",
      created_at: "2026-12-20T09:00:00Z",
      fact: "Follow up on release checklist",
      id: "waiting:wi_1",
      priority: "high",
      source: "needs_you",
      verb_kind: "resume",
      work_item: {
        state: "waiting",
        version: 2,
        work_item_id: "wi_1",
      },
    };
    const decisionCard: ActionHomeItem = {
      can_mute: false,
      category: "decision_email",
      created_at: "2026-12-20T09:00:00Z",
      decision: {
        can_quick_approve: true,
        decision_id: "dec_1",
        expected_version: 2,
        kind: "connector_write",
        message_id: "msg_1",
        room_id: "room_1",
        room_name: "Desk",
      },
      fact: "Send draft",
      id: "decision:dec_1",
      priority: "urgent",
      source: "needs_you",
      verb_kind: "send_draft",
    };
    const connectorCard: ActionHomeItem = {
      can_mute: true,
      category: "connector_expired",
      connector: {
        connection_id: "conn_1",
        display_name: "Feishu Mail",
        provider: "feishu",
        revision: 2,
        status: "expired",
        supports_reauthorization: true,
      },
      created_at: "2026-12-20T09:00:00Z",
      fact: "Feishu Mail",
      id: "connector:conn_1",
      priority: "high",
      source: "connector_alert",
      verb_kind: "reconnect",
    };

    const acceptance = resolveActionHomeError(
      new TeamHubError({
        code: "WORK_ITEM_ACCEPTANCE_REQUIRED",
        message: "acceptance required",
        status: 409,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(acceptance.shouldRefresh).toBe(true);
    expect(acceptance.message).toBe(
      actionHomeMessages.receiptAcceptanceRequired.source,
    );
    expect(acceptance.detailLink?.to).toBe("/t/ten_1/dashboard/wi_1");

    const openWork = resolveActionHomeError(
      new TeamHubError({
        code: "WORK_ITEM_HAS_OPEN_WORK",
        message: "open work",
        status: 409,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(openWork.shouldRefresh).toBe(true);
    expect(openWork.message).toBe(
      actionHomeMessages.receiptBlockedByOpenWork.source,
    );
    expect(openWork.detailLink?.to).toBe("/t/ten_1/dashboard/wi_1");

    const wrappedDigest = new Error("Digest changed", {
      cause: new TeamHubError({
        code: "PAYLOAD_DIGEST_MISMATCH",
        message: "mismatch",
        status: 409,
      }),
    });
    expect(unwrapTeamHubError(wrappedDigest)?.code).toBe(
      "PAYLOAD_DIGEST_MISMATCH",
    );
    const digestFeedback = resolveActionHomeError(wrappedDigest, {
      item: decisionCard,
      t: translate,
      tenantId: "ten_1",
    });
    expect(digestFeedback.shouldRefresh).toBe(true);
    expect(digestFeedback.message).toBe(
      actionHomeMessages.receiptApprovalChanged.source,
    );
    expect(digestFeedback.detailLink?.to).toBe(
      "/t/ten_1/rooms/room_1/chat?message=msg_1",
    );

    const connectorFeedback = resolveActionHomeError(
      new TeamHubError({
        code: "FEISHU_SCOPES_NOT_ENABLED",
        message: "scopes missing",
        status: 409,
      }),
      { item: connectorCard, t: translate, tenantId: "ten_1" },
    );
    expect(connectorFeedback.shouldRefresh).toBe(true);
    expect(connectorFeedback.detailLink?.to).toBe("/t/ten_1/apps");
    expect(connectorFeedback.message).toContain("Feishu Mail");

    const conflict = resolveActionHomeError(
      new TeamHubError({
        code: "WORK_ITEM_CONFLICT",
        message: "state conflicts",
        status: 409,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(conflict.shouldRefresh).toBe(true);
    expect(conflict.message).toBe(actionHomeMessages.receiptItemChanged.source);
    expect(conflict.detailLink?.to).toBe("/t/ten_1/dashboard/wi_1");

    const notFound = resolveActionHomeError(
      new TeamHubError({
        code: "NOT_FOUND",
        message: "missing",
        status: 404,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(notFound.shouldRefresh).toBe(true);
    expect(notFound.detailLink).toBeUndefined();
    expect(notFound.message).toBe(
      actionHomeMessages.receiptItemUnavailable.source,
    );

    const forbidden = resolveActionHomeError(
      new TeamHubError({
        code: "WORK_ITEM_FORBIDDEN",
        message: "forbidden",
        status: 403,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(forbidden.shouldRefresh).toBe(true);
    expect(forbidden.message).toBe(
      actionHomeMessages.receiptActionForbidden.source,
    );

    const unauth = resolveActionHomeError(
      new TeamHubError({
        code: "UNAUTHENTICATED",
        message: "expired",
        status: 401,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(unauth.shouldRefresh).toBe(false);
    expect(unauth.message).toBe(
      actionHomeMessages.receiptSessionExpired.source,
    );

    const serverErr = resolveActionHomeError(
      new TeamHubError({
        code: "INTERNAL",
        message: "boom",
        status: 500,
      }),
      { item: workItemCard, t: translate, tenantId: "ten_1" },
    );
    expect(serverErr.shouldRefresh).toBe(false);
    expect(serverErr.message).toBe(
      actionHomeMessages.receiptActionFailed.source,
    );
  });
});
