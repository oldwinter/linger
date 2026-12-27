import {
  LockIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { useOptionalApprovalUxCard } from "./approval-ux-lingerx/approval-ux-card-context";
import { approvalUxMessages } from "./approval-ux-lingerx/approval-ux.messages";
import { graduatedAutonomyMessages as m } from "./graduated-autonomy.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

export type CardActionAutonomy = NonNullable<
  | NonNullable<DecisionMessageCard["runtime_permission"]>["autonomy"]
  | NonNullable<DecisionMessageCard["connector_write"]>["autonomy"]
>;

function boundaryLabel(
  boundary: NonNullable<CardActionAutonomy["irreversible_boundary"]>,
) {
  switch (boundary) {
    case "outbound_send":
      return m.boundaryOutboundSend;
    case "destructive_delete":
      return m.boundaryDestructiveDelete;
    case "payment_spend":
      return m.boundaryPaymentSpend;
    case "security_policy_mutation":
      return m.boundarySecurityPolicyMutation;
    default:
      return m.boundaryUnknown;
  }
}

export interface GraduatedAutonomyBannerProps {
  readonly autonomy: CardActionAutonomy;
  readonly canDecide: boolean;
  readonly disabled: boolean;
  readonly isPending?: boolean;
  readonly onUpgradeAutoAllow?: () => void;
}

/**
 * Renders local zero-egress Auto-review indicators, permanent Ask-First
 * irreversible boundary locks, and the gentle 3-run graduated autonomy upgrade
 * prompt on eligible approval cards.
 */
export function GraduatedAutonomyBanner({
  autonomy,
  canDecide,
  disabled,
  isPending = canDecide,
  onUpgradeAutoAllow,
}: GraduatedAutonomyBannerProps) {
  const t = useT();
  const approvalUx = useOptionalApprovalUxCard();
  if (!autonomy || typeof autonomy !== "object") return null;
  const approveBlocked = Boolean(approvalUx?.approveBlocked);
  const upgradeDisabled = disabled || approveBlocked;
  const upgradeGuardTitle = approvalUx?.cooldownActive
    ? t(approvalUxMessages.cooldownGuardedHint)
    : approvalUx?.requiresExpandBeforeApprove
      ? t(approvalUxMessages.expandToReviewHint)
      : undefined;
  const showSuggestion =
    isPending &&
    canDecide &&
    autonomy.suggest_auto_allow &&
    autonomy.can_remember === true &&
    !autonomy.irreversible_boundary &&
    !autonomy.enterprise_locked &&
    Boolean(onUpgradeAutoAllow);
  const showLocalAutoReviewPill =
    Boolean(autonomy.local_zero_egress) && Boolean(autonomy.review_engine);
  const showIrreversiblePill = Boolean(autonomy.irreversible_boundary);
  const showEnterpriseLockPill = Boolean(autonomy.enterprise_locked);
  const showStrictApprovalPill =
    isPending &&
    autonomy.can_remember === false &&
    !autonomy.irreversible_boundary &&
    !autonomy.enterprise_locked;
  const showStreakPill =
    autonomy.can_remember === true &&
    !autonomy.irreversible_boundary &&
    !autonomy.enterprise_locked &&
    autonomy.clean_approval_streak > 0 &&
    !showSuggestion;
  const hasPills =
    showLocalAutoReviewPill ||
    showIrreversiblePill ||
    showEnterpriseLockPill ||
    showStrictApprovalPill ||
    showStreakPill;

  if (!hasPills && !showSuggestion) return null;

  return (
    <div
      className="flex flex-col gap-1.5 pb-1.5"
      data-testid="graduated-autonomy-banner"
    >
      {hasPills ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {showLocalAutoReviewPill ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              data-testid="autoreview-zero-egress-pill"
            >
              <Icon icon={ShieldCheckIcon} size={11} />
              <span>
                {autonomy.review_engine === "local_model"
                  ? t(m.localModelEngineBadge)
                  : autonomy.review_engine === "deterministic_fallback"
                    ? t(m.fallbackEngineBadge)
                    : t(m.localZeroEgressBadge)}
              </span>
            </span>
          ) : null}

          {showIrreversiblePill && autonomy.irreversible_boundary ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-app-danger"
              data-testid="irreversible-boundary-pill"
            >
              <Icon icon={LockIcon} size={11} />
              <span>
                {t(boundaryLabel(autonomy.irreversible_boundary))} ·{" "}
                {t(m.irreversibleLockedBadge)}
              </span>
            </span>
          ) : null}

          {showEnterpriseLockPill ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              data-testid="enterprise-autonomy-lock-pill"
            >
              <Icon icon={LockIcon} size={11} />
              <span>{t(m.enterpriseLockedBadge)}</span>
            </span>
          ) : null}

          {showStrictApprovalPill ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              data-testid="strict-approval-pill"
            >
              <Icon icon={LockIcon} size={11} />
              <span>{t(m.strictApprovalBadge)}</span>
            </span>
          ) : null}

          {showStreakPill ? (
            <span
              className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
              data-testid="autonomy-streak-pill"
            >
              {t(m.streakProgress, {
                count: String(autonomy.clean_approval_streak),
                required: String(autonomy.required_streak),
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {showSuggestion ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs"
          data-testid="graduated-autonomy-suggestion"
        >
          <p className="flex min-w-0 flex-1 items-start gap-1.5 leading-5 text-app-ink">
            <Icon
              className="mt-0.5 shrink-0 text-app-muted"
              icon={SparklesIcon}
              size={14}
            />
            <span>
              {t(m.suggestAutoAllowPrompt, {
                count: String(autonomy.clean_approval_streak),
              })}
            </span>
          </p>
          <Button
            data-approval-cooldown={
              approvalUx?.cooldownActive ? "active" : undefined
            }
            data-approval-expand-guard={
              approvalUx?.requiresExpandBeforeApprove ? "active" : undefined
            }
            data-testid="graduated-autonomy-upgrade-button"
            data-voice-risk="never"
            disabled={upgradeDisabled}
            onClick={() => {
              if (!upgradeDisabled) onUpgradeAutoAllow?.();
            }}
            size="compact"
            title={upgradeGuardTitle}
            tone="secondary"
          >
            {t(m.upgradeToAutoAllowAction)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
