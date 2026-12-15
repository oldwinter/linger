import type {
  TeamHubMessage,
  TeamHubMessageCard,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import { displayAgentOpeningQuestion } from "../cards/agent-opening";
import { knownRoomMessageCard } from "../cards/room-message-card";
import { decisionAnswerReceiptMessages } from "./decision-answer-receipt.messages";
import { messageStartsConversation } from "./message-grouping";

/** Maximum time gap between consecutive answered receipts that merge into one card. */
export const ANSWER_RECEIPT_MERGE_MAX_GAP_MS = 5 * 60 * 1000;

/** Multi-select answers above this count collapse behind an expand toggle. */
export const ANSWER_RECEIPT_COLLAPSE_THRESHOLD = 3;

const MAX_PREFIX_LENGTH = 28;
const MAX_ACTOR_NAME_LENGTH = 60;

// CJK punctuation & wording encoded as \uXXXX escapes to keep source English-only.
const ZH_SELF = "\u4f60"; // ni (You)
const ZH_ANSWERED_VERB = "\u56de\u7b54\u4e86"; // hui da le (answered)
const ZH_LIST_SEP = "\u3001"; // ideographic comma
const FULLWIDTH_COLON = "\uFF1A";
const LEFT_DOUBLE_QUOTE = "\u201c";
const RIGHT_DOUBLE_QUOTE = "\u201d";
const LEFT_CORNER_BRACKET = "\u300c";
const RIGHT_CORNER_BRACKET = "\u300d";

const URL_SCHEME_RE = /^(?:https?|ftp|mailto|file|tel|ssh|ws|wss)$/iu;
const PREFIX_DISALLOWED_CHARS_RE =
  /[\n\r.,!?;:\u3001\u3002\uFF0C\uFF01\uFF1F\uFF1B]/u;
const COMPACT_OPTION_CODE_RE =
  /^[A-Z]\d{1,2}(?:\s*[(\uFF08][^)\uFF09]{1,12}[)\uFF09])?$/u;

const ZH_PREFIX_RE = new RegExp(
  `^(?:(${ZH_SELF})|([^\\n\\r"${LEFT_DOUBLE_QUOTE}${RIGHT_DOUBLE_QUOTE}${LEFT_CORNER_BRACKET}${RIGHT_CORNER_BRACKET}:${FULLWIDTH_COLON}]{1,${MAX_ACTOR_NAME_LENGTH}}?)\\s*)${ZH_ANSWERED_VERB}\\s*(["${LEFT_DOUBLE_QUOTE}${LEFT_CORNER_BRACKET}])`,
  "u",
);
const EN_PREFIX_RE = new RegExp(
  `^(?:(You)|([^\\n\\r"${LEFT_DOUBLE_QUOTE}${RIGHT_DOUBLE_QUOTE}:.,!?]{1,${MAX_ACTOR_NAME_LENGTH}}?))\\s+answered\\s+(["${LEFT_DOUBLE_QUOTE}])`,
  "u",
);

const ZH_MID_SEP_RE = new RegExp(
  `^\\s*[:${FULLWIDTH_COLON}]\\s*(["${LEFT_DOUBLE_QUOTE}${LEFT_CORNER_BRACKET}])`,
  "u",
);
const EN_MID_SEP_RE = new RegExp(
  `^(?:\\s+with\\s+|\\s*[:${FULLWIDTH_COLON}]\\s*)(["${LEFT_DOUBLE_QUOTE}])`,
  "u",
);

export interface AnswerReceiptOption {
  /** Full option or answer copy. */
  readonly raw: string;
  /** Short leading identifier when matching "Prefix: detail" (e.g. "B1 (P0)" or "Option A"). */
  readonly prefix?: string;
  /** Separator preserved between `prefix` and `detail`. */
  readonly separator?: string;
  /** Remainder after the prefix and colon separator. */
  readonly detail?: string;
}

export interface DecisionAnswerReceiptItem {
  readonly key: string;
  readonly question: string;
  readonly answers: readonly AnswerReceiptOption[];
  readonly isMultiSelect: boolean;
  readonly note?: string;
}

export interface DecisionAnswerReceiptData {
  readonly messageIds: readonly string[];
  readonly items: readonly DecisionAnswerReceiptItem[];
  readonly isOwn: boolean;
  readonly responderName?: string;
  readonly timestamp?: string;
}

export interface ParsedAnsweredReceipt {
  readonly question: string;
  readonly answerText: string;
  readonly answers: readonly AnswerReceiptOption[];
  readonly isMultiSelect: boolean;
  readonly isOwn: boolean;
  readonly responderName?: string;
}

export interface AnswerReceiptRun {
  readonly start: number;
  readonly end: number;
  readonly receipt: DecisionAnswerReceiptData;
}

export interface ConsecutiveAnswerReceiptOptions {
  /** Never merge across this index (for example, an unread divider). */
  readonly breakBeforeIndex?: number;
  readonly currentActorId?: string;
  /** Indices already claimed by another timeline group. */
  readonly excludedIndices?: ReadonlySet<number>;
  readonly t: Translate;
}

function matchingCloseQuote(open: string): string {
  if (open === LEFT_DOUBLE_QUOTE) return RIGHT_DOUBLE_QUOTE;
  if (open === LEFT_CORNER_BRACKET) return RIGHT_CORNER_BRACKET;
  return open;
}

function isValidAsciiColonBoundary(raw: string, colonIndex: number): boolean {
  const after = raw.slice(colonIndex + 1);
  if (after.startsWith("//")) return false;
  if (after.length === 0) return false;
  if (/^\s/u.test(after)) return true;
  // Avoid splitting clock times like "10:30" or ratios like "16:9".
  const prevChar = colonIndex > 0 ? raw[colonIndex - 1]! : "";
  if (/\d/u.test(prevChar) && /\d/u.test(after[0]!)) return false;
  return true;
}

/**
 * Splits a multi-select option of the shape "<ShortPrefix>: <detail>" or
 * "<ShortPrefix><fullwidth-colon><detail>" so the UI can emphasize the prefix
 * and soften the description. Rejects URLs, timestamps, and long prose clauses.
 */
export function splitOptionPrefix(input: string): AnswerReceiptOption {
  const raw = input.trim();
  if (!raw) return { raw: "" };

  let sepIndex = -1;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === FULLWIDTH_COLON) {
      sepIndex = i;
      break;
    }
    if (ch === ":" && isValidAsciiColonBoundary(raw, i)) {
      sepIndex = i;
      break;
    }
  }

  if (sepIndex <= 0) return { raw };

  const prefix = raw.slice(0, sepIndex).trim();
  const detail = raw.slice(sepIndex + 1).trim();
  if (
    !prefix ||
    !detail ||
    prefix.length > MAX_PREFIX_LENGTH ||
    PREFIX_DISALLOWED_CHARS_RE.test(prefix) ||
    URL_SCHEME_RE.test(prefix)
  ) {
    return { raw };
  }
  if (raw[sepIndex] === ":" && /^\d+$/u.test(prefix) && /^\d/u.test(detail)) {
    return { raw };
  }

  return {
    detail,
    prefix,
    raw,
    separator: raw[sepIndex] === FULLWIDTH_COLON ? FULLWIDTH_COLON : ": ",
  };
}

function splitPrefixedSegments(
  answer: string,
  delimiter: "zh" | "en",
): readonly AnswerReceiptOption[] | null {
  const splitIndices: number[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quoteDepth = 0;
  let inStraightQuote = false;

  for (let i = 0; i < answer.length; i += 1) {
    const ch = answer[i]!;
    if (ch === "(" || ch === "\uFF08") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" || ch === "\uFF09") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (ch === "[" || ch === "\u3010") {
      bracketDepth += 1;
      continue;
    }
    if (ch === "]" || ch === "\u3011") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (ch === LEFT_DOUBLE_QUOTE || ch === LEFT_CORNER_BRACKET) {
      quoteDepth += 1;
      continue;
    }
    if (ch === RIGHT_DOUBLE_QUOTE || ch === RIGHT_CORNER_BRACKET) {
      quoteDepth = Math.max(0, quoteDepth - 1);
      continue;
    }
    if (ch === '"') {
      inStraightQuote = !inStraightQuote;
      continue;
    }
    if (
      parenDepth > 0 ||
      bracketDepth > 0 ||
      quoteDepth > 0 ||
      inStraightQuote
    ) {
      continue;
    }

    if (delimiter === "zh" && ch === ZH_LIST_SEP) {
      const rest = answer.slice(i + 1).trimStart();
      if (splitOptionPrefix(rest).prefix) {
        splitIndices.push(i);
      }
    } else if (delimiter === "en" && ch === ",") {
      const nextChar = answer[i + 1];
      if (!nextChar || !/\s/u.test(nextChar)) continue;
      const rest = answer.slice(i + 1).trimStart();
      if (splitOptionPrefix(rest).prefix) {
        splitIndices.push(i);
      }
    }
  }

  if (splitIndices.length === 0) return null;

  const segments: AnswerReceiptOption[] = [];
  let cursor = 0;
  for (const idx of splitIndices) {
    const piece = answer.slice(cursor, idx).trim();
    const parsed = splitOptionPrefix(piece);
    if (!parsed.prefix) return null;
    segments.push(parsed);
    cursor = idx + 1;
  }
  const tail = answer.slice(cursor).trim();
  const parsedTail = splitOptionPrefix(tail);
  if (!parsedTail.prefix) return null;
  segments.push(parsedTail);

  return segments.length >= 2 ? segments : null;
}

function splitCompactCodeOptions(
  answer: string,
): readonly AnswerReceiptOption[] | null {
  if (/[\n\r]/u.test(answer)) return null;
  const parts = answer.includes(ZH_LIST_SEP)
    ? answer.split(ZH_LIST_SEP).map((part) => part.trim())
    : /,\s+/u.test(answer)
      ? answer.split(/,\s+/u).map((part) => part.trim())
      : [];
  if (parts.length < 2) return null;
  if (!parts.every((part) => COMPACT_OPTION_CODE_RE.test(part))) return null;
  return parts.map((raw) => ({ raw }));
}

/**
 * Splits a plain-text answer into checklist items ONLY when it hits an
 * unambiguous multi-option pattern (multiple "Prefix: detail" segments joined
 * by a list separator, or compact option codes like "B1, B2, B3"). Ordinary
 * Chinese or English prose containing commas or ideographic commas stays intact.
 */
export function splitPlainTextMultiChoice(answer: string): {
  readonly isMultiSelect: boolean;
  readonly options: readonly AnswerReceiptOption[];
} {
  const trimmed = answer.trim();
  if (!trimmed) {
    return { isMultiSelect: false, options: [] };
  }

  const zhPrefixed = splitPrefixedSegments(trimmed, "zh");
  if (zhPrefixed) {
    return { isMultiSelect: true, options: zhPrefixed };
  }

  const enPrefixed = splitPrefixedSegments(trimmed, "en");
  if (enPrefixed) {
    return { isMultiSelect: true, options: enPrefixed };
  }

  const codeOptions = splitCompactCodeOptions(trimmed);
  if (codeOptions) {
    return { isMultiSelect: true, options: codeOptions };
  }

  return { isMultiSelect: false, options: [{ raw: trimmed }] };
}

function hasBalancedAsymmetricQuotes(
  text: string,
  open: string,
  close: string,
): boolean {
  if (open === close) return true;
  let depth = 0;
  for (const ch of text) {
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function extractQuestionAndAnswer(
  trimmed: string,
  bodyStart: number,
  qOpen: string,
  midSepRe: RegExp,
): { readonly answerText: string; readonly question: string } | null {
  const qClose = matchingCloseQuote(qOpen);

  // Strategy 1: balanced depth scan for asymmetric quotes (handles arbitrary nested quotes).
  if (qOpen !== qClose) {
    let depth = 1;
    for (let i = bodyStart; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === qOpen) {
        depth += 1;
      } else if (ch === qClose) {
        depth -= 1;
        if (depth === 0) {
          const midMatch = midSepRe.exec(trimmed.slice(i + 1));
          if (midMatch) {
            const aOpen = midMatch[1]!;
            const aClose = matchingCloseQuote(aOpen);
            const aStart = i + 1 + midMatch[0].length;
            if (trimmed.endsWith(aClose) && aStart < trimmed.length - 1) {
              const question = trimmed.slice(bodyStart, i).trim();
              const answerText = trimmed.slice(aStart, -1).trim();
              if (
                question &&
                answerText &&
                hasBalancedAsymmetricQuotes(answerText, aOpen, aClose)
              ) {
                return { answerText, question };
              }
            }
          }
          break;
        }
      }
    }
  }

  // Strategy 2: scan every qClose + separator + aOpen candidate (handles straight quotes & unbalanced inner quotes).
  const candidates: Array<{
    readonly answerText: string;
    readonly balanced: boolean;
    readonly endsWithQuestionMark: boolean;
    readonly question: string;
  }> = [];

  for (let i = bodyStart; i < trimmed.length; i += 1) {
    if (trimmed[i] !== qClose) continue;
    const midMatch = midSepRe.exec(trimmed.slice(i + 1));
    if (!midMatch) continue;
    const aOpen = midMatch[1]!;
    const aClose = matchingCloseQuote(aOpen);
    const aStart = i + 1 + midMatch[0].length;
    if (!trimmed.endsWith(aClose) || aStart >= trimmed.length - 1) continue;
    const question = trimmed.slice(bodyStart, i).trim();
    const answerText = trimmed.slice(aStart, -1).trim();
    if (!question || !answerText) continue;
    candidates.push({
      answerText,
      balanced:
        hasBalancedAsymmetricQuotes(question, qOpen, qClose) &&
        hasBalancedAsymmetricQuotes(answerText, aOpen, aClose),
      endsWithQuestionMark: /[?\uFF1F]$/u.test(question),
      question,
    });
  }

  if (candidates.length === 0) return null;
  const preferred =
    candidates.find((c) => c.balanced && c.endsWithQuestionMark) ??
    candidates.find((c) => c.endsWithQuestionMark) ??
    candidates.find((c) => c.balanced) ??
    candidates[0]!;
  return {
    answerText: preferred.answerText,
    question: preferred.question,
  };
}

/**
 * Pure fallback parser for legacy/plain-text answered notice strings in both
 * Simplified Chinese and English templates, including nested quotes, full/half-width
 * colons, and multi-line answers. Returns `null` when the text does not match
 * so callers safely fall back without losing content.
 */
export function parseAnsweredReceipt(
  text: string,
): ParsedAnsweredReceipt | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const zhMatch = ZH_PREFIX_RE.exec(trimmed);
  if (zhMatch) {
    const isOwn = Boolean(zhMatch[1]);
    const responderName = isOwn ? undefined : zhMatch[2]?.trim();
    if (!isOwn && !responderName) return null;
    const extracted = extractQuestionAndAnswer(
      trimmed,
      zhMatch[0].length,
      zhMatch[3]!,
      ZH_MID_SEP_RE,
    );
    if (!extracted) return null;
    const split = splitPlainTextMultiChoice(extracted.answerText);
    if (split.options.length === 0) return null;
    return {
      answerText: extracted.answerText,
      answers: split.options,
      isMultiSelect: split.isMultiSelect,
      isOwn,
      question: extracted.question,
      responderName,
    };
  }

  const enMatch = EN_PREFIX_RE.exec(trimmed);
  if (enMatch) {
    const isOwn = Boolean(enMatch[1]);
    const responderName = isOwn ? undefined : enMatch[2]?.trim();
    if (!isOwn && !responderName) return null;
    const extracted = extractQuestionAndAnswer(
      trimmed,
      enMatch[0].length,
      enMatch[3]!,
      EN_MID_SEP_RE,
    );
    if (!extracted) return null;
    const split = splitPlainTextMultiChoice(extracted.answerText);
    if (split.options.length === 0) return null;
    return {
      answerText: extracted.answerText,
      answers: split.options,
      isMultiSelect: split.isMultiSelect,
      isOwn,
      question: extracted.question,
      responderName,
    };
  }

  return null;
}

/**
 * Builds structured receipt data from an answered Question Decision Card.
 * Returns `null` for non-question cards, pending/expired cards, or cards with
 * missing question metadata so callers cleanly fall back to `CardNoticeRows`.
 */
export function extractStructuredDecisionAnswerReceipt(
  card: TeamHubMessageCard,
  message: Pick<TeamHubMessage, "created_at" | "id">,
  viewerId: string | undefined,
  t: Translate,
): DecisionAnswerReceiptData | null {
  if (card.kind !== "question" || card.status !== "answered") return null;
  const storedQuestions = Array.isArray(card.question?.questions)
    ? card.question.questions.filter(
        (
          question,
        ): question is NonNullable<
          NonNullable<TeamHubMessageCard["question"]>["questions"][number]
        > => Boolean(question) && typeof question === "object",
      )
    : [];
  if (storedQuestions.length === 0) return null;

  const decider = card.decided_by;
  let isOwn: boolean;
  let responderName: string | undefined;
  if (decider) {
    isOwn = Boolean(viewerId && decider.id === viewerId);
    responderName = isOwn ? undefined : decider.display_name;
  } else {
    isOwn = Boolean(!viewerId || card.decision_owner?.id === viewerId);
    responderName = isOwn ? undefined : card.decision_owner?.display_name;
  }

  const rawAnswers = card.answer?.answers;
  const given: Record<string, unknown> =
    rawAnswers && typeof rawAnswers === "object" && !Array.isArray(rawAnswers)
      ? rawAnswers
      : {};
  const comment =
    typeof card.answer?.comment === "string"
      ? card.answer.comment.trim() || undefined
      : undefined;

  const items: DecisionAnswerReceiptItem[] = storedQuestions.map(
    (stored, index) => {
      const question = displayAgentOpeningQuestion(card, stored, t);
      const questionId = typeof question.id === "string" ? question.id : "";
      const safeOptions = Array.isArray(question.options)
        ? question.options.filter(
            (option): option is NonNullable<typeof question.options>[number] =>
              Boolean(option) && typeof option === "object",
          )
        : [];
      const rawValue = questionId ? given[questionId] : undefined;
      const normalizeChoice = (entry: unknown): string | null => {
        if (typeof entry === "string") return entry;
        if (typeof entry === "number" || typeof entry === "boolean") {
          return String(entry);
        }
        return null;
      };
      const rawChoices: string[] = Array.isArray(rawValue)
        ? rawValue
            .map(normalizeChoice)
            .filter((entry): entry is string => entry !== null)
        : (() => {
            const single = normalizeChoice(rawValue);
            return single && single.trim() ? [single] : [];
          })();
      const resolvedLabels = rawChoices
        .map((id) => {
          const matched = safeOptions.find((option) => option.id === id);
          return typeof matched?.label === "string" ? matched.label : id;
        })
        .filter((label): label is string => typeof label === "string")
        .map((label) => label.trim())
        .filter((label) => label.length > 0);

      const isMultiSelect =
        question.input === "checkbox" || resolvedLabels.length > 1;
      const answers: AnswerReceiptOption[] =
        resolvedLabels.length === 0
          ? [{ raw: t(decisionAnswerReceiptMessages.noAnswer) }]
          : isMultiSelect
            ? resolvedLabels.map((label) => splitOptionPrefix(label))
            : resolvedLabels.map((label) => ({ raw: label }));

      return {
        answers,
        isMultiSelect,
        key: `${message.id}:${questionId || index}`,
        note: index === storedQuestions.length - 1 ? comment : undefined,
        question: typeof question.prompt === "string" ? question.prompt : "",
      };
    },
  );

  return {
    isOwn,
    items,
    messageIds: [message.id],
    responderName,
    timestamp: card.decided_at ?? message.created_at,
  };
}

/**
 * Converts a legacy plain-text answered notice string into receipt data.
 */
export function parseAnsweredReceiptToData(
  rawText: string,
  message: Pick<TeamHubMessage, "created_at" | "id">,
): DecisionAnswerReceiptData | null {
  const parsed = parseAnsweredReceipt(rawText);
  if (!parsed) return null;
  return {
    isOwn: parsed.isOwn,
    items: [
      {
        answers: parsed.answers,
        isMultiSelect: parsed.isMultiSelect,
        key: `${message.id}:0`,
        question: parsed.question,
      },
    ],
    messageIds: [message.id],
    responderName: parsed.responderName,
    timestamp: message.created_at,
  };
}

/**
 * Extracts answer receipt data from a timeline message, preferring structured
 * `card` data and safely falling back to plain-text parsing for legacy
 * unstructured `room_notice` rows.
 */
export function extractMessageAnswerReceipt(
  message: TeamHubMessage,
  currentActorId: string | undefined,
  t: Translate,
): DecisionAnswerReceiptData | null {
  const card = knownRoomMessageCard(message.card);
  if (card) {
    return extractStructuredDecisionAnswerReceipt(
      card,
      message,
      currentActorId,
      t,
    );
  }
  if (
    message.message_kind === "room_notice" &&
    !message.notice &&
    typeof message.raw_message === "string"
  ) {
    return parseAnsweredReceiptToData(message.raw_message, message);
  }
  return null;
}

function receiptTimestampsClose(
  earlier: string | undefined,
  later: string | undefined,
): boolean {
  if (!earlier || !later) return true;
  const earlierMs = Date.parse(earlier);
  const laterMs = Date.parse(later);
  if (!Number.isFinite(earlierMs) || !Number.isFinite(laterMs)) return true;
  return Math.abs(laterMs - earlierMs) <= ANSWER_RECEIPT_MERGE_MAX_GAP_MS;
}

/**
 * Groups consecutive adjacent answered decision receipt messages (2+) from the
 * same responder within the same conversation window into a single merged card
 * run. Single-message receipts are omitted so they continue flowing through
 * `MessageRow` and its settlement transition.
 */
export function consecutiveAnswerReceiptGroups(
  messages: readonly TeamHubMessage[],
  options: ConsecutiveAnswerReceiptOptions,
): AnswerReceiptRun[] {
  const { breakBeforeIndex, currentActorId, excludedIndices, t } = options;
  const runs: AnswerReceiptRun[] = [];
  let index = 0;

  while (index < messages.length) {
    if (excludedIndices?.has(index)) {
      index += 1;
      continue;
    }
    const firstMessage = messages[index];
    if (!firstMessage) {
      index += 1;
      continue;
    }
    const firstReceipt = extractMessageAnswerReceipt(
      firstMessage,
      currentActorId,
      t,
    );
    if (!firstReceipt) {
      index += 1;
      continue;
    }

    let end = index;
    const mergedItems: DecisionAnswerReceiptItem[] = [...firstReceipt.items];
    const mergedMessageIds: string[] = [...firstReceipt.messageIds];
    let lastTimestamp = firstReceipt.timestamp;

    while (end + 1 < messages.length) {
      const nextIndex = end + 1;
      if (excludedIndices?.has(nextIndex)) break;
      if (breakBeforeIndex !== undefined && nextIndex === breakBeforeIndex) {
        break;
      }
      const currentMessage = messages[end];
      const nextMessage = messages[nextIndex];
      if (!currentMessage || !nextMessage) break;
      if (messageStartsConversation(nextMessage, currentMessage)) break;

      const nextReceipt = extractMessageAnswerReceipt(
        nextMessage,
        currentActorId,
        t,
      );
      if (!nextReceipt) break;
      if (
        nextReceipt.isOwn !== firstReceipt.isOwn ||
        nextReceipt.responderName !== firstReceipt.responderName
      ) {
        break;
      }
      if (!receiptTimestampsClose(lastTimestamp, nextReceipt.timestamp)) break;

      mergedItems.push(...nextReceipt.items);
      mergedMessageIds.push(...nextReceipt.messageIds);
      lastTimestamp = nextReceipt.timestamp ?? lastTimestamp;
      end = nextIndex;
    }

    if (end > index) {
      runs.push({
        end,
        receipt: {
          isOwn: firstReceipt.isOwn,
          items: mergedItems,
          messageIds: mergedMessageIds,
          responderName: firstReceipt.responderName,
          timestamp: lastTimestamp,
        },
        start: index,
      });
    }
    index = end + 1;
  }

  return runs;
}
