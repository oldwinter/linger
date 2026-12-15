// Web privacy adapter for Local Teach-a-Task delegating to the shared
// fail-closed @linger/service-kit/teach-task-privacy and prompt-fence engines.
import {
  DEFAULT_UNTRUSTED_DATA_NOTICE,
  neutralizeFenceTags,
  wrapUntrustedData,
} from "@linger/service-kit/prompt-fence";
import {
  classifyTeachTaskMaskReason,
  containsTeachTaskSecretPattern,
  detectTeachTaskRiskFlags,
  redactTeachTaskInlineSecrets,
  sanitizeTeachTaskStepShared,
  scrubTeachTaskUrlShared,
  type RawTeachStepPrivacyInputShared,
  type SanitizedTeachStepPrivacyResultShared,
} from "@linger/service-kit/teach-task-privacy";

export type RawClientStepInput = RawTeachStepPrivacyInputShared;
export type SanitizedClientStepResult = SanitizedTeachStepPrivacyResultShared;

export function containsSecretPattern(text: string): boolean {
  return containsTeachTaskSecretPattern(text);
}

export function redactInlineSecrets(text: string): string {
  return redactTeachTaskInlineSecrets(text);
}

export function scrubUrlForTrajectory(rawUrl?: string): string | undefined {
  return scrubTeachTaskUrlShared(rawUrl);
}

/**
 * Fail-closed sanitization for any untrusted recorded DOM text, page title,
 * URL, custom redline, or sample input embedded into SKILL.md or LLM prompts:
 * - Redacts inline secrets
 * - Neutralizes reserved XML prompt-delimiter tags (`<system-reminder>`,
 *   `</untrusted_data>`, etc.) via `neutralizeFenceTags`
 * - Neutralizes Markdown heading prefixes (`#`, `##`, ...) and collapses line
 *   breaks so page text cannot inject fake SKILL.md sections or frontmatter
 * - Escapes backticks and triple-tilde code fences so untrusted text cannot
 *   break out of code spans or fenced prompt blocks (#1517).
 */
export function sanitizePromptMarkdownText(raw: string): string {
  let clean = redactTeachTaskInlineSecrets(raw);
  clean = neutralizeFenceTags(clean);
  clean = clean.replace(
    /(^|[\r\n\u2028\u2029])([ \t]*)(#{1,6})(?=[ \t]|$)/gu,
    (_match, br: string, ws: string, hashes: string) =>
      `${br}${ws}${hashes
        .split("")
        .map((ch) => `\\${ch}`)
        .join("")}`,
  );
  clean = clean.replace(/(?<=^|\s)(#{2,6})(?=\s)/gu, (hashes) =>
    hashes
      .split("")
      .map((ch) => `\\${ch}`)
      .join(""),
  );
  clean = clean.replace(/[\r\n\u2028\u2029]+/gu, " ");
  clean = clean.replace(/`/gu, "\\`");
  clean = clean.replace(/~{3,}/gu, (run) =>
    run
      .split("")
      .map((ch) => `\\${ch}`)
      .join(""),
  );
  return clean.replace(/\s+/gu, " ").trim();
}

export function wrapUntrustedTeachTaskContext(
  content: string,
  source: string,
): string {
  return wrapUntrustedData(content, {
    source,
    notice: DEFAULT_UNTRUSTED_DATA_NOTICE,
  });
}

export function classifyClientMaskReason(
  input: Parameters<typeof classifyTeachTaskMaskReason>[0],
) {
  return classifyTeachTaskMaskReason(input);
}

export const detectClientRiskFlags = detectTeachTaskRiskFlags;

export function sanitizeClientTeachStep(
  raw: RawClientStepInput,
): SanitizedClientStepResult {
  return sanitizeTeachTaskStepShared(raw);
}
