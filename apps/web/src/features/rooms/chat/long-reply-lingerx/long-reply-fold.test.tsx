import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, type ComponentProps } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { AdaptiveMessageBody } from "../adaptive-message-body";
import {
  clearCodeHighlightCache,
  getCodeHighlightCacheStatsForTest,
  tokenizeCode,
} from "../code-block-highlight";
import { MessageMarkdown } from "../message-markdown";
import { MessageTimeline } from "../message-timeline";
import LongReplyFold, { LONG_REPLY_FOLD_MASK_STYLE } from "./long-reply-fold";
import {
  HISTORICAL_FOLD_CHARS,
  HISTORICAL_FOLD_LINES,
  LATEST_FOLD_CHARS,
  MIN_SAVED_CHARS,
  splitLongReplyPreview,
} from "./split-long-reply";

function makeMessage(
  index: number,
  body = `Historical message ${index}`,
): TeamHubMessage {
  const minute = String(Math.floor(index / 60)).padStart(2, "0");
  const second = String(index % 60).padStart(2, "0");
  return {
    attachments: [],
    author: {
      display_name: "Nova",
      id: "actor-nova",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: `2026-12-27T10:${minute}:${second}Z`,
    id: `msg-${index}`,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-k5",
    segments: [{ content: body, type: "text" }],
    tenant_id: "tenant-1",
  };
}

describe("K5 Pillar 1: Long-reply low-memory optimization (M1-M4)", () => {
  beforeEach(() => {
    clearCodeHighlightCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearCodeHighlightCache();
  });

  describe("M1: adaptive streaming markdown frame coalescing", () => {
    it("updates short messages (<2400 chars) synchronously with zero timers and coalesces medium (80ms) and heavy (140ms) streams without dropping tail chars", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

      const { rerender } = render(
        <StrictMode>
          <MessageMarkdown authorKind="agent" body="Short chunk 1" streaming />
        </StrictMode>,
      );
      rerender(
        <StrictMode>
          <MessageMarkdown authorKind="agent" body="Short chunk 2" streaming />
        </StrictMode>,
      );
      expect(screen.getByText("Short chunk 2")).toBeInTheDocument();
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      setTimeoutSpy.mockRestore();

      const mediumBase = "M".repeat(2_500);
      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={`${mediumBase} MED_INIT`}
            streaming
          />
        </StrictMode>,
      );
      expect(screen.getByText(/MED_INIT/)).toBeInTheDocument();

      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={`${mediumBase} MED_DELTA`}
            streaming
          />
        </StrictMode>,
      );
      expect(screen.queryByText(/MED_DELTA/)).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(79);
      });
      expect(screen.queryByText(/MED_DELTA/)).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByText(/MED_DELTA/)).toBeInTheDocument();

      const heavyBase = "H".repeat(12_100);
      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={`${heavyBase} HEAVY_1`}
            streaming
          />
        </StrictMode>,
      );
      act(() => {
        vi.advanceTimersByTime(140);
      });
      expect(screen.getByText(/HEAVY_1/)).toBeInTheDocument();

      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={`${heavyBase} HEAVY_2`}
            streaming
          />
        </StrictMode>,
      );
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(screen.queryByText(/HEAVY_2/)).not.toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(40);
      });
      expect(screen.getByText(/HEAVY_2/)).toBeInTheDocument();

      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={`${heavyBase} FINAL_TAIL_SENTINEL`}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(screen.getByText(/FINAL_TAIL_SENTINEL/)).toBeInTheDocument();
    });
  });

  describe("M2: deferred streaming code highlight & bounded LRU tokenizer cache", () => {
    it("defers syntax highlighting while streaming and highlights once stream finishes", async () => {
      const codeBody = "```ts\nexport const answer: number = 42;\n```";
      const { container, rerender } = render(
        <StrictMode>
          <MessageMarkdown authorKind="agent" body={codeBody} streaming />
        </StrictMode>,
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(container.querySelector("code")?.textContent).toContain(
        "export const answer: number = 42;",
      );
      expect(
        container.querySelectorAll('[class^="chat-code-tok-"]'),
      ).toHaveLength(0);

      rerender(
        <StrictMode>
          <MessageMarkdown
            authorKind="agent"
            body={codeBody}
            streaming={false}
          />
        </StrictMode>,
      );

      await waitFor(() => {
        expect(
          container.querySelectorAll('[class^="chat-code-tok-"]').length,
        ).toBeGreaterThan(0);
      });
    });

    it("caches tokenized blocks with LRU refresh, enforces 64-entry and 256k-char caps, and clears cleanly", () => {
      const sampleA = "export const alpha = 1;";
      const first = tokenizeCode(sampleA, "ts");
      const second = tokenizeCode(sampleA, "typescript");
      expect(second).toBe(first);
      expect(getCodeHighlightCacheStatsForTest().entries).toBe(1);

      for (let i = 0; i < 63; i += 1) {
        tokenizeCode(`const item_${i} = ${i};`, "ts");
      }
      expect(getCodeHighlightCacheStatsForTest().entries).toBe(64);
      expect(tokenizeCode(sampleA, "ts")).toBe(first);
      tokenizeCode("const item_extra = 999;", "ts");
      expect(getCodeHighlightCacheStatsForTest().entries).toBe(64);
      expect(tokenizeCode(sampleA, "ts")).toBe(first);

      clearCodeHighlightCache();
      for (let i = 0; i < 8; i += 1) {
        const block = `const b${i} = "${"x".repeat(45_000)}";`;
        tokenizeCode(block, "ts");
        const stats = getCodeHighlightCacheStatsForTest();
        expect(stats.totalChars).toBeLessThanOrEqual(stats.maxTotalChars);
        expect(stats.entries).toBeLessThanOrEqual(stats.maxEntries);
      }

      const huge = "const z = 1;\n".repeat(25_000);
      expect(tokenizeCode(huge, "ts")).toEqual([
        { kind: "plain", value: huge },
      ]);
      expect(
        getCodeHighlightCacheStatsForTest().totalChars,
      ).toBeLessThanOrEqual(256_000);

      clearCodeHighlightCache();
      expect(getCodeHighlightCacheStatsForTest()).toEqual({
        entries: 0,
        maxEntries: 64,
        maxTotalChars: 256_000,
        totalChars: 0,
      });
    });
  });

  describe("M3: true parse-skipping progressive long-reply folding", () => {
    it("splits historical >=6000 chars or >=120 lines, keeps latest 10k unfolded, folds latest >=16k, and respects MIN_SAVED_CHARS", () => {
      const paragraphs = Array.from(
        { length: 20 },
        (_, i) => `Paragraph ${i}: ${"detail ".repeat(60)}`,
      );
      const longHistorical = `${paragraphs.join("\n\n")}\n\nTAIL_SENTINEL_HIST`;
      expect(longHistorical.length).toBeGreaterThan(HISTORICAL_FOLD_CHARS);

      const histSplit = splitLongReplyPreview(longHistorical);
      expect(histSplit.folded).toBe(true);
      expect(histSplit.previewBody).not.toContain("TAIL_SENTINEL_HIST");
      expect(histSplit.hiddenChars).toBeGreaterThanOrEqual(MIN_SAVED_CHARS);

      const manyLines = Array.from(
        { length: HISTORICAL_FOLD_LINES + 10 },
        (_, i) => `Line ${i}: status ok with concise context text`,
      ).join("\n");
      expect(manyLines.length).toBeLessThan(HISTORICAL_FOLD_CHARS);
      const lineSplit = splitLongReplyPreview(manyLines);
      expect(lineSplit.folded).toBe(true);
      expect(lineSplit.totalLines).toBeGreaterThanOrEqual(
        HISTORICAL_FOLD_LINES,
      );

      const latestMedium = Array.from(
        { length: 16 },
        (_, i) => `Latest section ${i}: ${"summary ".repeat(75)}`,
      ).join("\n\n");
      expect(latestMedium.length).toBeGreaterThan(8_000);
      expect(latestMedium.length).toBeLessThan(LATEST_FOLD_CHARS);
      expect(
        splitLongReplyPreview(latestMedium, { isRecentMessage: true }).folded,
      ).toBe(false);

      const latestHuge = `${"Recent long content block. ".repeat(700)}\n\nTAIL_LATEST_HUGE`;
      expect(latestHuge.length).toBeGreaterThan(LATEST_FOLD_CHARS);
      const latestSplit = splitLongReplyPreview(latestHuge, {
        isRecentMessage: true,
      });
      expect(latestSplit.folded).toBe(true);
      expect(latestSplit.previewBody).not.toContain("TAIL_LATEST_HUGE");

      const tinyManyLines = Array.from({ length: 130 }, () => "ab").join("\n");
      expect(splitLongReplyPreview(tinyManyLines).folded).toBe(false);
    });

    it("auto-closes unclosed backtick and tilde fences and never splits UTF-16 surrogate pairs", () => {
      const longFence = [
        "```ts",
        ...Array.from(
          { length: 140 },
          (_, i) =>
            `export const line_${i} = "payload_${i}_${"a".repeat(40)}";`,
        ),
        "```",
      ].join("\n");
      const fenceSplit = splitLongReplyPreview(longFence);
      expect(fenceSplit.folded).toBe(true);
      expect(fenceSplit.previewBody.endsWith("\n```")).toBe(true);

      const longTildeFence = [
        "~~~~python",
        ...Array.from(
          { length: 140 },
          (_, i) => `value_${i} = "${"b".repeat(45)}"`,
        ),
        "~~~~",
      ].join("\n");
      const tildeSplit = splitLongReplyPreview(longTildeFence);
      expect(tildeSplit.folded).toBe(true);
      expect(tildeSplit.previewBody.endsWith("\n~~~~")).toBe(true);

      const emojiBody = `x${"🚀".repeat(3_500)}`;
      const emojiSplit = splitLongReplyPreview(emojiBody);
      expect(emojiSplit.folded).toBe(true);
      expect(emojiSplit.previewBody).not.toContain("\uFFFD");
      const lastUnit = emojiSplit.previewBody.charCodeAt(
        emojiSplit.previewBody.length - 1,
      );
      expect(lastUnit < 0xd800 || lastUnit > 0xdbff).toBe(true);
    });

    it("skips parsing tail DOM when collapsed, expands/collapses cleanly, auto-expands when focused, and resets on messageId change", async () => {
      const longBody = `${Array.from(
        { length: 24 },
        (_, i) => `Section ${i}: ${"architecture review note ".repeat(20)}`,
      ).join("\n\n")}\n\nUNIQUE_TAIL_SENTINEL_999`;

      const { rerender } = render(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-long-1"
            onOpenMessageFile={vi.fn()}
          />
        </StrictMode>,
      );

      const expandBtn = await screen.findByTestId("long-reply-expand-btn");
      expect(expandBtn).toHaveAttribute("aria-expanded", "false");
      expect(expandBtn).not.toHaveAttribute("data-voice-risk", "never");
      expect(
        screen.queryByText(/UNIQUE_TAIL_SENTINEL_999/),
      ).not.toBeInTheDocument();

      fireEvent.click(expandBtn);
      expect(screen.getByText(/UNIQUE_TAIL_SENTINEL_999/)).toBeInTheDocument();
      const collapseBtn = screen.getByTestId("long-reply-collapse-btn");
      expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
      expect(collapseBtn).not.toHaveAttribute("data-voice-risk", "never");

      fireEvent.click(collapseBtn);
      expect(
        screen.queryByText(/UNIQUE_TAIL_SENTINEL_999/),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("long-reply-expand-btn"));
      expect(screen.getByText(/UNIQUE_TAIL_SENTINEL_999/)).toBeInTheDocument();

      rerender(
        <StrictMode>
          <LongReplyFold
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={null}
            isRecentMessage={false}
            messageId="msg-long-2"
            onOpenDocument={vi.fn()}
          />
        </StrictMode>,
      );
      expect(
        screen.queryByText(/UNIQUE_TAIL_SENTINEL_999/),
      ).not.toBeInTheDocument();

      rerender(
        <StrictMode>
          <LongReplyFold
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={true}
            focusNonce={1}
            isRecentMessage={false}
            messageId="msg-long-2"
            onOpenDocument={vi.fn()}
          />
        </StrictMode>,
      );
      expect(screen.getByText(/UNIQUE_TAIL_SENTINEL_999/)).toBeInTheDocument();
    });

    it("uses a seamless CSS alpha mask without from-card overlay and preserves keyboard focus & aria-controls across toggles (P2-1, P2-2)", async () => {
      const longBody = `${Array.from(
        { length: 24 },
        (_, i) => `Paragraph ${i}: ${"accessible fold testing ".repeat(20)}`,
      ).join("\n\n")}\n\nFOCUS_TAIL_SENTINEL_42`;

      const { container } = render(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-a11y-1"
            onOpenMessageFile={vi.fn()}
          />
        </StrictMode>,
      );

      const toggleBtn = await screen.findByTestId("long-reply-expand-btn");
      expect(container.querySelector(".from-card")).toBeNull();

      const controlsId = toggleBtn.getAttribute("aria-controls");
      expect(controlsId).toBeTruthy();
      const region = document.getElementById(controlsId!);
      expect(region).not.toBeNull();
      expect(region).toHaveAttribute("role", "region");
      expect(region?.getAttribute("aria-label")).toBeTruthy();
      expect(region).toHaveAttribute("data-long-reply-mask", "alpha");
      expect(LONG_REPLY_FOLD_MASK_STYLE.maskImage).toBe(
        "linear-gradient(to bottom, black calc(100% - 3.5rem), transparent 100%)",
      );
      expect(LONG_REPLY_FOLD_MASK_STYLE.WebkitMaskImage).toBe(
        "linear-gradient(to bottom, black calc(100% - 3.5rem), transparent 100%)",
      );

      toggleBtn.focus();
      expect(document.activeElement).toBe(toggleBtn);

      fireEvent.click(toggleBtn);
      expect(screen.getByText(/FOCUS_TAIL_SENTINEL_42/)).toBeInTheDocument();
      const collapseBtn = screen.getByTestId("long-reply-collapse-btn");
      expect(collapseBtn).toBe(toggleBtn);
      expect(document.activeElement).toBe(toggleBtn);
      expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
      expect(collapseBtn).toHaveAttribute("aria-controls", controlsId!);
      expect(region).not.toHaveAttribute("data-long-reply-mask");

      fireEvent.click(collapseBtn);
      expect(
        screen.queryByText(/FOCUS_TAIL_SENTINEL_42/),
      ).not.toBeInTheDocument();
      const reExpandBtn = screen.getByTestId("long-reply-expand-btn");
      expect(reExpandBtn).toBe(toggleBtn);
      expect(document.activeElement).toBe(toggleBtn);
      expect(reExpandBtn).toHaveAttribute("aria-expanded", "false");
      expect(reExpandBtn).toHaveAttribute("aria-controls", controlsId!);
      expect(region).toHaveAttribute("data-long-reply-mask", "alpha");
    });

    it("preserves user-expanded state across focused, hasCard, and streaming flips and resets only on messageId change (P2-3)", async () => {
      const longBody = `${Array.from(
        { length: 24 },
        (_, i) => `Section ${i}: ${"state persistence check ".repeat(20)}`,
      ).join("\n\n")}\n\nPERSIST_TAIL_SENTINEL_55`;

      const { rerender } = render(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={null}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-persist-1"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );

      fireEvent.click(await screen.findByTestId("long-reply-expand-btn"));
      expect(screen.getByText(/PERSIST_TAIL_SENTINEL_55/)).toBeInTheDocument();

      // Transient focused flip: false -> true -> false keeps reply expanded.
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={true}
            focusNonce={1}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-persist-1"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={1}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-persist-1"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(screen.getByText(/PERSIST_TAIL_SENTINEL_55/)).toBeInTheDocument();
      expect(screen.getByTestId("long-reply-collapse-btn")).toBeInTheDocument();

      // Transient hasCard flip: false -> true -> false keeps reply expanded.
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={1}
            hasCard={true}
            isRecentMessage={false}
            messageId="msg-persist-1"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={1}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-persist-1"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(screen.getByText(/PERSIST_TAIL_SENTINEL_55/)).toBeInTheDocument();
      expect(screen.getByTestId("long-reply-collapse-btn")).toBeInTheDocument();

      // Changing messageId resets cleanly back to collapsed.
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            focused={false}
            focusNonce={null}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-persist-2"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(
        screen.queryByText(/PERSIST_TAIL_SENTINEL_55/),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("long-reply-expand-btn")).toBeInTheDocument();
    });

    it("keeps ultra-long streaming replies bounded without tail reparsing and honors user expansion across stream completion (P2-4)", async () => {
      const baseParagraphs = Array.from(
        { length: 42 },
        (_, i) =>
          `Stream block ${i}: ${"incremental token output ".repeat(18)}`,
      ).join("\n\n");
      const streamTick1 = `${baseParagraphs}\n\nSTREAM_TAIL_TICK_1`;
      expect(streamTick1.length).toBeGreaterThan(LATEST_FOLD_CHARS);

      const { rerender } = render(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={streamTick1}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={true}
            messageId="msg-stream-bounded"
            onOpenMessageFile={vi.fn()}
            streaming={true}
          />
        </StrictMode>,
      );

      const expandBtn = await screen.findByTestId("long-reply-expand-btn");
      expect(screen.queryByText(/STREAM_TAIL_TICK_1/)).not.toBeInTheDocument();
      const previewRegion = document.getElementById(
        expandBtn.getAttribute("aria-controls")!,
      )!;
      const firstParagraphNode = previewRegion.querySelector("p");
      expect(firstParagraphNode).not.toBeNull();

      // Appending tail streaming chunks keeps preview bounded and avoids reparsing/replacing preview DOM.
      let runningBody = streamTick1;
      for (let tick = 2; tick <= 6; tick += 1) {
        runningBody = `${runningBody}\n\nExtra chunk ${tick}: ${"delta ".repeat(80)} STREAM_TAIL_TICK_${tick}`;
        rerender(
          <StrictMode>
            <AdaptiveMessageBody
              authorKind="agent"
              body={runningBody}
              documentTitles={{}}
              hasCard={false}
              isRecentMessage={true}
              messageId="msg-stream-bounded"
              onOpenMessageFile={vi.fn()}
              streaming={true}
            />
          </StrictMode>,
        );
        expect(
          screen.queryByText(new RegExp(`STREAM_TAIL_TICK_${tick}`)),
        ).not.toBeInTheDocument();
        expect(previewRegion.querySelector("p")).toBe(firstParagraphNode);
      }

      // Stream completion while collapsed stays smoothly folded.
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={`${runningBody}\n\nSTREAM_DONE_UNEXPANDED`}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={true}
            messageId="msg-stream-bounded"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(
        screen.queryByText(/STREAM_DONE_UNEXPANDED/),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("long-reply-expand-btn")).toBeInTheDocument();

      // Expanding during active streaming stays expanded when streaming finishes.
      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={streamTick1}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={true}
            messageId="msg-stream-user-expanded"
            onOpenMessageFile={vi.fn()}
            streaming={true}
          />
        </StrictMode>,
      );
      fireEvent.click(await screen.findByTestId("long-reply-expand-btn"));
      expect(screen.getByText(/STREAM_TAIL_TICK_1/)).toBeInTheDocument();

      rerender(
        <StrictMode>
          <AdaptiveMessageBody
            authorKind="agent"
            body={`${streamTick1}\n\nSTREAM_DONE_STAY_EXPANDED`}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={true}
            messageId="msg-stream-user-expanded"
            onOpenMessageFile={vi.fn()}
            streaming={false}
          />
        </StrictMode>,
      );
      expect(screen.getByText(/STREAM_DONE_STAY_EXPANDED/)).toBeInTheDocument();
      expect(screen.getByTestId("long-reply-collapse-btn")).toBeInTheDocument();
    });
  });

  describe("M4: offscreen historical content-visibility virtualization", () => {
    it("applies content-visibility:auto only to historical rows outside the recent 12, excluding focused, selected, entering, and contextMenu rows", () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const messages = Array.from({ length: 20 }, (_, i) => makeMessage(i));
      const emptyPending: ComponentProps<
        typeof MessageTimeline
      >["pendingMessages"] = [];
      const emptyPresentations: ComponentProps<
        typeof MessageTimeline
      >["presentations"] = {};

      const { container } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <MessageTimeline
                canLoadOlder={false}
                focusedMessageId="msg-2"
                loadingOlder={false}
                messages={messages}
                onCancel={vi.fn()}
                onCardDecision={vi.fn()}
                onCloseLinkedSource={vi.fn()}
                onOpenArtifact={vi.fn()}
                onOpenMessageFile={vi.fn(async () => undefined)}
                onOpenProfile={vi.fn()}
                onRetry={vi.fn()}
                pendingMessages={emptyPending}
                presentations={emptyPresentations}
                selectedContextMessageIds={new Set(["msg-3"])}
                tenantId="tenant-1"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>,
      );

      const getArticle = (id: string) =>
        container.querySelector<HTMLElement>(
          `article[data-message-id="${id}"]`,
        );

      function expectVirtualization(id: string, active: boolean) {
        const row = getArticle(id)!;
        expect(row.style.contentVisibility).toBe(active ? "auto" : "");
        expect(row.style.containIntrinsicSize).toBe(active ? "auto 140px" : "");
      }
      for (let i = 0; i < 20; i += 1) {
        expectVirtualization(`msg-${i}`, i < 8 && i !== 2 && i !== 3);
      }
      const bubble = getArticle("msg-1")!.querySelector(
        ".room-message-bubble",
      )!;
      fireEvent.contextMenu(bubble, { clientX: 50, clientY: 50 });
      expectVirtualization("msg-1", false);
    });
  });
});
