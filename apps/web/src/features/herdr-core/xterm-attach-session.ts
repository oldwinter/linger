import type { RefObject } from "react";

import type { HerdrCoreClient } from "./api";
import { ensureTerminalFontsLoaded } from "./terminal-fonts";
import {
  isTerminalControl,
  readPreference,
  terminalIdentity,
  writePreference,
} from "./terminal-project";
import type {
  HerdrCoreAttachClientMessage,
  HerdrCoreAttachServerMessage,
} from "./types";
import { resolveXtermTheme, XTERM_FONT_FAMILY } from "./xterm-theme";

export interface XtermLike {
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

export interface FitAddonLike {
  fit(): void;
}

export interface SearchAddonLike {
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

export interface LandedFileNotice {
  readonly path: string;
  readonly name: string;
}

export interface StartXtermAttachSessionOptions {
  readonly address: string;
  readonly identity?: string;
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

const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_WRITE_BYTES_PER_FRAME = 131_072;
const KEYSTROKE_ECHO_FAST_WINDOW_MS = 150;
const KEYSTROKE_ECHO_FAST_MAX_BYTES = 16_384;
const RESIZE_DEBOUNCE_MS = 50;
const WAKE_CHECK_INTERVAL_MS = 5_000;
const WAKE_JUMP_THRESHOLD_MS = 15_000;
const PING_WATCHDOG_TIMEOUT_MS = 4_000;

export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/iu.test(
    navigator.platform || navigator.userAgent,
  );
}

export function startXtermAttachSession(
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
  let identityCheck: AbortController | undefined;
  let identityTimer: number | undefined;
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

  const scheduleRetry = () => {
    if (disposed || terminalClosed || reconnectTimer !== null) return;
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      setPhase("closed");
      return;
    }
    setPhase("reconnecting");
    const delay = Math.min(10_000, 1_000 * 2 ** attempt++);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      openSocket(true);
    }, delay);
  };

  const openSocket = (resumed: boolean) => {
    if (disposed || terminalClosed) return;
    clearPingWatchdog();
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (resumed && options.identity) {
      if (identityCheck) return;
      const controller = new AbortController();
      identityCheck = controller;
      identityTimer = window.setTimeout(() => {
        identityCheck = undefined;
        controller.abort();
        scheduleRetry();
      }, 10_000);
      void Promise.all([
        client.getStatus(controller.signal),
        client.getTerminal(address, controller.signal),
      ])
        .then(([status, { terminal }]) => {
          if (disposed || controller.signal.aborted) return;
          if (!status.available) {
            scheduleRetry();
            return;
          }
          if (
            terminal.state !== "live" ||
            terminalIdentity(status.core_id, terminal) !== options.identity
          ) {
            terminalClosed = true;
            setPhase("closed");
            return;
          }
          connect(true);
        })
        .catch(() => {
          if (!controller.signal.aborted) scheduleRetry();
        })
        .finally(() => {
          if (identityCheck !== controller) return;
          window.clearTimeout(identityTimer);
          identityCheck = undefined;
        });
      return;
    }
    connect(resumed);
  };

  const connect = (resumed: boolean) => {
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
          if (
            !parsed.observe &&
            focusRef.current &&
            !isTerminalControl(document.activeElement)
          )
            term?.focus();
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
        terminalClosed =
          !parsed.reason ||
          parsed.reason === "terminal_closed" ||
          parsed.reason === "terminal_finished" ||
          parsed.reason === "exited";
        clearPingWatchdog();
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        setUploading(false);
        wsRef.current = null;
        ws.close();
        if (terminalClosed) setPhase("closed");
        else scheduleRetry();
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
      scheduleRetry();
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
        ensureTerminalFontsLoaded().catch(() => undefined),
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
    window.clearTimeout(identityTimer);
    identityCheck?.abort();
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
