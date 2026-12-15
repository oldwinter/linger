import { defineMessages } from "@/i18n/messages";

export const teachTaskMessages = defineMessages("teachTask", {
  modalTitle: "Show Assistant How",
  modalDescription:
    "Do the task once at your own pace. Your assistant turns it into a clear, testable Skill you can schedule later.",
  stageRecord: "1. Show Once",
  stageDraft: "2. Review Guide",
  stageVerify: "3. Safe Test & Automate",

  // Privacy & limits banner
  privacyBannerTitle: "Privacy shield active",
  privacyBannerDetail:
    "Passwords, verification codes, and secrets are automatically replaced with {placeholder}. Microphone stays off by default. Up to 10 minutes per recording.",
  micOffBadge: "Mic off",
  maxTenMinBadge: "10 min max",
  maskedCountBadge: "{count} sensitive input(s) hidden",
  maxDurationReached:
    "Reached the 10-minute recording limit and finished automatically.",

  // Recording controls
  captureModeLabel: "Where to demonstrate",
  captureModeBrowser: "Isolated Browser",
  captureModeDesktop: "Desktop & Browser",
  startRecording: "Start Recording",
  pauseRecording: "Pause",
  resumeRecording: "Resume",
  stopAndGenerate: "Finish & Draft Guide",
  discardRecording: "Start Over",
  recordingStatusIdle: "Ready to record",
  recordingStatusLive: "Recording your steps",
  recordingStatusPaused: "Paused",
  recordingStatusStopped: "Recording complete",
  desktopBridgeConnected:
    "Connected to Desktop accessibility pickup and isolated browser view.",
  webSandboxHint:
    "Demonstrate directly in the practice browser below or log key clicks and pages.",
  pickDesktopElementButton: "Capture Desktop Step",
  desktopElementCapturedHint:
    "Recorded a desktop step using Point & Chat accessibility pickup.",

  // Built-in isolated browser demonstration workspace
  sandboxTitle: "Isolated Demonstration Browser",
  sandboxAddressPlaceholder:
    "Enter a task page address, e.g. https://app.example.com/reports",
  sandboxGoButton: "Open Page",
  sandboxPresetExpense: "Expense Report Demo",
  sandboxPresetSupport: "Customer Reply Demo",
  sandboxPresetOrder: "Order Check Demo",
  sandboxDemoNotice:
    "Try clicking buttons, entering sample fields, or typing into the password / verification code boxes to verify automatic privacy masking.",
  sandboxFormHeading: "Sample Workspace Form",
  sandboxAccountLabel: "Account or Workspace",
  sandboxAccountPlaceholder: "ops-team@example.com",
  sandboxPasswordLabel: "Account Password",
  sandboxPasswordPlaceholder: "Automatically hidden while recording",
  sandboxOtpLabel: "Verification Code (OTP)",
  sandboxOtpPlaceholder: "6-digit code (automatically hidden)",
  sandboxFilterLabel: "Report Range",
  sandboxFilterOptionToday: "Today",
  sandboxFilterOptionWeek: "This Week",
  sandboxFilterOptionMonth: "This Month",
  sandboxNoteLabel: "Notes or Recipient",
  sandboxNotePlaceholder: "Weekly summary for finance",
  sandboxExportButton: "Export Summary",
  sandboxSubmitButton: "Submit & Notify Team",
  sandboxQuickStepTitle: "Add a step manually (optional)",
  sandboxQuickStepPlaceholder: "Example: Click Export CSV on the top right",
  sandboxQuickStepAdd: "Add Step",

  // Live recorded action feed
  recordedFeedTitle: "Recorded Steps ({count})",
  recordedFeedEmpty:
    "Click Start Recording, then walk through the task once. Every click, page change, and masked credential step appears here.",
  stepKindNavigate: "Opened page",
  stepKindClick: "Clicked",
  stepKindInput: "Entered value",
  stepKindSelect: "Selected option",
  stepKindSubmit: "Submitted form",
  stepKindShortcut: "Used shortcut",
  stepKindCheckpoint: "Marked checkpoint",
  stepMaskedTag: "Privacy masked",
  stepAnchorTag: "Visual anchor",
  stepRiskOutbound: "External send",
  stepRiskSubmit: "Form submit",
  stepRiskPayment: "Payment",
  stepRiskDestructive: "Destructive",

  // Draft card (6 sections)
  draftTitleLabel: "Skill Name",
  draftSummaryLabel: "What this Skill does",
  draftTargetAgentLabel: "Save for Assistant",
  draftPolishWithAssistant: "Polish with Assistant",
  draftPolishing: "Assistant is refining...",
  draftPolishedToast: "Draft refined by your assistant.",
  draftPolishFallbackNotice:
    "Your assistant is currently unavailable; keeping your structured local draft.",
  draftPreviewToggle: "View Full Skill Document",
  draftHidePreviewToggle: "Hide Full Skill Document",
  draftSaveSkillButton: "Save as Personal Skill",
  draftSavingSkill: "Saving Skill...",
  draftSavedSkillBadge: "Saved as /{slug} (v{version})",
  draftVaultMirrorSynced: "Mirrored to Agent Vault",
  draftVaultMirrorPending: "Queued for Agent Vault sync",
  draftSavedToast: "Saved personal Skill and mirrored to Agent Vault.",
  draftSaveErrorFallback: "Could not save Skill right now. Please try again.",
  draftNoAgentError: "Choose an assistant before saving this Skill.",

  section1Title: "1. When to Use & Preconditions",
  section1Placeholder:
    "Describe when this workflow applies and what must be ready first.",
  section2Title: "2. Required Accounts & Materials",
  section2Hint:
    "Secrets never leave your device. Credentials always stay as placeholders.",
  section2Empty: "No sign-in or special materials detected yet.",
  section2AddAccount: "Add Material or Credential Placeholder",
  section2DefaultAccountLabel: "Website Account",
  section2DefaultAccountNote:
    "Provided at run time from your local vault or by asking you directly.",
  section3Title: "3. Step-by-Step Playbook",
  section3Hint:
    "Click any step to refine its wording, reorder, add, or remove it.",
  section3AddStep: "Add Step",
  section3MoveUp: "Move step up",
  section3MoveDown: "Move step down",
  section3DeleteStep: "Remove step",
  section3StepTitlePlaceholder: "Step summary",
  section3StepDetailPlaceholder: "Details or target element",
  section4Title: "4. Success Checks",
  section4Hint: "How the assistant confirms the job actually succeeded.",
  section4AddItem: "Add Check",
  section4Placeholder: "Example: Confirmation banner appears and file is saved",
  section5Title: "5. Recovery & Page-Change Fallbacks",
  section5Hint:
    "What to do if a button moves, a session expires, or a page fails to load.",
  section5AddItem: "Add Fallback",
  section5Placeholder:
    "Example: Pause and ask me if sign-in expired or layout changed",
  section6Title: "6. Mandatory Approval Redlines",
  section6Hint:
    "Your assistant must pause and ask your confirmation before any checked action.",
  redlineExternalSend: "Before sending external messages, emails, or posts",
  redlineFormSubmit: "Before formally submitting forms or publishing changes",
  redlinePayment: "Before any payment, checkout, transfer, or billing action",
  redlineDestructive:
    "Before deleting, revoking, or permanently removing records",
  redlineCustomPlaceholder:
    "Add another action that always needs your approval",
  redlineCustomAdd: "Add Rule",
  removeItemAria: "Remove item",

  // Default synthesized draft copy (used in active UI language!)
  defaultSkillTitle: "Guided Workflow",
  defaultSkillTitleWithHost: "{host} Workflow",
  defaultSkillSummary:
    "Repeatable workflow learned from a local demonstration with privacy protection and approval guardrails.",
  defaultScenarioWithUrl:
    "Use when repeating the demonstrated workflow starting at {url}. Confirm you are signed in or ready to supply masked credentials on request.",
  defaultScenarioGeneric:
    "Use when repeating this demonstrated workflow on this computer. Confirm the target app or page is reachable before starting.",
  defaultStepNavigateTitle: "Open {target}",
  defaultStepNavigateDetail:
    "Go to {url} and wait until the page finishes loading.",
  defaultStepClickTitle: "Click {target}",
  defaultStepClickDetail: "Find and activate {target} in {app}.",
  defaultStepMaskedInputTitle: "Fill protected field {target}",
  defaultStepMaskedInputDetail:
    "Enter the required credential or verification code into {target} using {placeholder} (never store plaintext).",
  defaultStepInputTitle: "Enter value in {target}",
  defaultStepInputDetail:
    "Fill {target} with the needed value (example: {value}).",
  defaultStepInputDetailNoValue:
    "Fill {target} with the required value for this run.",
  defaultStepSelectTitle: "Choose option in {target}",
  defaultStepSelectDetail: "Select {value} in {target}.",
  defaultStepSubmitTitle: "Review and submit {target}",
  defaultStepSubmitDetail:
    "Double-check entered fields and ask for user confirmation before final submission.",
  defaultStepGenericTitle: "Complete step: {target}",
  defaultStepGenericDetail:
    "Perform the demonstrated action on {target} in {app}.",
  defaultSuccessCriterion1:
    "Every recorded step finishes cleanly with no unexpected error banner.",
  defaultSuccessCriterion2:
    "The final confirmation state or output matches what you demonstrated.",
  defaultFallback1:
    "If the page asks to sign in again or requests a verification code, pause immediately and ask the user.",
  defaultFallback2:
    "If a button or layout changed and the target cannot be matched reliably, stop and report the difference instead of guessing.",
  defaultAccountCredentialLabel: "Protected Sign-In / Verification ({target})",
  defaultAccountCredentialNote:
    "Always request via local secure vault or live user prompt; never save plaintext.",
  defaultAccountAppLabel: "{app} Session",
  defaultAccountAppNote:
    "Keep the target session available or confirm access before running.",

  // Markdown section headings for SKILL.md
  mdHeadingScenario: "1. Scenario & Preconditions",
  mdHeadingAccounts: "2. Required Accounts & Materials",
  mdHeadingSteps: "3. Step-by-Step Playbook",
  mdHeadingSuccess: "4. Success Criteria",
  mdHeadingFallback: "5. Fallbacks When Pages Change or Fail",
  mdHeadingRedlines: "6. Approval Redlines (Must Ask User First)",
  mdFooterNote:
    "Created locally via Show Assistant How. Sensitive inputs are strictly masked with {placeholder}.",

  // Stage 3: Dry-run & Automation promotion
  verifyHeading: "Test with a Safe Sample Before Automating",
  verifySubtitle:
    "Run a real preview using harmless sample data. We recommend 1 to 2 passing test runs before scheduling automatic execution.",
  verifySampleLabel: "Safe Sample Input (optional)",
  verifySamplePlaceholder:
    "Example: Test with sample order #DEMO-001 (no real sending or payment)",
  verifySampleSecretWarning:
    "Detected secret-looking text in your sample input; it will be masked before previewing.",
  verifyRunButton: "Try Once with Safe Sample",
  verifyRunningButton: "Running Safe Preview...",
  verifyPassCountBadge: "{count} verified safe run(s)",
  verifyReadyBadge: "Ready to automate",
  verifyRecommendMoreHint:
    "Tip: Passing 1 to 2 safe test runs helps confirm every step and redline works smoothly.",
  verifyHistoryTitle: "Recent Safe Test Runs",
  verifyHistoryEmpty: "No safe test runs recorded yet.",
  verifyStatusPassed: "Passed",
  verifyStatusNeedsReview: "Needs review",
  verifyStatusFailed: "Failed",
  verifyModeLive: "Assistant live preview",
  verifyModeLocal: "Local safety preview",
  verifyPromoteButton: "Turn into Scheduled / Event Automation",
  verifyPromotingButton: "Opening Automations...",
  verifyPromoteConfirmUnverified:
    "You have not completed a safe sample test yet. Continue to Automations anyway?",
  verifyBackToDraft: "Edit Guide",
  verifyContinueToTest: "Next: Safe Test & Automate",

  // Automation prefill notice on /automations
  automationPrefillBanner:
    "Pre-filled from your guided Skill ({title}, {passes} verified safe test run(s)). Choose a schedule or event trigger to activate.",
  automationPrefillInstructionIntro:
    "Run the saved Skill /{slug} ({title}). Follow its verified playbook and pause for confirmation before any approval redline.",
  automationPrefillRedlinesLine: "Mandatory approval redlines: {redlines}.",
  automationPrefillOpenWebhooks: "Need a Webhook event trigger instead?",
});
