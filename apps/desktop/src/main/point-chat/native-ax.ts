import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";

import {
  NOOP_POINT_NATIVE_BRIDGE,
  parseExtractedContext,
  parseHoverResult,
  parseVisibleWindowsResult,
  parseWindowCaptureResult,
  readFiniteNumber,
  type NativeApprovedWindowRef,
  type NativeExtractedContext,
  type NativeHoverResult,
  type NativeMatchQuality,
  type NativePointRect,
  type NativeRegionCaptureInput,
  type NativeSurroundingItem,
  type NativeVisibleWindowInfo,
  type NativeVisibleWindowsResult,
  type NativeWindowCaptureInput,
  type NativeWindowCaptureResult,
  type PointNativeBridge,
  type PointNativeBridgeOptions,
} from "./native-ax-protocol.js";
import {
  resolveSpawnSpec,
  sanitizeHelperStderr,
  StderrTailBuffer,
  terminateHelperProcess,
  type HelperSpawnSpec,
} from "./native-ax-spawn.js";

export type {
  NativeApprovedWindowRef,
  NativeExtractedContext,
  NativeHoverResult,
  NativeMatchQuality,
  NativePointRect,
  NativeRegionCaptureInput,
  NativeSurroundingItem,
  NativeVisibleWindowInfo,
  NativeVisibleWindowsResult,
  NativeWindowCaptureInput,
  NativeWindowCaptureResult,
  PointNativeBridge,
  PointNativeBridgeOptions,
};

interface BridgeLogger {
  readonly info: (...args: unknown[]) => void;
  readonly warn: (...args: unknown[]) => void;
}

interface PendingRpc {
  readonly op: string;
  readonly resolve: (value: Record<string, unknown> | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface QueuedHoverRequest {
  readonly input: {
    readonly x: number;
    readonly y: number;
    readonly excludePids: readonly number[];
  };
  readonly resolve: (result: NativeHoverResult | null) => void;
}

const READY_PROTOCOL = "linger-cg-query-v1";
const DARWIN_HOVER_TIMEOUT_MS = 450;
const WIN32_HOVER_TIMEOUT_MS = 550;
const WIN32_LIST_WINDOWS_TIMEOUT_MS = 1_500;
const WIN32_FIRST_QUERY_TIMEOUT_MS = 2_500;
const LINUX_HOVER_TIMEOUT_MS = 300;
const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 3;
const EXTRACT_CONTEXT_TIMEOUT_MS = 450;
const SESSION_OP_TIMEOUT_MS = 300;
const WINDOW_CAPTURE_TIMEOUT_MS = 2_500;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const MAX_STDOUT_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_TAIL_CHARS = 2_048;
const UNSUPPORTED_OPTIONAL_OP_KEY = "__unsupportedOptionalOp";
const OPTIONAL_POINT_OPS = new Set([
  "point_begin_session",
  "point_end_session",
  "point_window_at",
  "point_list_windows",
  "point_capture_window",
  "point_capture_region",
]);

class JsonLinePointBridge implements PointNativeBridge {
  private readonly spec: HelperSpawnSpec;
  private readonly log?: BridgeLogger;
  private readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
  };
  private readonly physicalToDipRect?: (
    rect: NativePointRect,
  ) => NativePointRect;
  private readonly idleTimeoutMs: number;
  private readonly hoverTimeoutMs: number;
  private readonly listWindowsTimeoutMs: number;
  private readonly firstQueryTimeoutMs: number;
  private readonly maxConsecutiveTimeouts: number;
  private readonly onHelperStderrChunk?: () => void;

  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private hasCompletedQueryOnChild = false;
  private startPromise: Promise<boolean> | null = null;
  private stdoutBuffer = "";
  private readonly stderrBuffer = new StderrTailBuffer(MAX_STDERR_TAIL_CHARS);
  private nextRequestSeq = 0;
  private consecutiveTimeouts = 0;
  private forceColdReadyBudgetNextSpawn = false;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly unsupportedOptionalOps = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private disabled = false;

  private hoverInFlight = false;
  private queuedHover: QueuedHoverRequest | null = null;

  constructor(
    spec: HelperSpawnSpec,
    options: {
      readonly log?: BridgeLogger;
      readonly dipToPhysicalPoint?: (pt: { x: number; y: number }) => {
        x: number;
        y: number;
      };
      readonly physicalToDipRect?: (rect: NativePointRect) => NativePointRect;
      readonly idleTimeoutMs: number;
      readonly hoverTimeoutMs: number;
      readonly listWindowsTimeoutMs: number;
      readonly firstQueryTimeoutMs: number;
      readonly maxConsecutiveTimeouts: number;
      readonly onHelperStderrChunk?: () => void;
    },
  ) {
    this.spec = spec;
    this.log = options.log;
    this.dipToPhysicalPoint = options.dipToPhysicalPoint;
    this.physicalToDipRect = options.physicalToDipRect;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.hoverTimeoutMs = options.hoverTimeoutMs;
    this.listWindowsTimeoutMs = options.listWindowsTimeoutMs;
    this.firstQueryTimeoutMs = options.firstQueryTimeoutMs;
    this.maxConsecutiveTimeouts = options.maxConsecutiveTimeouts;
    this.onHelperStderrChunk = options.onHelperStderrChunk;
  }

  async warmup(): Promise<void> {
    if (this.disposed || this.disabled) return;
    await this.ensureReady();
  }

  async beginSession(): Promise<void> {
    if (
      this.disposed ||
      this.disabled ||
      this.unsupportedOptionalOps.has("point_begin_session")
    ) {
      return;
    }
    await this.sendRequest(
      { op: "point_begin_session" },
      SESSION_OP_TIMEOUT_MS,
    );
  }

  async endSession(): Promise<void> {
    if (
      this.disposed ||
      this.disabled ||
      !this.child ||
      !this.ready ||
      this.unsupportedOptionalOps.has("point_end_session")
    ) {
      return;
    }
    await this.sendRequest({ op: "point_end_session" }, SESSION_OP_TIMEOUT_MS);
  }

  async windowAt(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      return null;
    }
    if (this.unsupportedOptionalOps.has("point_window_at")) {
      return this.hoverAt(input);
    }
    const pt = this.toPhysicalPoint(input.x, input.y);
    const raw = await this.sendRequest(
      {
        op: "point_window_at",
        x: pt.x,
        y: pt.y,
        exclude_pids: input.excludePids,
      },
      this.hoverTimeoutMs,
    );
    if (raw && raw[UNSUPPORTED_OPTIONAL_OP_KEY] === true) {
      return this.hoverAt(input);
    }
    return raw ? parseHoverResult(raw, this.physicalToDipRect) : null;
  }

  async listVisibleWindows(input: {
    bounds: NativePointRect;
    excludePids: readonly number[];
  }): Promise<NativeVisibleWindowsResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      this.unsupportedOptionalOps.has("point_list_windows") ||
      !Number.isFinite(input.bounds.x) ||
      !Number.isFinite(input.bounds.y) ||
      !Number.isFinite(input.bounds.width) ||
      !Number.isFinite(input.bounds.height) ||
      input.bounds.width <= 0 ||
      input.bounds.height <= 0
    ) {
      return null;
    }
    const tl = this.toPhysicalPoint(input.bounds.x, input.bounds.y);
    const br = this.toPhysicalPoint(
      input.bounds.x + input.bounds.width,
      input.bounds.y + input.bounds.height,
    );
    const raw = await this.sendRequest(
      {
        op: "point_list_windows",
        bounds: {
          x: Math.min(tl.x, br.x),
          y: Math.min(tl.y, br.y),
          width: Math.max(1, Math.abs(br.x - tl.x)),
          height: Math.max(1, Math.abs(br.y - tl.y)),
        },
        exclude_pids: input.excludePids,
      },
      this.listWindowsTimeoutMs,
    );
    if (!raw || raw[UNSUPPORTED_OPTIONAL_OP_KEY] === true) {
      return null;
    }
    return parseVisibleWindowsResult(raw, this.physicalToDipRect);
  }

  async captureWindow(
    input: NativeWindowCaptureInput,
  ): Promise<NativeWindowCaptureResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      this.unsupportedOptionalOps.has("point_capture_window") ||
      !Number.isFinite(input.windowId) ||
      input.windowId <= 0 ||
      !Number.isFinite(input.pid) ||
      input.pid <= 0
    ) {
      return null;
    }
    const payload: Record<string, unknown> = {
      op: "point_capture_window",
      window_id: Math.trunc(input.windowId),
      pid: Math.trunc(input.pid),
    };
    if (input.cropBounds) {
      payload.crop_bounds = {
        x: input.cropBounds.x,
        y: input.cropBounds.y,
        width: input.cropBounds.width,
        height: input.cropBounds.height,
      };
    }
    if (typeof input.maxEdge === "number" && Number.isFinite(input.maxEdge)) {
      payload.max_edge = Math.trunc(input.maxEdge);
    }
    if (
      typeof input.maxPngBytes === "number" &&
      Number.isFinite(input.maxPngBytes)
    ) {
      payload.max_png_bytes = Math.trunc(input.maxPngBytes);
    }
    if (
      typeof input.jpegQuality === "number" &&
      Number.isFinite(input.jpegQuality)
    ) {
      payload.jpeg_quality = Math.trunc(input.jpegQuality);
    }
    const raw = await this.sendRequest(payload, WINDOW_CAPTURE_TIMEOUT_MS);
    if (!raw || raw[UNSUPPORTED_OPTIONAL_OP_KEY] === true) {
      return null;
    }
    return parseWindowCaptureResult(raw);
  }

  async captureApprovedRegion(
    input: NativeRegionCaptureInput,
  ): Promise<NativeWindowCaptureResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      this.unsupportedOptionalOps.has("point_capture_region") ||
      !Array.isArray(input.approvedWindows) ||
      input.approvedWindows.length === 0 ||
      !Number.isFinite(input.cropBounds.x) ||
      !Number.isFinite(input.cropBounds.y) ||
      !Number.isFinite(input.cropBounds.width) ||
      !Number.isFinite(input.cropBounds.height) ||
      input.cropBounds.width <= 0 ||
      input.cropBounds.height <= 0
    ) {
      return null;
    }
    const approvedWindows: { window_id: number; pid: number }[] = [];
    for (const ref of input.approvedWindows) {
      if (
        !Number.isFinite(ref.windowId) ||
        ref.windowId <= 0 ||
        !Number.isFinite(ref.pid) ||
        ref.pid <= 0
      ) {
        return null;
      }
      approvedWindows.push({
        window_id: Math.trunc(ref.windowId),
        pid: Math.trunc(ref.pid),
      });
    }
    const payload: Record<string, unknown> = {
      op: "point_capture_region",
      approved_windows: approvedWindows,
      crop_bounds: {
        x: input.cropBounds.x,
        y: input.cropBounds.y,
        width: input.cropBounds.width,
        height: input.cropBounds.height,
      },
    };
    if (typeof input.maxEdge === "number" && Number.isFinite(input.maxEdge)) {
      payload.max_edge = Math.trunc(input.maxEdge);
    }
    if (
      typeof input.maxPngBytes === "number" &&
      Number.isFinite(input.maxPngBytes)
    ) {
      payload.max_png_bytes = Math.trunc(input.maxPngBytes);
    }
    if (
      typeof input.jpegQuality === "number" &&
      Number.isFinite(input.jpegQuality)
    ) {
      payload.jpeg_quality = Math.trunc(input.jpegQuality);
    }
    const raw = await this.sendRequest(payload, WINDOW_CAPTURE_TIMEOUT_MS);
    if (!raw || raw[UNSUPPORTED_OPTIONAL_OP_KEY] === true) {
      return null;
    }
    return parseWindowCaptureResult(raw);
  }

  hoverAt(input: {
    x: number;
    y: number;
    excludePids: readonly number[];
  }): Promise<NativeHoverResult | null> {
    if (
      this.disposed ||
      this.disabled ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      return Promise.resolve(null);
    }
    return new Promise<NativeHoverResult | null>((resolve) => {
      if (this.hoverInFlight) {
        if (this.queuedHover) {
          this.queuedHover.resolve(null);
        }
        this.queuedHover = { input, resolve };
        return;
      }
      this.hoverInFlight = true;
      void this.runHoverLoop({ input, resolve });
    });
  }

  async adjustDepth(input: {
    token: string;
    delta: -1 | 1;
  }): Promise<NativeHoverResult | null> {
    if (this.disposed || this.disabled || !input.token) {
      return null;
    }
    const raw = await this.sendRequest(
      {
        op: "point_adjust_depth",
        token: input.token,
        delta: input.delta,
      },
      this.hoverTimeoutMs,
    );
    return raw ? parseHoverResult(raw, this.physicalToDipRect) : null;
  }

  async extractContext(input: {
    token?: string;
    x: number;
    y: number;
    excludePids: readonly number[];
    maxChars?: number;
    maxSiblings?: number;
  }): Promise<NativeExtractedContext | null> {
    if (
      this.disposed ||
      this.disabled ||
      !Number.isFinite(input.x) ||
      !Number.isFinite(input.y)
    ) {
      return null;
    }
    const pt = this.toPhysicalPoint(input.x, input.y);
    const payload: Record<string, unknown> = {
      op: "point_extract_context",
      x: pt.x,
      y: pt.y,
      exclude_pids: input.excludePids,
    };
    if (input.token) {
      payload.token = input.token;
    }
    if (typeof input.maxChars === "number" && Number.isFinite(input.maxChars)) {
      payload.max_chars = input.maxChars;
    }
    if (
      typeof input.maxSiblings === "number" &&
      Number.isFinite(input.maxSiblings)
    ) {
      payload.max_siblings = input.maxSiblings;
    }
    const raw = await this.sendRequest(payload, EXTRACT_CONTEXT_TIMEOUT_MS);
    return raw ? parseExtractedContext(raw, this.physicalToDipRect) : null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    this.dropQueuedHover();
    this.teardownChild(true);
  }

  private toPhysicalPoint(x: number, y: number): { x: number; y: number } {
    if (!this.dipToPhysicalPoint) return { x, y };
    const converted = this.dipToPhysicalPoint({ x, y });
    return {
      x: readFiniteNumber(converted.x, x),
      y: readFiniteNumber(converted.y, y),
    };
  }

  private async runHoverLoop(first: QueuedHoverRequest): Promise<void> {
    let current: QueuedHoverRequest | null = first;
    try {
      while (current) {
        if (this.disposed || this.disabled) {
          current.resolve(null);
          break;
        }
        const started = await this.ensureReady();
        if (!started || this.disposed || this.disabled) {
          current.resolve(null);
          break;
        }
        if (this.queuedHover) {
          current.resolve(null);
          current = this.queuedHover;
          this.queuedHover = null;
          continue;
        }
        const pt = this.toPhysicalPoint(current.input.x, current.input.y);
        const raw = await this.sendRequest(
          {
            op: "point_element_at",
            x: pt.x,
            y: pt.y,
            exclude_pids: current.input.excludePids,
          },
          this.hoverTimeoutMs,
        );
        const parsed = raw
          ? parseHoverResult(raw, this.physicalToDipRect)
          : null;
        current.resolve(parsed);
        current = this.queuedHover;
        this.queuedHover = null;
      }
    } finally {
      this.hoverInFlight = false;
      this.dropQueuedHover();
      this.scheduleIdleShutdown();
    }
  }

  private dropQueuedHover(): void {
    if (!this.queuedHover) return;
    const dropped = this.queuedHover;
    this.queuedHover = null;
    dropped.resolve(null);
  }

  private async ensureReady(): Promise<boolean> {
    if (this.disposed || this.disabled) return false;
    if (this.child && this.ready) {
      this.scheduleIdleShutdown();
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.spawnHelper().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private spawnHelper(): Promise<boolean> {
    if (this.disposed || this.disabled) return Promise.resolve(false);
    this.clearIdleTimer();

    const readyBudget = this.spec.resolveReadyBudget(
      this.forceColdReadyBudgetNextSpawn,
    );

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (
        ok: boolean,
        disableSession = false,
        timedOut = false,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (disableSession) {
          this.disabled = true;
          this.dropQueuedHover();
        }
        if (!ok) {
          if (timedOut && readyBudget.budgetKind === "warm") {
            this.forceColdReadyBudgetNextSpawn = true;
          }
          this.teardownChild(true);
        } else {
          this.ready = true;
          this.stderrBuffer.clear();
          this.forceColdReadyBudgetNextSpawn = false;
          this.scheduleIdleShutdown();
        }
        resolve(ok);
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.spec.command, [...this.spec.args], {
          stdio: ["pipe", "pipe", "pipe"],
          ...(this.spec.env ? { env: this.spec.env } : {}),
          shell: false,
          windowsHide: true,
        });
      } catch (err) {
        this.log?.warn("point-chat native helper spawn failed", {
          command: this.spec.command,
          error: sanitizeHelperStderr(
            err instanceof Error ? err.message : String(err),
          ),
        });
        finish(false, this.spec.failPermanentlyOnSpawnError);
        return;
      }

      this.child = child;
      this.ready = false;
      this.hasCompletedQueryOnChild = false;
      this.consecutiveTimeouts = 0;
      this.stdoutBuffer = "";
      this.stderrBuffer.clear();
      this.unsupportedOptionalOps.clear();

      const readyTimer = setTimeout(() => {
        const stderr = sanitizeHelperStderr(this.stderrBuffer.read());
        this.log?.warn("point-chat native helper ready banner timed out", {
          command: this.spec.command,
          timeoutMs: readyBudget.timeoutMs,
          readyBudgetKind: readyBudget.budgetKind,
          ...(stderr ? { stderr } : {}),
        });
        finish(false, false, true);
      }, readyBudget.timeoutMs);
      readyTimer.unref();

      child.stdin.on("error", () => {
        // Ignore broken pipe errors when the helper exits concurrently.
      });
      child.stdout.on("error", () => {
        // Handled by close/exit cleanup.
      });
      child.stderr.on("error", () => {
        // Handled by close/exit cleanup.
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (this.child !== child) return;
        this.onHelperStderrChunk?.();
        this.stderrBuffer.append(chunk);
      });

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (this.child !== child) return;
        this.handleStdoutChunk(chunk, (bannerOk) => finish(bannerOk));
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        if (this.child !== child && settled) return;
        this.log?.warn("point-chat native helper process error", {
          command: this.spec.command,
          code: err.code,
          error: sanitizeHelperStderr(err.message),
        });
        const permanent =
          this.spec.failPermanentlyOnSpawnError &&
          (err.code === "ENOENT" || err.code === "EACCES");
        if (!settled) {
          finish(false, permanent);
        } else {
          this.handleChildExit(child);
        }
      });

      child.on("exit", (code) => {
        if (!settled) {
          const stderr = sanitizeHelperStderr(this.stderrBuffer.read());
          if (code !== null && code !== 0) {
            this.log?.warn("point-chat native helper exited before ready", {
              command: this.spec.command,
              code,
              readyBudgetKind: readyBudget.budgetKind,
              ...(stderr ? { stderr } : {}),
            });
          }
          const disableOnEarlyExit =
            code !== null && code !== 0 && this.spec.command === "python3";
          finish(false, disableOnEarlyExit);
          return;
        }
        this.handleChildExit(child);
      });

      if (this.spec.bootstrapStdin) {
        try {
          child.stdin.write(this.spec.bootstrapStdin);
        } catch {
          finish(false);
        }
      }
    });
  }

  private handleStdoutChunk(
    chunk: string,
    onReadyResult: (ok: boolean) => void,
  ): void {
    this.stdoutBuffer += chunk;
    if (
      Buffer.byteLength(this.stdoutBuffer, "utf8") > MAX_STDOUT_BUFFER_BYTES
    ) {
      this.log?.warn("point-chat native helper stdout exceeded max line size");
      if (!this.ready) {
        onReadyResult(false);
      } else {
        this.teardownChild(true);
      }
      return;
    }

    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0 && !this.disposed && !this.disabled) {
      const rawLine = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (rawLine.length > 0) {
        this.handleLine(rawLine, onReadyResult);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string, onReadyResult: (ok: boolean) => void): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const msg = parsed as Record<string, unknown>;

    if (!this.ready) {
      if (msg.ready === READY_PROTOCOL) {
        onReadyResult(true);
      }
      return;
    }

    const rawId = msg.id;
    const idKey =
      typeof rawId === "string"
        ? rawId
        : typeof rawId === "number"
          ? String(rawId)
          : null;
    if (!idKey) return;

    const entry = this.pending.get(idKey);
    if (!entry) return;
    this.pending.delete(idKey);
    clearTimeout(entry.timer);
    this.consecutiveTimeouts = 0;

    if (msg.ok === false) {
      if (msg.error === "unsupported_op") {
        if (OPTIONAL_POINT_OPS.has(entry.op)) {
          this.unsupportedOptionalOps.add(entry.op);
          entry.resolve({ [UNSUPPORTED_OPTIONAL_OP_KEY]: true });
          this.scheduleIdleShutdown();
          return;
        }
        this.log?.warn(
          "point-chat native helper reported unsupported_op; disabling AX snapping for this session",
        );
        this.disabled = true;
        this.dropQueuedHover();
        entry.resolve(null);
        this.teardownChild(true);
        return;
      }
      entry.resolve(null);
      this.scheduleIdleShutdown();
      return;
    }

    this.hasCompletedQueryOnChild = true;
    const payload =
      msg.result && typeof msg.result === "object"
        ? (msg.result as Record<string, unknown>)
        : msg;
    entry.resolve(payload);
    this.scheduleIdleShutdown();
  }

  private resolveQueryTimeoutMs(baseTimeoutMs: number): number {
    if (
      !this.hasCompletedQueryOnChild &&
      this.firstQueryTimeoutMs > baseTimeoutMs
    ) {
      return this.firstQueryTimeoutMs;
    }
    return baseTimeoutMs;
  }

  private async sendRequest(
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> {
    if (this.disposed || this.disabled) return null;
    const started = await this.ensureReady();
    if (!started || !this.child || !this.ready) return null;

    const activeChild = this.child;
    const effectiveTimeoutMs = this.resolveQueryTimeoutMs(timeoutMs);
    const isFirstQuery = !this.hasCompletedQueryOnChild;
    this.clearIdleTimer();
    const id = `pt_req_${++this.nextRequestSeq}`;
    const line = `${JSON.stringify({ ...body, id })}\n`;

    return new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.consecutiveTimeouts += 1;
        this.log?.warn("point-chat native helper request timed out", {
          op: body.op,
          timeoutMs: effectiveTimeoutMs,
          firstQuery: isFirstQuery,
          consecutiveTimeouts: this.consecutiveTimeouts,
        });
        resolve(null);
        if (
          this.child === activeChild &&
          this.consecutiveTimeouts >= this.maxConsecutiveTimeouts
        ) {
          this.teardownChild(true);
        } else {
          this.scheduleIdleShutdown();
        }
      }, effectiveTimeoutMs);
      timer.unref();

      this.pending.set(id, {
        op: typeof body.op === "string" ? body.op : "",
        resolve,
        timer,
      });
      try {
        activeChild.stdin.write(line, "utf8");
      } catch {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          resolve(null);
        }
        if (this.child === activeChild) {
          this.teardownChild(true);
        }
      }
    });
  }

  private handleChildExit(exited: ChildProcessWithoutNullStreams): void {
    if (typeof exited.pid === "number") {
      this.spec.cleanupForPid?.(exited.pid);
    }
    if (this.child !== exited) return;
    this.child = null;
    this.ready = false;
    this.hasCompletedQueryOnChild = false;
    this.consecutiveTimeouts = 0;
    this.stdoutBuffer = "";
    this.stderrBuffer.clear();
    this.clearIdleTimer();
    this.failAllPending();
  }

  private failAllPending(): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
  }

  private teardownChild(forceKill: boolean): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.hasCompletedQueryOnChild = false;
    this.consecutiveTimeouts = 0;
    this.stdoutBuffer = "";
    this.stderrBuffer.clear();
    this.failAllPending();
    if (!child) return;
    const pid = typeof child.pid === "number" ? child.pid : undefined;
    const cleanup = pid ? () => this.spec.cleanupForPid?.(pid) : undefined;
    if (forceKill) {
      terminateHelperProcess(child, this.spec.platform, cleanup);
      return;
    }
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    cleanup?.();
  }

  private clearIdleTimer(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (
      this.disposed ||
      !this.child ||
      !this.ready ||
      this.pending.size > 0 ||
      this.hoverInFlight
    ) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size > 0 || this.hoverInFlight) return;
      this.log?.info("point-chat native helper idle shutdown");
      this.teardownChild(true);
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }
}

export function createPointNativeBridge(
  options: PointNativeBridgeOptions,
): PointNativeBridge {
  const spec = resolveSpawnSpec(options);
  if (!spec) {
    return NOOP_POINT_NATIVE_BRIDGE;
  }
  const idleTimeoutMs =
    typeof options.idleTimeoutMs === "number" &&
    Number.isFinite(options.idleTimeoutMs)
      ? Math.max(10, Math.trunc(options.idleTimeoutMs))
      : DEFAULT_IDLE_TIMEOUT_MS;
  const defaultHoverTimeoutMs =
    options.platform === "win32"
      ? WIN32_HOVER_TIMEOUT_MS
      : options.platform === "linux"
        ? LINUX_HOVER_TIMEOUT_MS
        : DARWIN_HOVER_TIMEOUT_MS;
  const explicitHoverTimeout =
    typeof options.hoverTimeoutMs === "number" &&
    Number.isFinite(options.hoverTimeoutMs)
      ? Math.max(20, Math.trunc(options.hoverTimeoutMs))
      : undefined;
  const hoverTimeoutMs = explicitHoverTimeout ?? defaultHoverTimeoutMs;
  const listWindowsTimeoutMs =
    explicitHoverTimeout ??
    (options.platform === "win32"
      ? WIN32_LIST_WINDOWS_TIMEOUT_MS
      : hoverTimeoutMs);
  const firstQueryTimeoutMs =
    typeof options.firstQueryTimeoutMs === "number" &&
    Number.isFinite(options.firstQueryTimeoutMs)
      ? Math.max(20, Math.trunc(options.firstQueryTimeoutMs))
      : options.platform === "win32"
        ? WIN32_FIRST_QUERY_TIMEOUT_MS
        : 0;
  const maxConsecutiveTimeouts =
    typeof options.maxConsecutiveTimeouts === "number" &&
    Number.isFinite(options.maxConsecutiveTimeouts)
      ? Math.max(1, Math.trunc(options.maxConsecutiveTimeouts))
      : DEFAULT_MAX_CONSECUTIVE_TIMEOUTS;
  const applyCoordTransforms =
    options.platform === "win32" || options.platform === "linux";
  return new JsonLinePointBridge(spec, {
    log: options.log,
    dipToPhysicalPoint: applyCoordTransforms
      ? options.dipToPhysicalPoint
      : undefined,
    physicalToDipRect: applyCoordTransforms
      ? options.physicalToDipRect
      : undefined,
    idleTimeoutMs,
    hoverTimeoutMs,
    listWindowsTimeoutMs,
    firstQueryTimeoutMs,
    maxConsecutiveTimeouts,
    onHelperStderrChunk: options.onHelperStderrChunk,
  });
}
