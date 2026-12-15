export const TEACH_TASK_MAX_DURATION_MS = 10 * 60 * 1000;
export const TEACH_TASK_MAX_STEPS = 200;
export const TEACH_TASK_MASK_PLACEHOLDER = "{{vault_or_user_input}}";
export const TEACH_TASK_RECOMMENDED_MIN_PASSES = 1;
export const TEACH_TASK_RECOMMENDED_IDEAL_PASSES = 2;

export type TeachTaskEntrySource =
  | "composer_menu"
  | "composer_slash"
  | "automations"
  | "isolated_browser";

export type TeachTaskStudioStage = "record" | "draft" | "verify";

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

export interface TeachTaskDraftStep {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly kind: TeachTaskStepKind;
  readonly targetLabel: string;
  readonly url?: string;
  readonly inputPlaceholder?: string;
  readonly masked: boolean;
  readonly screenshotAnchor?: TeachTaskScreenshotAnchor;
  readonly riskFlags: readonly TeachTaskRiskFlag[];
}

export interface TeachTaskRequiredAccountItem {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
  readonly note: string;
}

export interface TeachTaskApprovalRedlines {
  readonly confirmExternalSend: boolean;
  readonly confirmFormSubmit: boolean;
  readonly confirmPayment: boolean;
  readonly confirmDestructive: boolean;
  readonly customRules: readonly string[];
}

export interface TeachTaskDryRunRecord {
  readonly id: string;
  readonly runAtIso: string;
  readonly sampleInput: string;
  readonly mode: "assistant_live" | "local_preview";
  readonly status: "passed" | "needs_review" | "failed";
  readonly summary: string;
  readonly assistantReply?: string;
  readonly checkedSteps: number;
  readonly maskedInputsProtected: number;
  readonly guardedRedlines: number;
  readonly sideChatId?: string;
  readonly roomId?: string;
}

export interface TeachTaskSavedSkillInfo {
  readonly skillId: string;
  readonly skillSlug: string;
  readonly manifestVersion: string;
  readonly agentActorId: string;
  readonly savedAtIso: string;
  readonly vaultMirrorSynced: boolean;
  readonly vaultMirrorRelativePath?: string;
}

export interface TeachTaskSkillDraft {
  readonly id: string;
  readonly title: string;
  readonly slug: string;
  readonly summary: string;
  readonly targetAgentActorId: string;
  readonly versionMinor: number;
  readonly updatedAtIso: string;
  // Section 1: Scenario & preconditions
  readonly scenarioAndTriggers: string;
  // Section 2: Required accounts / inputs (credential placeholders only)
  readonly requiredAccounts: readonly TeachTaskRequiredAccountItem[];
  // Section 3: Editable step-by-step workflow
  readonly steps: readonly TeachTaskDraftStep[];
  // Section 4: Success criteria
  readonly successCriteria: readonly string[];
  // Section 5: Fallbacks on page or error changes
  readonly fallbackHandling: readonly string[];
  // Section 6: Mandatory approval redlines
  readonly approvalRedlines: TeachTaskApprovalRedlines;
  readonly dryRuns: readonly TeachTaskDryRunRecord[];
  readonly passedDryRunCount: number;
  readonly savedSkill?: TeachTaskSavedSkillInfo;
}

export interface TeachTaskOpenRequest {
  readonly entry: TeachTaskEntrySource;
  readonly initialUrl?: string;
  readonly previewViewId?: string;
  readonly roomId?: string;
  readonly targetAgentActorId?: string;
  readonly resumeDraftId?: string;
}

export interface TeachTaskAutomationPrefill {
  readonly draftId: string;
  readonly skillTitle: string;
  readonly skillSlug: string;
  readonly skillId?: string;
  readonly targetAgentActorId?: string;
  readonly preferredRoomId?: string;
  readonly instruction: string;
  readonly recommendedMode: "recurring" | "once_wait";
  readonly passedDryRunCount: number;
  readonly approvalSummary: string;
  readonly createdAtMs: number;
}
