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
import LongReplyFold from "./long-reply-fold";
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

      // Medium stream (>= 2,400 chars): 80ms coalescing interval.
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

      // Heavy stream (>= 12,000 chars): 140ms coalescing interval.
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

      // Stream completion synchronously renders final tail with 0 dropped chars.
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

      // Exceed 64-entry cap while refreshing sampleA so it stays hot.
      for (let i = 0; i < 63; i += 1) {
        tokenizeCode(`const item_${i} = ${i};`, "ts");
      }
      expect(getCodeHighlightCacheStatsForTest().entries).toBe(64);
      // Touch sampleA so item_0 becomes oldest.
      expect(tokenizeCode(sampleA, "ts")).toBe(first);
      tokenizeCode("const item_extra = 999;", "ts");
      expect(getCodeHighlightCacheStatsForTest().entries).toBe(64);
      // sampleA survived eviction because it was refreshed.
      expect(tokenizeCode(sampleA, "ts")).toBe(first);

      // Exceed 256,000 total-char budget with large 45,000-char blocks.
      clearCodeHighlightCache();
      for (let i = 0; i < 8; i += 1) {
        const block = `const b${i} = "${"x".repeat(45_000)}";`;
        tokenizeCode(block, "ts");
        const stats = getCodeHighlightCacheStatsForTest();
        expect(stats.totalChars).toBeLessThanOrEqual(stats.maxTotalChars);
        expect(stats.entries).toBeLessThanOrEqual(stats.maxEntries);
      }

      // Single oversized block (> MAX_HIGHLIGHT_CHARS) falls back without crashing.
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

      // Latest reply at 10,000 chars stays unfolded.
      const latestMedium = Array.from(
        { length: 16 },
        (_, i) => `Latest section ${i}: ${"summary ".repeat(75)}`,
      ).join("\n\n");
      expect(latestMedium.length).toBeGreaterThan(8_000);
      expect(latestMedium.length).toBeLessThan(LATEST_FOLD_CHARS);
      expect(
        splitLongReplyPreview(latestMedium, { isRecentMessage: true }).folded,
      ).toBe(false);

      // Latest reply >= 16,000 chars folds.
      const latestHuge = `${"Recent long content block. ".repeat(700)}\n\nTAIL_LATEST_HUGE`;
      expect(latestHuge.length).toBeGreaterThan(LATEST_FOLD_CHARS);
      const latestSplit = splitLongReplyPreview(latestHuge, {
        isRecentMessage: true,
      });
      expect(latestSplit.folded).toBe(true);
      expect(latestSplit.previewBody).not.toContain("TAIL_LATEST_HUGE");

      // Skip folding if < MIN_SAVED_CHARS would be hidden.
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

      // Odd offset forces PREVIEW_TARGET_CHARS (2800) to land right in the middle of a surrogate pair.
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
      // Tail text is NOT in DOM at all while collapsed (true parse-skipping).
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

      // Re-expand and then switch messageId -> resets to collapsed (0 localStorage).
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

      // Auto-expand on focused === true (search jump / quote jump).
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

      // Historical row (index 0 < 20 - 12 = 8): virtualized.
      expect(getArticle("msg-0")).toHaveClass("[content-visibility:auto]");
      expect(getArticle("msg-0")).toHaveClass(
        "[contain-intrinsic-size:auto_140px]",
      );

      // Focused historical row (msg-2) & selected context row (msg-3): excluded.
      expect(getArticle("msg-2")).not.toHaveClass("[content-visibility:auto]");
      expect(getArticle("msg-3")).not.toHaveClass("[content-visibility:auto]");

      // Recent 12 rows (indices 8..19): excluded.
      for (let i = 8; i < 20; i += 1) {
        expect(getArticle(`msg-${i}`)).not.toHaveClass(
          "[content-visibility:auto]",
        );
      }

      // Opening context menu on a virtualized row disables content-visibility.
      const msg1 = getArticle("msg-1")!;
      expect(msg1).toHaveClass("[content-visibility:auto]");
      const bubble = msg1.querySelector(".room-message-bubble")!;
      fireEvent.contextMenu(bubble, { clientX: 50, clientY: 50 });
      expect(msg1).not.toHaveClass("[content-visibility:auto]");
    });
  });
});
