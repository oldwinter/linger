import {
  formatCatalogDiagnostic,
  type StructuredCatalogDiagnosticCode,
} from "@/features/local-computer/runtime-diagnostics-lingerx";
import type {
  TeamHubLocalRuntimeType,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { agentAvailabilityMessages } from "./agent-availability.messages";
import { agentInfoMessages } from "./agent-info.messages";

type Availability = TeamHubTenantAgentAvailabilitySnapshot["availability"];
type AvailabilityReason = NonNullable<Availability["reason"]>;

export interface AvailabilityDiagnosticContext {
  readonly error_code?: string;
  readonly message?: string;
  readonly runtime_type?: TeamHubLocalRuntimeType;
  readonly status?: string;
}

export type ResolvedAvailabilitySummary =
  | {
      readonly code: StructuredCatalogDiagnosticCode;
      readonly kind: "catalog_diagnostic";
      readonly rawDiagnostic: string | undefined;
      readonly stale: boolean;
      readonly text: string;
    }
  | {
      readonly kind: "empty_model_catalog";
      readonly rawDiagnostic: string | undefined;
      readonly text: string;
    }
  | {
      readonly kind: "standard";
      readonly text: string;
    };

// TeamHub words the same states in English in `label` and the summary.
const labels: Record<AvailabilityReason, Message<string>> = {
  online: agentInfoMessages.online,
  status_unavailable: agentAvailabilityMessages.statusUnavailable,
  reconnecting: agentAvailabilityMessages.reconnecting,
  authentication_required: agentAvailabilityMessages.offline,
  waiting_for_computer: agentAvailabilityMessages.offline,
  runtime_not_installed: agentAvailabilityMessages.needsAttention,
  runtime_incompatible: agentAvailabilityMessages.needsAttention,
  runtime_error: agentAvailabilityMessages.needsAttention,
};

// `runtime_error` keeps the Runtime's own diagnostic unless a recognized
// empty-model-catalog diagnostic is localized on the client.
const summaries: Partial<Record<AvailabilityReason, Message<string>>> = {
  authentication_required: agentAvailabilityMessages.authenticationRequired,
  waiting_for_computer: agentAvailabilityMessages.waitingForComputer,
  runtime_not_installed: agentAvailabilityMessages.runtimeNotInstalled,
  runtime_incompatible: agentAvailabilityMessages.runtimeIncompatible,
};

function knownReason(reason: string | undefined) {
  return reason !== undefined && Object.hasOwn(labels, reason)
    ? (reason as AvailabilityReason)
    : undefined;
}

/**
 * The status label. A reason this client does not know, or a TeamHub that
 * sends none, falls back to the English label TeamHub sent.
 */
export function availabilityLabel(
  availability: Pick<Availability, "label" | "reason" | "status">,
  t: Translate,
): string {
  const reason = knownReason(availability.reason);
  if (reason) return t(labels[reason]);
  if (availability.status === "online") {
    return !availability.label || availability.label === "Online"
      ? t(agentInfoMessages.online)
      : availability.label;
  }
  if (
    availability.status === "offline" &&
    (!availability.label || availability.label === "Offline")
  ) {
    return t(agentAvailabilityMessages.offline);
  }
  return availability.label;
}

/**
 * Resolves why the Agent has its status, localizing recognized empty-model-
 * catalog diagnostics while preserving the raw diagnostic for optional details.
 */
export function resolveAvailabilitySummary(
  availability: Pick<Availability, "current_activity" | "reason"> &
    Partial<Pick<Availability, "status">>,
  t: Translate,
  localRuntime?: AvailabilityDiagnosticContext,
): ResolvedAvailabilitySummary | undefined {
  const reason = knownReason(availability.reason);
  const message = reason ? summaries[reason] : undefined;
  if (message) {
    return { kind: "standard", text: t(message) };
  }
  const rawSummary = availability.current_activity?.summary;
  const isHealthyOrTransient =
    availability.status === "online" ||
    reason === "online" ||
    reason === "reconnecting" ||
    reason === "status_unavailable";
  const isCatalogStale =
    localRuntime?.status === "ready" &&
    localRuntime.error_code === "RUNTIME_CATALOG_STALE";
  if (!isHealthyOrTransient || isCatalogStale) {
    const catalogDiagnostic = formatCatalogDiagnostic(
      {
        availabilityReason: availability.reason,
        errorCode: localRuntime?.error_code,
        message: rawSummary ?? localRuntime?.message,
        runtimeStatus:
          localRuntime?.status ??
          (availability.status === "error" ? "error" : undefined),
        runtimeType: localRuntime?.runtime_type,
      },
      t,
    );
    if (catalogDiagnostic) {
      if (catalogDiagnostic.code) {
        return {
          code: catalogDiagnostic.code,
          kind: "catalog_diagnostic",
          rawDiagnostic: catalogDiagnostic.rawDiagnostic,
          stale: catalogDiagnostic.stale,
          text: catalogDiagnostic.message,
        };
      }
      return {
        kind: "empty_model_catalog",
        rawDiagnostic: catalogDiagnostic.rawDiagnostic,
        text: catalogDiagnostic.message,
      };
    }
  }
  return rawSummary ? { kind: "standard", text: rawSummary } : undefined;
}

/** Why the Agent has its status, falling back to TeamHub's English summary. */
export function availabilitySummary(
  availability: Pick<Availability, "current_activity" | "reason"> &
    Partial<Pick<Availability, "status">>,
  t: Translate,
  localRuntime?: AvailabilityDiagnosticContext,
): string | undefined {
  return resolveAvailabilitySummary(availability, t, localRuntime)?.text;
}
