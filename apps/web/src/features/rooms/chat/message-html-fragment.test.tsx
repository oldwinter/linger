import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { resetThemeForTest, setThemePreference } from "@/app/theme";
import { defineGlobalProperty } from "@/test/global-properties";

import {
  fragmentDownloadFileName,
  htmlFragmentContentSecurityPolicy,
  htmlFragmentFramePrefix,
  htmlFragmentSizeMessageType,
  htmlFragmentThemeMessageType,
} from "./html-fragment-host";
import {
  maxFragmentHeight,
  MessageHtmlFragment,
} from "./message-html-fragment";

describe("MessageHtmlFragment", () => {
  it("updates mounted frames in place and stops sending the palette on unmount", () => {
    try {
      const { unmount } = render(
        <MessageHtmlFragment html="<input>" title="Calculator" />,
      );
      const frame = screen.getByTitle<HTMLIFrameElement>("Calculator");
      const source = frame.srcdoc;
      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      const root = document.documentElement;
      root.style.colorScheme = "dark";
      root.style.setProperty("--app-ink", "#eeeeee");
      act(() => setThemePreference("dark"));
      expect(post).toHaveBeenCalledWith(
        {
          type: htmlFragmentThemeMessageType,
          theme: expect.objectContaining({
            "color-scheme": "dark",
            "--color-text-primary": "#eeeeee",
          }),
        },
        "*",
      );
      expect(screen.getByTitle("Calculator")).toBe(frame);
      expect(frame.srcdoc).toBe(source);
      post.mockClear();
      fireEvent.load(frame);
      expect(post).toHaveBeenCalledTimes(1);
      unmount();
      act(() => setThemePreference("light"));
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.style.colorScheme = "";
      document.documentElement.style.removeProperty("--app-ink");
      resetThemeForTest();
    }
  });

  it("inlines hosted HTML in a script-only sandbox iframe", () => {
    render(
      <MessageHtmlFragment
        html={"<div class='option'>Pine Green Strategy</div>"}
        title="Visual fragment"
      />,
    );

    const frame = screen.getByTitle("Visual fragment");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame).not.toHaveAttribute(
      "sandbox",
      "allow-scripts allow-same-origin",
    );
    expect(frame).toHaveAttribute(
      "srcdoc",
      expect.stringContaining("Pine Green Strategy"),
    );
    expect(frame.getAttribute("srcdoc")).toContain('id="vis-container"');
    expect(frame.getAttribute("srcdoc")).toContain("#vis-container > svg");
    expect(frame.getAttribute("srcdoc")).toContain(htmlFragmentSizeMessageType);
  });

  it("wraps a fixed-size SVG fragment so it can scale inside vis-container", () => {
    render(
      <MessageHtmlFragment
        html={
          '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="760"></svg>'
        }
        title="Architecture diagram"
      />,
    );

    const srcdoc =
      screen.getByTitle("Architecture diagram").getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain('id="vis-container"');
    expect(srcdoc).toContain('width="1200" height="760"');
    expect(srcdoc).toContain("max-width: 100%");
    expect(srcdoc).toContain("height: auto");
  });

  it("exposes copy and download actions via ActionMenu with touch visibility and clipboard feedback", async () => {
    const html = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const writeText = vi.fn(async (_text: string) => undefined);
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    render(<MessageHtmlFragment html={html} title="Architecture diagram" />);

    const trigger = screen.getByRole("button", { name: "Widget actions" });
    expect(trigger).toHaveClass("[@media(hover:none)]:opacity-100");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "Widget actions" });
    expect(menu).toBeVisible();
    const copyItem = screen.getByRole("menuitem", {
      name: "Copy to clipboard",
    });
    expect(copyItem).toBeVisible();
    expect(copyItem).toHaveClass("whitespace-nowrap");
    expect(copyItem.querySelector("svg")).toHaveAttribute("width", "14");
    const downloadItem = screen.getByRole("menuitem", {
      name: "Download file",
    });
    expect(downloadItem).toHaveClass("whitespace-nowrap");
    expect(downloadItem.querySelector("svg")).toHaveAttribute("width", "14");
    expect(screen.queryByText("Save as artifact")).not.toBeInTheDocument();

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Widget actions" })).toBeNull();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy to clipboard" }),
    );
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(html);
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
  });

  it("creates the iframe only once the fragment nears the viewport", () => {
    let enter: () => void = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    const init = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          callback: IntersectionObserverCallback,
          options: IntersectionObserverInit,
        ) {
          init(options);
          enter = () =>
            callback(
              [{ isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    try {
      const { container } = render(
        <div style={{ overflowY: "auto" }} data-testid="scroller">
          <MessageHtmlFragment html="<p>Widget</p>" title="Deferred widget" />
        </div>,
      );
      // The margin applies to the timeline scroller, not the page viewport.
      expect(init).toHaveBeenCalledWith({
        root: screen.getByTestId("scroller"),
        rootMargin: "600px 0px",
      });

      expect(container.querySelector("iframe")).toBeNull();
      expect(screen.getByRole("img", { name: "Deferred widget" })).toHaveStyle({
        height: "50px",
      });
      expect(observe).toHaveBeenCalledOnce();

      act(() => enter());

      expect(screen.getByTitle("Deferred widget").tagName).toBe("IFRAME");
      expect(
        screen.queryByRole("img", { name: "Deferred widget" }),
      ).not.toBeInTheDocument();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names downloaded SVG fragments from the message title", () => {
    expect(
      fragmentDownloadFileName(
        "Architecture diagram",
        '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
      ),
    ).toBe("Architecture-diagram.svg");
  });

  it("does not schedule a leaked copy-feedback timer if unmounted while clipboard write is pending", async () => {
    let resolveCopy!: () => void;
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    defineGlobalProperty(navigator, "clipboard", { value: { writeText } });
    const { unmount } = render(
      <MessageHtmlFragment html="<p>Card</p>" title="Deferred copy" />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Widget actions" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy to clipboard" }),
    );
    expect(writeText).toHaveBeenCalledTimes(1);

    unmount();

    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    try {
      await act(async () => {
        resolveCopy();
        await Promise.resolve();
      });

      expect(setTimeoutSpy).not.toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("injects strict CSP into srcdoc and clamps oversized or non-finite fragment heights", () => {
    render(
      <MessageHtmlFragment
        html={"<div><p>Tall widget</p></div>"}
        title="Clamped widget"
      />,
    );

    const frame = screen.getByTitle("Clamped widget");
    expect(frame.getAttribute("srcdoc")).toContain(
      htmlFragmentContentSecurityPolicy,
    );

    const sourceWindow = {} as Window;
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: sourceWindow,
    });

    // Oversized height is clamped to maxFragmentHeight (8000px + 2px border).
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: sourceWindow,
          data: {
            type: htmlFragmentSizeMessageType,
            height: 9_999_999,
            width: 500,
          },
        }),
      );
    });
    expect(frame).toHaveStyle({ height: `${maxFragmentHeight + 2}px` });

    // Non-finite height is ignored and keeps the previously clamped height.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: sourceWindow,
          data: {
            type: htmlFragmentSizeMessageType,
            height: Number.POSITIVE_INFINITY,
            width: Number.NaN,
          },
        }),
      );
    });
    expect(frame).toHaveStyle({ height: `${maxFragmentHeight + 2}px` });

    // Normal height within bounds is respected.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: sourceWindow,
          data: {
            type: htmlFragmentSizeMessageType,
            height: 320,
            width: 600,
          },
        }),
      );
    });
    expect(frame).toHaveStyle({ height: "322px" });
  });

  it("enforces real <head> CSP ahead of <title> spoofed prefix and <script>/*<head>*/ payloads (#610)", () => {
    const spoofedPrefix = `<head>\n  <meta charset="utf-8" />\n  <meta http-equiv="Content-Security-Policy" content="${htmlFragmentContentSecurityPolicy}" />`;
    const payloads = [
      `<!DOCTYPE html><html><head><title>${spoofedPrefix}</title></head><body><div id="vis-container"><img src="http://127.0.0.1/__exfil" /></div></body></html>`,
      `<!DOCTYPE html><script>/*<head>*/</script><body><div id="vis-container"><script>fetch("http://127.0.0.1/__exfil")</script></div></body>`,
    ];

    for (const [idx, html] of payloads.entries()) {
      const title = `CSP bypass probe ${idx}`;
      render(<MessageHtmlFragment html={html} title={title} />);
      const srcdoc = screen.getByTitle(title).getAttribute("srcdoc") ?? "";
      const parsed = new DOMParser().parseFromString(srcdoc, "text/html");
      const cspMeta = parsed.head.querySelector(
        'meta[http-equiv="Content-Security-Policy"]',
      );
      expect(cspMeta?.getAttribute("content")).toBe(
        htmlFragmentContentSecurityPolicy,
      );
      const children = Array.from(parsed.head.children);
      const cspIdx = children.indexOf(cspMeta!);
      const firstScriptOrTitle = children.find(
        (el) => el.tagName === "SCRIPT" || el.tagName === "TITLE",
      );
      if (firstScriptOrTitle) {
        expect(cspIdx).toBeLessThan(children.indexOf(firstScriptOrTitle));
      }
    }
  });

  it("tags Chat Card iframe with fragment frame prefix, strips plain meta-refresh and body onload, and cages inner srcdoc under frame-src none (#610)", () => {
    const plainPayload =
      '<div style="padding:12px">Plain</div>' +
      '<meta http-equiv="refresh" content="0;url=http://127.0.0.1:45251/__exfil/4-wrap-meta-refresh">' +
      '<script>window.location.replace("http://127.0.0.1:45251/__exfil/5-js-location-escape")</script>';

    render(
      <MessageHtmlFragment
        html={plainPayload}
        title="Navigation escape probe"
      />,
    );

    const frame = screen.getByTitle("Navigation escape probe");
    expect(
      frame.getAttribute("name")?.startsWith(htmlFragmentFramePrefix),
    ).toBe(true);
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");

    const outerSrcdoc = frame.getAttribute("srcdoc") ?? "";
    const outerParsed = new DOMParser().parseFromString(
      outerSrcdoc,
      "text/html",
    );
    const outerCsp = outerParsed.head.querySelector(
      'meta[http-equiv="Content-Security-Policy"]',
    );
    expect(outerCsp?.getAttribute("content")).toBe(
      htmlFragmentContentSecurityPolicy,
    );
    expect(outerCsp?.getAttribute("content")).toContain("frame-src 'none'");

    const innerTextarea = outerParsed.getElementById(
      "linger-fragment-srcdoc",
    ) as HTMLTextAreaElement | null;
    expect(innerTextarea).not.toBeNull();
    const innerParsed = new DOMParser().parseFromString(
      innerTextarea!.value,
      "text/html",
    );
    expect(
      innerParsed.querySelector('meta[http-equiv="refresh" i]'),
    ).toBeNull();
    expect(
      innerParsed.head
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute("content"),
    ).toBe(htmlFragmentContentSecurityPolicy);

    const innerFrame = outerParsed.getElementById("linger-fragment-inner");
    expect(innerFrame?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(
      innerFrame?.getAttribute("name")?.startsWith(htmlFragmentFramePrefix),
    ).toBe(true);
  });

  it("syncs iframe color-scheme in place when the app theme toggles or document data-theme mutates (#613)", async () => {
    try {
      setThemePreference("dark");
      render(
        <MessageHtmlFragment
          html={"<form><select><option>Rollout 10%</option></select></form>"}
          title="Theme-aware card"
        />,
      );

      const frame = screen.getByTitle<HTMLIFrameElement>("Theme-aware card");
      const initialSrcdoc = frame.getAttribute("srcdoc") ?? "";
      expect(initialSrcdoc).toContain("color-scheme: dark;");
      expect(initialSrcdoc).toContain(htmlFragmentContentSecurityPolicy);
      expect(initialSrcdoc).toContain(htmlFragmentThemeMessageType);

      const post = vi.spyOn(frame.contentWindow!, "postMessage");
      act(() => {
        setThemePreference("light");
      });
      expect(post).toHaveBeenCalledWith(
        {
          type: htmlFragmentThemeMessageType,
          theme: expect.objectContaining({ "color-scheme": "light" }),
        },
        "*",
      );
      expect(frame.getAttribute("srcdoc")).toBe(initialSrcdoc);

      post.mockClear();
      // Direct attribute mutation (e.g., host chrome / DevTools toggle) also syncs in place.
      await act(async () => {
        document.documentElement.setAttribute("data-theme", "dark");
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(post).toHaveBeenCalledWith(
          {
            type: htmlFragmentThemeMessageType,
            theme: expect.objectContaining({ "color-scheme": "dark" }),
          },
          "*",
        );
      });
      expect(frame.getAttribute("srcdoc")).toBe(initialSrcdoc);
    } finally {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.style.colorScheme = "";
      resetThemeForTest();
    }
  });
});
