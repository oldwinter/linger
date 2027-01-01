import { PreviewZoom } from "./preview-zoom-lingerx";
import {
  MinusSignIcon,
  PlusSignIcon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import type { ArtifactRendererKind } from "./artifact-renderer-policy";
import { renderMermaidSvg } from "../mermaid-preview-adapter";
import { MermaidSvgPreview } from "../mermaid-svg-preview";
import { filePreviewMessages as m } from "./file-preview.messages";
import { htmlArtifactWorkbenchMessages as wm } from "./html-artifact-workbench-lingerx/html-artifact-workbench.messages";
import {
  NativeArtifactPreview,
  desktopArtifactPreview,
  isHttpDocumentPreviewUrl,
  type DesktopArtifactPreviewOverlaySpec,
} from "./native-artifact-preview";

const HtmlArtifactWorkbench = lazy(async () => {
  const module =
    await import("./html-artifact-workbench-lingerx/html-artifact-workbench");
  return { default: module.HtmlArtifactWorkbench };
});

export type HtmlPreviewEngine = "workbench" | "native";

export interface ArtifactContentRendererProps {
  documentId?: string;
  documentVersionId?: string;
  filename: string;
  hidden?: boolean;
  htmlPreviewEngine?: HtmlPreviewEngine;
  kind: Exclude<
    ArtifactRendererKind,
    "csv" | "download" | "markdown" | "media" | "office" | "pdf"
  >;
  objectUrl?: string;
  onError?: (message: string) => void;
  onHtmlPreviewEngineChange?: (engine: HtmlPreviewEngine) => void;
  onOverlayAction?: (actionId: string) => void;
  overlaySpec?: DesktopArtifactPreviewOverlaySpec | null;
  previewRefreshKey?: number;
  previewUrl?: string;
  textContent?: string;
  versionId?: string;
}

export function ArtifactContentRenderer({
  documentId,
  documentVersionId,
  filename,
  hidden = false,
  htmlPreviewEngine,
  kind,
  objectUrl,
  onError,
  onHtmlPreviewEngineChange,
  onOverlayAction,
  overlaySpec,
  previewRefreshKey,
  previewUrl,
  textContent,
  versionId,
}: ArtifactContentRendererProps) {
  const t = useT();
  const engineScopeKey = `${documentId ?? ""}:${documentVersionId ?? versionId ?? ""}:${previewUrl ?? ""}`;
  const [uncontrolledEngine, setUncontrolledEngine] = useState<{
    readonly scopeKey: string;
    readonly engine: HtmlPreviewEngine;
  }>({ scopeKey: engineScopeKey, engine: "workbench" });
  const activeHtmlEngine: HtmlPreviewEngine =
    htmlPreviewEngine ??
    (uncontrolledEngine.scopeKey === engineScopeKey
      ? uncontrolledEngine.engine
      : "workbench");
  const selectHtmlEngine = (next: HtmlPreviewEngine) => {
    if (onHtmlPreviewEngineChange) {
      onHtmlPreviewEngineChange(next);
      return;
    }
    setUncontrolledEngine({ scopeKey: engineScopeKey, engine: next });
  };

  if (kind === "text") {
    return (
      <pre
        className="min-h-full w-max min-w-full p-6 font-mono text-[15px] leading-6 text-app-body"
        data-content-renderer="text"
      >
        <code>{textContent}</code>
      </pre>
    );
  }

  if (kind === "html") {
    const nativeView = previewUrl ? desktopArtifactPreview() : undefined;
    const canUseNativeView = Boolean(
      nativeView && isHttpDocumentPreviewUrl(previewUrl),
    );
    if (
      activeHtmlEngine === "native" &&
      canUseNativeView &&
      nativeView &&
      previewUrl
    ) {
      return (
        <div
          className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-app-surface"
          data-html-preview-engine="native"
        >
          <div
            aria-label={t(wm.nativePreviewToolbarAria)}
            className="flex shrink-0 items-center justify-end gap-1.5 border-b border-border/70 bg-app-surface px-2.5 py-1.5"
            data-testid="html-native-preview-toolbar"
            role="toolbar"
          >
            <button
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-app-canvas px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="html-preview-switch-workbench"
              onClick={() => selectHtmlEngine("workbench")}
              title={t(wm.switchToWorkbenchPreviewTitle)}
              type="button"
            >
              <Icon icon={ViewIcon} size={13} />
              <span>{t(wm.switchToWorkbenchPreview)}</span>
            </button>
          </div>
          <div className="relative min-h-0 flex-1">
            <NativeArtifactPreview
              documentVersionId={documentVersionId ?? versionId}
              filename={filename}
              hidden={hidden}
              onError={onError}
              onOverlayAction={onOverlayAction}
              overlaySpec={overlaySpec}
              previewUrl={previewUrl}
              view={nativeView}
            />
          </div>
        </div>
      );
    }
    if (previewUrl || versionId || documentId) {
      return (
        <Suspense
          fallback={
            previewUrl && !versionId && !documentId ? (
              <PreviewZoom key={`${previewUrl}:${previewRefreshKey ?? 0}`}>
                <iframe
                  className="block h-full min-h-0 w-full border-0 bg-app-surface"
                  onError={() => onError?.(translate(m.htmlPreviewUnreachable))}
                  sandbox="allow-scripts"
                  src={previewUrl}
                  title={t(m.previewFile, { name: filename })}
                />
              </PreviewZoom>
            ) : (
              <div
                className="flex h-full items-center justify-center gap-2 text-sm text-app-subtle"
                role="status"
              >
                <Spinner size={16} />
                {t(m.loadingRenderer)}
              </div>
            )
          }
        >
          <HtmlArtifactWorkbench
            documentId={documentId}
            filename={filename}
            key={`${documentId ?? filename}:${versionId ?? ""}:${previewUrl ?? ""}:${previewRefreshKey ?? 0}`}
            onSwitchToNativePreview={
              canUseNativeView ? () => selectHtmlEngine("native") : undefined
            }
            previewRefreshKey={previewRefreshKey}
            previewUrl={previewUrl}
            textContent={textContent}
            versionId={versionId}
          />
        </Suspense>
      );
    }
    return (
      <PreviewZoom>
        <SandboxedFrame
          filename={filename}
          source={createSandboxDocument(textContent ?? "")}
        />
      </PreviewZoom>
    );
  }

  if (kind === "mermaid") {
    return (
      <MermaidPreview
        filename={filename}
        onError={onError}
        source={textContent ?? ""}
      />
    );
  }

  if (!objectUrl) {
    return <PreviewUnavailable />;
  }

  if (kind === "image" || kind === "svg") {
    return (
      <ImagePreview
        filename={filename}
        fill={kind === "svg"}
        key={`${kind}:${objectUrl}:${filename}`}
        objectUrl={objectUrl}
      />
    );
  }

  return <PreviewUnavailable />;
}

function ImagePreview({
  fill,
  filename,
  objectUrl,
}: {
  // Vector images scale without loss, so they fill the panel; raster images
  // stop at their natural size.
  fill: boolean;
  filename: string;
  objectUrl: string;
}) {
  const t = useT();
  const imageKey = `${objectUrl}\0${filename}`;
  const [zoomState, setZoomState] = useState<{ key: string; zoom: number }>({
    key: imageKey,
    zoom: 1,
  });
  const zoom = zoomState.key === imageKey ? zoomState.zoom : 1;
  const zoomPercentage = Math.round(zoom * 100);

  function updateZoom(nextZoom: number) {
    const clamped = Math.min(2, Math.max(0.5, Number(nextZoom.toFixed(1))));
    setZoomState({ key: imageKey, zoom: clamped });
  }

  return (
    <div
      className="relative flex h-full overflow-hidden bg-muted"
      data-testid="image-preview-canvas"
    >
      <div className="workspace-scrollbar h-full w-full overflow-auto">
        <div
          className="flex"
          style={{ height: `${zoom * 100}%`, width: `${zoom * 100}%` }}
        >
          <img
            alt={filename}
            className="m-auto shrink-0 object-contain"
            src={objectUrl}
            style={{
              zoom,
              ...(fill
                ? { height: "100%", width: "100%" }
                : { maxHeight: "100%", maxWidth: "100%" }),
            }}
          />
        </div>
      </div>
      <div className="absolute bottom-3 right-3 flex h-8 items-center overflow-hidden rounded-md bg-popover shadow-md">
        <button
          aria-label={t(m.zoomImageOut)}
          className="flex h-8 w-8 items-center justify-center text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-35"
          disabled={zoom <= 0.5}
          onClick={() => updateZoom(zoom - 0.1)}
          type="button"
        >
          <Icon icon={MinusSignIcon} size={14} />
        </button>
        <button
          aria-label={t(m.resetImageZoom)}
          className="h-8 min-w-12 border-x border-app-border px-2 text-xs font-medium tabular-nums text-app-body transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => updateZoom(1)}
          type="button"
        >
          {zoomPercentage}%
        </button>
        <button
          aria-label={t(m.zoomImageIn)}
          className="flex h-8 w-8 items-center justify-center text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-35"
          disabled={zoom >= 2}
          onClick={() => updateZoom(zoom + 0.1)}
          type="button"
        >
          <Icon icon={PlusSignIcon} size={14} />
        </button>
      </div>
    </div>
  );
}

type MermaidRenderResult =
  | {
      readonly kind: "error";
      readonly message: string;
      readonly source: string;
    }
  | { readonly kind: "ready"; readonly source: string; readonly svg: string };

function MermaidPreview({
  filename,
  onError,
  source,
}: {
  filename: string;
  onError?: (message: string) => void;
  source: string;
}) {
  const t = useT();
  const [result, setResult] = useState<MermaidRenderResult | null>(null);
  const renderSeqRef = useRef(0);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    let active = true;
    const seq = ++renderSeqRef.current;
    const controller = new AbortController();

    void (async () => {
      try {
        const renderedSvg = await renderMermaidSvg(source, {
          signal: controller.signal,
        });
        if (active && seq === renderSeqRef.current) {
          setResult({ kind: "ready", source, svg: renderedSvg });
        }
      } catch (renderError) {
        if (active && seq === renderSeqRef.current) {
          const message =
            renderError instanceof Error
              ? renderError.message
              : translate(m.mermaidRenderFailed);
          setResult({ kind: "error", message, source });
          onErrorRef.current?.(message);
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [source]);

  const currentResult = result?.source === source ? result : null;

  if (currentResult?.kind === "error") {
    return (
      <div className="flex min-h-full items-center justify-center p-6 text-center">
        <div>
          <p className="text-sm font-semibold">{t(m.diagramPreviewFailed)}</p>
          <p className="mt-1 max-w-lg text-xs text-app-subtle">
            {currentResult.message}
          </p>
        </div>
      </div>
    );
  }

  if (currentResult?.kind !== "ready") {
    return (
      <div
        aria-label={t(m.renderingMermaid)}
        className="flex min-h-full items-center justify-center text-sm text-app-subtle"
        role="status"
      >
        {t(m.renderingDiagram)}
      </div>
    );
  }

  return (
    <MermaidSvgPreview
      key={currentResult.svg}
      title={t(m.previewFile, { name: filename })}
      svg={currentResult.svg}
    />
  );
}

function SandboxedFrame({
  filename,
  source,
}: {
  filename: string;
  source: string;
}) {
  const t = useT();
  return (
    <iframe
      className="block h-full w-full border-0 bg-app-surface"
      sandbox=""
      srcDoc={source}
      title={t(m.previewFile, { name: filename })}
    />
  );
}

function createSandboxDocument(body: string) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;min-height:100%;font-family:Inter,system-ui,sans-serif;color:#1f2024}body{padding:24px;box-sizing:border-box}svg{display:block;max-width:100%;height:auto;margin:auto}img{max-width:100%}</style></head><body>${body}</body></html>`;
}

function PreviewUnavailable() {
  const t = useT();
  return (
    <p className="text-sm text-app-subtle">{t(m.previewContentUnavailable)}</p>
  );
}
