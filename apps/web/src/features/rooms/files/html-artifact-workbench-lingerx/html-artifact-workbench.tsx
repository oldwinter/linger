import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CommentAdd01Icon,
  ComputerIcon,
  Copy01Icon,
  Delete02Icon,
  Edit02Icon,
  Maximize01Icon,
  SentIcon,
  SmartPhone01Icon,
  SparklesIcon,
  Tablet01Icon,
  Tick02Icon,
  ViewIcon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useRoomOutletContext } from "@/features/rooms/room-connectivity";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { fileTransferMessages } from "@/features/teamhub/teamhub-file-transfer.messages";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { verifyArtifactDownloadIntegrity } from "../artifact-download-integrity";
import { formatSafePreviewLoadError } from "../artifact-preview-loader";
import { filePreviewErrorMessages } from "../file-preview-errors.messages";
import { filePreviewMessages } from "../file-preview.messages";
import { htmlArtifactWorkbenchMessages as m } from "./html-artifact-workbench.messages";
import {
  buildInstrumentedHtmlDocument,
  formatAnnotationsPrompt,
  formatRuntimeErrorsPrompt,
  generateBridgeNonce,
  HTML_WORKBENCH_BRIDGE_CHANNEL,
  HTML_WORKBENCH_MAX_ERRORS,
  HTML_WORKBENCH_MAX_PINS,
  HTML_WORKBENCH_MAX_SOURCE_BYTES,
  parseBridgeInitHandshake,
  parseBridgeMessage,
  runtimeErrorFingerprint,
  type CapturedRuntimeError,
  type HtmlWorkbenchPin,
  type SandboxScrollPayload,
  type WorkbenchInteractionMode,
} from "./html-sandbox-bridge";
import {
  HTML_VIEWPORT_WIDTHS,
  readHtmlViewportPreset,
  writeHtmlViewportPreset,
  type HtmlViewportPreset,
} from "./html-viewport-preference";

export interface HtmlArtifactWorkbenchProps {
  documentId?: string;
  filename: string;
  onSwitchToNativePreview?: () => void;
  previewRefreshKey?: number;
  previewUrl?: string;
  textContent?: string;
  versionId?: string;
}

interface DraftPinState {
  readonly anchorDocX: number;
  readonly anchorDocY: number;
  readonly selector: string;
  readonly sourceKind: "element" | "surface";
  readonly tagName: string;
  readonly textExcerpt: string;
}

type SourceLoadState =
  | { readonly kind: "inline"; readonly html: string }
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly html: string }
  | { readonly kind: "fallback" }
  | { readonly kind: "error"; readonly message: string };

class HtmlSourceIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HtmlSourceIntegrityError";
  }
}

function isIntegrityFailureError(error: unknown): boolean {
  if (error instanceof HtmlSourceIntegrityError) return true;
  if (!(error instanceof Error)) return false;
  const knownIntegrityMessages = new Set([
    translate(fileTransferMessages.sizeMismatch),
    translate(filePreviewErrorMessages.versionNotInDocument),
    translate(filePreviewErrorMessages.noUsableMediaType),
    translate(filePreviewErrorMessages.mediaTypeChanged),
    translate(filePreviewErrorMessages.noUsableDigest),
    translate(filePreviewErrorMessages.digestMismatch),
  ]);
  return knownIntegrityMessages.has(error.message);
}

interface FeedbackNotice {
  readonly id: number;
  readonly kind: "info" | "error";
  readonly text: string;
}

const VIEWPORT_ITEMS: readonly {
  readonly icon: typeof Maximize01Icon;
  readonly id: HtmlViewportPreset;
}[] = [
  { id: "auto", icon: Maximize01Icon },
  { id: "desktop", icon: ComputerIcon },
  { id: "tablet", icon: Tablet01Icon },
  { id: "mobile", icon: SmartPhone01Icon },
];

function isImeKeyEvent(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const native = "nativeEvent" in event ? event.nativeEvent : event;
  return Boolean(
    native.isComposing ||
    native.key === "Process" ||
    (native as KeyboardEvent & { keyCode?: number }).keyCode === 229,
  );
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

function useCachedAccountId(): string | undefined {
  const queryClient = useContext(QueryClientContext);
  return queryClient?.getQueryData<TeamHubCurrentIdentity>(
    teamHubIdentityQueryKey,
  )?.account.id;
}

async function decodeBlobAsUtf8(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer();
    return new TextDecoder("utf-8", { fatal: false }).decode(
      new Uint8Array(buffer),
    );
  }
  return await new Response(blob).text();
}

export function HtmlArtifactWorkbench(props: HtmlArtifactWorkbenchProps) {
  const accountId = useCachedAccountId();
  const scopeKey = `${accountId ?? ""}:${props.documentId ?? props.filename}:${props.versionId ?? ""}:${props.previewUrl ?? ""}:${props.previewRefreshKey ?? 0}`;
  return (
    <HtmlArtifactWorkbenchInner
      {...props}
      accountId={accountId}
      key={scopeKey}
    />
  );
}

async function loadVerifiedHtmlSource({
  client,
  documentId,
  signal,
  versionId,
}: {
  readonly client: NonNullable<
    ReturnType<typeof useOptionalTeamHubRuntime>
  >["client"];
  readonly documentId?: string;
  readonly signal: AbortSignal;
  readonly versionId: string;
}): Promise<
  | { readonly kind: "loaded"; readonly html: string }
  | { readonly kind: "fallback" }
> {
  const version = await teamHubData(
    client.api.GET("/v0/document-versions/{documentVersionId}", {
      params: { path: { documentVersionId: versionId } },
      signal,
    }),
  );
  signal.throwIfAborted();
  if (
    !version ||
    typeof version !== "object" ||
    version.id !== versionId ||
    (documentId && version.document_id !== documentId)
  ) {
    throw new HtmlSourceIntegrityError(
      translate(filePreviewErrorMessages.versionNotInDocument),
    );
  }
  if (version.size_bytes > HTML_WORKBENCH_MAX_SOURCE_BYTES) {
    return { kind: "fallback" };
  }

  const downloaded = await client.downloadDocumentVersion(versionId, {
    expectedSizeBytes: version.size_bytes,
    signal,
  });
  signal.throwIfAborted();

  let verified: { readonly blob: Blob; readonly mediaType: string };
  try {
    verified = await verifyArtifactDownloadIntegrity(version, downloaded);
  } catch (integrityError) {
    throw new HtmlSourceIntegrityError(
      formatSafePreviewLoadError(
        integrityError,
        translate(filePreviewMessages.previewLoadFailed),
      ),
    );
  }
  signal.throwIfAborted();
  if (verified.blob.size > HTML_WORKBENCH_MAX_SOURCE_BYTES) {
    return { kind: "fallback" };
  }

  const html = await decodeBlobAsUtf8(verified.blob);
  signal.throwIfAborted();
  return { kind: "loaded", html };
}

function useHtmlWorkbenchSource({
  documentId,
  nonce,
  previewUrl,
  textContent,
  versionId,
}: {
  readonly documentId?: string;
  readonly nonce: string;
  readonly previewUrl?: string;
  readonly textContent?: string;
  readonly versionId?: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const loadGenRef = useRef(0);
  const [reloadAttempt, setReloadAttempt] = useState(0);
  const [sourceState, setSourceState] = useState<SourceLoadState>(() => {
    if (textContent !== undefined) {
      return { kind: "inline", html: textContent };
    }
    if (versionId && runtime?.client) {
      return { kind: "loading" };
    }
    return { kind: "fallback" };
  });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    if (textContent === undefined && versionId && runtime?.client) {
      const client = runtime.client;
      const activeVersionId = versionId;
      const loadGen = ++loadGenRef.current;

      const finish = (nextState: SourceLoadState) => {
        if (!cancelled && loadGen === loadGenRef.current) {
          setSourceState(nextState);
        }
      };

      void loadVerifiedHtmlSource({
        client,
        documentId,
        signal: controller.signal,
        versionId: activeVersionId,
      }).then(
        (nextState) => {
          finish(nextState);
        },
        (loadError: unknown) => {
          if (controller.signal.aborted) return;
          if (isIntegrityFailureError(loadError) || !previewUrl) {
            finish({
              kind: "error",
              message: formatSafePreviewLoadError(
                loadError,
                translate(filePreviewMessages.previewLoadFailed),
              ),
            });
            return;
          }
          finish({ kind: "fallback" });
        },
      );
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [documentId, previewUrl, reloadAttempt, runtime, textContent, versionId]);

  const retryLoad = useCallback(() => {
    setSourceState({ kind: "loading" });
    setReloadAttempt((count) => count + 1);
  }, []);

  const instrumentedSrcDoc = useMemo(() => {
    if (sourceState.kind === "inline" || sourceState.kind === "loaded") {
      return buildInstrumentedHtmlDocument(sourceState.html, {
        baseHref: previewUrl,
        nonce,
      });
    }
    return null;
  }, [nonce, previewUrl, sourceState]);

  return {
    instrumentedSrcDoc,
    isInstrumented: instrumentedSrcDoc !== null,
    isLoading: sourceState.kind === "loading",
    loadError: sourceState.kind === "error" ? sourceState.message : null,
    retryLoad,
  };
}

function useStageSize(stageRef: RefObject<HTMLDivElement | null>) {
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(
    { width: 0, height: 0 },
  );

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const updateSize = (width: number, height: number) => {
      setStageSize((current) =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      );
    };
    const rect = element.getBoundingClientRect();
    updateSize(Math.round(rect.width), Math.round(rect.height));

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateSize(
        Math.round(entry.contentRect.width),
        Math.round(entry.contentRect.height),
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [stageRef]);

  return stageSize;
}

function computeBubblePosition({
  anchor,
  effectiveBoxHeight,
  effectiveBoxWidth,
  scale,
  scrollState,
}: {
  readonly anchor: Pick<DraftPinState, "anchorDocX" | "anchorDocY">;
  readonly effectiveBoxHeight: number;
  readonly effectiveBoxWidth: number;
  readonly scale: number;
  readonly scrollState: SandboxScrollPayload;
}) {
  const rawX = (anchor.anchorDocX - scrollState.scrollX) * scale;
  const rawY = (anchor.anchorDocY - scrollState.scrollY) * scale;
  const popoverWidth = Math.min(272, Math.max(200, effectiveBoxWidth - 16));
  return {
    left: Math.max(
      8,
      Math.min(rawX - 16, Math.max(8, effectiveBoxWidth - popoverWidth - 8)),
    ),
    top: Math.max(
      8,
      Math.min(rawY + 18, Math.max(8, effectiveBoxHeight - 176)),
    ),
  };
}

async function deliverPromptWithFallback(options: {
  readonly copySuccessMsg: string;
  readonly draftSuccessMsg: string;
  readonly insertComposerDraft?: (text: string) => boolean;
  readonly onNotice: (kind: "info" | "error", text: string) => void;
  readonly prompt: string;
}): Promise<void> {
  if (options.insertComposerDraft?.(options.prompt)) {
    options.onNotice("info", options.draftSuccessMsg);
    return;
  }
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(options.prompt);
      options.onNotice("info", options.copySuccessMsg);
      return;
    } catch {
      // Fall through to error notice.
    }
  }
  options.onNotice("error", translate(m.clipboardFailed));
}

function useWorkbenchBridge({
  iframeRef,
  instrumentedSrcDoc,
  isInstrumented,
  mode,
  nonce,
  onElementPick,
  onRuntimeError,
  onScroll,
}: {
  readonly iframeRef: RefObject<HTMLIFrameElement | null>;
  readonly instrumentedSrcDoc: string | null;
  readonly isInstrumented: boolean;
  readonly mode: WorkbenchInteractionMode;
  readonly nonce: string;
  readonly onElementPick: (
    pick: DraftPinState,
    scroll: SandboxScrollPayload,
  ) => void;
  readonly onRuntimeError: (
    payload: Omit<CapturedRuntimeError, "count" | "fingerprint" | "id">,
    fingerprint: string,
  ) => void;
  readonly onScroll: (scroll: SandboxScrollPayload) => void;
}) {
  const bridgePortRef = useRef<MessagePort | null>(null);
  const handshakeLockedRef = useRef(false);

  const closeBridgePort = useCallback(() => {
    const activePort = bridgePortRef.current;
    if (!activePort) return;
    activePort.onmessage = null;
    try {
      activePort.close();
    } catch {
      // Ignore already-closed port errors during teardown.
    }
    bridgePortRef.current = null;
  }, []);

  const postMode = useCallback((nextMode: WorkbenchInteractionMode) => {
    const port = bridgePortRef.current;
    if (!port) return;
    try {
      port.postMessage({
        channel: HTML_WORKBENCH_BRIDGE_CHANNEL,
        mode: nextMode,
        type: "set-mode",
      });
    } catch {
      // Port may close concurrently during reload or unmount.
    }
  }, []);

  useEffect(() => {
    postMode(mode);
  }, [mode, postMode]);

  const onPortMessage = useEffectEvent((event: MessageEvent) => {
    const parsed = parseBridgeMessage(event, nonce);
    if (!parsed) return;
    if (parsed.type === "ready") {
      onScroll(parsed.payload);
      postMode(mode);
      return;
    }
    if (parsed.type === "scroll") {
      onScroll(parsed.payload);
      return;
    }
    if (parsed.type === "runtime-error") {
      onRuntimeError(parsed.payload, runtimeErrorFingerprint(parsed.payload));
      return;
    }
    if (mode !== "annotate") return;
    const pick = parsed.payload;
    onElementPick(
      {
        anchorDocX: pick.anchorDocX,
        anchorDocY: pick.anchorDocY,
        selector: pick.selector,
        sourceKind: "element",
        tagName: pick.tagName,
        textExcerpt: pick.textExcerpt,
      },
      {
        docHeight: pick.docHeight,
        docWidth: pick.docWidth,
        scrollX: pick.scrollX,
        scrollY: pick.scrollY,
      },
    );
  });

  const onHandshake = useEffectEvent((event: MessageEvent) => {
    if (handshakeLockedRef.current) return;
    const port = parseBridgeInitHandshake(
      event,
      iframeRef.current?.contentWindow ?? null,
      nonce,
    );
    if (!port) return;

    handshakeLockedRef.current = true;
    window.removeEventListener("message", onHandshake);
    closeBridgePort();
    bridgePortRef.current = port;
    port.onmessage = (portEvent) => {
      if (bridgePortRef.current !== port) return;
      onPortMessage(portEvent);
    };
    if (typeof port.start === "function") {
      try {
        port.start();
      } catch {
        // Ignore runtimes where assigning onmessage already started the port.
      }
    }
    postMode(mode);
  });

  useLayoutEffect(() => {
    closeBridgePort();
    handshakeLockedRef.current = false;
    if (!isInstrumented || !instrumentedSrcDoc) return;
    window.addEventListener("message", onHandshake);
    return () => {
      window.removeEventListener("message", onHandshake);
      closeBridgePort();
      handshakeLockedRef.current = false;
    };
  }, [closeBridgePort, instrumentedSrcDoc, isInstrumented, nonce]);
}

const FOREGROUND_MODAL_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

function isVisibleModalElement(element: Element): boolean {
  if (!element.isConnected) return false;
  if (element instanceof HTMLElement && element.hidden) return false;
  if (element.closest("[hidden], [aria-hidden='true'], [inert]")) return false;
  if (
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    let cur: Element | null = element;
    while (cur && cur instanceof HTMLElement) {
      const cs = window.getComputedStyle(cur);
      if (
        cs.display === "none" ||
        cs.visibility === "hidden" ||
        cs.visibility === "collapse"
      ) {
        return false;
      }
      cur = cur.parentElement;
    }
  }
  return true;
}

function hasForegroundModalDialog(workbenchRoot: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const candidates = document.querySelectorAll(FOREGROUND_MODAL_SELECTOR);
  for (const el of candidates) {
    if (el.tagName === "DIALOG") {
      if (!el.hasAttribute("open")) continue;
      if (el.getAttribute("role") === "group") continue;
    }
    if (workbenchRoot && el.contains(workbenchRoot)) continue;
    if (!isVisibleModalElement(el)) continue;
    return true;
  }
  return false;
}

function useWorkbenchShortcuts({
  errorDrawerOpen,
  hasOpenBubble,
  mode,
  onCloseBubble,
  onCloseErrorDrawer,
  onSelectMode,
  workbenchRef,
}: {
  readonly errorDrawerOpen: boolean;
  readonly hasOpenBubble: boolean;
  readonly mode: WorkbenchInteractionMode;
  readonly onCloseBubble: () => void;
  readonly onCloseErrorDrawer: () => void;
  readonly onSelectMode: (mode: WorkbenchInteractionMode) => void;
  readonly workbenchRef: RefObject<HTMLDivElement | null>;
}) {
  const onCaptureKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (isImeKeyEvent(event)) return;
    if (hasForegroundModalDialog(workbenchRef.current)) return;
    if (event.key === "Escape") {
      if (hasOpenBubble) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseBubble();
        return;
      }
      if (errorDrawerOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseErrorDrawer();
        return;
      }
      if (mode === "annotate") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onSelectMode("view");
      }
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableElement(event.target)) return;
    const lower = event.key.toLowerCase();
    if (lower === "v") {
      event.preventDefault();
      onSelectMode("view");
    } else if (lower === "c") {
      event.preventDefault();
      onSelectMode("annotate");
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", onCaptureKeyDown, { capture: true });
    return () =>
      window.removeEventListener("keydown", onCaptureKeyDown, {
        capture: true,
      });
  }, []);
}

function useWorkbenchAnnotations({
  mode,
  nextIdRef,
  scale,
  showNotice,
}: {
  readonly mode: WorkbenchInteractionMode;
  readonly nextIdRef: RefObject<number>;
  readonly scale: number;
  readonly showNotice: (kind: "info" | "error", text: string) => void;
}) {
  const [pins, setPins] = useState<readonly HtmlWorkbenchPin[]>([]);
  const [draftPin, setDraftPin] = useState<DraftPinState | null>(null);
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [bubbleText, setBubbleText] = useState("");
  const bubbleTextareaRef = useRef<HTMLTextAreaElement>(null);
  const committingPinRef = useRef(false);

  useEffect(() => {
    committingPinRef.current = false;
    if (draftPin !== null || editingPinId !== null) {
      bubbleTextareaRef.current?.focus();
    }
  }, [draftPin, editingPinId]);

  const closePinBubble = () => {
    setDraftPin(null);
    setEditingPinId(null);
    setBubbleText("");
  };

  const openDraftPin = (pick: DraftPinState) => {
    if (pins.length >= HTML_WORKBENCH_MAX_PINS) {
      showNotice("error", translate(m.maxPinsReached));
      return;
    }
    committingPinRef.current = false;
    setEditingPinId(null);
    setDraftPin(pick);
    setBubbleText("");
  };

  const openPinForEdit = (pin: HtmlWorkbenchPin) => {
    committingPinRef.current = false;
    setDraftPin(null);
    setEditingPinId(pin.id);
    setBubbleText(pin.comment);
  };

  const allocatePinId = () => {
    if (
      typeof globalThis.crypto !== "undefined" &&
      typeof globalThis.crypto.randomUUID === "function"
    ) {
      return `pin-${globalThis.crypto.randomUUID()}`;
    }
    return `pin-${++nextIdRef.current}`;
  };

  const commitPinBubble = () => {
    if (committingPinRef.current) return;
    const trimmed = bubbleText.trim();
    if (!trimmed) {
      closePinBubble();
      return;
    }
    committingPinRef.current = true;
    let committed = false;
    try {
      if (editingPinId) {
        setPins((current) =>
          current.map((pin) =>
            pin.id === editingPinId ? { ...pin, comment: trimmed } : pin,
          ),
        );
        closePinBubble();
        committed = true;
        return;
      }
      if (draftPin) {
        const nextPin: HtmlWorkbenchPin = {
          ...draftPin,
          comment: trimmed,
          id: allocatePinId(),
        };
        setPins((current) =>
          current.length >= HTML_WORKBENCH_MAX_PINS
            ? current
            : [...current, nextPin],
        );
        closePinBubble();
        committed = true;
      }
    } finally {
      if (!committed) {
        committingPinRef.current = false;
      }
    }
  };

  const deletePin = (pinId: string) => {
    setPins((current) => current.filter((pin) => pin.id !== pinId));
    if (editingPinId === pinId) closePinBubble();
  };

  const clearAllPins = () => {
    setPins([]);
    closePinBubble();
  };

  const handleFallbackSurfaceClick = (
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => {
    if (mode !== "annotate") return;
    const rect = event.currentTarget.getBoundingClientRect();
    const isKeyboard =
      event.detail === 0 && event.clientX === 0 && event.clientY === 0;
    const localX = isKeyboard
      ? Math.max(0, rect.width / 2)
      : Math.max(0, event.clientX - rect.left);
    const localY = isKeyboard
      ? Math.max(0, rect.height / 2)
      : Math.max(0, event.clientY - rect.top);
    openDraftPin({
      anchorDocX: localX / scale,
      anchorDocY: localY / scale,
      selector: translate(m.unnamedRegion),
      sourceKind: "surface",
      tagName: "surface",
      textExcerpt: "",
    });
  };

  return {
    bubbleText,
    bubbleTextareaRef,
    clearAllPins,
    closePinBubble,
    commitPinBubble,
    deletePin,
    draftPin,
    editingPinId,
    handleFallbackSurfaceClick,
    openDraftPin,
    openPinForEdit,
    pins,
    setBubbleText,
  };
}

function HtmlArtifactWorkbenchInner({
  accountId,
  documentId,
  filename,
  onSwitchToNativePreview,
  previewUrl,
  textContent,
  versionId,
}: HtmlArtifactWorkbenchProps & { readonly accountId?: string }) {
  const t = useT();
  const roomOutlet = useRoomOutletContext();
  const canInsertIntoRoomComposer =
    typeof roomOutlet.insertComposerDraft === "function";

  const [preset, setPreset] = useState<HtmlViewportPreset>(() =>
    readHtmlViewportPreset(accountId, documentId),
  );
  const [mode, setMode] = useState<WorkbenchInteractionMode>("view");
  const [errors, setErrors] = useState<readonly CapturedRuntimeError[]>([]);
  const [errorDrawerOpen, setErrorDrawerOpen] = useState(false);
  const [scrollState, setScrollState] = useState<SandboxScrollPayload>({
    scrollX: 0,
    scrollY: 0,
    docWidth: 0,
    docHeight: 0,
  });
  const [notice, setNotice] = useState<FeedbackNotice | null>(null);
  const [nonce] = useState<string>(() => generateBridgeNonce());

  const workbenchRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const nextIdRef = useRef(1);
  const noticeTimerRef = useRef<number | null>(null);

  const stageSize = useStageSize(stageRef);
  const {
    instrumentedSrcDoc,
    isInstrumented,
    isLoading,
    loadError,
    retryLoad,
  } = useHtmlWorkbenchSource({
    documentId,
    nonce,
    previewUrl,
    textContent,
    versionId,
  });

  const showNotice = useCallback((kind: "info" | "error", text: string) => {
    const id = ++nextIdRef.current;
    setNotice({ id, kind, text });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice((current) => (current?.id === id ? null : current));
      noticeTimerRef.current = null;
    }, 2800);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    },
    [],
  );

  const targetWidth = preset === "auto" ? null : HTML_VIEWPORT_WIDTHS[preset];
  const availableStageWidth = Math.max(0, stageSize.width - 24);
  const scale =
    targetWidth !== null &&
    availableStageWidth > 0 &&
    availableStageWidth < targetWidth
      ? Math.max(0.2, availableStageWidth / targetWidth)
      : 1;
  const scaledBoxWidth =
    targetWidth !== null ? Math.round(targetWidth * scale) : null;
  const scaledBoxHeight =
    targetWidth !== null
      ? Math.max(420, stageSize.height > 24 ? stageSize.height - 24 : 520)
      : stageSize.height > 0
        ? Math.max(420, stageSize.height)
        : 520;
  const viewportLabel =
    preset === "auto"
      ? t(m.viewportAuto)
      : preset === "desktop"
        ? `${t(m.viewportDesktop)} 1280px`
        : preset === "tablet"
          ? `${t(m.viewportTablet)} 768px`
          : `${t(m.viewportMobile)} 390px`;

  const annotations = useWorkbenchAnnotations({
    mode,
    nextIdRef,
    scale,
    showNotice,
  });

  useWorkbenchBridge({
    iframeRef,
    instrumentedSrcDoc,
    isInstrumented,
    mode,
    nonce,
    onElementPick: (pick, scroll) => {
      if (mode !== "annotate") return;
      setScrollState(scroll);
      annotations.openDraftPin(pick);
    },
    onRuntimeError: (payload, fingerprint) => {
      const nextErrorId = `err-${++nextIdRef.current}`;
      setErrors((current) => {
        const existingIndex = current.findIndex(
          (item) => item.fingerprint === fingerprint,
        );
        if (existingIndex !== -1) {
          return current.map((item, idx) =>
            idx === existingIndex ? { ...item, count: item.count + 1 } : item,
          );
        }
        return current.length >= HTML_WORKBENCH_MAX_ERRORS
          ? current
          : [
              ...current,
              { ...payload, count: 1, fingerprint, id: nextErrorId },
            ];
      });
    },
    onScroll: setScrollState,
  });

  useWorkbenchShortcuts({
    errorDrawerOpen,
    hasOpenBubble:
      annotations.draftPin !== null || annotations.editingPinId !== null,
    mode,
    onCloseBubble: annotations.closePinBubble,
    onCloseErrorDrawer: () => setErrorDrawerOpen(false),
    onSelectMode: setMode,
    workbenchRef,
  });

  const activeEditingPin = annotations.editingPinId
    ? (annotations.pins.find((pin) => pin.id === annotations.editingPinId) ??
      null)
    : null;
  const activeBubbleIndex = activeEditingPin
    ? annotations.pins.findIndex((pin) => pin.id === activeEditingPin.id) + 1
    : annotations.pins.length + 1;
  const activeBubbleAnchor = activeEditingPin ?? annotations.draftPin;
  const bubblePosition = activeBubbleAnchor
    ? computeBubblePosition({
        anchor: activeBubbleAnchor,
        effectiveBoxHeight: scaledBoxHeight,
        effectiveBoxWidth: scaledBoxWidth ?? Math.max(stageSize.width, 320),
        scale,
        scrollState,
      })
    : null;
  const totalErrorCount = errors.reduce((sum, item) => sum + item.count, 0);

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-app-surface"
      data-html-workbench-mode={mode}
      data-html-workbench-preset={preset}
      data-testid="html-artifact-workbench"
      ref={workbenchRef}
    >
      <WorkbenchToolbar
        errorDrawerOpen={errorDrawerOpen}
        mode={mode}
        onSelectMode={setMode}
        onSelectPreset={(nextPreset) => {
          setPreset(nextPreset);
          writeHtmlViewportPreset(accountId, documentId, nextPreset);
        }}
        onSwitchToNativePreview={onSwitchToNativePreview}
        onToggleErrorDrawer={() => setErrorDrawerOpen((open) => !open)}
        preset={preset}
        scalePercent={Math.round(scale * 100)}
        targetWidth={targetWidth}
        totalErrorCount={totalErrorCount}
      />

      <WorkbenchNoticeBar
        isInstrumented={isInstrumented}
        mode={mode}
        notice={notice}
      />

      {errors.length > 0 && errorDrawerOpen ? (
        <RuntimeErrorsDrawer
          canInsertIntoRoomComposer={canInsertIntoRoomComposer}
          errors={errors}
          onAskAssistantFix={() => {
            if (errors.length === 0) return;
            void deliverPromptWithFallback({
              copySuccessMsg: translate(m.errorsCopied),
              draftSuccessMsg: translate(m.errorsSentToDraft),
              insertComposerDraft: roomOutlet.insertComposerDraft,
              onNotice: showNotice,
              prompt: formatRuntimeErrorsPrompt({
                errors,
                labels: {
                  header: translate(m.promptFixHeader, {
                    filename,
                    viewport: viewportLabel,
                  }),
                  kindRejection: translate(m.errorKindRejection),
                  kindRuntime: translate(m.errorKindRuntime),
                },
              }),
            });
          }}
          onClear={() => {
            setErrors([]);
            setErrorDrawerOpen(false);
          }}
        />
      ) : null}

      <WorkbenchStage
        activeBubbleAnchor={activeBubbleAnchor}
        activeBubbleIndex={activeBubbleIndex}
        bubblePosition={bubblePosition}
        bubbleText={annotations.bubbleText}
        bubbleTextareaRef={annotations.bubbleTextareaRef}
        draftPin={annotations.draftPin}
        editingPinId={annotations.editingPinId}
        filename={filename}
        iframeRef={iframeRef}
        instrumentedSrcDoc={instrumentedSrcDoc}
        isInstrumented={isInstrumented}
        isLoading={isLoading}
        loadError={loadError}
        mode={mode}
        onCancelBubble={annotations.closePinBubble}
        onChangeBubbleText={annotations.setBubbleText}
        onCommitBubble={annotations.commitPinBubble}
        onFallbackSurfaceClick={annotations.handleFallbackSurfaceClick}
        onOpenPin={annotations.openPinForEdit}
        onRetryLoad={retryLoad}
        pins={annotations.pins}
        previewUrl={previewUrl}
        scale={scale}
        scaledBoxHeight={scaledBoxHeight}
        scaledBoxWidth={scaledBoxWidth}
        scrollState={scrollState}
        stageRef={stageRef}
        stageWidth={stageSize.width}
        targetWidth={targetWidth}
      />

      {annotations.pins.length > 0 ? (
        <AnnotationsTray
          canInsertIntoRoomComposer={canInsertIntoRoomComposer}
          onClearAll={annotations.clearAllPins}
          onDeletePin={annotations.deletePin}
          onEditPin={annotations.openPinForEdit}
          onSendMerged={() => {
            if (annotations.pins.length === 0) return;
            void deliverPromptWithFallback({
              copySuccessMsg: translate(m.pinsCopied),
              draftSuccessMsg: translate(m.pinsSentToDraft),
              insertComposerDraft: roomOutlet.insertComposerDraft,
              onNotice: showNotice,
              prompt: formatAnnotationsPrompt({
                labels: {
                  coordsLabel: translate(m.promptCoordsLabel),
                  header: translate(m.promptAnnotationsHeader, {
                    count: annotations.pins.length,
                    filename,
                    viewport: viewportLabel,
                  }),
                  targetLabel: translate(m.promptTargetLabel),
                  textLabel: translate(m.promptTextLabel),
                },
                pins: annotations.pins,
              }),
            });
          }}
          pins={annotations.pins}
        />
      ) : null}
    </div>
  );
}

function WorkbenchNoticeBar({
  isInstrumented,
  mode,
  notice,
}: {
  readonly isInstrumented: boolean;
  readonly mode: WorkbenchInteractionMode;
  readonly notice: FeedbackNotice | null;
}) {
  const t = useT();
  if (notice) {
    return (
      <div
        className={
          notice.kind === "error"
            ? "flex shrink-0 items-center justify-between gap-2 border-b border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-1 text-xs text-(--app-status-danger-text)"
            : "flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-app-canvas px-3 py-1 text-xs text-app-ink"
        }
        data-testid="html-workbench-notice"
        role={notice.kind === "error" ? "alert" : "status"}
      >
        <Icon
          icon={notice.kind === "error" ? AlertCircleIcon : Tick02Icon}
          size={13}
        />
        <span>{notice.text}</span>
      </div>
    );
  }
  if (mode === "annotate") {
    return (
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-app-canvas px-3 py-1 text-xs text-app-muted"
        data-testid="html-workbench-annotate-hint"
      >
        <span>
          {t(isInstrumented ? m.annotateHint : m.annotateFallbackHint)}
        </span>
      </div>
    );
  }
  return null;
}

function WorkbenchStage({
  activeBubbleAnchor,
  activeBubbleIndex,
  bubblePosition,
  bubbleText,
  bubbleTextareaRef,
  draftPin,
  editingPinId,
  filename,
  iframeRef,
  instrumentedSrcDoc,
  isInstrumented,
  isLoading,
  loadError,
  mode,
  onCancelBubble,
  onChangeBubbleText,
  onCommitBubble,
  onFallbackSurfaceClick,
  onOpenPin,
  onRetryLoad,
  pins,
  previewUrl,
  scale,
  scaledBoxHeight,
  scaledBoxWidth,
  scrollState,
  stageRef,
  stageWidth,
  targetWidth,
}: {
  readonly activeBubbleAnchor: Pick<DraftPinState, "selector"> | null;
  readonly activeBubbleIndex: number;
  readonly bubblePosition: {
    readonly left: number;
    readonly top: number;
  } | null;
  readonly bubbleText: string;
  readonly bubbleTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly draftPin: DraftPinState | null;
  readonly editingPinId: string | null;
  readonly filename: string;
  readonly iframeRef: RefObject<HTMLIFrameElement | null>;
  readonly instrumentedSrcDoc: string | null;
  readonly isInstrumented: boolean;
  readonly isLoading: boolean;
  readonly loadError: string | null;
  readonly mode: WorkbenchInteractionMode;
  readonly onCancelBubble: () => void;
  readonly onChangeBubbleText: (value: string) => void;
  readonly onCommitBubble: () => void;
  readonly onFallbackSurfaceClick: (
    event: ReactMouseEvent<HTMLButtonElement>,
  ) => void;
  readonly onOpenPin: (pin: HtmlWorkbenchPin) => void;
  readonly onRetryLoad: () => void;
  readonly pins: readonly HtmlWorkbenchPin[];
  readonly previewUrl?: string;
  readonly scale: number;
  readonly scaledBoxHeight: number;
  readonly scaledBoxWidth: number | null;
  readonly scrollState: SandboxScrollPayload;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly stageWidth: number;
  readonly targetWidth: number | null;
}) {
  const t = useT();
  const visiblePaperWidth =
    scaledBoxWidth ?? (stageWidth > 0 ? stageWidth : null);
  const isPointInsidePaper = (left: number, top: number) =>
    top >= 0 &&
    top <= scaledBoxHeight &&
    left >= 0 &&
    (visiblePaperWidth === null || left <= visiblePaperWidth);
  const draftLeft = draftPin
    ? (draftPin.anchorDocX - scrollState.scrollX) * scale
    : 0;
  const draftTop = draftPin
    ? (draftPin.anchorDocY - scrollState.scrollY) * scale
    : 0;

  return (
    <div
      className={
        targetWidth !== null
          ? "relative min-h-0 flex-1 overflow-auto bg-app-canvas p-3"
          : "relative min-h-0 flex-1 overflow-auto bg-app-canvas"
      }
      data-testid="html-workbench-stage"
      ref={stageRef}
    >
      {isLoading ? (
        <div
          className="flex h-full min-h-[420px] items-center justify-center gap-2 text-sm text-app-muted"
          role="status"
        >
          <Spinner size={16} />
          <span>{t(m.loadingSource)}</span>
        </div>
      ) : loadError ? (
        <div
          className="flex h-full min-h-[420px] flex-col items-center justify-center gap-3 p-6 text-center"
          data-testid="html-workbench-integrity-error"
          role="alert"
        >
          <div className="flex max-w-md flex-col items-center gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-3 text-(--app-status-danger-text)">
            <Icon icon={AlertCircleIcon} size={18} />
            <p className="text-sm font-medium">{loadError}</p>
          </div>
          <Button
            data-testid="html-workbench-retry-load"
            onClick={onRetryLoad}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <div
          className={
            targetWidth !== null
              ? "relative mx-auto overflow-hidden rounded-md bg-white text-neutral-900 [color-scheme:light] ring-1 ring-border/70 shadow-sm"
              : "relative h-full min-h-[420px] w-full overflow-hidden bg-white text-neutral-900 [color-scheme:light]"
          }
          data-testid="html-workbench-paper"
          style={
            scaledBoxWidth !== null
              ? { height: scaledBoxHeight, width: scaledBoxWidth }
              : { height: scaledBoxHeight }
          }
        >
          <div
            className={
              targetWidth !== null
                ? "h-full w-full overflow-hidden rounded-md"
                : "h-full w-full overflow-hidden"
            }
          >
            <div
              className="h-full w-full"
              data-testid="html-workbench-scaler"
              style={
                targetWidth !== null
                  ? {
                      height: Math.round(scaledBoxHeight / scale),
                      transform: `scale(${scale})`,
                      transformOrigin: "top left",
                      width: targetWidth,
                    }
                  : { height: scaledBoxHeight }
              }
            >
              {isInstrumented && instrumentedSrcDoc ? (
                <iframe
                  className="block h-full min-h-0 w-full border-0 bg-white"
                  ref={iframeRef}
                  sandbox="allow-scripts"
                  // Intentionally retained for upstream preview-session-recovery.test.tsx
                  // compatibility; per the HTML spec srcDoc always supersedes src.
                  src={previewUrl}
                  srcDoc={instrumentedSrcDoc}
                  title={t(filePreviewMessages.previewFile, { name: filename })}
                />
              ) : previewUrl ? (
                <iframe
                  className="block h-full min-h-0 w-full border-0 bg-white"
                  ref={iframeRef}
                  sandbox="allow-scripts"
                  src={previewUrl}
                  title={t(filePreviewMessages.previewFile, { name: filename })}
                />
              ) : null}
            </div>
          </div>

          {!isInstrumented && mode === "annotate" ? (
            <button
              aria-label={t(m.annotateFallbackHint)}
              className="absolute inset-0 z-10 block h-full w-full cursor-crosshair border-0 bg-transparent p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              data-testid="html-workbench-fallback-overlay"
              onClick={onFallbackSurfaceClick}
              type="button"
            />
          ) : null}

          <div
            className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
            data-testid="html-workbench-pins-layer"
          >
            {pins.map((pin, index) => {
              const displayNumber = index + 1;
              const left = (pin.anchorDocX - scrollState.scrollX) * scale;
              const top = (pin.anchorDocY - scrollState.scrollY) * scale;
              if (!isPointInsidePaper(left, top)) {
                return null;
              }
              const isSelected = editingPinId === pin.id;
              return (
                <button
                  aria-label={t(m.pinBadgeAria, { index: displayNumber })}
                  className={
                    isSelected
                      ? "pointer-events-auto absolute flex size-[22px] items-center justify-center rounded-full bg-neutral-950 text-[11px] font-semibold tabular-nums text-white ring-2 ring-ring shadow-md transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      : "pointer-events-auto absolute flex size-[22px] items-center justify-center rounded-full bg-neutral-900 text-[11px] font-semibold tabular-nums text-white ring-2 ring-white shadow-md transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  }
                  data-pin-index={displayNumber}
                  data-testid={`html-workbench-pin-${displayNumber}`}
                  key={pin.id}
                  onClick={() => onOpenPin(pin)}
                  style={{
                    left: Math.round(left),
                    top: Math.round(top),
                    transform: "translate(-50%, -50%)",
                  }}
                  type="button"
                >
                  {displayNumber}
                </button>
              );
            })}

            {draftPin && isPointInsidePaper(draftLeft, draftTop) ? (
              <span
                aria-hidden="true"
                className="absolute flex size-[22px] items-center justify-center rounded-full bg-neutral-900 text-[11px] font-semibold tabular-nums text-white ring-2 ring-white shadow-md"
                style={{
                  left: Math.round(draftLeft),
                  top: Math.round(draftTop),
                  transform: "translate(-50%, -50%)",
                }}
              >
                {pins.length + 1}
              </span>
            ) : null}

            {activeBubbleAnchor && bubblePosition ? (
              <PinCommentPopover
                index={activeBubbleIndex}
                left={bubblePosition.left}
                onCancel={onCancelBubble}
                onChangeText={onChangeBubbleText}
                onCommit={onCommitBubble}
                selector={activeBubbleAnchor.selector}
                text={bubbleText}
                textareaRef={bubbleTextareaRef}
                top={bubblePosition.top}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function WorkbenchToolbar({
  errorDrawerOpen,
  mode,
  onSelectMode,
  onSelectPreset,
  onSwitchToNativePreview,
  onToggleErrorDrawer,
  preset,
  scalePercent,
  targetWidth,
  totalErrorCount,
}: {
  readonly errorDrawerOpen: boolean;
  readonly mode: WorkbenchInteractionMode;
  readonly onSelectMode: (mode: WorkbenchInteractionMode) => void;
  readonly onSelectPreset: (preset: HtmlViewportPreset) => void;
  readonly onSwitchToNativePreview?: () => void;
  readonly onToggleErrorDrawer: () => void;
  readonly preset: HtmlViewportPreset;
  readonly scalePercent: number;
  readonly targetWidth: number | null;
  readonly totalErrorCount: number;
}) {
  const t = useT();
  const presetLabel = (id: HtmlViewportPreset) => {
    if (id === "auto") return t(m.viewportAuto);
    if (id === "desktop") return t(m.viewportDesktop);
    if (id === "tablet") return t(m.viewportTablet);
    return t(m.viewportMobile);
  };

  return (
    <div
      aria-label={t(m.workbenchToolbarAria)}
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-app-surface px-2.5 py-1.5"
      role="toolbar"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <div
          aria-label={t(m.viewportGroupAria)}
          className="inline-flex max-w-full flex-wrap items-center rounded-md border border-border/70 bg-app-canvas p-0.5"
          role="radiogroup"
        >
          {VIEWPORT_ITEMS.map(({ icon, id }) => {
            const selected = preset === id;
            return (
              <button
                aria-checked={selected}
                className={
                  selected
                    ? "inline-flex h-6 items-center gap-1 rounded-[5px] bg-app-surface px-2 text-xs font-medium text-app-ink shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    : "inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                }
                data-viewport-preset={id}
                key={id}
                onClick={() => onSelectPreset(id)}
                role="radio"
                type="button"
              >
                <Icon icon={icon} size={13} />
                <span>{presetLabel(id)}</span>
              </button>
            );
          })}
        </div>
        {targetWidth !== null ? (
          <span
            className="rounded border border-border/60 bg-app-canvas px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-app-muted"
            data-testid="html-workbench-scale-badge"
          >
            {t(m.viewportScaleBadge, {
              percent: String(scalePercent),
              width: String(targetWidth),
            })}
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {totalErrorCount > 0 ? (
          <button
            aria-expanded={errorDrawerOpen}
            aria-label={t(m.runtimeErrorsToggleAria, {
              count: totalErrorCount,
            })}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2 text-xs font-medium tabular-nums text-(--app-status-danger-text) transition-colors hover:bg-[var(--app-danger-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="html-workbench-error-pill"
            onClick={onToggleErrorDrawer}
            type="button"
          >
            <Icon icon={AlertCircleIcon} size={13} />
            <span>{t(m.runtimeErrorsCount, { count: totalErrorCount })}</span>
            <Icon
              icon={errorDrawerOpen ? ArrowUp01Icon : ArrowDown01Icon}
              size={12}
            />
          </button>
        ) : null}

        <div
          aria-label={t(m.modeGroupAria)}
          className="inline-flex items-center rounded-md border border-border/70 bg-app-canvas p-0.5"
          role="radiogroup"
        >
          <button
            aria-checked={mode === "view"}
            className={
              mode === "view"
                ? "inline-flex h-6 items-center gap-1 rounded-[5px] bg-app-surface px-2 text-xs font-medium text-app-ink shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                : "inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            }
            data-testid="html-workbench-mode-view"
            onClick={() => onSelectMode("view")}
            role="radio"
            title={t(m.modeViewTitle)}
            type="button"
          >
            <Icon icon={ViewIcon} size={13} />
            <span>{t(m.modeView)}</span>
            <kbd className="hidden rounded border border-border/70 px-1 font-mono text-[10px] text-app-subtle sm:inline">
              V
            </kbd>
          </button>
          <button
            aria-checked={mode === "annotate"}
            className={
              mode === "annotate"
                ? "inline-flex h-6 items-center gap-1 rounded-[5px] bg-primary px-2 text-xs font-medium text-primary-foreground shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                : "inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            }
            data-testid="html-workbench-mode-annotate"
            onClick={() => onSelectMode("annotate")}
            role="radio"
            title={t(m.modeAnnotateTitle)}
            type="button"
          >
            <Icon icon={CommentAdd01Icon} size={13} />
            <span>{t(m.modeAnnotate)}</span>
            <kbd className="hidden rounded border border-current/25 px-1 font-mono text-[10px] opacity-80 sm:inline">
              C
            </kbd>
          </button>
        </div>

        {onSwitchToNativePreview ? (
          <button
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border/70 bg-app-canvas px-2 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="html-workbench-switch-native"
            onClick={onSwitchToNativePreview}
            title={t(m.switchToNativePreviewTitle)}
            type="button"
          >
            <Icon icon={ComputerIcon} size={13} />
            <span>{t(m.switchToNativePreview)}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function RuntimeErrorsDrawer({
  canInsertIntoRoomComposer,
  errors,
  onAskAssistantFix,
  onClear,
}: {
  readonly canInsertIntoRoomComposer: boolean;
  readonly errors: readonly CapturedRuntimeError[];
  readonly onAskAssistantFix: () => void;
  readonly onClear: () => void;
}) {
  const t = useT();
  return (
    <div
      aria-label={t(m.runtimeErrorsTitle)}
      className="shrink-0 border-b border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2"
      data-testid="html-workbench-error-drawer"
      role="region"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-(--app-status-danger-text)">
          {t(m.runtimeErrorsTitle)}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            data-testid="html-workbench-clear-errors"
            data-voice-readonly=""
            onClick={onClear}
            size="compact"
            tone="ghost"
          >
            {t(m.clearErrors)}
          </Button>
          <Button
            data-testid="html-workbench-fix-errors"
            onClick={onAskAssistantFix}
            size="compact"
            tone="secondary"
          >
            <Icon
              icon={canInsertIntoRoomComposer ? SparklesIcon : Copy01Icon}
              size={13}
            />
            {t(
              canInsertIntoRoomComposer
                ? m.askAssistantToFix
                : m.copyErrorsForAssistant,
            )}
          </Button>
        </div>
      </div>
      <ul className="mt-2 max-h-36 space-y-1.5 overflow-y-auto pr-1">
        {errors.map((err) => {
          const location =
            err.line !== undefined && err.column !== undefined
              ? t(m.errorLineColLocation, {
                  col: err.column,
                  line: err.line,
                })
              : err.line !== undefined
                ? t(m.errorLineLocation, { line: err.line })
                : null;
          return (
            <li
              className="flex items-start justify-between gap-2 rounded border border-[var(--app-status-danger-border)] bg-app-surface px-2 py-1.5 text-xs"
              key={err.id}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-[var(--app-status-danger-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-(--app-status-danger-text)">
                    {t(
                      err.kind === "unhandledrejection"
                        ? m.errorKindRejection
                        : m.errorKindRuntime,
                    )}
                  </span>
                  {location ? (
                    <span className="font-mono text-[11px] tabular-nums text-app-subtle">
                      {location}
                    </span>
                  ) : null}
                  {err.count > 1 ? (
                    <span className="rounded bg-app-canvas px-1 font-mono text-[10px] font-medium tabular-nums text-app-muted">
                      {t(m.errorRepeatCount, { count: err.count })}
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 break-words font-mono text-[11px] leading-4 text-app-ink">
                  {err.message}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PinCommentPopover({
  index,
  left,
  onCancel,
  onChangeText,
  onCommit,
  selector,
  text,
  textareaRef,
  top,
}: {
  readonly index: number;
  readonly left: number;
  readonly onCancel: () => void;
  readonly onChangeText: (value: string) => void;
  readonly onCommit: () => void;
  readonly selector: string;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly top: number;
}) {
  const t = useT();
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeKeyEvent(event)) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onCommit();
    }
  };

  return (
    <div
      aria-label={t(m.pinBubbleTitle, { index })}
      className="pointer-events-auto absolute z-30 w-[272px] max-w-[calc(100%-16px)] rounded-lg border border-border bg-popover p-2.5 text-app-ink shadow-lg"
      data-testid="html-workbench-pin-bubble"
      role="region"
      style={{ left, top }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-semibold text-app-ink">
          {t(m.pinBubbleTitle, { index })}
        </span>
        <span className="truncate font-mono text-[10px] text-app-subtle">
          {selector}
        </span>
      </div>
      <textarea
        aria-label={t(m.pinCommentAria, { index })}
        className="mt-2 block w-full resize-none rounded-md border border-border bg-app-surface px-2 py-1.5 text-xs text-app-ink placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="html-workbench-pin-textarea"
        onChange={(event) => onChangeText(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={t(m.pinCommentPlaceholder)}
        ref={textareaRef}
        rows={3}
        value={text}
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="truncate text-[10px] text-app-subtle">
          {t(m.pinShortcutHint)}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            data-testid="html-workbench-pin-cancel"
            onClick={onCancel}
            size="compact"
            tone="ghost"
          >
            {t(m.pinCancel)}
          </Button>
          <Button
            data-testid="html-workbench-pin-save"
            disabled={!text.trim()}
            onClick={onCommit}
            size="compact"
            tone="primary"
          >
            {t(m.pinSave)}
          </Button>
        </div>
      </div>
    </div>
  );
}

function AnnotationsTray({
  canInsertIntoRoomComposer,
  onClearAll,
  onDeletePin,
  onEditPin,
  onSendMerged,
  pins,
}: {
  readonly canInsertIntoRoomComposer: boolean;
  readonly onClearAll: () => void;
  readonly onDeletePin: (id: string) => void;
  readonly onEditPin: (pin: HtmlWorkbenchPin) => void;
  readonly onSendMerged: () => void;
  readonly pins: readonly HtmlWorkbenchPin[];
}) {
  const t = useT();
  return (
    <div
      aria-label={t(m.annotationsTrayAria)}
      className="shrink-0 border-t border-border/70 bg-app-surface px-3 py-2"
      data-testid="html-workbench-pins-tray"
      role="region"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium tabular-nums text-app-ink">
          {t(m.annotationsCount, { count: pins.length })}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            data-testid="html-workbench-clear-pins"
            data-voice-risk="never"
            onClick={onClearAll}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={13} />
            {t(m.clearAllPins)}
          </Button>
          <Button
            data-testid="html-workbench-send-pins"
            data-voice-risk="never"
            onClick={onSendMerged}
            size="compact"
            tone="primary"
          >
            <Icon
              icon={canInsertIntoRoomComposer ? SentIcon : Copy01Icon}
              size={13}
            />
            {t(
              canInsertIntoRoomComposer ? m.sendMergedPins : m.copyMergedPins,
              { count: pins.length },
            )}
          </Button>
        </div>
      </div>
      <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto pr-1">
        {pins.map((pin, index) => {
          const displayNumber = index + 1;
          return (
            <li
              className="flex items-start justify-between gap-2 rounded-md border border-border/60 bg-app-canvas px-2 py-1.5 text-xs"
              key={pin.id}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-semibold tabular-nums text-primary-foreground">
                  {displayNumber}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="break-words text-xs text-app-ink">
                    {pin.comment}
                  </p>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-app-subtle">
                    {pin.selector}
                    {pin.textExcerpt ? ` · "${pin.textExcerpt}"` : ""}
                  </p>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  aria-label={t(m.editPinAria, { index: displayNumber })}
                  className="inline-flex size-6 items-center justify-center rounded text-app-muted transition-colors hover:bg-accent hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`html-workbench-edit-pin-${displayNumber}`}
                  onClick={() => onEditPin(pin)}
                  type="button"
                >
                  <Icon icon={Edit02Icon} size={13} />
                </button>
                <button
                  aria-label={t(m.deletePinAria, { index: displayNumber })}
                  className="inline-flex size-6 items-center justify-center rounded text-app-muted transition-colors hover:bg-[var(--app-danger-hover)] hover:text-(--app-status-danger-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`html-workbench-delete-pin-${displayNumber}`}
                  data-voice-risk="never"
                  onClick={() => onDeletePin(pin.id)}
                  type="button"
                >
                  <Icon icon={Delete02Icon} size={13} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
