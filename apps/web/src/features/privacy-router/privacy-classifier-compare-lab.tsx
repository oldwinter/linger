import {
  CpuIcon,
  LockIcon,
  PlayIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { localJuryMessages as lj } from "@/features/local-jury/local-jury.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ENTITY_CATEGORIES,
  normalizeClassifierEngine,
  PRIVACY_CLASSIFIER_ENGINES,
  type EntityCategory,
  type PrivacyClassifierCompareResponse,
  type PrivacyClassifierCompareSpan,
  type PrivacyClassifierCompareTrack,
  type PrivacyClassifierEngine,
  type PrivacyClassifierStatus,
  type PrivacyHybridEscalationPolicy,
  type PrivacyPolicyState,
} from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";
import { categoryMessage, isEntityCategory } from "./privacy-shield-popover";

const NER_SETUP_COMMAND =
  "cd apps/computer/local-daemon/scripts/privacy-ner-sidecar && uv run server.py";

export interface PrivacyClassifierCompareLabProps {
  readonly policy: PrivacyPolicyState;
  readonly classifierStatus?: PrivacyClassifierStatus;
  readonly isUpdatingPolicy?: boolean;
  readonly isComparing?: boolean;
  readonly compareResult?: PrivacyClassifierCompareResponse | null;
  readonly compareError?: string | null;
  readonly onSelectEngine: (engine: PrivacyClassifierEngine) => void;
  readonly onUpdateHybridEscalation?: (
    next: PrivacyHybridEscalationPolicy,
  ) => void;
  readonly onRunCompare: (text: string) => void;
}

function engineTitleMessage(engine: PrivacyClassifierEngine) {
  switch (engine) {
    case "l1_only":
      return m.engineL1Title;
    case "dedicated_ner":
      return m.engineDedicatedNerTitle;
    case "hot_llm":
      return m.engineHotLlmTitle;
    case "cascade":
      return m.engineCascadeTitle;
  }
}

function engineMetaMessage(engine: PrivacyClassifierEngine) {
  switch (engine) {
    case "l1_only":
      return m.engineL1Meta;
    case "dedicated_ner":
      return m.engineDedicatedNerMeta;
    case "hot_llm":
      return m.engineHotLlmMeta;
    case "cascade":
      return m.engineCascadeMeta;
  }
}

function engineDescMessage(engine: PrivacyClassifierEngine) {
  switch (engine) {
    case "l1_only":
      return m.engineL1Desc;
    case "dedicated_ner":
      return m.engineDedicatedNerDesc;
    case "hot_llm":
      return m.engineHotLlmDesc;
    case "cascade":
      return m.engineCascadeDesc;
  }
}

function formatLatencyMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0";
  if (ms < 10) return ms.toFixed(1);
  return String(Math.round(ms));
}

function spanHighlightClasses(source: string): string {
  switch (source) {
    case "local_llm":
      return "bg-primary/15 text-foreground ring-1 ring-primary/35";
    case "dedicated_ner":
      return "bg-(--app-status-warning-surface) text-app-ink ring-1 ring-(--app-status-warning-border)";
    default:
      return "bg-(--app-status-success-surface) text-app-ink ring-1 ring-(--app-status-success-border)";
  }
}

function spanSourceMessage(source: string) {
  switch (source) {
    case "local_llm":
      return m.compareSourceHotLlm;
    case "dedicated_ner":
      return m.compareSourceNer;
    default:
      return m.compareSourceL1;
  }
}

interface HighlightSegment {
  readonly key: string;
  readonly text: string;
  readonly span?: PrivacyClassifierCompareSpan;
}

function buildHighlightSegments(
  input: string,
  spans: readonly PrivacyClassifierCompareSpan[],
): readonly HighlightSegment[] {
  if (!input || spans.length === 0) {
    return [{ key: "plain-0", text: input }];
  }
  const sorted = [...spans]
    .filter(
      (s) =>
        Number.isInteger(s.start_utf16) &&
        Number.isInteger(s.end_utf16) &&
        s.start_utf16 >= 0 &&
        s.end_utf16 > s.start_utf16 &&
        s.end_utf16 <= input.length,
    )
    .sort((a, b) => a.start_utf16 - b.start_utf16 || b.end_utf16 - a.end_utf16);

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.start_utf16 < cursor) continue;
    if (span.start_utf16 > cursor) {
      segments.push({
        key: `plain-${String(cursor)}`,
        text: input.slice(cursor, span.start_utf16),
      });
    }
    segments.push({
      key: `span-${String(span.start_utf16)}-${String(span.end_utf16)}`,
      text: input.slice(span.start_utf16, span.end_utf16),
      span,
    });
    cursor = span.end_utf16;
  }
  if (cursor < input.length) {
    segments.push({
      key: `plain-${String(cursor)}`,
      text: input.slice(cursor),
    });
  }
  return segments;
}

interface CompareTrackCardProps {
  readonly track: PrivacyClassifierCompareTrack;
  readonly inputText: string;
  readonly isActive: boolean;
  readonly isUpdatingPolicy: boolean;
  readonly onSelectEngine: (engine: PrivacyClassifierEngine) => void;
}

function CompareTrackCard({
  inputText,
  isActive,
  isUpdatingPolicy,
  onSelectEngine,
  track,
}: CompareTrackCardProps) {
  const t = useT();
  const segments = buildHighlightSegments(inputText, track.spans);
  const entityEntries = Object.entries(track.entity_counts ?? {}).filter(
    ([, count]) => count > 0,
  );

  return (
    <article
      className="flex flex-col gap-3 rounded-xl border border-border bg-app-surface p-3.5"
      data-compare-track={track.engine}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="text-sm font-semibold text-foreground">
              {t(engineTitleMessage(track.engine))}
            </h4>
            <StatusPill
              tone={
                !track.available
                  ? "neutral"
                  : track.degraded
                    ? "warning"
                    : "success"
              }
            >
              <span className="font-mono tabular-nums">
                {t(m.compareTrackLatency, {
                  ms: formatLatencyMs(track.latency_ms),
                })}
              </span>
            </StatusPill>
            <StatusPill tone={track.finding_count > 0 ? "info" : "neutral"}>
              {t(m.compareTrackFindings, { count: track.finding_count })}
            </StatusPill>
          </div>
          {track.model_id ? (
            <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
              {track.model_id}
            </p>
          ) : null}
        </div>

        {isActive ? (
          <StatusPill tone="success">{t(m.engineActiveLabel)}</StatusPill>
        ) : (
          <Button
            disabled={isUpdatingPolicy}
            onClick={() => onSelectEngine(track.engine)}
            size="compact"
            tone="secondary"
          >
            {t(m.engineUseAction)}
          </Button>
        )}
      </div>

      {!track.available ? (
        <div className="flex items-start gap-2 rounded-lg bg-muted/60 px-2.5 py-2 text-xs text-muted-foreground">
          <Icon className="mt-0.5 shrink-0" icon={ShieldAlertIcon} size={14} />
          <div className="min-w-0 flex-1">
            <p>{t(m.compareTrackUnavailable)}</p>
            {track.detail ? (
              <p className="mt-0.5 break-words font-mono text-[11px] opacity-80">
                {track.detail}
              </p>
            ) : null}
          </div>
        </div>
      ) : track.degraded ? (
        <FormFeedback tone="warning">{t(m.compareTrackDegraded)}</FormFeedback>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t(m.compareHighlightedLabel)}
        </span>
        <div
          className="rounded-lg bg-muted/40 px-3 py-2 text-xs leading-relaxed break-words text-foreground"
          data-compare-highlighted={track.engine}
        >
          {segments.map((seg) =>
            seg.span ? (
              <mark
                className={cn(
                  "mx-0.5 inline-flex items-baseline gap-1 rounded px-1 py-0.5 font-medium",
                  spanHighlightClasses(seg.span.source),
                )}
                key={seg.key}
                title={`${seg.span.placeholder} · ${seg.span.label}`}
              >
                <span>{seg.text}</span>
                <span className="font-mono text-[10px] opacity-75">
                  {t(spanSourceMessage(seg.span.source))}
                </span>
              </mark>
            ) : (
              <span key={seg.key}>{seg.text}</span>
            ),
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t(m.compareMaskedLabel)}
        </span>
        <pre
          className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-muted/50 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground"
          data-compare-masked={track.engine}
        >
          {track.masked_text}
        </pre>
      </div>

      {entityEntries.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t(m.compareTrackNoFindings)}
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {entityEntries.map(([cat, count]) => {
            const label = isEntityCategory(cat)
              ? t(categoryMessage(cat))
              : ENTITY_CATEGORIES.includes(cat as EntityCategory)
                ? cat
                : cat;
            return (
              <StatusPill key={cat} tone="neutral">
                {label} ×{String(count)}
              </StatusPill>
            );
          })}
        </div>
      )}
    </article>
  );
}

/**
 * Dual Privacy Classifier Engine Selector and live Side-by-Side Comparison Lab
 * comparing Engine A (Hot Local LLM) against Engine B (Dedicated ONNX NER).
 */
export function PrivacyClassifierCompareLab({
  classifierStatus,
  compareError = null,
  compareResult = null,
  isComparing = false,
  isUpdatingPolicy = false,
  onRunCompare,
  onSelectEngine,
  onUpdateHybridEscalation,
  policy,
}: PrivacyClassifierCompareLabProps) {
  const t = useT();
  const textareaId = useId();
  const activeEngine = normalizeClassifierEngine(policy);
  const effectiveStatus = compareResult?.classifier_status ?? classifierStatus;

  const [draftText, setDraftText] = useState(() =>
    t(m.compareSampleSemanticText),
  );
  const [comparedText, setComparedText] = useState("");

  const quickSamples = [
    {
      id: "semantic",
      label: t(m.compareSampleSemantic),
      text: t(m.compareSampleSemanticText),
    },
    {
      id: "credentials",
      label: t(m.compareSampleCredentials),
      text: t(m.compareSampleCredentialsText),
    },
    {
      id: "contract",
      label: t(m.compareSampleContract),
      text: t(m.compareSampleContractText),
    },
    {
      id: "trap",
      label: t(m.compareSampleTechTrap),
      text: t(m.compareSampleTechTrapText),
    },
  ] as const;

  function renderEngineStatusBadge(engine: PrivacyClassifierEngine) {
    if (engine === "l1_only") {
      return <StatusPill tone="success">{t(m.engineStatusReady)}</StatusPill>;
    }
    if (!effectiveStatus) {
      return null;
    }
    if (engine === "hot_llm") {
      if (effectiveStatus.hot_llm_available) {
        return (
          <StatusPill tone="success">
            {effectiveStatus.hot_llm_model || t(m.engineStatusReady)}
          </StatusPill>
        );
      }
      return (
        <StatusPill tone="neutral">{t(m.engineStatusNoHotModel)}</StatusPill>
      );
    }
    if (engine === "dedicated_ner") {
      if (effectiveStatus.ner_available) {
        const model = effectiveStatus.ner_model || t(m.engineStatusReady);
        const rss = effectiveStatus.ner_rss_mb
          ? Math.round(effectiveStatus.ner_rss_mb)
          : 0;
        return (
          <StatusPill tone="success">
            {rss > 0 ? t(m.engineStatusModelRss, { model, rss }) : model}
          </StatusPill>
        );
      }
      return <StatusPill tone="neutral">{t(m.engineStatusOffline)}</StatusPill>;
    }
    // cascade
    const anyReady =
      effectiveStatus.hot_llm_available || effectiveStatus.ner_available;
    return (
      <StatusPill tone={anyReady ? "success" : "neutral"}>
        {anyReady ? t(m.engineStatusReady) : t(m.engineStatusOffline)}
      </StatusPill>
    );
  }

  function handleRunCompare() {
    const trimmed = draftText.trim();
    if (!trimmed || isComparing) return;
    setComparedText(draftText);
    onRunCompare(draftText);
  }

  const hotTrack = compareResult?.tracks?.hot_llm;
  const nerTrack = compareResult?.tracks?.dedicated_ner;
  const l1Track = compareResult?.tracks?.l1_only;
  const cascadeTrack = compareResult?.tracks?.cascade;

  const hybridPolicy: PrivacyHybridEscalationPolicy = {
    enabled: policy.hybrid_escalation?.enabled ?? false,
    cloud_partner_runtime:
      policy.hybrid_escalation?.cloud_partner_runtime || "claude",
    cloud_partner_model: policy.hybrid_escalation?.cloud_partner_model ?? "",
    auto_escalate_complex:
      policy.hybrid_escalation?.auto_escalate_complex ?? true,
    silent_level1: policy.hybrid_escalation?.silent_level1 ?? true,
  };

  return (
    <div className="flex flex-col gap-5">
      {onUpdateHybridEscalation ? (
        <SettingsGroup
          footer={t(lj.smartHybridSectionDesc)}
          label={t(lj.smartHybridSectionTitle)}
        >
          <SettingsRow>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {t(lj.smartHybridSectionTitle)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t(lj.smartHybridSilentLevel1Hint)}
              </p>
            </div>
            <Button
              aria-pressed={hybridPolicy.enabled}
              data-settings-smart-hybrid-toggle="true"
              data-voice-risk="never"
              disabled={isUpdatingPolicy}
              onClick={() =>
                onUpdateHybridEscalation({
                  ...hybridPolicy,
                  enabled: !hybridPolicy.enabled,
                })
              }
              size="compact"
              tone={hybridPolicy.enabled ? "primary" : "secondary"}
            >
              {hybridPolicy.enabled
                ? t(lj.smartHybridToggleOn)
                : t(lj.smartHybridToggleOff)}
            </Button>
          </SettingsRow>
          {hybridPolicy.enabled ? (
            <>
              <SettingsRow className="border-t border-border">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(lj.smartHybridPartnerLabel)}
                  </p>
                </div>
                <div className="w-40">
                  <Select
                    aria-label={t(lj.smartHybridPartnerAria)}
                    className="h-9 min-h-9 w-full rounded-lg border border-border bg-background hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring"
                    disabled={isUpdatingPolicy}
                    onValueChange={(nextPartner) =>
                      onUpdateHybridEscalation({
                        ...hybridPolicy,
                        cloud_partner_runtime: nextPartner,
                      })
                    }
                    value={hybridPolicy.cloud_partner_runtime || "claude"}
                    variant="field"
                  >
                    <SelectItem value="claude">Claude Code</SelectItem>
                    <SelectItem value="codex">Codex</SelectItem>
                    <SelectItem value="opencode">OpenCode</SelectItem>
                    <SelectItem value="antigravity">Antigravity</SelectItem>
                  </Select>
                </div>
              </SettingsRow>
              <SettingsRow className="border-t border-border">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(lj.smartHybridAutoComplexLabel)}
                  </p>
                </div>
                <Button
                  aria-pressed={hybridPolicy.auto_escalate_complex}
                  data-voice-risk="never"
                  disabled={isUpdatingPolicy}
                  onClick={() =>
                    onUpdateHybridEscalation({
                      ...hybridPolicy,
                      auto_escalate_complex:
                        !hybridPolicy.auto_escalate_complex,
                    })
                  }
                  size="compact"
                  tone={
                    hybridPolicy.auto_escalate_complex ? "primary" : "secondary"
                  }
                >
                  {hybridPolicy.auto_escalate_complex
                    ? t(lj.smartHybridToggleOn)
                    : t(lj.smartHybridToggleOff)}
                </Button>
              </SettingsRow>
              <SettingsRow className="border-t border-border">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">
                    {t(lj.smartHybridSilentLevel1Label)}
                  </p>
                </div>
                <Button
                  aria-pressed={hybridPolicy.silent_level1}
                  data-voice-risk="never"
                  disabled={isUpdatingPolicy}
                  onClick={() =>
                    onUpdateHybridEscalation({
                      ...hybridPolicy,
                      silent_level1: !hybridPolicy.silent_level1,
                    })
                  }
                  size="compact"
                  tone={hybridPolicy.silent_level1 ? "primary" : "secondary"}
                >
                  {hybridPolicy.silent_level1
                    ? t(lj.smartHybridToggleOn)
                    : t(lj.smartHybridToggleOff)}
                </Button>
              </SettingsRow>
            </>
          ) : null}
        </SettingsGroup>
      ) : null}

      <SettingsGroup
        footer={t(m.classifierEngineDescription)}
        label={t(m.classifierEngineHeading)}
      >
        <div
          aria-label={t(m.classifierEngineHeading)}
          className="grid grid-cols-1 gap-2.5 p-4 sm:grid-cols-2"
          data-privacy-classifier-selector="true"
          role="radiogroup"
        >
          {PRIVACY_CLASSIFIER_ENGINES.map((engine) => {
            const selected = activeEngine === engine;
            return (
              <button
                aria-checked={selected}
                className={cn(
                  "flex cursor-pointer flex-col gap-1.5 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
                  selected
                    ? "border-primary bg-primary/5"
                    : "border-border bg-app-surface hover:border-foreground/25",
                )}
                data-classifier-engine-option={engine}
                disabled={isUpdatingPolicy}
                key={engine}
                onClick={() => {
                  if (!selected) {
                    onSelectEngine(engine);
                  }
                }}
                role="radio"
                type="button"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Icon
                      className={cn(
                        "shrink-0",
                        selected ? "text-primary" : "text-muted-foreground",
                      )}
                      icon={selected ? ShieldCheckIcon : CpuIcon}
                      size={15}
                    />
                    <span className="text-sm font-semibold text-foreground">
                      {t(engineTitleMessage(engine))}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selected ? (
                      <StatusPill tone="info">
                        {t(m.engineStatusActive)}
                      </StatusPill>
                    ) : null}
                    {renderEngineStatusBadge(engine)}
                  </div>
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {t(engineMetaMessage(engine))}
                </span>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(engineDescMessage(engine))}
                </p>
              </button>
            );
          })}
        </div>

        {effectiveStatus && !effectiveStatus.ner_available ? (
          <div className="border-t border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground">
            <p>{t(m.nerSidecarSetupHint)}</p>
            <code className="mt-1.5 block overflow-x-auto rounded-md bg-app-surface px-2.5 py-1.5 font-mono text-[11px] text-foreground shadow-outline">
              {NER_SETUP_COMMAND}
            </code>
          </div>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        footer={t(m.compareLabDescription)}
        label={t(m.compareLabHeading)}
      >
        <div
          className="flex flex-col gap-3.5 p-4"
          data-privacy-compare-lab="true"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">
              {t(m.compareSampleLabel)}
            </span>
            {quickSamples.map((sample) => (
              <Button
                data-compare-sample={sample.id}
                key={sample.id}
                onClick={() => setDraftText(sample.text)}
                size="compact"
                tone="secondary"
              >
                {sample.label}
              </Button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              className="text-xs font-medium text-foreground"
              htmlFor={textareaId}
            >
              {t(m.compareInputLabel)}
            </label>
            <textarea
              className="min-h-24 w-full resize-y rounded-lg border border-border bg-app-surface px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id={textareaId}
              maxLength={16384}
              onChange={(event) => setDraftText(event.target.value)}
              placeholder={t(m.compareInputPlaceholder)}
              rows={3}
              value={draftText}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Icon
                className="shrink-0 text-app-success"
                icon={LockIcon}
                size={13}
              />
              <span>{t(m.shieldMemoryFooterNote)}</span>
            </div>
            <Button
              data-privacy-compare-run="true"
              disabled={draftText.trim().length === 0}
              loading={isComparing}
              onClick={handleRunCompare}
              size="compact"
              tone="primary"
            >
              {isComparing ? null : <Icon icon={PlayIcon} size={13} />}
              {isComparing ? t(m.compareRunningAction) : t(m.compareRunAction)}
            </Button>
          </div>

          {compareError ? (
            <FormFeedback tone="danger">{compareError}</FormFeedback>
          ) : null}

          {compareResult ? (
            <div
              className="flex flex-col gap-3.5 border-t border-border pt-3.5"
              data-privacy-compare-results="true"
            >
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone="neutral">
                  {t(m.compareSummaryL1, {
                    count: compareResult.diff.l1_baseline_count,
                  })}
                </StatusPill>
                <StatusPill tone="success">
                  {t(m.compareSummaryAgreed, {
                    count: compareResult.diff.agreed_count,
                  })}
                </StatusPill>
                <StatusPill tone="info">
                  {t(m.compareSummaryOnlyHotLlm, {
                    count: compareResult.diff.only_hot_llm_count,
                  })}
                </StatusPill>
                <StatusPill tone="warning">
                  {t(m.compareSummaryOnlyNer, {
                    count: compareResult.diff.only_dedicated_ner_count,
                  })}
                </StatusPill>
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {hotTrack ? (
                  <CompareTrackCard
                    inputText={comparedText || draftText}
                    isActive={activeEngine === "hot_llm"}
                    isUpdatingPolicy={isUpdatingPolicy}
                    onSelectEngine={onSelectEngine}
                    track={hotTrack}
                  />
                ) : null}
                {nerTrack ? (
                  <CompareTrackCard
                    inputText={comparedText || draftText}
                    isActive={activeEngine === "dedicated_ner"}
                    isUpdatingPolicy={isUpdatingPolicy}
                    onSelectEngine={onSelectEngine}
                    track={nerTrack}
                  />
                ) : null}
              </div>

              {l1Track || cascadeTrack ? (
                <details className="rounded-xl border border-border bg-muted/25 px-3.5 py-2.5">
                  <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                    {t(m.compareSecondaryTracksToggle)}
                  </summary>
                  <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {l1Track ? (
                      <CompareTrackCard
                        inputText={comparedText || draftText}
                        isActive={activeEngine === "l1_only"}
                        isUpdatingPolicy={isUpdatingPolicy}
                        onSelectEngine={onSelectEngine}
                        track={l1Track}
                      />
                    ) : null}
                    {cascadeTrack ? (
                      <CompareTrackCard
                        inputText={comparedText || draftText}
                        isActive={activeEngine === "cascade"}
                        isUpdatingPolicy={isUpdatingPolicy}
                        onSelectEngine={onSelectEngine}
                        track={cascadeTrack}
                      />
                    ) : null}
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      </SettingsGroup>
    </div>
  );
}
