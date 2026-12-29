// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";

import { QuestionDecision } from "../../cards/decision-question-view";
import type { DecisionMessageCard } from "../../cards/room-message-card-contract";
import {
  computeQuestionPreviewHeightPx,
  QUESTION_PREVIEW_MAX_HEIGHT_PX,
  QUESTION_PREVIEW_MIN_HEIGHT_PX,
  QUESTION_SHORT_VIEWPORT_PX,
  scrollContainerToTop,
} from "./question-sticky-context";

const OWNER = {
  display_name: "Alex",
  id: "actor-owner",
  kind: "human" as const,
};

function makeQuestionCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "decision-sticky-1",
    decision_owner: OWNER,
    intent: "decision_requested",
    kind: "question",
    question: {
      questions: [
        {
          id: "q-scope",
          input: "radio",
          options: [
            { id: "opt-1", label: "Keep rollout incremental for week one" },
            { id: "opt-2", label: "Open to all members right away" },
            { id: "opt-3", label: "Wait for partner sign-off first" },
            { id: "opt-4", label: "Run a five-person pilot first" },
            { id: "opt-5", label: "Archive the proposal for now" },
          ],
          prompt:
            "How should we pace the beta rollout across customer workspaces this month?",
        },
        {
          id: "q-timing",
          input: "radio",
          options: [
            { id: "tue", label: "Tuesday morning" },
            { id: "thu", label: "Thursday afternoon" },
          ],
          prompt: "Which day works best for the announcement?",
        },
      ],
    },
    requester: {
      display_name: "Planning Helper",
      id: "actor-helper",
      kind: "agent",
    },
    status: "pending",
    title: "Rollout pacing confirmation",
    version: 1,
    ...overrides,
  };
}

function setScrollContainerHeight(el: HTMLElement, height: number) {
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    value: height,
  });
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    bottom: height,
    height,
    left: 0,
    right: 400,
    toJSON: () => ({}),
    top: 0,
    width: 400,
    x: 0,
    y: 0,
  });
}

describe("Module A: Question / Decision Card sticky context strip", () => {
  beforeEach(async () => {
    await act(() => setLanguage("en"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(() => setLanguage("en"));
  });

  it("computes bounded line-aligned preview heights (36px-90px) and returns null below 148px", () => {
    expect(computeQuestionPreviewHeightPx(0)).toBeNull();
    expect(
      computeQuestionPreviewHeightPx(QUESTION_SHORT_VIEWPORT_PX - 1),
    ).toBeNull();
    expect(computeQuestionPreviewHeightPx(120)).toBeNull();

    const atMin = computeQuestionPreviewHeightPx(QUESTION_SHORT_VIEWPORT_PX);
    expect(atMin).toBe(QUESTION_PREVIEW_MIN_HEIGHT_PX);
    expect(atMin! % 18).toBe(0);

    const mid = computeQuestionPreviewHeightPx(180);
    expect(mid).toBe(54);
    expect(mid! % 18).toBe(0);

    const tall = computeQuestionPreviewHeightPx(340);
    expect(tall).toBe(QUESTION_PREVIEW_MAX_HEIGHT_PX);
    expect(tall! % 18).toBe(0);
  });

  it("surfaces the restrained 1-line sticky strip only after scrolling past the question stem, deduplicates same-side scroll events, and hides when scrolled back to top", () => {
    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    render(
      <Profiler id="question-card" onRender={onRender}>
        <QuestionDecision
          card={makeQuestionCard()}
          currentActorId={OWNER.id}
          messageId="msg-1"
          onDecision={vi.fn()}
          roomId="room-1"
          tenantId="tenant-a"
        />
      </Profiler>,
    );

    expect(
      screen.queryByTestId("question-sticky-context-strip"),
    ).not.toBeInTheDocument();

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 240);

    // Scroll below threshold -> still hidden and zero re-renders.
    const baselineRenders = renderCount;
    scrollBody.scrollTop = 10;
    fireEvent.scroll(scrollBody);
    expect(
      screen.queryByTestId("question-sticky-context-strip"),
    ).not.toBeInTheDocument();
    expect(renderCount).toBe(baselineRenders);

    // Scroll past threshold -> surfaces sticky strip with 1 / 2 badge and Expand label.
    scrollBody.scrollTop = 96;
    fireEvent.scroll(scrollBody);
    const strip = screen.getByTestId("question-sticky-context-strip");
    expect(strip).toBeVisible();
    expect(strip.className).toContain("bg-app-canvas");
    expect(strip.className).toContain("shadow-xs");
    expect(strip.className).not.toContain("border-b");
    expect(strip.innerHTML).not.toContain("animate-pulse");
    expect(strip.innerHTML).not.toContain("animate-ping");
    expect(strip.innerHTML).not.toContain("animate-bounce");

    const toggle = screen.getByTestId("question-sticky-context-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).not.toHaveAttribute("data-voice-risk");
    expect(screen.getByTestId("question-sticky-step-badge")).toHaveTextContent(
      "1 / 2",
    );
    expect(toggle).toHaveTextContent("Expand");

    // Repeated scrolls on the same side of the threshold cause ZERO redundant re-renders.
    const rendersAfterShow = renderCount;
    scrollBody.scrollTop = 120;
    fireEvent.scroll(scrollBody);
    scrollBody.scrollTop = 180;
    fireEvent.scroll(scrollBody);
    scrollBody.scrollTop = 210;
    fireEvent.scroll(scrollBody);
    expect(renderCount).toBe(rendersAfterShow);

    // Scroll back to top -> strip disappears cleanly.
    scrollBody.scrollTop = 0;
    fireEvent.scroll(scrollBody);
    expect(
      screen.queryByTestId("question-sticky-context-strip"),
    ).not.toBeInTheDocument();
  });

  it("expands and collapses bounded in-place preview while preserving textarea focus, exact selection range, draft text, IME, and yields Escape to stacked modals", async () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-2"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, {
      target: { value: "Line one draft\nLine two detail" },
    });
    textarea.focus();
    textarea.setSelectionRange(5, 14);
    expect(document.activeElement).toBe(textarea);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 240);
    scrollBody.scrollTop = 110;
    fireEvent.scroll(scrollBody);

    const toggle = screen.getByTestId("question-sticky-context-toggle");
    // MouseDown calls preventDefault so pointer clicks never blur textarea or break IME.
    const mouseDownEvent = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    toggle.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);

    fireEvent.click(toggle);
    const preview = screen.getByTestId("question-sticky-context-preview");
    expect(preview).toBeVisible();
    expect(preview.style.minHeight).toBe("36px");
    expect(preview.style.maxHeight).toBe("90px");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Collapse");

    // Focus, selection, and draft text remain intact after expand.
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("Line one draft\nLine two detail");
    expect(textarea.selectionStart).toBe(5);
    expect(textarea.selectionEnd).toBe(14);

    // Escape during IME composition (isComposing or keyCode 229) must NOT collapse preview.
    const imeEsc = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Escape",
    });
    window.dispatchEvent(imeEsc);
    expect(screen.getByTestId("question-sticky-context-preview")).toBeVisible();

    const safariImeEsc = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
      keyCode: 229,
    });
    window.dispatchEvent(safariImeEsc);
    expect(screen.getByTestId("question-sticky-context-preview")).toBeVisible();

    // Stacked modal dialog above must receive Escape first (preview stays open).
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      expect(
        screen.getByTestId("question-sticky-context-preview"),
      ).toBeVisible();
    } finally {
      modal.remove();
    }

    // Plain Escape outside IME and with no stacked modal collapses preview and preserves focus/selection.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByTestId("question-sticky-context-preview"),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(5);
    expect(textarea.selectionEnd).toBe(14);

    // Localized zh-CN copy for Expand / Collapse.
    await act(() => setLanguage("zh-CN"));
    expect(toggle).toHaveTextContent("\u5c55\u5f00\u5168\u6587");
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("\u6536\u8d77");
  });

  it("falls back cleanly on ultra-short viewports (<148px) with Back to draft restoring exact scrollTop, focus, and selection via click, Enter, or Escape", async () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-short"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, {
      target: { value: "Keep this exact selection intact" },
    });
    textarea.focus();
    textarea.setSelectionRange(10, 25);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    scrollBody.scrollTop = 144;
    fireEvent.scroll(scrollBody);

    // Clicking sticky strip in <148px viewport scrolls back to real stem and shows Back to draft.
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(scrollBody.scrollTop).toBe(0);
    expect(
      screen.queryByTestId("question-sticky-context-preview"),
    ).not.toBeInTheDocument();
    const backBtn = screen.getByTestId("question-back-to-draft-button");
    expect(backBtn).toBeVisible();
    expect(backBtn).toHaveTextContent("Back to draft");
    expect(backBtn).not.toHaveAttribute("data-voice-risk");

    // Clicking Back to draft restores exact prior scrollTop, focus, and selection.
    textarea.blur();
    fireEvent.click(backBtn);
    expect(scrollBody.scrollTop).toBe(144);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(10);
    expect(textarea.selectionEnd).toBe(25);
    expect(
      screen.queryByTestId("question-back-to-draft-button"),
    ).not.toBeInTheDocument();

    // Re-enter Back to draft and verify Escape restores exact scrollTop & selection (and ignores IME Escape).
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        isComposing: true,
        key: "Escape",
      }),
    );
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(scrollBody.scrollTop).toBe(144);
    expect(textarea.selectionStart).toBe(10);
    expect(textarea.selectionEnd).toBe(25);

    // Verify Enter inside card also restores draft & check zh-CN label.
    await act(() => setLanguage("zh-CN"));
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    const zhBackBtn = screen.getByTestId("question-back-to-draft-button");
    expect(zhBackBtn).toHaveTextContent("\u56de\u5230\u8349\u7a3f");
    fireEvent.keyDown(zhBackBtn, { key: "Enter" });
    expect(scrollBody.scrollTop).toBe(144);
    expect(textarea.selectionStart).toBe(10);
    expect(textarea.selectionEnd).toBe(25);
  });

  it("supports Cmd+Enter and Ctrl+Enter submission with IME guard, keeps plain Enter as newline, pins footer on long single-step lists, and preserves data-voice-risk='never'", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const singleLongCard = makeQuestionCard({
      question: {
        questions: [
          {
            id: "single-long",
            input: "radio",
            options: Array.from({ length: 12 }, (_, idx) => ({
              id: `opt-${idx + 1}`,
              label: `Detailed rollout option number ${idx + 1}`,
            })),
            prompt: "Choose the single rollout plan for Q1",
          },
        ],
      },
    });

    render(
      <QuestionDecision
        card={singleLongCard}
        currentActorId={OWNER.id}
        messageId="msg-single"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    const sendButton = screen.getByRole("button", { name: "Send" });
    // Footer actions sit OUTSIDE the scroll body so long option lists never push them out of view.
    expect(scrollBody.contains(sendButton)).toBe(false);
    expect(sendButton).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId("question-other-textarea");
    fireEvent.change(textarea, { target: { value: "Line 1\nLine 2" } });

    // Plain Enter must NOT submit.
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onDecision).not.toHaveBeenCalled();

    // IME Cmd+Enter / keyCode 229 must NOT submit.
    const imeMetaEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: "Enter",
      metaKey: true,
    });
    textarea.dispatchEvent(imeMetaEnter);
    const safariCtrlEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "Enter",
      keyCode: 229,
    });
    textarea.dispatchEvent(safariCtrlEnter);
    expect(onDecision).not.toHaveBeenCalled();

    // macOS Cmd+Enter submits. Wait for the async submit cycle to finish
    // committing (`submitting` -> `false` and `submitted` -> `true`) before
    // firing the next shortcut so the in-flight guard does not drop it.
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(textarea).toBeEnabled();
      expect(screen.getByRole("status")).toBeVisible();
    });
    expect(onDecision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        answers: { "single-long": "Line 1\nLine 2" },
        decision: "submit",
      }),
    );

    // Win/Linux Ctrl+Enter also submits.
    fireEvent.keyDown(textarea, { ctrlKey: true, key: "Enter" });
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledTimes(2);
      expect(textarea).toBeEnabled();
      expect(screen.getByRole("status")).toBeVisible();
    });
  });

  it("cleanly resets sticky strip, expanded preview, back-to-draft, and answers across card, room, and tenant switches", () => {
    const cardA = makeQuestionCard({ decision_id: "dec-a" });
    const cardB = makeQuestionCard({ decision_id: "dec-b" });

    const { rerender } = render(
      <QuestionDecision
        card={cardA}
        currentActorId={OWNER.id}
        messageId="msg-a"
        onDecision={vi.fn()}
        roomId="room-a"
        tenantId="tenant-a"
      />,
    );

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 240);
    scrollBody.scrollTop = 120;
    fireEvent.scroll(scrollBody);
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-sticky-context-preview")).toBeVisible();

    // Switch card -> resets cleanly.
    rerender(
      <QuestionDecision
        card={cardB}
        currentActorId={OWNER.id}
        messageId="msg-b"
        onDecision={vi.fn()}
        roomId="room-a"
        tenantId="tenant-a"
      />,
    );
    expect(
      screen.queryByTestId("question-sticky-context-strip"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("question-sticky-context-preview"),
    ).not.toBeInTheDocument();

    // Re-open in short viewport -> enter Back to draft -> switch room -> resets cleanly.
    setScrollContainerHeight(scrollBody, 130);
    scrollBody.scrollTop = 120;
    fireEvent.scroll(scrollBody);
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    rerender(
      <QuestionDecision
        card={cardB}
        currentActorId={OWNER.id}
        messageId="msg-b"
        onDecision={vi.fn()}
        roomId="room-b"
        tenantId="tenant-a"
      />,
    );
    expect(
      screen.queryByTestId("question-back-to-draft-button"),
    ).not.toBeInTheDocument();

    // Switch tenant -> resets cleanly.
    setScrollContainerHeight(scrollBody, 240);
    scrollBody.scrollTop = 120;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-sticky-context-strip")).toBeVisible();

    rerender(
      <QuestionDecision
        card={cardB}
        currentActorId={OWNER.id}
        messageId="msg-b"
        onDecision={vi.fn()}
        roomId="room-b"
        tenantId="tenant-b"
      />,
    );
    expect(
      screen.queryByTestId("question-sticky-context-strip"),
    ).not.toBeInTheDocument();
  });

  it("in ultra-short (<148px) Back to draft mode, Cmd+Enter and Ctrl+Enter in textarea submit instead of jumping back to draft", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const singleCard = makeQuestionCard({
      question: {
        questions: [
          {
            id: "single-short",
            input: "radio",
            options: [
              { id: "opt-1", label: "Keep rollout incremental for week one" },
              { id: "opt-2", label: "Open to all members right away" },
            ],
            prompt: "Confirm rollout pacing in short viewport",
          },
        ],
      },
    });

    render(
      <QuestionDecision
        card={singleCard}
        currentActorId={OWNER.id}
        messageId="msg-short-submit"
        onDecision={onDecision}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, { target: { value: "Ship on Wednesday" } });
    textarea.focus();
    textarea.setSelectionRange(0, 4);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    scrollBody.scrollTop = 140;
    fireEvent.scroll(scrollBody);

    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    // Cmd+Enter submits instead of triggering Back to draft. Wait for the
    // async submit cycle to commit before firing the second shortcut.
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(textarea).toBeEnabled();
      expect(screen.getByRole("status")).toBeVisible();
    });
    expect(onDecision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        answers: { "single-short": "Ship on Wednesday" },
        decision: "submit",
      }),
    );
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();
    expect(scrollBody.scrollTop).toBe(0);

    // Ctrl+Enter also submits instead of triggering Back to draft.
    fireEvent.keyDown(textarea, { ctrlKey: true, key: "Enter" });
    await waitFor(() => {
      expect(onDecision).toHaveBeenCalledTimes(2);
      expect(textarea).toBeEnabled();
      expect(screen.getByRole("status")).toBeVisible();
    });
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();
  });

  it("in ultra-short (<148px) Back to draft mode, Enter on Next/Send or a ChoiceRow button activates that control instead of pulling focus back to textarea", () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-short-controls"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, { target: { value: "Draft note" } });
    textarea.focus();
    textarea.setSelectionRange(0, 5);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    scrollBody.scrollTop = 140;
    fireEvent.scroll(scrollBody);

    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    // Pressing Enter on a ChoiceRow button must not be intercepted by Back to draft.
    const choiceButton = screen.getByRole("button", {
      name: "Keep rollout incremental for week one",
    });
    choiceButton.focus();
    const choiceEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    choiceButton.dispatchEvent(choiceEnter);
    expect(choiceEnter.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(choiceButton);
    expect(scrollBody.scrollTop).toBe(0);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    // Pressing Enter on Next button must not be intercepted and clicking it advances to step 2.
    const nextButton = screen.getByRole("button", { name: "Next" });
    nextButton.focus();
    const nextEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    nextButton.dispatchEvent(nextEnter);
    expect(nextEnter.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(nextButton);
    expect(scrollBody.scrollTop).toBe(0);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    fireEvent.click(nextButton);
    expect(
      screen.getByText("Which day works best for the announcement?"),
    ).toBeVisible();
  });

  it("in ultra-short (<148px) Back to draft mode, Escape and plain unmodified Enter on Back to draft or textarea still restore exact scrollTop, focus, and selection", () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-short-restore"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, {
      target: { value: "Preserve exact caret range here" },
    });
    textarea.focus();
    textarea.setSelectionRange(9, 20);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    scrollBody.scrollTop = 152;
    fireEvent.scroll(scrollBody);

    // 1. Escape restores exact scrollTop, focus, and selection.
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    textarea.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(scrollBody.scrollTop).toBe(152);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(9);
    expect(textarea.selectionEnd).toBe(20);

    // 2. Plain unmodified Enter on Back to draft button restores exact state.
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    const backBtn = screen.getByTestId("question-back-to-draft-button");
    backBtn.focus();
    fireEvent.keyDown(backBtn, { key: "Enter" });
    expect(scrollBody.scrollTop).toBe(152);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(9);
    expect(textarea.selectionEnd).toBe(20);

    // 3. Plain unmodified Enter on textarea restores exact state.
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    textarea.focus();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(scrollBody.scrollTop).toBe(152);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(9);
    expect(textarea.selectionEnd).toBe(20);
  });

  it("scrollContainerToTop preserves asynchronous smooth scroll without synchronously forcing scrollTop to 0", () => {
    const container = document.createElement("div");
    container.scrollTop = 160;
    const scrollTo = vi.fn();
    container.scrollTo = scrollTo;

    scrollContainerToTop(container, true);
    expect(scrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 0 });
    expect(container.scrollTop).toBe(160);

    // Non-smooth ("auto") resets scrollTop immediately.
    scrollContainerToTop(container, false);
    expect(scrollTo).toHaveBeenLastCalledWith({ behavior: "auto", top: 0 });
    expect(container.scrollTop).toBe(0);

    // Throwing scrollTo falls back to direct scrollTop = 0.
    container.scrollTop = 90;
    container.scrollTo = vi.fn(() => {
      throw new Error("not implemented");
    });
    scrollContainerToTop(container, true);
    expect(container.scrollTop).toBe(0);
  });

  it("keeps Back to draft visible across real-browser asynchronous smooth-scroll intermediate frames and still restores exact scrollTop, focus, and selection", () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-smooth-frames"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Other…" }));
    const textarea = screen.getByTestId<HTMLTextAreaElement>(
      "question-other-textarea",
    );
    fireEvent.change(textarea, {
      target: { value: "Smooth scroll draft selection text" },
    });
    textarea.focus();
    textarea.setSelectionRange(7, 19);

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    const smoothScrollTo = vi.fn();
    scrollBody.scrollTo = smoothScrollTo;

    scrollBody.scrollTop = 148;
    fireEvent.scroll(scrollBody);

    // Clicking the sticky strip starts asynchronous smooth scroll (scrollTop remains 148 initially).
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(smoothScrollTo).toHaveBeenCalledWith({ behavior: "smooth", top: 0 });
    expect(scrollBody.scrollTop).toBe(148);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    // Intermediate upward smooth-scroll frames must NOT dismiss Back to draft.
    scrollBody.scrollTop = 122;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    scrollBody.scrollTop = 60;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    scrollBody.scrollTop = 0;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    // Clicking Back to draft restores exact saved scrollTop, focus, and selection.
    textarea.blur();
    fireEvent.click(screen.getByTestId("question-back-to-draft-button"));
    expect(scrollBody.scrollTop).toBe(148);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(7);
    expect(textarea.selectionEnd).toBe(19);
    expect(
      screen.queryByTestId("question-back-to-draft-button"),
    ).not.toBeInTheDocument();

    // Repeat and verify Escape restores exact state after intermediate smooth frames.
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    scrollBody.scrollTop = 122;
    fireEvent.scroll(scrollBody);
    scrollBody.scrollTop = 60;
    fireEvent.scroll(scrollBody);
    scrollBody.scrollTop = 0;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    textarea.blur();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(scrollBody.scrollTop).toBe(148);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(7);
    expect(textarea.selectionEnd).toBe(19);
  });

  it("clears the smooth-scroll guard immediately on user wheel interruption or downward reverse scroll so manual scrolling dismisses Back to draft", () => {
    render(
      <QuestionDecision
        card={makeQuestionCard()}
        currentActorId={OWNER.id}
        messageId="msg-smooth-interrupt"
        onDecision={vi.fn()}
        roomId="room-1"
        tenantId="tenant-a"
      />,
    );

    const scrollBody = screen.getByTestId("question-card-scroll-body");
    setScrollContainerHeight(scrollBody, 132);
    scrollBody.scrollTo = vi.fn();

    // Case 1: User wheel interruption immediately clears the guard.
    scrollBody.scrollTop = 148;
    fireEvent.scroll(scrollBody);
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    scrollBody.scrollTop = 110;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    fireEvent.wheel(scrollBody);
    scrollBody.scrollTop = 104;
    fireEvent.scroll(scrollBody);
    expect(
      screen.queryByTestId("question-back-to-draft-button"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("question-sticky-context-strip")).toBeVisible();

    // Case 2: Downward reverse scroll (scrollTop > lastScrollTop + 2) clears the guard.
    scrollBody.scrollTop = 148;
    fireEvent.scroll(scrollBody);
    fireEvent.click(screen.getByTestId("question-sticky-context-toggle"));
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    scrollBody.scrollTop = 96;
    fireEvent.scroll(scrollBody);
    expect(screen.getByTestId("question-back-to-draft-button")).toBeVisible();

    scrollBody.scrollTop = 104;
    fireEvent.scroll(scrollBody);
    expect(
      screen.queryByTestId("question-back-to-draft-button"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("question-sticky-context-strip")).toBeVisible();
  });
});
