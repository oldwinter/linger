import {
  AlertCircleIcon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { CrewSuggestion } from "./crew-model";
import {
  CREW_DISCLOSURE_TOGGLE_CLASS,
  CREW_HERO_SURFACE_STYLE,
  CREW_JADE_DIVIDER_STYLE,
  CREW_JADE_TEXT_STYLE,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

export type CrewHeroTone = "default" | "success" | "paused" | "conflict";

export function CrewHeroHeader({
  anotherMeActorId,
  anotherMeName,
  cheerCount,
  description,
  evidenceExpanded,
  facts = [],
  onToggleEvidence,
  reducedMotion,
  stampLabel,
  title,
  tone = "default",
  uncertaintyNote,
}: {
  readonly anotherMeActorId?: string;
  readonly anotherMeName: string;
  readonly cheerCount: number;
  readonly description: string;
  readonly evidenceExpanded: boolean;
  readonly facts?: CrewSuggestion["facts"];
  readonly onToggleEvidence?: () => void;
  readonly reducedMotion: boolean;
  readonly stampLabel: string;
  readonly title: string;
  readonly tone?: CrewHeroTone;
  readonly uncertaintyNote?: string;
}) {
  const t = useT();
  const observedFacts = facts.filter((f) => f.basis === "observed_fact");
  const inferredPatterns = facts.filter((f) => f.basis === "inferred_pattern");
  const statedGoals = facts.filter((f) => f.basis === "user_stated_goal");
  const hasEvidence = Boolean(
    facts.length > 0 || Boolean(uncertaintyNote?.trim()),
  );

  const stampIcon =
    tone === "success"
      ? CheckmarkCircle02Icon
      : tone === "conflict"
        ? AlertCircleIcon
        : SparklesIcon;

  return (
    <section
      className={cn(
        "relative overflow-hidden rounded-2xl border p-4 sm:p-5",
        tone === "conflict"
          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
          : "border-border bg-card",
      )}
      data-cheer-active={reducedMotion || cheerCount === 0 ? "false" : "true"}
      data-testid="crew-hero-header"
      style={tone === "conflict" ? undefined : CREW_HERO_SURFACE_STYLE}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div
            className={cn(
              "inline-flex items-center gap-1.5 text-xs font-semibold",
              tone === "conflict" ? "text-(--app-status-warning-text)" : "",
            )}
            style={tone === "conflict" ? undefined : CREW_JADE_TEXT_STYLE}
          >
            <Icon icon={stampIcon} size={14} />
            <span>{stampLabel}</span>
          </div>
          <h2 className="text-lg font-semibold tracking-tight text-foreground [overflow-wrap:anywhere]">
            {title}
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
            {description}
          </p>
          {hasEvidence && onToggleEvidence ? (
            <div className="pt-1">
              <button
                aria-expanded={evidenceExpanded}
                className={CREW_DISCLOSURE_TOGGLE_CLASS}
                data-testid="crew-evidence-toggle"
                data-voice-close={evidenceExpanded ? "" : undefined}
                onClick={onToggleEvidence}
                style={CREW_JADE_TEXT_STYLE}
                type="button"
              >
                <span>
                  {evidenceExpanded
                    ? t(m.hideEvidence)
                    : t(m.whyThisSuggestion)}
                </span>
                <Icon
                  className={cn(
                    "transition-transform duration-150 motion-reduce:transition-none",
                    evidenceExpanded ? "rotate-180" : "",
                  )}
                  icon={ArrowDown01Icon}
                  size={13}
                />
              </button>
            </div>
          ) : null}
        </div>
        <div
          aria-hidden="true"
          className="hidden shrink-0 select-none sm:block"
        >
          <ActorAvatar
            actorId={anotherMeActorId}
            animate={!reducedMotion}
            cheer={reducedMotion ? undefined : cheerCount}
            kind="agent"
            name={anotherMeName}
            showTitle={false}
            size="lg"
          />
        </div>
      </div>

      {hasEvidence && evidenceExpanded ? (
        <div
          className="mt-3 space-y-2.5 border-t pt-3 text-xs leading-relaxed text-foreground"
          data-testid="crew-evidence-panel"
          style={CREW_JADE_DIVIDER_STYLE}
        >
          {observedFacts.length > 0 ? (
            <div>
              <p className="font-semibold text-foreground">
                {t(m.evidenceFactsHeading)}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-muted-foreground">
                {observedFacts.map((fact, index) => (
                  <li className="[overflow-wrap:anywhere]" key={index}>
                    {fact.statement}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {inferredPatterns.length > 0 ? (
            <div>
              <p className="font-semibold text-foreground">
                {t(m.evidenceInferredHeading)}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-muted-foreground">
                {inferredPatterns.map((fact, index) => (
                  <li className="[overflow-wrap:anywhere]" key={index}>
                    {fact.statement}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {statedGoals.length > 0 ? (
            <div>
              <p className="font-semibold text-foreground">
                {t(m.evidenceGoalHeading)}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-4 text-muted-foreground">
                {statedGoals.map((fact, index) => (
                  <li className="[overflow-wrap:anywhere]" key={index}>
                    {fact.statement}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {uncertaintyNote?.trim() ? (
            <div>
              <p className="font-semibold text-foreground">
                {t(m.evidenceUncertaintyHeading)}
              </p>
              <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
                {uncertaintyNote}
              </p>
            </div>
          ) : null}
          <p className="text-xs text-app-subtle">{t(m.evidencePrivacyNote)}</p>
        </div>
      ) : null}
    </section>
  );
}
