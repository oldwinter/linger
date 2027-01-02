import { act, render, screen } from "@testing-library/react";
import { memo, StrictMode, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MessageMarkdown as RealMessageMarkdown } from "./message-markdown";

type LongReplyFoldModule =
  typeof import("./long-reply-lingerx/long-reply-fold");

const markdownRenderBodies: string[] = [];
let resolveFoldChunk: ((module: LongReplyFoldModule) => void) | null = null;
let foldImportCount = 0;

vi.mock("./message-markdown", () => ({
  MessageMarkdown: memo(function MockMessageMarkdown(
    props: ComponentProps<typeof RealMessageMarkdown>,
  ) {
    markdownRenderBodies.push(props.body);
    return <div data-testid="mock-message-markdown">{props.body}</div>;
  }),
}));

vi.mock("./long-reply-lingerx/long-reply-fold", () => {
  foldImportCount += 1;
  return new Promise<LongReplyFoldModule>((resolve) => {
    resolveFoldChunk = resolve;
  });
});

import { AdaptiveMessageBody } from "./adaptive-message-body";

function makeLongBody(tailSentinel: string, paragraphs = 28): string {
  const sections = Array.from(
    { length: paragraphs },
    (_, i) => `Section ${i}: ${"detailed technical summary ".repeat(14)}`,
  );
  return `${sections.join("\n\n")}\n\n${tailSentinel}`;
}

describe("AdaptiveMessageBody cold lazy Suspense fallback (P1-1)", () => {
  beforeEach(() => {
    markdownRenderBodies.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders short replies directly with MessageMarkdown without loading LongReplyFold", () => {
    render(
      <StrictMode>
        <AdaptiveMessageBody
          authorKind="agent"
          body="Short normal reply body."
          documentTitles={{}}
          hasCard={false}
          messageId="msg-short-1"
          onOpenMessageFile={vi.fn()}
        />
      </StrictMode>,
    );

    expect(screen.getByTestId("mock-message-markdown")).toHaveTextContent(
      "Short normal reply body.",
    );
    expect(foldImportCount).toBe(0);
    expect(
      screen.queryByTestId("long-reply-loading-fallback"),
    ).not.toBeInTheDocument();
  });

  it("renders a bounded plain-text fallback without mounting MessageMarkdown while LazyLongReplyFold is pending", async () => {
    const longBody = makeLongBody("COLD_SUSPENSE_TAIL_SENTINEL_777");
    expect(longBody.length).toBeGreaterThan(6_000);

    render(
      <StrictMode>
        <AdaptiveMessageBody
          authorKind="agent"
          body={longBody}
          documentTitles={{}}
          hasCard={false}
          isRecentMessage={false}
          messageId="msg-cold-1"
          onOpenMessageFile={vi.fn()}
        />
      </StrictMode>,
    );

    const fallback = screen.getByTestId("long-reply-loading-fallback");
    expect(fallback).toHaveAttribute("data-long-reply-fallback", "loading");
    expect(fallback.textContent?.length ?? 0).toBeLessThan(2_000);
    expect(fallback.textContent).not.toContain(
      "COLD_SUSPENSE_TAIL_SENTINEL_777",
    );
    expect(markdownRenderBodies).toEqual([]);
    expect(
      screen.queryByTestId("mock-message-markdown"),
    ).not.toBeInTheDocument();

    const realModule = await vi.importActual<LongReplyFoldModule>(
      "./long-reply-lingerx/long-reply-fold",
    );
    await act(async () => {
      resolveFoldChunk?.(realModule);
      await Promise.resolve();
    });

    const expandBtn = await screen.findByTestId("long-reply-expand-btn");
    expect(expandBtn).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("long-reply-loading-fallback"),
    ).not.toBeInTheDocument();
    expect(markdownRenderBodies.length).toBeGreaterThan(0);
    for (const renderedBody of markdownRenderBodies) {
      expect(renderedBody).not.toContain("COLD_SUSPENSE_TAIL_SENTINEL_777");
    }
  });

  it("avoids unbounded full-body MessageMarkdown reparsing while a collapsed ultra-long reply streams (P2-4)", async () => {
    const baseBody = makeLongBody("STREAM_COLLAPSED_TAIL_1", 52);
    expect(baseBody.length).toBeGreaterThan(16_000);
    const onOpenMessageFile = vi.fn();
    const documentTitles = {};

    const { rerender } = render(
      <AdaptiveMessageBody
        authorKind="agent"
        body={baseBody}
        documentTitles={documentTitles}
        hasCard={false}
        isRecentMessage={true}
        messageId="msg-stream-spy-1"
        onOpenMessageFile={onOpenMessageFile}
        streaming={true}
      />,
    );

    await screen.findByTestId("long-reply-expand-btn");
    const rendersAfterInitialFold = markdownRenderBodies.length;
    expect(rendersAfterInitialFold).toBe(1);
    expect(markdownRenderBodies[0]).not.toContain("STREAM_COLLAPSED_TAIL_1");

    let running = baseBody;
    for (let tick = 2; tick <= 6; tick += 1) {
      running = `${running}\n\nChunk ${tick}: ${"streamed text ".repeat(50)} STREAM_COLLAPSED_TAIL_${tick}`;
      rerender(
        <AdaptiveMessageBody
          authorKind="agent"
          body={running}
          documentTitles={documentTitles}
          hasCard={false}
          isRecentMessage={true}
          messageId="msg-stream-spy-1"
          onOpenMessageFile={onOpenMessageFile}
          streaming={true}
        />,
      );
    }

    expect(markdownRenderBodies).toHaveLength(rendersAfterInitialFold);
    for (const renderedBody of markdownRenderBodies) {
      expect(renderedBody.length).toBeLessThan(3_000);
    }
  });
});
