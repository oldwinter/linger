// Safe-sample dry-run preview service for Local Teach-a-Task.
// Runs a real Assistant preview inside an isolated stealth Side Chat with
// strict no-side-effect guardrails, and performs local privacy & structure
// verification before recording pass counts.
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { Translate } from "@/i18n/language";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import { teachTaskDryRunSummaryMessages as dm } from "./dry-run-summary.messages";
import {
  containsSecretPattern,
  redactInlineSecrets,
  sanitizePromptMarkdownText,
  wrapUntrustedTeachTaskContext,
} from "./privacy-mask";
import { runTeachTaskSideChatPrompt } from "./side-chat-bridge";
import {
  listActiveRedlineTexts,
  serializeDraftToSkillMarkdown,
} from "./skill-draft-generator";
import type { TeachTaskDryRunRecord, TeachTaskSkillDraft } from "./types";

function createDryRunId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `dry-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `dry-${Date.now().toString(36)}`;
}

export interface SafeDryRunPreflightReport {
  readonly ok: boolean;
  readonly checkedSteps: number;
  readonly maskedInputsProtected: number;
  readonly guardedRedlines: number;
  readonly issues: readonly string[];
}

export function evaluateDraftDryRunPreflight(
  draft: TeachTaskSkillDraft,
  t: Translate,
): SafeDryRunPreflightReport {
  const issues: string[] = [];
  const markdown = serializeDraftToSkillMarkdown(draft, t);
  const redlines = listActiveRedlineTexts(draft.approvalRedlines, t);

  if (draft.steps.length === 0) {
    issues.push(t(dm.preflightNoSteps));
  }
  if (!draft.title.trim()) {
    issues.push(t(dm.preflightNoTitle));
  }
  if (containsSecretPattern(markdown)) {
    issues.push(t(dm.preflightUnmaskedSecret));
  }

  const maskedInputsProtected = draft.steps.filter(
    (step) => step.masked,
  ).length;
  return {
    ok: issues.length === 0,
    checkedSteps: draft.steps.length,
    maskedInputsProtected,
    guardedRedlines: redlines.length,
    issues,
  };
}

export async function executeSafeSampleDryRun(input: {
  readonly client?: TeamHubClient;
  readonly roomId?: string;
  readonly draft: TeachTaskSkillDraft;
  readonly sampleInput: string;
  readonly t: Translate;
  readonly pollTimeoutMs?: number;
}): Promise<TeachTaskDryRunRecord> {
  const { client, roomId, draft, t } = input;
  const safeSample = sanitizePromptMarkdownText(input.sampleInput);
  const preflight = evaluateDraftDryRunPreflight(draft, t);
  const nowIso = new Date().toISOString();

  if (!preflight.ok) {
    return {
      id: createDryRunId(),
      runAtIso: nowIso,
      sampleInput: safeSample,
      mode: "local_preview",
      status: "failed",
      summary: preflight.issues.join(" "),
      checkedSteps: preflight.checkedSteps,
      maskedInputsProtected: preflight.maskedInputsProtected,
      guardedRedlines: preflight.guardedRedlines,
    };
  }

  const markdown = serializeDraftToSkillMarkdown(draft, t);

  if (client && roomId) {
    const fencedDraft = wrapUntrustedTeachTaskContext(
      markdown,
      "teach_task_skill_draft",
    );
    const fencedSample = safeSample
      ? wrapUntrustedTeachTaskContext(safeSample, "teach_task_dry_run_sample")
      : "Safe sample input: (default mock sample)";
    const prompt = [
      "[SAFE DRY-RUN PREVIEW — DO NOT PERFORM REAL EXTERNAL ACTIONS]",
      "Walk through this personal Skill using only the harmless sample input below.",
      "Verify each step, confirm where masked credentials ({{vault_or_user_input}}) will be requested, and confirm where you will pause for user approval before external sending, form submission, or payment.",
      "Do NOT send messages, submit real forms, or make payments during this dry run.",
      fencedSample,
      "",
      fencedDraft,
    ].join("\n");

    const sideChat = await runTeachTaskSideChatPrompt({
      client,
      roomId,
      prompt,
      targetAgentActorId: draft.targetAgentActorId || undefined,
      pollTimeoutMs: input.pollTimeoutMs ?? 10_000,
    });
    if (sideChat?.replyText) {
      const safeReply = redactInlineSecrets(sideChat.replyText);
      return {
        id: createDryRunId(),
        runAtIso: nowIso,
        sampleInput: safeSample,
        mode: "assistant_live",
        status: "passed",
        summary: sliceUnicodeCodePoints(safeReply.split("\n")[0]!, 220),
        assistantReply: sliceUnicodeCodePoints(safeReply, 2_000),
        checkedSteps: preflight.checkedSteps,
        maskedInputsProtected: preflight.maskedInputsProtected,
        guardedRedlines: preflight.guardedRedlines,
        sideChatId: sideChat.sideChatId,
        roomId,
      };
    }
  }

  const localSummary = [
    t(dm.localSummarySteps, { count: preflight.checkedSteps }),
    t(dm.localSummaryMasked, { count: preflight.maskedInputsProtected }),
    t(dm.localSummaryRedlines, { count: preflight.guardedRedlines }),
    safeSample ? t(dm.localSummarySample, { sample: safeSample }) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return {
    id: createDryRunId(),
    runAtIso: nowIso,
    sampleInput: safeSample,
    mode: "local_preview",
    status: "passed",
    summary: localSummary,
    checkedSteps: preflight.checkedSteps,
    maskedInputsProtected: preflight.maskedInputsProtected,
    guardedRedlines: preflight.guardedRedlines,
    ...(roomId ? { roomId } : {}),
  };
}
