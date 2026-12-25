import { describe, expect, it } from "vitest";

import localCredentialVaultSectionSource from "@/features/credential-vault/local-credential-vault-section.tsx?raw";
import organizerDialogSource from "@/features/file-organizer/organizer-dialog.tsx?raw";
import deepLinkAskBannerSource from "@/features/local-vaults/deep-link-ask-banner.tsx?raw";
import agentLookAroundSectionSource from "@/features/look-around/agent-look-around-section.tsx?raw";
import profileReviewCardsPageSource from "@/features/review-cards/profile-review-cards-page.tsx?raw";
import decisionBrowserConnectionViewSource from "@/features/rooms/cards/decision-browser-connection-view.tsx?raw";
import decisionSecureFormViewSource from "@/features/rooms/cards/decision-secure-form-view.tsx?raw";
import agentMemoryPanelSource from "@/features/rooms/members/agent-memory-panel.tsx?raw";
import desktopMobileCompanionSectionSource from "@/features/settings/desktop-mobile-companion-section.tsx?raw";
import toolComputerUsePanelSource from "@/features/settings/tools-lingerx/panels/tool-computer-use-panel.tsx?raw";
import toolDshExtensionsPanelSource from "@/features/settings/tools-lingerx/panels/tool-dsh-extensions-panel.tsx?raw";
import localSkillsPanelSource from "@/features/skills/local-skills-panel.tsx?raw";
import skillUploadDialogSource from "@/features/skills/skill-upload-dialog.tsx?raw";
import teachTaskDraftEditorSource from "@/features/teach-task/teach-task-draft-editor.tsx?raw";
import webhooksManagementSectionSource from "@/features/webhooks/webhooks-management-section.tsx?raw";

function expectNeverGuard(source: string, pattern: string, maxChars = 680) {
  expect(source).toMatch(
    new RegExp(`data-voice-risk="never"[\\s\\S]{0,${maxChars}}${pattern}`),
  );
}

describe("Wave 7B Voice Risk Guardrails Wave 3 regression guards", () => {
  it("guards all 12 Group 2 unlocked high-risk components with data-voice-risk='never' and preserves pure cancel/close", () => {
    // 1. Agent Look Around section
    expect(agentLookAroundSectionSource).not.toContain("data-voice-close");
    expectNeverGuard(
      agentLookAroundSectionSource,
      "onClick=\\{handleTriggerRun\\}",
    );
    expectNeverGuard(
      agentLookAroundSectionSource,
      "updateConfigMutation\\.mutate",
    );
    expectNeverGuard(agentLookAroundSectionSource, "m\\.saveSettings");
    expectNeverGuard(
      agentLookAroundSectionSource,
      "handlePromoteSuggestion\\(item\\.id\\)",
    );
    expectNeverGuard(
      agentLookAroundSectionSource,
      "handleSnoozeSuggestion\\(item\\.id\\)",
    );
    expectNeverGuard(agentLookAroundSectionSource, "queueDismiss\\(item\\)");

    // 2. Profile Review Cards page (+ tabular-nums counter coordination)
    expect(profileReviewCardsPageSource).not.toContain("data-voice-close");
    expectNeverGuard(profileReviewCardsPageSource, "onSave\\(\\{");
    expectNeverGuard(
      profileReviewCardsPageSource,
      "onClick=\\{onTogglePause\\}",
      120,
    );
    expectNeverGuard(profileReviewCardsPageSource, "onClick=\\{onHide\\}", 120);
    expect(profileReviewCardsPageSource).toContain(
      '<span className="tabular-nums">{formatDue(card, t)}</span>',
    );
    expect(profileReviewCardsPageSource).toMatch(
      /rounded-lg px-3 py-2 text-sm tabular-nums/,
    );

    // 3. Teach Task draft editor
    expect(teachTaskDraftEditorSource).not.toContain("data-voice-close");
    expect(teachTaskDraftEditorSource).toMatch(
      /data-testid="teach-task-save-skill-button"\s+data-voice-risk="never"/,
    );

    // 4. Webhooks management section
    expectNeverGuard(
      webhooksManagementSectionSource,
      "setRevealedSecret\\(null\\)",
      120,
    );
    expectNeverGuard(
      webhooksManagementSectionSource,
      "handleUpdateWebhook\\(\\{\\s*body:\\s*\\{\\s*enabled:",
    );
    expect(webhooksManagementSectionSource).toMatch(
      /data-testid=\{`webhook-rotate-\$\{endpoint\.id\}`\}\s+data-voice-risk="never"/,
    );
    expect(webhooksManagementSectionSource).not.toMatch(
      /data-testid=\{`webhook-deliveries-toggle-\$\{endpoint\.id\}`\}\s+data-voice-close/,
    );
    // Toast notice dismiss button keeps pure data-voice-close
    expect(webhooksManagementSectionSource).toMatch(
      /data-voice-close\s+onClick=\{\(\) => setNotice\(null\)\}/,
    );

    // 5. Local skills panel
    expect(localSkillsPanelSource).not.toContain("data-voice-close");
    expectNeverGuard(
      localSkillsPanelSource,
      "bindImportedMutation\\.mutate\\(importedBanner\\)",
    );
    expectNeverGuard(localSkillsPanelSource, "handleImportClick\\(\\{");

    // 6. Skill upload dialog
    expect(skillUploadDialogSource).toMatch(
      /data-voice-close=""\s+disabled=\{submitMutation\.isPending\}\s+onClick=\{onClose\}/,
    );
    expectNeverGuard(skillUploadDialogSource, "submitMutation\\.mutate\\(\\)");

    // 7. Desktop mobile companion section
    expect(desktopMobileCompanionSectionSource).not.toContain(
      'data-voice-risk="confirm"',
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      'op:\\s*"config\\.update"',
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      'op:\\s*"pairing\\.open"',
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      "setConfirmRevokeAll\\(true\\)",
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      'op:\\s*"device\\.revokeAll"',
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      "onClick=\\{handleSaveSettings\\}",
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      "onClick=\\{onRequestRevoke\\}",
      120,
    );
    expectNeverGuard(
      desktopMobileCompanionSectionSource,
      "onClick=\\{onConfirmRevoke\\}",
      120,
    );
    expect(desktopMobileCompanionSectionSource).not.toMatch(
      /data-voice-risk[\s\S]{0,120}setConfirmRevokeAll\(false\)/,
    );
    expect(desktopMobileCompanionSectionSource).not.toMatch(
      /data-voice-risk[\s\S]{0,120}onClick=\{onCancelRevoke\}/,
    );

    // 8. Tool DSH extensions panel
    expect(toolDshExtensionsPanelSource).toMatch(
      /data-testid=\{`dsh-extension-install-\$\{entry\.package_name\}`\}\s+data-voice-risk="never"/,
    );
    expect(toolDshExtensionsPanelSource).toMatch(
      /data-testid=\{`dsh-extension-toggle-\$\{entry\.package_name\}`\}\s+data-voice-risk="never"/,
    );
    expect(toolDshExtensionsPanelSource).toMatch(
      /data-testid="dsh-advanced-install-confirm"\s+data-voice-risk="never"/,
    );
    expect(toolDshExtensionsPanelSource).toMatch(
      /data-voice-close=""\s+disabled=\{installMutation\.isPending\}\s+onClick=\{resetInstallModal\}/,
    );

    // 9. File organizer dialog
    expectNeverGuard(organizerDialogSource, 'action:\\s*"stop"');

    // 10. Agent memory panel
    expectNeverGuard(
      agentMemoryPanelSource,
      "saveMutation\\.mutate\\(undefined\\)",
    );
    expectNeverGuard(
      agentMemoryPanelSource,
      "undoMutation\\.mutate\\(rev\\)",
      900,
    );

    // 11. Decision browser connection view
    expectNeverGuard(
      decisionBrowserConnectionViewSource,
      'decision:\\s*remember\\s*\\?\\s*"skipped"\\s*:\\s*"deny"',
    );
    expectNeverGuard(
      decisionBrowserConnectionViewSource,
      "if \\(isCurrent\\(\\)\\) setOpen\\(true\\)",
    );

    // 12. Decision secure form view
    expect(decisionSecureFormViewSource).not.toContain(
      'data-voice-risk="confirm"',
    );
    expect(
      decisionSecureFormViewSource.match(
        /data-voice-risk="never"[\s\S]{0,120}handleDecline\(\)/g,
      ),
    ).toHaveLength(3);
  });

  it("strips inverted data-voice-risk from all 3 Group 3 pure read-only controls while preserving pure data-voice-close", () => {
    // 1. Deep-link Air-Gap confirm banner: Review Air-Gap settings is pure navigation
    expect(deepLinkAskBannerSource).not.toContain("data-voice-risk");
    expect(deepLinkAskBannerSource).toMatch(
      /data-voice-close="true"\s+onClick=\{\(\) => dismissPendingDeepLinkAsk/,
    );
    expect(deepLinkAskBannerSource).toMatch(
      /data-voice-close="true"\s+onClick=\{\(\) => dismissPendingDeepLinkAirgapConfirmation/,
    );

    // 2. Tool computer use panel: permissions link is pure navigation
    expect(toolComputerUsePanelSource).not.toContain("data-voice-risk");

    // 3. Local credential vault section: Cancel buttons have no data-voice-risk, destructive controls keep never
    expect(localCredentialVaultSectionSource).not.toMatch(
      /data-voice-risk[\s\S]{0,120}setConfirmClearAll\(false\)/,
    );
    expect(localCredentialVaultSectionSource).not.toMatch(
      /data-voice-risk[\s\S]{0,120}setConfirmDeleteRef\(null\)/,
    );
    expectNeverGuard(
      localCredentialVaultSectionSource,
      "handleClearAll\\(\\)",
      120,
    );
    expectNeverGuard(
      localCredentialVaultSectionSource,
      "handleDelete\\(entry\\.vault_ref\\)",
      120,
    );
  });
});
