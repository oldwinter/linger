import {
  AiBrain01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  PackageIcon,
  ShieldKeyIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { AgentChangeFields } from "./agent-change-fields";
import { cardsMessages } from "./cards.messages";
import { ApprovalDetails, ApprovalFooter } from "./approval-card";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardHeader } from "./card-shell";
import { useCardDecision } from "./use-card-decision";
import type {
  DecisionMessageCard,
  RoomMessageCardProps,
} from "./room-message-card-contract";

type AgentChangeView = NonNullable<DecisionMessageCard["agent_change"]>;
type AgentChange = AgentChangeView["changes"][number];
type SkillReviewView = NonNullable<AgentChangeView["skill_review"]>;

const fieldNames: Record<string, Message<string>> = {
  description: cardsMessages.agentFieldDescription,
  name: cardsMessages.agentFieldName,
  prompt: cardsMessages.agentFieldInstructions,
};

export function AgentChangeDecision(props: RoomMessageCardProps) {
  const t = useT();
  const decision = useCardDecision(props);
  const { card } = decision;
  const [open, setOpen] = useState(false);
  const change = card.agent_change;
  if (!change) return null;

  if (
    change.skill_review &&
    (change.action === "skill_publish" || change.action === "skill_install")
  ) {
    return (
      <SkillReviewDecision
        agentName={change.agent_name}
        card={card}
        decision={decision}
        open={open}
        onOpenChange={setOpen}
        review={change.skill_review}
      />
    );
  }

  const create = change.action === "create";
  const changes = Array.isArray(change.changes) ? change.changes : [];
  const description = changes.find(
    (item) => item.field === "description",
  )?.after;
  const changed = changes.map((item) => {
    const name = fieldNames[item.field];
    return name ? t(name) : item.field;
  });

  const detail = create
    ? description
    : capitalize(changed.join(t(cardsMessages.listSeparator)));
  return (
    <CardBox
      wide={open}
      label={t(cardsMessages.labelConfirmationRequest)}
      context={
        <CardHeader
          icon={<Icon icon={AiBrain01Icon} size={19} />}
          iconVariant="system"
          title={decisionCardHeading(card, t)}
        />
      }
    >
      <ApprovalDetails
        open={open}
        onOpenChange={setOpen}
        detail={detail}
        title={t(
          create ? cardsMessages.agentDetails : cardsMessages.agentChanges,
        )}
      >
        <AgentChangeDecisionView view={change} />
      </ApprovalDetails>
      <ApprovalFooter
        decision={decision}
        words={
          create
            ? {
                approve: cardsMessages.create,
                approveRisk: "never",
                approved: cardsMessages.created,
                deny: cardsMessages.dontCreate,
                denyRisk: "never",
                denied: cardsMessages.notCreated,
                running: cardsMessages.creating,
              }
            : {
                approve: cardsMessages.apply,
                approveRisk: "never",
                approved: cardsMessages.applied,
                deny: cardsMessages.dontApply,
                denyRisk: "never",
                denied: cardsMessages.notApplied,
                running: cardsMessages.applying,
              }
        }
      />
    </CardBox>
  );
}

function SkillReviewDecision({
  agentName,
  card,
  decision,
  onOpenChange,
  open,
  review,
}: {
  agentName: string;
  card: DecisionMessageCard;
  decision: ReturnType<typeof useCardDecision>;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  review: SkillReviewView;
}) {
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
                  ? cardsMessages.skillActionInstall
                  : cardsMessages.skillActionPublish,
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
          <dt className="text-app-muted">{t(cardsMessages.skillFieldName)}</dt>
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
            {t(cardsMessages.skillFieldSource)}
          </dt>
          <dd
            className="min-w-0 font-mono text-[11.5px] text-app-ink [overflow-wrap:anywhere]"
            data-testid="skill-confirm-source"
          >
            {review.source}
          </dd>
        </dl>

        <section
          aria-label={t(cardsMessages.skillFieldAllowedTools)}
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
            <span>{t(cardsMessages.skillFieldAllowedTools)}</span>
          </div>

          {isEmptyTools ? (
            <p
              className="mt-1 text-app-muted"
              data-testid="skill-confirm-allowed-tools-empty"
            >
              {t(cardsMessages.skillAllowedToolsEmpty)}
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
                    ? cardsMessages.skillAllowedToolsElevatedWarning
                    : cardsMessages.skillAllowedToolsScoped,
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
          title={t(cardsMessages.skillReviewDetails)}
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
              {t(cardsMessages.skillFieldFiles)}
            </dt>
            <dd className="min-w-0 text-app-ink">
              {t(cardsMessages.fileCount, { count: review.file_count })}
            </dd>
            <dt className="text-app-muted">
              {t(cardsMessages.skillFieldDigest)}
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
                approve: cardsMessages.installSkill,
                approved: cardsMessages.installedSkill,
                deny: cardsMessages.dontInstallSkill,
                denied: cardsMessages.notInstalledSkill,
                running: cardsMessages.installingSkill,
              }
            : {
                approve: cardsMessages.publishSkill,
                approved: cardsMessages.publishedSkill,
                deny: cardsMessages.dontPublishSkill,
                denied: cardsMessages.notPublishedSkill,
                running: cardsMessages.publishingSkill,
              }
        }
      />
    </CardBox>
  );
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The view of an Agent that asked to create an Agent or to change an Agent's
 * name, description, or instructions: each field's current and
 * new value.
 */
export function AgentChangeDecisionView({ view }: { view: AgentChangeView }) {
  const changes = Array.isArray(view.changes) ? view.changes : [];
  const fields = changes.filter((change) => change.field !== "prompt");
  const prompt = changes.find((change) => change.field === "prompt");
  return (
    <>
      {fields.length ? <AgentChangeFields changes={fields} /> : null}
      {prompt ? <InstructionsChange change={prompt} /> : null}
    </>
  );
}

/**
 * Instructions can run to 50,000 characters, so the card shows their opening
 * lines. Expanding shows the whole text and, for a change, the current text it
 * replaces.
 */
function InstructionsChange({ change }: { change: AgentChange }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const after = typeof change.after === "string" ? change.after : "";
  const replacing = change.before !== undefined;
  const expandable =
    replacing || after.length > 240 || after.split("\n").length > 4;
  return (
    <>
      <InstructionsText
        label={t(
          replacing
            ? cardsMessages.newInstructions
            : cardsMessages.instructions,
        )}
        open={open}
        text={after}
      />
      {open && replacing ? (
        <InstructionsText
          label={t(cardsMessages.currentInstructions)}
          open
          text={change.before ?? ""}
        />
      ) : null}
      {expandable ? (
        <button
          aria-expanded={open}
          className="text-app-muted inline-flex items-center gap-1 self-start text-xs font-medium [border-radius:var(--app-control-radius)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
          onClick={() => setOpen((value) => !value)}
          type="button"
        >
          <Icon
            className={`transition-transform duration-[var(--app-floating-duration)] motion-reduce:transition-none ${open ? "rotate-180" : ""}`}
            icon={ArrowDown01Icon}
            size={14}
          />
          {t(
            open ? cardsMessages.showLess : cardsMessages.showFullInstructions,
          )}
        </button>
      ) : null}
    </>
  );
}

function InstructionsText({
  label,
  open,
  text,
}: {
  label: string;
  open: boolean;
  text: string;
}) {
  const t = useT();
  return (
    <section
      aria-label={label}
      className="rounded-lg border border-app-border bg-app-surface px-3 py-2 text-xs leading-5"
    >
      <h4 className="text-app-muted">{label}</h4>
      <p
        className={`whitespace-pre-wrap [overflow-wrap:anywhere] text-app-ink ${open ? "max-h-64 overflow-auto" : "line-clamp-4"}`}
      >
        {text || t(cardsMessages.none)}
      </p>
    </section>
  );
}
