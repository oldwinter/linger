/**
 * Pure priority arbiter for Composer top-eave notices (`room-chat-composer-section.tsx`).
 *
 * Guarantees that at most ONE notice strip renders directly above the message
 * composer at any instant, ordered deterministically by urgency tier:
 *
 *   Tier 1 (High-risk Privacy / Airlock):
 *     high_risk_send_guard > airlock_manual_continue > airlock_decision
 *     > outbox_review > privacy_hold > live_airlock_bar > high_risk_send_notice
 *   Tier 1b (Docked Approval Card):
 *     docked_approval (non-deferrable offscreen pending approval)
 *   Tier 2 (Queued Messages):
 *     queued_messages
 *   Tier 3 (Active Goal):
 *     active_goal
 *   Tier 4 (Model / Draft Recovery & Operational):
 *     recovered_edit_draft > model_recovery > target_computer_notice
 *     > runtime_slash_notice > quote_expired > shareable_documents_error
 *     > agent_directory_error > model_setup
 *   Tier 5 (Suggestion Cards):
 *     correction_rule > meeting_routine > proactive_suggestion > room_sharing
 */

export type ComposerEaveTier =
  | "privacy_airlock"
  | "approval"
  | "queued_messages"
  | "active_goal"
  | "recovery"
  | "suggestion";

export type ComposerEaveKind =
  | "high_risk_send_guard"
  | "airlock_manual_continue"
  | "airlock_decision"
  | "outbox_review"
  | "privacy_hold"
  | "live_airlock_bar"
  | "high_risk_send_notice"
  | "docked_approval"
  | "queued_messages"
  | "active_goal"
  | "recovered_edit_draft"
  | "model_recovery"
  | "target_computer_notice"
  | "runtime_slash_notice"
  | "quote_expired"
  | "shareable_documents_error"
  | "agent_directory_error"
  | "model_setup"
  | "correction_rule"
  | "meeting_routine"
  | "proactive_suggestion"
  | "room_sharing";

export interface ComposerEaveMetadata {
  readonly kind: ComposerEaveKind;
  readonly priority: number;
  readonly tier: ComposerEaveTier;
  /** Whether the user can temporarily step past this notice to view the next queued item. */
  readonly deferrable: boolean;
}

export const COMPOSER_EAVE_CATALOG: Readonly<
  Record<ComposerEaveKind, ComposerEaveMetadata>
> = {
  // Tier 1: High-risk Privacy / Airlock
  high_risk_send_guard: {
    kind: "high_risk_send_guard",
    priority: 100,
    tier: "privacy_airlock",
    deferrable: false,
  },
  airlock_manual_continue: {
    kind: "airlock_manual_continue",
    priority: 105,
    tier: "privacy_airlock",
    deferrable: false,
  },
  airlock_decision: {
    kind: "airlock_decision",
    priority: 110,
    tier: "privacy_airlock",
    deferrable: false,
  },
  outbox_review: {
    kind: "outbox_review",
    priority: 115,
    tier: "privacy_airlock",
    deferrable: false,
  },
  privacy_hold: {
    kind: "privacy_hold",
    priority: 120,
    tier: "privacy_airlock",
    deferrable: false,
  },
  live_airlock_bar: {
    kind: "live_airlock_bar",
    priority: 130,
    tier: "privacy_airlock",
    deferrable: true,
  },
  high_risk_send_notice: {
    kind: "high_risk_send_notice",
    priority: 140,
    tier: "privacy_airlock",
    deferrable: true,
  },

  // Tier 1b: Non-deferrable offscreen pending approval card
  docked_approval: {
    kind: "docked_approval",
    priority: 150,
    tier: "approval",
    deferrable: false,
  },

  // Tier 2: Queued Messages
  queued_messages: {
    kind: "queued_messages",
    priority: 200,
    tier: "queued_messages",
    deferrable: true,
  },

  // Tier 3: Active Goal
  active_goal: {
    kind: "active_goal",
    priority: 300,
    tier: "active_goal",
    deferrable: true,
  },

  // Tier 4: Model / Draft recovery & operational notices
  recovered_edit_draft: {
    kind: "recovered_edit_draft",
    priority: 390,
    tier: "recovery",
    deferrable: true,
  },
  model_recovery: {
    kind: "model_recovery",
    priority: 400,
    tier: "recovery",
    deferrable: true,
  },
  target_computer_notice: {
    kind: "target_computer_notice",
    priority: 420,
    tier: "recovery",
    deferrable: true,
  },
  runtime_slash_notice: {
    kind: "runtime_slash_notice",
    priority: 430,
    tier: "recovery",
    deferrable: true,
  },
  quote_expired: {
    kind: "quote_expired",
    priority: 440,
    tier: "recovery",
    deferrable: true,
  },
  shareable_documents_error: {
    kind: "shareable_documents_error",
    priority: 450,
    tier: "recovery",
    deferrable: true,
  },
  agent_directory_error: {
    kind: "agent_directory_error",
    priority: 460,
    tier: "recovery",
    deferrable: true,
  },
  model_setup: {
    kind: "model_setup",
    priority: 470,
    tier: "recovery",
    deferrable: true,
  },

  // Tier 5: Suggestion cards
  correction_rule: {
    kind: "correction_rule",
    priority: 500,
    tier: "suggestion",
    deferrable: true,
  },
  meeting_routine: {
    kind: "meeting_routine",
    priority: 510,
    tier: "suggestion",
    deferrable: true,
  },
  proactive_suggestion: {
    kind: "proactive_suggestion",
    priority: 520,
    tier: "suggestion",
    deferrable: true,
  },
  room_sharing: {
    kind: "room_sharing",
    priority: 530,
    tier: "suggestion",
    deferrable: true,
  },
};

export interface ComposerEaveCandidate {
  readonly kind: ComposerEaveKind;
  readonly active: boolean;
  /** Optional stable token for per-occurrence dismissal (defaults to `kind`). */
  readonly token?: string;
}

export interface ComposerEaveArbitrationOptions {
  /** Candidate tokens explicitly dismissed/deferred by the user in this room visit. */
  readonly dismissedTokens?: ReadonlySet<string>;
  /** Optional 0-based inspection offset cycled via `+N more` without dismissing notices. */
  readonly cycleOffset?: number;
}

export interface ComposerEaveWinner {
  readonly kind: ComposerEaveKind;
  readonly tier: ComposerEaveTier;
  readonly token: string;
  readonly deferrable: boolean;
}

export interface ComposerEaveArbitrationResult {
  /** Strictly at most 1 notice wins the visible eave slot. */
  readonly activeEave: ComposerEaveWinner | null;
  /** Whether cycling (`+N more ->`) is safe without stepping onto or past a non-deferrable item. */
  readonly canCycle: boolean;
  /** Remaining active non-dismissed notices queued behind the winner, in priority order. */
  readonly queuedEaves: readonly ComposerEaveWinner[];
  /** Count of additional notices waiting behind `activeEave`. */
  readonly queuedCount: number;
}

export function composerEaveToken(candidate: {
  readonly kind: ComposerEaveKind;
  readonly token?: string;
}): string {
  return candidate.token && candidate.token.trim()
    ? `${candidate.kind}:${candidate.token.trim()}`
    : candidate.kind;
}

export function arbitrateComposerEave(
  candidates: readonly ComposerEaveCandidate[],
  options?: ComposerEaveArbitrationOptions,
): ComposerEaveArbitrationResult {
  const dismissed = options?.dismissedTokens;
  const deduped = new Map<ComposerEaveKind, ComposerEaveWinner>();

  for (const candidate of candidates) {
    if (!candidate.active) continue;
    const meta = COMPOSER_EAVE_CATALOG[candidate.kind];
    if (!meta) continue;
    const token = composerEaveToken(candidate);
    if (meta.deferrable && dismissed?.has(token)) {
      continue;
    }
    if (!deduped.has(candidate.kind)) {
      deduped.set(candidate.kind, {
        kind: meta.kind,
        tier: meta.tier,
        token,
        deferrable: meta.deferrable,
      });
    }
  }

  if (deduped.size === 0) {
    return {
      activeEave: null,
      canCycle: false,
      queuedEaves: [],
      queuedCount: 0,
    };
  }

  const ordered = [...deduped.values()].sort(
    (left, right) =>
      COMPOSER_EAVE_CATALOG[left.kind].priority -
      COMPOSER_EAVE_CATALOG[right.kind].priority,
  );
  const firstBlockingIndex = ordered.findIndex((item) => !item.deferrable);
  const cyclableCount =
    firstBlockingIndex === -1 ? ordered.length : firstBlockingIndex;
  const canCycle = cyclableCount > 1;
  const rawOffset = options?.cycleOffset ?? 0;
  if (canCycle && rawOffset > 0) {
    const startIndex = rawOffset % cyclableCount;
    const rotated = [
      ...ordered.slice(startIndex, cyclableCount),
      ...ordered.slice(0, startIndex),
      ...ordered.slice(cyclableCount),
    ];
    const [activeEave, ...queuedEaves] = rotated;
    return {
      activeEave: activeEave ?? null,
      canCycle,
      queuedEaves,
      queuedCount: queuedEaves.length,
    };
  }
  const [activeEave, ...queuedEaves] = ordered;

  return {
    activeEave: activeEave ?? null,
    canCycle,
    queuedEaves,
    queuedCount: queuedEaves.length,
  };
}
