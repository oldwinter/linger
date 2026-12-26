import type { RefObject } from "react";

import type { HerdrCoreClient } from "./api";
import { markXtermEscapeHandled } from "./alma-ux-lingerx/escape-guard";
import { ensureTerminalFontsLoaded } from "./terminal-fonts";
import {
  isTerminalControl,
  readPreference,
  terminalIdentity,
  writePreference,
} from "./terminal-project";
import { terminalOutput } from "./terminal-output";
import { terminalRenderer } from "./terminal-webgl";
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
  clearSelection?(): void;
  getSelection?(): string;
  selectAll?(): void;
  paste?(data: string): void;
  onScroll?(callback: () => void): { dispose(): void };
  onWriteParsed?(callback: () => void): { dispose(): void };
  scrollToLine?(line: number): void;
  open(container: HTMLElement): void;
  write(data: Uint8Array | string, parsed?: () => void): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  loadAddon(addon: unknown): void;
  onData(listener: (data: string) => void): { dispose(): void };
  dispose(): void;
}

export interface FitAddonLike {
  fit(): void;
  proposeDimensions?(): { cols: number; rows: number } | undefined;
}

export function preferredGrid(
  fit: FitAddonLike | null,
  term: XtermLike | null,
) {
  const preferred = fit?.proposeDimensions?.();
  const size = preferred?.cols && preferred.rows ? preferred : term;
  return size
    ? { cols: Math.min(size.cols, 500), rows: Math.min(size.rows, 200) }
    : undefined;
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
  readonly rendererRef: RefObject<ReturnType<typeof terminalRenderer> | null>;
  readonly visibleRef: RefObject<boolean>;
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
const RESIZE_DEBOUNCE_MS = 50;
const WAKE_CHECK_INTERVAL_MS = 5_000;
const WAKE_JUMP_THRESHOLD_MS = 15_000;
const PING_WATCHDOG_TIMEOUT_MS = 4_000;

export interface XtermTestModules {
  readonly Terminal: new (options?: Record<string, unknown>) => unknown;
  readonly FitAddon: new () => unknown;
  readonly WebLinksAddon: new () => unknown;
  readonly SearchAddon?: (new () => unknown) | null;
  readonly Unicode11Addon?: (new () => unknown) | null;
}

let xtermModulesForTest: XtermTestModules | null = null;

export function setXtermModulesForTest(override: XtermTestModules | null) {
  xtermModulesForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    xtermModulesForTest = null;
  });
}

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
    rendererRef,
    visibleRef,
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
  let wasHidden = false;
  let lastTypedAt = 0;
  let output: ReturnType<typeof terminalOutput> | undefined;
  let sizeControl: boolean | undefined;
  let remoteGrid: { cols: number; rows: number } | undefined;
  let lastFacts = "";
  const textEncoder = new TextEncoder();
  const isMac = isApplePlatform();

  function clearPingWatchdog() {
    if (pingWatchdogTimer !== null) {
      window.clearTimeout(pingWatchdogTimer);
      pingWatchdogTimer = null;
    }
  }

  function sendFacts() {
    const ws = wsRef.current;
    if (
      !sizeControl ||
      !ws ||
      ws.readyState !== WebSocket.OPEN ||
      !term ||
      !hostEl?.clientWidth ||
      !hostEl.clientHeight
    )
      return;
    const { foreground: fg, background: bg, cursor } = resolveXtermTheme();
    const screen = hostEl
      .querySelector(".xterm-screen")
      ?.getBoundingClientRect();
    const fitted = preferredGrid(fitAddon, null);
    const scale = window.devicePixelRatio || 1;
    const message = JSON.stringify({
      type: "facts",
      fg,
      bg,
      cursor,
      ...(screen?.width && screen.height
        ? {
            cell: [
              Math.max(1, Math.round((screen.width * scale) / term.cols)),
              Math.max(1, Math.round((screen.height * scale) / term.rows)),
            ] as [number, number],
          }
        : {}),
      ...(fitted ? { size: fitted } : {}),
    } satisfies HerdrCoreAttachClientMessage);
    if (message !== lastFacts) {
      ws.send(message);
      lastFacts = message;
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

  // Keep the PTY grid as an upper bound. A smaller viewport must still show
  // the bottom line, and growing the viewport can restore the original grid.
  function renderRemoteGrid({ cols, rows }: { cols: number; rows: number }) {
    const viewport =
      hostEl?.clientWidth && hostEl.clientHeight
        ? fitAddon?.proposeDimensions?.()
        : undefined;
    term?.resize(
      viewport?.cols ? Math.min(cols, viewport.cols) : cols,
      viewport?.rows ? Math.min(rows, viewport.rows) : rows,
    );
  }

  function runFitAndSync() {
    if (disposed || !fitAddon || !term) return;
    if (!hostEl?.clientWidth || !hostEl.clientHeight) return;
    if (sizeControl || (observeRef.current && remoteGrid)) {
      if (remoteGrid) renderRemoteGrid(remoteGrid);
      sendFacts();
      return;
    }
    const prevCols = term.cols;
    const prevRows = term.rows;
    try {
      fitAddon.fit();
    } catch {
      return;
    }
    if (
      sizeControl === false &&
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
    sizeControl = undefined;
    remoteGrid = undefined;
    const { cols, rows } =
      preferredGrid(fitAddon, term) ?? initialSizeRef.current;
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
    let creditEpoch = 0;
    let acknowledge: ((bytes: number) => void) | undefined;
    const enqueueOutput = (chunk: Uint8Array) =>
      output?.enqueue(chunk, acknowledge);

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
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (
        !rawParsed ||
        typeof rawParsed !== "object" ||
        Array.isArray(rawParsed) ||
        typeof (rawParsed as { readonly type?: unknown }).type !== "string"
      ) {
        return;
      }
      const parsed = rawParsed as HerdrCoreAttachServerMessage;
      onStatusRef.current?.(parsed);
      if (parsed.type === "attached") {
        const epoch = parsed.credit_epoch ?? 0;
        if (epoch !== creditEpoch) {
          creditEpoch = epoch;
          acknowledge =
            epoch > 0 && Number.isSafeInteger(epoch)
              ? (bytes) => {
                  if (
                    disposed ||
                    wsRef.current !== ws ||
                    ws.readyState !== WebSocket.OPEN ||
                    creditEpoch !== epoch
                  )
                    return;
                  ws.send(
                    JSON.stringify({
                      type: "credit",
                      epoch,
                      bytes,
                    } satisfies HerdrCoreAttachClientMessage),
                  );
                }
              : undefined;
        }
        sizeControl = parsed.size_control === true;
        if (!sizeControl && parsed.observe === false) remoteGrid = undefined;
        lastFacts = "";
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
          parsed.observe !== false &&
          !sizeControl
        ) {
          output?.resize(parsed.cols, parsed.rows);
        }
        if (sizeControl) {
          sendFacts();
          // A focus that raced an async mode switch belonged to the old channel.
          if (
            !observeRef.current &&
            term?.textarea === document.activeElement &&
            document.hasFocus()
          )
            focusHandler?.();
        } else if (!observeRef.current) runFitAndSync();
      } else if (
        (parsed.type === "size_control" && sizeControl) ||
        (parsed.type === "resize" && !sizeControl)
      ) {
        output?.resize(parsed.cols, parsed.rows);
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
        setErrorText(
          typeof parsed.message === "string"
            ? parsed.message
            : "Terminal connection error.",
        );
      } else if (parsed.type === "closed") {
        output?.drain();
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
      output?.drain();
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
      ] =
        import.meta.env.MODE === "test" && xtermModulesForTest !== null
          ? (await ensureTerminalFontsLoaded().catch(() => undefined),
            [
              { Terminal: xtermModulesForTest.Terminal },
              { FitAddon: xtermModulesForTest.FitAddon },
              { WebLinksAddon: xtermModulesForTest.WebLinksAddon },
              xtermModulesForTest.SearchAddon
                ? { SearchAddon: xtermModulesForTest.SearchAddon }
                : null,
              xtermModulesForTest.Unicode11Addon
                ? { Unicode11Addon: xtermModulesForTest.Unicode11Addon }
                : null,
            ])
          : await Promise.all([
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
      }) as XtermLike;

      const fit = new FitAddon() as FitAddonLike;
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
          const search = new searchMod.SearchAddon() as SearchAddonLike;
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
          event.stopPropagation();
          onEscapeFocusRef.current?.();
          return false;
        }
        // Keep bare Escape inside live xterm so \x1b reaches the PTY while
        // preventing outer <dialog> / fullscreen Escape handlers from firing.
        if (
          event.key === "Escape" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.metaKey
        ) {
          markXtermEscapeHandled();
          event.stopPropagation();
          return true;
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
      output = terminalOutput(
        {
          write: (data, parsed) => instance.write(data, parsed),
          // Only apply validated size markers after earlier writes have parsed.
          resize(cols, rows) {
            if (sizeControl || observeRef.current) {
              remoteGrid = { cols, rows };
              renderRemoteGrid(remoteGrid);
            } else {
              instance.resize(cols, rows);
            }
          },
        },
        () => performance.now() - lastTypedAt < 150,
      );
      if (hostEl)
        rendererRef.current = terminalRenderer(
          hostEl,
          instance,
          visibleRef.current,
        );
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
      fitRef.current = {
        fit: runFitAndSync,
        proposeDimensions: () => fit.proposeDimensions?.(),
      };
      lastSentCols = instance.cols;
      lastSentRows = instance.rows;

      // Sync xterm.js colors live when Town Light <-> Town Dark changes.
      const applyTheme = () => {
        if (disposed || !term?.options) return;
        const nextTheme = resolveXtermTheme();
        term.options.theme = nextTheme;
        setSurfaceBg(nextTheme.background);
        sendFacts();
      };
      if (
        typeof MutationObserver !== "undefined" &&
        typeof document !== "undefined"
      ) {
        themeObserver = new MutationObserver(applyTheme);
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-theme-variant"],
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
            return;
          }
          if (
            event.key === "Escape" &&
            !event.shiftKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            markXtermEscapeHandled();
            event.stopPropagation();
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
    if (typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    output?.dispose();
    rendererRef.current?.dispose();
    rendererRef.current = null;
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
