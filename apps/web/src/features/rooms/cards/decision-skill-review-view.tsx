import {
  Alert02Icon,
  PackageIcon,
  ShieldKeyIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ApprovalDetails, ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import { skillReviewGuardMessages } from "./decision-skill-review-guard.messages";
import {
  analyzeSkillReview,
  type SkillReviewView,
} from "./decision-skill-review-validation";
import { skillReviewMessages } from "./decision-skill-review.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";
import type { useCardDecision } from "./use-card-decision";

export interface SkillReviewDecisionProps {
  readonly agentName: string;
  readonly card: DecisionMessageCard;
  readonly decision: ReturnType<typeof useCardDecision>;
  readonly onOpenChange: (open: boolean) => void;
  readonly open: boolean;
  readonly review: SkillReviewView;
}

export function SkillReviewDecision({
  agentName,
  card,
  decision,
  onOpenChange,
  open,
  review,
}: SkillReviewDecisionProps) {
  const t = useT();
  const analysis = analyzeSkillReview(review, card.agent_change?.action);
  const elevatedSet = new Set(analysis.elevatedTools);
  const showWarningStyle =
    analysis.toolsDisplayMode === "elevated" ||
    analysis.toolsDisplayMode === "unverified";
  const description =
    typeof review.description === "string" &&
    review.description.trim().length > 0
      ? review.description
      : undefined;

  const badgeLabel =
    analysis.displayAction === "install"
      ? t(skillReviewMessages.skillActionInstall)
      : analysis.displayAction === "publish"
        ? t(skillReviewMessages.skillActionPublish)
        : t(skillReviewGuardMessages.actionUnavailable);

  const footerWords =
    analysis.displayAction === "install"
      ? {
          approve: skillReviewMessages.installSkill,
          approved: skillReviewMessages.installedSkill,
          deny: skillReviewMessages.dontInstallSkill,
          denied: skillReviewMessages.notInstalledSkill,
          running: skillReviewMessages.installingSkill,
        }
      : analysis.displayAction === "publish"
        ? {
            approve: skillReviewMessages.publishSkill,
            approved: skillReviewMessages.publishedSkill,
            deny: skillReviewMessages.dontPublishSkill,
            denied: skillReviewMessages.notPublishedSkill,
            running: skillReviewMessages.publishingSkill,
          }
        : {
            approve: cardsMessages.approve,
            approved: cardsMessages.done,
            deny: cardsMessages.deny,
            denied: cardsMessages.denied,
            running: cardsMessages.running,
          };

  return (
    <CardBox
      wide={open}
      label={t(cardsMessages.labelConfirmationRequest)}
      context={
        <CardHeader
          badge={
            <span
              className="card-hero-badge"
              data-testid="skill-confirm-action-badge"
            >
              {badgeLabel}
            </span>
          }
          icon={<Icon icon={PackageIcon} size={19} />}
          iconVariant="system"
          subtitle={agentName}
          title={decisionCardHeading(card, t)}
        />
      }
    >
      <div
        className="mt-2.5 space-y-2.5"
        data-testid="skill-confirm-review-summary"
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-[11px] border border-app-border bg-app-surface px-3 py-2 text-xs leading-5">
          <dt className="text-app-muted">
            {t(skillReviewMessages.skillFieldName)}
          </dt>
          <dd
            className="min-w-0 font-medium text-app-ink [overflow-wrap:anywhere]"
            data-testid="skill-confirm-name"
          >
            {analysis.skillName}
            {analysis.manifestVersion ? (
              <span className="ml-1.5 font-normal text-app-muted">
                v{analysis.manifestVersion}
              </span>
            ) : null}
          </dd>

          <dt className="text-app-muted">
            {t(skillReviewMessages.skillFieldSource)}
          </dt>
          <dd
            className="min-w-0 font-mono text-[11.5px] text-app-ink [overflow-wrap:anywhere]"
            data-testid="skill-confirm-source"
          >
            {analysis.source}
          </dd>
        </dl>

        <section
          aria-label={t(skillReviewMessages.skillFieldAllowedTools)}
          className={cn(
            "rounded-[11px] border px-3 py-2 text-xs leading-5",
            showWarningStyle
              ? "border-app-warning/50 bg-app-surface-soft"
              : "border-app-border bg-app-surface",
          )}
          data-testid="skill-confirm-allowed-tools"
        >
          <div className="flex items-center gap-1.5 font-medium text-app-ink">
            <Icon
              className={cn(
                "shrink-0",
                showWarningStyle ? "text-app-warning" : "text-app-muted",
              )}
              icon={showWarningStyle ? Alert02Icon : ShieldKeyIcon}
              size={14}
            />
            <span>{t(skillReviewMessages.skillFieldAllowedTools)}</span>
          </div>

          {analysis.toolsDisplayMode === "empty" ? (
            <p
              className="mt-1 text-app-muted"
              data-testid="skill-confirm-allowed-tools-empty"
            >
              {t(skillReviewMessages.skillAllowedToolsEmpty)}
            </p>
          ) : (
            <>
              <p
                className={cn(
                  "mt-1 text-[11.5px]",
                  showWarningStyle ? "text-app-warning" : "text-app-muted",
                )}
                data-testid="skill-confirm-allowed-tools-status"
              >
                {analysis.toolsDisplayMode === "elevated"
                  ? t(skillReviewMessages.skillAllowedToolsElevatedWarning)
                  : analysis.toolsDisplayMode === "declared"
                    ? t(skillReviewMessages.skillAllowedToolsScoped)
                    : t(skillReviewGuardMessages.toolsUnverified)}
              </p>
              {analysis.displayTools.length > 0 ? (
                <ul className="mt-2 flex flex-wrap gap-1.5">
                  {analysis.displayTools.map((tool, index) => {
                    const elevated = elevatedSet.has(tool);
                    return (
                      <li
                        className={cn(
                          "inline-flex max-w-full items-center rounded-md border px-2 py-0.5 font-mono text-[11px] [overflow-wrap:anywhere]",
                          elevated
                            ? "border-app-warning/60 bg-app-surface font-semibold text-app-ink"
                            : "border-app-border bg-app-surface-soft text-app-body",
                        )}
                        data-elevated={elevated ? "true" : "false"}
                        key={`${tool}-${index}`}
                      >
                        {tool}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </>
          )}
        </section>

        {!analysis.consistentForApproval ? (
          <p
            className="rounded-[11px] border border-app-warning/50 bg-app-surface-soft px-3 py-2 text-[11.5px] leading-4 text-app-warning [overflow-wrap:anywhere]"
            data-testid="skill-confirm-incomplete-warning"
            role="alert"
          >
            {t(
              decision.canDecide
                ? skillReviewGuardMessages.approvalBlocked
                : skillReviewGuardMessages.approvalBlockedReadOnly,
            )}
          </p>
        ) : null}

        <ApprovalDetails
          open={open}
          onOpenChange={onOpenChange}
          detail={description}
          title={t(skillReviewMessages.skillReviewDetails)}
        >
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-[11px] border border-app-border bg-app-surface px-3 py-2 text-xs leading-5">
            {description ? (
              <>
                <dt className="text-app-muted">
                  {t(cardsMessages.fieldDescription)}
                </dt>
                <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
                  {description}
                </dd>
              </>
            ) : null}
            <dt className="text-app-muted">
              {t(skillReviewMessages.skillFieldFiles)}
            </dt>
            <dd
              className="min-w-0 text-app-ink"
              data-testid="skill-confirm-files"
            >
              {analysis.fileCount !== null
                ? t(cardsMessages.fileCount, { count: analysis.fileCount })
                : "—"}
            </dd>
            <dt className="text-app-muted">
              {t(skillReviewMessages.skillFieldDigest)}
            </dt>
            <dd
              className="min-w-0 font-mono text-[11px] text-app-muted [overflow-wrap:anywhere]"
              data-testid="skill-confirm-digest"
            >
              {analysis.digestDisplay}
            </dd>
          </dl>
        </ApprovalDetails>
      </div>

      <ApprovalFooter
        approveDisabled={!analysis.consistentForApproval}
        approveDisabledReason={
          analysis.consistentForApproval
            ? undefined
            : t(skillReviewGuardMessages.approvalBlockedHint)
        }
        decision={decision}
        words={footerWords}
      />
    </CardBox>
  );
}
