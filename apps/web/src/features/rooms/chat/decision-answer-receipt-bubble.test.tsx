import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubMessage,
  TeamHubMessageCard,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type { DecisionAnswerReceiptData } from "./decision-answer-receipt";
import { DecisionAnswerReceiptBubble } from "./decision-answer-receipt-bubble";
import { MessageTimeline } from "./message-timeline";
import { RoomNoticeRow } from "./room-notice-row";

const ZH_YOU_ANSWERED = "\u4f60\u56de\u7b54\u4e86";
const L_QUOTE = "\u201c";
const R_QUOTE = "\u201d";
const FW_COLON = "\uFF1A";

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
  prompt: string,
  answerLabel: string,
  status: TeamHubMessageCard["status"] = "answered",
): TeamHubMessage {
  return {
    attachments: [],
    author: AGENT,
    card: {
      answer:
        status === "answered"
          ? { answers: { q1: "o1" }, decision: "submit" }
          : undefined,
      card_type: "personal_notice",
      decided_at: createdAt,
      decided_by:
        status === "answered"
          ? {
              display_name: HUMAN_ME.display_name,
              id: HUMAN_ME.id,
              kind: "human",
            }
          : undefined,
      decision_id: `decision-${id}`,
      decision_owner: {
        display_name: HUMAN_ME.display_name,
        id: HUMAN_ME.id,
        kind: "human",
      },
      intent: "decision_requested",
      kind: "question",
      question: {
        questions: [
          {
            id: "q1",
            input: "radio",
            options: [{ id: "o1", label: answerLabel }],
            prompt,
          },
        ],
      },
      requester: {
        display_name: AGENT.display_name,
        id: AGENT.id,
        kind: "agent",
      },
      status,
      title: prompt,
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

function renderTimeline(messages: TeamHubMessage[]) {
  const queryClient = new QueryClient();
  return render(
    <MemoryRouter>
      <QueryClientProvider client={queryClient}>
        <MessageTimeline
          actorDisplayNames={{
            [AGENT.id]: AGENT.display_name,
            [HUMAN_ME.id]: HUMAN_ME.display_name,
          }}
          canLoadOlder={false}
          currentActorId={HUMAN_ME.id}
          documentMetadata={{}}
          documentTitles={{}}
          loadingOlder={false}
          messages={messages}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onOpenArtifact={vi.fn()}
          onOpenMessageFile={vi.fn().mockResolvedValue(undefined)}
          onOpenProfile={vi.fn()}
          onRetry={vi.fn()}
          pendingMessages={[]}
          presentations={{}}
          tenantId="tenant-1"
        />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("DecisionAnswerReceiptBubble", () => {
  afterEach(() => resetLanguageForTest());

  it("renders a right-aligned single-choice receipt with expandable question header and preserves newlines", async () => {
    const receipt: DecisionAnswerReceiptData = {
      isOwn: true,
      items: [
        {
          answers: [{ raw: "Line one\nLine two" }],
          isMultiSelect: false,
          key: "m1:q1",
          note: "Confirm before merge.",
          question:
            "A long decision question that should clamp to one line until the reader expands it",
        },
      ],
      messageIds: ["m1"],
    };

    const { container } = render(
      <DecisionAnswerReceiptBubble receipt={receipt} />,
    );
    const note = screen.getByRole("note");
    expect(note).toHaveAttribute("data-receipt-align", "own");
    expect(note).not.toHaveTextContent(/You answered/u);

    const headerButton = screen.getByRole("button", {
      name: /A long decision question/u,
    });
    expect(headerButton).toHaveAttribute("aria-expanded", "false");
    expect(headerButton).toHaveTextContent("Answered");
    expect(headerButton.querySelector(".line-clamp-1")).not.toBeNull();

    fireEvent.click(headerButton);
    expect(headerButton).toHaveAttribute("aria-expanded", "true");
    expect(headerButton.querySelector(".line-clamp-1")).toBeNull();

    const answerBody = container.querySelector("p.whitespace-pre-wrap");
    expect(answerBody).toHaveTextContent("Line one Line two");
    expect(answerBody?.textContent).toBe("Line one\nLine two");
    expect(note).toHaveTextContent("Note: Confirm before merge.");

    await act(() => setLanguage("zh-CN"));
    expect(headerButton).toHaveTextContent(zhCN.decisionAnswerReceipt.answered);
    expect(note).toHaveTextContent(zhCN.decisionAnswerReceipt.noteLabel);
  });

  it("collapses multi-select answers past 3 items, emphasizes option prefixes, and expands/collapses on click", async () => {
    const receipt: DecisionAnswerReceiptData = {
      isOwn: true,
      items: [
        {
          answers: [
            {
              detail: "Clean 4 duplicate drafts",
              prefix: "B1 (P0)",
              raw: "B1 (P0): Clean 4 duplicate drafts",
              separator: ": ",
            },
            {
              detail: "Merge redundant tags",
              prefix: "B2 (P1)",
              raw: "B2 (P1): Merge redundant tags",
              separator: ": ",
            },
            {
              detail: "Backfill archive index",
              prefix: "B3 (P2)",
              raw: "B3 (P2): Backfill archive index",
              separator: ": ",
            },
            { raw: "Verify external links" },
            { raw: "Publish weekly digest" },
          ],
          isMultiSelect: true,
          key: "m-multi:q1",
          question: "Which cleanup steps should we execute?",
        },
      ],
      messageIds: ["m-multi"],
    };

    render(<DecisionAnswerReceiptBubble receipt={receipt} />);
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("5 selected");

    const strong = within(note).getByText("B1 (P0)");
    expect(strong.tagName).toBe("STRONG");
    expect(within(note).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByText("Verify external links")).toBeNull();

    const toggle = screen.getByRole("button", { name: "Show 2 more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(toggle);
    expect(within(note).getAllByRole("listitem")).toHaveLength(5);
    expect(screen.getByText("Publish weekly digest")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    await act(() => setLanguage("zh-CN"));
    expect(note).toHaveTextContent(
      zhCN.decisionAnswerReceipt.selectedCount.replace("{count}", "5"),
    );
    expect(
      screen.getByRole("button", { name: zhCN.decisionAnswerReceipt.showLess }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: zhCN.decisionAnswerReceipt.showLess }),
    );
    expect(within(note).getAllByRole("listitem")).toHaveLength(3);
    expect(
      screen.getByRole("button", {
        name: zhCN.decisionAnswerReceipt.expandMore.replace("{count}", "2"),
      }),
    ).toBeVisible();
  });

  it("aligns another responder's receipt on the incoming side with responder attribution", () => {
    const receipt: DecisionAnswerReceiptData = {
      isOwn: false,
      items: [
        {
          answers: [{ raw: "Go hiking" }],
          isMultiSelect: false,
          key: "m-other:q1",
          question: "Weekend plan?",
        },
      ],
      messageIds: ["m-other"],
      responderName: HUMAN_OTHER.display_name,
    };

    render(<DecisionAnswerReceiptBubble receipt={receipt} />);
    const note = screen.getByRole("note");
    expect(note).toHaveAttribute("data-receipt-align", "other");
    expect(note).toHaveTextContent("Mallory");
    expect(note).toHaveTextContent("Go hiking");
  });
});

describe("DecisionAnswerReceiptBubble timeline integration", () => {
  afterEach(() => resetLanguageForTest());

  it("merges consecutive answered question cards in MessageTimeline into one hairline-divided receipt card", () => {
    const m1 = makeQuestionMessage(
      "m1",
      "2026-12-15T08:00:00Z",
      "Which target environment?",
      "Staging first",
    );
    const m2 = makeQuestionMessage(
      "m2",
      "2026-12-15T08:00:30Z",
      "Notify release channel?",
      "Yes, post summary",
    );

    const { container } = renderTimeline([m1, m2]);
    const receipts = container.querySelectorAll(
      '[data-message-kind="decision_answer_receipt"]',
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toHaveAttribute("data-receipt-merged", "true");
    expect(receipts[0]).toHaveAttribute("data-receipt-message-ids", "m1,m2");
    expect(
      receipts[0]!.querySelectorAll("[data-receipt-section]"),
    ).toHaveLength(2);
    expect(receipts[0]).toHaveTextContent("Which target environment?");
    expect(receipts[0]).toHaveTextContent("Staging first");
    expect(receipts[0]).toHaveTextContent("Notify release channel?");
    expect(receipts[0]).toHaveTextContent("Yes, post summary");
  });

  it("keeps answered question cards separated when another message sits between them", () => {
    const m1 = makeQuestionMessage(
      "m1",
      "2026-12-15T08:00:00Z",
      "First question?",
      "Answer one",
    );
    const middle: TeamHubMessage = {
      attachments: [],
      author: AGENT,
      created_at: "2026-12-15T08:00:15Z",
      id: "m-mid",
      message_kind: "conversation",
      raw_message: "Got it, one more thing.",
      room_id: "room-1",
      segments: [{ content: "Got it, one more thing.", type: "text" }],
      tenant_id: "tenant-1",
    };
    const m2 = makeQuestionMessage(
      "m2",
      "2026-12-15T08:00:30Z",
      "Second question?",
      "Answer two",
    );

    const { container } = renderTimeline([m1, middle, m2]);
    const receipts = container.querySelectorAll(
      '[data-message-kind="decision_answer_receipt"]',
    );
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).not.toHaveAttribute("data-receipt-merged");
    expect(receipts[1]).not.toHaveAttribute("data-receipt-merged");
  });

  it("keeps expired question cards as standard centered CardNoticeRows", async () => {
    const expired = makeQuestionMessage(
      "m-exp",
      "2026-12-15T08:00:00Z",
      "Pick a release slot",
      "Tonight",
      "expired",
    );
    const { container } = renderTimeline([expired]);
    expect(
      container.querySelector('[data-message-kind="decision_answer_receipt"]'),
    ).toBeNull();
    expect(await screen.findByRole("note")).toHaveTextContent(
      "No one answered",
    );
    expect(
      container.querySelector('[data-message-kind="card_notice"]'),
    ).toHaveTextContent("No one answered");
  });

  it("distinguishes a timeout with a blank title from answered and withdrawn questions past the deadline", async () => {
    const time = "2025-01-01T00:00:00Z";
    const answered = makeQuestionMessage("m-answer", time, "Where?", "Office");
    const timeout = makeQuestionMessage(
      "m-time",
      time,
      "When?",
      "Noon",
      "expired",
    );
    const withdrawn = makeQuestionMessage(
      "m-stop",
      time,
      "Who?",
      "Sam",
      "expired",
    );
    const { container } = renderTimeline([
      { ...answered, card: { ...answered.card!, expires_at: time } },
      { ...timeout, card: { ...timeout.card!, title: "" } },
      {
        ...withdrawn,
        card: { ...withdrawn.card!, outcome_code: "withdrawn_by_agent" },
      },
    ]);

    const notice = await screen.findByText("No one answered “When?” in time");
    expect(notice.closest('[role="note"]')).toHaveAttribute(
      "data-message-kind",
      "card_notice",
    );
    expect(screen.queryByRole("button", { name: /Expired When\?/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: /Withdrawn Who\?/ }),
    ).toBeVisible();
    const receipts = container.querySelectorAll(
      '[data-message-kind="decision_answer_receipt"]',
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toHaveTextContent("Office");
  });

  it("upgrades legacy plain-text answered room_notice rows and falls back safely for unrelated notices", () => {
    const answeredNotice: TeamHubMessage = {
      attachments: [],
      author: HUMAN_ME,
      created_at: "2026-12-15T08:00:00Z",
      id: "legacy-1",
      message_kind: "room_notice",
      raw_message: `${ZH_YOU_ANSWERED}${L_QUOTE}Ship v2?${R_QUOTE}${FW_COLON}${L_QUOTE}Ship it${R_QUOTE}`,
      room_id: "room-1",
      segments: [],
      tenant_id: "tenant-1",
    };
    const plainNotice: TeamHubMessage = {
      ...answeredNotice,
      id: "legacy-2",
      raw_message: "Room archived by host.",
    };

    const { rerender } = render(
      <RoomNoticeRow
        currentActorId={HUMAN_ME.id}
        message={answeredNotice}
        onOpenProfile={vi.fn()}
      />,
    );
    const upgraded = screen.getByRole("note");
    expect(upgraded).toHaveAttribute(
      "data-message-kind",
      "decision_answer_receipt",
    );
    expect(upgraded).toHaveTextContent("Ship v2?");
    expect(upgraded).toHaveTextContent("Ship it");

    rerender(
      <RoomNoticeRow
        currentActorId={HUMAN_ME.id}
        message={plainNotice}
        onOpenProfile={vi.fn()}
      />,
    );
    const fallback = screen.getByRole("note");
    expect(fallback).toHaveAttribute("data-message-kind", "room_notice");
    expect(fallback).toHaveTextContent("Room archived by host.");
  });
});
