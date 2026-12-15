// Web privacy adapter for Local Teach-a-Task delegating to the shared
// fail-closed @linger/service-kit/teach-task-privacy engine.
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
