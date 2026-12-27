import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { useId } from "react";

import { Icon } from "@/components/ui/icon";
import { questionFolderUxLingerxMessages as qm } from "@/i18n/question-folder-ux-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { QUESTION_PREVIEW_MIN_HEIGHT_PX } from "./question-sticky-context";

export function QuestionStickyContextStrip({
  currentStep,
  expanded,
  onToggle,
  previewHeightPx,
  questionPrompt,
  secondaryPrompt,
  totalSteps,
  visible,
}: {
  readonly currentStep: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly previewHeightPx: number;
  readonly questionPrompt: string;
  readonly secondaryPrompt?: string;
  readonly totalSteps: number;
  readonly visible: boolean;
}) {
  const t = useT();
  const previewId = useId();
  if (!visible) return null;

  const actionLabel = t(expanded ? qm.collapseQuestion : qm.expandQuestion);
  const ariaLabel =
    totalSteps > 1
      ? t(qm.stickyQuestionAria, {
          action: actionLabel,
          current: currentStep,
          question: questionPrompt,
          total: totalSteps,
        })
      : t(qm.stickySingleQuestionAria, {
          action: actionLabel,
          question: questionPrompt,
        });

  return (
    <div
      className="sticky top-0 z-10 mb-2 rounded-b-lg bg-app-canvas px-1 shadow-xs"
      data-testid="question-sticky-context-strip"
      style={{ marginInline: "-6px" }}
    >
      <button
        aria-controls={expanded ? previewId : undefined}
        aria-expanded={expanded}
        aria-label={ariaLabel}
        className="flex min-h-[34px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-app-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="question-sticky-context-toggle"
        onClick={onToggle}
        onMouseDown={(event) => {
          // Preserve textarea focus, selection, and active CJK IME composition.
          event.preventDefault();
        }}
        type="button"
      >
        <span
          className="shrink-0 text-[11px] leading-4 font-medium text-app-muted tabular-nums"
          data-testid="question-sticky-step-badge"
        >
          {currentStep} / {totalSteps}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-app-ink">
          {questionPrompt}
        </span>
        <span className="shrink-0 text-[11px] leading-4 font-medium text-app-muted">
          {actionLabel}
        </span>
      </button>

      {expanded ? (
        <div
          aria-label={t(qm.questionPreviewLabel)}
          className="overflow-y-auto overscroll-contain px-2.5 pb-2 text-xs text-app-body [overflow-wrap:anywhere]"
          data-testid="question-sticky-context-preview"
          id={previewId}
          role="region"
          style={{
            lineHeight: "18px",
            maxHeight: `${previewHeightPx}px`,
            minHeight: `${QUESTION_PREVIEW_MIN_HEIGHT_PX}px`,
          }}
        >
          <p className="font-medium text-app-ink">{questionPrompt}</p>
          {secondaryPrompt ? (
            <p className="mt-1 text-app-muted">{secondaryPrompt}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function QuestionBackToDraftBar({
  onBackToDraft,
  visible,
}: {
  readonly onBackToDraft: () => void;
  readonly visible: boolean;
}) {
  const t = useT();
  if (!visible) return null;

  return (
    <div
      className="flex items-center justify-start pt-2"
      data-testid="question-back-to-draft-bar"
    >
      <button
        className={cn(
          "inline-flex min-h-7 items-center gap-1 rounded-full bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-ink shadow-xs transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
        data-testid="question-back-to-draft-button"
        onClick={onBackToDraft}
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        type="button"
      >
        <Icon className="size-3 shrink-0" icon={ArrowDown01Icon} size={12} />
        <span>{t(qm.backToDraft)}</span>
      </button>
    </div>
  );
}
