import {
  Cancel01Icon,
  Copy01Icon,
  CpuIcon,
  EyeIcon,
  Tick02Icon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  getMultimodalModelDownloadBlockedReason,
  isBusyMultimodalRow,
  isExplicitFalseMultimodalFlag,
  isMultimodalModelDownloadBlocked,
  normalizeMultimodalActionTargetKey,
  normalizeMultimodalStatus,
  trimMultimodalTargetId,
  type LocalMultimodalActionRequest,
  type LocalMultimodalEngineView,
  type LocalMultimodalModelView,
  type LocalMultimodalStatusView,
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

const VALID_MODEL_STATES = new Set<string>([
  "absent",
  "downloading",
  "installed",
  "removing",
  "failed",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDownloadingModelRow(row: {
  readonly job?: unknown;
  readonly state?: unknown;
}): boolean {
  if (
    typeof row.state === "string" &&
    trimMultimodalTargetId(row.state).toLowerCase() === "downloading"
  ) {
    return true;
  }
  const job = row.job;
  return (
    isPlainObject(job) &&
    job.status === "running" &&
    typeof job.action === "string" &&
    trimMultimodalTargetId(job.action).toLowerCase() === "download"
  );
}

function hasUnknownOrMissingModelState(row: {
  readonly state?: unknown;
}): boolean {
  return typeof row.state !== "string" || !VALID_MODEL_STATES.has(row.state);
}

interface DownloadTargetRestriction {
  readonly busy: boolean;
  readonly denied: boolean;
  readonly downloading: boolean;
  readonly unknownState: boolean;
  readonly unsupportedReason: string;
}

function inspectDownloadTargetRestriction(
  rawModels: readonly unknown[],
  normalizedStatus: LocalMultimodalStatusView | undefined,
  targetId: string,
): DownloadTargetRestriction {
  const normalizedTargetId = trimMultimodalTargetId(targetId);
  const normalizedModels = normalizedStatus?.models ?? [];
  let busy = false;
  let denied = isMultimodalModelDownloadBlocked(
    normalizedStatus,
    normalizedTargetId,
  );
  let downloading = false;
  let unknownState = false;
  let unsupportedReason =
    getMultimodalModelDownloadBlockedReason(
      normalizedStatus,
      normalizedTargetId,
    ) ?? "";

  const inspectRow = (row: {
    readonly can_download?: unknown;
    readonly job?: unknown;
    readonly state?: unknown;
    readonly supported?: unknown;
    readonly unsupported_reason?: unknown;
  }) => {
    if (isBusyMultimodalRow(row)) {
      busy = true;
    }
    if (isDownloadingModelRow(row)) {
      downloading = true;
    }
    if (hasUnknownOrMissingModelState(row)) {
      unknownState = true;
    }
    if (
      isExplicitFalseMultimodalFlag(row.supported) ||
      isExplicitFalseMultimodalFlag(row.can_download)
    ) {
      denied = true;
    }
    if (!unsupportedReason && typeof row.unsupported_reason === "string") {
      const trimmedReason = trimMultimodalTargetId(row.unsupported_reason);
      if (trimmedReason.length > 0) {
        unsupportedReason = trimmedReason;
      }
    }
  };

  for (const rawModel of rawModels) {
    if (
      !isPlainObject(rawModel) ||
      typeof rawModel.id !== "string" ||
      trimMultimodalTargetId(rawModel.id) !== normalizedTargetId
    ) {
      continue;
    }
    inspectRow(rawModel);
  }

  for (const model of normalizedModels) {
    if (trimMultimodalTargetId(model.id) !== normalizedTargetId) {
      continue;
    }
    inspectRow(model);
  }

  return {
    busy,
    denied,
    downloading,
    unknownState,
    unsupportedReason,
  };
}

function selectOcrModel(
  models: readonly LocalMultimodalModelView[],
  designatedModelId: string | undefined,
): LocalMultimodalModelView | undefined {
  const trimmedDesignatedId =
    typeof designatedModelId === "string"
      ? trimMultimodalTargetId(designatedModelId)
      : "";
  const normalizedDesignatedId =
    trimmedDesignatedId.length > 0 ? trimmedDesignatedId : undefined;
  let best: LocalMultimodalModelView | undefined;
  let bestScore = -1;

  for (const model of models) {
    if (model.modality !== "ocr") {
      continue;
    }

    const normalizedModelId = trimMultimodalTargetId(model.id);
    const isDesignated =
      normalizedDesignatedId !== undefined &&
      normalizedModelId === normalizedDesignatedId;
    const isCanonical = normalizedModelId === PP_OCRV6_MODEL_ID;
    const normalizedEngine =
      typeof model.engine === "string"
        ? trimMultimodalTargetId(model.engine)
        : "";
    const isOnnxEngine = normalizedEngine === ONNX_ENGINE_ID;
    const hasEngine = normalizedEngine.length > 0;
    const isInstalledReady =
      model.installed === true && model.state === "installed";
    const isDownloading = model.state === "downloading";

    let score = 0;
    if (isInstalledReady && hasEngine) {
      score += 1_000;
    } else if (isInstalledReady) {
      score += 800;
    } else if (isDownloading && hasEngine) {
      score += 500;
    }

    if (isDesignated) {
      score += 300;
    } else if (isCanonical) {
      score += 200;
    }

    if (isOnnxEngine) {
      score += 100;
    } else if (hasEngine) {
      score += 50;
    }

    if (model.supported === true) {
      score += 20;
    }
    if (model.can_download === true) {
      score += 10;
    }

    if (score > bestScore) {
      best = model;
      bestScore = score;
    }
  }

  return best;
}

function isNonNullObject<T extends object>(
  value: T | null | undefined,
): value is T {
  return (
    value !== null &&
    value !== undefined &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

interface SelectedImageFile {
  readonly base64: string;
  readonly mimeType: string;
  readonly name: string;
  readonly previewUrl: string;
  readonly selectionSeq: number;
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

async function copyTextHonest(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (
    typeof document !== "undefined" &&
    document.body &&
    typeof document.execCommand === "function"
  ) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return Boolean(document.execCommand("copy"));
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  return false;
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
  const selectionSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [selectedFile, setSelectedFile] = useState<SelectedImageFile | null>(
    null,
  );
  const [readingFile, setReadingFile] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [recognizing, setRecognizing] = useState(false);
  const [result, setResult] = useState<LocalOcrResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      selectionSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const normalizedLiveStatus = useMemo(
    () =>
      isNonNullObject(liveStatus)
        ? normalizeMultimodalStatus(liveStatus)
        : undefined,
    [liveStatus],
  );
  const liveOcr = normalizedLiveStatus?.ocr;
  const matchingOnnxEngines: readonly LocalMultimodalEngineView[] = (
    normalizedLiveStatus?.engines ?? []
  ).filter((eng) => trimMultimodalTargetId(eng.id) === ONNX_ENGINE_ID);
  const onnxEngine: LocalMultimodalEngineView | undefined =
    matchingOnnxEngines[0];
  const ocrModel: LocalMultimodalModelView | undefined = selectOcrModel(
    normalizedLiveStatus?.models ?? [],
    liveOcr?.model,
  );
  const trimmedOcrModelId =
    typeof ocrModel?.id === "string" ? trimMultimodalTargetId(ocrModel.id) : "";
  const downloadTargetId =
    trimmedOcrModelId.length > 0 ? trimmedOcrModelId : PP_OCRV6_MODEL_ID;
  const rawModels =
    isPlainObject(liveStatus) && Array.isArray(liveStatus.models)
      ? liveStatus.models
      : [];
  const downloadTargetRestriction = inspectDownloadTargetRestriction(
    rawModels,
    normalizedLiveStatus,
    downloadTargetId,
  );
  const normalizedPendingTargetKey =
    normalizeMultimodalActionTargetKey(pendingTargetKey);

  const engineInstalled =
    liveOcr?.engine_ready !== undefined
      ? liveOcr.engine_ready === true
      : onnxEngine?.installed === true;
  const modelInstalled =
    liveOcr?.model_installed !== undefined
      ? liveOcr.model_installed === true
      : ocrModel?.installed === true;
  const ocrReady =
    liveOcr?.installed !== undefined
      ? liveOcr.installed === true
      : engineInstalled && modelInstalled;
  const engineInstalling =
    matchingOnnxEngines.some((eng) => eng.state === "installing") ||
    normalizedPendingTargetKey === `engine:${ONNX_ENGINE_ID}`;
  const modelDownloading =
    ocrModel?.state === "downloading" ||
    downloadTargetRestriction.downloading ||
    normalizedPendingTargetKey === `model:${downloadTargetId}`;

  const canManage = Boolean(
    normalizedLiveStatus?.available === true &&
    normalizedLiveStatus?.management_available === true &&
    !offline &&
    !readOnly &&
    onManageAction,
  );

  function invalidateSelectionAndAbort(): number {
    selectionSeqRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setSelectedFile(null);
    setResult(null);
    setReadingFile(false);
    setRecognizing(false);
    setRunError(null);
    setCopyError(null);
    setCopied(false);
    return selectionSeqRef.current;
  }

  async function handleRunOcr() {
    if (!selectedFile || readingFile || offline || readOnly) return;
    if (selectedFile.selectionSeq !== selectionSeqRef.current) return;
    const seq = selectedFile.selectionSeq;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setRecognizing(true);
    setRunError(null);
    setFileError(null);
    setCopyError(null);
    setCopied(false);

    try {
      const response = await runLocalComputerOcr(
        client,
        tenantId,
        computerId,
        {
          image_base64: selectedFile.base64,
          mime_type: selectedFile.mimeType,
          model: downloadTargetId,
        },
        controller.signal,
      );
      if (seq !== selectionSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setRecognizing(false);
      setResult(response);
      setRunError(null);
    } catch (error) {
      if (seq !== selectionSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setRecognizing(false);
      setRunError(
        error instanceof Error && error.message
          ? error.message
          : t(m.ocrTesterRunFailed),
      );
    }
  }

  function handleCancelOcr() {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setRecognizing(false);
    setRunError(null);
  }

  async function acceptFile(file: File | null | undefined) {
    if (!file) return;
    const seq = invalidateSelectionAndAbort();
    setFileError(null);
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
    setReadingFile(true);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      if (seq !== selectionSeqRef.current) return;
      const mimeType = inferMimeType(file);
      const base64 = extractBase64Payload(dataUrl);
      setReadingFile(false);
      setSelectedFile({
        base64,
        mimeType,
        name: file.name || "clipboard-image.png",
        previewUrl: dataUrl,
        selectionSeq: seq,
        sizeBytes: file.size,
      });
      setResult(null);
    } catch {
      if (seq !== selectionSeqRef.current) return;
      setReadingFile(false);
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
    invalidateSelectionAndAbort();
    setSelectedFile(null);
    setResult(null);
    setFileError(null);
  }

  async function handleCopyText() {
    if (!result?.text) return;
    const seq = selectionSeqRef.current;
    setCopyError(null);
    const ok = await copyTextHonest(result.text);
    if (seq !== selectionSeqRef.current) return;
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } else {
      setCopied(false);
      setCopyError(t(m.ocrTesterCopyFailed));
    }
  }

  const liveOcrProvider =
    typeof liveOcr?.active_provider === "string"
      ? liveOcr.active_provider
      : undefined;
  const probedOcrProvider =
    (typeof result?.provider === "string" ? result.provider : undefined) ??
    liveOcrProvider;
  const activeProviderLabel = probedOcrProvider
    ? formatOcrProviderLabel(probedOcrProvider, t)
    : hardwareAccel?.enabled === false
      ? t(m.backendLabelCpu)
      : null;

  if (!ocrReady) {
    const needsEngine = !engineInstalled;
    const actionPending = needsEngine ? engineInstalling : modelDownloading;
    const engineSupported = !matchingOnnxEngines.some(
      (eng) => eng.supported === false,
    );
    const engineCanInstall = !matchingOnnxEngines.some(
      (eng) => eng.can_install === false,
    );
    const engineBusy = matchingOnnxEngines.some((eng) =>
      isBusyMultimodalRow(eng),
    );
    const modelSupported =
      ocrModel?.supported === undefined ? true : ocrModel.supported === true;
    const modelCanDownload =
      ocrModel?.can_download === undefined
        ? true
        : ocrModel.can_download === true;
    const modelTargetAllowed =
      !downloadTargetRestriction.busy &&
      !downloadTargetRestriction.unknownState &&
      !downloadTargetRestriction.denied;
    const actionAllowed = needsEngine
      ? engineSupported && engineCanInstall && !engineBusy
      : modelSupported && modelCanDownload && modelTargetAllowed;
    const engineUnsupportedReason =
      matchingOnnxEngines
        .map((eng) =>
          typeof eng.unsupported_reason === "string"
            ? trimMultimodalTargetId(eng.unsupported_reason)
            : "",
        )
        .find((reason) => reason.length > 0) ?? "";
    const modelUnsupportedReason =
      (typeof ocrModel?.unsupported_reason === "string"
        ? trimMultimodalTargetId(ocrModel.unsupported_reason)
        : "") || downloadTargetRestriction.unsupportedReason;
    const disabledReason =
      !actionPending && !actionAllowed
        ? needsEngine
          ? engineUnsupportedReason || t(m.ocrTesterActionUnavailableHint)
          : modelUnsupportedReason || t(m.ocrTesterActionUnavailableHint)
        : null;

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
            <span>
              {activeProviderLabel ?? t(m.engineBadgeFollowsHardwareAccel)}
            </span>
          </span>
        </div>

        {disabledReason ? (
          <p
            className="mt-2.5 text-[11px] text-(--app-status-warning-text)"
            data-ocr-setup-disabled-reason=""
          >
            {disabledReason}
          </p>
        ) : null}

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {canManage ? (
            needsEngine ? (
              <Button
                disabled={actionPending || !actionAllowed}
                loading={actionPending}
                onClick={() => {
                  if (actionPending || !actionAllowed) return;
                  onManageAction?.({
                    action: "install",
                    target_id: ONNX_ENGINE_ID,
                    target_type: "engine",
                  });
                }}
                size="compact"
                tone="primary"
              >
                {t(m.ocrTesterInstallEngineAction)}
              </Button>
            ) : (
              <Button
                disabled={actionPending || !actionAllowed}
                loading={actionPending}
                onClick={() => {
                  if (actionPending || !actionAllowed) return;
                  onManageAction?.({
                    action: "download",
                    target_id: downloadTargetId,
                    target_type: "model",
                  });
                }}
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
            {activeProviderLabel
              ? t(m.ocrTesterProviderBadge, { provider: activeProviderLabel })
              : t(m.engineBadgeFollowsHardwareAccel)}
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
                  disabled={
                    offline ||
                    readOnly ||
                    recognizing ||
                    readingFile ||
                    selectedFile.selectionSeq !== selectionSeqRef.current
                  }
                  loading={recognizing}
                  onClick={() => void handleRunOcr()}
                  size="compact"
                  tone="primary"
                >
                  {recognizing
                    ? t(m.ocrTesterRunningAction)
                    : t(m.ocrTesterRunAction)}
                </Button>
                {recognizing ? (
                  <Button
                    data-ocr-cancel-button=""
                    data-voice-close=""
                    onClick={handleCancelOcr}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon icon={Cancel01Icon} size={13} />
                    <span>{t(m.ocrTesterCancelAction)}</span>
                  </Button>
                ) : null}
                <Button
                  onClick={() => fileInputRef.current?.click()}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.ocrTesterReplaceImageAction)}
                </Button>
                <Button
                  data-voice-close=""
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

      {runError ? (
        <div className="mt-3">
          <FormFeedback tone="danger">{runError}</FormFeedback>
        </div>
      ) : null}

      {copyError ? (
        <div className="mt-3">
          <FormFeedback tone="danger">{copyError}</FormFeedback>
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
