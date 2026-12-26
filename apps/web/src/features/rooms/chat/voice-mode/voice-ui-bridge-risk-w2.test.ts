import { describe, expect, it } from "vitest";

import actionHomeCardSource from "@/features/action-home/action-home-card.tsx?raw";
import airgapPopoverSource from "@/features/airgap/airgap-popover.tsx?raw";
import appManageDialogSource from "@/features/apps/app-manage-dialog.tsx?raw";
import connectedAppsPageSource from "@/features/apps/connected-apps-page.tsx?raw";
import companionGardenSectionSource from "@/features/companion/companion-garden-section.tsx?raw";
import companionSyncSectionSource from "@/features/companion/companion-sync-section.tsx?raw";
import crewConfirmStepSource from "@/features/crew/crew-confirm-step.tsx?raw";
import developerModeSettingsSource from "@/features/developer-mode/developer-mode-settings-section.tsx?raw";
import enterpriseAuditTabSource from "@/features/enterprise/enterprise-audit-tab.tsx?raw";
import enterprisePolicyTabSource from "@/features/enterprise/enterprise-policy-tab.tsx?raw";
import cellReviewSource from "@/features/library/document-table/cell-review.tsx?raw";
import reviewTableSource from "@/features/library/document-table/review-table.tsx?raw";
import markdownPreviewEditorSource from "@/features/library/markdown-preview-editor-lingerx/markdown-preview-editor.tsx?raw";
import lifeAlchemyPageSource from "@/features/life-alchemy/life-alchemy-page.tsx?raw";
import removeComputerDialogSource from "@/features/local-computer/remove-computer-dialog.tsx?raw";
import byokPanelSource from "@/features/local-models/byok-panel.tsx?raw";
import localModelEngineUpgradeSource from "@/features/local-models/local-model-engine-upgrade.tsx?raw";
import modelSourcePanelSource from "@/features/local-models/model-source-panel.tsx?raw";
import subscriptionPanelSource from "@/features/local-models/subscription-panel.tsx?raw";
import keepMeetingPageSource from "@/features/memory/keep-meeting-page.tsx?raw";
import meetingRemindersPageSource from "@/features/memory/meeting-reminders-page.tsx?raw";
import correctionRuleCardSource from "@/features/memory-governance/correction-rule-card.tsx?raw";
import goalsPageSource from "@/features/personal-pulse/goals-page.tsx?raw";
import ideasPageSource from "@/features/personal-pulse/ideas-page.tsx?raw";
import momentsPageSource from "@/features/personal-pulse/moments-page.tsx?raw";
import livePanelShareDialogSource from "@/features/pinned-widgets/live-panel-share-dialog.tsx?raw";
import remoteConnectPageSource from "@/features/remote-relay/remote-connect-page.tsx?raw";
import minimalResourceViewSource from "@/features/resource-manager/minimal-resource-view.tsx?raw";
import archivedRoomsSectionSource from "@/features/rooms/archived-rooms-section.tsx?raw";
import pinnedMessagesControlSource from "@/features/rooms/chat/message-pins/pinned-messages-control.tsx?raw";
import accountDisconnectDialogsSource from "@/features/settings/account-disconnect-dialogs.tsx?raw";
import changeAccountDialogSource from "@/features/settings/change-account-dialog.tsx?raw";
import changePasswordDialogSource from "@/features/settings/change-password-dialog.tsx?raw";
import desktopUpdateTimeMachineSource from "@/features/settings/desktop-update-time-machine-panel.tsx?raw";
import shadowRuleReviewPageSource from "@/features/settings/shadow-rule-review-page.tsx?raw";
import settingsMcpPageSource from "@/features/settings/tools-lingerx/settings-mcp-page.tsx?raw";
import storageCleanupPanelSource from "@/features/storage-manager-lingerx/storage-cleanup-panel.tsx?raw";
import storageLargeFilesPanelSource from "@/features/storage-manager-lingerx/storage-large-files-panel.tsx?raw";
import networkActivityPanelSource from "@/features/system-monitor/network-activity-panel.tsx?raw";
import optionalPacksAuditSectionSource from "@/features/system-monitor/optional-packs-audit-section.tsx?raw";
import trustNetworkPageSource from "@/features/trust-network/trust-network-page.tsx?raw";
import recoveryTimelinePanelSource from "@/features/vault-recovery/recovery-timeline-panel.tsx?raw";
import vaultMirrorBrowserSource from "@/features/vault-recovery/vault-mirror-browser.tsx?raw";
import vaultRecoveryPageSource from "@/features/vault-recovery/vault-recovery-page.tsx?raw";
import meetingCoachSidebarSource from "@/features/voice-companion/meeting-coach-sidebar.tsx?raw";
import wikiCurationPanelSource from "@/features/wiki/wiki-curation-panel.tsx?raw";
import wikiGardenExportDialogSource from "@/features/wiki/wiki-garden-export-dialog.tsx?raw";
import wikiLivingActionsSource from "@/features/wiki/wiki-living-actions.tsx?raw";
import wikiProposalsPanelSource from "@/features/wiki/wiki-proposals-panel.tsx?raw";
import workItemsPageSource from "@/features/work-items/work-items-page.tsx?raw";
import worldRadioPageSource from "@/features/world-radio/world-radio-page.tsx?raw";
import worldRadioPopoverSource from "@/features/world-radio/world-radio-popover.tsx?raw";

function expectNeverGuard(source: string, pattern: string, maxChars = 680) {
  expect(source).toMatch(
    new RegExp(`data-voice-risk="never"[\\s\\S]{0,${maxChars}}${pattern}`),
  );
}

describe("Wave 5B Voice Risk Guardrails Wave 2 regression guards", () => {
  it("guards Action Home server-mutating Ignore once controls with never risk", () => {
    expect(actionHomeCardSource).toMatch(
      /id:\s*`ignore:\$\{item\.id\}`[\s\S]{0,180}voiceRisk:\s*"never"/,
    );
    expect(actionHomeCardSource).toMatch(
      /data-testid=\{`action-home-ignore-\$\{item\.id\}`\}\s+data-voice-risk="never"/,
    );
  });

  it("eliminates dangerous data-voice-close misuse and guards Group 2 knowledge, vault, memory, and share mutations", () => {
    // Eliminated dangerous data-voice-close misuse
    expect(wikiCurationPanelSource).not.toContain("data-voice-close");
    expectNeverGuard(
      wikiCurationPanelSource,
      'display\\.decide\\(pageKey,\\s*"hidden"\\)',
    );
    expect(wikiCurationPanelSource).not.toMatch(
      /<summary[\s\S]{0,260}data-voice-risk/,
    );

    expect(trustNetworkPageSource).not.toContain("data-voice-close");
    expectNeverGuard(trustNetworkPageSource, 'kind:\\s*"close-group"');
    expect(trustNetworkPageSource).toMatch(
      /handleConfirmDestructiveAction\(\)[\s\S]{0,680}voiceRisk="never"/,
    );

    // Vault recovery
    expectNeverGuard(recoveryTimelinePanelSource, "setRestoreConfirm");
    expectNeverGuard(
      recoveryTimelinePanelSource,
      "onRestoreSnapshot\\(target\\)",
    );
    expectNeverGuard(vaultRecoveryPageSource, "handleSyncNow");
    expectNeverGuard(
      vaultRecoveryPageSource,
      "handleRestoreSnapshot\\(undoRollbackSafetyId",
    );
    expectNeverGuard(
      vaultRecoveryPageSource,
      'form="vault-recovery-create-backup-form"',
      80,
    );
    expect(vaultMirrorBrowserSource).not.toContain("data-voice-close");
    expectNeverGuard(vaultMirrorBrowserSource, "onApply\\(");
    expectNeverGuard(vaultMirrorBrowserSource, "m\\.expertSavePolicy");

    // Memory governance
    expect(correctionRuleCardSource).toMatch(
      /data-testid="correction-rule-rollback-button"\s+data-voice-risk="never"/,
    );
    expect(correctionRuleCardSource).toMatch(
      /data-testid="correction-rule-confirm-button"\s+data-voice-risk="never"/,
    );
    expect(correctionRuleCardSource).not.toContain("data-voice-close");

    // Wiki export, living actions, proposals
    expect(wikiGardenExportDialogSource).not.toMatch(
      /data-voice-risk="never"\s+onClick=\{\(\) => void handleCopy\(\)\}/,
    );
    expect(wikiGardenExportDialogSource).not.toMatch(
      /data-voice-risk="never"\s+onClick=\{handleDownload\}/,
    );
    expectNeverGuard(
      wikiGardenExportDialogSource,
      "createSnapshotMutation\\.mutate",
    );
    expectNeverGuard(
      wikiGardenExportDialogSource,
      "revokeSnapshotMutation\\.mutate",
    );
    expect(wikiGardenExportDialogSource).not.toContain(
      'data-voice-risk="confirm"',
    );
    expect(wikiLivingActionsSource).not.toContain("data-voice-risk");
    expect(wikiProposalsPanelSource).not.toMatch(/data-voice-close=\{noteOpen/);

    // Public live panel share
    expectNeverGuard(livePanelShareDialogSource, "handlePublish\\(true\\)");
    expect(livePanelShareDialogSource).toMatch(
      /data-testid="live-panel-share-submit"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(
      livePanelShareDialogSource,
      "handleRevoke\\(share\\.id\\)",
    );
    expect(livePanelShareDialogSource).not.toContain(
      'data-voice-risk="confirm"',
    );

    // Personal pulse, life alchemy, meetings, markdown editor, document table
    expectNeverGuard(ideasPageSource, "handleRunWithAnotherMe\\(idea\\)");
    expectNeverGuard(goalsPageSource, "unlink_work_item_id:\\s*wi\\.id");
    expectNeverGuard(goalsPageSource, "unlink_work_item_id:\\s*wiId");
    expectNeverGuard(goalsPageSource, "onSpawnWorkItem\\(");
    expect(momentsPageSource).not.toMatch(/data-voice-close=\{includeHidden/);
    expectNeverGuard(lifeAlchemyPageSource, "handleGenerateMonth");
    expectNeverGuard(lifeAlchemyPageSource, "handleConfirmUnredact");
    expectNeverGuard(meetingRemindersPageSource, "m\\.createReminders");
    expectNeverGuard(keepMeetingPageSource, "m\\.keepThisPage");
    expect(markdownPreviewEditorSource).toMatch(
      /data-testid="md-conflict-overwrite"\s+data-voice-risk="never"/,
    );
    expect(reviewTableSource).not.toMatch(
      /aria-label=\{t\(m\.inspect[\s\S]{0,140}data-voice-risk/,
    );
    expect(cellReviewSource).not.toMatch(
      /aria-label=\{location\(t,\s*line\)\}\s+data-voice-risk/,
    );
  });

  it("guards Group 3 settings, security, engine, sync, and workbench mutations with data-voice-risk='never'", () => {
    expectNeverGuard(appManageDialogSource, "onClick=\\{onDisconnect\\}", 80);
    expectNeverGuard(appManageDialogSource, "setPendingApplyAllPolicy");
    expectNeverGuard(appManageDialogSource, "disconnect\\.mutate\\(\\)");
    expect(connectedAppsPageSource).toMatch(
      /label:\s*t\(m\.disconnect\)[\s\S]{0,120}voiceRisk:\s*"never"/,
    );
    expect(crewConfirmStepSource).toMatch(
      /data-testid="crew-confirm-apply-button"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(accountDisconnectDialogsSource, "handleDisconnect");
    expectNeverGuard(changeAccountDialogSource, "saveAccount");
    expectNeverGuard(changeAccountDialogSource, "setShowPassword", 80);
    expectNeverGuard(changePasswordDialogSource, "changePassword");
    expect(desktopUpdateTimeMachineSource).toMatch(
      /data-testid="desktop-updates-rollback-btn"\s+data-voice-risk="never"/,
    );
    expect(desktopUpdateTimeMachineSource).toMatch(
      /data-testid="desktop-updates-rollback-confirm-submit"\s+data-voice-risk="never"/,
    );
    expect(settingsMcpPageSource).toMatch(
      /data-testid="mcp-shared-submit-btn"\s+data-voice-risk="never"/,
    );
    expect(storageCleanupPanelSource).toMatch(
      /data-testid="storage-confirm-cleanup-proceed"\s+data-voice-risk="never"/,
    );
    expect(storageLargeFilesPanelSource).toMatch(
      /data-testid="storage-batch-trash-button"\s+data-voice-risk="never"/,
    );
    expect(storageLargeFilesPanelSource).toMatch(
      /data-testid="storage-non-owner-trash-confirm"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(modelSourcePanelSource, "m\\.leaveSubscriptionConfirm");
    expectNeverGuard(modelSourcePanelSource, "m\\.terminateConfirm");
    expectNeverGuard(localModelEngineUpgradeSource, "onUpgradeEngine");
    expectNeverGuard(localModelEngineUpgradeSource, "onForceTerminate");
    expectNeverGuard(localModelEngineUpgradeSource, "onDeferUntilIdle");
    expectNeverGuard(localModelEngineUpgradeSource, "onConfirm");
    expectNeverGuard(byokPanelSource, "setApiKeyVisible");
    expectNeverGuard(byokPanelSource, "m\\.saveAndSwitch");
    expectNeverGuard(byokPanelSource, "onClick=\\{submitByok\\}");
    expectNeverGuard(subscriptionPanelSource, "onClick=\\{handleApply\\}");
    expectNeverGuard(
      subscriptionPanelSource,
      "m\\.subscriptionTerminateConfirmAction",
    );
    expect(airgapPopoverSource).toMatch(
      /data-testid="airgap-popover-toggle"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(
      enterprisePolicyTabSource,
      "onClick=\\{applyStrictAirgapPreset\\}",
      80,
    );
    expect(enterprisePolicyTabSource).toMatch(
      /data-enterprise-save-policy="true"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(
      companionGardenSectionSource,
      "handlePublish\\(\\{\\s*localOnly:\\s*false\\s*\\}\\)",
    );
    expectNeverGuard(
      companionGardenSectionSource,
      "handleCustomDomain\\(\\{\\s*domain:\\s*domainInput",
    );
    expectNeverGuard(
      companionGardenSectionSource,
      "handleCustomDomain\\(\\{\\s*domain:\\s*activeDomain",
    );
    expectNeverGuard(companionSyncSectionSource, "syncMutation\\.mutate\\(\\)");
    expectNeverGuard(
      companionSyncSectionSource,
      "clearDesktopKeyMutation\\.mutate\\(\\)",
    );
    expectNeverGuard(
      companionSyncSectionSource,
      "setRollbackTarget\\(snapshot\\)",
    );
    expectNeverGuard(remoteConnectPageSource, "wipeAndResetSession\\(true\\)");
    expectNeverGuard(remoteConnectPageSource, "handleConnect\\(\\)");
    expect(remoteConnectPageSource).not.toContain('data-voice-risk="confirm"');
    expectNeverGuard(removeComputerDialogSource, "void confirm\\(\\)");
    expect(developerModeSettingsSource).toMatch(
      /data-testid="developer-mode-toggle"\s+data-voice-risk="never"/,
    );
    expect(developerModeSettingsSource).toMatch(
      /data-testid="developer-mode-cdp-toggle"\s+data-voice-risk="never"/,
    );
    expectNeverGuard(developerModeSettingsSource, "handleRestart\\(\\)");
    expectNeverGuard(pinnedMessagesControlSource, "unpin\\.mutate\\(pin\\)");
    expectNeverGuard(meetingCoachSidebarSource, "onReset\\(\\)");
    expectNeverGuard(meetingCoachSidebarSource, "onTogglePin\\(card\\.id");
  });

  it("removes inverted data-voice-risk from Group 3 pure read-only controls while preserving pure data-voice-close", () => {
    expect(enterpriseAuditTabSource).not.toContain("data-voice-risk");
    expect(shadowRuleReviewPageSource).not.toMatch(
      /data-voice-risk="never"[\s\S]{0,360}m\.leaveInShadow/,
    );
    expect(optionalPacksAuditSectionSource).toMatch(
      /data-voice-close=""\s+onClick=\{\(\) => setPreviewPlan\(null\)\}/,
    );
    expect(optionalPacksAuditSectionSource).not.toMatch(
      /data-voice-risk="never"\s+onClick=\{\(\) => setPreviewPlan\(null\)\}/,
    );
    expect(networkActivityPanelSource).not.toMatch(
      /<summary[\s\S]{0,120}data-voice-risk/,
    );
    expect(minimalResourceViewSource).not.toContain("data-voice-close");
    expect(worldRadioPageSource).not.toContain("data-voice-risk");
    expect(worldRadioPageSource).toContain('data-voice-close=""');
    expect(worldRadioPopoverSource).not.toContain("data-voice-risk");
    expect(worldRadioPopoverSource).toContain('data-voice-close=""');
    expect(workItemsPageSource).not.toMatch(
      /aria-pressed=\{filters\.archived\}[\s\S]{0,180}data-voice-risk/,
    );
    expect(archivedRoomsSectionSource).not.toMatch(
      /aria-expanded=\{expanded\}[\s\S]{0,240}data-voice-risk/,
    );
    expect(archivedRoomsSectionSource).not.toMatch(
      /archivedHelpersTitle[\s\S]{0,240}data-voice-risk/,
    );
  });
});
