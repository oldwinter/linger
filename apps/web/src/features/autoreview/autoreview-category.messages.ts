import { defineMessages } from "@/i18n/messages";

/**
 * Human-readable localized labels for Auto-review graduated autonomy and
 * dry-run action categories.
 */
export const autoreviewCategoryMessages = defineMessages(
  "autoreviewCategories",
  {
    // Surface prefixes
    surfaceShell: "Shell",
    surfaceBrowser: "Browser",
    surfaceFileEdit: "File edit",
    surfaceConnectedApp: "Connected app",
    surfaceAutomation: "Automation",
    surfaceSubtask: "Subtask",
    surfaceWeb: "Web",
    surfaceComputer: "Computer",
    surfaceTool: "Tool",

    // Structured templates
    categoryWithDetail: "{surface}: {detail}",
    shellCommandTarget: "Shell command: {command}",
    connectedAppDetail: "Connected app ({app}): {action}",
    unknownCategory: "Action category",

    // Shell categories
    shellWorkspaceCommand: "Shell: Workspace command",
    shellArbitraryCommand: "Shell: Arbitrary command",
    shellCompoundCommand: "Shell: Compound command",
    shellCodeExecution: "Shell: Code execution",
    shellPipeToShell: "Shell: Pipe to shell",
    shellRead: "Shell: Read-only command",
    shellGitStatus: "Shell: Git status",
    shellGitBranchProtected: "Shell: Protected Git branch",
    shellGitBranchDelete: "Shell: Delete Git branch",
    shellGitPushDeleteBranch: "Shell: Delete remote Git branch",
    shellOrcaWorktreeRm: "Shell: Remove worktree",
    shellGhPrMerge: "Shell: Pull request merge",
    shellSensitivePathAccess: "Shell: Sensitive path access",
    shellDestructiveDelete: "Shell: File & data deletion",
    shellOutboundSend: "Shell: Outbound message",
    shellPaymentSpend: "Shell: Payment or purchase",
    shellSecurityPolicyMutation: "Shell: Security policy change",

    // Browser categories
    browserDocsRead: "Browser: Read docs",
    browserInspect: "Browser: Inspect page",
    browserNavigate: "Browser: Navigate",
    browserInteract: "Browser: Interact",
    browserFormInput: "Browser: Form input",
    browserEvaluate: "Browser: Run script",
    browserScriptOrUpload: "Browser: Script or upload",
    browserOutboundSubmit: "Browser: Outbound submit",
    browserDestructiveClick: "Browser: Destructive action",
    browserPaymentSubmit: "Browser: Payment checkout",
    browserSecurityChange: "Browser: Security settings",

    // File edit categories
    fileEditWorkspace: "File edit: Workspace files",
    fileEditDelete: "File edit: Delete files",
    fileEditSensitivePath: "File edit: Sensitive path",
    fileEditUnknown: "File edit: Unclassified path",

    // Connected app categories & actions
    connectedAppRead: "Connected app: Read",
    connectedAppWorkspaceWrite: "Connected app: Workspace write",
    connectedAppCliReview: "Connected app: CLI review",
    connectedAppDestructiveDelete: "Connected app: Delete data",
    connectedAppOutboundSend: "Connected app: Outbound send",
    connectedAppPaymentSpend: "Connected app: Payment",
    connectedAppSecurityPolicyMutation: "Connected app: Security policy",
    connectedAppActionRead: "Read",
    connectedAppActionWorkspaceWrite: "Workspace write",
    connectedAppActionServerGated: "Server gated",
    connectedAppActionStrictConfirm: "Strict confirmation",
    connectedAppActionDestructiveDelete: "Delete data",
    connectedAppActionOutboundSend: "Outbound send",
    connectedAppActionPaymentSpend: "Payment",
    connectedAppActionSecurityPolicyMutation: "Security policy",

    // Automation, subtask, web & computer categories
    automationMutation: "Automation: Update",
    automationDelete: "Automation: Delete",
    automationSecurityPolicy: "Automation: Security policy",
    subtaskDispatch: "Subtask: Dispatch",
    webFetch: "Web: Fetch page",
    computerOutboundSend: "Computer: Outbound send",
    computerDestructiveDelete: "Computer: Delete data",
    computerPaymentSpend: "Computer: Payment",
  },
);
