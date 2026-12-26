import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Attachment01Icon,
  Cancel01Icon,
  ClipboardCopyIcon,
  ClipboardIcon,
  Delete02Icon,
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
} from "react";

import { isEditableContextMenuTarget } from "@/components/ui/action-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { fileToBase64, type HerdrCoreClient } from "./api";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import { InteractivePromptCard } from "./alma-ux-lingerx/interactive-prompt-card";
import { PaneHealthBanner } from "./alma-ux-lingerx/pane-health-banner";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import {
  TerminalContextMenu,
  type TerminalContextMenuItem,
} from "./terminal-context-menu";
import {
  DEFAULT_XTERM_FONT_SIZE,
  readTerminalFontSize,
  writeTerminalFontSize,
  XTERM_FONT_SIZE_EVENT,
  XTERM_FONT_SIZE_STORAGE_KEY,
} from "./terminal-fonts";
import { terminalStatusWord } from "./tree";
import type {
  HerdrCoreAttachClientMessage,
  HerdrCoreAttachServerMessage,
  HerdrCoreTerminal,
} from "./types";
import { useHerdrClipboard } from "./use-herdr-clipboard";
import { useHerdrInterfaceMode } from "./use-herdr-interface-mode";
import {
  isApplePlatform,
  preferredGrid,
  startXtermAttachSession,
  type FitAddonLike,
  type LandedFileNotice,
  type LazyXtermConnectionPhase,
  type SearchAddonLike,
  type XtermLike,
} from "./xterm-attach-session";
import type { terminalRenderer } from "./terminal-webgl";
import { isTerminalControl } from "./terminal-project";
import {
  resolveXtermSearchDecorations,
  resolveXtermTheme,
} from "./xterm-theme";

export type { LazyXtermConnectionPhase };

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
  readonly identity?: string;
  readonly terminal?: HerdrCoreTerminal;
  readonly onRefreshList?: () => void;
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
  readonly onTerminateProcess?: () => void;
  readonly confirmingTerminate?: boolean;
  readonly canSplit?: boolean;
  readonly initialCols?: number;
  readonly initialRows?: number;
  readonly history?: number;
  readonly onStatusMessage?: (message: HerdrCoreAttachServerMessage) => void;
}

const ZOOM_BADGE_DURATION_MS = 1_200;

let lazyXtermViewRendererForTest:
  | ((props: LazyXtermViewProps) => ReactNode)
  | null = null;

export function setLazyXtermViewRendererForTest(
  renderer: ((props: LazyXtermViewProps) => ReactNode) | null,
): void {
  lazyXtermViewRendererForTest = renderer;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    lazyXtermViewRendererForTest = null;
  });
}

export function LazyXtermView(props: LazyXtermViewProps) {
  if (import.meta.env.MODE === "test" && lazyXtermViewRendererForTest) {
    return lazyXtermViewRendererForTest(props);
  }
  return <LazyXtermViewImpl {...props} />;
}

function LazyXtermViewImpl({
  client,
  address,
  identity,
  terminal,
  onRefreshList,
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
  onTerminateProcess,
  confirmingTerminate = false,
  canSplit = false,
  initialCols = 100,
  initialRows = 30,
  history = 200,
  onStatusMessage,
}: LazyXtermViewProps) {
  const t = useT();
  const simple = Boolean(useHerdrInterfaceMode()?.simple);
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
    if (focused && !observeRef.current && !isTerminalControl(activeEl)) {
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

  useEffect(() => {
    if (!visible) {
      setContextMenu(null);
    }
  }, [visible]);

  useLayoutEffect(() => {
    fontSizeRef.current = fontSize;
  }, [fontSize]);

  const sendControl = useCallback((message: HerdrCoreAttachClientMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }, []);

  const refitNow = useCallback(() => {
    fitRef.current?.fit();
  }, []);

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

  const returnFocusRef = useRef<HTMLElement | null>(null);
  const rememberFocus = useCallback(() => {
    const current = document.activeElement;
    if (
      current instanceof HTMLElement &&
      !current.closest('[role="menu"],[role="search"]')
    ) {
      returnFocusRef.current = current;
    }
  }, []);
  const restoreFocus = useCallback(() => {
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (!observeRef.current) termRef.current?.focus();
    else if (
      target?.isConnected &&
      target !== document.body &&
      !target.matches(":disabled")
    )
      target.focus();
    else if (onEscapeFocusRef.current) onEscapeFocusRef.current();
    else canvasBoxRef.current?.focus();
  }, []);
  const openSearch = useCallback(() => {
    rememberFocus();
    const selected = termRef.current?.getSelection?.()?.trim() ?? "";
    if (selected && !selected.includes("\n") && selected.length <= 120) {
      setSearchQuery(selected);
    }
    setSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [rememberFocus]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchResults({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    restoreFocus();
  }, [restoreFocus]);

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
      if (event.isComposing || event.keyCode === 229) return;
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
  const rendererRef = useRef<ReturnType<typeof terminalRenderer> | null>(null);
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    rendererRef.current?.show(visible);
    if (!wasVisible && visible) {
      const refit = () => {
        refitNow();
        if (
          focusRef.current &&
          !observeRef.current &&
          !isTerminalControl(document.activeElement)
        ) {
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
    const term = termRef.current;
    sendControl({
      type: "mode",
      observe: nextObserve,
      ...preferredGrid(fitRef.current, term),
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
    const term = termRef.current;
    sendControl({
      type: "mode",
      observe: nextObserve,
      ...preferredGrid(fitRef.current, term),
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
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (
          !text ||
          observeRef.current ||
          socket !== wsRef.current ||
          socket.readyState !== WebSocket.OPEN ||
          !focusRef.current
        )
          return;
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
        identity,
        client,
        history,
        initialSizeRef,
        fontSizeRef,
        hostRef,
        wsRef,
        termRef,
        fitRef,
        rendererRef,
        visibleRef: prevVisibleRef,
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
    [address, client, history, identity, reconnectToken, scrollKey],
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
    // Allow Shift+Right-Click, editable controls (such as the floating search
    // input), and the search bar itself to use the native browser context menu.
    if (event.defaultPrevented || event.shiftKey) return;
    if (
      isEditableContextMenuTarget(event.target, {
        allowXtermHelperTextarea: true,
      })
    ) {
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[role="search"]')) return;
    event.preventDefault();
    event.stopPropagation();
    rememberFocus();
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
        label: t(m.contextClosePaneKeepRunning),
        description: t(m.contextClosePaneDescription),
        icon: <Icon icon={Cancel01Icon} size={14} />,
        separatorBefore: true,
        voiceClose: true,
        onSelect: onClosePane,
      });
    }
    if (onTerminateProcess && !observe) {
      items.push({
        id: "terminate-process",
        label: t(
          confirmingTerminate
            ? m.confirmTerminateProcessAction
            : m.terminateProcessAction,
        ),
        description: t(m.terminateProcessDescription),
        icon: <Icon icon={Delete02Icon} size={14} />,
        danger: true,
        keepOpen: !confirmingTerminate,
        separatorBefore: !onClosePane,
        voiceRisk: "never",
        onSelect: onTerminateProcess,
      });
    }
    return items;
  }, [
    canSplit,
    clearScreen,
    confirmingTerminate,
    contextMenu?.hasSelection,
    copySelection,
    macPlatform,
    observe,
    onClosePane,
    onSplitHorizontal,
    onSplitVertical,
    onTerminateProcess,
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

  const isObserveBlocked = Boolean(
    observe &&
    terminal &&
    terminal.state === "live" &&
    terminalStatusWord(terminal) === "blocked",
  );
  const [observePromptText, setObservePromptText] = useState<string | null>(
    null,
  );
  const [observePromptPollNonce, setObservePromptPollNonce] = useState(0);

  useEffect(() => {
    if (!isObserveBlocked || !visible) {
      setObservePromptText(null);
      return;
    }
    let active = true;
    let controller: AbortController | null = null;
    const poll = () => {
      controller?.abort();
      controller = new AbortController();
      void client
        .readTerminal(address, 60, controller.signal)
        .then((res) => {
          if (active) setObservePromptText(res.text ?? null);
        })
        .catch(() => {
          // Ignore transient abort or network read failures in observe footer.
        });
    };
    poll();
    const timer = window.setInterval(poll, 3_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [
    address,
    client,
    isObserveBlocked,
    observePromptPollNonce,
    terminal?.created_ms,
    terminal?.status_ms,
    visible,
  ]);

  useEffect(() => {
    const box = canvasBoxRef.current;
    if (!box) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      if (searchOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeSearch();
        return;
      }
      if (observeRef.current) {
        event.preventDefault();
        event.stopPropagation();
        if (termRef.current?.hasSelection?.()) {
          termRef.current.clearSelection?.();
          window.getSelection?.()?.removeAllRanges();
          return;
        }
        onEscapeFocusRef.current?.();
      }
    };
    box.addEventListener("keydown", onKeyDown);
    return () => box.removeEventListener("keydown", onKeyDown);
  }, [closeSearch, searchOpen]);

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
          label: t(ux.simpleConnectingTerminal),
          dotClass: "bg-muted-foreground",
          textClass: "text-muted-foreground",
        };
      case "reconnecting":
        return {
          label: t(m.reconnectingPty),
          dotClass: "bg-[var(--app-status-warning-text)]",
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
          "flex min-w-0 flex-wrap items-center justify-between overflow-hidden",
          compact
            ? "gap-1 border-b border-border/60 px-1 py-0.5 sm:flex-nowrap"
            : "gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-1.5",
        )}
        data-pane-density={compactHeader ? "compact" : "full"}
        data-pane-toolbar
      >
        {toolbar?.(writableNow, paneControls)}
        <div
          className={
            compact
              ? "ml-auto flex max-w-full shrink-0 items-center gap-1.5"
              : "contents"
          }
        >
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
      </div>

      {/* Pane health banner (disconnected / usage_limit) */}
      {terminal?.state === "live" ? (
        <PaneHealthBanner
          health={terminal.health}
          onReconnect={() => {
            triggerReconnect();
            onRefreshList?.();
          }}
        />
      ) : null}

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
        tabIndex={-1}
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
              data-voice-close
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
              {t(simple ? ux.simpleDropFileHint : m.dropFileHint)}
            </span>
          </div>
        ) : null}
      </div>

      {isObserveBlocked && terminal && observePromptText ? (
        <InteractivePromptCard
          canWrite={false}
          client={client}
          compact
          onRefresh={() => {
            setObservePromptPollNonce((n) => n + 1);
            onRefreshList?.();
          }}
          onTakeOver={toggleMode}
          screenText={observePromptText}
          terminal={terminal}
        />
      ) : null}

      <TerminalContextMenu
        anchorEl={canvasBoxRef.current}
        items={contextMenuItems}
        label={t(m.paneContextMenuLabel)}
        onClose={() => {
          setContextMenu(null);
          restoreFocus();
        }}
        open={visible && contextMenu !== null}
        position={contextMenu}
      />
    </div>
  );
}

export default LazyXtermView;
