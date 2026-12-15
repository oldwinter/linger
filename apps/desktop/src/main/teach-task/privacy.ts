// Desktop privacy adapter for Local Teach-a-Task delegating to
// @linger/service-kit/teach-task-privacy with Point & Chat sensitive-target
// and diagnostics-redaction hooks. Zero runtime "electron" imports.
import {
  classifyTeachTaskMaskReason,
  containsTeachTaskSecretPattern,
  detectTeachTaskRiskFlags,
  isSecureAccessibilityRole,
  isSensitiveAuthPage,
  isSensitiveAuthUrl,
  sanitizeTeachTaskStepShared,
  scrubTeachTaskUrlShared,
  type RawTeachStepPrivacyInputShared,
  type SanitizedTeachStepPrivacyResultShared,
  type TeachStepPrivacyHooks,
} from "@linger/service-kit/teach-task-privacy";

import { redactDiagnostics } from "../diagnostics-redaction.js";
import { isSensitivePrivacyTarget } from "../point-chat/context-envelope.js";

export type RawTeachStepPrivacyInput = RawTeachStepPrivacyInputShared;
export type SanitizedTeachStepPrivacyResult =
  SanitizedTeachStepPrivacyResultShared;

const DESKTOP_PRIVACY_HOOKS: TeachStepPrivacyHooks = {
  isSensitiveTarget: isSensitivePrivacyTarget,
  extraRedact: redactDiagnostics,
};

export const isSecureRole = isSecureAccessibilityRole;
export const scrubTeachTaskUrl = scrubTeachTaskUrlShared;
export const detectTeachStepRiskFlags = detectTeachTaskRiskFlags;
export { isSensitiveAuthPage, isSensitiveAuthUrl };

export function containsSecretValuePattern(value: string): boolean {
  return containsTeachTaskSecretPattern(value, redactDiagnostics);
}

export function classifyFieldMaskReason(
  input: Parameters<typeof classifyTeachTaskMaskReason>[0],
) {
  return classifyTeachTaskMaskReason(input, DESKTOP_PRIVACY_HOOKS);
}

export function sanitizeTeachTaskStep(
  raw: RawTeachStepPrivacyInput,
): SanitizedTeachStepPrivacyResult {
  return sanitizeTeachTaskStepShared(raw, DESKTOP_PRIVACY_HOOKS);
}
