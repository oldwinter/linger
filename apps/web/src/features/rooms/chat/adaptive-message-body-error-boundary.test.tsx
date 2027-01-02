import { render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

function makeLongBody(tailSentinel: string): string {
  const sections = Array.from(
    { length: 28 },
    (_, i) => `Paragraph ${i}: ${"resilient isolation text ".repeat(14)}`,
  );
  return `${sections.join("\n\n")}\n\n${tailSentinel}`;
}

describe("AdaptiveMessageBody message-level ErrorBoundary (P1-1)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("catches LazyLongReplyFold chunk rejection without crashing sibling messages", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.resetModules();
    vi.doMock("./long-reply-lingerx/long-reply-fold", () =>
      Promise.reject(new Error("Simulated chunk 404 failure")),
    );

    const { AdaptiveMessageBody } = await import("./adaptive-message-body");
    const longBody = makeLongBody("CHUNK_ERROR_TAIL_SENTINEL_888");

    render(
      <StrictMode>
        <div>
          <AdaptiveMessageBody
            authorKind="agent"
            body={longBody}
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={false}
            messageId="msg-chunk-fail"
            onOpenMessageFile={vi.fn()}
          />
          <AdaptiveMessageBody
            authorKind="agent"
            body="Sibling message stays intact and readable."
            documentTitles={{}}
            hasCard={false}
            isRecentMessage={true}
            messageId="msg-sibling-ok"
            onOpenMessageFile={vi.fn()}
          />
        </div>
      </StrictMode>,
    );

    const errorFallback = await screen.findByTestId(
      "long-reply-error-fallback",
    );
    expect(errorFallback).toHaveAttribute("data-long-reply-fallback", "error");
    expect(errorFallback.textContent?.length ?? 0).toBeLessThan(2_000);
    expect(errorFallback.textContent).not.toContain(
      "CHUNK_ERROR_TAIL_SENTINEL_888",
    );
    expect(
      screen.getByText("Sibling message stays intact and readable."),
    ).toBeInTheDocument();
  });

  it("resets the local ErrorBoundary when messageId changes to a healthy message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.resetModules();
    vi.doMock("./long-reply-lingerx/long-reply-fold", () => ({
      default: function MockFold({
        messageId,
      }: {
        readonly messageId?: string;
      }) {
        if (messageId === "msg-broken") {
          throw new Error("Simulated per-message fold render error");
        }
        return (
          <div data-testid="recovered-fold-view">Recovered {messageId}</div>
        );
      },
    }));

    const { AdaptiveMessageBody } = await import("./adaptive-message-body");
    const longBody = makeLongBody("RESET_ERROR_TAIL_SENTINEL_999");

    const { rerender } = render(
      <StrictMode>
        <AdaptiveMessageBody
          authorKind="agent"
          body={longBody}
          documentTitles={{}}
          hasCard={false}
          isRecentMessage={false}
          messageId="msg-broken"
          onOpenMessageFile={vi.fn()}
        />
      </StrictMode>,
    );

    const errorFallback = await screen.findByTestId(
      "long-reply-error-fallback",
    );
    expect(errorFallback).toHaveAttribute("data-long-reply-fallback", "error");

    rerender(
      <StrictMode>
        <AdaptiveMessageBody
          authorKind="agent"
          body={longBody}
          documentTitles={{}}
          hasCard={false}
          isRecentMessage={false}
          messageId="msg-healthy"
          onOpenMessageFile={vi.fn()}
        />
      </StrictMode>,
    );

    expect(await screen.findByTestId("recovered-fold-view")).toHaveTextContent(
      "Recovered msg-healthy",
    );
    expect(
      screen.queryByTestId("long-reply-error-fallback"),
    ).not.toBeInTheDocument();
  });
});
