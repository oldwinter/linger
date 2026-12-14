import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData, idempotencyHeader } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  TeamHubTransportError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

import type {
  CrewActionError,
  CrewApplyResponse,
  CrewDiagnoseAcceptedResponse,
  CrewDiagnoseCancelResponse,
  CrewDiagnoseResponse,
  CrewDryRunResponse,
  CrewFeedbackResponse,
  CrewOverview,
  CrewPreferences,
  CrewRevisionReview,
  CrewSuggestionActionResponse,
  CrewUndoResponse,
} from "./crew-model";

export type CrewDiagnoseInput = components["schemas"]["CrewDiagnoseRequest"];
export type CrewDiagnoseCancelInput =
  components["schemas"]["CrewDiagnoseCancelRequest"];
export type CrewStartDiagnosisResult =
  | {
      readonly kind: "accepted";
      readonly response: CrewDiagnoseAcceptedResponse;
    }
  | {
      readonly kind: "completed";
      readonly response: CrewDiagnoseResponse;
    };
export type CrewDryRunInput = components["schemas"]["CrewDryRunRequest"];
export type CrewApplyInput = components["schemas"]["CrewApplyRequest"];
export type CrewSuggestionActionInput =
  components["schemas"]["CrewSuggestionActionRequest"];
export type CrewUndoInput = components["schemas"]["CrewUndoRequest"];
export type CrewFeedbackInput = components["schemas"]["CrewFeedbackRequest"];
export type CrewPreferencesUpdateInput =
  components["schemas"]["CrewPreferencesUpdateRequest"];

/**
 * Strictly typed TeamHub Crew API seam aligned 1:1 to `crew-contract.md` and
 * `@linger/wire-contracts/teamhub-public/types` (`e5369fe19`).
 */
export interface CrewApiAdapter {
  getOverview(tenantId: string, signal?: AbortSignal): Promise<CrewOverview>;
  diagnose(
    tenantId: string,
    body?: CrewDiagnoseInput,
    signal?: AbortSignal,
  ): Promise<CrewDiagnoseResponse>;
  startDiagnosis?(
    tenantId: string,
    body?: CrewDiagnoseInput,
    signal?: AbortSignal,
  ): Promise<CrewStartDiagnosisResult>;
  cancelDiagnosis?(
    tenantId: string,
    body?: CrewDiagnoseCancelInput,
  ): Promise<CrewDiagnoseCancelResponse>;
  dryRun(
    tenantId: string,
    body: CrewDryRunInput,
    signal?: AbortSignal,
  ): Promise<CrewDryRunResponse>;
  applySuggestion(
    tenantId: string,
    suggestionId: string,
    body: CrewApplyInput,
    idempotencyKey: string,
  ): Promise<CrewApplyResponse>;
  actOnSuggestion(
    tenantId: string,
    suggestionId: string,
    body: CrewSuggestionActionInput,
  ): Promise<CrewSuggestionActionResponse>;
  undoRevision(
    tenantId: string,
    revisionId: string,
    body: CrewUndoInput,
    idempotencyKey: string,
  ): Promise<CrewUndoResponse>;
  getRevisionReview(
    tenantId: string,
    revisionId: string,
    signal?: AbortSignal,
  ): Promise<CrewRevisionReview>;
  submitRevisionFeedback(
    tenantId: string,
    revisionId: string,
    body: CrewFeedbackInput,
  ): Promise<CrewFeedbackResponse>;
  updatePreferences(
    tenantId: string,
    body: CrewPreferencesUpdateInput,
  ): Promise<CrewPreferences>;
}

/**
 * Maps every machine-readable error code in `crew-contract.md` §4 into a
 * structured UI recovery category so clients never fake success.
 */
export function classifyCrewError(error: unknown): CrewActionError {
  if (error instanceof TeamHubTransportError) {
    return { kind: "network", retryable: true };
  }
  if (error instanceof TeamHubError) {
    const code = error.code.toUpperCase();
    switch (code) {
      case "CREW_VERSION_CONFLICT":
        return {
          code,
          kind: "stale_revision",
          message: error.message,
          retryable: false,
        };
      case "CREW_SUGGESTION_EXPIRED":
        return {
          code,
          kind: "expired",
          message: error.message,
          retryable: false,
        };
      case "CREW_SUGGESTION_STALE":
        return {
          code,
          kind: "stale_suggestion",
          message: error.message,
          retryable: false,
        };
      case "CREW_HELPER_ARCHIVED":
        return {
          code,
          kind: "helper_archived",
          message: error.message,
          retryable: false,
        };
      case "CREW_HELPER_UNAVAILABLE":
        return {
          code,
          kind: "helper_unavailable",
          message: error.message,
          retryable: false,
        };
      case "CREW_UNDO_CONFLICT":
        return {
          code,
          kind: "undo_conflict",
          message: error.message,
          retryable: false,
        };
      case "CREW_REVISION_ALREADY_UNDONE":
        return {
          code,
          kind: "already_undone",
          message: error.message,
          retryable: false,
        };
      case "CREW_DIAGNOSIS_INVALID_OUTPUT":
        return {
          code,
          kind: "diagnosis_invalid",
          message: error.message,
          retryable: true,
        };
      case "CREW_MODEL_UNCONFIGURED":
        return {
          code,
          kind: "model_unconfigured",
          message: error.message,
          retryable: false,
        };
      case "CREW_COMPUTER_OFFLINE":
        return {
          code,
          kind: "computer_offline",
          message: error.message,
          retryable: true,
        };
      case "CREW_RUNTIME_UNAVAILABLE":
        return {
          code,
          kind: "runtime_unavailable",
          message: error.message,
          retryable: true,
        };
      case "CREW_DIAGNOSIS_TIMEOUT":
        return {
          code,
          kind: "diagnosis_timeout",
          message: error.message,
          retryable: true,
        };
      case "CREW_DIAGNOSIS_CANCELLED":
        return {
          code,
          kind: "diagnosis_cancelled",
          message: error.message,
          retryable: true,
        };
      case "IDEMPOTENCY_KEY_REUSED":
        return {
          code,
          kind: "conflict",
          message: error.message,
          retryable: false,
        };
    }
    if (error.status === 409) {
      return {
        code,
        kind: "conflict",
        message: error.message,
        retryable: false,
      };
    }
    if (error.status === 401 || error.status === 403) {
      return {
        code,
        kind: "unauthorized",
        message: error.message,
        retryable: false,
      };
    }
    if (error.status >= 500 || error.status === 0) {
      return { code, kind: "network", message: error.message, retryable: true };
    }
    return { code, kind: "unknown", message: error.message, retryable: false };
  }
  return {
    kind: "unknown",
    message: error instanceof Error ? error.message : undefined,
    retryable: false,
  };
}

/**
 * Maps a sanitized server `diagnosis_job.error_code` / `error_message` pair
 * into the same structured `CrewActionError` union used for direct responses.
 */
export function classifyCrewDiagnosisJobError(
  errorCode: string | undefined,
  errorMessage: string | undefined,
): CrewActionError {
  const code = (errorCode ?? "").trim().toUpperCase();
  const message = errorMessage?.trim() || undefined;
  switch (code) {
    case "CREW_DIAGNOSIS_TIMEOUT":
      return { code, kind: "diagnosis_timeout", message, retryable: true };
    case "CREW_DIAGNOSIS_CANCELLED":
      return { code, kind: "diagnosis_cancelled", message, retryable: true };
    case "CREW_DIAGNOSIS_INVALID_OUTPUT":
      return { code, kind: "diagnosis_invalid", message, retryable: true };
    case "CREW_MODEL_UNCONFIGURED":
      return { code, kind: "model_unconfigured", message, retryable: false };
    case "CREW_COMPUTER_OFFLINE":
      return { code, kind: "computer_offline", message, retryable: true };
    case "CREW_RUNTIME_UNAVAILABLE":
      return { code, kind: "runtime_unavailable", message, retryable: true };
    case "CREW_SUGGESTION_STALE":
      return { code, kind: "stale_suggestion", message, retryable: true };
    case "CREW_HELPER_ARCHIVED":
      return { code, kind: "helper_archived", message, retryable: true };
    case "CREW_HELPER_UNAVAILABLE":
      return { code, kind: "helper_unavailable", message, retryable: true };
    default:
      return {
        code: code || undefined,
        kind: "network",
        message,
        retryable: true,
      };
  }
}

/**
 * Generates an `8..128` character Idempotency-Key header value for mutating
 * Crew endpoints (`apply`, `undo`, `dispatch`).
 */
export function createCrewIdempotencyKey(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function createTeamHubCrewAdapter(
  client: Pick<TeamHubClient, "api">,
): CrewApiAdapter {
  return {
    getOverview(tenantId, signal) {
      return teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/crew/overview", {
          params: { path: { tenantId } },
          signal,
        }),
      );
    },

    async diagnose(tenantId, body, signal) {
      const data = await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/crew/diagnose", {
          body: body ?? {},
          params: { path: { tenantId } },
          signal,
        }),
      );
      return data as CrewDiagnoseResponse;
    },

    async startDiagnosis(tenantId, body, signal) {
      try {
        const data = await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/crew/diagnose", {
            body: { ...(body ?? {}), async: true },
            params: { path: { tenantId } },
            signal,
          }),
        );
        if (data && typeof data === "object" && "diagnosis_job" in data) {
          return {
            kind: "accepted",
            response: data,
          };
        }
        return {
          kind: "completed",
          response: data,
        };
      } catch (error) {
        // Mixed-version compatibility: older TeamHub servers reject unknown
        // `async` field with 400 INVALID_REQUEST; transparently fall back once
        // to the synchronous diagnosis payload without `async`.
        if (
          error instanceof TeamHubError &&
          error.status === 400 &&
          error.code.toUpperCase() === "INVALID_REQUEST"
        ) {
          const syncBody = { ...(body ?? {}) };
          delete syncBody.async;
          const data = await teamHubData(
            client.api.POST("/v0/tenants/{tenantId}/crew/diagnose", {
              body: syncBody,
              params: { path: { tenantId } },
              signal,
            }),
          );
          return {
            kind: "completed",
            response: data as CrewDiagnoseResponse,
          };
        }
        throw error;
      }
    },

    async cancelDiagnosis(tenantId, body) {
      try {
        return await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/crew/diagnose/cancel", {
            body: body ?? {},
            params: { path: { tenantId } },
          }),
        );
      } catch (error) {
        if (error instanceof TeamHubError && error.status === 404) {
          return { cancelled: false };
        }
        throw error;
      }
    },

    dryRun(tenantId, body, signal) {
      return teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/crew/dry-run", {
          body,
          params: { path: { tenantId } },
          signal,
        }),
      );
    },

    applySuggestion(tenantId, suggestionId, body, idempotencyKey) {
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/apply",
          {
            body,
            params: {
              header: idempotencyHeader(idempotencyKey),
              path: { suggestionId, tenantId },
            },
          },
        ),
      );
    },

    actOnSuggestion(tenantId, suggestionId, body) {
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/crew/suggestions/{suggestionId}/action",
          {
            body,
            params: { path: { suggestionId, tenantId } },
          },
        ),
      );
    },

    undoRevision(tenantId, revisionId, body, idempotencyKey) {
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/undo",
          {
            body,
            params: {
              header: idempotencyHeader(idempotencyKey),
              path: { revisionId, tenantId },
            },
          },
        ),
      );
    },

    getRevisionReview(tenantId, revisionId, signal) {
      return teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/review",
          {
            params: { path: { revisionId, tenantId } },
            signal,
          },
        ),
      );
    },

    submitRevisionFeedback(tenantId, revisionId, body) {
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/crew/revisions/{revisionId}/feedback",
          {
            body,
            params: { path: { revisionId, tenantId } },
          },
        ),
      );
    },

    updatePreferences(tenantId, body) {
      return teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/crew/preferences", {
          body,
          params: { path: { tenantId } },
        }),
      );
    },
  };
}
