import { TeamHubError } from "@/features/teamhub/teamhub-error";

const ROLLBACK_INVOCATION_PATTERN = /^wiki_rollback_v([1-9][0-9]*)$/u;

export interface WikiRollbackProvenance {
  restoredFromVersionNumber: number;
}

export type WikiRollbackConflict =
  | {
      kind: "version_conflict";
      currentVersionId?: string;
      currentVersionNumber?: number;
    }
  | {
      kind: "refresh_in_progress";
    };

export interface WikiRollbackSettledOutcome {
  status: "restored" | "already_current";
  previousVersionId: string;
  previousVersionNumber: number;
  restoredFromVersionId: string;
  restoredFromVersionNumber: number;
  newVersionId: string;
  newVersionNumber: number;
  wikiRevisionId: string;
}

export type WikiRollbackViewMode = "everyday" | "engineering";

/**
 * Parses `document_versions.source_invocation_id` for lossless rollback
 * provenance tags (`wiki_rollback_v<N>`).
 */
export function parseRollbackProvenance(
  sourceInvocationId: string | null | undefined,
): WikiRollbackProvenance | null {
  if (typeof sourceInvocationId !== "string") return null;
  const trimmed = sourceInvocationId.trim();
  if (!trimmed) return null;
  const match = ROLLBACK_INVOCATION_PATTERN.exec(trimmed);
  if (!match) return null;
  const restoredFromVersionNumber = Number.parseInt(match[1] ?? "", 10);
  if (
    !Number.isSafeInteger(restoredFromVersionNumber) ||
    restoredFromVersionNumber < 1
  ) {
    return null;
  }
  return { restoredFromVersionNumber };
}

/**
 * Generates an Idempotency-Key matching TeamHub's `^[A-Za-z0-9._:-]{8,128}$`
 * contract for a single rollback attempt.
 */
export function createRollbackIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `wiki-rb-${crypto.randomUUID()}`;
  }
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `wiki-rb-${suffix}`;
}

/**
 * Classifies structured 409 rollback conflicts from TeamHub error codes and
 * details without matching human-readable error prose.
 */
export function classifyWikiRollbackConflict(
  error: unknown,
): WikiRollbackConflict | null {
  if (!(error instanceof TeamHubError) || error.status !== 409) {
    return null;
  }
  if (error.code === "WIKI_REFRESH_IN_PROGRESS") {
    return { kind: "refresh_in_progress" };
  }
  if (error.code === "DOCUMENT_VERSION_CONFLICT") {
    const currentVersionId = error.details?.find(
      (detail) => detail.field === "expected_current_version_id",
    )?.reason;
    const rawVersionNumber = error.details?.find(
      (detail) => detail.field === "current_version_number",
    )?.reason;
    const parsedVersionNumber =
      rawVersionNumber !== undefined
        ? Number.parseInt(rawVersionNumber, 10)
        : Number.NaN;
    return {
      kind: "version_conflict",
      currentVersionId:
        currentVersionId && currentVersionId.length > 0
          ? currentVersionId
          : undefined,
      currentVersionNumber:
        Number.isSafeInteger(parsedVersionNumber) && parsedVersionNumber >= 1
          ? parsedVersionNumber
          : undefined,
    };
  }
  return null;
}

/** Returns a finite version number or the supplied fallback. */
export function safeRollbackVersionNumber(
  value: unknown,
  fallback = 0,
): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Formats a version number safely for UI copy without rendering null/NaN. */
export function formatRollbackVersionNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : "\u2014";
}

/** Returns a short lowercase prefix of a content SHA-256 for Engineering view. */
export function shortContentDigest(sha256: string | null | undefined): string {
  if (typeof sha256 !== "string") return "";
  const trimmed = sha256.trim();
  return trimmed.length > 12 ? trimmed.slice(0, 12) : trimmed;
}
