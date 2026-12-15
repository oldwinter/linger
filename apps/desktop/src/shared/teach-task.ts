export const TEACH_TASK_MAX_DURATION_MS = 10 * 60 * 1000;
export const TEACH_TASK_MAX_STEPS = 200;
export const TEACH_TASK_MAX_SCREENSHOT_ANCHORS = 12;
export const TEACH_TASK_MASK_PLACEHOLDER = "{{vault_or_user_input}}";

export type TeachTaskRecorderStatus =
  | "idle"
  | "recording"
  | "paused"
  | "stopped";

export type TeachTaskCaptureMode = "isolated_browser" | "native_ax" | "hybrid";

export type TeachTaskStepKind =
  | "navigate"
  | "click"
  | "input"
  | "select"
  | "submit"
  | "shortcut"
  | "checkpoint";

export type TeachTaskStepSource = "browser_dom" | "native_ax" | "manual";

export type TeachTaskInputKind =
  | "text"
  | "secret_masked"
  | "otp_masked"
  | "search"
  | "select"
  | "checkbox"
  | "date"
  | "file";

export type TeachTaskMaskReason =
  | "password_field"
  | "verification_code"
  | "secret_pattern"
  | "sensitive_app"
  | "secure_ax_role";

export type TeachTaskRiskFlag =
  | "outbound_send"
  | "form_submit"
  | "payment"
  | "destructive"
  | "credential_use";

export interface TeachTaskScreenshotAnchor {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
  readonly capturedAtMs: number;
}

export interface TeachTaskRecordedStep {
  readonly id: string;
  readonly sequence: number;
  readonly kind: TeachTaskStepKind;
  readonly source: TeachTaskStepSource;
  readonly timestampMs: number;
  readonly elapsedMs: number;
  readonly appName: string;
  readonly bundleId?: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly inputKind?: TeachTaskInputKind;
  readonly valueSummary?: string;
  readonly masked: boolean;
  readonly maskReason?: TeachTaskMaskReason;
  readonly screenshotAnchor?: TeachTaskScreenshotAnchor;
  readonly riskFlags: readonly TeachTaskRiskFlag[];
}

export interface TeachTaskSessionSnapshot {
  readonly sessionId: string | null;
  readonly status: TeachTaskRecorderStatus;
  readonly mode: TeachTaskCaptureMode;
  readonly recordMicrophone: false;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly attachedPreviewId: string | null;
  readonly attachedUrl: string | null;
  readonly maskedFieldCount: number;
  readonly stopReason?: "user" | "max_duration" | "error";
  readonly steps: readonly TeachTaskRecordedStep[];
}

export interface TeachTaskStartOptions {
  readonly mode?: TeachTaskCaptureMode;
  readonly previewId?: string;
  readonly initialUrl?: string;
}

export interface TeachTaskManualStepInput {
  readonly kind: TeachTaskStepKind;
  readonly appName?: string;
  readonly windowTitle?: string;
  readonly url?: string;
  readonly targetLabel: string;
  readonly targetRole?: string;
  readonly targetSelectorHint?: string;
  readonly inputType?: string;
  readonly inputKind?: TeachTaskInputKind;
  readonly value?: string;
  readonly isSecure?: boolean;
}

export interface TeachTaskNativePointInput {
  readonly x: number;
  readonly y: number;
  readonly kind?: "click" | "checkpoint";
}

export interface TeachTaskActionResult {
  readonly ok: boolean;
  readonly snapshot: TeachTaskSessionSnapshot;
  readonly error?: string;
}

export const TEACH_TASK_IPC = {
  getState: "teach-task:get-state",
  startSession: "teach-task:start-session",
  pauseSession: "teach-task:pause-session",
  resumeSession: "teach-task:resume-session",
  stopSession: "teach-task:stop-session",
  discardSession: "teach-task:discard-session",
  attachPreviewView: "teach-task:attach-preview-view",
  captureNativePoint: "teach-task:capture-native-point",
  recordManualStep: "teach-task:record-manual-step",
  stateEvent: "teach-task:state",
} as const;

export interface DesktopTeachTaskApi {
  getState(): Promise<TeachTaskSessionSnapshot>;
  startSession(options?: TeachTaskStartOptions): Promise<TeachTaskActionResult>;
  pauseSession(): Promise<TeachTaskActionResult>;
  resumeSession(): Promise<TeachTaskActionResult>;
  stopSession(): Promise<TeachTaskActionResult>;
  discardSession(): Promise<TeachTaskActionResult>;
  attachPreviewView(previewId: string | null): Promise<TeachTaskActionResult>;
  captureNativePoint(
    point: TeachTaskNativePointInput,
  ): Promise<TeachTaskActionResult>;
  recordManualStep(
    step: TeachTaskManualStepInput,
  ): Promise<TeachTaskActionResult>;
  onState(callback: (snapshot: TeachTaskSessionSnapshot) => void): () => void;
}
