import "@/app/room-chat-surface.css";
import { Tick02Icon } from "@hugeicons/core-free-icons";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import { AutoHeight } from "@/components/ui/auto-height";

import {
  displayAgentOpeningQuestion,
  openingSubmissionAnswers,
} from "./agent-opening";
import { CardBox, CardHeading } from "./card-shell";
import { cardsMessages } from "./cards.messages";

import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "./room-message-card-contract";

type InteractionQuestion = NonNullable<
  DecisionMessageCard["question"]
>["questions"][number];
type AnswerMap = Record<string, string | string[]>;

/**
 * A question card for its decision owner: the question as the card's bold
 * heading and its options as rows, one question at a time, with an "Other…"
 * row for an answer of their own and an explicit Send/Next confirmation bar.
 * An open question is asked in a message instead. Once settled, the chat shows
 * the answers as system lines and the card is gone.
 */
export function QuestionDecision({
  card,
  currentActorId,
  messageId,
  onDecision,
}: {
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
}) {
  const { language, t } = useTranslation();
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [answers, setAnswers] = useState<AnswerMap>({});
  const [stepIndex, setStepIndex] = useState(0);
  // Fade a step in only once the card has moved, not when it first shows.
  const [stepped, setStepped] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const pending = card.status === "pending";
  const canDecide = pending && currentActorId === card.decision_owner.id;
  const questions: InteractionQuestion[] = card.question?.questions ?? [];
  const question = questions[stepIndex];
  const activeQuestion =
    question && displayAgentOpeningQuestion(card, question, t);
  const isFinalStep = stepIndex >= questions.length - 1;

  async function submit(nextAnswers: AnswerMap = answers) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setDecisionError(null);
    setSubmitted(false);
    setSubmitting(true);
    try {
      await onDecision({
        answers: openingSubmissionAnswers(card, nextAnswers, language, t),
        decision: "submit",
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
      });
      setSubmitted(true);
    } catch (error) {
      setDecisionError(
        error instanceof Error
          ? error.message
          : translate(cardsMessages.cardDecisionFailed),
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  function selectRadio(question: InteractionQuestion, optionId: string) {
    if (submittingRef.current) return;
    setSubmitted(false);
    setAnswers({ ...answers, [question.id]: optionId });
  }

  function goToStep(next: number) {
    setStepped(true);
    setStepIndex(Math.max(0, Math.min(next, questions.length - 1)));
  }

  function toggleCheckbox(question: InteractionQuestion, optionId: string) {
    setSubmitted(false);
    const current = Array.isArray(answers[question.id])
      ? (answers[question.id] as string[])
      : [];
    setAnswers({
      ...answers,
      [question.id]: current.includes(optionId)
        ? current.filter((value) => value !== optionId)
        : [...current, optionId],
    });
  }

  // A written answer replaces a radio choice and joins checkbox choices.
  function writeAnswer(question: InteractionQuestion, text: string) {
    setSubmitted(false);
    if (question.input !== "checkbox") {
      setAnswers({ ...answers, [question.id]: text });
      return;
    }
    const current = answers[question.id];
    const chosen = (Array.isArray(current) ? current : []).filter((item) =>
      isOptionId(question, item),
    );
    setAnswers({
      ...answers,
      [question.id]: text.trim() ? [...chosen, text] : chosen,
    });
  }

  if (!pending || !activeQuestion) return null;
  const value = answers[activeQuestion.id];
  const checkbox = activeQuestion.input === "checkbox";
  const answered = hasAnswer(activeQuestion, value);

  function advanceOrSubmit() {
    if (submittingRef.current || !answered) return;
    if (isFinalStep) {
      void submit();
      return;
    }
    goToStep(stepIndex + 1);
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    advanceOrSubmit();
  }

  return (
    <CardBox label={t(cardsMessages.labelHumanInteraction)}>
      <form onSubmit={handleFormSubmit}>
        <AutoHeight>
          <div className={stepped ? "card-step-in" : undefined} key={stepIndex}>
            <CardHeading>{activeQuestion.prompt}</CardHeading>
            <div className="flex flex-col">
              {(activeQuestion.options ?? []).map((option) => (
                <ChoiceRow
                  disabled={submitting || !canDecide}
                  highlight={!checkbox}
                  key={option.id}
                  onConfirmKeyDown={
                    canDecide && !checkbox ? advanceOrSubmit : undefined
                  }
                  onSelect={
                    canDecide
                      ? () =>
                          checkbox
                            ? toggleCheckbox(activeQuestion, option.id)
                            : selectRadio(activeQuestion, option.id)
                      : undefined
                  }
                  selected={
                    Array.isArray(value)
                      ? value.includes(option.id)
                      : value === option.id
                  }
                >
                  {option.label}
                </ChoiceRow>
              ))}
              {canDecide ? (
                <OtherRow
                  disabled={submitting}
                  key={activeQuestion.id}
                  onSubmit={advanceOrSubmit}
                  onWrite={(text) => writeAnswer(activeQuestion, text)}
                  question={activeQuestion}
                  value={writtenAnswer(activeQuestion, value)}
                />
              ) : null}
            </div>
          </div>
          {canDecide ? (
            <div className="flex items-center justify-between gap-2 pt-2 pb-1.5">
              <div className="flex items-center gap-1.5 text-xs text-app-muted">
                {questions.length > 1 ? (
                  <span className="tabular-nums">
                    {stepIndex + 1} / {questions.length}
                  </span>
                ) : null}
                {checkbox ? <span>{t(cardsMessages.chooseAny)}</span> : null}
              </div>
              <div className="flex items-center gap-2">
                {stepIndex > 0 ? (
                  <Button
                    disabled={submitting}
                    onClick={() => goToStep(stepIndex - 1)}
                    size="large"
                    tone="ghost"
                    type="button"
                  >
                    {t(commonMessages.back)}
                  </Button>
                ) : null}
                <Button
                  data-voice-risk={isFinalStep ? "never" : undefined}
                  disabled={submitting || !answered}
                  loading={submitting}
                  size="large"
                  tone="primary"
                  type="submit"
                >
                  {t(isFinalStep ? cardsMessages.send : cardsMessages.next)}
                </Button>
              </div>
            </div>
          ) : null}
          {submitted ? (
            <p className="pb-1.5 text-xs text-app-success" role="status">
              {t(cardsMessages.answerSent)}
            </p>
          ) : null}
          {decisionError ? (
            <p className="pb-1.5 text-xs text-app-danger" role="alert">
              {decisionError}
            </p>
          ) : null}
        </AutoHeight>
      </form>
    </CardBox>
  );
}

/**
 * The "Other…" row: a muted row that becomes a field for the Human's own
 * answer once clicked, in place of a radio choice or beside checkbox picks.
 */
function OtherRow({
  disabled,
  onSubmit,
  onWrite,
  question,
  value,
}: {
  disabled?: boolean;
  onSubmit?: () => void;
  onWrite: (text: string) => void;
  question: InteractionQuestion;
  value: string;
}) {
  const t = useT();
  const [writing, setWriting] = useState(value !== "");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (writing) field.current?.focus();
  }, [writing]);
  if (!writing) {
    return (
      <button
        className="question-choice question-choice-other"
        disabled={disabled}
        onClick={() => setWriting(true)}
        type="button"
      >
        {t(cardsMessages.other)}
      </button>
    );
  }
  return (
    <label className="question-choice question-choice-writing">
      <input
        aria-label={t(cardsMessages.ownAnswerTo, {
          question: question.prompt,
        })}
        className="min-w-0 flex-1 bg-transparent text-sm text-app-ink outline-none placeholder:text-app-placeholder"
        disabled={disabled}
        maxLength={question.input === "checkbox" ? 200 : 10000}
        onChange={(event) => onWrite(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.nativeEvent.isComposing &&
            !disabled
          ) {
            event.preventDefault();
            onSubmit?.();
          }
        }}
        placeholder={t(cardsMessages.ownAnswer)}
        ref={field}
        value={value}
      />
    </label>
  );
}

function isOptionId(question: InteractionQuestion, value: string) {
  return (question.options ?? []).some((option) => option.id === value);
}

/** The part of an answer that names no option: the Human's own words. */
function writtenAnswer(
  question: InteractionQuestion,
  value: string | string[] | undefined,
) {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.find((item) => !isOptionId(question, item)) ?? "";
}

/**
 * An option is a full-width row that tints under the pointer; a check marks
 * the chosen row, and pressing Enter on an already-selected single choice
 * confirms it without firing on an accidental click.
 */
function ChoiceRow({
  children,
  disabled,
  highlight = false,
  onConfirmKeyDown,
  onSelect,
  selected,
}: {
  children: string;
  disabled?: boolean;
  /** Adds a subtle selection surface for single-choice radio picks. */
  highlight?: boolean;
  onConfirmKeyDown?: () => void;
  onSelect?: () => void;
  selected: boolean;
}) {
  const className = `question-choice ${selected ? "question-choice-selected" : ""} ${
    selected && highlight ? "bg-app-selected/60" : ""
  }`;
  const content = (
    <>
      <span className="min-w-0">{children}</span>
      {selected ? (
        <Icon className="question-choice-check" icon={Tick02Icon} size={16} />
      ) : null}
    </>
  );
  if (!onSelect) {
    return (
      <div className={`${className} question-choice-readonly`}>{content}</div>
    );
  }
  return (
    <button
      aria-pressed={selected}
      className={className}
      disabled={disabled}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          !event.nativeEvent.isComposing &&
          !disabled &&
          selected &&
          onConfirmKeyDown
        ) {
          event.preventDefault();
          onConfirmKeyDown();
        }
      }}
      type="button"
    >
      {content}
    </button>
  );
}

function hasAnswer(
  question: InteractionQuestion,
  value: string | string[] | undefined,
) {
  return question.input === "checkbox"
    ? Array.isArray(value) && value.length > 0
    : typeof value === "string" && value.trim() !== "";
}
