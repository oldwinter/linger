import { isRecord } from "@linger/service-kit";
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

import {
  getMagiSyncMetrics,
  isMagiReadingCard,
  MAGI_MAX_PROPOSITIONS,
  normalizeVerdictCardForRoom,
  type JuryVerdictCard,
  type JuryVerdictLabel,
  type JuryVoteLight,
  type JuryVoteStance,
} from "./jury-api";
import { localJuryMessages as m } from "./local-jury.messages";

export interface JuryVerdictCardViewProps {
  readonly card: JuryVerdictCard;
  readonly className?: string;
}

function verdictTone(
  label: JuryVerdictLabel | undefined,
): "success" | "warning" | "danger" | "neutral" {
  switch (label) {
    case "consensus":
      return "success";
    case "caution":
      return "warning";
    case "split":
      return "danger";
    default:
      return "neutral";
  }
}

function verdictMessage(label: JuryVerdictLabel | undefined) {
  switch (label) {
    case "consensus":
      return m.verdictConsensus;
    case "caution":
      return m.verdictCaution;
    case "split":
      return m.verdictSplit;
    default:
      return null;
  }
}

function stanceMessage(stance: JuryVoteStance | undefined) {
  switch (stance) {
    case "support":
      return m.verdictSupportLabel;
    case "caution":
      return m.verdictCautionLabel;
    case "oppose":
      return m.verdictOpposeLabel;
    case "abstain":
      return m.verdictAbstainLabel;
    default:
      return null;
  }
}

function lampDotClass(light: JuryVoteLight | undefined): string {
  switch (light) {
    case "green":
      return "bg-telemetry-ok";
    case "amber":
      return "bg-telemetry-warn";
    case "red":
      return "bg-telemetry-bad";
    case "neutral":
    default:
      return "bg-muted-foreground/60";
  }
}

function modeLabelMessage(mode: JuryVerdictCard["jury_mode"] | undefined) {
  switch (mode) {
    case "single_local_multi_persona":
      return m.juryModeSingleLocal;
    case "hybrid_local_plus_cloud":
      return m.juryModeHybrid;
    case "multi_local":
      return m.juryModeMultiLocal;
    default:
      return null;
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
  const safeCard = normalizeVerdictCardForRoom(card);
  const detailsCollapsed =
    isRecord(card) && card.details_collapsed_by_default === false
      ? false
      : safeCard.details_collapsed_by_default;
  const roundsCompleted =
    isRecord(card) &&
    typeof card.rounds_completed === "number" &&
    Number.isFinite(card.rounds_completed) &&
    card.rounds_completed >= 0
      ? Math.round(card.rounds_completed)
      : safeCard.rounds_completed;
  const jurors = safeCard.jurors;
  const consensus = safeCard.consensus;
  const divergences = safeCard.divergences;
  const nextSteps = safeCard.recommended_next_steps;
  const tallies = safeCard.tallies;
  const jurorNameById = new Map(
    jurors.map((juror) => [juror.persona_id, juror.name] as const),
  );
  const isMagi = isMagiReadingCard(safeCard);
  const magiSync = isMagi ? getMagiSyncMetrics(safeCard) : null;
  const magiPropositions = isMagi
    ? nextSteps.slice(0, MAGI_MAX_PROPOSITIONS)
    : [];
  const showDetailsNextSteps = nextSteps.length > 0 && !isMagi;
  const hasDetails =
    consensus.length > 0 || divergences.length > 0 || showDetailsNextSteps;
  const kvDelta = Math.round(safeCard.memory_guard.estimated_kv_delta_mib);
  const redactedCount = safeCard.airlock_redacted_count ?? 0;
  const resolvedVerdictMsg = verdictMessage(safeCard.verdict_label);
  const resolvedModeMsg = modeLabelMessage(safeCard.jury_mode);

  const magiSyncText = (() => {
    if (!magiSync) return null;
    if (magiSync.kind === "no_votes") return t(m.verdictMagiSyncNoVotes);
    if (magiSync.kind === "no_consensus") {
      return t(m.verdictMagiSyncNoConsensus);
    }
    if (magiSync.kind === "aligned") {
      const stanceLabel = (
        magiSync.leadingStance === "caution"
          ? t(m.verdictCautionLabel)
          : t(m.verdictOpposeLabel)
      ).toLocaleLowerCase();
      return magiSync.divergences > 0
        ? t(m.verdictMagiSyncAlignedWithDivergence, {
            leading: magiSync.leading,
            total: magiSync.total,
            stance: stanceLabel,
            count: magiSync.divergences,
          })
        : t(m.verdictMagiSyncAligned, {
            leading: magiSync.leading,
            total: magiSync.total,
            stance: stanceLabel,
          });
    }
    return magiSync.divergences > 0
      ? t(m.verdictMagiSyncWithDivergence, {
          leading: magiSync.leading,
          total: magiSync.total,
          count: magiSync.divergences,
        })
      : t(m.verdictMagiSyncConsensus, {
          leading: magiSync.leading,
          total: magiSync.total,
        });
  })();

  return (
    <article
      className={cn(
        "flex flex-col gap-3 rounded-2xl border border-border bg-app-surface p-4 text-app-ink shadow-sm",
        className,
      )}
      data-jury-verdict-card="true"
      data-magi-reading-verdict={isMagi ? "true" : undefined}
    >
      <header className="flex flex-wrap items-center gap-2">
        <StatusPill tone={verdictTone(safeCard.verdict_label)}>
          <Icon className="mr-1 inline-block" icon={JudgeIcon} size={12} />
          {resolvedVerdictMsg
            ? t(resolvedVerdictMsg)
            : typeof safeCard.verdict_label === "string"
              ? safeCard.verdict_label
              : ""}
        </StatusPill>
        {isMagi && magiSyncText ? (
          <span
            className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium text-app-ink tabular-nums"
            data-magi-sync-badge="true"
          >
            {t(m.verdictMagiBadge)} · {magiSyncText}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-app-muted">
          <Icon icon={CpuIcon} size={11} />
          {resolvedModeMsg
            ? t(resolvedModeMsg)
            : typeof safeCard.jury_mode === "string"
              ? safeCard.jury_mode
              : ""}
        </span>
        {redactedCount > 0 ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
            <Icon icon={ShieldCheckIcon} size={11} />
            {t(m.verdictAirlockMasked, { count: redactedCount })}
          </span>
        ) : null}
      </header>

      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold leading-snug text-app-ink [overflow-wrap:anywhere]">
          {safeCard.topic}
        </h3>
        <p className="text-xs leading-relaxed text-app-muted [overflow-wrap:anywhere]">
          {safeCard.summary}
        </p>
      </div>

      <div
        className="grid grid-cols-2 gap-1.5 sm:grid-cols-4"
        data-jury-verdict-tallies="true"
      >
        {(
          [
            {
              key: "support",
              count: tallies?.support ?? 0,
              label: t(m.verdictSupportLabel),
              dot: "bg-telemetry-ok",
              surface:
                "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
            },
            {
              key: "caution",
              count: tallies?.caution ?? 0,
              label: t(m.verdictCautionLabel),
              dot: "bg-telemetry-warn",
              surface:
                "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
            },
            {
              key: "oppose",
              count: tallies?.oppose ?? 0,
              label: t(m.verdictOpposeLabel),
              dot: "bg-telemetry-bad",
              surface:
                "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
            },
            {
              key: "abstain",
              count: tallies?.abstain ?? 0,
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
        {jurors.map((juror) => {
          const resolvedStanceMsg = stanceMessage(juror.stance);
          const latencyMs =
            typeof juror.latency_ms === "number" &&
            Number.isFinite(juror.latency_ms)
              ? Math.round(juror.latency_ms)
              : 0;
          return (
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
                      {resolvedStanceMsg
                        ? t(resolvedStanceMsg)
                        : typeof juror.stance === "string"
                          ? juror.stance
                          : ""}
                    </span>
                    <span>{latencyMs}ms</span>
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-app-muted [overflow-wrap:anywhere]">
                  {juror.headline}
                </p>
              </div>
            </li>
          );
        })}
      </ul>

      {magiPropositions.length > 0 ? (
        <div
          className="rounded-xl border border-border/80 bg-muted/25 px-3 py-2 text-xs"
          data-magi-propositions-list="true"
        >
          <p className="mb-1 text-[11px] font-semibold text-app-muted">
            {t(m.verdictMagiPropositionsHeading)}
          </p>
          <ol className="list-decimal space-y-1 pl-4 text-app-ink">
            {magiPropositions.map((step, idx) => (
              <li className="[overflow-wrap:anywhere]" key={idx}>
                {step}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {hasDetails ? (
        <details
          className="group rounded-xl border border-border/80 bg-muted/20 px-3 py-2 text-xs"
          data-jury-verdict-details="true"
          open={!isMagi && !detailsCollapsed ? true : undefined}
        >
          <summary className="cursor-pointer select-none font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {t(m.verdictDetailsToggle)}
          </summary>
          <div className="mt-2.5 flex flex-col gap-3 border-t border-border/60 pt-2.5">
            {consensus.length > 0 ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-(--app-status-success-text)">
                  {t(m.verdictConsensusHeading)}
                </h4>
                <ul className="list-disc space-y-1 pl-4 text-app-ink">
                  {consensus.map((item, idx) => (
                    <li className="[overflow-wrap:anywhere]" key={idx}>
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {divergences.length > 0 ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-(--app-status-warning-text)">
                  {t(m.verdictDivergencesHeading)}
                </h4>
                <ul className="space-y-2">
                  {divergences.map((div, idx) => {
                    const positions: JuryVerdictCard["divergences"][number]["positions"] =
                      Array.isArray(div.positions) ? div.positions : [];
                    return (
                      <li
                        className="rounded-lg bg-background/70 px-2.5 py-1.5"
                        key={idx}
                      >
                        <p className="font-medium text-app-ink [overflow-wrap:anywhere]">
                          {div.topic}
                        </p>
                        {positions.length > 0 ? (
                          <ul className="mt-1 space-y-0.5 text-[11px] text-app-muted">
                            {positions.map((pos, posIdx) => (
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
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {showDetailsNextSteps ? (
              <div>
                <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-app-muted">
                  {t(m.verdictNextStepsHeading)}
                </h4>
                <ol className="list-decimal space-y-1 pl-4 text-app-ink">
                  {nextSteps.map((step, idx) => (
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

      <footer
        className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-app-muted tabular-nums"
        data-jury-verdict-telemetry="true"
      >
        <span>
          {t(m.verdictMetaSummary, {
            rounds: roundsCompleted,
            tokens: safeCard.total_tokens,
          })}
        </span>
        {kvDelta > 0 ? (
          <span>{t(m.verdictKvDelta, { mib: kvDelta })}</span>
        ) : null}
        {safeCard.memory_guard.shared_prefix_cache_enabled ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-(--app-status-success-surface) px-2 py-0.5 font-medium text-(--app-status-success-text)">
            <Icon icon={CheckmarkCircle02Icon} size={11} />
            {t(m.juryGuardPrefixCacheOn)}
          </span>
        ) : null}
        {safeCard.budget_exhausted ? (
          <span className="rounded bg-(--app-status-warning-surface) px-1.5 py-0.5 text-(--app-status-warning-text)">
            {t(m.verdictBudgetTruncated)}
          </span>
        ) : null}
      </footer>
    </article>
  );
}
