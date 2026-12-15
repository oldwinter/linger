import { afterEach, describe, expect, it } from "vitest";

import type {
  TeamHubMessage,
  TeamHubMessageCard,
} from "@/features/teamhub/teamhub-types";
import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { agentOpeningMessages as opening } from "../cards/agent-opening.messages";
import {
  consecutiveAnswerReceiptGroups,
  extractStructuredDecisionAnswerReceipt,
  parseAnsweredReceipt,
  splitOptionPrefix,
} from "./decision-answer-receipt";

// Encoded CJK fixtures so this test file complies with linger/english-only.
const ZH_YOU_ANSWERED = "\u4f60\u56de\u7b54\u4e86"; // ni hui da le
const ZH_ANSWERED = "\u56de\u7b54\u4e86"; // hui da le
const L_QUOTE = "\u201c";
const R_QUOTE = "\u201d";
const L_CORNER = "\u300c";
const R_CORNER = "\u300d";
const FW_COLON = "\uFF1A";
const ZH_COMMA = "\u3001";
const ZH_QUESTION_SHORT = "\u5468\u672b\u60f3\u505a\u4ec0\u4e48\uFF1F";
const ZH_ANSWER_SHORT = "\u53bb\u6563\u6b65";
const ZH_PROSE_WITH_DUNHAO =
  "\u4f18\u5148\u4fdd\u8bc1\u6027\u80fd\u3001\u5b89\u5168\u3001\u7a33\u5b9a\u6027\u4e0e\u53ef\u7ef4\u62a4\u6027";
const ZH_SINGLE_PREFIX_PROSE =
  "\u65b9\u6848\uFF1A\u517c\u987e\u6027\u80fd\u3001\u5b89\u5168\u3001\u7a33\u5b9a\u4e09\u9879";
const ZH_MULTI_1 =
  "B1\uFF08P0\uFF09\uFF1A\u6e05\u7406 4 \u7bc7\u91cd\u590d\u7a3f";
const ZH_MULTI_2 = "B2\uFF08P1\uFF09\uFF1A\u5408\u5e76\u6807\u7b7e\u4f53\u7cfb";
const ZH_MULTI_3 = "B3\uFF08P2\uFF09\uFF1A\u8865\u5145\u5f52\u6863\u7d22\u5f15";
const ZH_MULTI_WITH_INNER_DUNHAO =
  "B1\uFF08P0\uFF09\uFF1A\u6e05\u7406\u6027\u80fd\u3001\u5b89\u5168\u4e24\u7bc7\u65e7\u7a3f";

const HUMAN_ME = {
  display_name: "Jenny",
  id: "actor-me",
  kind: "human" as const,
  tenant_id: "tenant-1",
};

const HUMAN_OTHER = {
  display_name: "Mallory",
  id: "actor-mallory",
  kind: "human" as const,
  tenant_id: "tenant-1",
};

const AGENT = {
  display_name: "Codex",
  id: "actor-codex",
  kind: "agent" as const,
  tenant_id: "tenant-1",
};

function makeQuestionMessage(
  id: string,
  createdAt: string,
  overrides: {
    answers?: Record<string, string | string[]>;
    comment?: string;
    decidedAt?: string;
    decidedBy?: typeof HUMAN_ME | typeof HUMAN_OTHER;
    questions?: NonNullable<TeamHubMessageCard["question"]>["questions"];
    status?: TeamHubMessageCard["status"];
  } = {},
): TeamHubMessage {
  const questions = overrides.questions ?? [
    {
      id: "q1",
      input: "radio" as const,
      options: [
        { id: "opt_a", label: "Ship now" },
        { id: "opt_b", label: "Wait for review" },
      ],
      prompt: "Ready to ship?",
    },
  ];
  const decider = overrides.decidedBy ?? HUMAN_ME;
  return {
    attachments: [],
    author: AGENT,
    card: {
      answer:
        (overrides.status ?? "answered") === "answered"
          ? {
              answers: overrides.answers ?? { q1: "opt_a" },
              comment: overrides.comment,
              decision: "submit",
            }
          : undefined,
      card_type: "personal_notice",
      decided_at: overrides.decidedAt ?? createdAt,
      decided_by:
        (overrides.status ?? "answered") === "answered"
          ? {
              display_name: decider.display_name,
              id: decider.id,
              kind: "human",
            }
          : undefined,
      decision_id: `decision-${id}`,
      decision_owner: {
        display_name: decider.display_name,
        id: decider.id,
        kind: "human",
      },
      intent: "decision_requested",
      kind: "question",
      question: { questions },
      requester: {
        display_name: AGENT.display_name,
        id: AGENT.id,
        kind: "agent",
      },
      status: overrides.status ?? "answered",
      title: "Question",
      version: 2,
    },
    created_at: createdAt,
    id,
    message_kind: "conversation",
    raw_message: "",
    room_id: "room-1",
    segments: [],
    tenant_id: "tenant-1",
  };
}

function makePlainMessage(
  id: string,
  createdAt: string,
  rawMessage: string,
  kind: TeamHubMessage["message_kind"] = "conversation",
): TeamHubMessage {
  return {
    attachments: [],
    author: HUMAN_ME,
    created_at: createdAt,
    id,
    message_kind: kind,
    raw_message: rawMessage,
    room_id: "room-1",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
  };
}

describe("splitOptionPrefix", () => {
  it("splits short Chinese and English prefixes with full-width or ASCII colons", () => {
    expect(splitOptionPrefix(ZH_MULTI_1)).toEqual({
      detail: "\u6e05\u7406 4 \u7bc7\u91cd\u590d\u7a3f",
      prefix: "B1\uFF08P0\uFF09",
      raw: ZH_MULTI_1,
      separator: FW_COLON,
    });
    expect(splitOptionPrefix("Option A: Run full verification")).toEqual({
      detail: "Run full verification",
      prefix: "Option A",
      raw: "Option A: Run full verification",
      separator: ": ",
    });
  });

  it("does not split URLs, timestamps, or long prose clauses", () => {
    expect(splitOptionPrefix("https://example.com/docs")).toEqual({
      raw: "https://example.com/docs",
    });
    expect(splitOptionPrefix("10:30 standup meeting")).toEqual({
      raw: "10:30 standup meeting",
    });
    expect(
      splitOptionPrefix(
        "This prefix is way too long to be a compact badge label: explanation",
      ),
    ).toEqual({
      raw: "This prefix is way too long to be a compact badge label: explanation",
    });
    expect(splitOptionPrefix("First, second: detail")).toEqual({
      raw: "First, second: detail",
    });
  });
});

describe("parseAnsweredReceipt", () => {
  it("parses Chinese single-choice template with curly quotes and full-width colon", () => {
    const input = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_ANSWER_SHORT}${R_QUOTE}`;
    expect(parseAnsweredReceipt(input)).toEqual({
      answerText: ZH_ANSWER_SHORT,
      answers: [{ raw: ZH_ANSWER_SHORT }],
      isMultiSelect: false,
      isOwn: true,
      question: ZH_QUESTION_SHORT,
      responderName: undefined,
    });
  });

  it("parses English 'with' template and colon template", () => {
    const withInput = `You answered ${L_QUOTE}Which day?${R_QUOTE} with ${L_QUOTE}Saturday${R_QUOTE}`;
    expect(parseAnsweredReceipt(withInput)).toEqual({
      answerText: "Saturday",
      answers: [{ raw: "Saturday" }],
      isMultiSelect: false,
      isOwn: true,
      question: "Which day?",
      responderName: undefined,
    });

    const colonInput = 'You answered "Deploy now?": "Yes, after CI passes"';
    expect(parseAnsweredReceipt(colonInput)).toEqual({
      answerText: "Yes, after CI passes",
      answers: [{ raw: "Yes, after CI passes" }],
      isMultiSelect: false,
      isOwn: true,
      question: "Deploy now?",
      responderName: undefined,
    });
  });

  it("handles nested curly quotes, corner brackets, and nested straight quotes", () => {
    const nestedCurly = `${ZH_YOU_ANSWERED}${L_QUOTE}Pick ${L_QUOTE}Alpha${R_QUOTE} or ${L_QUOTE}Beta${R_QUOTE}?${R_QUOTE}${FW_COLON}${L_QUOTE}Keep ${L_QUOTE}Alpha${R_QUOTE}${R_QUOTE}`;
    expect(parseAnsweredReceipt(nestedCurly)).toMatchObject({
      answerText: `Keep ${L_QUOTE}Alpha${R_QUOTE}`,
      isMultiSelect: false,
      isOwn: true,
      question: `Pick ${L_QUOTE}Alpha${R_QUOTE} or ${L_QUOTE}Beta${R_QUOTE}?`,
    });

    const nestedCorner = `${ZH_YOU_ANSWERED}${L_CORNER}Keep ${L_CORNER}v2${R_CORNER}?${R_CORNER}${FW_COLON}${L_CORNER}Use ${L_CORNER}v2${R_CORNER}${R_CORNER}`;
    expect(parseAnsweredReceipt(nestedCorner)).toMatchObject({
      answerText: `Use ${L_CORNER}v2${R_CORNER}`,
      isOwn: true,
      question: `Keep ${L_CORNER}v2${R_CORNER}?`,
    });

    const nestedStraight =
      'You answered "Should we call it "v2"?" : "Yes, keep "v2" for now"';
    expect(parseAnsweredReceipt(nestedStraight)).toMatchObject({
      answerText: 'Yes, keep "v2" for now',
      isOwn: true,
      question: 'Should we call it "v2"?',
    });
  });

  it("preserves newlines and handles long questions cleanly", () => {
    const longQuestion = `Please confirm the rollout plan for ${"service-".repeat(25)}v2?`;
    const multiLineAnswer = "Step 1: backup database\nStep 2: deploy canary";
    const input = `You answered "${longQuestion}": "${multiLineAnswer}"`;
    const parsed = parseAnsweredReceipt(input);
    expect(parsed).not.toBeNull();
    expect(parsed!.question).toBe(longQuestion);
    expect(parsed!.answers).toEqual([{ raw: multiLineAnswer }]);
    expect(parsed!.isMultiSelect).toBe(false);
  });

  it("identifies another responder in Chinese and English", () => {
    const enOther = `Mallory answered ${L_QUOTE}Ship it?${R_QUOTE} with ${L_QUOTE}Yes${R_QUOTE}`;
    expect(parseAnsweredReceipt(enOther)).toMatchObject({
      isOwn: false,
      question: "Ship it?",
      responderName: "Mallory",
    });

    const zhOther = `Mallory ${ZH_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_ANSWER_SHORT}${R_QUOTE}`;
    expect(parseAnsweredReceipt(zhOther)).toMatchObject({
      isOwn: false,
      question: ZH_QUESTION_SHORT,
      responderName: "Mallory",
    });
  });

  it("splits unambiguous multi-choice prefixed lists while preserving inner separators", () => {
    const zhMulti = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_MULTI_1}${ZH_COMMA}${ZH_MULTI_2}${ZH_COMMA}${ZH_MULTI_3}${R_QUOTE}`;
    const parsedZh = parseAnsweredReceipt(zhMulti);
    expect(parsedZh?.isMultiSelect).toBe(true);
    expect(parsedZh?.answers).toHaveLength(3);
    expect(parsedZh?.answers[0]).toMatchObject({ prefix: "B1\uFF08P0\uFF09" });
    expect(parsedZh?.answers[2]).toMatchObject({ prefix: "B3\uFF08P2\uFF09" });

    const zhInnerSep = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_MULTI_WITH_INNER_DUNHAO}${ZH_COMMA}${ZH_MULTI_2}${R_QUOTE}`;
    const parsedInner = parseAnsweredReceipt(zhInnerSep);
    expect(parsedInner?.isMultiSelect).toBe(true);
    expect(parsedInner?.answers).toHaveLength(2);
    expect(parsedInner?.answers[0]?.raw).toBe(ZH_MULTI_WITH_INNER_DUNHAO);

    const enMulti =
      'You answered "Tasks to run?": "Option A: Fix latency, memory, and CPU, Option B: Add metrics, Option C: Update docs"';
    const parsedEn = parseAnsweredReceipt(enMulti);
    expect(parsedEn?.isMultiSelect).toBe(true);
    expect(parsedEn?.answers).toHaveLength(3);
    expect(parsedEn?.answers[0]).toEqual({
      detail: "Fix latency, memory, and CPU",
      prefix: "Option A",
      raw: "Option A: Fix latency, memory, and CPU",
      separator: ": ",
    });

    const codeList = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}B1${ZH_COMMA}B2${ZH_COMMA}B3${R_QUOTE}`;
    expect(parseAnsweredReceipt(codeList)).toMatchObject({
      answers: [{ raw: "B1" }, { raw: "B2" }, { raw: "B3" }],
      isMultiSelect: true,
    });
  });

  it("never false-splits ordinary Chinese or English prose containing commas or ideographic commas", () => {
    const zhProse = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_PROSE_WITH_DUNHAO}${R_QUOTE}`;
    expect(parseAnsweredReceipt(zhProse)).toMatchObject({
      answers: [{ raw: ZH_PROSE_WITH_DUNHAO }],
      isMultiSelect: false,
    });

    const zhOnePrefix = `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_SINGLE_PREFIX_PROSE}${R_QUOTE}`;
    expect(parseAnsweredReceipt(zhOnePrefix)).toMatchObject({
      answers: [{ raw: ZH_SINGLE_PREFIX_PROSE }],
      isMultiSelect: false,
    });

    const enProse =
      'You answered "Priorities?": "Keep logs, metrics, and traces clean"';
    expect(parseAnsweredReceipt(enProse)).toMatchObject({
      answers: [{ raw: "Keep logs, metrics, and traces clean" }],
      isMultiSelect: false,
    });

    const mixedUnprefixed =
      'You answered "Notes?": "Check perf first, Note: also verify memory"';
    expect(parseAnsweredReceipt(mixedUnprefixed)).toMatchObject({
      answers: [{ raw: "Check perf first, Note: also verify memory" }],
      isMultiSelect: false,
    });
  });

  it("returns null safely for non-matching or malformed strings", () => {
    expect(parseAnsweredReceipt("")).toBeNull();
    expect(parseAnsweredReceipt("Just a regular notice line.")).toBeNull();
    expect(parseAnsweredReceipt(`${ZH_YOU_ANSWERED}3 items`)).toBeNull();
    expect(
      parseAnsweredReceipt(
        `${ZH_YOU_ANSWERED}${L_QUOTE}${R_QUOTE}${FW_COLON}${L_QUOTE}Answer${R_QUOTE}`,
      ),
    ).toBeNull();
    expect(
      parseAnsweredReceipt(`You answered "Unclosed question: "Answer"`),
    ).toBeNull();
  });
});

describe("extractStructuredDecisionAnswerReceipt", () => {
  afterEach(() => resetLanguageForTest());

  it("extracts structured checkbox arrays and prefixes directly without relying on text parsing", () => {
    const msg = makeQuestionMessage("m-check", "2026-12-15T08:00:00Z", {
      answers: {
        q1: ["o1", "o2", "o3", "o4"],
      },
      comment: "Start with P0 first.",
      questions: [
        {
          id: "q1",
          input: "checkbox",
          options: [
            { id: "o1", label: "B1 (P0): Remove 4 duplicate drafts" },
            { id: "o2", label: "B2 (P1): Merge duplicate tags" },
            { id: "o3", label: "Plain option without colon" },
            { id: "o4", label: "Another plain choice" },
          ],
          prompt: "Which cleanup items should run?",
        },
      ],
    });
    const receipt = extractStructuredDecisionAnswerReceipt(
      msg.card!,
      msg,
      HUMAN_ME.id,
      getTranslation().t,
    );
    expect(receipt).not.toBeNull();
    expect(receipt!.isOwn).toBe(true);
    expect(receipt!.items).toHaveLength(1);
    expect(receipt!.items[0]!.isMultiSelect).toBe(true);
    expect(receipt!.items[0]!.answers).toHaveLength(4);
    expect(receipt!.items[0]!.answers[0]).toMatchObject({
      detail: "Remove 4 duplicate drafts",
      prefix: "B1 (P0)",
    });
    expect(receipt!.items[0]!.answers[2]).toEqual({
      raw: "Plain option without colon",
    });
    expect(receipt!.items[0]!.note).toBe("Start with P0 first.");
  });

  it("localizes blank Agent opening questions in zh-CN and returns null for non-answered cards", async () => {
    await setLanguage("zh-CN");
    const msg = makeQuestionMessage("m-open", "2026-12-15T08:00:00Z", {
      answers: { q1: "opening_review_code" },
      questions: [
        {
          id: "q1",
          input: "radio",
          options: [
            {
              id: "opening_review_code",
              label: opening.opening_review_code.source,
            },
            {
              id: "opening_research_topic",
              label: opening.opening_research_topic.source,
            },
            {
              id: "opening_draft_writing",
              label: opening.opening_draft_writing.source,
            },
          ],
          prompt: opening.question.source,
        },
      ],
    });
    msg.card!.title = opening.title.source;

    const receipt = extractStructuredDecisionAnswerReceipt(
      msg.card!,
      msg,
      HUMAN_ME.id,
      getTranslation().t,
    );
    expect(receipt?.items[0]?.question).toBe(zhCN.agentOpening.question);
    expect(receipt?.items[0]?.answers[0]?.raw).toBe(
      zhCN.agentOpening.opening_review_code,
    );

    const expired = makeQuestionMessage("m-exp", "2026-12-15T08:01:00Z", {
      status: "expired",
    });
    expect(
      extractStructuredDecisionAnswerReceipt(
        expired.card!,
        expired,
        HUMAN_ME.id,
        getTranslation().t,
      ),
    ).toBeNull();
  });
});

describe("consecutiveAnswerReceiptGroups", () => {
  it("merges adjacent answered receipts from the same responder and respects breaks", () => {
    const t = getTranslation().t;
    const m1 = makeQuestionMessage("m1", "2026-12-15T08:00:00Z", {
      answers: { q1: "opt_a" },
    });
    const m2 = makeQuestionMessage("m2", "2026-12-15T08:00:40Z", {
      answers: { q1: "opt_b" },
    });
    const m3 = makeQuestionMessage("m3", "2026-12-15T08:01:10Z", {
      answers: { q1: "opt_a" },
    });

    // Single receipt stays unmerged (flows through MessageRow).
    expect(
      consecutiveAnswerReceiptGroups([m1], { currentActorId: HUMAN_ME.id, t }),
    ).toEqual([]);

    // 3 adjacent own receipts merge into one run.
    const runs = consecutiveAnswerReceiptGroups([m1, m2, m3], {
      currentActorId: HUMAN_ME.id,
      t,
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ end: 2, start: 0 });
    expect(runs[0]!.receipt.messageIds).toEqual(["m1", "m2", "m3"]);
    expect(runs[0]!.receipt.items).toHaveLength(3);

    // Intervening ordinary message breaks the run.
    const chat = makePlainMessage("c1", "2026-12-15T08:00:20Z", "Thanks!");
    expect(
      consecutiveAnswerReceiptGroups([m1, chat, m2], {
        currentActorId: HUMAN_ME.id,
        t,
      }),
    ).toEqual([]);

    // Unread boundary breaks the run.
    expect(
      consecutiveAnswerReceiptGroups([m1, m2], {
        breakBeforeIndex: 1,
        currentActorId: HUMAN_ME.id,
        t,
      }),
    ).toEqual([]);

    // Time gap >= 5 minutes breaks the run.
    const late = makeQuestionMessage("m-late", "2026-12-15T08:10:00Z");
    expect(
      consecutiveAnswerReceiptGroups([m1, late], {
        currentActorId: HUMAN_ME.id,
        t,
      }),
    ).toEqual([]);

    // Different responder breaks the run.
    const other = makeQuestionMessage("m-other", "2026-12-15T08:00:30Z", {
      decidedBy: HUMAN_OTHER,
    });
    expect(
      consecutiveAnswerReceiptGroups([m1, other], {
        currentActorId: HUMAN_ME.id,
        t,
      }),
    ).toEqual([]);
  });

  it("merges consecutive legacy plain-text room_notice answered receipts", () => {
    const t = getTranslation().t;
    const n1 = makePlainMessage(
      "n1",
      "2026-12-15T08:00:00Z",
      `${ZH_YOU_ANSWERED}${L_QUOTE}${ZH_QUESTION_SHORT}${R_QUOTE}${FW_COLON}${L_QUOTE}${ZH_ANSWER_SHORT}${R_QUOTE}`,
      "room_notice",
    );
    const n2 = makePlainMessage(
      "n2",
      "2026-12-15T08:00:15Z",
      'You answered "Deploy today?": "Yes"',
      "room_notice",
    );

    const runs = consecutiveAnswerReceiptGroups([n1, n2], {
      currentActorId: HUMAN_ME.id,
      t,
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.receipt.messageIds).toEqual(["n1", "n2"]);
    expect(runs[0]!.receipt.items).toHaveLength(2);
  });

  it("survives null/non-string JSONB answers, null options, and null questions without crashing (#1450)", () => {
    const t = getTranslation().t;
    const msg = makeQuestionMessage("m-null-jsonb", "2026-12-15T08:05:00Z", {
      answers: {
        q1: [null, 42, { unexpected: true }, "opt_ok"] as unknown as string[],
        q2: [null] as unknown as string[],
      },
      questions: [
        null as unknown as NonNullable<
          NonNullable<TeamHubMessage["card"]>["question"]
        >["questions"][number],
        {
          id: "q1",
          input: "checkbox",
          options: [
            null as unknown as { id: string; label: string },
            { id: "opt_ok", label: null as unknown as string },
          ],
          prompt: "Choose actions",
        },
        {
          id: "q2",
          input: "radio",
          options: [],
          prompt: "Secondary question",
        },
      ],
    });

    const receipt = extractStructuredDecisionAnswerReceipt(
      msg.card!,
      msg,
      HUMAN_ME.id,
      t,
    );
    expect(receipt).not.toBeNull();
    expect(receipt!.items).toHaveLength(2);
    expect(receipt!.items[0]!.answers.map((a) => a.raw)).toEqual([
      "42",
      "opt_ok",
    ]);
    expect(receipt!.items[1]!.answers).toHaveLength(1);
  });
});
