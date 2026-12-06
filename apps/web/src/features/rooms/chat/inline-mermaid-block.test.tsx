import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { serveMermaidRuntime } from "@/test/mermaid-runtime";
import type {
  MermaidPreviewRequest,
  MermaidPreviewResponse,
} from "../mermaid-preview-protocol";
import * as mermaidAdapter from "../mermaid-preview-adapter";

import {
  INLINE_MERMAID_DEBOUNCE_MS,
  InlineMermaidBlock,
} from "./inline-mermaid-block";

describe("InlineMermaidBlock", () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("renders sanitized SVG via the sandboxed Mermaid runtime and toggles cleanly between Diagram and Code", async () => {
    serveMermaidRuntime(
      () =>
        '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg"><g class="label"><foreignObject x="0" y="0" width="80" height="20"><div xmlns="http://www.w3.org/1999/xhtml"><p>Human<br>Agent&nbsp;&amp;Co</p></div></foreignObject></g><script>alert(1)</script><rect width="100" height="40" /></svg>',
    );
    const onCopy = vi.fn();
    const code = "graph TD\n  A-->B";

    const { container } = render(
      <InlineMermaidBlock
        code={code}
        copied={false}
        copyLabel="Copy code"
        lineCount={2}
        onCopy={onCopy}
      />,
    );

    await waitFor(() => {
      expect(
        container.querySelector(".message-mermaid-canvas svg"),
      ).not.toBeNull();
    });
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("foreignObject")).toBeNull();
    expect(
      container.querySelector(".message-mermaid-canvas")?.textContent,
    ).toContain("Human");

    // Switch to Code view
    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    expect(container.querySelector("pre code")?.textContent).toBe(code);

    // Switch back to Diagram view
    fireEvent.click(screen.getByRole("button", { name: "Diagram" }));
    await waitFor(() => {
      expect(
        container.querySelector(".message-mermaid-canvas svg"),
      ).not.toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    expect(onCopy).toHaveBeenCalledOnce();
  });

  it("falls back gracefully to source code when the sandboxed runtime reports a syntax error", async () => {
    serveMermaidRuntime(() => new Error("Syntax error"));
    const code = "invalid %%% diagram";

    const { container } = render(
      <InlineMermaidBlock
        code={code}
        copied={false}
        copyLabel="Copy code"
        lineCount={1}
        onCopy={vi.fn()}
      />,
    );

    expect(
      await screen.findByText("Diagram preview unavailable — showing source."),
    ).toBeVisible();
    expect(container.querySelector("pre code")?.textContent).toBe(code);
  });

  it("re-renders with matching Mermaid theme when document data-theme changes", async () => {
    document.documentElement.dataset.theme = "light";
    const observedThemes: Array<MermaidPreviewRequest["theme"]> = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (
            node instanceof HTMLIFrameElement &&
            node.title === "Mermaid rendering runtime"
          ) {
            const runtime = node.contentWindow!;
            const reply = (data: MermaidPreviewResponse) =>
              queueMicrotask(() =>
                window.dispatchEvent(
                  new MessageEvent("message", { data, source: runtime }),
                ),
              );
            vi.spyOn(runtime, "postMessage").mockImplementation(((
              request: MermaidPreviewRequest,
            ) => {
              observedThemes.push(request.theme);
              reply({
                kind: "linger.mermaid.result",
                requestId: request.requestId,
                svg: '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="40" /></svg>',
              });
            }) as Window["postMessage"]);
            reply({ kind: "linger.mermaid.ready" });
          }
        }
      }
    });
    observer.observe(document.body, { childList: true });

    try {
      render(
        <InlineMermaidBlock
          code={"graph TD\n  A-->B"}
          copied={false}
          copyLabel="Copy code"
          lineCount={2}
          onCopy={vi.fn()}
        />,
      );

      await waitFor(() => expect(observedThemes).toEqual(["neutral"]));

      document.documentElement.dataset.theme = "dark";

      await waitFor(() => expect(observedThemes).toEqual(["neutral", "dark"]));
    } finally {
      observer.disconnect();
    }
  });

  it("debounces streaming code updates and aborts superseded in-flight renders", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let resolveFirst!: (svg: string) => void;
    const renderSpy = vi
      .spyOn(mermaidAdapter, "renderMermaidSvg")
      .mockImplementationOnce((_source, options) => {
        if (options?.signal) signals.push(options.signal);
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockImplementationOnce((_source, options) => {
        if (options?.signal) signals.push(options.signal);
        return Promise.resolve(
          '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg"><rect width="100" height="40" /></svg>',
        );
      });

    const { container, rerender, unmount } = render(
      <InlineMermaidBlock
        code={"graph TD\n  A"}
        copied={false}
        copyLabel="Copy code"
        lineCount={2}
        onCopy={vi.fn()}
      />,
    );

    // Rapid streaming updates before the debounce deadline coalesce into one render.
    act(() => {
      vi.advanceTimersByTime(INLINE_MERMAID_DEBOUNCE_MS / 2);
    });
    rerender(
      <InlineMermaidBlock
        code={"graph TD\n  A-->B"}
        copied={false}
        copyLabel="Copy code"
        lineCount={2}
        onCopy={vi.fn()}
      />,
    );
    expect(renderSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(INLINE_MERMAID_DEBOUNCE_MS);
    });
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenLastCalledWith(
      "graph TD\n  A-->B",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(signals[0]?.aborted).toBe(false);

    // A later token arriving while the first render is in flight aborts it.
    rerender(
      <InlineMermaidBlock
        code={"graph TD\n  A-->B\n  B-->C"}
        copied={false}
        copyLabel="Copy code"
        lineCount={3}
        onCopy={vi.fn()}
      />,
    );
    expect(signals[0]?.aborted).toBe(true);

    // Late resolution from the aborted first render must be ignored.
    await act(async () => {
      resolveFirst(
        '<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><circle r="5" /></svg>',
      );
      await Promise.resolve();
    });
    expect(
      container.querySelector(".message-mermaid-canvas circle"),
    ).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(INLINE_MERMAID_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(renderSpy).toHaveBeenLastCalledWith(
      "graph TD\n  A-->B\n  B-->C",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(
      container.querySelector(".message-mermaid-canvas rect"),
    ).not.toBeNull();

    unmount();
  });
});
