import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";

import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import {
  findWritableGrant,
  type LocalComputer,
} from "../../members/agent-move-target";
import { reasoningEffortLabel } from "../../members/use-agent-model-selection";
import { composerUxMessages } from "./composer-ux.messages";

const POPOVER_WIDTH_PX = 264;
const POPOVER_ESTIMATED_HEIGHT_PX = 240;
const VIEWPORT_MARGIN_PX = 12;

const SIMPLE_EFFORT_LABEL_MESSAGES: Readonly<Record<string, Message>> = {
  auto: composerUxMessages.simpleEffortAuto,
  off: composerUxMessages.simpleEffortOff,
  none: composerUxMessages.simpleEffortOff,
  minimal: composerUxMessages.simpleEffortMinimal,
  low: composerUxMessages.simpleEffortLow,
  medium: composerUxMessages.simpleEffortMedium,
  high: composerUxMessages.simpleEffortHigh,
  xhigh: composerUxMessages.simpleEffortExtraHigh,
  max: composerUxMessages.simpleEffortMaximum,
  ultra: composerUxMessages.simpleEffortUltra,
  persistent: composerUxMessages.simpleEffortPersistent,
};

const EFFORT_DESCRIPTION_MESSAGES: Readonly<Record<string, Message>> = {
  auto: composerUxMessages.effortDescAuto,
  off: composerUxMessages.effortDescOff,
  none: composerUxMessages.effortDescOff,
  minimal: composerUxMessages.effortDescMinimal,
  low: composerUxMessages.effortDescLow,
  medium: composerUxMessages.effortDescMedium,
  high: composerUxMessages.effortDescHigh,
  xhigh: composerUxMessages.effortDescExtraHigh,
  max: composerUxMessages.effortDescMaximum,
  ultra: composerUxMessages.effortDescUltra,
  persistent: composerUxMessages.effortDescPersistent,
};

export interface ResolvedQuickReasoningCapabilities {
  readonly allowed: readonly TeamHubAgentReasoningEffort[];
  readonly computerId: string;
  readonly currentEffort: TeamHubAgentReasoningEffort;
  readonly defaultEffort?: TeamHubAgentReasoningEffort;
  readonly modelId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly workspaceGrantId: string;
}

export interface PopoverCoords {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
}

/**
 * Resolves whether the current direct Agent runtime genuinely advertises
 * switchable thinking-depth tiers (`allowed_reasoning_effort.length >= 2`).
 * Never fabricates tiers for models that omit or lock reasoning effort.
 */
export function resolveQuickReasoningCapabilities(
  registration: TeamHubTenantAgent,
  computers: readonly LocalComputer[] | undefined,
): ResolvedQuickReasoningCapabilities | null {
  const runtime = registration.runtime;
  const placement = runtime?.placement;
  if (
    !runtime ||
    !placement ||
    placement.type !== "local" ||
    !placement.computer_id ||
    !placement.runtime_type ||
    !runtime.model?.trim()
  ) {
    return null;
  }
  if (!Array.isArray(computers)) return null;

  const computer = computers.find(
    (item) => item.computer_id === placement.computer_id,
  );
  if (!computer || computer.upgrade_required) return null;

  const runtimes: readonly LocalComputer["runtimes"][number][] = Array.isArray(
    computer.runtimes,
  )
    ? computer.runtimes
    : [];
  const runtimeEntry = runtimes.find(
    (item) => item.type === placement.runtime_type && item.status === "ready",
  );
  const runtimeModels: readonly LocalComputer["runtimes"][number]["models"][number][] =
    Array.isArray(runtimeEntry?.models) ? runtimeEntry.models : [];
  if (runtimeModels.length === 0) return null;

  const selectedModel = findRuntimeModelMatch(
    runtimeModels,
    placement.runtime_type,
    runtime.model,
  );
  if (!selectedModel) return null;

  const rawAllowed = Array.isArray(selectedModel.allowed_reasoning_effort)
    ? selectedModel.allowed_reasoning_effort
    : [];
  const seen = new Set<string>();
  const allowed: TeamHubAgentReasoningEffort[] = [];
  for (const item of rawAllowed) {
    if (typeof item === "string" && item.trim().length > 0 && !seen.has(item)) {
      seen.add(item);
      allowed.push(item);
    }
  }
  if (allowed.length < 2) return null;

  const grants: readonly LocalComputer["workspace_grants"][number][] =
    Array.isArray(computer.workspace_grants) ? computer.workspace_grants : [];
  const writableGrant =
    grants.find(
      (grant) =>
        grant.grant_id === placement.workspace_grant_id &&
        grant.mode === "workspace-write",
    ) ?? findWritableGrant(computer);
  if (!writableGrant) return null;

  const defaultEffort =
    selectedModel.default_reasoning_effort &&
    seen.has(selectedModel.default_reasoning_effort)
      ? selectedModel.default_reasoning_effort
      : undefined;
  const savedEffort = runtime.reasoning_effort;
  const currentEffort =
    savedEffort && seen.has(savedEffort)
      ? savedEffort
      : (defaultEffort ?? allowed[0]!);

  return {
    allowed,
    computerId: computer.computer_id,
    currentEffort,
    ...(defaultEffort ? { defaultEffort } : {}),
    modelId: selectedModel.id,
    runtimeType: placement.runtime_type,
    workspaceGrantId: writableGrant.grant_id,
  };
}

export function formatQuickEffortLabel(
  effort: TeamHubAgentReasoningEffort,
  options: { readonly simple: boolean; readonly t: Translate },
): string {
  if (options.simple) {
    const simpleMsg = Object.hasOwn(SIMPLE_EFFORT_LABEL_MESSAGES, effort)
      ? SIMPLE_EFFORT_LABEL_MESSAGES[effort]
      : undefined;
    if (simpleMsg) return options.t(simpleMsg);
  }
  if (effort === "auto") {
    return options.t(composerUxMessages.simpleEffortAuto);
  }
  return reasoningEffortLabel(effort, options.t);
}

export function formatEffortDescription(
  effort: TeamHubAgentReasoningEffort,
  t: Translate,
): string | undefined {
  const msg = Object.hasOwn(EFFORT_DESCRIPTION_MESSAGES, effort)
    ? EFFORT_DESCRIPTION_MESSAGES[effort]
    : undefined;
  return msg ? t(msg) : undefined;
}

export function computePopoverCoords(triggerRect: DOMRect): PopoverCoords {
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = Math.min(
    POPOVER_WIDTH_PX,
    Math.max(200, vw - VIEWPORT_MARGIN_PX * 2),
  );
  const rawLeft = triggerRect.left;
  const left = Math.max(
    VIEWPORT_MARGIN_PX,
    Math.min(rawLeft, vw - width - VIEWPORT_MARGIN_PX),
  );
  const spaceAbove = triggerRect.top - VIEWPORT_MARGIN_PX;
  const spaceBelow = vh - triggerRect.bottom - VIEWPORT_MARGIN_PX;
  if (spaceAbove >= POPOVER_ESTIMATED_HEIGHT_PX || spaceAbove >= spaceBelow) {
    return {
      bottom: Math.max(VIEWPORT_MARGIN_PX, vh - triggerRect.top + 8),
      left,
    };
  }
  return {
    left,
    top: Math.max(VIEWPORT_MARGIN_PX, triggerRect.bottom + 8),
  };
}
