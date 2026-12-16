// Desktop main-process module for Local Teach-a-Task demonstration recording.
// Reuses Point & Chat's PointNativeBridge for native accessibility context and
// attaches an isolated DOM observer to active PreviewViews WebContentsViews.
// Zero runtime "electron" imports.
import { randomBytes } from "node:crypto";

import type { PointChatBounds } from "../../shared/point-chat.js";
import type {
  TeachTaskActionResult,
  TeachTaskManualStepInput,
  TeachTaskNativePointInput,
  TeachTaskScreenshotAnchor,
  TeachTaskSessionSnapshot,
  TeachTaskStartOptions,
} from "../../shared/teach-task.js";
import type { Module, ModuleContext } from "../modules.js";
import {
  loadPointNativeBridge,
  type PointNativeBridge,
  type PointNativeBridgeLoadOptions,
} from "../point-chat/native-bridge-types.js";
import {
  buildBrowserDomObserverScript,
  buildBrowserDomTeardownScript,
  buildBrowserPasswordFieldCheckScript,
  parseBrowserDomHookMessage,
  TEACH_TASK_ISOLATED_WORLD_ID,
} from "./browser-dom-hook.js";
import {
  classifyFieldMaskReason,
  isSensitiveAuthPage,
  scrubTeachTaskUrl,
} from "./privacy.js";
import { TeachTaskRecorder } from "./recorder.js";

const PREVIEW_ANCHOR_MAX_WIDTH = 640;
const PREVIEW_ANCHOR_JPEG_QUALITY = 68;
const PREVIEW_ANCHOR_MIN_GAP_MS = 2_000;

export interface PreviewWebContentsLike {
  isDestroyed(): boolean;
  getURL(): string;
  getTitle?(): string;
  executeJavaScript?(code: string, userGesture?: boolean): Promise<unknown>;
  executeJavaScriptInIsolatedWorld?(
    worldId: number,
    scripts: readonly { readonly code: string }[],
    userGesture?: boolean,
  ): Promise<unknown>;
  capturePage?(): Promise<{
    isEmpty?(): boolean;
    getSize(): { width: number; height: number };
    resize(options: { width: number; quality?: "good" | "better" | "best" }): {
      getSize(): { width: number; height: number };
      toJPEG(quality: number): Buffer;
    };
    toJPEG(quality: number): Buffer;
  }>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface TeachTaskPreviewHost {
  getPreviewWebContents(previewId?: string): {
    readonly id: string;
    readonly webContents: PreviewWebContentsLike;
  } | null;
}

export interface TeachTaskControllerOptions {
  readonly nativeBridge?: PointNativeBridge;
  readonly nativeBridgeOptions?: PointNativeBridgeLoadOptions;
  readonly previewHost?: TeachTaskPreviewHost;
  readonly captureRegionAnchor?: (
    bounds: PointChatBounds,
  ) => Promise<TeachTaskScreenshotAnchor | undefined>;
  readonly maxDurationMs?: number;
  readonly now?: () => number;
  readonly uuid?: () => string;
}

export interface TeachTaskDesktopHost {
  getState(): TeachTaskSessionSnapshot;
  startSession(options?: TeachTaskStartOptions): Promise<TeachTaskActionResult>;
  pauseSession(): TeachTaskActionResult;
  resumeSession(): Promise<TeachTaskActionResult>;
  stopSession(): Promise<TeachTaskActionResult>;
  discardSession(): Promise<TeachTaskActionResult>;
  attachPreviewView(previewId: string | null): Promise<TeachTaskActionResult>;
  captureNativePoint(
    point: TeachTaskNativePointInput,
  ): Promise<TeachTaskActionResult>;
  recordManualStep(step: TeachTaskManualStepInput): TeachTaskActionResult;
}

interface AttachedPreviewBinding {
  readonly previewId: string;
  readonly nonce: string;
  readonly webContents: PreviewWebContentsLike;
  readonly cleanup: () => void;
}

function shouldSuppressPreviewScreenshot(
  url?: string,
  windowTitle?: string,
): boolean {
  return isSensitiveAuthPage({ url, windowTitle });
}

export class TeachTaskController implements Module, TeachTaskDesktopHost {
  readonly name = "TeachTask";
  readonly dependsOn = ["Config"];
  readonly startAfter = ["WindowManager", "PointChat"];

  readonly #options: TeachTaskControllerOptions;
  readonly #now: () => number;
  readonly #recorder: TeachTaskRecorder;

  #ctx: ModuleContext | undefined;
  #nativeBridge: PointNativeBridge | undefined;
  #attachedPreview: AttachedPreviewBinding | undefined;
  #lastPreviewAnchorAtMs = 0;

  constructor(options: TeachTaskControllerOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#nativeBridge = options.nativeBridge;
    this.#recorder = new TeachTaskRecorder({
      maxDurationMs: options.maxDurationMs,
      now: this.#now,
      uuid: options.uuid,
      onChange: (snapshot) => {
        if (snapshot.status === "stopped" || snapshot.status === "idle") {
          this.#detachPreview();
        }
        this.#ctx?.bus.emit("teach-task.changed", snapshot);
      },
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
  }

  async stop(): Promise<void> {
    this.#detachPreview();
    this.#recorder.dispose();
    if (!this.#options.nativeBridge && this.#nativeBridge?.dispose) {
      await Promise.resolve(this.#nativeBridge.dispose()).catch(
        () => undefined,
      );
      this.#nativeBridge = undefined;
    }
    this.#ctx = undefined;
  }

  getState(): TeachTaskSessionSnapshot {
    return this.#recorder.getSnapshot();
  }

  #isActiveRecordingSession(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    const snap = this.#recorder.getSnapshot();
    return snap.status === "recording" && snap.sessionId === sessionId;
  }

  #isAttachableSession(sessionId?: string | null): boolean {
    const snap = this.#recorder.getSnapshot();
    if (snap.status !== "recording" && snap.status !== "paused") {
      return false;
    }
    if (sessionId !== undefined && snap.sessionId !== sessionId) {
      return false;
    }
    return true;
  }

  async startSession(
    options: TeachTaskStartOptions = {},
  ): Promise<TeachTaskActionResult> {
    // Detach and start in the same turn so concurrent starts cannot both
    // detach before the first preview has installed its listeners.
    this.#detachPreview();
    this.#lastPreviewAnchorAtMs = 0;
    const snapshot = this.#recorder.start(options);
    const sessionId = snapshot.sessionId;
    if (options.mode !== "native_ax") {
      const attached = await this.#tryAttachPreview(
        options.previewId,
        sessionId,
      );
      if (
        !attached &&
        options.previewId &&
        this.#isActiveRecordingSession(sessionId)
      ) {
        this.#recorder.setAttachedPreview(null);
      }
    }
    if (
      options.mode !== "isolated_browser" &&
      this.#isActiveRecordingSession(sessionId)
    ) {
      const bridge = await this.#ensureNativeBridge();
      if (this.#isActiveRecordingSession(sessionId)) {
        void bridge?.warmup?.().catch(() => undefined);
      }
    }
    return { ok: true, snapshot: this.#recorder.getSnapshot() ?? snapshot };
  }

  pauseSession(): TeachTaskActionResult {
    const snapshot = this.#recorder.pause();
    return { ok: true, snapshot };
  }

  async resumeSession(): Promise<TeachTaskActionResult> {
    const snapshot = this.#recorder.resume();
    if (
      snapshot.status === "recording" &&
      snapshot.attachedPreviewId &&
      !this.#attachedPreview
    ) {
      await this.#tryAttachPreview(
        snapshot.attachedPreviewId,
        snapshot.sessionId,
      );
    }
    return { ok: true, snapshot: this.#recorder.getSnapshot() };
  }

  async stopSession(): Promise<TeachTaskActionResult> {
    this.#detachPreview();
    const snapshot = this.#recorder.stop("user");
    return { ok: true, snapshot };
  }

  async discardSession(): Promise<TeachTaskActionResult> {
    this.#detachPreview();
    const snapshot = this.#recorder.discard();
    return { ok: true, snapshot };
  }

  async attachPreviewView(
    previewId: string | null,
  ): Promise<TeachTaskActionResult> {
    this.#detachPreview();
    const current = this.#recorder.getSnapshot();
    if (!previewId) {
      if (current.attachedPreviewId === null) {
        return { ok: true, snapshot: current };
      }
      return { ok: true, snapshot: this.#recorder.setAttachedPreview(null) };
    }
    if (current.status !== "recording" && current.status !== "paused") {
      return {
        ok: false,
        snapshot: current,
        error:
          "Recording session must be active or paused to attach a preview.",
      };
    }
    const attached = await this.#tryAttachPreview(previewId, current.sessionId);
    return {
      ok: attached,
      snapshot: this.#recorder.getSnapshot(),
      ...(attached
        ? {}
        : { error: "No active isolated browser preview found." }),
    };
  }

  async captureNativePoint(
    point: TeachTaskNativePointInput,
  ): Promise<TeachTaskActionResult> {
    const current = this.#recorder.getSnapshot();
    if (current.status !== "recording" || !current.sessionId) {
      return {
        ok: false,
        snapshot: current,
        error: "Recording is not active.",
      };
    }
    const expectedSessionId = current.sessionId;

    const bridge = await this.#ensureNativeBridge();
    if (!this.#isActiveRecordingSession(expectedSessionId)) {
      return {
        ok: false,
        snapshot: this.#recorder.getSnapshot(),
        error: "Recording session is no longer active.",
      };
    }
    if (!bridge) {
      return {
        ok: false,
        snapshot: this.#recorder.getSnapshot(),
        error: "Native accessibility pickup is unavailable on this computer.",
      };
    }

    const inspected = await bridge
      .inspect({
        x: point.x,
        y: point.y,
        excludePid: this.#options.nativeBridgeOptions?.excludePid,
      })
      .catch(() => null);

    if (!this.#isActiveRecordingSession(expectedSessionId)) {
      return {
        ok: false,
        snapshot: this.#recorder.getSnapshot(),
        error: "Recording session is no longer active.",
      };
    }

    if (!inspected || !inspected.found) {
      return {
        ok: false,
        snapshot: this.#recorder.getSnapshot(),
        error: "No accessible screen element found at the selected position.",
      };
    }

    const combinedRawValue =
      [inspected.selectedText, inspected.text].filter(Boolean).join("\n") ||
      undefined;
    const maskReason = classifyFieldMaskReason({
      appName: inspected.appName,
      bundleId: inspected.bundleId,
      windowTitle: inspected.windowTitle,
      targetLabel: inspected.label,
      targetRole: inspected.role,
      rawValue: combinedRawValue,
      isSecure: inspected.isSecure,
    });
    const sensitiveAuthPage = isSensitiveAuthPage({
      url: inspected.browserUrl,
      windowTitle: inspected.windowTitle,
    });

    let screenshotAnchor: TeachTaskScreenshotAnchor | undefined;
    if (
      !maskReason &&
      !sensitiveAuthPage &&
      this.#options.captureRegionAnchor
    ) {
      screenshotAnchor = await this.#options
        .captureRegionAnchor(inspected.bounds)
        .catch(() => undefined);
    }

    if (!this.#isActiveRecordingSession(expectedSessionId)) {
      return {
        ok: false,
        snapshot: this.#recorder.getSnapshot(),
        error: "Recording session is no longer active.",
      };
    }

    const snapshot = this.#recorder.appendStep({
      kind: point.kind ?? "click",
      source: "native_ax",
      appName: inspected.appName,
      bundleId: inspected.bundleId,
      windowTitle: inspected.windowTitle,
      url: inspected.browserUrl,
      targetLabel: inspected.label,
      targetRole: inspected.role,
      rawValue: inspected.selectedText || inspected.text,
      isSecure: inspected.isSecure,
      preMasked: Boolean(maskReason),
      screenshotAnchor,
    });

    return { ok: true, snapshot };
  }

  recordManualStep(step: TeachTaskManualStepInput): TeachTaskActionResult {
    const current = this.#recorder.getSnapshot();
    if (current.status !== "recording") {
      return {
        ok: false,
        snapshot: current,
        error: "Recording is not active.",
      };
    }
    const snapshot = this.#recorder.appendStep({
      kind: step.kind,
      source: "manual",
      appName: step.appName || "Isolated Browser",
      windowTitle: step.windowTitle,
      url: step.url,
      targetLabel: step.targetLabel,
      targetRole: step.targetRole,
      targetSelectorHint: step.targetSelectorHint,
      inputType: step.inputType,
      inputKind: step.inputKind,
      rawValue: step.value,
      isSecure: step.isSecure,
    });
    return { ok: true, snapshot };
  }

  async #ensureNativeBridge(): Promise<PointNativeBridge | undefined> {
    if (this.#nativeBridge) return this.#nativeBridge;
    if (!this.#options.nativeBridgeOptions) return undefined;
    const loaded = await loadPointNativeBridge({
      ...this.#options.nativeBridgeOptions,
      log: this.#ctx?.log,
    }).catch(() => undefined);
    if (loaded) {
      this.#nativeBridge = loaded;
    }
    return this.#nativeBridge;
  }

  #resolvePreviewHost(): TeachTaskPreviewHost | undefined {
    if (this.#options.previewHost) return this.#options.previewHost;
    try {
      const wm = this.#ctx?.get<Module & Partial<TeachTaskPreviewHost>>(
        "WindowManager",
      );
      if (wm && typeof wm.getPreviewWebContents === "function") {
        const getPreviewWebContents = wm.getPreviewWebContents.bind(wm);
        return { getPreviewWebContents };
      }
    } catch {
      // WindowManager absent in isolated unit tests.
    }
    return undefined;
  }

  async #tryAttachPreview(
    previewId?: string,
    expectedSessionId?: string | null,
  ): Promise<boolean> {
    if (!this.#isAttachableSession(expectedSessionId)) {
      return false;
    }
    const host = this.#resolvePreviewHost();
    const target = host?.getPreviewWebContents(previewId);
    if (!target || target.webContents.isDestroyed()) {
      return false;
    }

    const nonce = randomBytes(16).toString("hex");
    const contents = target.webContents;
    if (typeof contents.executeJavaScriptInIsolatedWorld !== "function") {
      // Fail closed: never inject DOM observer scripts into the untrusted
      // page's main JavaScript world (#1517).
      return false;
    }
    const inject = (): void => {
      if (
        contents.isDestroyed() ||
        typeof contents.executeJavaScriptInIsolatedWorld !== "function"
      ) {
        return;
      }
      void contents
        .executeJavaScriptInIsolatedWorld(
          TEACH_TASK_ISOLATED_WORLD_ID,
          [{ code: buildBrowserDomObserverScript(nonce) }],
          false,
        )
        .catch(() => undefined);
    };

    const onConsole = (...args: unknown[]): void => {
      // Electron console-message signature: (event, level, message, ...)
      const message =
        typeof args[2] === "string"
          ? args[2]
          : typeof (args[0] as { message?: unknown } | undefined)?.message ===
              "string"
            ? (args[0] as { message: string }).message
            : "";
      const parsed = parseBrowserDomHookMessage(message, nonce);
      if (!parsed) return;
      void this.#recordPreviewDomEvent(contents, parsed);
    };

    const onNavigate = (): void => {
      if (contents.isDestroyed()) return;
      const url = contents.getURL();
      const title = contents.getTitle?.();
      inject();
      void this.#recordPreviewNavigation(contents, url, title);
    };

    const onDomReady = (): void => {
      inject();
    };

    const onDestroyed = (): void => {
      if (this.#attachedPreview?.previewId === target.id) {
        this.#attachedPreview = undefined;
      }
    };

    contents.on("console-message", onConsole);
    contents.on("did-navigate", onNavigate);
    contents.on("did-navigate-in-page", onNavigate);
    contents.on("dom-ready", onDomReady);
    contents.on("destroyed", onDestroyed);

    this.#attachedPreview = {
      previewId: target.id,
      nonce,
      webContents: contents,
      cleanup: () => {
        if (!contents.isDestroyed()) {
          contents.removeListener("console-message", onConsole);
          contents.removeListener("did-navigate", onNavigate);
          contents.removeListener("did-navigate-in-page", onNavigate);
          contents.removeListener("dom-ready", onDomReady);
          contents.removeListener("destroyed", onDestroyed);
          if (typeof contents.executeJavaScriptInIsolatedWorld === "function") {
            void contents
              .executeJavaScriptInIsolatedWorld(
                TEACH_TASK_ISOLATED_WORLD_ID,
                [{ code: buildBrowserDomTeardownScript(nonce) }],
                false,
              )
              .catch(() => undefined);
          }
        }
      },
    };

    this.#recorder.setAttachedPreview(target.id, contents.getURL());
    inject();
    return true;
  }

  #detachPreview(): void {
    const binding = this.#attachedPreview;
    if (!binding) return;
    this.#attachedPreview = undefined;
    binding.cleanup();
  }

  async #pageHasPasswordInput(
    contents: PreviewWebContentsLike,
  ): Promise<boolean> {
    if (
      contents.isDestroyed() ||
      typeof contents.executeJavaScriptInIsolatedWorld !== "function"
    ) {
      return true;
    }
    try {
      const result = await contents.executeJavaScriptInIsolatedWorld(
        TEACH_TASK_ISOLATED_WORLD_ID,
        [{ code: buildBrowserPasswordFieldCheckScript() }],
        false,
      );
      if (
        typeof result === "object" &&
        result !== null &&
        "__lingerTeachPasswordCheck" in result &&
        (result as { hasPassword?: unknown }).hasPassword === true
      ) {
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  async #capturePreviewAnchor(
    contents: PreviewWebContentsLike,
    context: {
      readonly expectedSessionId?: string | null;
      readonly url?: string;
      readonly windowTitle?: string;
      readonly pageHasPasswordInput?: boolean;
    } = {},
  ): Promise<TeachTaskScreenshotAnchor | undefined> {
    const stillActive = (): boolean =>
      context.expectedSessionId !== undefined
        ? this.#isActiveRecordingSession(context.expectedSessionId)
        : this.#recorder.getSnapshot().status === "recording";

    if (!stillActive()) {
      return undefined;
    }
    if (contents.isDestroyed() || typeof contents.capturePage !== "function") {
      return undefined;
    }
    const effectiveUrl = context.url ?? contents.getURL();
    const effectiveTitle = context.windowTitle ?? contents.getTitle?.();
    if (
      context.pageHasPasswordInput ||
      isSensitiveAuthPage({ url: effectiveUrl, windowTitle: effectiveTitle })
    ) {
      return undefined;
    }
    if (await this.#pageHasPasswordInput(contents)) {
      return undefined;
    }
    if (!stillActive() || contents.isDestroyed()) {
      return undefined;
    }
    const now = this.#now();
    if (now - this.#lastPreviewAnchorAtMs < PREVIEW_ANCHOR_MIN_GAP_MS) {
      return undefined;
    }
    this.#lastPreviewAnchorAtMs = now;
    try {
      const image = await contents.capturePage();
      if (!stillActive()) return undefined;
      if (!image || image.isEmpty?.()) return undefined;
      const size = image.getSize();
      if (size.width <= 0 || size.height <= 0) return undefined;
      const scaled =
        size.width > PREVIEW_ANCHOR_MAX_WIDTH
          ? image.resize({ width: PREVIEW_ANCHOR_MAX_WIDTH, quality: "good" })
          : image;
      const outSize = scaled.getSize();
      const jpeg = scaled.toJPEG(PREVIEW_ANCHOR_JPEG_QUALITY);
      return {
        dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
        width: outSize.width,
        height: outSize.height,
        capturedAtMs: now,
      };
    } catch {
      return undefined;
    }
  }

  async #recordPreviewNavigation(
    contents: PreviewWebContentsLike,
    url: string,
    title?: string,
  ): Promise<void> {
    const initial = this.#recorder.getSnapshot();
    if (initial.status !== "recording" || !initial.sessionId) {
      return;
    }
    const expectedSessionId = initial.sessionId;
    const safeUrl = scrubTeachTaskUrl(url);
    const maskReason = classifyFieldMaskReason({
      appName: "Isolated Browser",
      windowTitle: title,
      targetLabel: title || safeUrl || "Page",
    });
    const sensitiveAuthPage = shouldSuppressPreviewScreenshot(url, title);
    const anchor =
      maskReason || sensitiveAuthPage
        ? undefined
        : await this.#capturePreviewAnchor(contents, {
            expectedSessionId,
            url,
            windowTitle: title,
          });
    if (!this.#isActiveRecordingSession(expectedSessionId)) {
      return;
    }
    this.#recorder.appendStep({
      kind: "navigate",
      source: "browser_dom",
      appName: "Isolated Browser",
      windowTitle: title,
      url,
      targetLabel: title || safeUrl || "Page",
      screenshotAnchor: anchor,
    });
  }

  async #recordPreviewDomEvent(
    contents: PreviewWebContentsLike,
    event: NonNullable<ReturnType<typeof parseBrowserDomHookMessage>>,
  ): Promise<void> {
    const initial = this.#recorder.getSnapshot();
    if (initial.status !== "recording" || !initial.sessionId) {
      return;
    }
    const expectedSessionId = initial.sessionId;
    const maskReason = classifyFieldMaskReason({
      appName: "Isolated Browser",
      windowTitle: event.windowTitle,
      targetLabel: event.targetLabel,
      targetRole: event.targetRole,
      targetSelectorHint: event.targetSelectorHint,
      fieldName: event.fieldName,
      fieldId: event.fieldId,
      placeholder: event.placeholder,
      inputType: event.inputType,
      autocomplete: event.autocomplete,
      rawValue: event.value,
      preMasked: event.preMasked,
    });
    const sensitiveAuthPage = isSensitiveAuthPage({
      url: event.url ?? contents.getURL(),
      windowTitle: event.windowTitle ?? contents.getTitle?.(),
    });

    const anchor =
      maskReason ||
      event.kind === "input" ||
      event.pageHasPasswordInput ||
      sensitiveAuthPage
        ? undefined
        : await this.#capturePreviewAnchor(contents, {
            expectedSessionId,
            url: event.url,
            windowTitle: event.windowTitle,
            pageHasPasswordInput: event.pageHasPasswordInput,
          });
    if (!this.#isActiveRecordingSession(expectedSessionId)) {
      return;
    }

    this.#recorder.appendStep({
      kind: event.kind,
      source: "browser_dom",
      appName: "Isolated Browser",
      windowTitle: event.windowTitle,
      url: event.url,
      targetLabel: event.targetLabel,
      targetRole: event.targetRole,
      targetSelectorHint: event.targetSelectorHint,
      fieldName: event.fieldName,
      fieldId: event.fieldId,
      placeholder: event.placeholder,
      inputType: event.inputType,
      autocomplete: event.autocomplete,
      rawValue: event.value,
      preMasked: event.preMasked,
      screenshotAnchor: anchor,
    });
  }
}
