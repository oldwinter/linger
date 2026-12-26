import { SparklesIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubNeedsYouDecisionItem } from "@/features/teamhub/teamhub-types";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";

import { needsYouInboxQueryKey } from "../../action-center/needs-you-query-key";
import {
  displayAgentOpeningQuestion,
  openingSubmissionAnswers,
} from "../../cards/agent-opening";
import { ApprovalUxCardProvider } from "../../cards/approval-ux-lingerx/approval-ux-card-context";
import { DecisionCard } from "../../cards/decision-card";
import { createRoomCardDecisionController } from "../../cards/room-card-decision-controller";
import type { RoomCardDecision } from "../../cards/room-message-card-contract";
import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";

interface AgentTaskDecisionCardProps {
  currentActorId?: string;
  decision: TeamHubNeedsYouDecisionItem;
  onRefreshed?: () => void;
  onResolved?: () => void;
  tenantId: string;
}

/**
 * Inline decision gate inside the sidebar item detail view.
 * - For structured `question` cards: renders Orca-style numbered one-click
 *   quick-reply option buttons (highlighting the first/recommended choice) plus
 *   an inline "Other…" free-text composer.
 * - For all other structured decision kinds (`runtime_permission`,
 *   `connector_write`, `agent_change`, etc.): embeds Linger's native DecisionCard.
 */
export function AgentTaskDecisionCard({
  currentActorId,
  decision,
  onRefreshed,
  onResolved,
  tenantId,
}: AgentTaskDecisionCardProps) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);

  const handleDecision = useCallback(
    async (action: RoomCardDecision) => {
      if (!runtime) return;
      const controller = createRoomCardDecisionController({
        client: runtime.client,
        onResolved: async () => {
          if (queryClient) {
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: needsYouInboxQueryKey(tenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: ["teamhub", tenantId, "work-items"],
              }),
            ]);
          }
          onRefreshed?.();
        },
        roomId: decision.room_id,
        tenantId,
      });
      await controller.decide(action);
      onResolved?.();
    },
    [decision.room_id, onRefreshed, onResolved, queryClient, runtime, tenantId],
  );

  if (decision.card.kind === "question") {
    return (
      <QuickReplyQuestionCard
        currentActorId={currentActorId}
        decision={decision}
        onDecision={handleDecision}
      />
    );
  }

  return (
    <div
      className="rounded-[10px] border border-border bg-app-surface-soft/50 p-2"
      data-testid={`sidebar-decision-${decision.decision_id}`}
    >
      <ApprovalUxCardProvider
        card={decision.card}
        currentActorId={currentActorId}
        forceActive
        guardedSurface
        roomId={decision.room_id}
        roomMemberDecisionAllowed={decision.room_member_decision_allowed}
        tenantId={tenantId}
      >
        <DecisionCard
          card={decision.card}
          currentActorId={currentActorId}
          messageId={decision.message_id}
          onDecision={handleDecision}
          roomId={decision.room_id}
          roomMemberDecisionAllowed={decision.room_member_decision_allowed}
          tenantId={tenantId}
        />
      </ApprovalUxCardProvider>
    </div>
  );
}

type AnswerMap = Record<string, string | string[]>;

function QuickReplyQuestionCard({
  currentActorId,
  decision,
  onDecision,
}: {
  currentActorId?: string;
  decision: TeamHubNeedsYouDecisionItem;
  onDecision: (action: RoomCardDecision) => Promise<void>;
}) {
  const t = useT();
  const { language } = useTranslation();
  const { card } = decision;
  const questions = card.question?.questions ?? [];
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState<AnswerMap>({});
  const [otherText, setOtherText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const rawQuestion = questions[stepIndex];
  const activeQuestion =
    rawQuestion && displayAgentOpeningQuestion(card, rawQuestion, t);
  const isFinalStep = stepIndex >= questions.length - 1;
  const canDecide =
    card.status === "pending" &&
    (!currentActorId || currentActorId === card.decision_owner.id);

  const commitAnswers = useCallback(
    async (nextAnswers: AnswerMap) => {
      if (submittingRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      try {
        await onDecision({
          answers: openingSubmissionAnswers(card, nextAnswers, language, t),
          decision: "submit",
          expectedVersion: card.version,
          messageId: decision.message_id,
          requestId: card.decision_id,
        });
        setSubmitted(true);
      } catch (err) {
        setError(
          err instanceof Error && err.message
            ? err.message
            : t(m.decisionFailed),
        );
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [card, decision.message_id, language, onDecision, t],
  );

  if (!activeQuestion) return null;

  const isCheckbox = activeQuestion.input === "checkbox";
  const currentValue = answers[activeQuestion.id];
  const selectedIds = Array.isArray(currentValue) ? currentValue : [];
  const options = activeQuestion.options ?? [];

  function handleOptionClick(optionId: string) {
    if (!canDecide || submitting || !activeQuestion) return;
    if (isCheckbox) {
      const next = selectedIds.includes(optionId)
        ? selectedIds.filter((id) => id !== optionId)
        : [...selectedIds, optionId];
      setAnswers((prev) => ({ ...prev, [activeQuestion.id]: next }));
      return;
    }
    const nextAnswers: AnswerMap = {
      ...answers,
      [activeQuestion.id]: optionId,
    };
    setAnswers(nextAnswers);
    setOtherText("");
    if (isFinalStep) {
      void commitAnswers(nextAnswers);
    } else {
      setStepIndex((idx) => Math.min(idx + 1, questions.length - 1));
    }
  }

  function handleOtherSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canDecide || submitting || !activeQuestion) return;
    const trimmed = otherText.trim();
    if (isCheckbox) {
      const nextList = trimmed ? [...selectedIds, trimmed] : selectedIds;
      if (nextList.length === 0) return;
      const nextAnswers: AnswerMap = {
        ...answers,
        [activeQuestion.id]: nextList,
      };
      setAnswers(nextAnswers);
      setOtherText("");
      if (isFinalStep) {
        void commitAnswers(nextAnswers);
      } else {
        setStepIndex((idx) => Math.min(idx + 1, questions.length - 1));
      }
      return;
    }
    if (!trimmed) return;
    const nextAnswers: AnswerMap = {
      ...answers,
      [activeQuestion.id]: trimmed,
    };
    setAnswers(nextAnswers);
    setOtherText("");
    if (isFinalStep) {
      void commitAnswers(nextAnswers);
    } else {
      setStepIndex((idx) => Math.min(idx + 1, questions.length - 1));
    }
  }

  return (
    <div
      className="rounded-[10px] border border-border bg-app-surface-soft/55 p-2.5"
      data-testid={`sidebar-decision-${decision.decision_id}`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <p className="text-[13px] leading-[19px] font-semibold text-foreground">
          {activeQuestion.prompt}
        </p>
        {questions.length > 1 ? (
          <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {stepIndex + 1} / {questions.length}
          </span>
        ) : null}
      </div>

      {submitted ? (
        <p
          className="flex items-center gap-1.5 py-1 text-xs font-medium text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={13} />
          <span>{t(m.decisionAnswered)}</span>
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            {options.map((option, index) => {
              const isFirst = index === 0;
              const isSelected = isCheckbox
                ? selectedIds.includes(option.id)
                : currentValue === option.id;
              return (
                <button
                  aria-pressed={isCheckbox ? isSelected : undefined}
                  className={cn(
                    "flex min-h-[34px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] leading-[19px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                    isFirst && !isCheckbox
                      ? "bg-app-surface shadow-outline hover:bg-app-hover"
                      : isSelected
                        ? "bg-app-selected"
                        : "hover:bg-app-hover",
                  )}
                  disabled={!canDecide || submitting}
                  key={option.id}
                  onClick={() => handleOptionClick(option.id)}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded border border-border bg-background px-1 text-[10px] font-medium tabular-nums text-muted-foreground"
                  >
                    {index + 1}
                  </span>
                  {isCheckbox ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border",
                        isSelected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-muted-foreground/50 bg-background",
                      )}
                    >
                      {isSelected ? <Icon icon={Tick02Icon} size={10} /> : null}
                    </span>
                  ) : null}
                  <span className="min-w-0 flex-1 break-words text-foreground">
                    {option.label}
                  </span>
                  {isFirst && !isCheckbox ? (
                    <span
                      className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-muted-foreground"
                      title={t(m.decisionSuggested)}
                    >
                      <Icon icon={SparklesIcon} size={12} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          {canDecide ? (
            <form
              className="mt-1.5 flex items-center gap-1.5"
              onSubmit={handleOtherSubmit}
            >
              <input
                aria-label={t(m.decisionOtherPlaceholder)}
                className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                disabled={submitting}
                onChange={(event) => setOtherText(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposition(event)) return;
                }}
                placeholder={t(m.decisionOtherPlaceholder)}
                type="text"
                value={otherText}
              />
              <button
                className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
                data-voice-risk="never"
                disabled={
                  submitting ||
                  (!otherText.trim() &&
                    (!isCheckbox || selectedIds.length === 0))
                }
                type="submit"
              >
                {submitting ? t(m.decisionSending) : t(m.decisionSend)}
              </button>
            </form>
          ) : null}
        </>
      )}

      {error ? (
        <p className="mt-1.5 text-xs text-[var(--app-danger)]" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
