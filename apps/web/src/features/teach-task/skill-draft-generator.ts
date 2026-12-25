// Trajectory -> 6-section readable Skill draft synthesizer, LingerX SKILL.md
// serializer, TeamHub + Agent Vault Mirror saver, and /automations prefill builder.
import type { QueryClient } from "@tanstack/react-query";

import {
  isValidSkillName,
  MAX_SKILL_DESCRIPTION_LENGTH,
  normalizeSkillSlug,
} from "@/features/skills/skill-frontmatter";
import {
  invalidateSkillQueries,
  uploadAgentSkillPackage,
} from "@/features/skills/skills-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { createVaultMirrorClient } from "@/features/teamhub/teamhub-vault-mirror-client";
import type { Translate } from "@/i18n/language";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import {
  redactInlineSecrets,
  sanitizePromptMarkdownText,
  scrubUrlForTrajectory,
  wrapUntrustedTeachTaskContext,
} from "./privacy-mask";
import { runTeachTaskSideChatPrompt } from "./side-chat-bridge";
import { teachTaskMessages as m } from "./teach-task.messages";
import {
  TEACH_TASK_MASK_PLACEHOLDER,
  type TeachTaskApprovalRedlines,
  type TeachTaskAutomationPrefill,
  type TeachTaskDraftStep,
  type TeachTaskRecordedStep,
  type TeachTaskRequiredAccountItem,
  type TeachTaskSavedSkillInfo,
  type TeachTaskSkillDraft,
} from "./types";

function createLocalId(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function extractHostFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./iu, "") || undefined;
  } catch {
    return undefined;
  }
}

export function deriveValidSkillSlug(
  title: string,
  fallbackHost?: string,
): string {
  const fromTitle = normalizeSkillSlug(title);
  if (isValidSkillName(fromTitle)) return fromTitle;

  if (fallbackHost) {
    const fromHost = normalizeSkillSlug(`teach-${fallbackHost}`);
    if (isValidSkillName(fromHost)) return fromHost;
  }

  const hashSuffix = Array.from(title || "workflow")
    .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 999_983, 17)
    .toString(36);
  return normalizeSkillSlug(`guided-task-${hashSuffix}`) || "guided-task";
}

export function createDefaultApprovalRedlines(
  steps: readonly TeachTaskRecordedStep[] = [],
): TeachTaskApprovalRedlines {
  const hasDestructive = steps.some((step) =>
    step.riskFlags.includes("destructive"),
  );
  // External sending, form submission, and payments are checked ON by default.
  return {
    confirmExternalSend: true,
    confirmFormSubmit: true,
    confirmPayment: true,
    confirmDestructive: hasDestructive,
    customRules: [],
  };
}

function summarizeStepForDraft(
  step: TeachTaskRecordedStep,
  t: Translate,
): TeachTaskDraftStep {
  const safeTarget = sanitizePromptMarkdownText(step.targetLabel);
  const safeAppName = sanitizePromptMarkdownText(step.appName);
  const safeUrl = scrubUrlForTrajectory(step.url);

  let title: string;
  let detail: string;

  if (step.kind === "navigate") {
    const displayTarget = extractHostFromUrl(safeUrl) ?? safeTarget;
    title = t(m.defaultStepNavigateTitle, { target: displayTarget });
    detail = t(m.defaultStepNavigateDetail, { url: safeUrl ?? safeTarget });
  } else if (step.kind === "input") {
    if (step.masked) {
      title = t(m.defaultStepMaskedInputTitle, { target: safeTarget });
      detail = t(m.defaultStepMaskedInputDetail, {
        placeholder: TEACH_TASK_MASK_PLACEHOLDER,
        target: safeTarget,
      });
    } else if (step.valueSummary) {
      title = t(m.defaultStepInputTitle, { target: safeTarget });
      detail = t(m.defaultStepInputDetail, {
        target: safeTarget,
        value: sanitizePromptMarkdownText(step.valueSummary),
      });
    } else {
      title = t(m.defaultStepInputTitle, { target: safeTarget });
      detail = t(m.defaultStepInputDetailNoValue, { target: safeTarget });
    }
  } else if (step.kind === "select") {
    title = t(m.defaultStepSelectTitle, { target: safeTarget });
    detail = t(m.defaultStepSelectDetail, {
      target: safeTarget,
      value: sanitizePromptMarkdownText(step.valueSummary ?? safeTarget),
    });
  } else if (step.kind === "submit") {
    title = t(m.defaultStepSubmitTitle, { target: safeTarget });
    detail = t(m.defaultStepSubmitDetail);
  } else if (step.kind === "click") {
    title = t(m.defaultStepClickTitle, { target: safeTarget });
    detail = t(m.defaultStepClickDetail, {
      app: safeAppName,
      target: safeTarget,
    });
  } else {
    title = t(m.defaultStepGenericTitle, { target: safeTarget });
    detail = t(m.defaultStepGenericDetail, {
      app: safeAppName,
      target: safeTarget,
    });
  }

  return {
    id: step.id || createLocalId("step"),
    title,
    detail,
    kind: step.kind,
    targetLabel: safeTarget,
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(step.masked ? { inputPlaceholder: TEACH_TASK_MASK_PLACEHOLDER } : {}),
    masked: step.masked,
    ...(step.masked ? {} : { screenshotAnchor: step.screenshotAnchor }),
    riskFlags: [...step.riskFlags],
  };
}

function deriveRequiredAccounts(
  steps: readonly TeachTaskRecordedStep[],
  t: Translate,
): readonly TeachTaskRequiredAccountItem[] {
  const items: TeachTaskRequiredAccountItem[] = [];
  const seenLabels = new Set<string>();

  for (const step of steps) {
    if (step.masked) {
      const label = t(m.defaultAccountCredentialLabel, {
        target: sanitizePromptMarkdownText(step.targetLabel),
      });
      if (!seenLabels.has(label)) {
        seenLabels.add(label);
        items.push({
          id: createLocalId("acct"),
          label,
          placeholder: TEACH_TASK_MASK_PLACEHOLDER,
          note: t(m.defaultAccountCredentialNote),
        });
      }
    }
  }

  const seenHostsOrApps = new Set<string>();
  for (const step of steps) {
    const host = extractHostFromUrl(step.url);
    const key = host ?? step.appName;
    if (!key || seenHostsOrApps.has(key)) continue;
    seenHostsOrApps.add(key);
    items.push({
      id: createLocalId("acct"),
      label: t(m.defaultAccountAppLabel, { app: key }),
      placeholder: TEACH_TASK_MASK_PLACEHOLDER,
      note: t(m.defaultAccountAppNote),
    });
    if (items.length >= 4) break;
  }

  return items;
}

export function buildSkillDraftFromTrajectory(input: {
  readonly steps: readonly TeachTaskRecordedStep[];
  readonly targetAgentActorId: string;
  readonly t: Translate;
}): TeachTaskSkillDraft {
  const { steps, targetAgentActorId, t } = input;
  const firstUrl = steps.find((step) => step.url)?.url;
  const host = extractHostFromUrl(firstUrl);
  const title = host
    ? t(m.defaultSkillTitleWithHost, { host })
    : t(m.defaultSkillTitle);
  const slug = deriveValidSkillSlug(title, host);
  const scenarioAndTriggers = firstUrl
    ? t(m.defaultScenarioWithUrl, {
        url: scrubUrlForTrajectory(firstUrl) ?? firstUrl,
      })
    : t(m.defaultScenarioGeneric);

  const draftSteps: TeachTaskDraftStep[] =
    steps.length > 0
      ? steps.map((step) => summarizeStepForDraft(step, t))
      : [
          {
            id: createLocalId("step"),
            title: t(m.defaultStepGenericTitle, { target: title }),
            detail: t(m.defaultStepGenericDetail, {
              app: t(m.captureModeBrowser),
              target: title,
            }),
            kind: "checkpoint",
            targetLabel: title,
            masked: false,
            riskFlags: [],
          },
        ];

  return {
    id: createLocalId("draft"),
    title,
    slug,
    summary: t(m.defaultSkillSummary),
    targetAgentActorId,
    versionMinor: 0,
    updatedAtIso: new Date().toISOString(),
    scenarioAndTriggers,
    requiredAccounts: deriveRequiredAccounts(steps, t),
    steps: draftSteps,
    successCriteria: [
      t(m.defaultSuccessCriterion1),
      t(m.defaultSuccessCriterion2),
    ],
    fallbackHandling: [t(m.defaultFallback1), t(m.defaultFallback2)],
    approvalRedlines: createDefaultApprovalRedlines(steps),
    dryRuns: [],
    passedDryRunCount: 0,
  };
}

export function listActiveRedlineTexts(
  redlines: TeachTaskApprovalRedlines,
  t: Translate,
): readonly string[] {
  const lines: string[] = [];
  if (redlines.confirmExternalSend) lines.push(t(m.redlineExternalSend));
  if (redlines.confirmFormSubmit) lines.push(t(m.redlineFormSubmit));
  if (redlines.confirmPayment) lines.push(t(m.redlinePayment));
  if (redlines.confirmDestructive) lines.push(t(m.redlineDestructive));
  for (const custom of redlines.customRules) {
    const clean = sanitizePromptMarkdownText(custom);
    if (clean) lines.push(clean);
  }
  return lines;
}

/**
 * Serializes a Teach-a-Task 6-section Skill Draft into LingerX-compliant
 * SKILL.md with YAML frontmatter and fail-closed secret redaction.
 */
export function serializeDraftToSkillMarkdown(
  draft: TeachTaskSkillDraft,
  t: Translate,
): string {
  const safeSlug = deriveValidSkillSlug(draft.slug || draft.title);
  const safeDescription = sliceUnicodeCodePoints(
    sanitizePromptMarkdownText(
      draft.summary || draft.title || t(m.defaultSkillSummary),
    ),
    MAX_SKILL_DESCRIPTION_LENGTH,
  );
  const version = `1.0.${Math.max(0, Math.floor(draft.versionMinor))}`;

  const safeTitle = sanitizePromptMarkdownText(draft.title) || safeSlug;
  const safeScenario =
    sanitizePromptMarkdownText(draft.scenarioAndTriggers) ||
    t(m.defaultScenarioGeneric);

  const accountsBlock =
    draft.requiredAccounts.length > 0
      ? draft.requiredAccounts
          .map((item) => {
            const label = sanitizePromptMarkdownText(item.label);
            const placeholder =
              sanitizePromptMarkdownText(item.placeholder) ||
              TEACH_TASK_MASK_PLACEHOLDER;
            const note = sanitizePromptMarkdownText(item.note);
            return `- **${label}**: \`${placeholder}\`${note ? ` — ${note}` : ""}`;
          })
          .join("\n")
      : `- ${t(m.section2Empty)}`;

  const stepsBlock = draft.steps
    .map((step, index) => {
      const heading = sanitizePromptMarkdownText(step.title);
      const detail = sanitizePromptMarkdownText(step.detail);
      const scrubbedUrl = step.url
        ? sanitizePromptMarkdownText(scrubUrlForTrajectory(step.url) ?? "")
        : "";
      const urlNote = scrubbedUrl ? ` (${scrubbedUrl})` : "";
      const maskNote = step.masked ? ` [${TEACH_TASK_MASK_PLACEHOLDER}]` : "";
      return `${index + 1}. **${heading}**${maskNote}${urlNote}${detail ? `\n   - ${detail}` : ""}`;
    })
    .join("\n");

  const successBlock = (
    draft.successCriteria.length > 0
      ? draft.successCriteria
      : [t(m.defaultSuccessCriterion1)]
  )
    .map((line) => `- [ ] ${sanitizePromptMarkdownText(line)}`)
    .join("\n");

  const fallbackBlock = (
    draft.fallbackHandling.length > 0
      ? draft.fallbackHandling
      : [t(m.defaultFallback1)]
  )
    .map((line) => `- ${sanitizePromptMarkdownText(line)}`)
    .join("\n");

  const redlines = listActiveRedlineTexts(draft.approvalRedlines, t);
  const redlinesBlock = (
    redlines.length > 0 ? redlines : [t(m.redlineExternalSend)]
  )
    .map((line) => `- [x] ${sanitizePromptMarkdownText(line)}`)
    .join("\n");

  const body = [
    `# ${safeTitle}`,
    "",
    `## ${t(m.mdHeadingScenario)}`,
    safeScenario,
    "",
    `## ${t(m.mdHeadingAccounts)}`,
    accountsBlock,
    "",
    `## ${t(m.mdHeadingSteps)}`,
    stepsBlock,
    "",
    `## ${t(m.mdHeadingSuccess)}`,
    successBlock,
    "",
    `## ${t(m.mdHeadingFallback)}`,
    fallbackBlock,
    "",
    `## ${t(m.mdHeadingRedlines)}`,
    redlinesBlock,
    "",
    "---",
    t(m.mdFooterNote, { placeholder: TEACH_TASK_MASK_PLACEHOLDER }),
  ].join("\n");

  return [
    "---",
    `name: ${safeSlug}`,
    `description: ${JSON.stringify(safeDescription)}`,
    `version: ${JSON.stringify(version)}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
}

export async function saveTeachTaskSkillAndMirror(input: {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
  readonly draft: TeachTaskSkillDraft;
  readonly t: Translate;
}): Promise<{
  readonly savedSkill: TeachTaskSavedSkillInfo;
  readonly nextVersionMinor: number;
  readonly slug: string;
}> {
  const { client, queryClient, tenantId, draft, t } = input;
  const agentActorId = draft.targetAgentActorId.trim();
  if (!agentActorId) {
    throw new Error(t(m.draftNoAgentError));
  }

  const slug = deriveValidSkillSlug(draft.slug || draft.title);
  let attemptMinor = Math.max(0, draft.versionMinor);
  let binding;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const markdown = serializeDraftToSkillMarkdown(
      { ...draft, slug, versionMinor: attemptMinor },
      t,
    );
    const file = new File([markdown], "SKILL.md", { type: "text/markdown" });
    try {
      binding = await uploadAgentSkillPackage(
        client,
        tenantId,
        agentActorId,
        file,
      );
      break;
    } catch (error) {
      if (
        error instanceof TeamHubError &&
        error.code === "SKILL_MANIFEST_IMMUTABLE" &&
        attempt < 2
      ) {
        attemptMinor += 1;
        continue;
      }
      throw error;
    }
  }

  if (!binding) {
    throw new Error(t(m.draftSaveErrorFallback));
  }

  await invalidateSkillQueries(queryClient, tenantId, agentActorId);

  let vaultMirrorSynced = false;
  let vaultMirrorRelativePath: string | undefined;
  try {
    const vaultClient = createVaultMirrorClient();
    await vaultClient.syncNow(tenantId);
    vaultMirrorSynced = true;
    const tree = await vaultClient
      .getTree(tenantId, { agentId: agentActorId })
      .catch(() => null);
    const skillEntry = tree?.entries?.find(
      (entry) =>
        entry.relative_path.endsWith(`/skills/${slug}/SKILL.md`) ||
        entry.relative_path.includes(`/skills/${slug}/`),
    );
    vaultMirrorRelativePath =
      skillEntry?.relative_path ??
      `agents/${agentActorId}/skills/${slug}/SKILL.md`;
  } catch {
    // TeamHub already scheduled an async mirror sync on upload.
  }

  return {
    slug,
    nextVersionMinor: attemptMinor + 1,
    savedSkill: {
      skillId: binding.skill.skill_id,
      skillSlug: slug,
      manifestVersion: binding.skill.manifest_version,
      agentActorId,
      savedAtIso: new Date().toISOString(),
      vaultMirrorSynced,
      ...(vaultMirrorRelativePath ? { vaultMirrorRelativePath } : {}),
    },
  };
}

/**
 * Optionally asks Another Me or the current Assistant (in a stealth Side Chat)
 * to refine the already-masked Skill draft wording. Never sends raw secrets.
 */
export async function refineDraftWithAssistant(input: {
  readonly client: TeamHubClient;
  readonly roomId: string;
  readonly draft: TeachTaskSkillDraft;
  readonly t: Translate;
  readonly pollTimeoutMs?: number;
}): Promise<{
  readonly refined: boolean;
  readonly draft: TeachTaskSkillDraft;
  readonly assistantNote?: string;
}> {
  const { client, roomId, draft, t } = input;
  const timeoutMs = input.pollTimeoutMs ?? 12_000;
  const markdown = serializeDraftToSkillMarkdown(draft, t);
  const fencedDraft = wrapUntrustedTeachTaskContext(
    markdown,
    "teach_task_skill_draft",
  );
  const prompt = [
    "Refine this locally recorded personal Skill draft so it is clear, concise, and easy for a non-technical user to read.",
    "Keep all 6 sections intact and keep every {{vault_or_user_input}} placeholder unchanged.",
    "Return ONLY valid JSON with optional keys: title, summary, scenarioAndTriggers, successCriteria (string[]), fallbackHandling (string[]).",
    "",
    fencedDraft,
  ].join("\n");

  const sideChat = await runTeachTaskSideChatPrompt({
    client,
    roomId,
    prompt,
    targetAgentActorId: draft.targetAgentActorId || undefined,
    pollTimeoutMs: timeoutMs,
    pollIntervalMs: 900,
  });
  if (!sideChat?.replyText) {
    return { refined: false, draft };
  }

  const parsed = tryParseRefinementJson(sideChat.replyText);
  if (!parsed) {
    return {
      refined: false,
      draft,
      assistantNote: redactInlineSecrets(
        sliceUnicodeCodePoints(sideChat.replyText, 400),
      ),
    };
  }
  return {
    refined: true,
    draft: {
      ...draft,
      ...(parsed.title
        ? { title: sanitizePromptMarkdownText(parsed.title) }
        : {}),
      ...(parsed.summary
        ? { summary: sanitizePromptMarkdownText(parsed.summary) }
        : {}),
      ...(parsed.scenarioAndTriggers
        ? {
            scenarioAndTriggers: sanitizePromptMarkdownText(
              parsed.scenarioAndTriggers,
            ),
          }
        : {}),
      ...(parsed.successCriteria?.length
        ? {
            successCriteria: parsed.successCriteria.map((line) =>
              sanitizePromptMarkdownText(line),
            ),
          }
        : {}),
      ...(parsed.fallbackHandling?.length
        ? {
            fallbackHandling: parsed.fallbackHandling.map((line) =>
              sanitizePromptMarkdownText(line),
            ),
          }
        : {}),
      updatedAtIso: new Date().toISOString(),
    },
  };
}

function tryParseRefinementJson(raw: string): {
  readonly title?: string;
  readonly summary?: string;
  readonly scenarioAndTriggers?: string;
  readonly successCriteria?: readonly string[];
  readonly fallbackHandling?: readonly string[];
} | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const candidate = (fenced?.[1] ?? raw).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<
      string,
      unknown
    >;
    const toStringList = (value: unknown): string[] | undefined =>
      Array.isArray(value)
        ? value
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
            .slice(0, 8)
        : undefined;
    return {
      ...(typeof parsed.title === "string" && parsed.title.trim()
        ? { title: sliceUnicodeCodePoints(parsed.title.trim(), 120) }
        : {}),
      ...(typeof parsed.summary === "string" && parsed.summary.trim()
        ? { summary: sliceUnicodeCodePoints(parsed.summary.trim(), 300) }
        : {}),
      ...(typeof parsed.scenarioAndTriggers === "string" &&
      parsed.scenarioAndTriggers.trim()
        ? {
            scenarioAndTriggers: sliceUnicodeCodePoints(
              parsed.scenarioAndTriggers.trim(),
              500,
            ),
          }
        : {}),
      ...(toStringList(parsed.successCriteria)
        ? { successCriteria: toStringList(parsed.successCriteria) }
        : {}),
      ...(toStringList(parsed.fallbackHandling)
        ? { fallbackHandling: toStringList(parsed.fallbackHandling) }
        : {}),
    };
  } catch {
    return null;
  }
}

export function buildAutomationPrefillFromDraft(input: {
  readonly draft: TeachTaskSkillDraft;
  readonly preferredRoomId?: string;
  readonly t: Translate;
}): TeachTaskAutomationPrefill {
  const { draft, preferredRoomId, t } = input;
  const slug =
    draft.savedSkill?.skillSlug ??
    deriveValidSkillSlug(draft.slug || draft.title);
  const redlines = listActiveRedlineTexts(draft.approvalRedlines, t);
  const redlineSummary = redlines.join("; ");
  const safeTitle = sanitizePromptMarkdownText(draft.title) || slug;
  const instructionLines = [
    t(m.automationPrefillInstructionIntro, {
      slug,
      title: safeTitle,
    }),
  ];
  if (redlineSummary) {
    instructionLines.push(
      t(m.automationPrefillRedlinesLine, { redlines: redlineSummary }),
    );
  }

  return {
    draftId: draft.id,
    skillTitle: safeTitle,
    skillSlug: slug,
    ...(draft.savedSkill?.skillId ? { skillId: draft.savedSkill.skillId } : {}),
    ...(draft.targetAgentActorId
      ? { targetAgentActorId: draft.targetAgentActorId }
      : {}),
    ...(preferredRoomId ? { preferredRoomId } : {}),
    instruction: instructionLines.join("\n"),
    recommendedMode: "recurring",
    passedDryRunCount: draft.passedDryRunCount,
    approvalSummary: redlineSummary,
    createdAtMs: Date.now(),
  };
}
