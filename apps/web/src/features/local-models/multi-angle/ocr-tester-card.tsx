import {
  Cancel01Icon,
  Copy01Icon,
  CpuIcon,
  EyeIcon,
  Tick02Icon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { useMutation } from "@tanstack/react-query";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  LocalMultimodalActionRequest,
  LocalMultimodalEngineView,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "../local-models-queries";
import type { LocalHardwareAccelView } from "./hardware-accel-queries";
import { localModelsMultiAngleMessages as m } from "./multi-angle.messages";
import {
  ACCEPTED_OCR_MIME_TYPES,
  formatOcrProviderLabel,
  type LocalOcrResponse,
  MAX_LIVE_OCR_FILE_BYTES,
  runLocalComputerOcr,
} from "./ocr-queries";

const ONNX_ENGINE_ID = "onnx-runtime";
const PP_OCRV6_MODEL_ID = "pp-ocrv6-medium";

interface SelectedImageFile {
  readonly base64: string;
  readonly mimeType: string;
  readonly name: string;
  readonly previewUrl: string;
  readonly sizeBytes: number;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${bytes} B`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Unexpected image read result."));
      }
    };
    reader.readAsDataURL(file);
  });
}

function isAllowedImageFile(file: File): boolean {
  if (file.type && ACCEPTED_OCR_MIME_TYPES.has(file.type.toLowerCase())) {
    return true;
  }
  return /\.(png|jpe?g|webp|bmp|tiff?)$/iu.test(file.name);
}

function inferMimeType(file: File): string {
  if (file.type && ACCEPTED_OCR_MIME_TYPES.has(file.type.toLowerCase())) {
    return file.type.toLowerCase();
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) return "image/tiff";
  return "image/png";
}

function extractBase64Payload(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  return commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
}

export function OcrTesterCard({
  computerId,
  hardwareAccel,
  liveStatus,
  offline,
  onManageAction,
  onOpenVisionModels,
  pendingTargetKey,
  readOnly,
  tenantId,
}: {
  readonly computerId: string;
  readonly hardwareAccel?: LocalHardwareAccelView | null;
  readonly liveStatus?: LocalMultimodalStatusView | null;
  readonly offline: boolean;
  readonly onManageAction?: (request: LocalMultimodalActionRequest) => void;
  readonly onOpenVisionModels: () => void;
  readonly pendingTargetKey?: string | null;
  readonly readOnly: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [selectedFile, setSelectedFile] = useState<SelectedImageFile | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [result, setResult] = useState<LocalOcrResponse | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const onnxEngine: LocalMultimodalEngineView | undefined = (
    liveStatus?.engines ?? []
  ).find((eng) => eng.id === ONNX_ENGINE_ID);
  const ocrModel: LocalMultimodalModelView | undefined = (
    liveStatus?.models ?? []
  ).find((mdl) => mdl.id === PP_OCRV6_MODEL_ID || mdl.modality === "ocr");

  const engineInstalled = Boolean(
    liveStatus?.ocr?.engine_ready ?? onnxEngine?.installed,
  );
  const modelInstalled = Boolean(
    liveStatus?.ocr?.model_installed ?? ocrModel?.installed,
  );
  const ocrReady = Boolean(
    liveStatus?.ocr?.installed ?? (engineInstalled && modelInstalled),
  );
  const engineInstalling =
    onnxEngine?.state === "installing" ||
    pendingTargetKey === `engine:${ONNX_ENGINE_ID}`;
  const modelDownloading =
    ocrModel?.state === "downloading" ||
    pendingTargetKey === `model:${ocrModel?.id ?? PP_OCRV6_MODEL_ID}`;

  const canManage = Boolean(
    liveStatus?.available &&
    liveStatus?.management_available &&
    !offline &&
    !readOnly &&
    onManageAction,
  );

  const ocrMutation = useMutation({
    mutationFn: (payload: { base64: string; mimeType: string }) =>
      runLocalComputerOcr(client, tenantId, computerId, {
        image_base64: payload.base64,
        mime_type: payload.mimeType,
        model: ocrModel?.id ?? PP_OCRV6_MODEL_ID,
      }),
    onSuccess: (response) => {
      setResult(response);
      setFileError(null);
    },
  });

  async function acceptFile(file: File | null | undefined) {
    if (!file) return;
    setFileError(null);
    ocrMutation.reset();
    if (!isAllowedImageFile(file)) {
      setFileError(t(m.ocrTesterUnsupportedType));
      return;
    }
    if (file.size <= 0) {
      setFileError(t(m.ocrTesterEmptyFile));
      return;
    }
    if (file.size > MAX_LIVE_OCR_FILE_BYTES) {
      setFileError(t(m.ocrTesterFileTooLarge));
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const mimeType = inferMimeType(file);
      const base64 = extractBase64Payload(dataUrl);
      setSelectedFile({
        base64,
        mimeType,
        name: file.name || "clipboard-image.png",
        previewUrl: dataUrl,
        sizeBytes: file.size,
      });
      setResult(null);
    } catch {
      setFileError(t(m.ocrTesterReadFailed));
    }
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    void acceptFile(file);
    event.target.value = "";
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    void acceptFile(file);
  }

  function handlePaste(event: ClipboardEvent<HTMLElement>) {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          void acceptFile(file);
          return;
        }
      }
    }
  }

  function handleClear() {
    setSelectedFile(null);
    setResult(null);
    setFileError(null);
    ocrMutation.reset();
  }

  async function handleCopyText() {
    if (!result?.text) return;
    try {
      await navigator.clipboard?.writeText(result.text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in insecure contexts.
    }
  }

  const activeProviderLabel = formatOcrProviderLabel(
    result?.provider ??
      liveStatus?.ocr?.active_provider ??
      hardwareAccel?.effective_backend,
    t,
  );

  if (!ocrReady) {
    const needsEngine = !engineInstalled;
    const actionPending = needsEngine ? engineInstalling : modelDownloading;
    return (
      <section
        aria-label={t(m.ocrTesterTitle)}
        className="mt-4 rounded-2xl border border-border bg-card px-4 py-4"
        data-ocr-tester-setup=""
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium text-foreground">
              {t(m.ocrTesterTitle)}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {needsEngine
                ? t(m.ocrTesterNeedsEngineBody)
                : t(m.ocrTesterNeedsModelBody)}
            </p>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            <Icon icon={CpuIcon} size={12} />
            <span>{activeProviderLabel}</span>
          </span>
        </div>

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {canManage ? (
            needsEngine ? (
              <Button
                disabled={actionPending}
                loading={actionPending}
                onClick={() =>
                  onManageAction?.({
                    action: "install",
                    target_id: ONNX_ENGINE_ID,
                    target_type: "engine",
                  })
                }
                size="compact"
                tone="primary"
              >
                {t(m.ocrTesterInstallEngineAction)}
              </Button>
            ) : (
              <Button
                disabled={actionPending}
                loading={actionPending}
                onClick={() =>
                  onManageAction?.({
                    action: "download",
                    target_id: ocrModel?.id ?? PP_OCRV6_MODEL_ID,
                    target_type: "model",
                  })
                }
                size="compact"
                tone="primary"
              >
                {t(m.ocrTesterDownloadModelAction)}
              </Button>
            )
          ) : null}
          <Button onClick={onOpenVisionModels} size="compact" tone="secondary">
            <Icon icon={EyeIcon} size={14} />
            <span>{t(m.ocrOpenVisionAction)}</span>
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={t(m.ocrTesterTitle)}
      className="mt-4 rounded-2xl border border-border bg-card px-4 py-4"
      data-ocr-tester=""
      onPaste={handlePaste}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-foreground">
            {t(m.ocrTesterTitle)}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t(m.ocrTesterSubtitle)}
          </p>
        </div>
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-(--app-status-success-surface) px-2 py-0.5 text-[11px] font-medium text-(--app-status-success-text)"
          data-ocr-provider-badge=""
        >
          <Icon icon={CpuIcon} size={12} />
          <span>
            {t(m.ocrTesterProviderBadge, { provider: activeProviderLabel })}
          </span>
        </span>
      </div>

      <input
        accept="image/png,image/jpeg,image/webp,image/bmp,image/tiff"
        className="sr-only"
        data-ocr-file-input=""
        id={fileInputId}
        onChange={handleFileInputChange}
        ref={fileInputRef}
        type="file"
      />

      <div
        className={cn(
          "mt-3.5 rounded-xl border border-dashed px-4 py-4 transition-colors duration-150",
          dragging
            ? "border-foreground/50 bg-accent/50"
            : "border-border bg-muted/20",
        )}
        data-ocr-dropzone=""
        onDragLeave={() => setDragging(false)}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDrop={handleDrop}
      >
        {selectedFile ? (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <img
              alt={selectedFile.name}
              className="h-24 w-36 shrink-0 rounded-lg border border-border/70 bg-background object-contain p-1"
              src={selectedFile.previewUrl}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-foreground">
                {selectedFile.name}
              </p>
              <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                {formatFileSize(selectedFile.sizeBytes)} ·{" "}
                {selectedFile.mimeType}
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <Button
                  disabled={offline || readOnly || ocrMutation.isPending}
                  loading={ocrMutation.isPending}
                  onClick={() =>
                    ocrMutation.mutate({
                      base64: selectedFile.base64,
                      mimeType: selectedFile.mimeType,
                    })
                  }
                  size="compact"
                  tone="primary"
                >
                  {ocrMutation.isPending
                    ? t(m.ocrTesterRunningAction)
                    : t(m.ocrTesterRunAction)}
                </Button>
                <Button
                  disabled={ocrMutation.isPending}
                  onClick={() => fileInputRef.current?.click()}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.ocrTesterReplaceImageAction)}
                </Button>
                <Button
                  disabled={ocrMutation.isPending}
                  onClick={handleClear}
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                  <span>{t(m.ocrTesterClearAction)}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-3 text-center">
            <span
              aria-hidden
              className="flex size-9 items-center justify-center rounded-xl border border-border/70 bg-background text-muted-foreground"
            >
              <Icon icon={Upload04Icon} size={18} />
            </span>
            <p className="mt-2.5 text-xs font-medium text-foreground">
              {t(m.ocrTesterDropTitle)}
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {t(m.ocrTesterDropHint)}
            </p>
            <div className="mt-3">
              <Button
                disabled={offline || readOnly}
                onClick={() => fileInputRef.current?.click()}
                size="compact"
                tone="secondary"
              >
                {t(m.ocrTesterChooseImageAction)}
              </Button>
            </div>
          </div>
        )}
      </div>

      {offline ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {t(m.ocrTesterOfflineHint)}
        </p>
      ) : readOnly ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {t(m.ocrTesterReadOnlyHint)}
        </p>
      ) : null}

      {fileError ? (
        <div className="mt-3">
          <FormFeedback tone="danger">{fileError}</FormFeedback>
        </div>
      ) : null}

      {ocrMutation.isError ? (
        <div className="mt-3">
          <FormFeedback tone="danger">
            {ocrMutation.error instanceof Error && ocrMutation.error.message
              ? ocrMutation.error.message
              : t(m.ocrTesterRunFailed)}
          </FormFeedback>
        </div>
      ) : null}

      {result ? (
        <div
          className="mt-4 rounded-xl border border-border/80 bg-background/70 p-3.5"
          data-ocr-result=""
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground">
              <span className="font-medium text-foreground">
                {t(m.ocrTesterResultHeading)}
              </span>
              <span aria-hidden>·</span>
              <span>
                {t(m.ocrTesterLatencyLabel, {
                  ms: Math.round(result.latency_ms),
                })}
              </span>
              <span aria-hidden>·</span>
              <span>
                {t(m.ocrTesterLineCount, { count: result.lines.length })}
              </span>
              <span aria-hidden>·</span>
              <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                {formatOcrProviderLabel(result.provider, t)}
              </span>
            </div>

            {result.text ? (
              <Button
                onClick={() => void handleCopyText()}
                size="compact"
                tone="secondary"
              >
                <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
                <span>
                  {copied
                    ? t(m.ocrTesterCopiedAction)
                    : t(m.ocrTesterCopyAction)}
                </span>
              </Button>
            ) : null}
          </div>

          {result.text ? (
            <pre
              className="mt-2.5 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5 font-sans text-xs leading-relaxed text-foreground"
              data-ocr-result-text=""
            >
              {result.text}
            </pre>
          ) : (
            <p className="mt-2.5 text-xs text-muted-foreground">
              {t(m.ocrTesterNoTextDetected)}
            </p>
          )}

          {result.lines.length > 0 ? (
            <div className="mt-3">
              <p className="text-[11px] font-medium text-muted-foreground">
                {t(m.ocrTesterLinesBreakdown)}
              </p>
              <ul className="mt-1.5 divide-y divide-border/50 rounded-lg border border-border/60 bg-card/60">
                {result.lines.map((item, idx) => (
                  <li
                    className="flex items-start justify-between gap-3 px-2.5 py-1.5 text-xs"
                    key={`${idx}-${item.text.slice(0, 24)}`}
                  >
                    <span className="min-w-0 flex-1 break-words text-foreground">
                      {item.text}
                    </span>
                    <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                      {(
                        Math.max(0, Math.min(1, item.confidence)) * 100
                      ).toFixed(1)}
                      %
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
