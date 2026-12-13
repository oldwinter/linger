export const AIRGAP_CLOUD_MODEL_BLOCKED_CODE = "AIRGAP_CLOUD_MODEL_BLOCKED";

/** Checks structured error code or refusal metadata without matching user prose. */
export function isAirgapCloudModelBlockedFailure(input: {
  readonly code?: string | null;
  readonly detail?: string | null;
  readonly providerCode?: string | null;
  readonly reason?: string | null;
}): boolean {
  const fields = [input.code, input.providerCode, input.reason];
  if (
    fields.some(
      (value) =>
        value?.trim().toUpperCase() === AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
    )
  ) {
    return true;
  }
  return Boolean(
    input.detail?.toUpperCase().includes(AIRGAP_CLOUD_MODEL_BLOCKED_CODE),
  );
}
