import {
  PlayIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import {
  ENTITY_CATEGORIES,
  normalizeClassifierEngine,
  normalizePrivacyClassifierCompareResponse,
  normalizePrivacyClassifierStatus,
  type EntityCategory,
  type PrivacyClassifierCompareResponse,
  type PrivacyClassifierCompareTrack,
  type PrivacyClassifierStatus,
  type PrivacyPolicyState,
} from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";
import { categoryMessage } from "./privacy-shield-popover";

interface DryRunSamplePreset {
  readonly id: string;
  readonly labelMsg: Message<string>;
  readonly textMsg: Message<string>;
}

const SAMPLE_PRESETS: readonly DryRunSamplePreset[] = [
  {
    id: "credentials",
    labelMsg: m.testerSampleCredentials,
    textMsg: m.testerSampleCredentialsText,
  },
  {
    id: "semantic",
    labelMsg: m.testerSampleSemantic,
    textMsg: m.testerSampleSemanticText,
  },
  {
    id: "contract",
    labelMsg: m.testerSampleContract,
    textMsg: m.testerSampleContractText,
  },
];

function isEntityCategory(value: string): value is EntityCategory {
  return (ENTITY_CATEGORIES as readonly string[]).includes(value);
}

function selectActiveTrack(
  result: PrivacyClassifierCompareResponse,
  preferHotLlm: boolean,
): PrivacyClassifierCompareTrack | null {
  const hot = result.tracks?.hot_llm;
  const l1 = result.tracks?.l1_only;
  if (preferHotLlm && hot && hot.available && !hot.degraded) {
    return hot;
  }
  return l1 ?? hot ?? null;
}

export interface AirlockDryRunTesterProps {
  readonly policy: PrivacyPolicyState | null | undefined;
  readonly classifierStatus?: PrivacyClassifierStatus;
  readonly compareResult: PrivacyClassifierCompareResponse | null;
  readonly compareError: string | null;
  readonly isComparing: boolean;
  readonly onRunTest: (text: string) => void;
}

/**
 * Interactive 1-click dry-run tester that invokes the Local Computer Daemon's
 * real Privacy Airlock detector in memory (never logged, persisted, or added
 * to the live session vault) and renders the exact masked cloud payload.
 */
export function AirlockDryRunTester({
  classifierStatus,
  compareError,
  compareResult,
  isComparing,
  onRunTest,
  policy,
}: AirlockDryRunTesterProps) {
  const t = useT();
  const inputId = useId();
  const [sampleText, setSampleText] = useState("");

  const safeCompareResult = useMemo(
    () => normalizePrivacyClassifierCompareResponse(compareResult),
    [compareResult],
  );
  const safeClassifierStatus = useMemo(
    () => normalizePrivacyClassifierStatus(classifierStatus),
    [classifierStatus],
  );
  const safeCompareError = useMemo(() => {
    if (typeof compareError !== "string") return null;
    const trimmed = compareError.trim();
    if (!trimmed) return null;
    return hasUnsafeErrorDetail(trimmed) ? t(m.loadErrorTitle) : trimmed;
  }, [compareError, t]);

  const activeEngine = normalizeClassifierEngine(policy);
  const effectiveStatus =
    safeCompareResult?.classifier_status ?? safeClassifierStatus;
  const preferHotLlm = activeEngine === "hot_llm";
  const activeTrack = safeCompareResult
    ? selectActiveTrack(safeCompareResult, preferHotLlm)
    : null;
  const hotLlmTrack = safeCompareResult?.tracks?.hot_llm;
  const extraSemanticCount =
    safeCompareResult && preferHotLlm
      ? Math.max(0, safeCompareResult.diff?.only_hot_llm_count ?? 0)
      : 0;

  function handleRun() {
    const trimmed = sampleText.trim();
    if (!trimmed || isComparing) return;
    onRunTest(trimmed);
  }

  return (
    <SettingsGroup label={t(m.testerHeading)}>
      <SettingsRow>
        <div
          className="flex w-full flex-col gap-4 py-2"
          data-airlock-dry-run-tester="true"
        >
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t(m.testerDescription)}
          </p>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-app-muted">
              {t(m.testerSampleLabel)}
            </span>
            {SAMPLE_PRESETS.map((preset) => (
              <button
                className="rounded-full border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-app-ink transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-airlock-sample-preset={preset.id}
                key={preset.id}
                onClick={() => setSampleText(t(preset.textMsg))}
                type="button"
              >
                {t(preset.labelMsg)}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              className="text-xs font-medium text-app-ink"
              htmlFor={inputId}
            >
              {t(m.testerInputLabel)}
            </label>
            <textarea
              className="min-h-20 w-full resize-y rounded-xl border border-border bg-background px-3 py-2 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              disabled={isComparing}
              id={inputId}
              onChange={(event) => setSampleText(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  handleRun();
                }
              }}
              placeholder={t(m.testerInputPlaceholder)}
              rows={3}
              value={sampleText}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-app-muted">
              <StatusPill tone="neutral">
                {preferHotLlm && effectiveStatus?.hot_llm_available
                  ? t(m.testerEngineHotLlm, {
                      model: effectiveStatus.hot_llm_model || "local",
                    })
                  : t(m.testerEngineL1)}
              </StatusPill>
              {preferHotLlm &&
              effectiveStatus &&
              !effectiveStatus.hot_llm_available ? (
                <span>{t(m.testerHotLlmColdFallback)}</span>
              ) : null}
            </div>
            <Button
              data-airlock-dry-run-submit="true"
              disabled={!sampleText.trim() || isComparing}
              loading={isComparing}
              onClick={handleRun}
              size="compact"
              tone="primary"
            >
              {isComparing ? null : <Icon icon={PlayIcon} size={13} />}
              {isComparing ? t(m.testerRunningAction) : t(m.testerRunAction)}
            </Button>
          </div>

          {safeCompareError ? (
            <FormFeedback tone="danger">{safeCompareError}</FormFeedback>
          ) : null}

          {activeTrack ? (
            <div
              className="flex flex-col gap-3 rounded-xl border border-border bg-muted/25 p-3.5"
              data-airlock-dry-run-result="true"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusPill
                    tone={activeTrack.finding_count > 0 ? "success" : "neutral"}
                  >
                    <Icon icon={ShieldCheckIcon} size={12} />
                    {t(m.testerFindingsCount, {
                      count: activeTrack.finding_count,
                    })}
                  </StatusPill>
                  <StatusPill tone="neutral">
                    {t(m.testerLatency, {
                      ms: Math.max(0, Math.round(activeTrack.latency_ms)),
                    })}
                  </StatusPill>
                  {extraSemanticCount > 0 ? (
                    <StatusPill tone="info">
                      <Icon icon={SparklesIcon} size={12} />
                      {t(m.testerSemanticBonus, {
                        count: extraSemanticCount,
                      })}
                    </StatusPill>
                  ) : null}
                </div>
                {preferHotLlm && hotLlmTrack?.degraded ? (
                  <span className="text-[11px] text-app-muted">
                    {t(m.testerHotLlmDegraded)}
                  </span>
                ) : null}
              </div>

              {activeTrack.finding_count > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(activeTrack.entity_counts ?? {})
                    .filter(([, count]) => count > 0)
                    .map(([category, count]) => (
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-app-ink",
                        )}
                        key={category}
                      >
                        <span>
                          {isEntityCategory(category)
                            ? t(categoryMessage(category))
                            : category}
                        </span>
                        <span className="font-mono text-app-muted tabular-nums">
                          ×{String(count)}
                        </span>
                      </span>
                    ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t(m.testerNoFindings)}
                </p>
              )}

              <div className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-app-muted">
                  {t(m.testerMaskedLabel)}
                </span>
                <pre
                  className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/80 bg-background p-2.5 font-mono text-xs leading-relaxed text-app-ink"
                  data-airlock-dry-run-masked="true"
                >
                  {typeof activeTrack.masked_text === "string"
                    ? activeTrack.masked_text
                    : ""}
                </pre>
              </div>
            </div>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
