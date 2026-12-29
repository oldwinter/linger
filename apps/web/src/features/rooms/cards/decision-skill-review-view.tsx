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
import { skillReviewMessages } from "./decision-skill-review.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";
import type { useCardDecision } from "./use-card-decision";

type AgentChangeView = NonNullable<DecisionMessageCard["agent_change"]>;
type SkillReviewView = NonNullable<AgentChangeView["skill_review"]>;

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
  const isInstall = review.action === "install";
  const elevatedSet = new Set(review.elevated_tools ?? []);
  const isElevated = review.allowed_tools_status === "elevated";
  const isEmptyTools = review.allowed_tools_status === "empty";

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
              {t(
                isInstall
                  ? skillReviewMessages.skillActionInstall
                  : skillReviewMessages.skillActionPublish,
              )}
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
            {review.skill_name}
            {review.manifest_version ? (
              <span className="ml-1.5 font-normal text-app-muted">
                v{review.manifest_version}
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
            {review.source}
          </dd>
        </dl>

        <section
          aria-label={t(skillReviewMessages.skillFieldAllowedTools)}
          className={cn(
            "rounded-[11px] border px-3 py-2 text-xs leading-5",
            isElevated
              ? "border-app-warning/50 bg-app-surface-soft"
              : "border-app-border bg-app-surface",
          )}
          data-testid="skill-confirm-allowed-tools"
        >
          <div className="flex items-center gap-1.5 font-medium text-app-ink">
            <Icon
              className={cn(
                "shrink-0",
                isElevated ? "text-app-warning" : "text-app-muted",
              )}
              icon={isElevated ? Alert02Icon : ShieldKeyIcon}
              size={14}
            />
            <span>{t(skillReviewMessages.skillFieldAllowedTools)}</span>
          </div>

          {isEmptyTools ? (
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
                  isElevated ? "text-app-warning" : "text-app-muted",
                )}
                data-testid="skill-confirm-allowed-tools-status"
              >
                {t(
                  isElevated
                    ? skillReviewMessages.skillAllowedToolsElevatedWarning
                    : skillReviewMessages.skillAllowedToolsScoped,
                )}
              </p>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {review.allowed_tools.map((tool) => {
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
                      key={tool}
                    >
                      {tool}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>

        <ApprovalDetails
          open={open}
          onOpenChange={onOpenChange}
          detail={review.description}
          title={t(skillReviewMessages.skillReviewDetails)}
        >
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-[11px] border border-app-border bg-app-surface px-3 py-2 text-xs leading-5">
            {review.description ? (
              <>
                <dt className="text-app-muted">
                  {t(cardsMessages.fieldDescription)}
                </dt>
                <dd className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
                  {review.description}
                </dd>
              </>
            ) : null}
            <dt className="text-app-muted">
              {t(skillReviewMessages.skillFieldFiles)}
            </dt>
            <dd className="min-w-0 text-app-ink">
              {t(cardsMessages.fileCount, { count: review.file_count })}
            </dd>
            <dt className="text-app-muted">
              {t(skillReviewMessages.skillFieldDigest)}
            </dt>
            <dd className="min-w-0 font-mono text-[11px] text-app-muted [overflow-wrap:anywhere]">
              {review.package_sha256.slice(0, 16)}…
            </dd>
          </dl>
        </ApprovalDetails>
      </div>

      <ApprovalFooter
        decision={decision}
        words={
          isInstall
            ? {
                approve: skillReviewMessages.installSkill,
                approved: skillReviewMessages.installedSkill,
                deny: skillReviewMessages.dontInstallSkill,
                denied: skillReviewMessages.notInstalledSkill,
                running: skillReviewMessages.installingSkill,
              }
            : {
                approve: skillReviewMessages.publishSkill,
                approved: skillReviewMessages.publishedSkill,
                deny: skillReviewMessages.dontPublishSkill,
                denied: skillReviewMessages.notPublishedSkill,
                running: skillReviewMessages.publishingSkill,
              }
        }
      />
    </CardBox>
  );
}
