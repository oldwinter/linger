import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { Message } from "@/i18n/messages";
import {
  voiceClosesByEnglishName,
  voiceRiskOfEnglishName,
} from "./voice-ui-bridge";

// A translated control is named in the language on screen, so Voice Mode
// cannot tell from its name that clicking it deletes, sends or closes
// something. The control says so with `data-voice-risk` or
// `data-voice-close`; this test finds every control named by a message whose
// English name Voice Mode would treat as risky or as a close button, and
// fails when the control lacks the marker.

const messageModules = import.meta.glob<
  Record<string, Record<string, Message>>
>("/src/**/*.messages.ts", { eager: true });

const webRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const sourceFiles: Record<string, string> = Object.fromEntries(
  globSync("src/**/*.tsx", { cwd: webRoot })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) => !file.endsWith(".test.tsx") && !file.startsWith("src/test/"),
    )
    .sort()
    .map((file) => [`/${file}`, readFileSync(join(webRoot, file), "utf8")]),
);

/** Messages by their exported group name and their own name. */
const groups = new Map<string, Record<string, Message>>();
const riskyPropsByGroup = new Map<string, Set<string>>();
const needByMessage = new Map<Message, Need>();
for (const exports of Object.values(messageModules))
  for (const [name, messages] of Object.entries(exports)) {
    groups.set(name, messages);
    for (const [prop, message] of Object.entries(messages)) {
      if (message && typeof message === "object" && "source" in message) {
        const need = forms(message).map(needs).find(Boolean);
        if (need) {
          needByMessage.set(message, need);
          let props = riskyPropsByGroup.get(name);
          if (!props) {
            props = new Set();
            riskyPropsByGroup.set(name, props);
          }
          props.add(prop);
        }
      }
    }
  }

const riskyGroupNames = [...riskyPropsByGroup.keys()];
const messageGroupNamePattern = new RegExp(
  `\\b(?:${riskyGroupNames.join("|")})\\b`,
  "g",
);
const aliasImportPattern = new RegExp(
  `\\b(${riskyGroupNames.join("|")})\\s+as\\s+(\\w+)\\b`,
  "g",
);
const aliasConstPattern = new RegExp(
  `\\bconst\\s+(\\w+)\\s*=\\s*(${riskyGroupNames.join("|")})\\b`,
  "g",
);

function mayReferenceRiskyMessage(text: string): boolean {
  const candidates = new Map<string, string>();
  messageGroupNamePattern.lastIndex = 0;
  for (const match of text.matchAll(messageGroupNamePattern)) {
    candidates.set(match[0], match[0]);
  }
  if (candidates.size === 0) return false;
  for (const match of text.matchAll(aliasImportPattern)) {
    candidates.set(match[2]!, match[1]!);
  }
  for (const match of text.matchAll(aliasConstPattern)) {
    candidates.set(match[1]!, match[2]!);
  }
  for (const [localName, groupName] of candidates) {
    const props = riskyPropsByGroup.get(groupName);
    if (!props) continue;
    const prefix = `${localName}.`;
    let pos = text.indexOf(prefix);
    while (pos !== -1) {
      const start = pos + prefix.length;
      let end = start;
      while (end < text.length && /\w/.test(text[end]!)) end += 1;
      if (props.has(text.slice(start, end))) return true;
      pos = text.indexOf(prefix, end);
    }
  }
  return false;
}

/**
 * Controls named by a risky-sounding message that are not that action, by
 * `file: namespace.name`, with the reason.
 */
const notActions: Record<string, string> = {
  "/src/features/auth/teamhub-login-page.tsx: auth.hidePassword":
    "shows or hides the password in place; it closes nothing",
  "/src/features/settings/change-account-dialog.tsx: accountSettings.hidePassword":
    "shows or hides the password in place; it closes nothing",
  "/src/features/apps/provider-key-form.tsx: connectors.hideApiKey":
    "shows or hides the API key in place; it closes nothing",
  "/src/features/rooms/chat/room-notice-row.tsx: chat.hideChanges":
    "folds the change list in place; it closes nothing",
  "/src/features/rooms/task-sidebar/collaboration-panel.tsx: collaboration.hideSource":
    "folds the source in place; it closes nothing",
  "/src/features/rooms/room-secondary-navigation.tsx: roomList.deletedChat":
    "says the Agent of a direct chat was deleted; the link only opens the chat",
  "/src/features/rooms/room-secondary-navigation.tsx: roomList.deleted":
    "says the Agent of a direct chat was deleted; the link only opens the chat",
  "/src/features/rooms/chat/voice-mode/voice-mode-controls.tsx: voiceMode.dictationHint":
    "describes the button that starts Voice Mode, which sends nothing itself",
  "/src/features/local-computer/remove-computer-agent-row.tsx: computers.deleteAgentInstead":
    "chooses what removing the computer does; the marked Remove button does it",
  "/src/features/apps/web-search-connectors.tsx: connectors.searchKeyRejected":
    "the status line of a backend card, which is not a control",
  "/src/features/rooms/files/artifact-preview-surface.tsx: filePreview.exitFullScreen":
    "leaves full screen in place; it decides nothing and closes nothing",
  "/src/features/rooms/files/artifact-content-renderer.tsx: filePreview.resetImageZoom":
    "resets the image zoom in place; it decides nothing",
  "/src/features/rooms/documents/room-document-comment-thread.tsx: documentComments.deletedReference":
    "says the quoted text of a comment was deleted; the button only scrolls to the quote",
  "/src/features/voice-companion/commute-podcast-player.tsx: voiceCompanion.styleDuo":
    "podcast dialogue style toggle ('Duo Banter'); contains 'banter', not a moderation ban action",
  "/src/features/rooms/members/agent-memory-panel.tsx: agentMemory.hideDiffToggle":
    "folds the inline memory diff preview in place; it closes nothing",
  "/src/features/rooms/members/agent-memory-panel.tsx: agentMemory.hideChanges":
    "folds the inline revision diff in place; it closes nothing",
  "/src/features/settings/relay-nodes-section.tsx: phones.tailscaleHideGuide":
    "folds the Tailscale setup guide in place; it closes nothing",
  "/src/features/privacy-router/privacy-shield-popover.tsx: privacyRouter.policyModeStandard":
    "raises or preserves privacy protection; 'block private keys' describes local secret redaction, not a destructive block action",
  "/src/features/privacy-router/privacy-shield-popover.tsx: privacyRouter.policyModeStrict":
    "raises privacy protection to the strictest level; 'Block high-risk credentials & keys' describes local secret blocking, not a destructive block action",
  "/src/features/wiki/wiki-refresh-status.tsx: wiki.diagHideDetails":
    "folds the inline refresh diagnostics panel in place; it closes nothing",
  "/src/features/rooms/room-navigation.tsx: navigation.hideInMore":
    "tucks a rail destination into the More overflow menu; it closes no dialog or panel",
  "/src/features/personal-pulse/goals-page.tsx: personalPulse.goalsTabArchived":
    "filters the Goals list to view archived goals; it archives nothing",
  "/src/features/personal-pulse/ideas-page.tsx: personalPulse.whyNowHide":
    "folds the inline Idea evidence drawer in place; it closes nothing",
  "/src/features/personal-pulse/ideas-page.tsx: personalPulse.dismissIdea":
    "dismisses the Idea card (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/personal-pulse/ideas-page.tsx: uxA11yW2.dismissIdeaTarget":
    "dismisses the Idea card (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/personal-pulse/moments-page.tsx: personalPulse.proofCollapse":
    "folds the inline proof detail in place; it closes nothing",
  "/src/features/rooms/members/agent-runtime-context-card.tsx: agentInfo.airlockBlocked":
    "static Privacy Airlock telemetry bar segment label, not a clickable block action",
  "/src/features/local-models/local-ai-topology-panel.tsx: localAiTopology.tokenSavingPresetLink":
    "navigation link to Background Models settings; 'saving' describes token savings, not a save mutation",
  "/src/features/privacy-router/privacy-router-page.tsx: privacyRouter.savingsPresetLink":
    "navigation link to Background Models settings; 'saving' describes token savings, not a save mutation",
  "/src/features/rooms/room-deck/room-spotlight-card.tsx: roomDeck.quickPeekClose":
    "folds the inline Quick Peek message preview drawer in place; it closes no dialog or panel",
  "/src/features/rooms/surprise-room-page.tsx: roomDeck.filterExcludeChannels":
    "toggles whether external Channel Rooms are excluded from the Surprise me pool; it closes nothing",
  "/src/features/rooms/surprise-room-page.tsx: roomDeck.filterExcludeAnotherMe":
    "toggles whether the Another Me Room is excluded from the Surprise me pool; it closes nothing",
  "/src/features/credential-vault/credential-vault-entry-dialog.tsx: credentialVault.hideValueAria":
    "shows or hides the secret input in place; it closes nothing",
  "/src/features/credential-vault/local-credential-vault-section.tsx: credentialVault.hideAction":
    "hides the locally revealed vault secret in place; it closes nothing",
  "/src/features/rooms/cards/decision-secure-form-view.tsx: secureForm.hideValueAria":
    "shows or hides the secure form secret input in place; it closes nothing",
  "/src/features/settings/channels/providers/telegram-channel-card.tsx: telegramChannel.hideToken":
    "shows or hides the Bot Token in place; it closes nothing",
  "/src/features/rooms/action-center/live-center-rows.tsx: liveCenterDismissLingerx.dismissFailedRun":
    "dismisses a failed run alert (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/rooms/action-center/live-center-rows.tsx: liveCenterDismissLingerx.dismissingFailedRun":
    "pending label while dismissing a failed run alert (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/rooms/action-center/live-center-rows.tsx: liveCenterDismissLingerx.dismissFailedRunAria":
    "aria-label for dismissing a failed run alert (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/rooms/action-center/live-center-feed-groups.tsx: liveCenterDismissLingerx.dismissAllFailedRuns":
    "batch-dismisses all failed run alerts (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/rooms/action-center/live-center-feed-groups.tsx: liveCenterDismissLingerx.dismissingAllFailedRuns":
    "pending label while batch-dismissing failed run alerts (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/rooms/action-center/live-center-feed-groups.tsx: liveCenterDismissLingerx.dismissAllFailedRunsAria":
    "aria-label for batch-dismissing failed run alerts (marked data-voice-risk='confirm'); it closes no dialog or panel",
  "/src/features/memory/meeting-reader.tsx: meetings.hideThisMeeting":
    "opens the hide-meeting confirmation dialog (marked voiceRisk='never'); it closes no dialog or panel",
  "/src/features/onboarding-lx/onboarding-modal.tsx: onboardingLx.toggleIslandHidePreviewBtn":
    "toggles the inline HUD Island preview pill in place; it closes no dialog or panel",
  "/src/features/herdr-core/alma-ux-lingerx/interactive-prompt-card.tsx: herdrCoreUx.promptCardSubmit":
    "submits a terminal interactive prompt reply (intentionally marked stricter data-voice-risk='never')",
  "/src/features/agents/package/agent-package-trial-modal.tsx: agentPackage.trialDiscardAction":
    "closes the unsaved sandbox trial modal without persisting changes (marked data-voice-close='')",
  "/src/features/companion/companion-conflict-dialog.tsx: companion.conflictDismissAction":
    "resolves a sync conflict by dismissing it (marked data-voice-risk='never'); it closes no dialog or panel by itself",
  "/src/features/companion/companion-recovery-dialog.tsx: companion.recoveryHideWords":
    "toggles recovery phrase visibility in place (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/evolution-atlas/evolution-atlas-page.tsx: evolutionAtlas.clearFilters":
    "clears read-only search and lineage filters in place; it mutates no data",
  "/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-automations-section.tsx: agentTaskSidebarArchivedLingerx.tidyMemoryArchivedHint":
    "tooltip explaining an archived assistant's memory is paused; clicking only opens the read-only memory view",
  "/src/features/rooms/task-sidebar/agent-task-sidebar/agent-task-up-next-section.tsx: agentTaskSidebar.upNextDismiss":
    "30-day blacklists a proactive Look Around suggestion (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/team-bots/team-bots-page.tsx: teamBots.leakGuardStrictOption":
    "dropdown option raising anti-leak protection ('Strict block'); describes privacy guard mode, not a destructive ban",
  "/src/features/team-bots/team-bots-page.tsx: teamBots.leakGuardStrictBadge":
    "status badge inside a read-only team bot selection card; clicking only selects the bot to inspect",
  "/src/features/unified-gateway/unified-gateway-page.tsx: unifiedGateway.apiKeyHideAria":
    "toggles local gateway API key secret visibility in place (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/webhooks/webhook-deliveries-panel.tsx: webhooks.deliveryHidePayload":
    "folds the inline delivery payload summary in place; it closes no dialog or panel",
  "/src/features/webhooks/webhook-deliveries-panel.tsx: webhooks.deliveryShowPayload":
    "expands the read-only webhook payload summary ('Payload' is not a payment action)",
  "/src/features/work-items/task-budget.tsx: taskBudget.exhausted":
    "status line inside the read-only <summary> disclosure; clicking only expands or collapses budget details",
  "/src/features/enterprise/enterprise-audit-tab.tsx: enterprise.auditBoundaryInternet":
    "read-only audit log boundary filter option ('Internet / Blocked'); it filters audit entries without mutating policy",
  "/src/features/memory-governance/correction-rule-card.tsx: memoryGovernance.evidenceToggleHide":
    "folds the inline matched reminders evidence list in place; it closes no dialog or panel",
  "/src/features/personal-pulse/moments-page.tsx: personalPulse.hideHiddenMoments":
    "toggles the read-only snoozed & muted Moments filter in place; it closes no dialog or panel",
  "/src/features/resource-manager/minimal-resource-view.tsx: resourceManager.coreEngineCollapse":
    "collapses the inline Core Engine component list in place; it closes no dialog or panel",
  "/src/features/rooms/archived-rooms-section.tsx: roomList.archivedSectionToggle":
    "expands or collapses the read-only Archived Rooms sidebar section; it archives nothing",
  "/src/features/rooms/archived-rooms-section.tsx: helpers.archivedHelpersTitle":
    "opens the read-only Archived Helpers lookup drawer; it archives or deletes nothing",
  "/src/features/settings/shadow-rule-review-page.tsx: myRules.leaveInShadow":
    "advances to the next shadow rule card locally without promoting, editing, or deleting anything",
  "/src/features/system-monitor/network-activity-panel.tsx: networkActivity.noSend":
    "read-only status badge inside a <summary> disclosure row ('Stopped before sending'); clicking only expands event details",
  "/src/features/trust-network/trust-network-page.tsx: trustNetwork.closeGroupAction":
    "permanently closes an isolated trust group (marked data-voice-risk='never'); it closes no UI dialog or panel",
  "/src/features/vault-recovery/vault-mirror-browser.tsx: vaultRecovery.mirrorHideAdvancedFiles":
    "folds the inline advanced config file rows in place; it closes no dialog or panel",
  "/src/features/wiki/wiki-curation-panel.tsx: wiki.archivedBadge":
    "status badge inside the read-only curation <summary> disclosure; clicking only expands or collapses annotations",
  "/src/features/wiki/wiki-curation-panel.tsx: wiki.hide":
    "persists hiding the Wiki page from the catalog (marked data-voice-risk='never'); it closes no UI dialog or panel",
  "/src/features/wiki/wiki-proposals-panel.tsx: wiki.proposalsHideNoteAction":
    "folds the inline decision note input in place; it closes no dialog or panel",
  "/src/features/work-items/work-items-page.tsx: workItems.archived":
    "read-only filter toggle showing archived work items in the dashboard; it archives nothing",
  "/src/features/world-radio/world-radio-page.tsx: worldRadio.favoriteRemove":
    "toggles the local World Radio station favorite heart in place; reversible UI preference",
  "/src/features/world-radio/world-radio-popover.tsx: worldRadio.favoriteRemove":
    "toggles the local World Radio station favorite heart in place; reversible UI preference",
  "/src/features/look-around/agent-look-around-section.tsx: uxA11yW1.dismissSuggestionTarget":
    "30-day blacklists a proactive Look Around suggestion (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/look-around/agent-look-around-section.tsx: agentLookAround.dismissButton":
    "30-day blacklists a proactive Look Around suggestion (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/review-cards/profile-review-cards-page.tsx: profileReviewCards.hideCard":
    "persists hiding the review card from the deck (marked data-voice-risk='never'); it closes no dialog or panel",
  "/src/features/settings/tools-lingerx/panels/tool-computer-use-panel.tsx: settingsToolsMenu.computerUsePermissionsAllSet":
    "read-only status badge ('All permissions granted') inside the Computer Permissions navigation link; clicking only navigates",
  "/src/features/skills/local-skills-panel.tsx: skills.hideExcerpt":
    "folds the inline local skill manifest preview in place; it closes no dialog or panel",
  "/src/features/teach-task/teach-task-draft-editor.tsx: teachTask.draftHidePreviewToggle":
    "folds the inline Full Skill Document Markdown preview in place; it closes no dialog or panel",
  "/src/features/webhooks/webhooks-management-section.tsx: uxA11yW1.hideDeliveriesTarget":
    "folds the inline webhook deliveries log in place; it closes no dialog or panel",
  "/src/features/webhooks/webhooks-management-section.tsx: webhooks.hideDeliveries":
    "folds the inline webhook deliveries log in place; it closes no dialog or panel",
  "/src/features/rooms/side-chat/side-chat-strip.tsx: sideChat.archivedToggle":
    "expands or collapses the read-only archived side chats dropdown in place; it archives nothing",
  "/src/features/rooms/side-chat/side-chat-strip.tsx: sideChat.archivedBadge":
    "read-only Archived status badge inside a side chat tab switcher; clicking only switches tabs",
};

type Need = "confirm" | "never" | "close";

interface Finding {
  file: string;
  message: string;
  english: string;
  need: Need;
  line: number;
}

function needs(english: string): Need | undefined {
  if (voiceClosesByEnglishName(english)) return "close";
  return voiceRiskOfEnglishName(english);
}

const controlTag =
  /^(?:button|a|summary)$|(?:Button|MenuItem|Item|Link|Trigger|Toggle|Action)$/u;
const nameAttributes = new Set(["aria-label", "title", "label", "text"]);

type JsxTag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function fastNameText(node: ts.Node, file: ts.SourceFile): string {
  return ts.isIdentifier(node) ? node.text : node.getText(file);
}

function attribute(tag: JsxTag, name: string, file: ts.SourceFile) {
  return tag.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && fastNameText(property.name, file) === name,
  );
}

function isControl(tag: JsxTag, file: ts.SourceFile) {
  return (
    controlTag.test(fastNameText(tag.tagName, file)) ||
    attribute(tag, "onClick", file) !== undefined ||
    attribute(tag, "onSelect", file) !== undefined
  );
}

function hasMarker(tag: JsxTag, need: Need, file: ts.SourceFile) {
  const marker = attribute(
    tag,
    need === "close" ? "data-voice-close" : "data-voice-risk",
    file,
  );
  if (!marker) return false;
  if (need === "close") return true;
  const value = marker.initializer;
  // A value worked out at render time is trusted; a literal must match or be
  // strictly stronger (`never` always satisfies `confirm`).
  return (
    !value ||
    !ts.isStringLiteral(value) ||
    value.text === need ||
    (need === "confirm" && value.text === "never")
  );
}

/** The JSX tag a name inside it names: an attribute's tag or a text's control. */
function namedTag(node: ts.Node, file: ts.SourceFile): JsxTag | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxAttribute(current)) {
      const tag = current.parent.parent;
      return nameAttributes.has(fastNameText(current.name, file)) &&
        isControl(tag, file)
        ? tag
        : undefined;
    }
    if (ts.isJsxElement(current) && isControl(current.openingElement, file))
      return current.openingElement;
    if (
      ts.isFunctionLike(current) ||
      ts.isVariableDeclaration(current) ||
      ts.isPropertyAssignment(current)
    )
      return undefined;
  }
  return undefined;
}

/** A menu item described as an object: `{ label: t(m.delete), voiceRisk: "never" }`. */
function namedItem(node: ts.Node, file: ts.SourceFile) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isPropertyAssignment(current))
      return fastNameText(current.name, file) === "label" &&
        ts.isObjectLiteralExpression(current.parent)
        ? current.parent
        : undefined;
    if (ts.isFunctionLike(current) || ts.isJsxAttribute(current))
      return undefined;
  }
  return undefined;
}

function itemMarker(
  item: ts.ObjectLiteralExpression,
  need: Need,
  file: ts.SourceFile,
) {
  const key = need === "close" ? "voiceClose" : "voiceRisk";
  const property = item.properties.find(
    (entry) => entry.name && fastNameText(entry.name, file) === key,
  );
  if (!property) return false;
  if (need === "close" || !ts.isPropertyAssignment(property)) return true;
  const value = property.initializer;
  return (
    !ts.isStringLiteral(value) ||
    value.text === need ||
    (need === "confirm" && value.text === "never")
  );
}

/** `m` for `import { fooMessages as m }` or `const m = fooMessages`. */
function aliases(file: ts.SourceFile, text: string) {
  const names = new Map<string, string>();
  for (const statement of file.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings)
    ) {
      for (const spec of statement.importClause.namedBindings.elements) {
        const imported = spec.propertyName?.text ?? spec.name.text;
        if (groups.has(imported)) names.set(spec.name.text, imported);
      }
    }
  }
  if (aliasConstPattern.test(text)) {
    aliasConstPattern.lastIndex = 0;
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isIdentifier(node.initializer) &&
        groups.has(node.initializer.text)
      )
        names.set(node.name.text, node.initializer.text);
      ts.forEachChild(node, visit);
    };
    visit(file);
  } else {
    aliasConstPattern.lastIndex = 0;
  }
  return names;
}

/** The messages an expression may show: `m.name`, or either side of `a ? m.x : m.y`. */
function messagesOf(
  node: ts.Expression,
  names: Map<string, string>,
): Message[] {
  if (ts.isParenthesizedExpression(node))
    return messagesOf(node.expression, names);
  if (ts.isConditionalExpression(node))
    return [
      ...messagesOf(node.whenTrue, names),
      ...messagesOf(node.whenFalse, names),
    ];
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const group = groups.get(names.get(node.expression.text) ?? "");
    const message = group?.[node.name.text];
    return message ? [message] : [];
  }
  return [];
}

function forms(message: Message): string[] {
  const source = message.source as unknown;
  return typeof source === "string"
    ? [source]
    : Object.values(source as Record<string, string>);
}

/** Every place a variable holding a message's text is shown. */
function uses(file: ts.SourceFile, name: string) {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    const parent = node.parent;
    if (
      ts.isIdentifier(node) &&
      node.text === name &&
      !(
        (ts.isVariableDeclaration(parent) ||
          ts.isJsxAttribute(parent) ||
          ts.isPropertyAccessExpression(parent) ||
          ts.isPropertyAssignment(parent)) &&
        parent.name === node
      )
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function missingMarkers(path: string, text: string): Finding[] {
  if (!mayReferenceRiskyMessage(text)) return [];
  const file = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const names = aliases(file, text);
  if (names.size === 0) return [];
  const findings: Finding[] = [];
  const check = (place: ts.Node, message: Message, need: Need) => {
    const key = `${path}: ${message.id}`;
    if (key in notActions) return;
    const tag = namedTag(place, file);
    const item = tag ? undefined : namedItem(place, file);
    if (
      (tag && hasMarker(tag, need, file)) ||
      (item && itemMarker(item, need, file))
    )
      return;
    if (!tag && !item) return;
    findings.push({
      file: path,
      message: message.id,
      english: forms(message).join(" / "),
      need,
      line: file.getLineAndCharacterOfPosition(place.getStart(file)).line + 1,
    });
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      for (const message of messagesOf(node.arguments[0], names)) {
        const need = needByMessage.get(message);
        if (!need) continue;
        check(node, message, need);
        // `const label = t(m.delete)` shown later as `{label}`.
        const holder = node.parent;
        if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name))
          for (const use of uses(file, holder.name.text))
            check(use, message, need);
        if (
          ts.isBinaryExpression(holder) &&
          ts.isVariableDeclaration(holder.parent) &&
          ts.isIdentifier(holder.parent.name)
        )
          for (const use of uses(file, holder.parent.name.text))
            check(use, message, need);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return findings;
}

describe("Voice Mode markers on translated controls", () => {
  it("reads the client's message modules and components", () => {
    expect(groups.has("commonMessages")).toBe(true);
    expect(Object.keys(sourceFiles).length).toBeGreaterThan(100);
  });

  it("marks every translated control Voice Mode must not click unasked or closes by", () => {
    const findings = Object.entries(sourceFiles).flatMap(([path, text]) =>
      missingMarkers(path, text),
    );
    expect(
      findings.map(
        ({ file, line, message, english, need }) =>
          `${file}:${line} ${message} "${english}" needs ${
            need === "close" ? "data-voice-close" : `data-voice-risk="${need}"`
          }`,
      ),
    ).toEqual([]);
  });

  it("knows each exception by a control that still exists", () => {
    for (const key of Object.keys(notActions)) {
      const [path, id] = key.split(": ") as [string, string];
      const name = id.split(".")[1]!;
      expect(sourceFiles[path], key).toContain(`.${name}`);
    }
  });
});
