import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Attachment01Icon,
  Cancel01Icon,
  ClipboardCopyIcon,
  ClipboardIcon,
  EraserIcon,
  EyeIcon,
  FlashIcon,
  Layout2ColumnIcon,
  Layout2RowIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { fileToBase64, type HerdrCoreClient } from "./api";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import {
  TerminalContextMenu,
  type TerminalContextMenuItem,
} from "./terminal-context-menu";
import {
  DEFAULT_XTERM_FONT_SIZE,
  ensureTerminalFontsLoaded,
  readTerminalFontSize,
  writeTerminalFontSize,
  XTERM_FONT_SIZE_EVENT,
  XTERM_FONT_SIZE_STORAGE_KEY,
} from "./terminal-fonts";
import { readPreference, writePreference } from "./terminal-project";
import type {
  HerdrCoreAttachClientMessage,
  HerdrCoreAttachServerMessage,
} from "./types";
import { useHerdrClipboard } from "./use-herdr-clipboard";
import {
  resolveXtermSearchDecorations,
  resolveXtermTheme,
  XTERM_FONT_FAMILY,
} from "./xterm-theme";

interface XtermLike {
  cols: number;
  rows: number;
  options?: { theme?: unknown; fontSize?: number; fontFamily?: string };
  unicode?: { activeVersion: string };
  textarea?: HTMLTextAreaElement;
  buffer?: { active: { baseY: number; viewportY: number } };
  attachCustomKeyEventHandler?(
    handler: (event: KeyboardEvent) => boolean,
  ): void;
  clear?(): void;
  clearTextureAtlas?(): void;
  hasSelection?(): boolean;
  getSelection?(): string;
  selectAll?(): void;
  paste?(data: string): void;
  onScroll?(callback: () => void): { dispose(): void };
  onWriteParsed?(callback: () => void): { dispose(): void };
  scrollToLine?(line: number): void;
  open(container: HTMLElement): void;
  write(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  loadAddon(addon: unknown): void;
  onData(listener: (data: string) => void): { dispose(): void };
  dispose(): void;
}

interface FitAddonLike {
  fit(): void;
}

interface SearchAddonLike {
  findNext(term: string, options?: Record<string, unknown>): boolean;
  findPrevious(term: string, options?: Record<string, unknown>): boolean;
  clearDecorations(): void;
  onDidChangeResults?: (
    listener: (event: { resultIndex: number; resultCount: number }) => void,
  ) => { dispose(): void };
  dispose?(): void;
}

export type LazyXtermConnectionPhase =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "closed"
  | "error";

export interface LazyXtermPaneControls {
  readonly phase: LazyXtermConnectionPhase;
  readonly observe: boolean;
  readonly uploading: boolean;
  readonly fontSize: number;
  readonly openSearch: () => void;
  readonly triggerUpload: () => void;
  readonly clearScreen: () => void;
  readonly toggleMode: () => void;
  readonly reconnect: () => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetZoom: () => void;
}

export interface LazyXtermViewProps {
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly toolbar?: (
    writable: boolean,
    controls: LazyXtermPaneControls,
  ) => ReactNode;
  readonly toolbarTrailing?: (
    writable: boolean,
    controls: LazyXtermPaneControls,
  ) => ReactNode;
  readonly onEscapeFocus?: () => void;
  readonly compact?: boolean;
  /** Collapses inline Upload/Find/Release chrome so narrow split panes keep a Raycast-clean header. */
  readonly compactHeader?: boolean;
  readonly scrollKey?: string;
  readonly interactive?: boolean;
  readonly focused?: boolean;
  readonly visible?: boolean;
  readonly onModeChange?: (interactive: boolean) => void;
  readonly onSplitHorizontal?: () => void;
  readonly onSplitVertical?: () => void;
  readonly onClosePane?: () => void;
  readonly canSplit?: boolean;
  readonly initialCols?: number;
  readonly initialRows?: number;
  readonly history?: number;
  readonly onStatusMessage?: (message: HerdrCoreAttachServerMessage) => void;
}

interface LandedFileNotice {
  readonly path: string;
  readonly name: string;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_WRITE_BYTES_PER_FRAME = 131_072;
const KEYSTROKE_ECHO_FAST_WINDOW_MS = 150;
const KEYSTROKE_ECHO_FAST_MAX_BYTES = 16_384;
const RESIZE_DEBOUNCE_MS = 50;
const WAKE_CHECK_INTERVAL_MS = 5_000;
const WAKE_JUMP_THRESHOLD_MS = 15_000;
const PING_WATCHDOG_TIMEOUT_MS = 4_000;
const ZOOM_BADGE_DURATION_MS = 1_200;

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/iu.test(
    navigator.platform || navigator.userAgent,
  );
}

export function LazyXtermView({
  client,
  address,
  compact = false,
  compactHeader = false,
  toolbar,
  toolbarTrailing,
  onEscapeFocus,
  scrollKey,
  interactive = false,
  focused = true,
  visible = true,
  onModeChange,
  onSplitHorizontal,
  onSplitVertical,
  onClosePane,
  canSplit = false,
  initialCols = 100,
  initialRows = 30,
  history = 200,
  onStatusMessage,
}: LazyXtermViewProps) {
  const t = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasBoxRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchBarRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XtermLike | null>(null);
  const fitRef = useRef<FitAddonLike | null>(null);
  const searchAddonRef = useRef<SearchAddonLike | null>(null);
  const observeRef = useRef(!interactive);
  const focusRef = useRef(focused);
  const onEscapeFocusRef = useRef(onEscapeFocus);
  const zoomBadgeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    onEscapeFocusRef.current = onEscapeFocus;
  }, [onEscapeFocus]);
  useEffect(() => {
    focusRef.current = focused;
    const activeEl =
      typeof document !== "undefined" ? document.activeElement : null;
    if (
      focused &&
      !observeRef.current &&
      !(activeEl instanceof Element && activeEl.closest("[data-pane-toolbar]"))
    ) {
      termRef.current?.focus();
    }
  }, [focused]);

  const dragDepthRef = useRef(0);
  const initialSizeRef = useRef({ cols: initialCols, rows: initialRows });
  const onStatusRef = useRef(onStatusMessage);

  useEffect(() => {
    onStatusRef.current = onStatusMessage;
  }, [onStatusMessage]);

  useEffect(() => {
    initialSizeRef.current = { cols: initialCols, rows: initialRows };
  }, [initialCols, initialRows]);

  const [observe, setObserve] = useState(!interactive);
  const [phase, setPhase] = useState<LazyXtermConnectionPhase>("connecting");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [landedFile, setLandedFile] = useState<LandedFileNotice | null>(null);
  const pathCopy = useHerdrClipboard();
  const [reconnectToken, setReconnectToken] = useState(0);
  const [observeNudge, setObserveNudge] = useState(false);
  const [surfaceBg, setSurfaceBg] = useState<string | undefined>(
    () => resolveXtermTheme().background,
  );

  // P1-B: Persisted font size zoom state + transient HUD indicator
  const [fontSize, setFontSize] = useState<number>(() =>
    readTerminalFontSize(),
  );
  const fontSizeRef = useRef(fontSize);
  const [zoomBadgeVisible, setZoomBadgeVisible] = useState(false);

  // P1-B: In-terminal search bar state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchResults, setSearchResults] = useState<{
    readonly index: number;
    readonly count: number;
  }>({ index: -1, count: 0 });

  // P1-B: Right-click context menu state
  const [contextMenu, setContextMenu] = useState<{
    readonly x: number;
    readonly y: number;
    readonly hasSelection: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    fontSizeRef.current = fontSize;
  }, [fontSize]);

  const sendControl = useCallback((message: HerdrCoreAttachClientMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }, []);

  const refitNow = useCallback(() => {
    const host = hostRef.current;
    const fit = fitRef.current;
    const term = termRef.current;
    if (!host || !fit || !term || !host.clientWidth || !host.clientHeight) {
      return;
    }
    const prevCols = term.cols;
    const prevRows = term.rows;
    try {
      fit.fit();
    } catch {
      return;
    }
    if (
      !observeRef.current &&
      (term.cols !== prevCols || term.rows !== prevRows)
    ) {
      sendControl({
        type: "resize",
        cols: term.cols,
        rows: term.rows,
      });
    }
  }, [sendControl]);

  const applyFontSizeToTerminal = useCallback(
    (nextSize: number, showBadge: boolean) => {
      setFontSize(nextSize);
      const term = termRef.current;
      if (term?.options && term.options.fontSize !== nextSize) {
        term.options.fontSize = nextSize;
        term.clearTextureAtlas?.();
        refitNow();
      }
      if (showBadge) {
        setZoomBadgeVisible(true);
        if (zoomBadgeTimerRef.current !== null) {
          window.clearTimeout(zoomBadgeTimerRef.current);
        }
        zoomBadgeTimerRef.current = window.setTimeout(() => {
          zoomBadgeTimerRef.current = null;
          setZoomBadgeVisible(false);
        }, ZOOM_BADGE_DURATION_MS);
      }
    },
    [refitNow],
  );

  useEffect(
    () => () => {
      if (zoomBadgeTimerRef.current !== null) {
        window.clearTimeout(zoomBadgeTimerRef.current);
        zoomBadgeTimerRef.current = null;
      }
    },
    [],
  );

  // Sync font size across all open panes in the same window or across tabs.
  useEffect(() => {
    const onCustomZoom = (event: Event) => {
      const detail = (event as CustomEvent<number>).detail;
      if (typeof detail === "number" && Number.isFinite(detail)) {
        applyFontSizeToTerminal(detail, false);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== XTERM_FONT_SIZE_STORAGE_KEY) return;
      applyFontSizeToTerminal(readTerminalFontSize(), false);
    };
    window.addEventListener(XTERM_FONT_SIZE_EVENT, onCustomZoom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(XTERM_FONT_SIZE_EVENT, onCustomZoom);
      window.removeEventListener("storage", onStorage);
    };
  }, [applyFontSizeToTerminal]);

  const zoomIn = useCallback(() => {
    const next = writeTerminalFontSize(fontSizeRef.current + 1);
    applyFontSizeToTerminal(next, true);
  }, [applyFontSizeToTerminal]);

  const zoomOut = useCallback(() => {
    const next = writeTerminalFontSize(fontSizeRef.current - 1);
    applyFontSizeToTerminal(next, true);
  }, [applyFontSizeToTerminal]);

  const resetZoom = useCallback(() => {
    const next = writeTerminalFontSize(DEFAULT_XTERM_FONT_SIZE);
    applyFontSizeToTerminal(next, true);
  }, [applyFontSizeToTerminal]);

  const openSearch = useCallback(() => {
    const selected = termRef.current?.getSelection?.()?.trim() ?? "";
    if (selected && !selected.includes("\n") && selected.length <= 120) {
      setSearchQuery(selected);
    }
    setSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchResults({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    if (!observeRef.current) {
      termRef.current?.focus();
    }
  }, []);

  const runSearch = useCallback(
    (
      direction: "next" | "prev",
      query: string,
      options?: {
        readonly incremental?: boolean;
        readonly caseSensitive?: boolean;
        readonly regex?: boolean;
      },
    ) => {
      const addon = searchAddonRef.current;
      if (!addon) return;
      if (!query) {
        addon.clearDecorations();
        setSearchResults({ index: -1, count: 0 });
        return;
      }
      const searchOpts = {
        caseSensitive: options?.caseSensitive ?? searchCaseSensitive,
        regex: options?.regex ?? searchRegex,
        incremental: options?.incremental ?? false,
        decorations: resolveXtermSearchDecorations(),
      };
      try {
        const matched =
          direction === "next"
            ? addon.findNext(query, searchOpts)
            : addon.findPrevious(query, searchOpts);
        if (!matched) {
          setSearchResults({ index: -1, count: 0 });
        }
      } catch {
        // Invalid regex while typing should never throw or crash the pane.
        setSearchResults({ index: -1, count: 0 });
      }
    },
    [searchCaseSensitive, searchRegex],
  );

  // Close floating search bar on Escape from any control inside it (Aa, .*, Prev/Next, Close).
  useEffect(() => {
    if (!searchOpen) return;
    const bar = searchBarRef.current;
    if (!bar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
      }
    };
    bar.addEventListener("keydown", onKeyDown);
    return () => bar.removeEventListener("keydown", onKeyDown);
  }, [closeSearch, searchOpen]);

  // Re-run search automatically when options or query change while bar is open.
  useEffect(() => {
    if (!searchOpen) return;
    runSearch("next", searchQuery, {
      incremental: true,
      caseSensitive: searchCaseSensitive,
      regex: searchRegex,
    });
  }, [searchOpen, searchQuery, searchCaseSensitive, searchRegex, runSearch]);

  const shortcutsRef = useRef({
    openSearch,
    zoomIn,
    zoomOut,
    resetZoom,
  });
  useLayoutEffect(() => {
    shortcutsRef.current = {
      openSearch,
      zoomIn,
      zoomOut,
      resetZoom,
    };
  }, [openSearch, zoomIn, zoomOut, resetZoom]);

  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!wasVisible && visible) {
      const refit = () => {
        refitNow();
        if (focusRef.current && !observeRef.current) {
          termRef.current?.focus();
        }
      };
      if (
        typeof window !== "undefined" &&
        typeof window.requestAnimationFrame === "function"
      ) {
        const rafId = window.requestAnimationFrame(refit);
        return () => window.cancelAnimationFrame(rafId);
      }
      refit();
    }
  }, [visible, refitNow]);

  const prevInteractivePropRef = useRef(interactive);
  useEffect(() => {
    if (prevInteractivePropRef.current === interactive) return;
    prevInteractivePropRef.current = interactive;
    const nextObserve = !interactive;
    if (observeRef.current === nextObserve) return;
    observeRef.current = nextObserve;
    setObserve(nextObserve);
    setObserveNudge(false);
    setErrorText(null);
    const fit = fitRef.current;
    const term = termRef.current;
    if (!nextObserve && fit) {
      try {
        fit.fit();
      } catch {
        // Ignore fit metrics errors when container has not painted yet.
      }
    }
    sendControl({
      type: "mode",
      observe: nextObserve,
      ...(term ? { cols: term.cols, rows: term.rows } : {}),
    });
    if (!nextObserve) {
      sendControl({ type: "focus", focused: true });
      if (focusRef.current) {
        term?.focus();
      }
    }
  }, [interactive, sendControl]);

  const toggleMode = useCallback(() => {
    const nextObserve = !observeRef.current;
    observeRef.current = nextObserve;
    setObserve(nextObserve);
    onModeChange?.(!nextObserve);
    setObserveNudge(false);
    setErrorText(null);
    const fit = fitRef.current;
    const term = termRef.current;
    if (!nextObserve && fit) {
      try {
        fit.fit();
      } catch {
        // Ignore fit metrics errors when container has not painted yet.
      }
    }
    sendControl({
      type: "mode",
      observe: nextObserve,
      ...(term ? { cols: term.cols, rows: term.rows } : {}),
    });
    if (!nextObserve) {
      sendControl({ type: "focus", focused: true });
      term?.focus();
    }
  }, [sendControl, onModeChange]);

  const clearScreen = useCallback(() => {
    termRef.current?.clear?.();
    if (!observeRef.current) {
      termRef.current?.focus();
    }
  }, []);

  const copySelection = useCallback(() => {
    const selected = termRef.current?.getSelection?.();
    if (!selected) return;
    void navigator.clipboard?.writeText(selected).catch(() => {});
  }, []);

  const pasteClipboard = useCallback(() => {
    if (observeRef.current) {
      setObserveNudge(true);
      return;
    }
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (!text || observeRef.current) return;
        const term = termRef.current;
        if (term?.paste) {
          term.paste(text);
          term.focus();
          return;
        }
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(new TextEncoder().encode(text));
        }
      })
      .catch(() => {});
  }, []);

  const triggerUpload = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const triggerReconnect = useCallback(() => {
    setReconnectToken((v) => v + 1);
  }, []);

  const uploadFile = useCallback(
    async (file: File) => {
      setUploading(true);
      setErrorText(null);
      try {
        const dataBase64 = await fileToBase64(file);
        const ws = wsRef.current;
        // WS `put` frames are interactive-only on the relay; use REST in
        // observe mode or when the socket is disconnected so uploads always work.
        if (ws && ws.readyState === WebSocket.OPEN && !observeRef.current) {
          ws.send(
            JSON.stringify({
              type: "put",
              name: file.name,
              data_base64: dataBase64,
            } satisfies HerdrCoreAttachClientMessage),
          );
          return;
        }
        const res = await client.putFile({
          address,
          name: file.name,
          data_base64: dataBase64,
        });
        setLandedFile({ path: res.path, name: file.name });
        setUploading(false);
      } catch (error) {
        setErrorText(error instanceof Error ? error.message : String(error));
        setUploading(false);
      }
    },
    [address, client],
  );

  const pasteLandedPath = useCallback(() => {
    if (!landedFile || observeRef.current) return;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && !observeRef.current) {
      ws.send(new TextEncoder().encode(landedFile.path));
      termRef.current?.focus();
      return;
    }
    void client
      .sendPrompt({ address, text: landedFile.path })
      .catch((error: unknown) => {
        setErrorText(error instanceof Error ? error.message : String(error));
      });
  }, [address, client, landedFile]);

  const copyLandedPath = useCallback(() => {
    if (!landedFile) return;
    pathCopy.copy(landedFile.path);
  }, [landedFile, pathCopy]);

  const copiedPath = Boolean(
    landedFile &&
    pathCopy.state.status === "copied" &&
    pathCopy.state.target === landedFile.path,
  );
  const copyPathFailed = Boolean(
    landedFile &&
    pathCopy.state.status === "failed" &&
    pathCopy.state.target === landedFile.path,
  );

  // Effect depends ONLY on resource identity (client, address, history, reconnectToken, scrollKey).
  // Terminal dimension updates from polling never recreate the WS or xterm canvas.
  useEffect(
    () =>
      startXtermAttachSession({
        address,
        client,
        history,
        initialSizeRef,
        fontSizeRef,
        hostRef,
        wsRef,
        termRef,
        fitRef,
        searchAddonRef,
        observeRef,
        focusRef,
        onEscapeFocusRef,
        shortcutsRef,
        scrollKey,
        onStatusRef,
        setObserve,
        setPhase,
        setErrorText,
        setUploading,
        setLandedFile,
        setObserveNudge,
        setSurfaceBg,
        setSearchResults,
      }),
    [address, client, history, reconnectToken, scrollKey],
  );

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragActive(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void uploadFile(file);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>) {
    const file = event.clipboardData.files?.[0];
    if (file) {
      event.preventDefault();
      void uploadFile(file);
    }
  }

  function handleCanvasContextMenu(event: MouseEvent<HTMLDivElement>) {
    // Allow Shift+Right-Click to access the native browser menu (Inspect, etc.).
    if (event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      hasSelection: Boolean(termRef.current?.hasSelection?.()),
    });
  }

  const macPlatform = useMemo(() => isApplePlatform(), []);
  const contextMenuItems = useMemo<TerminalContextMenuItem[]>(() => {
    const hasSelection = contextMenu?.hasSelection ?? false;
    const items: TerminalContextMenuItem[] = [
      {
        id: "copy",
        label: t(m.contextCopy),
        shortcut: macPlatform ? "⌘C" : "Ctrl+⇧C",
        icon: <Icon icon={ClipboardCopyIcon} size={13} />,
        disabled: !hasSelection,
        onSelect: copySelection,
      },
      {
        id: "paste",
        label: t(m.contextPaste),
        shortcut: macPlatform ? "⌘V" : "Ctrl+⇧V",
        icon: <Icon icon={ClipboardIcon} size={13} />,
        disabled: observe,
        onSelect: pasteClipboard,
      },
      {
        id: "select-all",
        label: t(m.contextSelectAll),
        onSelect: () => {
          termRef.current?.selectAll?.();
        },
      },
      {
        id: "find",
        label: t(m.contextFind),
        shortcut: macPlatform ? "⌘F" : "Ctrl+⇧F",
        icon: <Icon icon={Search01Icon} size={13} />,
        separatorBefore: true,
        onSelect: openSearch,
      },
      {
        id: "clear",
        label: t(m.contextClear),
        shortcut: macPlatform ? "⌘K" : undefined,
        icon: <Icon icon={EraserIcon} size={13} />,
        onSelect: clearScreen,
      },
    ];
    if (onSplitHorizontal || onSplitVertical) {
      if (onSplitHorizontal) {
        items.push({
          id: "split-horizontal",
          label: t(m.contextSplitRight),
          icon: <Icon icon={Layout2ColumnIcon} size={13} />,
          disabled: !canSplit,
          separatorBefore: true,
          onSelect: onSplitHorizontal,
        });
      }
      if (onSplitVertical) {
        items.push({
          id: "split-vertical",
          label: t(m.contextSplitDown),
          icon: <Icon icon={Layout2RowIcon} size={13} />,
          disabled: !canSplit,
          separatorBefore: !onSplitHorizontal,
          onSelect: onSplitVertical,
        });
      }
    }
    if (onClosePane) {
      items.push({
        id: "close-pane",
        label: t(m.contextClosePane),
        icon: <Icon icon={Cancel01Icon} size={13} />,
        separatorBefore: true,
        onSelect: onClosePane,
      });
    }
    return items;
  }, [
    canSplit,
    clearScreen,
    contextMenu?.hasSelection,
    copySelection,
    macPlatform,
    observe,
    onClosePane,
    onSplitHorizontal,
    onSplitVertical,
    openSearch,
    pasteClipboard,
    t,
  ]);

  const paneControls = useMemo<LazyXtermPaneControls>(
    () => ({
      phase,
      observe,
      uploading,
      fontSize,
      openSearch,
      triggerUpload,
      clearScreen,
      toggleMode,
      reconnect: triggerReconnect,
      zoomIn,
      zoomOut,
      resetZoom,
    }),
    [
      clearScreen,
      fontSize,
      observe,
      openSearch,
      phase,
      resetZoom,
      toggleMode,
      triggerReconnect,
      triggerUpload,
      uploading,
      zoomIn,
      zoomOut,
    ],
  );

  const phasePresentation = (() => {
    switch (phase) {
      case "connected":
        return {
          label: t(m.ptyConnected),
          dotClass: "bg-[var(--app-status-success-text)]",
          textClass: "text-[var(--app-status-success-text)]",
        };
      case "connecting":
        return {
          label: t(m.connectingPty),
          dotClass: "bg-muted-foreground motion-safe:animate-pulse",
          textClass: "text-muted-foreground",
        };
      case "reconnecting":
        return {
          label: t(m.reconnectingPty),
          dotClass:
            "bg-[var(--app-status-warning-text)] motion-safe:animate-pulse",
          textClass: "text-[var(--app-status-warning-text)]",
        };
      case "error":
        return {
          label: t(m.ptyErrorStatus),
          dotClass: "bg-[var(--app-status-danger-text)]",
          textClass: "text-[var(--app-status-danger-text)]",
        };
      case "closed":
        return {
          label: t(m.ptyClosed),
          dotClass: "bg-muted-foreground",
          textClass: "text-muted-foreground",
        };
    }
  })();

  const writableNow = !observe && phase === "connected";

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        compact ? "gap-0.5" : "gap-2",
      )}
      data-testid="herdr-xterm-view"
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={(event) => {
        event.preventDefault();
      }}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      {/* Top control bar */}
      <div
        className={cn(
          "flex min-w-0 items-center justify-between",
          compact
            ? "gap-1 border-b border-border/60 px-1 py-0.5"
            : "flex-wrap gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5",
        )}
        data-pane-density={compactHeader ? "compact" : "full"}
        data-pane-toolbar
      >
        {toolbar?.(writableNow, paneControls)}
        <div
          className={cn(
            "flex shrink-0 items-center gap-1.5",
            !compact && "min-w-0 flex-wrap gap-2",
          )}
        >
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium",
              observe
                ? "border-[var(--app-status-neutral-border)] bg-[var(--app-status-neutral-surface)] text-[var(--app-status-neutral-text)]"
                : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]",
            )}
            hidden={compact}
            data-testid="herdr-pty-mode-badge"
          >
            <Icon icon={observe ? EyeIcon : FlashIcon} size={12} />
            <span>
              {observe ? t(m.observeModeBadge) : t(m.interactiveModeBadge)}
            </span>
          </span>

          <span
            className={cn(
              "inline-flex items-center gap-1 text-[11px] font-medium",
              phasePresentation.textClass,
            )}
            data-pty-phase={phase}
            title={phasePresentation.label}
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                phasePresentation.dotClass,
              )}
            />
            <span
              className={
                compact && (phase === "connected" || compactHeader)
                  ? "sr-only"
                  : undefined
              }
            >
              {phasePresentation.label}
            </span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <input
            aria-label={t(m.uploadFileAction)}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void uploadFile(file);
              event.target.value = "";
            }}
            ref={fileInputRef}
            type="file"
          />
          {!compactHeader ? (
            <>
              <Button
                aria-label={t(m.searchTerminalLabel)}
                onClick={openSearch}
                size={compact ? "compactIcon" : "compact"}
                title={t(m.contextFind)}
                tone="ghost"
              >
                <Icon icon={Search01Icon} size={13} />
              </Button>
              <Button
                aria-label={t(m.uploadFileAction)}
                loading={uploading}
                onClick={triggerUpload}
                size="compact"
                tone="secondary"
              >
                <Icon icon={Attachment01Icon} size={13} />
                <span>
                  {compact
                    ? null
                    : uploading
                      ? t(m.uploadingFile)
                      : t(m.uploadFileAction)}
                </span>
              </Button>
            </>
          ) : null}
          {phase === "closed" || phase === "error" ? (
            <Button
              aria-label={t(m.reconnectPty)}
              onClick={triggerReconnect}
              size={compactHeader ? "compactIcon" : "compact"}
              title={t(m.reconnectPty)}
              tone="secondary"
            >
              <Icon icon={RefreshIcon} size={13} />
              {compactHeader ? null : <span>{t(m.reconnectPty)}</span>}
            </Button>
          ) : null}
          <Button
            aria-label={
              observe ? t(m.takeOverAction) : t(m.returnObserveAction)
            }
            data-testid="herdr-take-over-toggle"
            data-voice-risk="confirm"
            onClick={toggleMode}
            size={compactHeader ? "compactIcon" : "compact"}
            title={observe ? t(m.takeOverAction) : t(m.returnObserveAction)}
            tone={observe ? "primary" : "secondary"}
          >
            <Icon icon={observe ? FlashIcon : EyeIcon} size={13} />
            <span className={compactHeader ? "sr-only" : undefined}>
              {observe ? t(m.takeOverAction) : t(m.returnObserveAction)}
            </span>
          </Button>
          {toolbarTrailing?.(writableNow, paneControls)}
        </div>
      </div>

      {/* Clear Observe Spectator Banner */}
      {observe && (!compact || observeNudge) ? (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] transition-colors",
            observeNudge
              ? "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]"
              : "border-border/80 bg-muted/35 text-muted-foreground",
          )}
          data-testid="herdr-observe-banner"
        >
          <span>{t(m.observeHint)}</span>
          {observeNudge ? (
            <Button onClick={toggleMode} size="compact" tone="primary">
              <Icon icon={FlashIcon} size={12} />
              <span>{t(m.takeOverAction)}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {errorText ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-danger-text)]"
          role="alert"
        >
          <span className="min-w-0 break-words">{errorText}</span>
          <button
            aria-label={t(m.dismissNotice)}
            className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
            data-voice-close
            onClick={() => setErrorText(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        </div>
      ) : null}

      {landedFile ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] px-2.5 py-1.5 text-xs text-[var(--app-status-success-text)]"
          data-testid="herdr-landed-file"
          role="status"
        >
          <span className="min-w-0 flex-1 truncate font-mono">
            {t(m.fileLanded, { path: landedFile.path })}
          </span>
          <div className="flex items-center gap-1">
            <Button onClick={copyLandedPath} size="compact" tone="secondary">
              <Icon
                icon={copiedPath ? Tick02Icon : ClipboardCopyIcon}
                size={12}
              />
              <span>{copiedPath ? t(m.copied) : t(m.copyPath)}</span>
            </Button>
            <Button
              data-voice-risk="confirm"
              disabled={observe}
              onClick={pasteLandedPath}
              size="compact"
              tone="primary"
            >
              {t(m.pastePath)}
            </Button>
            <button
              aria-label={t(m.dismissNotice)}
              className="rounded p-1 opacity-70 hover:opacity-100"
              data-voice-close
              onClick={() => {
                setLandedFile(null);
                pathCopy.reset();
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        </div>
      ) : null}

      {copyPathFailed ? (
        <p className="text-xs text-app-danger" role="alert">
          {t(commonMessages.copyFailed)}
        </p>
      ) : null}

      {/* xterm.js canvas host */}
      <div
        className={cn(
          "relative flex-1 overflow-hidden rounded-md",
          compact ? "min-h-0 p-1.5" : "min-h-[240px] border p-2",
          dragActive
            ? "border-foreground ring-2 ring-ring"
            : observe
              ? "border-border"
              : "border-[var(--app-status-warning-border)]",
        )}
        onContextMenu={handleCanvasContextMenu}
        ref={canvasBoxRef}
        style={surfaceBg ? { backgroundColor: surfaceBg } : undefined}
      >
        <div className="h-full w-full overflow-hidden" ref={hostRef} />

        {/* Raycast-style floating in-terminal search bar (Cmd+F / Ctrl+Shift+F) */}
        {searchOpen ? (
          <div
            aria-label={t(m.searchTerminalLabel)}
            className="app-popover-card absolute top-2 right-2 z-20 flex max-w-[calc(100%-1rem)] items-center gap-1 rounded-lg px-2 py-1"
            data-testid="herdr-xterm-search-bar"
            ref={searchBarRef}
            role="search"
          >
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Search01Icon}
              size={13}
            />
            <input
              aria-label={t(m.searchTerminalLabel)}
              className="h-6 w-36 min-w-0 bg-transparent text-xs text-foreground placeholder:text-app-placeholder focus:outline-none sm:w-44"
              data-testid="herdr-xterm-search-input"
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  runSearch(event.shiftKey ? "prev" : "next", searchQuery);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch();
                }
              }}
              placeholder={t(m.searchTerminalPlaceholder)}
              ref={searchInputRef}
              type="text"
              value={searchQuery}
            />
            {searchQuery ? (
              <span
                className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums"
                data-testid="herdr-xterm-search-count"
              >
                {searchResults.count > 0
                  ? t(m.searchMatchPosition, {
                      current: Math.max(1, searchResults.index + 1),
                      total: searchResults.count,
                    })
                  : t(m.searchNoResults)}
              </span>
            ) : null}
            <button
              aria-label={t(m.searchCaseSensitive)}
              aria-pressed={searchCaseSensitive}
              className={cn(
                "rounded px-1 py-0.5 font-mono text-[10px] font-medium transition-colors",
                searchCaseSensitive
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
              onClick={() => setSearchCaseSensitive((v) => !v)}
              title={t(m.searchCaseSensitive)}
              type="button"
            >
              Aa
            </button>
            <button
              aria-label={t(m.searchRegex)}
              aria-pressed={searchRegex}
              className={cn(
                "rounded px-1 py-0.5 font-mono text-[10px] font-medium transition-colors",
                searchRegex
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
              onClick={() => setSearchRegex((v) => !v)}
              title={t(m.searchRegex)}
              type="button"
            >
              .*
            </button>
            <button
              aria-label={t(m.searchPreviousMatch)}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              disabled={!searchQuery}
              onClick={() => runSearch("prev", searchQuery)}
              title={t(m.searchPreviousMatch)}
              type="button"
            >
              <Icon icon={ArrowUp01Icon} size={12} />
            </button>
            <button
              aria-label={t(m.searchNextMatch)}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
              disabled={!searchQuery}
              onClick={() => runSearch("next", searchQuery)}
              title={t(m.searchNextMatch)}
              type="button"
            >
              <Icon icon={ArrowDown01Icon} size={12} />
            </button>
            <button
              aria-label={t(m.searchClose)}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={closeSearch}
              title={t(m.searchClose)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        ) : null}

        {/* Transient font zoom HUD pill */}
        {zoomBadgeVisible ? (
          <div
            className="pointer-events-none absolute right-2 bottom-2 z-20 rounded-md border border-border bg-card/90 px-2 py-0.5 font-mono text-[11px] font-medium text-foreground shadow-sm tabular-nums"
            data-testid="herdr-xterm-zoom-indicator"
            role="status"
          >
            {t(m.fontSizeLabel, { size: fontSize })}
          </div>
        ) : null}

        {dragActive ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-card/90 text-center">
            <span className="text-xs font-semibold text-foreground">
              {t(m.dropFileTitle)}
            </span>
            <span className="text-[11px] text-muted-foreground">
              {t(m.dropFileHint)}
            </span>
          </div>
        ) : null}
      </div>

      <TerminalContextMenu
        anchorEl={canvasBoxRef.current}
        items={contextMenuItems}
        label={t(m.paneContextMenuLabel)}
        onClose={() => {
          setContextMenu(null);
          if (!observeRef.current) {
            termRef.current?.focus();
          }
        }}
        open={contextMenu !== null}
        position={contextMenu}
      />
    </div>
  );
}

interface StartXtermAttachSessionOptions {
  readonly address: string;
  readonly client: HerdrCoreClient;
  readonly history: number;
  readonly initialSizeRef: RefObject<{
    readonly cols: number;
    readonly rows: number;
  }>;
  readonly fontSizeRef: RefObject<number>;
  readonly hostRef: RefObject<HTMLDivElement | null>;
  readonly wsRef: RefObject<WebSocket | null>;
  readonly termRef: RefObject<XtermLike | null>;
  readonly fitRef: RefObject<FitAddonLike | null>;
  readonly searchAddonRef: RefObject<SearchAddonLike | null>;
  readonly scrollKey?: string;
  readonly focusRef: RefObject<boolean>;
  readonly onEscapeFocusRef: RefObject<(() => void) | undefined>;
  readonly shortcutsRef: RefObject<{
    readonly openSearch: () => void;
    readonly zoomIn: () => void;
    readonly zoomOut: () => void;
    readonly resetZoom: () => void;
  }>;
  readonly observeRef: RefObject<boolean>;
  readonly onStatusRef: RefObject<
    ((message: HerdrCoreAttachServerMessage) => void) | undefined
  >;
  readonly setObserve: (value: boolean) => void;
  readonly setPhase: (phase: LazyXtermConnectionPhase) => void;
  readonly setErrorText: (value: string | null) => void;
  readonly setUploading: (value: boolean) => void;
  readonly setLandedFile: (value: LandedFileNotice | null) => void;
  readonly setObserveNudge: (value: boolean) => void;
  readonly setSurfaceBg: (value: string | undefined) => void;
  readonly setSearchResults: (value: {
    readonly index: number;
    readonly count: number;
  }) => void;
}

function startXtermAttachSession(
  options: StartXtermAttachSessionOptions,
): () => void {
  const {
    address,
    client,
    history,
    initialSizeRef,
    fontSizeRef,
    hostRef,
    wsRef,
    termRef,
    fitRef,
    searchAddonRef,
    observeRef,
    focusRef,
    onEscapeFocusRef,
    shortcutsRef,
    scrollKey,
    onStatusRef,
    setObserve,
    setPhase,
    setErrorText,
    setUploading,
    setLandedFile,
    setObserveNudge,
    setSurfaceBg,
    setSearchResults,
  } = options;

  let disposed = false;
  let terminalClosed = false;
  let reconnectTimer: number | null = null;
  let pingWatchdogTimer: number | null = null;
  let wakeInterval: number | null = null;
  let resizeTimer: number | null = null;
  let resizeRafId: number | null = null;
  let flushRafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let themeObserver: MutationObserver | null = null;
  let mediaQuery: MediaQueryList | null = null;
  let mediaListener: (() => void) | null = null;
  let focusHandler: (() => void) | null = null;
  let blurHandler: (() => void) | null = null;
  let hostClickHandler: (() => void) | null = null;
  let hostKeyDownHandler: ((event: KeyboardEvent) => void) | null = null;
  const hostEl = hostRef.current;
  let attempt = 0;
  let term: XtermLike | null = null;
  let fitAddon: FitAddonLike | null = null;
  let searchAddon: SearchAddonLike | null = null;
  let searchResultsSub: { dispose(): void } | undefined;
  let onDataSub: { dispose(): void } | null = null;
  let scrollSub: { dispose(): void } | undefined;
  let writeSub: { dispose(): void } | undefined;
  let scrollTimer: number | undefined;
  let restoring = Number(readPreference(scrollKey)) || 0;
  let lastTypedAt = 0;
  let inFrameWindow = false;
  let pendingChunks: Uint8Array[] = [];
  let pendingBytes = 0;
  let wasHidden = false;
  const textEncoder = new TextEncoder();
  const isMac = isApplePlatform();

  function clearPingWatchdog() {
    if (pingWatchdogTimer !== null) {
      window.clearTimeout(pingWatchdogTimer);
      pingWatchdogTimer = null;
    }
  }

  function flushPendingOutput(flushAll = false) {
    flushRafId = null;
    if (disposed || !term || pendingChunks.length === 0) {
      inFrameWindow = false;
      pendingChunks = [];
      pendingBytes = 0;
      return;
    }
    let takenBytes = 0;
    let takeCount = 0;
    for (let i = 0; i < pendingChunks.length; i += 1) {
      const chunkLen = pendingChunks[i]!.byteLength;
      if (
        !flushAll &&
        takeCount > 0 &&
        takenBytes + chunkLen > MAX_WRITE_BYTES_PER_FRAME
      ) {
        break;
      }
      takenBytes += chunkLen;
      takeCount += 1;
    }
    const batch = pendingChunks.splice(0, takeCount);
    pendingBytes = Math.max(0, pendingBytes - takenBytes);
    if (batch.length === 1) {
      term.write(batch[0]!);
    } else if (batch.length > 1) {
      const merged = new Uint8Array(takenBytes);
      let offset = 0;
      for (const part of batch) {
        merged.set(part, offset);
        offset += part.byteLength;
      }
      term.write(merged);
    }
    if (
      !disposed &&
      pendingChunks.length > 0 &&
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      inFrameWindow = true;
      flushRafId = window.requestAnimationFrame(() =>
        flushPendingOutput(false),
      );
    } else {
      inFrameWindow = false;
    }
  }

  function enqueueOutput(chunk: Uint8Array) {
    if (disposed || chunk.byteLength === 0) return;
    const now =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    const hasRaf =
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function";
    // Leading-edge immediate write for idle/interactive single chunks (0ms echo),
    // then coalesce burst chunks arriving within the same frame on rAF.
    if (
      !hasRaf ||
      (pendingBytes === 0 &&
        chunk.byteLength <= KEYSTROKE_ECHO_FAST_MAX_BYTES &&
        (!inFrameWindow || now - lastTypedAt < KEYSTROKE_ECHO_FAST_WINDOW_MS))
    ) {
      term?.write(chunk);
      if (hasRaf && !inFrameWindow) {
        inFrameWindow = true;
        flushRafId = window.requestAnimationFrame(() =>
          flushPendingOutput(false),
        );
      }
      return;
    }
    pendingChunks.push(chunk);
    pendingBytes += chunk.byteLength;
    if (flushRafId === null) {
      inFrameWindow = true;
      flushRafId = window.requestAnimationFrame(() =>
        flushPendingOutput(false),
      );
    }
  }

  function saveScroll() {
    const buffer = term?.buffer?.active;
    if (scrollKey && buffer && !restoring)
      writePreference(
        scrollKey,
        String(buffer.viewportY < buffer.baseY ? buffer.viewportY + 1 : 0),
      );
  }
  let lastSentCols = 0;
  let lastSentRows = 0;

  function runFitAndSync() {
    if (disposed || !fitAddon || !term) return;
    if (!hostEl?.clientWidth || !hostEl.clientHeight) return;
    const prevCols = term.cols;
    const prevRows = term.rows;
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    if (
      !observeRef.current &&
      (term.cols !== lastSentCols ||
        term.rows !== lastSentRows ||
        term.cols !== prevCols ||
        term.rows !== prevRows)
    ) {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        lastSentCols = term.cols;
        lastSentRows = term.rows;
        ws.send(
          JSON.stringify({
            type: "resize",
            cols: term.cols,
            rows: term.rows,
          } satisfies HerdrCoreAttachClientMessage),
        );
      }
    }
  }

  setObserve(observeRef.current);
  setPhase("connecting");
  setErrorText(null);

  const openSocket = (resumed: boolean) => {
    if (disposed || terminalClosed) return;
    clearPingWatchdog();
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const cols = term?.cols ?? initialSizeRef.current.cols;
    const rows = term?.rows ?? initialSizeRef.current.rows;
    const url = client.buildAttachWsUrl({
      address,
      cols,
      rows,
      observe: observeRef.current,
      history,
      resumed,
    });

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.addEventListener("open", () => {
      if (disposed || terminalClosed || wsRef.current !== ws) return;
      clearPingWatchdog();
      setPhase("connected");
      setErrorText(null);
    });

    ws.addEventListener("message", (event) => {
      if (disposed || wsRef.current !== ws) return;
      // Any inbound frame proves the socket is alive after a wake ping.
      clearPingWatchdog();
      if (
        event.data instanceof ArrayBuffer ||
        Object.prototype.toString.call(event.data) === "[object ArrayBuffer]"
      ) {
        enqueueOutput(new Uint8Array(event.data as ArrayBuffer));
        return;
      }
      if (ArrayBuffer.isView(event.data)) {
        enqueueOutput(
          new Uint8Array(
            event.data.buffer,
            event.data.byteOffset,
            event.data.byteLength,
          ),
        );
        return;
      }
      if (typeof Blob !== "undefined" && event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          if (!disposed && wsRef.current === ws) {
            enqueueOutput(new Uint8Array(buf));
          }
        });
        return;
      }
      if (typeof event.data !== "string") return;
      let parsed: HerdrCoreAttachServerMessage;
      try {
        parsed = JSON.parse(event.data) as HerdrCoreAttachServerMessage;
      } catch {
        return;
      }
      onStatusRef.current?.(parsed);
      if (parsed.type === "attached") {
        attempt = 0;
        setPhase("connected");
        if (typeof parsed.observe === "boolean") {
          observeRef.current = parsed.observe;
          setObserve(parsed.observe);
          if (!parsed.observe && focusRef.current) term?.focus();
        }
        if (
          typeof parsed.cols === "number" &&
          typeof parsed.rows === "number" &&
          parsed.observe !== false
        ) {
          term?.resize(parsed.cols, parsed.rows);
        }
      } else if (parsed.type === "resize") {
        term?.resize(parsed.cols, parsed.rows);
      } else if (parsed.type === "put_result") {
        setUploading(false);
        if (parsed.ok === false || !parsed.path) {
          setErrorText(parsed.error ?? "File upload failed.");
        } else {
          setLandedFile({
            path: parsed.path,
            name: parsed.name ?? parsed.path,
          });
        }
      } else if (parsed.type === "error") {
        setUploading(false);
        setErrorText(parsed.message);
      } else if (parsed.type === "closed") {
        flushPendingOutput(true);
        terminalClosed = true;
        clearPingWatchdog();
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setUploading(false);
        setPhase("closed");
      }
    });

    ws.addEventListener("close", () => {
      if (disposed || wsRef.current !== ws) return;
      clearPingWatchdog();
      wsRef.current = null;
      setUploading(false);
      if (terminalClosed) {
        setPhase("closed");
        return;
      }
      if (attempt < MAX_RECONNECT_ATTEMPTS) {
        attempt += 1;
        setPhase("reconnecting");
        const delay = Math.min(10_000, 1_000 * 2 ** (attempt - 1));
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          openSocket(true);
        }, delay);
      } else {
        setPhase("closed");
      }
    });

    ws.addEventListener("error", () => {
      if (disposed || terminalClosed || wsRef.current !== ws) return;
      setUploading(false);
      setPhase("error");
    });
  };

  // P1-D: Auto-reconnect on `window.online`, tab visibility return, and OS sleep/wake.
  const recoverConnection = (probeOpenSocket: boolean) => {
    if (disposed || terminalClosed || !term) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState >= WebSocket.CLOSING) {
      attempt = 0;
      setPhase("reconnecting");
      openSocket(true);
      return;
    }
    if (probeOpenSocket && ws.readyState === WebSocket.OPEN) {
      clearPingWatchdog();
      try {
        ws.send(
          JSON.stringify({
            type: "ping",
          } satisfies HerdrCoreAttachClientMessage),
        );
      } catch {
        attempt = 0;
        wsRef.current = null;
        setPhase("reconnecting");
        openSocket(true);
        return;
      }
      pingWatchdogTimer = window.setTimeout(() => {
        pingWatchdogTimer = null;
        if (disposed || terminalClosed || wsRef.current !== ws) return;
        wsRef.current = null;
        try {
          ws.close();
        } catch {
          // Ignore close errors on half-open sockets after sleep.
        }
        attempt = 0;
        setPhase("reconnecting");
        openSocket(true);
      }, PING_WATCHDOG_TIMEOUT_MS);
    }
  };

  const handleOnline = () => recoverConnection(true);
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      recoverConnection(false);
    }
  };

  let lastWakeTick = Date.now();
  if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
    wakeInterval = window.setInterval(() => {
      const now = Date.now();
      const elapsed = now - lastWakeTick;
      lastWakeTick = now;
      if (elapsed > WAKE_JUMP_THRESHOLD_MS) {
        recoverConnection(true);
      }
    }, WAKE_CHECK_INTERVAL_MS);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  void (async () => {
    try {
      const [
        { Terminal },
        { FitAddon },
        { WebLinksAddon },
        searchMod,
        unicode11Mod,
      ] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
        import("@xterm/addon-search").catch(() => null),
        import("@xterm/addon-unicode11").catch(() => null),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed) return;

      const { cols: initCols, rows: initRows } = initialSizeRef.current;
      const initialTheme = resolveXtermTheme();
      setSurfaceBg(initialTheme.background);
      const instance = new Terminal({
        allowProposedApi: true,
        cols: initCols,
        rows: initRows,
        convertEol: false,
        cursorBlink: true,
        fontSize: fontSizeRef.current,
        lineHeight: 1.35,
        fontFamily: XTERM_FONT_FAMILY,
        macOptionClickForcesSelection: true,
        scrollback: 5_000,
        theme: initialTheme,
      }) as unknown as XtermLike;

      const fit = new FitAddon() as unknown as FitAddonLike;
      instance.loadAddon(fit);
      instance.loadAddon(new WebLinksAddon());

      if (unicode11Mod?.Unicode11Addon) {
        try {
          instance.loadAddon(new unicode11Mod.Unicode11Addon());
          if (instance.unicode) {
            instance.unicode.activeVersion = "11";
          }
        } catch {
          // Non-fatal fallback in mocked terminal environments.
        }
      }

      if (searchMod?.SearchAddon) {
        try {
          const search =
            new searchMod.SearchAddon() as unknown as SearchAddonLike;
          instance.loadAddon(search);
          searchAddon = search;
          searchAddonRef.current = search;
          searchResultsSub = search.onDidChangeResults?.((event) => {
            if (!disposed) {
              setSearchResults({
                index: event.resultIndex,
                count: event.resultCount,
              });
            }
          });
        } catch {
          // Non-fatal fallback in mocked terminal environments.
        }
      }

      instance.attachCustomKeyEventHandler?.((event: KeyboardEvent) => {
        if (event.type !== "keydown") return true;
        // Never intercept active IME composition strokes (CJK / dead keys).
        if (event.isComposing || event.keyCode === 229) return true;
        const lowerKey = event.key.toLowerCase();

        // P1-B: In-terminal search bar (Cmd+F on macOS, Ctrl+Shift+F cross-platform).
        if (
          ((event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey) ||
            (event.ctrlKey &&
              event.shiftKey &&
              !event.metaKey &&
              !event.altKey)) &&
          lowerKey === "f"
        ) {
          event.preventDefault();
          event.stopPropagation();
          shortcutsRef.current.openSearch();
          return false;
        }

        // P1-B: Font size zoom (Cmd+=/-/0 on macOS; Ctrl+=/-/0 on Windows/Linux).
        const zoomMod =
          (event.metaKey && !event.ctrlKey && !event.altKey) ||
          (!isMac && event.ctrlKey && !event.metaKey && !event.altKey);
        if (zoomMod) {
          if (
            event.code === "Equal" ||
            event.code === "NumpadAdd" ||
            event.key === "+" ||
            event.key === "="
          ) {
            event.preventDefault();
            event.stopPropagation();
            shortcutsRef.current.zoomIn();
            return false;
          }
          if (
            event.code === "Minus" ||
            event.code === "NumpadSubtract" ||
            event.key === "-"
          ) {
            event.preventDefault();
            event.stopPropagation();
            shortcutsRef.current.zoomOut();
            return false;
          }
          if (
            (event.code === "Digit0" ||
              event.code === "Numpad0" ||
              event.key === "0") &&
            !event.shiftKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            shortcutsRef.current.resetZoom();
            return false;
          }
        }

        // Copy active selection on Cmd+C (macOS) or Ctrl+Shift+C (cross-platform).
        if (
          ((event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey) ||
            (event.ctrlKey &&
              event.shiftKey &&
              !event.metaKey &&
              !event.altKey)) &&
          lowerKey === "c" &&
          instance.hasSelection?.()
        ) {
          const selected = instance.getSelection?.();
          if (selected) {
            event.preventDefault();
            void navigator.clipboard?.writeText(selected).catch(() => {});
            return false;
          }
        }
        // Cross-platform Ctrl+Shift+V paste into interactive terminals.
        if (
          event.ctrlKey &&
          event.shiftKey &&
          !event.metaKey &&
          !event.altKey &&
          lowerKey === "v"
        ) {
          if (observeRef.current) {
            setObserveNudge(true);
            return false;
          }
          event.preventDefault();
          void navigator.clipboard
            ?.readText()
            .then((text) => {
              if (!text || disposed || observeRef.current) return;
              if (instance.paste) {
                instance.paste(text);
                return;
              }
              const ws = wsRef.current;
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(textEncoder.encode(text));
              }
            })
            .catch(() => {});
          return false;
        }
        // WCAG 2.1.2 keyboard-trap escape: move focus out of xterm to pane toolbar.
        if ((event.shiftKey && event.key === "Escape") || event.key === "F6") {
          event.preventDefault();
          onEscapeFocusRef.current?.();
          return false;
        }
        // macOS Cmd+K clears the local xterm viewport without opening global search.
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          lowerKey === "k"
        ) {
          event.preventDefault();
          instance.clear?.();
          return false;
        }
        // Let Ctrl+` bubble up to toggle the terminal workspace drawer.
        if (
          event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.code === "Backquote"
        ) {
          return false;
        }
        return true;
      });

      if (hostRef.current) {
        instance.open(hostRef.current);
        try {
          if (
            hostRef.current.clientWidth > 0 &&
            hostRef.current.clientHeight > 0
          ) {
            fit.fit();
          } else {
            wasHidden = true;
          }
        } catch {
          // Container may not have layout metrics yet (e.g. hidden or jsdom).
        }
      }

      term = instance;
      if (scrollKey) {
        scrollSub = instance.onScroll?.(() => {
          window.clearTimeout(scrollTimer);
          scrollTimer = window.setTimeout(saveScroll, 150);
        });
        if (restoring > 0)
          writeSub = instance.onWriteParsed?.(() => {
            const buffer = instance.buffer?.active;
            if (!buffer?.baseY) return;
            instance.scrollToLine?.(Math.min(buffer.baseY, restoring - 1));
            if (buffer.baseY >= restoring - 1) {
              restoring = 0;
              writeSub?.dispose();
            }
          });
      }
      fitAddon = fit;
      termRef.current = instance;
      fitRef.current = fit;
      lastSentCols = instance.cols;
      lastSentRows = instance.rows;

      // P1-C: Lazily load bundled JetBrains Mono + Symbols Nerd Font subsets and
      // re-measure cell metrics once loaded so Powerline/CJK/emoji stay aligned.
      void ensureTerminalFontsLoaded().then(() => {
        if (disposed || !term) return;
        term.clearTextureAtlas?.();
        runFitAndSync();
      });

      // Sync xterm.js colors live when Town Light <-> Town Dark changes.
      const applyTheme = () => {
        if (disposed || !term?.options) return;
        const nextTheme = resolveXtermTheme();
        term.options.theme = nextTheme;
        setSurfaceBg(nextTheme.background);
      };
      if (
        typeof MutationObserver !== "undefined" &&
        typeof document !== "undefined"
      ) {
        themeObserver = new MutationObserver(applyTheme);
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme"],
        });
      }
      if (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function"
      ) {
        mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
        mediaListener = applyTheme;
        mediaQuery.addEventListener?.("change", mediaListener);
      }

      // Forward focus transitions while in interactive mode.
      if (instance.textarea) {
        focusHandler = () => {
          if (observeRef.current) return;
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "focus",
                focused: true,
              } satisfies HerdrCoreAttachClientMessage),
            );
          }
        };
        blurHandler = () => {
          if (observeRef.current) return;
          const ws = wsRef.current;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: "focus",
                focused: false,
              } satisfies HerdrCoreAttachClientMessage),
            );
          }
        };
        instance.textarea.addEventListener("focus", focusHandler);
        instance.textarea.addEventListener("blur", blurHandler);
      }

      if (hostEl) {
        hostClickHandler = () => {
          if (observeRef.current) {
            setObserveNudge(true);
          } else {
            termRef.current?.focus();
          }
        };
        hostKeyDownHandler = (event: KeyboardEvent) => {
          if (event.isComposing || event.keyCode === 229) return;
          if (
            (event.shiftKey && event.key === "Escape") ||
            event.key === "F6"
          ) {
            event.preventDefault();
            event.stopPropagation();
            onEscapeFocusRef.current?.();
          }
        };
        hostEl.addEventListener("click", hostClickHandler);
        hostEl.addEventListener("keydown", hostKeyDownHandler);
      }

      onDataSub = instance.onData((data) => {
        if (observeRef.current) return;
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        lastTypedAt =
          typeof performance !== "undefined" ? performance.now() : Date.now();
        ws.send(textEncoder.encode(data));
      });

      if (hostRef.current && typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver(() => {
          if (disposed || !fitAddon || !term) return;
          if (!hostEl?.clientWidth || !hostEl.clientHeight) {
            wasHidden = true;
            return;
          }
          if (wasHidden) {
            wasHidden = false;
            if (resizeTimer !== null) {
              window.clearTimeout(resizeTimer);
              resizeTimer = null;
            }
            if (
              typeof window !== "undefined" &&
              typeof window.requestAnimationFrame === "function"
            ) {
              if (resizeRafId !== null)
                window.cancelAnimationFrame(resizeRafId);
              resizeRafId = window.requestAnimationFrame(() => {
                resizeRafId = null;
                runFitAndSync();
              });
            } else {
              runFitAndSync();
            }
            return;
          }
          if (resizeTimer !== null) window.clearTimeout(resizeTimer);
          resizeTimer = window.setTimeout(runFitAndSync, RESIZE_DEBOUNCE_MS);
        });
        resizeObserver.observe(hostRef.current);
      }

      openSocket(false);
    } catch (error) {
      if (!disposed) {
        setPhase("error");
        setErrorText(error instanceof Error ? error.message : String(error));
      }
    }
  })();

  return () => {
    disposed = true;
    clearPingWatchdog();
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    if (wakeInterval !== null) window.clearInterval(wakeInterval);
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
    if (flushRafId !== null) window.cancelAnimationFrame(flushRafId);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    pendingChunks = [];
    pendingBytes = 0;
    resizeObserver?.disconnect();
    themeObserver?.disconnect();
    if (mediaQuery && mediaListener) {
      mediaQuery.removeEventListener?.("change", mediaListener);
    }
    if (hostEl && hostClickHandler) {
      hostEl.removeEventListener("click", hostClickHandler);
    }
    if (hostEl && hostKeyDownHandler) {
      hostEl.removeEventListener("keydown", hostKeyDownHandler);
    }
    if (term?.textarea) {
      if (focusHandler)
        term.textarea.removeEventListener("focus", focusHandler);
      if (blurHandler) term.textarea.removeEventListener("blur", blurHandler);
    }
    window.clearTimeout(scrollTimer);
    saveScroll();
    scrollSub?.dispose();
    writeSub?.dispose();
    onDataSub?.dispose();
    searchResultsSub?.dispose();
    searchAddon?.dispose?.();
    searchAddonRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && ws.readyState <= WebSocket.OPEN) {
      ws.close();
    }
    term?.dispose();
    termRef.current = null;
    fitRef.current = null;
  };
}

export default LazyXtermView;
