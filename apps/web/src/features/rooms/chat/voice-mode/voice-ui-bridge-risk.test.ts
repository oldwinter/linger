// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectVoiceElements,
  resetVoiceUiForTest,
  voiceCanClose,
  voiceClose,
  voiceOverlays,
  voiceRiskyTarget,
} from "./voice-ui-bridge";

import actionHomeCardSource from "@/features/action-home/action-home-card.tsx?raw";
import agentPackageTrialModalSource from "@/features/agents/package/agent-package-trial-modal.tsx?raw";
import companionConflictDialogSource from "@/features/companion/companion-conflict-dialog.tsx?raw";
import companionRecoveryDialogSource from "@/features/companion/companion-recovery-dialog.tsx?raw";
import desktopUpdateSheetSource from "@/features/desktop-update/desktop-update-sheet.tsx?raw";
import evolutionAtlasPageSource from "@/features/evolution-atlas/evolution-atlas-page.tsx?raw";
import citationPopoverSource from "@/features/helpers/citations-lingerx/citation-provenance-popover.tsx?raw";
import studioTimelapsePanelSource from "@/features/live-studio/studio-timelapse-panel.tsx?raw";
import onboardingModalSource from "@/features/onboarding-lx/onboarding-modal.tsx?raw";
import openKitchenExpandedModalSource from "@/features/open-kitchen/open-kitchen-expanded-modal.tsx?raw";
import openKitchenSessionsSource from "@/features/open-kitchen/open-kitchen-sessions-section.tsx?raw";
import openKitchenViewportSource from "@/features/open-kitchen/open-kitchen-viewport.tsx?raw";
import liveCenterUpNextSource from "@/features/rooms/action-center/live-center-up-next.tsx?raw";
import cardShellSource from "@/features/rooms/cards/card-shell.tsx?raw";
import decisionAgentChangeSource from "@/features/rooms/cards/decision-agent-change-view.tsx?raw";
import decisionCardSource from "@/features/rooms/cards/decision-card.tsx?raw";
import decisionComputerPermissionSource from "@/features/rooms/cards/decision-computer-permission-view.tsx?raw";
import decisionProfileSetupSource from "@/features/rooms/cards/decision-profile-setup-view.tsx?raw";
import decisionProviderKeySource from "@/features/rooms/cards/decision-provider-key-view.tsx?raw";
import decisionRoomCreationSource from "@/features/rooms/cards/decision-room-creation-view.tsx?raw";
import decisionRuntimePermissionSource from "@/features/rooms/cards/decision-runtime-permission-view.tsx?raw";
import decisionSearchKeySource from "@/features/rooms/cards/decision-search-key-view.tsx?raw";
import useKeyDecisionSource from "@/features/rooms/cards/use-key-decision.tsx?raw";
import cancelTaskButtonSource from "@/features/rooms/chat/cancel-task-button.tsx?raw";
import streamingScrollToggleSource from "@/features/rooms/chat/chat-ux-lingerx/streaming-scroll-toggle.tsx?raw";
import messageForwardDialogSource from "@/features/rooms/chat/message-forward-dialog.tsx?raw";
import recapCardShellSource from "@/features/rooms/chat/recap-card-shell.tsx?raw";
import truncationContinueBannerSource from "@/features/rooms/chat/truncation-continue-lingerx/truncation-continue-banner.tsx?raw";
import voiceCallAudioPopoverSource from "@/features/rooms/chat/voice-mode/voice-call-audio-popover.tsx?raw";
import voiceCallShellCapsuleSource from "@/features/rooms/chat/voice-mode/voice-call-shell-capsule.tsx?raw";
import voiceCallSummaryCardSource from "@/features/rooms/chat/voice-mode/voice-call-summary-card.tsx?raw";
import documentCommentsPanelSource from "@/features/rooms/documents/document-comments-panel.tsx?raw";
import documentTimelineDialogSource from "@/features/rooms/documents/unified-document-timeline-dialog.tsx?raw";
import agentMemoryReviewPanelSource from "@/features/rooms/members/agent-memory-review-panel.tsx?raw";
import editAgentInstructionsSource from "@/features/rooms/members/edit-agent-instructions-dialog.tsx?raw";
import editAgentProfileSource from "@/features/rooms/members/edit-agent-profile-dialog.tsx?raw";
import editAgentRuntimeSource from "@/features/rooms/members/edit-agent-runtime-dialog.tsx?raw";
import roomHistoryShareDialogSource from "@/features/rooms/sharing/room-history-share-dialog.tsx?raw";
import btwSideCabinSource from "@/features/rooms/side-chat/btw-side-cabin.tsx?raw";
import automationsSectionSource from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-automations-section.tsx?raw";
import closeGuardBannerSource from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-close-guard-banner.tsx?raw";
import agentTaskUpNextSource from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-up-next-section.tsx?raw";
import workflowTemplatePanelSource from "@/features/rooms/task-sidebar/workflow-template-panel.tsx?raw";
import recordingMeetingCoachSource from "@/features/rooms/voice-control/recording-meeting-coach.tsx?raw";
import teamBotsPageSource from "@/features/team-bots/team-bots-page.tsx?raw";
import unifiedGatewayPageSource from "@/features/unified-gateway/unified-gateway-page.tsx?raw";
import webhookDeliveriesPanelSource from "@/features/webhooks/webhook-deliveries-panel.tsx?raw";
import taskBudgetSource from "@/features/work-items/task-budget.tsx?raw";
import wrappedPageSource from "@/features/wrapped-lingerx/wrapped-page.tsx?raw";

afterEach(() => {
  resetVoiceUiForTest();
  document.body.innerHTML = "";
});

function box(top = 40, left = 200) {
  return {
    top,
    left,
    bottom: top + 28,
    right: left + 120,
    width: 120,
    height: 28,
  } as DOMRect;
}

function mountButtons(labels: readonly string[]) {
  document.body.innerHTML = `<main>${labels
    .map((label) => `<button type="button">${label}</button>`)
    .join("")}</main>`;
  let index = 0;
  for (const button of document.querySelectorAll<HTMLElement>("button")) {
    const col = index % 4;
    const row = Math.floor(index / 4);
    index += 1;
    button.getBoundingClientRect = () => box(20 + row * 32, 40 + col * 140);
  }
}

describe("voice-ui-bridge EN + ZH high-risk fallback heuristics", () => {
  const highRiskEnglishLabels = [
    "Stop gateway",
    "Kill process",
    "Terminate session",
    "Disconnect Google",
    "Clear all sessions",
    "Rollback snapshot",
    "Move to Trash",
    "Revoke link",
    "Publish Garden",
    "Relaunch LingerX",
    "Purge cache",
    "Wipe local data",
    "Overwrite existing Agent",
    "Blacklist domain",
    "Reveal API key",
    "Delete room",
    "Remove member",
    "Reset API key",
    "Send message",
    "Approve request",
    "Confirm action",
    "Archive room",
    "Uninstall pack",
    "Restore backup",
    "Revert changes",
    "Restart engine",
  ];

  it("blocks unannotated English high-risk controls from auto-click and requires confirmation", () => {
    mountButtons(highRiskEnglishLabels);
    expect(collectVoiceElements()).toEqual([]);
    expect(collectVoiceElements(120, { riskyTargets: true })).toHaveLength(
      highRiskEnglishLabels.length,
    );
    for (const label of highRiskEnglishLabels) {
      expect(voiceRiskyTarget(undefined, label), label).toBe(true);
    }
  });

  it("blocks adversarial compound and sensitive clear/reset labels from bypassing safeReadOnlyName", () => {
    const adversarialBypassLabels = [
      // Chinese: Clear passwords and search, Clear keys and filter, Empty tokens and filter, Empty account and filter, Clear all data and search
      "\u6E05\u9664\u5BC6\u7801\u5E76\u641C\u7D22",
      "\u6E05\u9664\u5BC6\u94A5\u5E76\u7B5B\u9009",
      "\u6E05\u7A7A\u4EE4\u724C\u5E76\u8FC7\u6EE4",
      "\u6E05\u7A7A\u8D26\u6237\u5E76\u8FC7\u6EE4",
      "\u6E05\u9664\u5168\u90E8\u6570\u636E\u5E76\u641C\u7D22",
      // Chinese bracket-slot adversarial bypasses: Clear (delete password) filter, Clear (reset account) filter, Clear (destroy key) filter, Clear delete (JP) filter, Clear reset (US) filter
      "\u6E05\u9664\uFF08\u5220\u9664\u5BC6\u7801\uFF09\u7B5B\u9009",
      "\u6E05\u9664\uFF08\u91CD\u7F6E\u8D26\u53F7\uFF09\u7B5B\u9009",
      "\u6E05\u9664\uFF08\u9500\u6BC1\u5BC6\u94A5\uFF09\u8FC7\u6EE4",
      "\u6E05\u9664\u5220\u9664\uFF08JP\uFF09\u7B5B\u9009",
      "\u6E05\u9664\u91CD\u7F6E\uFF08US\uFF09\u7B5B\u9009",
      "Clear passwords and search",
      "Clear token search",
      "Clear API key filter",
      "Clear country filter (delete)",
      "Clear country filter (reset)",
      "Clear country filter (wipe)",
      "Reset all data and filters",
      "Clear sessions and filters",
    ];
    mountButtons(adversarialBypassLabels);
    expect(collectVoiceElements()).toEqual([]);
    expect(collectVoiceElements(120, { riskyTargets: true })).toHaveLength(
      adversarialBypassLabels.length,
    );
    for (const label of adversarialBypassLabels) {
      expect(voiceRiskyTarget(undefined, label), label).toBe(true);
    }
  });

  // Simplified Chinese high-risk verbs encoded with Unicode escapes to honor
  // the English-only repository rule.
  const highRiskZhLabels: readonly [string, string][] = [
    ["delete", "\u5220\u9664\u5BF9\u8BDD"],
    ["remove", "\u79FB\u9664\u6210\u5458"],
    ["destroy", "\u9500\u6BC1\u5BC6\u94A5"],
    ["clear", "\u6E05\u9664\u6240\u6709\u4F1A\u8BDD"],
    ["empty", "\u6E05\u7A7A\u7F13\u5B58"],
    ["reset", "\u91CD\u7F6E\u5BC6\u94A5"],
    ["rollback", "\u56DE\u6EDA\u7248\u672C"],
    ["restore", "\u6062\u590D\u6B64\u7248\u672C"],
    ["revert", "\u8FD8\u539F\u9ED8\u8BA4"],
    ["disconnect", "\u65AD\u5F00\u8FDE\u63A5"],
    ["unlink", "\u89E3\u9664\u7ED1\u5B9A"],
    ["revoke", "\u64A4\u9500\u6388\u6743"],
    ["cancel-grant", "\u540A\u9500\u4EE4\u724C"],
    ["stop", "\u505C\u6B62\u670D\u52A1"],
    ["terminate", "\u7EC8\u6B62\u8FDB\u7A0B"],
    ["force", "\u5F3A\u5236\u5173\u95ED"],
    ["overwrite", "\u8986\u76D6\u5DF2\u6709\u52A9\u624B"],
    ["publish", "\u53D1\u5E03\u82B1\u56ED"],
    ["make-public", "\u516C\u5F00\u5206\u4EAB"],
    ["restart", "\u91CD\u542F\u5E94\u7528"],
    ["logout", "\u9000\u51FA\u767B\u5F55"],
    ["deactivate", "\u6CE8\u9500\u8D26\u53F7"],
    ["blacklist", "\u62C9\u9ED1\u6B64\u9879"],
    ["block", "\u5C4F\u853D\u63D0\u9192"],
    ["show-key", "\u663E\u793A\u5BC6\u94A5"],
    ["view-key", "\u67E5\u770B\u5BC6\u94A5"],
    ["show-password", "\u663E\u793A\u5BC6\u7801"],
    ["view-password", "\u67E5\u770B\u5BC6\u7801"],
    ["show-mnemonic", "\u663E\u793A\u52A9\u8BB0\u8BCD"],
    ["approve", "\u6279\u51C6\u8BF7\u6C42"],
    ["send", "\u53D1\u9001\u6D88\u606F"],
    ["forward", "\u8F6C\u53D1\u6D88\u606F"],
    ["install", "\u5B89\u88C5\u7EC4\u4EF6"],
    ["uninstall", "\u5378\u8F7D\u63D2\u4EF6"],
  ];

  it("blocks unannotated Simplified Chinese high-risk controls from auto-click and requires confirmation", () => {
    const labels = highRiskZhLabels.map(([, zh]) => zh);
    mountButtons(labels);
    expect(collectVoiceElements()).toEqual([]);
    expect(collectVoiceElements(120, { riskyTargets: true })).toHaveLength(
      labels.length,
    );
    for (const [gloss, zh] of highRiskZhLabels) {
      expect(voiceRiskyTarget(undefined, zh), gloss).toBe(true);
    }
  });

  it("does not false-positive pure Close, Cancel, benign substrings, or read-only EN/ZH controls", () => {
    const safeLabels = [
      "Close",
      "Cancel",
      "Skills",
      "Desktop app",
      "Swipe left",
      "Unclear status",
      "Clear search",
      "Clear filters",
      "Clear country filter (JP)",
      "Clear audit filter",
      "Clear room search",
      "Reset all filters",
      "Reset zoom",
      "Exit Voice Mode",
      "Copy link",
      "Expand details",
      // Chinese: Close, Cancel, Search, Settings, Empty search/filter, Clear search/filter, Reset filters, Reset all filters, Clear country filter
      "\u5173\u95ED",
      "\u53D6\u6D88",
      "\u641C\u7D22",
      "\u8BBE\u7F6E",
      "\u6E05\u7A7A\u641C\u7D22",
      "\u6E05\u7A7A\u7B5B\u9009",
      "\u6E05\u7A7A\u8FC7\u6EE4",
      "\u6E05\u9664\u641C\u7D22",
      "\u6E05\u9664\u7B5B\u9009",
      "\u6E05\u9664\u8FC7\u6EE4",
      "\u91CD\u7F6E\u7B5B\u9009",
      "\u91CD\u7F6E\u6240\u6709\u7B5B\u9009",
      "\u6E05\u9664\u65E5\u672C\uFF08JP\uFF09\u7B5B\u9009",
      "\u6E05\u9664\uFF08US\uFF09\u7B5B\u9009",
      "\u6E05\u9664(US)\u7B5B\u9009",
      "\u6E05\u9664 AA \u7B5B\u9009",
    ];
    mountButtons(safeLabels);
    expect(collectVoiceElements().map((item) => item.name)).toEqual(safeLabels);
    for (const label of safeLabels) {
      expect(voiceRiskyTarget(undefined, label), label).toBe(false);
    }
  });
});

describe("voice-ui-bridge data-voice-risk='never' precedence over data-voice-close", () => {
  it("never selects a control carrying data-voice-risk='never' even if it also has data-voice-close", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", "Conflict dialog");
    dialog.getBoundingClientRect = () => box(50, 100);

    const dangerousBtn = document.createElement("button");
    dangerousBtn.type = "button";
    dangerousBtn.textContent = "Dismiss for 30 days";
    dangerousBtn.setAttribute("data-voice-close", "");
    dangerousBtn.setAttribute("data-voice-risk", "never");
    const dangerousClicked = vi.fn();
    dangerousBtn.addEventListener("click", dangerousClicked);
    dialog.append(dangerousBtn);
    document.body.append(dialog);

    expect(voiceCanClose()).toBe(false);
    expect(voiceOverlays()).toEqual([]);
    expect(voiceClose()).toBe(false);
    expect(dangerousClicked).not.toHaveBeenCalled();
  });

  it("skips a never-marked button and chooses the real safe close button when both exist", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", "Recovery dialog");
    dialog.getBoundingClientRect = () => box(50, 100);

    const revealBtn = document.createElement("button");
    revealBtn.type = "button";
    revealBtn.textContent = "Hide recovery words";
    revealBtn.setAttribute("data-voice-close", "");
    revealBtn.setAttribute("data-voice-risk", "never");
    const revealClicked = vi.fn();
    revealBtn.addEventListener("click", revealClicked);

    const safeCloseBtn = document.createElement("button");
    safeCloseBtn.type = "button";
    safeCloseBtn.textContent = "Close";
    safeCloseBtn.setAttribute("data-voice-close", "");
    const safeClosed = vi.fn();
    safeCloseBtn.addEventListener("click", safeClosed);

    dialog.append(revealBtn, safeCloseBtn);
    document.body.append(dialog);

    expect(voiceCanClose()).toBe(true);
    expect(voiceOverlays()).toEqual([
      { id: "overlay-0", name: "Recovery dialog" },
    ]);
    expect(voiceClose()).toBe(true);
    expect(revealClicked).not.toHaveBeenCalled();
    expect(safeClosed).toHaveBeenCalledOnce();
  });

  it("refuses an unmarked English Dismiss button when it carries data-voice-risk='never'", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-label", "Suggestion dialog");
    dialog.getBoundingClientRect = () => box(50, 100);

    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.textContent = "Dismiss";
    dismissBtn.setAttribute("data-voice-risk", "never");
    const dismissed = vi.fn();
    dismissBtn.addEventListener("click", dismissed);
    dialog.append(dismissBtn);
    document.body.append(dialog);

    expect(voiceCanClose()).toBe(false);
    expect(voiceClose()).toBe(false);
    expect(dismissed).not.toHaveBeenCalled();
  });
});

describe("Wave 4B component voice-risk & voice-close regression guards", () => {
  it("eliminates dangerous data-voice-close misuse and enforces data-voice-risk='never' in Group 2 files", () => {
    expect(unifiedGatewayPageSource).not.toContain("data-voice-close");
    expect(unifiedGatewayPageSource).toContain(
      'data-testid="unified-gateway-api-key-reveal"\n                        data-voice-risk="never"',
    );
    expect(unifiedGatewayPageSource).toContain(
      'data-testid="unified-gateway-lan-toggle"\n                data-voice-risk="never"',
    );
    expect(unifiedGatewayPageSource).toContain(
      'data-testid="unified-gateway-allow-unauth-toggle"\n                    data-voice-risk="never"',
    );

    // Recovery dialog keeps data-voice-close only on modal Close, never on word reveal toggle
    expect(companionRecoveryDialogSource).toMatch(
      /data-voice-risk="never"\s+onClick=\{\(\) => setWordsVisible/,
    );
    expect(companionRecoveryDialogSource).not.toMatch(
      /data-voice-close[\s\S]{0,80}setWordsVisible/,
    );

    // Conflict dialog puts data-voice-risk="never" on dismiss/resolve actions, data-voice-close on Cancel
    expect(companionConflictDialogSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}resolution: "dismiss"/,
    );
    expect(companionConflictDialogSource).not.toMatch(
      /data-voice-close[\s\S]{0,120}resolution: "dismiss"/,
    );

    // Up Next sections guard both Start and 30-day Dismiss with never and zero data-voice-close
    expect(liveCenterUpNextSource).not.toContain("data-voice-close");
    expect(liveCenterUpNextSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}handlePromote/,
    );
    expect(liveCenterUpNextSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}handleDismiss/,
    );

    expect(agentTaskUpNextSource).not.toContain("data-voice-close");
    expect(agentTaskUpNextSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}promoteSuggestion\.mutate/,
    );
    expect(agentTaskUpNextSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}dismissSuggestion\.mutate/,
    );

    // Open Kitchen sessions keeps data-voice-risk="never" on Clear All and sign out
    expect(openKitchenSessionsSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}setConfirmClearAll\(true\)/,
    );
    expect(openKitchenSessionsSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}handleClearAll/,
    );
  });

  it("guards unguarded high-risk mutators with data-voice-risk='never' in Group 3 files", () => {
    expect(actionHomeCardSource).toContain('case "send_draft":');
    expect(actionHomeCardSource).toContain('case "approve":');
    expect(actionHomeCardSource).toContain('case "archive_done":');
    expect(actionHomeCardSource).toContain('data-voice-risk="never"');
    expect(actionHomeCardSource).toContain('voiceRisk: "never"');

    expect(closeGuardBannerSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}setForceFormOpen\(true\)/,
    );
    expect(workflowTemplatePanelSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}beginRun/,
    );
    expect(onboardingModalSource).toMatch(
      /testId="onboarding-lx-toggle-tray"\s+voiceRisk="never"/,
    );
    expect(onboardingModalSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}cancelBackgroundDownload/,
    );
    expect(desktopUpdateSheetSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}onInstallNow/,
    );
    expect(desktopUpdateSheetSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}onInstall\}/,
    );
    expect(wrappedPageSource).toContain(
      'data-testid="wrapped-set-wallpaper"\n                    data-voice-risk="never"',
    );

    // Decision cards
    expect(decisionCardSource).not.toContain('approveRisk: "confirm"');
    expect(decisionCardSource).not.toContain('denyRisk: "confirm"');
    expect(decisionRuntimePermissionSource).toContain('approveRisk: "never"');
    expect(decisionAgentChangeSource).toContain('approveRisk: "never"');
    expect(decisionRoomCreationSource).toContain('approveRisk: "never"');
    expect(decisionProviderKeySource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}decision: "deny"/,
    );
    expect(decisionSearchKeySource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}decision: "deny"/,
    );
    expect(decisionProfileSetupSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}decision: "skipped"/,
    );
    expect(decisionComputerPermissionSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}act\.mutate\(step\.action\)/,
    );
    expect(useKeyDecisionSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}decision: "deny"/,
    );
    expect(cardShellSource).toContain('submitVoiceRisk = "never"');

    // Documents, Chat & Open Kitchen
    expect(documentTimelineDialogSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}handleConfirmRestore/,
    );
    expect(truncationContinueBannerSource).toContain(
      'data-testid="truncation-continue-button"\n          data-voice-risk="never"',
    );
    expect(messageForwardDialogSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,120}forward\(\)/,
    );
    expect(cancelTaskButtonSource).toContain('data-voice-risk="never"');
    expect(btwSideCabinSource).toContain(
      'data-testid="btw-side-cabin-fresh"\n                data-voice-risk="never"',
    );
    expect(documentCommentsPanelSource).toMatch(
      /onSubmit=\{createThread\}[\s\S]{0,140}voiceRisk="never"/,
    );
    expect(agentMemoryReviewPanelSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,200}onClick=\{apply\}/,
    );
    expect(roomHistoryShareDialogSource).toMatch(
      /data-voice-risk="never"[\s\S]{0,320}create\.mutate\(\)/,
    );
    expect(editAgentProfileSource).toContain('data-voice-risk="never"');
    expect(editAgentInstructionsSource).toContain('data-voice-risk="never"');
    expect(editAgentRuntimeSource).toContain('data-voice-risk="never"');
    expect(openKitchenViewportSource).toContain(
      'data-testid="open-kitchen-emergency-stop"\n                data-voice-risk="never"',
    );
    expect(openKitchenExpandedModalSource).toContain(
      'data-testid="open-kitchen-interactive-stage"\n                data-voice-risk="never"',
    );
  });

  it("removes inverted data-voice-risk from pure read-only controls while preserving data-voice-close in Group 4 files", () => {
    expect(automationsSectionSource).not.toContain("data-voice-risk");
    expect(citationPopoverSource).not.toContain("data-voice-risk");
    expect(citationPopoverSource).toContain('data-voice-close=""');
    expect(webhookDeliveriesPanelSource).not.toContain("data-voice-risk");
    expect(webhookDeliveriesPanelSource).not.toContain("data-voice-close");
    expect(agentPackageTrialModalSource).toMatch(
      /data-voice-close=""\s+onClick=\{onClose\}/,
    );
    expect(agentPackageTrialModalSource).not.toMatch(
      /data-voice-close[\s\S]{0,80}data-voice-risk/,
    );
    expect(taskBudgetSource).not.toMatch(/<summary[\s\S]{0,80}data-voice-risk/);
    expect(teamBotsPageSource).not.toMatch(
      /data-team-bot-card=\{bot\.slug\}\s+data-voice-risk/,
    );
    expect(streamingScrollToggleSource).not.toContain("data-voice-risk");
    expect(voiceCallShellCapsuleSource).not.toMatch(
      /data-testid="voice-call-return-button"\s+data-voice-risk/,
    );
    expect(voiceCallAudioPopoverSource).not.toMatch(
      /data-testid="voice-call-audio-settings-trigger"\s+data-voice-risk/,
    );
    expect(voiceCallSummaryCardSource).not.toMatch(
      /data-testid="voice-call-transcript-toggle"\s+data-voice-risk/,
    );
    expect(voiceCallSummaryCardSource).not.toMatch(
      /data-testid="voice-call-followup-all"\s+data-voice-risk/,
    );
    expect(recapCardShellSource).not.toContain("data-voice-risk");
    expect(recapCardShellSource).toContain("data-voice-close");
    expect(recordingMeetingCoachSource).not.toMatch(
      /data-testid="meeting-companion-transcript-toggle"\s+data-voice-risk/,
    );
    expect(studioTimelapsePanelSource).not.toMatch(
      /data-testid="aspect-ratio-16-9"\s+data-voice-risk/,
    );
    expect(studioTimelapsePanelSource).not.toMatch(
      /data-testid="aspect-ratio-9-16"\s+data-voice-risk/,
    );
    expect(evolutionAtlasPageSource).not.toContain("data-voice-risk");
  });
});
