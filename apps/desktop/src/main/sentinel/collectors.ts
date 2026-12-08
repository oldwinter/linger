import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  watch,
  type FSWatcher,
} from "node:fs";
import path from "node:path";

import { redactDiagnostics } from "../diagnostics-redaction.js";
import {
  terminalStatusWord,
  type HerdrCoreTerminal,
} from "../herdr-core/types.js";
import { isPathWithinRoot } from "../local-models-storage.js";
import type {
  BrowserSentinelEvent,
  ClipboardSentinelEvent,
  DownloadFileCategory,
  DownloadsSentinelEvent,
  SentinelEvent,
  SignalCollector,
  TerminalSentinelEvent,
} from "./types.js";

const PASSWORD_MANAGER_APPS = [
  "1password",
  "bitwarden",
  "keepass",
  "keepassxc",
  "keychain access",
  "passwords",
  "dashlane",
  "lastpass",
  "enpass",
  "nordpass",
  "proton pass",
  "roboform",
  "authy",
  "yubico",
  "secrets",
  // Localized password manager names (zh-Hans).
  "\u94a5\u5319\u4e32\u8bbf\u95ee", // zh-Hans: Keychain Access
  "\u5bc6\u7801\u7ba1\u7406\u5668", // zh-Hans: Password Manager
];

const EXACT_PASSWORD_MANAGER_APPS = [
  "\u5bc6\u7801", // zh-Hans: Apple Passwords app
];

// Strips Unicode Format characters (zero-width spaces/joiners, bidi overrides,
// soft hyphens, BOM) plus CGJ/MVS so obfuscated app/window names cannot evade filters.
const INVISIBLE_CHARS_RE = /\p{Cf}|\u034F|\u180E/gu;

const PRIVATE_BROWSER_TITLE_PATTERNS = [
  "incognito",
  "inprivate",
  "private browsing",
  "private window",
  "private tab",
  "private mode",
  "guest profile",
  "tor browser",
  // Localized incognito / private browsing labels (zh-Hans, ja).
  "\u65e0\u75d5", // zh-Hans: incognito
  "\u9690\u79c1\u6d4f\u89c8", // zh-Hans: private browsing
  "\u79c1\u5bc6\u6d4f\u89c8", // zh-Hans: private browsing (Safari)
  "\u9690\u8eab\u6a21\u5f0f", // zh-Hans: incognito mode
  "プライバシー",
] as const;

const BRACKETED_PRIVATE_TITLE_RE = /[[(]\s*private\s*[\])]/i;

const SECRET_PREFIX_RE =
  /^(?:sk[-_][a-zA-Z0-9_-]{12,}|rk_(?:live|test)_[a-zA-Z0-9_-]{10,}|whsec_[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|glpat-[a-zA-Z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|GOCSPX-[A-Za-z0-9_-]{10,}|xox[baprs]-[a-zA-Z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|fal_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----)/;

const EMBEDDED_SECRET_RE =
  /(?:-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----|\b(?:proxy-)?authorization[ \t]*[:=][ \t]*(?:Bearer|Basic|Token|ApiKey|Key|Bot)[ \t]+\S{4,}|\b(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}|[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/@:]+:[^\s/@]+@|\b[A-Z0-9_]{0,40}(?:API_KEY|SECRET_KEY|SECRET|ACCESS_KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY)\s*=\s*\S{6,}|\b(?:sk[-_][a-zA-Z0-9_-]{16,}|rk_(?:live|test)_[a-zA-Z0-9_-]{10,}|whsec_[a-zA-Z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|glpat-[a-zA-Z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|GOCSPX-[A-Za-z0-9_-]{10,}|xox[baprs]-[a-zA-Z0-9-]{10,}|xapp-[0-9]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|fal_[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b)/i;

const MAX_KNOWN_DOWNLOAD_FILES = 10_000;
const MAX_PENDING_DOWNLOAD_TIMERS = 256;
const MAX_SEEN_TERMINAL_KEYS = 512;

function normalizeCollectorText(value: string): string {
  return value
    .normalize("NFKC")
    .replace(INVISIBLE_CHARS_RE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

const PARTIAL_DOWNLOAD_EXTENSIONS = new Set([
  ".crdownload",
  ".part",
  ".download",
  ".tmp",
  ".partial",
]);

const TEXT_SNIPPET_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".log",
  ".xml",
  ".yaml",
  ".yml",
]);

const TERMINAL_ERROR_STATUSES = new Set([
  "error",
  "failed",
  "crashed",
  "blocked",
]);

const SENSITIVE_QUERY_KEYS = [
  "token",
  "key",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "auth",
  "session",
  "code",
  "access_token",
  "refresh_token",
];

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isPasswordManagerApp(appName: string | undefined): boolean {
  if (!appName) return false;
  const lower = normalizeCollectorText(appName);
  if (!lower) return false;
  if (EXACT_PASSWORD_MANAGER_APPS.includes(lower)) return true;
  return PASSWORD_MANAGER_APPS.some((name) => lower.includes(name));
}

function looksLikeHighEntropySecret(text: string): boolean {
  const trimmed = text.trim();
  if (SECRET_PREFIX_RE.test(trimmed)) return true;
  if (EMBEDDED_SECRET_RE.test(trimmed)) return true;
  // Single unbroken token of 16-128 characters mixing upper, lower, digit, and symbol.
  if (trimmed.length >= 16 && trimmed.length <= 128 && !/\s/.test(trimmed)) {
    const classes =
      Number(/[a-z]/.test(trimmed)) +
      Number(/[A-Z]/.test(trimmed)) +
      Number(/\d/.test(trimmed)) +
      Number(/[^a-zA-Z0-9]/.test(trimmed));
    if (
      classes >= 4 &&
      !trimmed.startsWith("http://") &&
      !trimmed.startsWith("https://")
    ) {
      return true;
    }
  }
  return false;
}

export interface ClipboardReader {
  readText(): string;
  readActiveApp?(): string | undefined;
  hasConcealedFormat?(): boolean;
}

export interface ClipboardWatcherOptions {
  readonly reader: ClipboardReader;
  readonly pollIntervalMs?: number;
  readonly debounceMs?: number;
  readonly maxTextLength?: number;
  readonly now?: () => number;
}

/**
 * Watches clipboard changes with debounced diffing while skipping empty,
 * oversized, concealed, secret-like, and password-manager copies.
 */
export class ClipboardWatcher implements SignalCollector {
  readonly source = "clipboard" as const;
  readonly #reader: ClipboardReader;
  readonly #pollIntervalMs: number;
  readonly #debounceMs: number;
  readonly #maxTextLength: number;
  readonly #now: () => number;
  #emit: ((event: SentinelEvent) => void) | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #debounceTimer: NodeJS.Timeout | undefined;
  #lastDigest: string | undefined;
  #pendingText: string | undefined;
  #pendingApp: string | undefined;

  constructor(options: ClipboardWatcherOptions) {
    this.#reader = options.reader;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.#debounceMs = options.debounceMs ?? 600;
    this.#maxTextLength = options.maxTextLength ?? 16_384;
    this.#now = options.now ?? (() => Date.now());
  }

  start(emit: (event: SentinelEvent) => void): void {
    this.stop();
    this.#emit = emit;
    // Seed initial clipboard digest so pre-existing clipboard contents do not fire on opt-in.
    // Skip concealed/transient password-manager pasteboard items without reading text.
    try {
      if (!this.#reader.hasConcealedFormat?.()) {
        const initial = this.#reader.readText().trim();
        if (initial) {
          this.#lastDigest = sha256Hex(initial);
        }
      }
    } catch {
      // Ignore read errors during initial seed.
    }
    if (this.#pollIntervalMs > 0) {
      this.#pollTimer = setInterval(() => {
        this.pollOnce();
      }, this.#pollIntervalMs);
      this.#pollTimer.unref?.();
    }
  }

  stop(): void {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
    if (this.#debounceTimer) {
      clearTimeout(this.#debounceTimer);
      this.#debounceTimer = undefined;
    }
    this.#pendingText = undefined;
    this.#pendingApp = undefined;
    this.#emit = undefined;
  }

  pollOnce(): void {
    if (!this.#emit) return;
    let raw: string;
    try {
      if (this.#reader.hasConcealedFormat?.()) return;
      raw = this.#reader.readText();
    } catch {
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed.length > this.#maxTextLength) return;

    const digest = sha256Hex(trimmed);
    if (digest === this.#lastDigest) return;
    this.#lastDigest = digest;

    const sourceApp = this.#reader.readActiveApp?.();
    if (isPasswordManagerApp(sourceApp)) return;
    if (looksLikeHighEntropySecret(trimmed)) return;

    this.#pendingText = trimmed;
    this.#pendingApp = sourceApp;
    if (this.#debounceTimer) {
      clearTimeout(this.#debounceTimer);
    }
    if (this.#debounceMs <= 0) {
      this.#flushPending();
      return;
    }
    this.#debounceTimer = setTimeout(() => {
      this.#debounceTimer = undefined;
      this.#flushPending();
    }, this.#debounceMs);
    this.#debounceTimer.unref?.();
  }

  #flushPending(): void {
    const emit = this.#emit;
    const text = this.#pendingText;
    const sourceApp = this.#pendingApp;
    this.#pendingText = undefined;
    this.#pendingApp = undefined;
    if (!emit || !text) return;

    const digest = sha256Hex(text);
    const firstLine = text.split(/\r?\n/)[0]?.trim() ?? text;
    const preview =
      firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
    const event: ClipboardSentinelEvent = {
      id: randomUUID(),
      source: "clipboard",
      timestampMs: this.#now(),
      fingerprint: digest.slice(0, 16),
      summary: sourceApp
        ? `Copied from ${sourceApp}: ${preview}`
        : `Copied text: ${preview}`,
      payload: {
        text,
        length: text.length,
        digest,
        ...(sourceApp ? { sourceApp } : {}),
      },
    };
    emit(event);
  }
}

export function classifyDownloadCategory(
  fileName: string,
  extension: string,
): DownloadFileCategory {
  const lowerName = fileName.toLowerCase();
  const lowerExt = extension.toLowerCase();
  if (/(invoice|receipt|billing|statement|tax)/.test(lowerName)) {
    return "invoice";
  }
  if (/(paper|arxiv|preprint|manuscript|whitepaper|thesis)/.test(lowerName)) {
    return "paper";
  }
  if (lowerExt === ".pdf") {
    return "pdf";
  }
  if (
    [
      ".zip",
      ".tar",
      ".gz",
      ".tgz",
      ".7z",
      ".rar",
      ".bz2",
      ".xz",
      ".dmg",
    ].includes(lowerExt)
  ) {
    return "archive";
  }
  if (
    [
      ".doc",
      ".docx",
      ".xls",
      ".xlsx",
      ".ppt",
      ".pptx",
      ".csv",
      ".txt",
      ".md",
    ].includes(lowerExt)
  ) {
    return "document";
  }
  return "other";
}

function readBoundedTextSnippet(
  filePath: string,
  extension: string,
  maxBytes: number,
): string | undefined {
  if (!TEXT_SNIPPET_EXTENSIONS.has(extension.toLowerCase())) return undefined;
  let fd: number | undefined;
  try {
    const openFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
    fd = openSync(filePath, openFlags);
    const fdStats = fstatSync(fd);
    if (!fdStats.isFile()) return undefined;
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buffer, 0, maxBytes, 0);
    if (bytesRead <= 0) return undefined;
    const text = buffer.subarray(0, bytesRead).toString("utf8").trim();
    if (!text || looksLikeHighEntropySecret(text)) return undefined;
    return text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export interface DownloadsWatcherOptions {
  readonly directory: string;
  readonly maxFileBytesForSnippet?: number;
  readonly debounceMs?: number;
  readonly now?: () => number;
}

/**
 * Watches a local downloads directory for newly arrived files (PDFs, invoices,
 * papers, archives), skipping temporary browser download files and emitting
 * bounded metadata plus optional text snippet.
 */
export class DownloadsWatcher implements SignalCollector {
  readonly source = "downloads" as const;
  readonly #directory: string;
  readonly #maxSnippetBytes: number;
  readonly #debounceMs: number;
  readonly #now: () => number;
  readonly #knownFiles = new Set<string>();
  readonly #pendingTimers = new Map<string, NodeJS.Timeout>();
  #watcher: FSWatcher | undefined;
  #emit: ((event: SentinelEvent) => void) | undefined;

  constructor(options: DownloadsWatcherOptions) {
    this.#directory = options.directory;
    this.#maxSnippetBytes = options.maxFileBytesForSnippet ?? 1_024;
    this.#debounceMs = options.debounceMs ?? 250;
    this.#now = options.now ?? (() => Date.now());
  }

  start(emit: (event: SentinelEvent) => void): void {
    this.stop();
    this.#emit = emit;
    this.#knownFiles.clear();
    try {
      const resolvedDir = path.resolve(this.#directory);
      const dirInfo = lstatSync(resolvedDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return;
      for (const entry of readdirSync(resolvedDir)) {
        this.#rememberKnownFile(entry);
      }
      this.#watcher = watch(resolvedDir, (_eventType, fileName) => {
        if (!fileName) return;
        this.#scheduleCheck(String(fileName));
      });
      this.#watcher.on("error", () => {
        this.#watcher?.close();
        this.#watcher = undefined;
      });
    } catch {
      // Directory may not exist yet; scanOnce can still be called later.
    }
  }

  stop(): void {
    this.#watcher?.close();
    this.#watcher = undefined;
    for (const timer of this.#pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.#pendingTimers.clear();
    this.#emit = undefined;
  }

  /** Manually scans the directory for newly arrived files (useful in tests or fallback polling). */
  scanOnce(): void {
    if (!this.#emit) return;
    let entries: string[];
    try {
      const resolvedDir = path.resolve(this.#directory);
      const dirInfo = lstatSync(resolvedDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return;
      entries = readdirSync(resolvedDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!this.#knownFiles.has(entry)) {
        this.#inspectFile(entry);
      }
    }
  }

  #rememberKnownFile(fileName: string): void {
    this.#knownFiles.add(fileName);
    if (this.#knownFiles.size > MAX_KNOWN_DOWNLOAD_FILES) {
      const oldest = this.#knownFiles.values().next().value;
      if (oldest !== undefined) this.#knownFiles.delete(oldest);
    }
  }

  #scheduleCheck(fileName: string): void {
    const existing = this.#pendingTimers.get(fileName);
    if (existing) {
      clearTimeout(existing);
    } else if (this.#pendingTimers.size >= MAX_PENDING_DOWNLOAD_TIMERS) {
      return;
    }
    const timer = setTimeout(() => {
      this.#pendingTimers.delete(fileName);
      this.#inspectFile(fileName);
    }, this.#debounceMs);
    timer.unref?.();
    this.#pendingTimers.set(fileName, timer);
  }

  #inspectFile(fileName: string): void {
    if (!this.#emit) return;
    if (
      !fileName ||
      fileName.startsWith(".") ||
      fileName.includes("\0") ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName === ".." ||
      path.basename(fileName) !== fileName
    ) {
      return;
    }
    const extension = path.extname(fileName).toLowerCase();
    if (PARTIAL_DOWNLOAD_EXTENSIONS.has(extension)) return;
    if (this.#knownFiles.has(fileName)) return;

    const resolvedDir = path.resolve(this.#directory);
    const fullPath = path.resolve(resolvedDir, fileName);
    const rel = path.relative(resolvedDir, fullPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;

    let stats;
    try {
      const dirInfo = lstatSync(resolvedDir);
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return;
      stats = lstatSync(fullPath);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.size === 0) return;
      const realDir = realpathSync(resolvedDir);
      const realFile = realpathSync(fullPath);
      if (!isPathWithinRoot(realDir, realFile, process.platform)) return;
    } catch {
      return;
    }

    this.#rememberKnownFile(fileName);
    const category = classifyDownloadCategory(fileName, extension);
    const snippet = readBoundedTextSnippet(
      fullPath,
      extension,
      this.#maxSnippetBytes,
    );
    const event: DownloadsSentinelEvent = {
      id: randomUUID(),
      source: "downloads",
      timestampMs: this.#now(),
      fingerprint: sha256Hex(`${fileName}:${stats.size}`).slice(0, 16),
      summary: `New ${category} downloaded: ${fileName}`,
      payload: {
        fileName,
        filePath: fullPath,
        extension,
        sizeBytes: stats.size,
        category,
        ...(snippet ? { snippet } : {}),
      },
    };
    this.#emit(event);
  }
}

export interface HerdrTerminalFeedProvider {
  listTerminals(): Promise<readonly HerdrCoreTerminal[]>;
}

export interface TerminalErrorCollectorOptions {
  readonly provider?: HerdrTerminalFeedProvider;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

/**
 * Listens to `herdr-core` terminal status/error snapshots and emits structured
 * error events on failed exits, termination signals, or error/blocked states.
 */
export class TerminalErrorCollector implements SignalCollector {
  readonly source = "terminal" as const;
  readonly #provider: HerdrTerminalFeedProvider | undefined;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;
  readonly #seenKeys = new Map<string, string>();
  #emit: ((event: SentinelEvent) => void) | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #polling = false;

  constructor(options: TerminalErrorCollectorOptions = {}) {
    this.#provider = options.provider;
    this.#pollIntervalMs = options.pollIntervalMs ?? 3_000;
    this.#now = options.now ?? (() => Date.now());
  }

  start(emit: (event: SentinelEvent) => void): void {
    this.stop();
    this.#emit = emit;
    if (this.#provider) {
      this.#pollTimer = setInterval(() => {
        void this.pollOnce();
      }, this.#pollIntervalMs);
      this.#pollTimer.unref?.();
    }
  }

  stop(): void {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
    this.#emit = undefined;
  }

  async pollOnce(): Promise<void> {
    if (!this.#provider || !this.#emit || this.#polling) return;
    this.#polling = true;
    try {
      const terminals = await this.#provider.listTerminals();
      this.handleTerminalsSnapshot(terminals);
    } catch {
      // Ignore transient herdr-core disconnect; next poll will recover.
    } finally {
      this.#polling = false;
    }
  }

  handleTerminalsSnapshot(terminals: readonly HerdrCoreTerminal[]): void {
    for (const terminal of terminals) {
      this.handleTerminalUpdate(terminal);
    }
  }

  handleTerminalUpdate(terminal: HerdrCoreTerminal): void {
    if (!this.#emit) return;
    const statusWord = (
      terminalStatusWord(terminal) ?? terminal.state
    ).toLowerCase();
    const hasNonZeroExit =
      typeof terminal.exit_code === "number" && terminal.exit_code !== 0;
    const hasSignal =
      typeof terminal.signal === "number" && terminal.signal !== 0;
    const isErrorStatus = TERMINAL_ERROR_STATUSES.has(statusWord);

    if (!isErrorStatus && !hasNonZeroExit && !hasSignal) {
      return;
    }

    const dedupKey = `${statusWord}:${terminal.exit_code ?? ""}:${terminal.signal ?? ""}:${terminal.status_ms ?? ""}:${terminal.turn ?? ""}:${terminal.status?.msg ?? ""}`;
    if (this.#seenKeys.get(terminal.address) === dedupKey) {
      return;
    }
    this.#seenKeys.set(terminal.address, dedupKey);
    if (this.#seenKeys.size > MAX_SEEN_TERMINAL_KEYS) {
      const oldestKey = this.#seenKeys.keys().next().value;
      if (oldestKey !== undefined) this.#seenKeys.delete(oldestKey);
    }

    const rawCommand =
      terminal.foreground?.command ||
      (terminal.argv.length > 0 ? terminal.argv.join(" ") : undefined);
    const command = rawCommand ? redactDiagnostics(rawCommand) : undefined;
    const label = terminal.name || terminal.title || terminal.address;
    const rawDetail =
      terminal.status?.msg ||
      terminal.status?.detail ||
      terminal.reason ||
      (hasNonZeroExit ? `Exited with code ${terminal.exit_code}` : undefined);
    const detail = rawDetail ? redactDiagnostics(rawDetail) : undefined;

    const event: TerminalSentinelEvent = {
      id: randomUUID(),
      source: "terminal",
      timestampMs: this.#now(),
      fingerprint: sha256Hex(
        `${terminal.address}:${command ?? ""}:${statusWord}`,
      ).slice(0, 16),
      summary: detail
        ? `Terminal ${label} (${statusWord}): ${detail}`
        : `Terminal ${label} reported ${statusWord}`,
      payload: {
        address: terminal.address,
        ...(terminal.name ? { terminalName: terminal.name } : {}),
        cwd: terminal.cwd,
        ...(command ? { command } : {}),
        statusWord,
        ...(detail ? { message: detail } : {}),
        exitCode: terminal.exit_code ?? null,
        signal: terminal.signal ?? null,
        ...(terminal.turn !== undefined ? { turn: terminal.turn } : {}),
      },
    };
    this.#emit(event);
  }
}

export interface BrowserContextInput {
  readonly title: string;
  readonly url: string;
  readonly tabCount?: number;
  readonly clusterLabel?: string;
  readonly dwellSeconds?: number;
  readonly incognito?: boolean;
}

export function sanitizeBrowserUrl(rawUrl: string): {
  readonly sanitizedUrl: string;
  readonly domain: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  parsed.username = "";
  parsed.password = "";
  for (const key of [...parsed.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (SENSITIVE_QUERY_KEYS.some((sensitive) => lower.includes(sensitive))) {
      parsed.searchParams.delete(key);
    }
  }
  if (parsed.hash) {
    const fragmentLower = parsed.hash.slice(1).toLowerCase();
    if (
      fragmentLower.includes("=") &&
      SENSITIVE_QUERY_KEYS.some((sensitive) =>
        fragmentLower.includes(sensitive),
      )
    ) {
      parsed.hash = "";
    }
  }
  return {
    sanitizedUrl: parsed.toString(),
    domain: parsed.hostname.toLowerCase(),
  };
}

export interface BrowserContextCollectorOptions {
  readonly now?: () => number;
}

/**
 * Push-based browser context adapter that receives page title / URL cluster
 * signals while stripping sensitive query params and dropping private windows.
 */
export class BrowserContextCollector implements SignalCollector {
  readonly source = "browser" as const;
  readonly #now: () => number;
  #emit: ((event: SentinelEvent) => void) | undefined;

  constructor(options: BrowserContextCollectorOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  start(emit: (event: SentinelEvent) => void): void {
    this.#emit = emit;
  }

  stop(): void {
    this.#emit = undefined;
  }

  pushContext(input: BrowserContextInput): boolean {
    if (!this.#emit) return false;
    if (input.incognito) return false;
    const title = input.title.trim();
    if (!title) return false;
    const normalizedTitle = normalizeCollectorText(title);
    if (
      PRIVATE_BROWSER_TITLE_PATTERNS.some((pattern) =>
        normalizedTitle.includes(pattern),
      ) ||
      BRACKETED_PRIVATE_TITLE_RE.test(normalizedTitle)
    ) {
      return false;
    }
    const clean = sanitizeBrowserUrl(input.url);
    if (!clean) return false;

    const tabCount = Math.max(1, Math.floor(input.tabCount ?? 1));
    const event: BrowserSentinelEvent = {
      id: randomUUID(),
      source: "browser",
      timestampMs: this.#now(),
      fingerprint: sha256Hex(
        `${clean.domain}:${input.clusterLabel ?? title}`,
      ).slice(0, 16),
      summary:
        tabCount > 1
          ? `${tabCount} tabs on ${clean.domain}: ${title}`
          : `${clean.domain}: ${title}`,
      payload: {
        title,
        url: clean.sanitizedUrl,
        domain: clean.domain,
        tabCount,
        ...(input.clusterLabel ? { clusterLabel: input.clusterLabel } : {}),
        ...(input.dwellSeconds !== undefined
          ? { dwellSeconds: input.dwellSeconds }
          : {}),
      },
    };
    this.#emit(event);
    return true;
  }
}
