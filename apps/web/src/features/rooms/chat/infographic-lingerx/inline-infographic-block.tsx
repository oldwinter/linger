import {
  Copy01Icon,
  Download01Icon,
  FullScreenIcon,
  Image01Icon,
  Refresh01Icon,
  Tick02Icon,
  ZoomInIcon,
  ZoomOutIcon,
} from "@hugeicons/core-free-icons";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { chatMessages } from "../chat.messages";
import {
  copyOrDownloadInfographicPng,
  downloadInfographicSvg,
} from "./infographic-export";
import { InfographicFullscreenModal } from "./infographic-fullscreen-modal";
import { infographicMessages as m } from "./infographic-lingerx.messages";
import {
  renderInfographicSvg,
  resolveParentInfographicTheme,
} from "./infographic-preview-adapter";
import {
  infographicDefaultRenderWidth,
  infographicPreviewMaxSourceLength,
  type InfographicSurfaceTheme,
} from "./infographic-preview-protocol";

export interface InlineInfographicBlockProps {
  readonly code: string;
  readonly copied: boolean;
  readonly copyLabel?: string;
  readonly lineCount: number;
  readonly onCopy: () => void;
  readonly quoteAction?: ReactNode;
  readonly streaming?: boolean;
}

type ViewMode = "diagram" | "source";

type RenderState =
  | { readonly kind: "error" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly svg: string;
      readonly source: string;
      readonly theme: InfographicSurfaceTheme;
    };

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 5;
const BUTTON_ZOOM_STEP = 1.2;
const CARD_WHEEL_ZOOM_IN = 1.1;
const CARD_WHEEL_ZOOM_OUT = 0.9;

export const INLINE_INFOGRAPHIC_DEBOUNCE_MS = 300;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

/**
 * Lazy-loaded native in-chat `infographic` renderer powered by sandboxed
 * `@antv/infographic`. Enforces 100% offline local Hugeicons rendering,
 * PM-009 streaming/theme/width guards, non-hijacking card zoom/pan, fullscreen
 * modal preview, and local SVG / 2x PNG export.
 */
export function InlineInfographicBlock({
  code,
  copied,
  lineCount,
  onCopy,
  quoteAction,
  streaming = false,
}: InlineInfographicBlockProps) {
  const t = useT();
  const [mode, setMode] = useState<ViewMode>("diagram");
  const [state, setState] = useState<RenderState>({ kind: "loading" });
  const [surfaceTheme, setSurfaceTheme] = useState<InfographicSurfaceTheme>(
    () => resolveParentInfographicTheme(),
  );
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [pngCopied, setPngCopied] = useState(false);

  const svgHostRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const fullscreenOpenerRef = useRef<HTMLButtonElement>(null);
  const lastRenderedCodeRef = useRef<string | null>(null);
  const copyRef = useRef<AbortController | null>(null);
  const dragOriginRef = useRef<{
    panX: number;
    panY: number;
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);

  // The last successful graphic stays visible while the next one renders.
  // Only a result for the current input can be exported or manipulated.
  const isReady = state.kind === "ready" && state.source === code.trim();
  const canExport = isReady && state.theme === surfaceTheme;

  useEffect(() => {
    if (!canExport) setPngCopied(false);
    return () => copyRef.current?.abort();
  }, [canExport]);

  useEffect(() => {
    if (!isReady) setFullscreenOpen(false);
    if (!isReady || mode !== "diagram") {
      dragOriginRef.current = null;
      setDragging(false);
    }
  }, [isReady, mode]);

  useEffect(() => {
    if (!pngCopied) return;
    const timer = window.setTimeout(() => setPngCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [pngCopied]);

  // Observe Light / Town Dark / Pure Black OLED theme switches for instant redraw.
  useEffect(() => {
    if (
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined"
    ) {
      return;
    }
    const syncTheme = () => setSurfaceTheme(resolveParentInfographicTheme());
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributeFilter: ["data-theme", "data-theme-variant", "style"],
      attributes: true,
    });
    return () => observer.disconnect();
  }, []);

  // Render DSL through the isolated sandbox runtime with 300ms streaming debounce.
  useEffect(() => {
    const trimmed = code.trim();
    if (
      !trimmed ||
      trimmed.length > infographicPreviewMaxSourceLength ||
      typeof document === "undefined" ||
      typeof DOMParser === "undefined"
    ) {
      setState(streaming ? { kind: "loading" } : { kind: "error" });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    // Theme switches for an already-rendered block redraw immediately;
    // streaming DSL changes coalesce over 300ms.
    const isThemeOnlyRedraw = lastRenderedCodeRef.current === trimmed;
    const delayMs = isThemeOnlyRedraw ? 0 : INLINE_INFOGRAPHIC_DEBOUNCE_MS;
    if (!isThemeOnlyRedraw) {
      setState((prev) => (prev.kind === "ready" ? prev : { kind: "loading" }));
    }

    const runRender = async () => {
      if (cancelled || controller.signal.aborted) return;
      try {
        const sanitized = await renderInfographicSvg(trimmed, {
          signal: controller.signal,
          theme: surfaceTheme,
          width: infographicDefaultRenderWidth,
        });
        if (cancelled || controller.signal.aborted) return;
        if (!sanitized || !sanitized.includes("<svg")) {
          setState(streaming ? { kind: "loading" } : { kind: "error" });
          return;
        }
        lastRenderedCodeRef.current = trimmed;
        setState({
          kind: "ready",
          source: trimmed,
          svg: sanitized,
          theme: surfaceTheme,
        });
      } catch {
        if (cancelled || controller.signal.aborted) return;
        // PM-009 Pitfall 3: never flash error state while streaming partial DSL.
        setState(streaming ? { kind: "loading" } : { kind: "error" });
      }
    };

    const timer =
      delayMs > 0
        ? window.setTimeout(() => {
            void runRender();
          }, delayMs)
        : undefined;
    if (delayMs === 0) {
      void runRender();
    }

    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
      controller.abort();
    };
  }, [code, streaming, surfaceTheme]);

  // Mount sanitized SVG into the card viewport.
  useEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;
    if (mode !== "diagram" || state.kind !== "ready") {
      host.replaceChildren();
      return;
    }
    const parsed = new DOMParser().parseFromString(state.svg, "text/html");
    const svgNode = parsed.querySelector("svg");
    if (!svgNode) {
      host.replaceChildren();
      setState(streaming ? { kind: "loading" } : { kind: "error" });
      return;
    }
    const imported = document.importNode(svgNode, true);
    if (imported instanceof SVGElement) {
      imported.style.display = "block";
      imported.style.height = "auto";
      imported.style.maxWidth = "100%";
    }
    host.replaceChildren(imported);
  }, [mode, state, streaming]);

  const handleDownloadSvg = useCallback(() => {
    if (!canExport) return;
    downloadInfographicSvg(state.svg, "infographic.svg");
  }, [canExport, state]);

  const handleCopyPng = useCallback(() => {
    if (!canExport) return;
    // Invoke synchronously inside onClick before any await to preserve Safari user activation.
    copyRef.current?.abort();
    copyRef.current = new AbortController();
    copyOrDownloadInfographicPng({
      onCopied: () => setPngCopied(true),
      signal: copyRef.current.signal,
      svg: state.svg,
      theme: surfaceTheme,
    });
  }, [canExport, state, surfaceTheme]);

  // Attach a non-passive wheel listener so Ctrl/Cmd + wheel can prevent
  // browser page-zoom while leaving plain vertical wheel scrolling untouched.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !isReady) return;
    const onWheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      const factor =
        event.deltaY < 0 ? CARD_WHEEL_ZOOM_IN : CARD_WHEEL_ZOOM_OUT;
      setZoom((current) => clampZoom(Number((current * factor).toFixed(4))));
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [mode, isReady]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !isReady || dragOriginRef.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragOriginRef.current = {
      panX: pan.x,
      panY: pan.y,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    setPan({
      x: origin.panX + (event.clientX - origin.startX),
      y: origin.panY + (event.clientY - origin.startY),
    });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragOriginRef.current = null;
    setDragging(false);
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
  };

  const showCalmFallback = !streaming && state.kind === "error";
  const showSource = mode === "source" || showCalmFallback;
  const isTransformed = zoom !== 1 || pan.x !== 0 || pan.y !== 0;
  const zoomPercent = Math.round(zoom * 100);
  const copySourceLabel = t(copied ? m.copiedSource : m.copySource);

  return (
    <div
      className="message-code-block min-w-0 max-w-full overflow-hidden"
      data-infographic-state={state.kind}
      data-testid="inline-infographic-block"
    >
      <div className="message-code-header flex-wrap gap-x-2 gap-y-1.5">
        <div className="message-code-meta min-w-0 shrink-0">
          <span className="message-code-lang">{t(m.badge)}</span>
          <span className="message-code-lines hidden shrink-0 tabular-nums sm:inline">
            {t(chatMessages.codeLineCount, { count: lineCount })}
          </span>
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
          {quoteAction}

          <div
            aria-label={t(m.viewToggleGroup)}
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
              {t(m.diagram)}
            </button>
            <button
              aria-pressed={mode === "source"}
              className={cn(
                "message-mermaid-toggle-btn",
                mode === "source" && "is-active",
              )}
              onClick={() => setMode("source")}
              type="button"
            >
              {t(m.source)}
            </button>
          </div>

          {!showSource && isReady ? (
            <div className="inline-flex items-center gap-0.5 rounded-md bg-app-hover/50 px-1 py-0.5">
              <button
                aria-label={t(m.zoomOut)}
                className="message-code-action-btn disabled:opacity-40"
                disabled={zoom <= MIN_ZOOM}
                onClick={() =>
                  setZoom((current) =>
                    clampZoom(Number((current / BUTTON_ZOOM_STEP).toFixed(4))),
                  )
                }
                title={t(m.zoomOut)}
                type="button"
              >
                <Icon icon={ZoomOutIcon} size={13} />
              </button>
              <span
                className="min-w-[2.75rem] text-center text-[11px] font-medium text-app-ink tabular-nums select-none"
                data-testid="infographic-zoom-pct"
              >
                {zoomPercent}%
              </span>
              <button
                aria-label={t(m.zoomIn)}
                className="message-code-action-btn disabled:opacity-40"
                disabled={zoom >= MAX_ZOOM}
                onClick={() =>
                  setZoom((current) =>
                    clampZoom(Number((current * BUTTON_ZOOM_STEP).toFixed(4))),
                  )
                }
                title={t(m.zoomIn)}
                type="button"
              >
                <Icon icon={ZoomInIcon} size={13} />
              </button>
              {isTransformed ? (
                <button
                  aria-label={t(m.fitView)}
                  className="message-code-action-btn"
                  data-testid="infographic-reset-btn"
                  onClick={() => {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  title={t(m.fitView)}
                  type="button"
                >
                  <Icon icon={Refresh01Icon} size={13} />
                </button>
              ) : null}
            </div>
          ) : null}

          <button
            aria-label={copySourceLabel}
            className="message-code-action-btn"
            data-copied={copied ? "true" : undefined}
            onClick={onCopy}
            title={copySourceLabel}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
          </button>

          {isReady ? (
            <>
              <button
                aria-label={t(m.downloadSvg)}
                className="message-code-action-btn"
                disabled={!canExport}
                onClick={handleDownloadSvg}
                title={t(m.downloadSvg)}
                type="button"
              >
                <Icon icon={Download01Icon} size={14} />
              </button>
              <button
                aria-label={t(pngCopied ? m.copiedPng : m.copyPng)}
                className="message-code-action-btn"
                data-copied={pngCopied ? "true" : undefined}
                disabled={!canExport}
                onClick={handleCopyPng}
                title={t(pngCopied ? m.copiedPng : m.copyPng)}
                type="button"
              >
                <Icon icon={pngCopied ? Tick02Icon : Image01Icon} size={14} />
              </button>
              <button
                aria-label={t(m.openFullscreen)}
                className="message-code-action-btn"
                onClick={() => setFullscreenOpen(true)}
                ref={fullscreenOpenerRef}
                title={t(m.openFullscreen)}
                type="button"
              >
                <Icon icon={FullScreenIcon} size={14} />
              </button>
            </>
          ) : null}
        </div>
      </div>

      {showSource ? (
        <div className="min-w-0 max-w-full">
          {mode === "diagram" && showCalmFallback ? (
            <p
              className="m-0 border-b border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-muted"
              data-testid="infographic-fallback-notice"
              role="status"
            >
              {t(m.incompleteFallback)}
            </p>
          ) : null}
          <pre className="m-0 overflow-x-auto">
            <code className="language-infographic">{code}</code>
          </pre>
        </div>
      ) : (
        <div
          className={cn(
            "relative min-w-0 max-w-full overflow-hidden bg-app-surface",
            isReady && (dragging ? "cursor-grabbing" : "cursor-grab"),
          )}
          data-testid="infographic-viewport"
          onLostPointerCapture={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          ref={viewportRef}
        >
          {state.kind === "loading" ? (
            <div
              className="flex flex-col gap-2 px-4 py-5"
              data-testid="infographic-loading"
              role="status"
            >
              <p className="m-0 text-xs text-app-muted">{t(m.rendering)}</p>
              {streaming ? (
                <pre className="m-0 max-h-40 overflow-x-auto rounded-lg border border-app-border/70 bg-app-surface-soft/60 p-3 text-xs text-app-muted">
                  <code className="language-infographic">{code}</code>
                </pre>
              ) : null}
            </div>
          ) : null}

          <div
            aria-label={t(m.canvasLabel)}
            className={cn(
              "flex w-full items-center justify-center p-0 select-none",
              state.kind !== "ready" && "hidden",
              !dragging && "transition-transform duration-100 ease-out",
            )}
            data-testid="infographic-canvas"
            ref={svgHostRef}
            role="img"
            style={{
              fontFamily:
                "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Noto Sans SC', sans-serif",
              letterSpacing: "0px",
              lineHeight: "normal",
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              wordBreak: "normal",
            }}
          />

          {isReady ? (
            <div className="flex items-center justify-end border-t border-app-border/60 bg-app-surface-soft/40 px-3 py-1">
              <span className="text-[11px] text-app-muted select-none">
                {t(m.cardHint)}
              </span>
            </div>
          ) : null}
        </div>
      )}

      {fullscreenOpen && isReady ? (
        <InfographicFullscreenModal
          canExport={canExport}
          onClose={() => setFullscreenOpen(false)}
          onCopyPng={handleCopyPng}
          onDownloadSvg={handleDownloadSvg}
          openerElement={fullscreenOpenerRef.current}
          pngCopied={pngCopied}
          sanitizedSvg={state.svg}
        />
      ) : null}
    </div>
  );
}
