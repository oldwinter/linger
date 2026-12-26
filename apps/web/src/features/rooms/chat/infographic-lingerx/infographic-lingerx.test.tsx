import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { MessageMarkdown } from "../message-markdown";
import { sourceBlock } from "../quote-reply";
import {
  copyOrDownloadInfographicPng,
  createStandaloneInfographicSvg,
  downloadInfographicSvg,
  rasterizeInfographicPngBlob,
  resolveInfographicExportBackground,
} from "./infographic-export";
import {
  createOfflineInfographicResourceLoader,
  EMPTY_FALLBACK_ICON_SVG,
  isExternalResourceReference,
  resolveLocalInfographicIconSvg,
} from "./infographic-icon-registry";
import * as infographicAdapter from "./infographic-preview-adapter";
import {
  hasExplicitInfographicTheme,
  prepareInfographicSource,
  renderInfographicSvg,
  sanitizeInfographicSvg,
} from "./infographic-preview-adapter";
import {
  infographicPreviewMaxSourceLength,
  type InfographicPreviewRequest,
  type InfographicPreviewResponse,
} from "./infographic-preview-protocol";
import {
  INLINE_INFOGRAPHIC_DEBOUNCE_MS,
  InlineInfographicBlock,
} from "./inline-infographic-block";

const SAMPLE_VALID_DSL = [
  "infographic list-row-horizontal-icon-arrow",
  "data",
  "  title Release Pipeline",
  "  items",
  "    - label Design",
  "      desc Architecture & tokens",
  "      icon rocket",
  "    - label Verify",
  "      desc Offline zero-network gate",
  "      icon shield",
].join("\n");

const SAMPLE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 320" width="760" height="320"><defs><symbol id="icon-rocket" viewBox="0 0 24 24"><path d="M4 20 L20 4" stroke="currentColor" /></symbol></defs><g><use href="#icon-rocket" /><foreignObject x="20" y="20" width="240" height="40"><span xmlns="http://www.w3.org/1999/xhtml" style="color: #1a1918; font-size: 16px;">Release Pipeline</span></foreignObject></g></svg>';

function serveInfographicRuntime(
  answer: (request: InfographicPreviewRequest) => string | Error,
) {
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (
          node instanceof HTMLIFrameElement &&
          node.title === "Infographic rendering runtime"
        ) {
          const runtime = node.contentWindow!;
          const reply = (data: InfographicPreviewResponse) =>
            queueMicrotask(() =>
              window.dispatchEvent(
                new MessageEvent("message", { data, source: runtime }),
              ),
            );
          vi.spyOn(runtime, "postMessage").mockImplementation(((
            request: InfographicPreviewRequest,
          ) => {
            const result = answer(request);
            reply(
              result instanceof Error
                ? {
                    error: result.message,
                    kind: "linger.infographic.error",
                    requestId: request.requestId,
                  }
                : {
                    kind: "linger.infographic.result",
                    requestId: request.requestId,
                    svg: result,
                  },
            );
          }) as Window["postMessage"]);
          reply({ kind: "linger.infographic.ready" });
        }
      }
    }
  });
  observer.observe(document.body, { childList: true });
  onTestFinished(() => observer.disconnect());
}

describe("Infographic LingerX (A11)", () => {
  afterEach(() => {
    clearToasts();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.themeVariant;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("Offline icon registry & zero outbound network proof", () => {
    it("resolves common keywords to local Hugeicons SVGs and degrades misses with zero fetch/XHR/Image calls", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const xhrOpenSpy = vi.spyOn(XMLHttpRequest.prototype, "open");
      const externalImages: string[] = [];
      const OriginalImage = globalThis.Image;
      vi.stubGlobal(
        "Image",
        class SpyImage extends OriginalImage {
          override set src(value: string) {
            if (/^https?:\/\//i.test(value)) {
              externalImages.push(value);
            }
            super.src = value;
          }
        },
      );

      try {
        const loader = createOfflineInfographicResourceLoader((svg) => svg);

        const rocket = await loader({ data: "rocket", source: "custom" });
        const prefixed = await loader({
          data: "mdi/shield-check",
          source: "custom",
        });
        const miss = await loader({
          data: "nonexistent-custom-icon-xyz",
          source: "custom",
        });
        const remoteBlocked = await loader({
          data: "https://www.weavefox.cn/api/open/v1/icon?text=rocket",
          source: "custom",
        });

        expect(rocket).toContain("<svg");
        expect(rocket).toContain("<path");
        expect(prefixed).toContain("<svg");
        expect(prefixed).toContain("<path");
        // Misses return the empty local SVG fallback (never null) so @antv/infographic never calls weavefox.cn.
        expect(miss).toBe(EMPTY_FALLBACK_ICON_SVG);
        expect(remoteBlocked).toBe(EMPTY_FALLBACK_ICON_SVG);

        expect(resolveLocalInfographicIconSvg("lucide:chart-line")).toContain(
          "<path",
        );
        expect(
          isExternalResourceReference(
            "https://www.weavefox.cn/api/open/v1/icon?text=foo",
          ),
        ).toBe(true);
        expect(isExternalResourceReference("ref:search:rocket")).toBe(true);
        expect(
          isExternalResourceReference("ref:remote:https://a.com/x.svg"),
        ).toBe(true);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(xhrOpenSpy).not.toHaveBeenCalled();
        expect(externalImages).toEqual([]);
      } finally {
        vi.stubGlobal("Image", OriginalImage);
      }
    });

    it("rejects prototype-chain keys without throwing and blocks forbidden URI schemes at the DSL boundary", async () => {
      const loader = createOfflineInfographicResourceLoader((svg) => svg);

      for (const protoKey of [
        "constructor",
        "__proto__",
        "toString",
        "valueOf",
        "mdi/constructor",
        "class-constructor",
      ]) {
        expect(() => resolveLocalInfographicIconSvg(protoKey)).not.toThrow();
        expect(resolveLocalInfographicIconSvg(protoKey)).toBeNull();
        expect(await loader({ data: protoKey, source: "custom" })).toBe(
          EMPTY_FALLBACK_ICON_SVG,
        );
      }

      for (const forbiddenUri of [
        "data:image/svg+xml,<svg/>",
        "javascript:alert(1)",
        "vbscript:msgbox(1)",
        "blob:https://evil.example/id",
        "file:///etc/passwd",
        "ftp://evil.example/icon.svg",
      ]) {
        expect(isExternalResourceReference(forbiddenUri)).toBe(true);
        expect(resolveLocalInfographicIconSvg(forbiddenUri)).toBeNull();
      }

      const dslWithForbiddenIcons = [
        "infographic list-row-horizontal-icon-arrow",
        "data",
        "  items",
        "    - label One",
        "      icon data:image/svg+xml,<svg/>",
        "    - label Two",
        "      icon javascript:alert(1)",
        "    - label Three",
        "      icon vbscript:msgbox(1)",
        "    - label Four",
        "      icon blob:https://evil.example/id",
        "    - label Five",
        "      icon file:///etc/passwd",
        "    - label Six",
        "      icon ftp://evil.example/icon.svg",
      ].join("\n");
      const prepared = prepareInfographicSource(dslWithForbiddenIcons, "dark");
      expect(prepared).not.toContain("data:image/svg+xml");
      expect(prepared).not.toContain("javascript:");
      expect(prepared).not.toContain("vbscript:");
      expect(prepared).not.toContain("blob:");
      expect(prepared).not.toContain("file:///");
      expect(prepared).not.toContain("ftp://");
    });

    it("renders an infographic with icon fields while keeping fetch, XHR, and external Image spies strictly at 0", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const xhrOpenSpy = vi.spyOn(XMLHttpRequest.prototype, "open");
      const externalImages: string[] = [];
      const OriginalImage = globalThis.Image;
      vi.stubGlobal(
        "Image",
        class SpyImage extends OriginalImage {
          override set src(value: string) {
            if (/^https?:\/\//i.test(value)) {
              externalImages.push(value);
            }
            super.src = value;
          }
        },
      );

      serveInfographicRuntime(() => SAMPLE_SVG);

      try {
        render(
          <InlineInfographicBlock
            code={SAMPLE_VALID_DSL}
            copied={false}
            lineCount={10}
            onCopy={vi.fn()}
          />,
        );

        await waitFor(() => {
          expect(
            screen.getByTestId("infographic-canvas").querySelector("svg"),
          ).not.toBeNull();
        });

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(xhrOpenSpy).not.toHaveBeenCalled();
        expect(externalImages).toEqual([]);
      } finally {
        vi.stubGlobal("Image", OriginalImage);
      }
    });
  });

  describe("XSS sanitization & DoS bounds", () => {
    it("strips scripts, event handlers, dangerous URIs, external image/use refs, external CSS url(), and unsafe foreignObject payloads", () => {
      const hostileSvg = `
        <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 200" onload="alert(1)">
          <style>
            @import url("https://evil.example/a.css");
            .bad { background-image: url("https://evil.example/pixel.png"); fill: url(#okGrad); }
          </style>
          <defs>
            <linearGradient id="okGrad"><stop offset="0%" stop-color="#3b82f6" /></linearGradient>
            <symbol id="local-icon" viewBox="0 0 24 24"><path d="M0 0h24" /></symbol>
          </defs>
          <script>alert("xss")</script>
          <rect width="100" height="40" onclick="alert(2)" fill="url(https://evil.example/leak)" />
          <image href="https://evil.example/tracker.png" width="20" height="20" />
          <image xlink:href="javascript:alert(3)" width="20" height="20" />
          <image href="data:text/html,<script>alert(4)</script>" width="20" height="20" />
          <use href="https://evil.example/sprite.svg#x" />
          <use href="#local-icon" />
          <foreignObject x="10" y="10" width="200" height="40">
            <span xmlns="http://www.w3.org/1999/xhtml" style="color: #111; background-image: url(https://evil.example/bg.png)" onclick="alert(5)">
              Safe Label
              <script>alert(6)</script>
              <img src="https://evil.example/img.png" onerror="alert(7)" />
              <iframe src="https://evil.example/frame"></iframe>
            </span>
          </foreignObject>
          <a href="vbscript:msgbox(1)"><text>Link</text></a>
        </svg>
      `;

      const sanitized = sanitizeInfographicSvg(hostileSvg);
      expect(sanitized).toContain("Safe Label");
      expect(sanitized).toContain('href="#local-icon"');
      expect(sanitized).not.toContain("<script");
      expect(sanitized).not.toContain("onload");
      expect(sanitized).not.toContain("onclick");
      expect(sanitized).not.toContain("onerror");
      expect(sanitized).not.toContain("javascript:");
      expect(sanitized).not.toContain("vbscript:");
      expect(sanitized).not.toContain("data:text/html");
      expect(sanitized).not.toContain("https://evil.example");
      expect(sanitized).not.toContain("@import");
      expect(sanitized).not.toContain("<iframe");
      expect(sanitized).not.toContain("<img");
      expect(sanitized).not.toContain("<image");
      expect(sanitized).not.toContain("<style");
    });

    it("strips all <style> tags, background shorthand, CSS backslash escapes, CSS comments, and image-set/cross-fade/src/element exfiltration while allowing url(#id)", () => {
      const cssEgressSvg = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" style="background: #fff; background-color: #121316;">
          <style>body { display: none !important; }</style>
          <style>@\\69 mport url("https://evil.example/escaped.css");</style>
          <style>@font-face { font-family: leak; src: url("https://evil.example/font.woff2"); }</style>
          <defs>
            <linearGradient id="okGrad"><stop offset="0%" stop-color="#3b82f6" /></linearGradient>
          </defs>
          <rect id="keep-grad" width="80" height="40" fill="url(#okGrad)" style="fill: url(#okGrad); background: \\75\\72\\6c('https://evil.example/leak.png')" />
          <rect id="escape-style" width="80" height="40" style="fill: u\\72 l(https://evil.example/x); background-color: \\75\\72\\6c(https://evil.example/y)" />
          <rect id="comment-style" width="80" height="40" style="fill: /* comment */ url(#okGrad); color: #fff" />
          <rect id="imageset-style" width="80" height="40" style="color: image-set('https://evil.example/a.png' 1x); stroke: -webkit-image-set('https://evil.example/b.png' 1x)" />
          <rect id="other-fns" width="80" height="40" style="fill: cross-fade(url(#okGrad), #000); stroke: src('https://evil.example/c.png'); color: element(#x)" />
          <rect id="schemes" width="80" height="40" fill="url(//evil.example/p.svg#a)" stroke="url(blob:https://evil.example/1)" />
          <foreignObject x="10" y="10" width="200" height="40">
            <span xmlns="http://www.w3.org/1999/xhtml" style="background: image-set('https://evil.example/fo.png' 1x); background-color: #121316; color: #f5f5f7">
              Clean Text
            </span>
          </foreignObject>
        </svg>
      `;

      const sanitized = sanitizeInfographicSvg(cssEgressSvg);
      expect(sanitized).toContain("Clean Text");
      expect(sanitized).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(sanitized).toContain('fill="url(#okGrad)"');
      expect(sanitized).toContain("background-color: #121316");
      expect(sanitized).not.toContain("<style");
      expect(sanitized).not.toContain("display: none");
      expect(sanitized).not.toContain("@font-face");
      expect(sanitized).not.toContain("evil.example");
      expect(sanitized).not.toContain("image-set");
      expect(sanitized).not.toContain("cross-fade");
      expect(sanitized).not.toContain("element(");
      expect(sanitized).not.toContain("/*");
      expect(sanitized).not.toContain("\\75");
      expect(sanitized).not.toContain("u\\72");
      expect(sanitized).not.toMatch(/(?:^|[;\s"])background\s*:/);
    });

    it("enforces <= 64 KiB source length limit and <= 5s render timeout with iframe teardown", async () => {
      const oversized = "a".repeat(infographicPreviewMaxSourceLength + 1);
      await expect(renderInfographicSvg(oversized)).rejects.toThrow(
        "Infographic source is too large to preview safely.",
      );

      vi.useFakeTimers();
      const pending = renderInfographicSvg(SAMPLE_VALID_DSL, {
        renderTimeoutMs: 5_000,
      });
      const rejection = expect(pending).rejects.toThrow(
        "Infographic preview exceeded the execution time limit.",
      );
      const frame = document.querySelector<HTMLIFrameElement>(
        'iframe[title="Infographic rendering runtime"]',
      );
      expect(frame).not.toBeNull();
      expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");

      window.dispatchEvent(
        new MessageEvent("message", {
          data: { kind: "linger.infographic.ready" },
          source: frame!.contentWindow,
        }),
      );

      await vi.advanceTimersByTimeAsync(5_000);
      await rejection;
      expect(document.body).not.toContainElement(frame);
    });
  });

  describe("PM-009 theme detection, streaming debounce & theme reactivity", () => {
    it("detects both bare 'theme' blocks and 'theme <name>' declarations without duplication and strips external URLs", () => {
      expect(
        hasExplicitInfographicTheme("infographic foo\ntheme\n  palette warm"),
      ).toBe(true);
      expect(
        hasExplicitInfographicTheme("infographic foo\ntheme dark\ndata"),
      ).toBe(true);
      expect(hasExplicitInfographicTheme(SAMPLE_VALID_DSL)).toBe(false);

      const injectedLight = prepareInfographicSource(SAMPLE_VALID_DSL, "light");
      expect(injectedLight).toContain("\ntheme linger-light");

      const injectedBlack = prepareInfographicSource(SAMPLE_VALID_DSL, "black");
      expect(injectedBlack).toContain("\ntheme linger-black");

      const withExplicitTheme = `${SAMPLE_VALID_DSL}\ntheme dark`;
      expect(
        prepareInfographicSource(withExplicitTheme, "light"),
      ).not.toContain("linger-light");

      const withRemoteIcon = [
        "infographic list-row-horizontal-icon-arrow",
        "data",
        "  items",
        "    - label LeakTest",
        "      icon https://www.weavefox.cn/api/open/v1/icon?text=leak",
        "    - label SearchTest",
        "      icon ref:search:rocket",
      ].join("\n");
      const prepared = prepareInfographicSource(withRemoteIcon, "dark");
      expect(prepared).not.toContain("weavefox.cn");
      expect(prepared).not.toContain("ref:search:");
    });

    it("debounces streaming updates by 300ms without error flash while streaming, then degrades calmly on completed invalid DSL", async () => {
      vi.useFakeTimers();
      const renderSpy = vi
        .spyOn(infographicAdapter, "renderInfographicSvg")
        .mockRejectedValue(new Error("Incomplete syntax"));

      const { rerender } = render(
        <InlineInfographicBlock
          code="infographic list-row"
          copied={false}
          lineCount={1}
          onCopy={vi.fn()}
          streaming
        />,
      );

      // Rapid updates before 300ms debounce coalesce into a single render.
      act(() => {
        vi.advanceTimersByTime(INLINE_INFOGRAPHIC_DEBOUNCE_MS / 2);
      });
      rerender(
        <InlineInfographicBlock
          code={"infographic list-row\ndata"}
          copied={false}
          lineCount={2}
          onCopy={vi.fn()}
          streaming
        />,
      );
      expect(renderSpy).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(INLINE_INFOGRAPHIC_DEBOUNCE_MS);
        await Promise.resolve();
      });
      expect(renderSpy).toHaveBeenCalledTimes(1);
      // Still streaming: NEVER show error fallback notice.
      expect(screen.queryByTestId("infographic-fallback-notice")).toBeNull();
      expect(screen.getByTestId("infographic-loading")).toBeInTheDocument();

      // Streaming finishes with invalid DSL -> calm restrained non-alarm fallback.
      rerender(
        <InlineInfographicBlock
          code={"infographic list-row\ndata"}
          copied={false}
          lineCount={2}
          onCopy={vi.fn()}
          streaming={false}
        />,
      );

      await act(async () => {
        vi.advanceTimersByTime(INLINE_INFOGRAPHIC_DEBOUNCE_MS);
        await Promise.resolve();
      });

      expect(
        screen.getByTestId("infographic-fallback-notice"),
      ).toHaveTextContent("Infographic syntax is incomplete — showing source");
      expect(
        document.querySelector("code.language-infographic"),
      ).toHaveTextContent("infographic list-row");
    });

    it("redraws immediately when switching Light -> Town Dark -> Pure Black OLED", async () => {
      document.documentElement.dataset.theme = "light";
      const observedThemes: string[] = [];
      serveInfographicRuntime((request) => {
        observedThemes.push(request.theme);
        return SAMPLE_SVG;
      });

      render(
        <InlineInfographicBlock
          code={SAMPLE_VALID_DSL}
          copied={false}
          lineCount={10}
          onCopy={vi.fn()}
        />,
      );

      await waitFor(() => expect(observedThemes).toEqual(["light"]));

      document.documentElement.dataset.theme = "dark";
      await waitFor(() => expect(observedThemes).toEqual(["light", "dark"]));

      document.documentElement.dataset.themeVariant = "black";
      await waitFor(() =>
        expect(observedThemes).toEqual(["light", "dark", "black"]),
      );
    });
  });

  describe("Zoom/Pan, zero scroll hijack, fullscreen modal focus trap & a11y", () => {
    it("supports zoom (20%-500%), pan, conditional reset, non-hijacking wheel, tabular-nums, unique aria-labels, and zero animate-pulse / inverted voice-risk", async () => {
      serveInfographicRuntime(() => SAMPLE_SVG);
      const onCopy = vi.fn();

      const { container } = render(
        <InlineInfographicBlock
          code={SAMPLE_VALID_DSL}
          copied={false}
          lineCount={10}
          onCopy={onCopy}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("infographic-canvas").querySelector("svg"),
        ).not.toBeNull();
      });

      // Reset button hidden at default 100% / (0, 0).
      expect(screen.queryByTestId("infographic-reset-btn")).toBeNull();
      const zoomPct = screen.getByTestId("infographic-zoom-pct");
      expect(zoomPct).toHaveTextContent("100%");
      expect(zoomPct.className).toContain("tabular-nums");

      // Zoom in (x1.2 => 120%) shows reset button.
      fireEvent.click(
        screen.getByRole("button", { name: "Zoom in infographic" }),
      );
      expect(zoomPct).toHaveTextContent("120%");
      expect(screen.getByTestId("infographic-reset-btn")).toBeVisible();

      // Plain vertical wheel MUST NOT be prevented or change zoom.
      const viewport = screen.getByTestId("infographic-viewport");
      const plainWheel = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -100,
      });
      act(() => {
        viewport.dispatchEvent(plainWheel);
      });
      expect(plainWheel.defaultPrevented).toBe(false);
      expect(zoomPct).toHaveTextContent("120%");

      // Ctrl + wheel zooms and prevents browser page zoom.
      const ctrlWheel = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        ctrlKey: true,
        deltaY: -100,
      });
      act(() => {
        viewport.dispatchEvent(ctrlWheel);
      });
      expect(ctrlWheel.defaultPrevented).toBe(true);
      expect(zoomPct).toHaveTextContent("132%");

      // Reset restores 100% and hides reset button.
      fireEvent.click(screen.getByTestId("infographic-reset-btn"));
      expect(zoomPct).toHaveTextContent("100%");
      expect(screen.queryByTestId("infographic-reset-btn")).toBeNull();

      // Zoom out clamps at 20%.
      const zoomOutBtn = screen.getByRole("button", {
        name: "Zoom out infographic",
      });
      for (let i = 0; i < 15; i += 1) {
        fireEvent.click(zoomOutBtn);
      }
      expect(zoomPct).toHaveTextContent("20%");
      expect(zoomOutBtn).toBeDisabled();

      // Reset and zoom in to clamp at 500%.
      fireEvent.click(screen.getByTestId("infographic-reset-btn"));
      const zoomInBtn = screen.getByRole("button", {
        name: "Zoom in infographic",
      });
      for (let i = 0; i < 15; i += 1) {
        fireEvent.click(zoomInBtn);
      }
      expect(zoomPct).toHaveTextContent("500%");
      expect(zoomInBtn).toBeDisabled();

      // Pointer drag pans canvas and reveals reset button.
      fireEvent.click(screen.getByTestId("infographic-reset-btn"));
      fireEvent.pointerDown(viewport, {
        button: 0,
        clientX: 10,
        clientY: 10,
        pointerId: 1,
      });
      fireEvent.pointerMove(viewport, {
        clientX: 45,
        clientY: 30,
        pointerId: 1,
      });
      fireEvent.pointerUp(viewport, { pointerId: 1 });
      expect(
        screen.getByTestId("infographic-canvas").style.transform,
      ).toContain("translate3d(35px, 20px, 0)");
      expect(screen.getByTestId("infographic-reset-btn")).toBeVisible();

      // Unique descriptive aria-labels on every icon button, 0 animate-pulse, 0 inverted data-voice-risk="never".
      const buttons = Array.from(container.querySelectorAll("button"));
      const ariaLabels = buttons
        .map((btn) => btn.getAttribute("aria-label"))
        .filter((label): label is string => Boolean(label));
      expect(new Set(ariaLabels).size).toBe(ariaLabels.length);
      expect(container.querySelector(".animate-pulse")).toBeNull();
      expect(container.querySelector('[data-voice-risk="never"]')).toBeNull();

      // Copy source runs synchronously inside onClick.
      fireEvent.click(
        screen.getByRole("button", { name: "Copy infographic source" }),
      );
      expect(onCopy).toHaveBeenCalledOnce();
    });

    it("traps Tab/Shift+Tab including dialog root, yields to top-most modal, and restores opener focus on Escape", async () => {
      serveInfographicRuntime(() => SAMPLE_SVG);

      render(
        <InlineInfographicBlock
          code={SAMPLE_VALID_DSL}
          copied={false}
          lineCount={10}
          onCopy={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("infographic-canvas").querySelector("svg"),
        ).not.toBeNull();
      });

      const opener = screen.getByRole("button", {
        name: "Open fullscreen infographic preview",
      });
      opener.focus();
      fireEvent.click(opener);

      const dialog = screen.getByTestId("infographic-fullscreen-modal");
      expect(dialog).toHaveAttribute("role", "dialog");
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(dialog.querySelector(".animate-pulse")).toBeNull();
      expect(dialog.querySelector('[data-voice-risk="never"]')).toBeNull();

      const closeBtn = screen.getByRole("button", {
        name: "Close fullscreen infographic preview",
      });
      expect(closeBtn).toHaveAttribute("data-voice-close", "");

      // Tab from dialog root moves focus to first focusable control.
      dialog.focus();
      expect(document.activeElement).toBe(dialog);
      fireEvent.keyDown(window, { key: "Tab" });
      const modalButtons = Array.from(dialog.querySelectorAll("button"));
      expect(document.activeElement).toBe(modalButtons[0]);

      // Shift+Tab from dialog root moves focus to last focusable control.
      dialog.focus();
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(
        modalButtons[modalButtons.length - 1],
      );

      // Fullscreen wheel zooms x1.05 / x0.95.
      const stage = screen.getByTestId("infographic-fullscreen-stage");
      const wheelIn = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -100,
      });
      act(() => {
        stage.dispatchEvent(wheelIn);
      });
      expect(wheelIn.defaultPrevented).toBe(true);
      expect(
        screen.getByTestId("infographic-fullscreen-zoom-pct"),
      ).toHaveTextContent("105%");

      // Top-most modal yield: mount a higher alertdialog above our modal.
      const alertDialog = document.createElement("div");
      alertDialog.setAttribute("role", "alertdialog");
      alertDialog.setAttribute("aria-modal", "true");
      document.body.appendChild(alertDialog);
      let alertReceivedEscape = false;
      const onAlertEscape = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          alertReceivedEscape = true;
        }
      };
      window.addEventListener("keydown", onAlertEscape);

      fireEvent.keyDown(window, { key: "Escape" });
      // Must remain open and let the stacked alertdialog receive Escape without capture hijacking.
      expect(alertReceivedEscape).toBe(true);
      expect(
        screen.getByTestId("infographic-fullscreen-modal"),
      ).toBeInTheDocument();

      window.removeEventListener("keydown", onAlertEscape);
      alertDialog.remove();

      // IME composing Escape must be ignored.
      const composingEscape = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        isComposing: true,
        key: "Escape",
      });
      act(() => {
        window.dispatchEvent(composingEscape);
      });
      expect(
        screen.getByTestId("infographic-fullscreen-modal"),
      ).toBeInTheDocument();

      // A hidden <dialog open hidden> later in the DOM must NOT block closing the fullscreen modal.
      const hiddenDialog = document.createElement("dialog");
      hiddenDialog.setAttribute("open", "");
      hiddenDialog.setAttribute("hidden", "");
      document.body.appendChild(hiddenDialog);

      // Now Escape closes modal and restores focus to opener via queueMicrotask.
      fireEvent.keyDown(window, { key: "Escape" });
      hiddenDialog.remove();
      expect(screen.queryByTestId("infographic-fullscreen-modal")).toBeNull();
      await waitFor(() => {
        expect(document.activeElement).toBe(opener);
      });
    });
  });

  describe("Export SVG & 2x PNG (solid theme fill, synchronous Safari ClipboardItem, fallback download)", () => {
    it("exports sanitized standalone SVG with 0 external links and 0 scripts", () => {
      const standalone = createStandaloneInfographicSvg(
        `${SAMPLE_SVG}<script>alert(1)</script>`,
      );
      expect(standalone).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(standalone).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(standalone).not.toContain("<script");

      const createObjectURL = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:mock-svg");
      const revokeObjectURL = vi
        .spyOn(URL, "revokeObjectURL")
        .mockImplementation(() => {});
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});

      downloadInfographicSvg(SAMPLE_SVG);
      expect(createObjectURL).toHaveBeenCalledOnce();
      expect(clickSpy).toHaveBeenCalledOnce();
      revokeObjectURL.mockRestore();
    });

    it("paints solid Light / Town Dark / Pure Black OLED background fill on 2x canvas and preserves synchronous Safari ClipboardItem", async () => {
      expect(resolveInfographicExportBackground("light")).toBe("#ffffff");
      expect(resolveInfographicExportBackground("dark")).toBe("#121316");
      expect(resolveInfographicExportBackground("black")).toBe("#111111");

      const fillRectCalls: Array<{
        fillStyle: string;
        h: number;
        w: number;
      }> = [];
      const mockCtx = {
        drawImage: vi.fn(),
        fillRect: vi.fn(function (
          this: { fillStyle: string },
          _x: number,
          _y: number,
          w: number,
          h: number,
        ) {
          fillRectCalls.push({ fillStyle: this.fillStyle, h, w });
        }),
        fillStyle: "",
      };
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
        mockCtx as unknown as CanvasRenderingContext2D,
      );
      vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
        (cb) => {
          cb(new Blob(["png-bytes"], { type: "image/png" }));
        },
      );

      const OriginalImage = globalThis.Image;
      vi.stubGlobal(
        "Image",
        class MockDataImage {
          decoding = "async";
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          set src(_value: string) {
            queueMicrotask(() => this.onload?.());
          }
        },
      );

      try {
        const blob = await rasterizeInfographicPngBlob(SAMPLE_SVG, "black", 2);
        expect(blob.type).toBe("image/png");
        expect(fillRectCalls).toEqual([
          { fillStyle: "#111111", h: 640, w: 1520 },
        ]);

        // Synchronous Safari ClipboardItem check: clipboard.write MUST be invoked
        // synchronously before any await resolves.
        const writeMock = vi.fn().mockResolvedValue(undefined);
        const createdItems: Array<Record<string, unknown>> = [];
        const OriginalClipboardItem = globalThis.ClipboardItem;
        const originalClipboard = Object.getOwnPropertyDescriptor(
          navigator,
          "clipboard",
        );

        vi.stubGlobal(
          "ClipboardItem",
          class MockClipboardItem {
            constructor(items: Record<string, unknown>) {
              createdItems.push(items);
            }
          },
        );
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { write: writeMock },
        });

        try {
          const onCopied = vi.fn();
          copyOrDownloadInfographicPng({
            onCopied,
            svg: SAMPLE_SVG,
            theme: "dark",
          });

          // Must be called SYNCHRONOUSLY inside onClick!
          expect(writeMock).toHaveBeenCalledOnce();
          expect(createdItems[0]?.["image/png"]).toBeInstanceOf(Promise);
          await waitFor(() => expect(onCopied).toHaveBeenCalledOnce());

          // Fallback to download infographic@2x.png + restrained Toast when clipboard rejects.
          writeMock.mockRejectedValueOnce(new Error("Clipboard denied"));
          const createObjectURL = vi
            .spyOn(URL, "createObjectURL")
            .mockReturnValue("blob:mock-png");
          const clickSpy = vi
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(() => {});
          const onFallbackDownloaded = vi.fn();

          copyOrDownloadInfographicPng({
            onFallbackDownloaded,
            svg: SAMPLE_SVG,
            theme: "light",
          });

          await waitFor(() =>
            expect(onFallbackDownloaded).toHaveBeenCalledOnce(),
          );
          expect(createObjectURL).toHaveBeenCalled();
          expect(clickSpy).toHaveBeenCalled();
          expect(
            getToastsSnapshot().some((toast) =>
              toast.message.includes("infographic@2x.png"),
            ),
          ).toBe(true);
        } finally {
          vi.stubGlobal("ClipboardItem", OriginalClipboardItem);
          if (originalClipboard) {
            Object.defineProperty(navigator, "clipboard", originalClipboard);
          }
        }
      } finally {
        vi.stubGlobal("Image", OriginalImage);
      }
    });
  });

  describe("Quote reply & MessageMarkdown integration", () => {
    it("maps fenced infographic blocks to kind='diagram' in quote-reply.ts", () => {
      const raw = `\`\`\`infographic\n${SAMPLE_VALID_DSL}\n\`\`\``;
      const message: TeamHubMessage = {
        attachments: [],
        author: {
          display_name: "Architect",
          id: "agent-1",
          kind: "agent",
          tenant_id: "tenant-1",
        },
        created_at: "2026-12-26T00:00:00Z",
        id: "msg-1",
        message_kind: "conversation",
        raw_message: raw,
        room_id: "room-1",
        segments: [{ content: raw, type: "text" }],
        tenant_id: "tenant-1",
      };

      const block = sourceBlock(message, 0);
      expect(block).toMatchObject({
        kind: "diagram",
        markdown: raw,
        messageId: "msg-1",
        start: 0,
      });
    });

    it("mounts InlineInfographicBlock lazily from MessageMarkdown for fenced infographic blocks", async () => {
      serveInfographicRuntime(() => SAMPLE_SVG);

      render(
        <MessageMarkdown
          authorKind="agent"
          body={`\`\`\`infographic\n${SAMPLE_VALID_DSL}\n\`\`\``}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("inline-infographic-block"),
        ).toBeInTheDocument();
      });
      await waitFor(() => {
        expect(
          screen.getByTestId("infographic-canvas").querySelector("svg"),
        ).not.toBeNull();
      });
    });
  });
  describe("Live preview updates and cancellation", () => {
    const props = { copied: false, lineCount: 10, onCopy: vi.fn() };
    const open = () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: "Open fullscreen infographic preview",
        }),
      );
    const download = "Download infographic SVG";
    async function setup() {
      serveInfographicRuntime(() => SAMPLE_SVG);
      const view = render(
        <InlineInfographicBlock {...props} code={SAMPLE_VALID_DSL} />,
      );
      await screen.findByRole("button", { name: download });
      return view;
    }
    it("keeps the fullscreen zoom during theme-only redraws", async () => {
      const themes: string[] = [];
      serveInfographicRuntime((request) => {
        themes.push(request.theme);
        return SAMPLE_SVG;
      });
      render(<InlineInfographicBlock {...props} code={SAMPLE_VALID_DSL} />);
      await screen.findByRole("button", { name: download });
      open();
      fireEvent.wheel(screen.getByTestId("infographic-fullscreen-stage"), {
        deltaY: -100,
      });
      const dialog = screen.getByRole("dialog");
      const pct = screen.getByTestId("infographic-fullscreen-zoom-pct");
      expect(pct).toHaveTextContent("105%");
      document.documentElement.dataset.theme = "dark";
      await waitFor(() => expect(themes).toEqual(["light", "dark"]));
      expect(screen.getByRole("dialog")).toBe(dialog);
      expect(pct).toHaveTextContent("105%");
    });
    it("does not export a previous revision or reopen its modal while rendering new source", async () => {
      const { rerender } = await setup();
      open();
      rerender(
        <InlineInfographicBlock
          {...props}
          code={SAMPLE_VALID_DSL.replace("Design", "Plan")}
        />,
      );
      expect(screen.queryAllByRole("button", { name: download })).toHaveLength(
        0,
      );
      expect(screen.queryByRole("dialog")).toBeNull();
      await screen.findByRole("button", { name: download });
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    it.each([false, true])(
      "ignores horizontal wheel and releases cancelled drags (fullscreen %s)",
      async (fullscreen) => {
        await setup();
        if (fullscreen) open();
        const stage = screen.getByTestId(
          fullscreen ? "infographic-fullscreen-stage" : "infographic-viewport",
        );
        const label = screen.getByTestId(
          fullscreen
            ? "infographic-fullscreen-zoom-pct"
            : "infographic-zoom-pct",
        );
        fireEvent.wheel(stage, { ctrlKey: !fullscreen, deltaX: 15, deltaY: 0 });
        expect(label).toHaveTextContent("100%");
        const canvas = stage.querySelector<HTMLElement>(
          '[aria-label="Rendered infographic"]',
        )!;
        const transform = canvas.style.transform;
        fireEvent.pointerDown(stage, {
          button: 0,
          pointerId: 3,
          clientX: 0,
          clientY: 0,
        });
        fireEvent.pointerDown(stage, {
          button: 0,
          pointerId: 4,
          clientX: 0,
          clientY: 0,
        });
        fireEvent.pointerMove(stage, {
          pointerId: 4,
          clientX: 15,
          clientY: 12,
        });
        expect(canvas.style.transform).toBe(transform);
        fireEvent.lostPointerCapture(stage, { pointerId: 3 });
        fireEvent.pointerMove(stage, {
          pointerId: 3,
          clientX: 15,
          clientY: 12,
        });
        expect(canvas.style.transform).toBe(transform);
        fireEvent.pointerDown(stage, {
          button: 0,
          pointerId: 4,
          clientX: 0,
          clientY: 0,
        });
        fireEvent.pointerCancel(stage, { pointerId: 4 });
        fireEvent.pointerMove(stage, {
          pointerId: 4,
          clientX: 17,
          clientY: 15,
        });
        expect(canvas.style.transform).toBe(transform);
      },
    );
    it("drops a pending PNG fallback when the preview unmounts", async () => {
      const { unmount } = await setup();
      let finish!: () => void;
      vi.stubGlobal("ClipboardItem", undefined);
      vi.stubGlobal(
        "Image",
        class {
          onload!: () => void;
          set src(_url: string) {
            finish = () => this.onload();
          }
        },
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        fillRect: vi.fn(),
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D);
      vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
        (callback) => callback(new Blob(["png"], { type: "image/png" })),
      );
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-png");
      const downloadSpy = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});
      fireEvent.click(
        screen.getByRole("button", { name: "Copy infographic as 2x PNG" }),
      );
      unmount();
      await act(async () => {
        finish();
      });
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(getToastsSnapshot()).toHaveLength(0);
    });
  });
});
