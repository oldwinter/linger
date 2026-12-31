import {
  Cancel01Icon,
  Message01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";
import { isPlainRecord, safeString } from "@/lib/payload-records";

import { LIVE_PANEL_COMPACT_INPUT_CLASS } from "./live-panel-styles";
import type {
  LivePanelBlock,
  LivePanelBlockReply,
  LivePanelBlockReplyOperation,
} from "./live-panels-api";
import { livePanelsMessages as m } from "./live-panels.messages";

interface QuickReplyPreset {
  readonly id: string;
  readonly label: string;
  readonly mode: "revise" | "answer";
  readonly operation: LivePanelBlockReplyOperation;
  readonly voiceRisk?: "confirm" | "never";
}

export interface LivePanelBlockReplyProps {
  readonly block: LivePanelBlock;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onSubmit: (input: {
    readonly mode: "auto" | "revise" | "answer";
    readonly operation?: LivePanelBlockReplyOperation;
    readonly prompt: string;
  }) => Promise<void> | void;
}

export function LivePanelBlockReplyPopover({
  block,
  busy,
  error,
  onClose,
  onSubmit,
}: LivePanelBlockReplyProps) {
  const t = useT();
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState<"auto" | "revise" | "answer">("auto");

  const presets: QuickReplyPreset[] = [];
  if (block.kind === "chart") {
    if (block.chart_type !== "bar") {
      presets.push({
        id: "chart-bar",
        label: t(m.replyQuickBarChart),
        mode: "revise",
        operation: { kind: "set_chart_type", chart_type: "bar" },
      });
    }
    if (block.chart_type !== "line") {
      presets.push({
        id: "chart-line",
        label: t(m.replyQuickLineChart),
        mode: "revise",
        operation: { kind: "set_chart_type", chart_type: "line" },
      });
    }
    if (block.chart_type !== "area") {
      presets.push({
        id: "chart-area",
        label: t(m.replyQuickAreaChart),
        mode: "revise",
        operation: { kind: "set_chart_type", chart_type: "area" },
      });
    }
    if (block.chart_type !== "table") {
      presets.push({
        id: "chart-table",
        label: t(m.replyQuickTable),
        mode: "revise",
        operation: { kind: "set_chart_type", chart_type: "table" },
      });
    }
    presets.push({
      id: "chart-peak",
      label: t(m.replyQuickPeak),
      mode: "answer",
      operation: { kind: "analyze_data" },
    });
  } else if (block.kind === "todo_list") {
    presets.push({
      id: "todo-clear-done",
      label: t(m.replyQuickClearDone),
      mode: "revise",
      operation: { kind: "clear_completed_todos" },
    });
    presets.push({
      id: "todo-summary",
      label: t(m.replyQuickSummarize),
      mode: "answer",
      operation: { kind: "analyze_data" },
      voiceRisk: "confirm",
    });
  } else {
    presets.push({
      id: "block-summary",
      label: t(m.replyQuickSummarize),
      mode: "answer",
      operation: { kind: "analyze_data" },
      voiceRisk: "confirm",
    });
  }

  const replies = Array.isArray(block.replies)
    ? block.replies.filter((entry): entry is LivePanelBlockReply =>
        isPlainRecord(entry),
      )
    : [];

  async function handleFormSubmit() {
    const trimmed = prompt.trim();
    if (!trimmed || busy) return;
    await onSubmit({ prompt: trimmed, mode });
    setPrompt("");
  }

  return (
    <div
      className="mt-2.5 space-y-2.5 rounded-xl border border-primary/30 bg-app-surface-soft/80 p-3 text-xs"
      data-testid={`live-panel-block-reply-${block.id}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <Icon
            className="shrink-0 text-primary"
            icon={Message01Icon}
            size={13}
          />
          <span className="truncate">
            {t(m.replyHeader, { title: safeString(block.title) })}
          </span>
        </div>
        <button
          aria-label={t(m.replyCloseAria)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </div>

      {presets.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {presets.map((preset) => (
            <button
              className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-app-border-interactive hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              data-voice-risk={preset.voiceRisk}
              disabled={busy}
              key={preset.id}
              onClick={() =>
                void onSubmit({
                  prompt: preset.label,
                  mode: preset.mode,
                  operation: preset.operation,
                })
              }
              type="button"
            >
              <Icon className="text-primary" icon={SparklesIcon} size={11} />
              <span>{preset.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1">
        {(["auto", "revise", "answer"] as const).map((candidate) => {
          const active = mode === candidate;
          const label =
            candidate === "revise"
              ? m.replyModeRevise
              : candidate === "answer"
                ? m.replyModeAnswer
                : m.replyModeAuto;
          return (
            <button
              aria-pressed={active}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                active
                  ? "bg-primary/15 text-primary"
                  : "text-muted-foreground hover:bg-app-hover hover:text-foreground",
              )}
              key={candidate}
              onClick={() => setMode(candidate)}
              type="button"
            >
              {t(label)}
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-1.5">
        <input
          aria-label={t(m.replyHeader, { title: safeString(block.title) })}
          className={LIVE_PANEL_COMPACT_INPUT_CLASS}
          disabled={busy}
          maxLength={600}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposition(event)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void handleFormSubmit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
          placeholder={t(m.replyPlaceholder)}
          type="text"
          value={prompt}
        />
        <Button
          data-voice-risk="never"
          disabled={busy || !prompt.trim()}
          onClick={() => void handleFormSubmit()}
          size="compact"
          tone="primary"
          type="button"
        >
          {busy ? t(m.replySubmitting) : t(m.replySubmit)}
        </Button>
      </div>

      {error ? (
        <p
          className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-1.5 text-[11px] text-(--app-status-danger-text)"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {replies.length > 0 ? (
        <div className="space-y-1.5 border-t border-border/60 pt-2">
          {replies.slice(-4).map((entry) => (
            <div
              className="space-y-1 rounded-lg border border-border/70 bg-card px-2.5 py-2"
              key={entry.id}
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {safeString(entry.prompt)}
                </span>
                <div className="flex items-center gap-1">
                  <span
                    className={cn(
                      "rounded-full px-1.5 py-0.5 text-[10px] font-medium",
                      entry.mode === "revise"
                        ? "bg-primary/15 text-primary"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {t(
                      entry.mode === "revise"
                        ? m.replyModeRevisedBadge
                        : m.replyModeAnsweredBadge,
                    )}
                  </span>
                  {entry.assistant_source ? (
                    <span className="rounded-full bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {t(
                        entry.assistant_source === "local_model"
                          ? m.replySourceLocalModel
                          : m.replySourceStructured,
                      )}
                    </span>
                  ) : null}
                </div>
              </div>
              <p className="leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                {safeString(entry.answer)}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      <p className="text-[11px] text-muted-foreground">
        {t(m.replyPreservedNote)}
      </p>
    </div>
  );
}
