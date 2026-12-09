import { ShieldAlertIcon, ShieldCheckIcon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import type {
  PrivacyClassifierEngine,
  PrivacyEscalationFindingItem,
} from "@/features/privacy-router/api";
import { privacyRouterStrings as pr } from "@/features/privacy-router/privacy-router.messages";
import {
  categoryMessage,
  isEntityCategory,
} from "@/features/privacy-router/privacy-shield-popover";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localJuryMessages as m } from "./local-jury.messages";

export interface CloudEscalationPrivacyPanelData {
  readonly escalation_id: string;
  readonly route_from: string;
  readonly route_to: string;
  readonly target_model?: string;
  readonly reason?: string;
  readonly channel_kind: "protected" | "direct";
  readonly workspace_risk_warning: boolean;
  readonly engine_used: PrivacyClassifierEngine;
  readonly block_reason?: string;
  readonly sanitized_brief_preview: string;
  readonly total_masked: number;
  readonly items: readonly PrivacyEscalationFindingItem[];
}

export interface CloudEscalationPrivacyReviewPanelProps {
  readonly data: CloudEscalationPrivacyPanelData;
  readonly busy?: boolean;
  readonly readOnly?: boolean;
  readonly error?: string | null;
  readonly onMaskAndEscalate: (unmaskedIndices: readonly number[]) => void;
  readonly onStayLocal: () => void;
  readonly onSendOriginalOnce: () => void;
}

export function formatCloudPartnerName(runtime: string): string {
  switch (runtime.trim().toLowerCase()) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
    case "cursor":
      return "Cursor";
    case "pi":
      return "Pi BYOK";
    default:
      return runtime.trim() || "Cloud";
  }
}

export function engineLabelMessage(engine: PrivacyClassifierEngine) {
  switch (engine) {
    case "dedicated_ner":
      return pr.engineDedicatedNerTitle;
    case "hot_llm":
      return pr.engineHotLlmTitle;
    case "cascade":
      return pr.engineCascadeTitle;
    case "l1_only":
      return pr.engineL1Title;
  }
}

function escalationReasonMessage(reason?: string) {
  switch (reason) {
    case "user_requested":
      return m.escalationReasonUserRequested;
    case "deep_coding":
      return m.escalationReasonDeepCoding;
    case "long_context":
      return m.escalationReasonLongContext;
    case "multi_document_synthesis":
      return m.escalationReasonMultiDoc;
    default:
      return m.escalationReasonDefault;
  }
}

/**
 * Interactive Level 2 privacy confirmation view for Mode A local-to-cloud
 * escalation. Allows per-item false-positive toggling, shows a secret-free
 * cloud inbox preview, and presents three explicit owner choices.
 */
export function CloudEscalationPrivacyReviewPanel({
  busy = false,
  data,
  error = null,
  onMaskAndEscalate,
  onSendOriginalOnce,
  onStayLocal,
  readOnly = false,
}: CloudEscalationPrivacyReviewPanelProps) {
  const t = useT();
  const [unmaskedSet, setUnmaskedSet] = useState<ReadonlySet<number>>(
    () => new Set(),
  );

  const targetName = formatCloudPartnerName(data.route_to);
  const totalItems = data.items.length;
  const maskedCount = Math.max(0, totalItems - unmaskedSet.size);

  const livePreview = useMemo(() => {
    let text = data.sanitized_brief_preview;
    if (unmaskedSet.size === 0) return text;
    for (const item of data.items) {
      if (!unmaskedSet.has(item.index)) continue;
      if (item.placeholder && text.includes(item.placeholder)) {
        text = text.replace(
          item.placeholder,
          `${item.redacted_preview} (${t(m.escalationUnmaskedTag)})`,
        );
      }
    }
    return text;
  }, [data.items, data.sanitized_brief_preview, t, unmaskedSet]);

  function toggleItem(index: number) {
    setUnmaskedSet((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  }

  const unmaskedIndices = useMemo(
    () => [...unmaskedSet].sort((a, b) => a - b),
    [unmaskedSet],
  );

  return (
    <section
      aria-label={t(m.escalationCardTitle, { target: targetName })}
      className="flex flex-col gap-3 rounded-2xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-3.5 text-xs shadow-xs"
      data-cloud-escalation-privacy-panel={data.escalation_id}
    >
      <div className="flex items-start gap-2.5">
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-warning-text)"
          icon={ShieldAlertIcon}
          size={16}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="font-semibold text-app-ink">
              {t(m.escalationCardTitle, { target: targetName })}
            </h4>
            <StatusPill
              tone={data.channel_kind === "direct" ? "warning" : "success"}
            >
              {data.channel_kind === "direct"
                ? t(m.escalationChannelDirect)
                : t(m.escalationChannelProtected)}
            </StatusPill>
            <StatusPill tone="neutral">
              {t(engineLabelMessage(data.engine_used))}
            </StatusPill>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-app-muted">
            {t(escalationReasonMessage(data.reason))} ·{" "}
            {t(m.escalationCardSubtitle, {
              count: totalItems || data.total_masked,
            })}
          </p>
        </div>
      </div>

      {data.workspace_risk_warning ? (
        <div className="flex items-start gap-1.5 rounded-lg bg-app-surface px-2.5 py-2 text-[11px] text-(--app-status-warning-text) shadow-outline">
          <Icon className="mt-0.5 shrink-0" icon={ShieldAlertIcon} size={13} />
          <span>{t(m.escalationWorkspaceWarning)}</span>
        </div>
      ) : null}

      {data.items.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="text-[11px] font-medium text-app-ink">
              {t(m.escalationChecklistHeading, {
                masked: maskedCount,
                total: totalItems,
              })}
            </span>
            {!readOnly ? (
              <span className="text-[10px] text-app-muted">
                {t(m.escalationChecklistHint)}
              </span>
            ) : null}
          </div>
          <ul className="flex flex-col gap-1" data-escalation-item-list="true">
            {data.items.map((item) => {
              const checked = !unmaskedSet.has(item.index);
              const categoryLabel = isEntityCategory(item.category)
                ? t(categoryMessage(item.category))
                : item.category;
              const riskTone =
                item.risk === "critical" || item.risk === "high"
                  ? "danger"
                  : "warning";

              return (
                <li
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-lg bg-app-surface px-2.5 py-1.5 shadow-outline",
                    !checked && "opacity-70",
                  )}
                  data-escalation-item-index={String(item.index)}
                  key={`${String(item.index)}-${item.placeholder}`}
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input
                      checked={checked}
                      className="h-3.5 w-3.5 shrink-0 rounded border-border accent-primary"
                      disabled={readOnly || busy}
                      onChange={() => toggleItem(item.index)}
                      type="checkbox"
                    />
                    <StatusPill tone={riskTone}>{categoryLabel}</StatusPill>
                    <span className="truncate font-mono text-[11px] text-app-ink">
                      {item.redacted_preview}
                    </span>
                  </label>
                  <span className="shrink-0 font-mono text-[10px] text-app-muted">
                    {checked
                      ? `→ ${item.placeholder}`
                      : t(m.escalationUnmaskedTag)}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="text-[11px] font-medium text-app-ink">
          {t(m.escalationPreviewHeading, { target: targetName })}
        </span>
        <pre
          className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-app-surface px-2.5 py-2 font-mono text-[11px] leading-relaxed text-app-muted shadow-outline"
          data-escalation-cloud-preview="true"
        >
          {livePreview}
        </pre>
      </div>

      {error ? <FormFeedback tone="danger">{error}</FormFeedback> : null}

      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            data-escalation-mask-send="true"
            data-voice-risk="never"
            disabled={busy}
            loading={busy}
            onClick={() => onMaskAndEscalate(unmaskedIndices)}
            size="compact"
            tone="primary"
          >
            {busy ? null : <Icon icon={ShieldCheckIcon} size={13} />}
            {maskedCount > 0
              ? t(m.escalationActionMaskAndEscalate, { count: maskedCount })
              : t(m.escalationActionEscalateClean, { target: targetName })}
          </Button>
          <Button
            data-escalation-stay-local="true"
            disabled={busy}
            onClick={onStayLocal}
            size="compact"
            tone="secondary"
          >
            {t(m.escalationActionStayLocal)}
          </Button>
          <Button
            data-escalation-send-original="true"
            data-voice-risk="never"
            disabled={busy}
            onClick={onSendOriginalOnce}
            size="compact"
            tone="ghost"
          >
            {t(m.escalationActionSendOriginalOnce)}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
