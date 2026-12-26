import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { renderMermaidSvg } from "../mermaid-preview-adapter";
import { chatMessages } from "./chat.messages";

export interface InlineMermaidBlockProps {
  quoteAction?: ReactNode;
  code: string;
  copied: boolean;
  copyLabel: string;
  lineCount: number;
  onCopy: () => void;
}

type MermaidViewMode = "code" | "diagram";

interface RenderState {
  readonly kind: "error" | "loading" | "ready";
  readonly renderedKey: string | null;
  readonly svg: string | null;
}

const MAX_MERMAID_SOURCE_LENGTH = 50_000;
export const INLINE_MERMAID_DEBOUNCE_MS = 200;

/**
 * Lazy-loaded inline Mermaid diagram renderer for fenced `mermaid` code blocks
 * in chat messages. Delegates parsing and rendering to the sandboxed Mermaid
 * preview runtime, debounces streaming updates with AbortSignal cancellation,
 * offers a Diagram / Code toggle, and falls back gracefully to source code on
 * syntax or DOM errors.
 */
export function InlineMermaidBlock({
  quoteAction,
  code,
  copied,
  copyLabel,
  lineCount,
  onCopy,
}: InlineMermaidBlockProps) {
  const t = useT();
  const [mode, setMode] = useState<MermaidViewMode>("diagram");
  const [state, setState] = useState<RenderState>({
    kind: "loading",
    renderedKey: null,
    svg: null,
  });
  const [darkTheme, setDarkTheme] = useState(
    () =>
      typeof document !== "undefined" &&
      document.documentElement.dataset.theme === "dark",
  );
  const svgHostRef = useRef<HTMLDivElement>(null);
  const mountedSvgRef = useRef<string | null>(null);
  const lastStartedCodeRef = useRef<string | null>(null);
  const renderSeqRef = useRef(0);

  const trimmed = code.trim();
  const invalidInput =
    !trimmed ||
    trimmed.length > MAX_MERMAID_SOURCE_LENGTH ||
    typeof document === "undefined" ||
    typeof DOMParser === "undefined";
  const renderKey = `${darkTheme ? "dark" : "light"}\0${trimmed}`;

  useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const syncTheme = () =>
      setDarkTheme(document.documentElement.dataset.theme === "dark");
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributeFilter: ["data-theme"],
      attributes: true,
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (invalidInput) {
      return;
    }

    let cancelled = false;
    const seq = ++renderSeqRef.current;
    const controller = new AbortController();

    // Coalesce rapid token updates while an Agent is streaming a fenced
    // Mermaid block; theme switches for an already-rendered block run right away.
    const delayMs =
      lastStartedCodeRef.current === trimmed ? 0 : INLINE_MERMAID_DEBOUNCE_MS;

    const renderDiagram = async () => {
      if (
        cancelled ||
        controller.signal.aborted ||
        seq !== renderSeqRef.current
      )
        return;
      lastStartedCodeRef.current = trimmed;
      try {
        const sanitized = await renderMermaidSvg(trimmed, {
          signal: controller.signal,
        });
        if (
          cancelled ||
          controller.signal.aborted ||
          seq !== renderSeqRef.current
        )
          return;
        if (!sanitized || !sanitized.includes("<svg")) {
          setState({ kind: "error", renderedKey: renderKey, svg: null });
          return;
        }
        setState({ kind: "ready", renderedKey: renderKey, svg: sanitized });
      } catch {
        if (
          !cancelled &&
          !controller.signal.aborted &&
          seq === renderSeqRef.current
        ) {
          setState({ kind: "error", renderedKey: renderKey, svg: null });
        }
      }
    };

    const timer =
      delayMs > 0
        ? window.setTimeout(() => {
            void renderDiagram();
          }, delayMs)
        : undefined;
    if (delayMs === 0) {
      void renderDiagram();
    }

    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
      controller.abort();
    };
  }, [invalidInput, renderKey, trimmed]);

  const effectiveKind = invalidInput
    ? "error"
    : state.svg
      ? "ready"
      : state.kind === "error" && state.renderedKey === renderKey
        ? "error"
        : "loading";
  const effectiveSvg = invalidInput ? null : state.svg;
  const isUpdating =
    !invalidInput &&
    effectiveKind === "ready" &&
    state.renderedKey !== renderKey;

  useEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;
    if (mode !== "diagram" || effectiveKind !== "ready" || !effectiveSvg) {
      host.replaceChildren();
      mountedSvgRef.current = null;
      return;
    }
    if (mountedSvgRef.current === effectiveSvg && host.childElementCount > 0) {
      return;
    }
    // DOMPurify serializes sanitized SVG as HTML (which may contain HTML entities
    // such as `&nbsp;` from Mermaid labels), so parse with the HTML5 parser which
    // still creates SVG elements in the SVG namespace.
    const parsed = new DOMParser().parseFromString(effectiveSvg, "text/html");
    const svgNode = parsed.querySelector("svg");
    if (!svgNode) {
      host.replaceChildren();
      mountedSvgRef.current = null;
      return;
    }
    host.replaceChildren(document.importNode(svgNode, true));
    mountedSvgRef.current = effectiveSvg;
  }, [effectiveKind, effectiveSvg, mode]);

  const showSource = mode === "code" || effectiveKind === "error";

  return (
    <div
      className="message-code-block message-mermaid-block"
      data-mermaid-updating={isUpdating ? "true" : undefined}
      data-testid="inline-mermaid-block"
    >
      <div className="message-code-header">
        <div className="message-code-meta">
          <span className="message-code-lang">
            {t(chatMessages.mermaidLabel)}
          </span>
          <span className="message-code-lines">
            {t(chatMessages.codeLineCount, { count: lineCount })}
          </span>
        </div>
        <div className="message-code-actions">
          {quoteAction}
          <div
            aria-label={t(chatMessages.mermaidViewToggle)}
            className="message-mermaid-toggle"
            role="group"
          >
            <button
              aria-pressed={mode === "diagram"}
              className={cn(
                "message-mermaid-toggle-btn",
                mode === "diagram" && "is-active",
              )}
              onClick={() => setMode("diagram")}
              type="button"
            >
              {t(chatMessages.mermaidDiagram)}
            </button>
            <button
              aria-pressed={mode === "code"}
              className={cn(
                "message-mermaid-toggle-btn",
                mode === "code" && "is-active",
              )}
              onClick={() => setMode("code")}
              type="button"
            >
              {t(chatMessages.mermaidCode)}
            </button>
          </div>
          <button
            aria-label={copyLabel}
            className="message-code-action-btn"
            onClick={onCopy}
            title={copyLabel}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
          </button>
        </div>
      </div>

      {showSource ? (
        <>
          {mode === "diagram" && effectiveKind === "error" ? (
            <p className="message-mermaid-fallback" role="status">
              {t(chatMessages.mermaidFallbackNotice)}
            </p>
          ) : null}
          <pre>
            <code className="language-mermaid">{code}</code>
          </pre>
        </>
      ) : (
        <div className="message-mermaid-body">
          {effectiveKind === "loading" ? (
            <p className="message-mermaid-loading" role="status">
              {t(chatMessages.mermaidRendering)}
            </p>
          ) : null}
          <div
            aria-label={t(chatMessages.mermaidDiagram)}
            className={cn(
              "message-mermaid-canvas",
              effectiveKind !== "ready" && "hidden",
            )}
            ref={svgHostRef}
            role="img"
          />
        </div>
      )}
    </div>
  );
}
