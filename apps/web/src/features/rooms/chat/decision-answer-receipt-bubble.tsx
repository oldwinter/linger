import { ArrowDown01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useId, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { CardNotice } from "../cards/card-notice";
import { focusPulseAttributes } from "../source-jump";
import {
  ANSWER_RECEIPT_COLLAPSE_THRESHOLD,
  extractStructuredDecisionAnswerReceipt,
  type DecisionAnswerReceiptData,
  type DecisionAnswerReceiptItem,
} from "./decision-answer-receipt";
import { decisionAnswerReceiptMessages as m } from "./decision-answer-receipt.messages";

const LazyCardNoticeRows = lazy(async () => ({
  default: (await import("./card-notice-rows")).CardNoticeRows,
}));

/**
 * Renders an answered Question Decision Card as a confirmation receipt bubble,
 * while routing all other settled cards through the standard `CardNoticeRows`.
 */
export function SettledCardNotice({
  focused = false,
  focusNonce = null,
  message,
  notice,
  tenantId,
}: {
  focused?: boolean;
  focusNonce?: number | null;
  message: Pick<TeamHubMessage, "created_at" | "id">;
  notice: CardNotice;
  tenantId: string;
}) {
  const t = useT();
  const receipt = extractStructuredDecisionAnswerReceipt(
    notice.card,
    message,
    notice.viewerId,
    t,
  );
  if (receipt) {
    return (
      <DecisionAnswerReceiptBubble
        focused={focused}
        focusNonce={focusNonce}
        receipt={receipt}
      />
    );
  }
  return (
    <Suspense fallback={null}>
      <LazyCardNoticeRows notice={notice} tenantId={tenantId} />
    </Suspense>
  );
}

/**
 * Right-aligned user confirmation receipt bubble (Scheme A) replacing the old
 * centered gray system pill for answered Question Decision Cards. Supports
 * Light and Dark Town tokens, expandable question quote headers, multi-select
 * checklists with automatic prefix emphasis and >3-item collapse, and seamless
 * hairline-divided merging of consecutive multi-question answers.
 */
export function DecisionAnswerReceiptBubble({
  entering = false,
  focused = false,
  focusNonce = null,
  receipt,
}: {
  entering?: boolean;
  focused?: boolean;
  focusNonce?: number | null;
  receipt: DecisionAnswerReceiptData;
}) {
  const t = useT();
  const isOwn = receipt.isOwn;
  const ariaLabel = isOwn
    ? t(m.receiptLabel)
    : receipt.responderName
      ? t(m.receiptLabelByActor, { name: receipt.responderName })
      : t(m.receiptLabel);

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        "decision-answer-receipt-row flex w-full items-start py-1 [text-autospace:normal]",
        isOwn
          ? "justify-end gap-[var(--chat-own-avatar-gap,8px)]"
          : "justify-start gap-[var(--chat-avatar-gap,4px)]",
        focused && "message-row-focused",
      )}
      data-entering={entering || undefined}
      data-message-kind="decision_answer_receipt"
      data-receipt-align={isOwn ? "own" : "other"}
      data-receipt-merged={receipt.items.length > 1 ? "true" : undefined}
      data-receipt-message-ids={receipt.messageIds.join(",")}
      {...focusPulseAttributes(focused, focusNonce)}
      role="note"
    >
      {!isOwn ? (
        <span
          aria-hidden="true"
          className="w-[var(--chat-avatar-size,36px)] shrink-0"
        />
      ) : null}
      <div
        className={cn(
          "decision-answer-receipt-bubble min-w-0 w-fit overflow-hidden border border-[hsl(var(--town-border-hover)/0.55)] text-left shadow-sm",
          isOwn
            ? "max-w-[min(490px,84%,calc(100%_-_var(--chat-avatar-size,36px)_-_var(--chat-own-avatar-gap,8px)))] rounded-[14px_14px_4px_14px]"
            : "max-w-[min(490px,84%,calc(100%_-_var(--chat-avatar-size,36px)_-_var(--chat-avatar-gap,4px)))] rounded-[14px_14px_14px_4px]",
          receipt.items.length > 1 &&
            "divide-y divide-[hsl(var(--town-border)/0.85)]",
        )}
        style={{
          backgroundColor:
            "color-mix(in srgb, var(--app-surface) 72%, var(--app-surface-soft))",
        }}
      >
        {receipt.items.map((item, index) => (
          <ReceiptSection
            item={item}
            key={item.key}
            responderName={
              !isOwn && index === 0 ? receipt.responderName : undefined
            }
          />
        ))}
      </div>
      {isOwn ? (
        <span
          aria-hidden="true"
          className="w-[var(--chat-avatar-size,36px)] shrink-0"
        />
      ) : null}
    </div>
  );
}

function ReceiptSection({
  item,
  responderName,
}: {
  item: DecisionAnswerReceiptItem;
  responderName?: string;
}) {
  const t = useT();
  const [questionExpanded, setQuestionExpanded] = useState(false);
  const [listExpanded, setListExpanded] = useState(false);
  const listId = useId();

  const statusText = item.isMultiSelect
    ? t(m.selectedCount, { count: item.answers.length })
    : t(m.answered);
  const hasOverflow =
    item.isMultiSelect &&
    item.answers.length > ANSWER_RECEIPT_COLLAPSE_THRESHOLD;
  const visibleAnswers =
    listExpanded || !hasOverflow
      ? item.answers
      : item.answers.slice(0, ANSWER_RECEIPT_COLLAPSE_THRESHOLD);
  const hiddenCount = item.answers.length - ANSWER_RECEIPT_COLLAPSE_THRESHOLD;

  return (
    <section className="min-w-0" data-receipt-section>
      <button
        aria-label={`${statusText} ${item.question}`}
        aria-expanded={questionExpanded}
        className="group/header flex w-full cursor-pointer items-start justify-between gap-2.5 border-b border-[hsl(var(--town-border)/0.75)] bg-[hsl(var(--town-muted)/0.6)] px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--town-muted)/0.92)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setQuestionExpanded((open) => !open)}
        type="button"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2">
          <span
            aria-hidden="true"
            className="my-0.5 w-[2px] shrink-0 self-stretch rounded-full bg-[hsl(var(--town-muted-foreground)/0.45)]"
          />
          <span
            className={cn(
              "min-w-0 flex-1 text-xs leading-[18px] text-app-muted [overflow-wrap:anywhere]",
              !questionExpanded && "line-clamp-1",
            )}
          >
            {item.question}
          </span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[hsl(var(--town-border-hover)/0.55)] bg-[hsl(var(--town-card)/0.82)] px-2 py-0.5 text-[11px] leading-[15px] font-medium tabular-nums text-app-muted">
          {responderName ? (
            <span className="max-w-[96px] truncate text-app-ink">
              {responderName}
            </span>
          ) : null}
          {responderName ? (
            <span aria-hidden="true" className="opacity-50">
              {"·"}
            </span>
          ) : null}
          <span>{statusText}</span>
          <span className="sr-only">{item.answers[0]?.raw ?? ""}</span>
          <Icon
            className={cn(
              "opacity-60 transition-transform duration-150 group-hover/header:opacity-95 motion-reduce:transition-none",
              questionExpanded && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={11}
          />
        </span>
      </button>

      <div className="px-3.5 py-2.5">
        {item.isMultiSelect ? (
          <>
            <ul className="flex flex-col gap-1.5 text-left" id={listId}>
              {visibleAnswers.map((answer, answerIndex) => (
                <li
                  className="flex items-start gap-2"
                  key={`${item.key}:${answerIndex}`}
                >
                  <span
                    aria-hidden="true"
                    className="mt-[2.5px] flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success"
                  >
                    <Icon icon={Tick02Icon} size={11} />
                  </span>
                  {answer.prefix && answer.detail ? (
                    <span className="min-w-0 flex-1 whitespace-pre-wrap text-[13.5px] leading-[20px] [overflow-wrap:anywhere]">
                      <strong className="font-semibold text-app-ink">
                        {answer.prefix}
                      </strong>
                      <span className="text-app-muted">
                        {answer.separator}
                        {answer.detail}
                      </span>
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1 whitespace-pre-wrap text-[13.5px] leading-[20px] text-app-ink [overflow-wrap:anywhere]">
                      {answer.raw}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {hasOverflow ? (
              <div className="mt-2 border-t border-[hsl(var(--town-border)/0.6)] pt-1.5">
                <button
                  aria-controls={listId}
                  aria-expanded={listExpanded}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setListExpanded((open) => !open)}
                  type="button"
                >
                  <span>
                    {listExpanded
                      ? t(m.showLess)
                      : t(m.expandMore, { count: hiddenCount })}
                  </span>
                  <Icon
                    className={cn(
                      "transition-transform duration-150 motion-reduce:transition-none",
                      listExpanded && "rotate-180",
                    )}
                    icon={ArrowDown01Icon}
                    size={12}
                  />
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex items-start gap-2 text-left">
            <span
              aria-hidden="true"
              className="mt-[3px] flex size-4 shrink-0 items-center justify-center text-app-success"
            >
              <Icon icon={Tick02Icon} size={14} />
            </span>
            <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap text-[14px] leading-[21px] text-app-ink [overflow-wrap:anywhere]">
              {item.answers[0]?.raw ?? ""}
            </p>
          </div>
        )}

        {item.note ? (
          <p className="mt-2 mb-0 border-t border-[hsl(var(--town-border)/0.6)] pt-1.5 text-left text-xs leading-[18px] text-app-muted [overflow-wrap:anywhere]">
            <span className="font-medium text-app-ink/80">
              {t(m.noteLabel)}
            </span>{" "}
            {item.note}
          </p>
        ) : null}
      </div>
    </section>
  );
}
