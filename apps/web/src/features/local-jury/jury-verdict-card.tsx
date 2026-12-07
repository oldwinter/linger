import {
  CheckmarkCircle02Icon,
  CpuIcon,
  JudgeIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  JuryVerdictCard,
  JuryVerdictLabel,
  JuryVoteLight,
  JuryVoteStance,
} from "./jury-api";
import { localJuryMessages as m } from "./local-jury.messages";

export interface JuryVerdictCardViewProps {
  readonly card: JuryVerdictCard;
  readonly className?: string;
}

function verdictTone(
  label: JuryVerdictLabel,
): "success" | "warning" | "danger" {
  switch (label) {
    case "consensus":
      return "success";
    case "caution":
      return "warning";
    case "split":
      return "danger";
  }
}

function verdictMessage(label: JuryVerdictLabel) {
  switch (label) {
    case "consensus":
      return m.verdictConsensus;
    case "caution":
      return m.verdictCaution;
    case "split":
      return m.verdictSplit;
  }
}

function stanceMessage(stance: JuryVoteStance) {
  switch (stance) {
    case "support":
      return m.verdictSupportLabel;
    case "caution":
      return m.verdictCautionLabel;
    case "oppose":
      return m.verdictOpposeLabel;
    case "abstain":
      return m.verdictAbstainLabel;
  }
}

function lampDotClass(light: JuryVoteLight): string {
  switch (light) {
    case "green":
      return "bg-telemetry-ok";
    case "amber":
      return "bg-telemetry-warn";
    case "red":
      return "bg-telemetry-bad";
    case "neutral":
      return "bg-muted-foreground/60";
  }
}

function modeLabelMessage(mode: JuryVerdictCard["jury_mode"]) {
  switch (mode) {
    case "single_local_multi_persona":
      return m.juryModeSingleLocal;
    case "hybrid_local_plus_cloud":
      return m.juryModeHybrid;
    case "multi_local":
      return m.juryModeSingleLocal;
  }
}

/**
 * Single compact `/jury` verdict card showing a traffic-light stance summary,
 * per-juror lamps, memory/cache metadata, and a collapsed-by-default details
 * section containing consensus, divergences, and recommended next steps.
 */
export function JuryVerdictCardView({
  card,
  className,
}: JuryVerdictCardViewProps) {
  const t = useT();
  const jurorNameById = new Map(
    card.jurors.map((juror) => [juror.persona_id, juror.name] as const),
  );
  const hasDetails =
    card.consensus.length > 0 ||
    card.divergences.length > 0 ||
    card.recommended_next_steps.length > 0;
  const kvDelta = Math.round(card.memory_guard.estimated_kv_delta_mib);
  const redactedCount = card.airlock_redacted_count ?? 0;

  return (
    <article
      className={cn(
        "flex flex-col gap-3 rounded-2xl border border-border bg-app-surface p-4 text-app-ink shadow-sm",
        className,
      )}
      data-jury-verdict-card="true"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={verdictTone(card.verdict_label)}>
            <Icon className="mr-1 inline-block" icon={JudgeIcon} size={12} />
            {t(verdictMessage(card.verdict_label))}
          </StatusPill>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-app-muted">
            <Icon icon={CpuIcon} size={11} />
            {t(modeLabelMessage(card.jury_mode))}
          </span>
          {card.memory_guard.shared_prefix_cache_enabled ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
              <Icon icon={CheckmarkCircle02Icon} size={11} />
              {t(m.juryGuardPrefixCacheOn)}
            </span>
          ) : null}
          {redactedCount > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
              <Icon icon={ShieldCheckIcon} size={11} />
              {t(m.verdictAirlockMasked, { count: redactedCount })}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2 text-[11px] text-app-muted tabular-nums">
          <span>
            {t(m.verdictMetaSummary, {
              rounds: card.rounds_completed,
              tokens: card.total_tokens,
            })}
          </span>
          {kvDelta > 0 ? (
            <span>{t(m.verdictKvDelta, { mib: kvDelta })}</span>
          ) : null}
          {card.budget_exhausted ? (
            <span className="rounded bg-(--app-status-warning-surface) px-1.5 py-0.5 text-(--app-status-warning-text)">
              {t(m.verdictBudgetTruncated)}
            </span>
          ) : null}
        </div>
      </header>

      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold leading-snug text-app-ink [overflow-wrap:anywhere]">
          {card.topic}
        </h3>
        <p className="text-xs leading-relaxed text-app-muted [overflow-wrap:anywhere]">
          {card.summary}
        </p>
      </div>

      <div
        className="grid grid-cols-4 gap-1.5"
        data-jury-verdict-tallies="true"
      >
        {(
          [
            {
              key: "support",
              count: card.tallies.support,
              label: t(m.verdictSupportLabel),
              dot: "bg-telemetry-ok",
              surface:
                "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
            },
            {
              key: "caution",
              count: card.tallies.caution,
              label: t(m.verdictCautionLabel),
              dot: "bg-telemetry-warn",
              surface:
                "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
            },
            {
              key: "oppose",
              count: card.tallies.oppose,
              label: t(m.verdictOpposeLabel),
              dot: "bg-telemetry-bad",
              surface:
                "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
            },
            {
              key: "abstain",
              count: card.tallies.abstain,
              label: t(m.verdictAbstainLabel),
              dot: "bg-muted-foreground/60",
              surface:
                "border-(--app-status-neutral-border) bg-(--app-status-neutral-surface) text-(--app-status-neutral-text)",
            },
          ] as const
        ).map((bucket) => (
          <div
            className={cn(
              "flex items-center justify-between gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium tabular-nums",
              bucket.count > 0
                ? bucket.surface
                : "border-border/70 bg-muted/30 text-app-muted",
            )}
            key={bucket.key}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn("size-2 shrink-0 rounded-full", bucket.dot)}
              />
              <span className="truncate">{bucket.label}</span>
            </span>
            <span className="font-mono font-semibold">{bucket.count}</span>
          </div>
        ))}
      </div>

      <ul className="flex flex-col gap-1.5" data-jury-juror-list="true">
        {card.jurors.map((juror) => (
          <li
            className="flex items-start gap-2.5 rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
            key={`${juror.persona_id}-${juror.model_id}`}
          >
            <span
              aria-hidden="true"
              className={cn(
                "mt-1 size-2.5 shrink-0 rounded-full ring-2 ring-background",
                lampDotClass(juror.light),
              )}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium text-app-ink">{juror.name}</span>
                <span className="text-[11px] text-app-muted">
                  {juror.role_label}
                </span>
                <span className="rounded border border-border px-1.5 py-px text-[10px] font-medium text-app-muted">
                  {juror.provider === "cloud"
                    ? t(m.verdictProviderCloud)
                    : t(m.verdictProviderLocal)}
                </span>
                <span className="ml-auto flex items-center gap-1.5 text-[11px] text-app-muted tabular-nums">
                  <span className="font-medium text-app-ink">
                    {t(stanceMessage(juror.stance))}
                  </span>
                  <span>{Math.round(juror.latency_ms)}ms</span>
                </span>
              </div>
              <p className="mt-0.5 text-xs text-app-muted [overflow-wrap:anywhere]">
                {juror.headline}
              </p>
            </div>
          </li>
        ))}
      </ul>

      {hasDetails ? (
        <details
          className="group rounded-xl border border-border/80 bg-muted/20 px-3 py-2 text-xs"
          data-jury-verdict-details="true"
          open={!card.details_collapsed_by_default ? true : undefined}
        >
          <summary className="cursor-pointer select-none font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {t(m.verdictDetailsToggle)}
          </summary>
          <div className="mt-2.5 flex flex-col gap-3 border-t border-border/60 pt-2.5">
            {card.consensus.length > 0 ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-(--app-status-success-text)">
                  {t(m.verdictConsensusHeading)}
                </h4>
                <ul className="list-disc space-y-1 pl-4 text-app-ink">
                  {card.consensus.map((item, idx) => (
                    <li className="[overflow-wrap:anywhere]" key={idx}>
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {card.divergences.length > 0 ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-(--app-status-warning-text)">
                  {t(m.verdictDivergencesHeading)}
                </h4>
                <ul className="space-y-2">
                  {card.divergences.map((div, idx) => (
                    <li
                      className="rounded-lg bg-background/70 px-2.5 py-1.5"
                      key={idx}
                    >
                      <p className="font-medium text-app-ink [overflow-wrap:anywhere]">
                        {div.topic}
                      </p>
                      {div.positions.length > 0 ? (
                        <ul className="mt-1 space-y-0.5 text-[11px] text-app-muted">
                          {div.positions.map((pos, posIdx) => (
                            <li
                              className="[overflow-wrap:anywhere]"
                              key={posIdx}
                            >
                              <span className="font-medium text-app-ink">
                                {jurorNameById.get(pos.personaId) ??
                                  pos.personaId}
                                :
                              </span>{" "}
                              {pos.stance}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {card.recommended_next_steps.length > 0 ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-app-muted">
                  {t(m.verdictNextStepsHeading)}
                </h4>
                <ol className="list-decimal space-y-1 pl-4 text-app-ink">
                  {card.recommended_next_steps.map((step, idx) => (
                    <li className="[overflow-wrap:anywhere]" key={idx}>
                      {step}
                    </li>
                  ))}
                </ol>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
    </article>
  );
}
