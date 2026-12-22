import {
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  type LocalGatewayStatus,
} from "@/features/local-models/local-gateway-queries";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

export type PrivacyChannelStatus =
  | { readonly kind: "local" }
  | { readonly kind: "protected"; readonly via: "byok" | "gateway" }
  | { readonly kind: "direct"; readonly runtimeLabel: string }
  | { readonly kind: "mixed" };

const RUNTIME_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor CLI",
  dsh: "DeepSeek Harness",
  gemini: "Gemini CLI",
  hermes: "Hermes",
  opencode: "OpenCode",
  pi: "Pi",
};

const TIER1_PROXIABLE_RUNTIMES = new Set([
  "claude",
  "codex",
  "opencode",
  "dsh",
]);

export function runtimeDisplayLabel(runtimeType: string | undefined): string {
  if (!runtimeType) return "Cloud";
  return RUNTIME_DISPLAY_NAMES[runtimeType.toLowerCase()] ?? runtimeType;
}

/**
 * True when determining channel coverage for this runtime benefits from
 * checking the computer's Magpie local gateway takeover state.
 */
export function needsGatewayStatusForChannel(
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): boolean {
  const placement = runtime?.placement;
  if (!placement || placement.type !== "local") return false;
  const rt = placement.runtime_type?.toLowerCase();
  if (!rt) return false;
  if (TIER1_PROXIABLE_RUNTIMES.has(rt)) return true;
  if (rt === "pi") {
    const model = runtime?.model?.trim().toLowerCase() ?? "";
    if (
      isLocalLibraryPiModel(model) ||
      model === "localmodels/localmodels-agent" ||
      model === "localmodels-byok" ||
      model.startsWith("localmodels-byok/")
    ) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * True when determining channel coverage for a Pi agent requires consulting
 * the computer's active model-source mode (local vs BYOK vs subscription).
 */
export function needsModelSourceForChannel(
  runtime: TeamHubTenantAgent["runtime"] | undefined,
): boolean {
  const placement = runtime?.placement;
  if (!placement || placement.type !== "local") return false;
  if (placement.runtime_type?.toLowerCase() !== "pi") return false;
  const model = runtime?.model?.trim().toLowerCase() ?? "";
  if (
    isLocalLibraryPiModel(model) ||
    model === "localmodels/localmodels-agent" ||
    isExternalGatewayPiModel(model) ||
    model === "localmodels-byok" ||
    model.startsWith("localmodels-byok/")
  ) {
    return false;
  }
  return true;
}

/**
 * Resolves the truthful privacy transport coverage for the active Room.
 * Never claims Airlock proxy protection for local models (which never leave the
 * machine) or for Tier 2 / direct OAuth runtimes (such as Antigravity, Cursor,
 * Hermes, Gemini CLI, or non-proxied Claude/Codex).
 */
export function resolvePrivacyChannelStatus(input: {
  readonly directAgentRuntime?: TeamHubTenantAgent["runtime"];
  readonly gatewayStatus?: Pick<
    LocalGatewayStatus,
    "enabled" | "taken_over_runtimes"
  >;
  readonly modelSourceMode?: string;
}): PrivacyChannelStatus {
  const { directAgentRuntime, gatewayStatus, modelSourceMode } = input;
  if (!directAgentRuntime) {
    return { kind: "mixed" };
  }

  const placement = directAgentRuntime.placement;
  if (!placement || placement.type !== "local") {
    return { kind: "direct", runtimeLabel: "Cloud" };
  }

  const runtimeType = placement.runtime_type?.toLowerCase() ?? "";
  const model = directAgentRuntime.model?.trim().toLowerCase() ?? "";
  const gatewayEnabled = Boolean(gatewayStatus?.enabled);
  const takenOverRuntimes = Array.isArray(gatewayStatus?.taken_over_runtimes)
    ? gatewayStatus.taken_over_runtimes
    : [];

  if (runtimeType === "pi") {
    if (
      isLocalLibraryPiModel(model) ||
      model === "localmodels/localmodels-agent"
    ) {
      return { kind: "local" };
    }
    if (isExternalGatewayPiModel(model)) {
      return gatewayEnabled
        ? { kind: "protected", via: "gateway" }
        : { kind: "direct", runtimeLabel: "Pi" };
    }
    if (model === "localmodels-byok" || model.startsWith("localmodels-byok/")) {
      return { kind: "protected", via: "byok" };
    }
    if (modelSourceMode === "local") {
      return { kind: "local" };
    }
    if (modelSourceMode === "byok") {
      return { kind: "protected", via: "byok" };
    }
    if (
      gatewayEnabled &&
      takenOverRuntimes.some((rt) => rt.toLowerCase() === "pi")
    ) {
      return { kind: "protected", via: "gateway" };
    }
    return { kind: "direct", runtimeLabel: "Pi" };
  }

  if (TIER1_PROXIABLE_RUNTIMES.has(runtimeType)) {
    if (
      gatewayEnabled &&
      takenOverRuntimes.some((rt) => rt.toLowerCase() === runtimeType)
    ) {
      return { kind: "protected", via: "gateway" };
    }
    return { kind: "direct", runtimeLabel: runtimeDisplayLabel(runtimeType) };
  }

  // Tier 2 proprietary-auth runtimes (antigravity, cursor, hermes) and Gemini
  // (unsupported wire protocol under Airlock) always talk direct.
  return { kind: "direct", runtimeLabel: runtimeDisplayLabel(runtimeType) };
}
