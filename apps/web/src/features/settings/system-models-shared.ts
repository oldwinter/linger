import {
  runtimeLabels,
  type LocalComputer,
} from "@/features/rooms/members/agent-move-target";
import type {
  TeamHubLocalRuntimeType,
  TeamHubSystemWorkloadKind,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { systemModelsMessages as m } from "./system-models.messages";

export const RUNTIME_DEFAULT_SENTINEL = "__runtime_default__";

export const ALL_RUNTIMES: readonly TeamHubLocalRuntimeType[] = [
  "claude",
  "codex",
  "antigravity",
  "pi",
];

/** Local runtimes that support direct `model_invoke` for background system workloads. */
export function supportsSystemModelInvoke(
  runtimeType: TeamHubLocalRuntimeType,
): boolean {
  return ALL_RUNTIMES.includes(runtimeType);
}

export const WORKLOAD_COPY: Record<
  TeamHubSystemWorkloadKind,
  { readonly description: Message<string>; readonly title: Message<string> }
> = {
  wiki: {
    description: m.workloadWikiDescription,
    title: m.workloadWikiTitle,
  },
  wiki_lint: {
    description: m.workloadWikiLintDescription,
    title: m.workloadWikiLintTitle,
  },
  memory: {
    description: m.workloadMemoryDescription,
    title: m.workloadMemoryTitle,
  },
  agent_memory: {
    description: m.workloadAgentMemoryDescription,
    title: m.workloadAgentMemoryTitle,
  },
  profile_insight: {
    description: m.workloadProfileInsightDescription,
    title: m.workloadProfileInsightTitle,
  },
  voice: {
    description: m.workloadVoiceDescription,
    title: m.workloadVoiceTitle,
  },
  approval: {
    description: m.workloadApprovalDescription,
    title: m.workloadApprovalTitle,
  },
  look_around: {
    description: m.workloadLookAroundDescription,
    title: m.workloadLookAroundTitle,
  },
  triage: {
    description: m.workloadTriageDescription,
    title: m.workloadTriageTitle,
  },
  routine_default: {
    description: m.workloadRoutineDefaultDescription,
    title: m.workloadRoutineDefaultTitle,
  },
};

export interface RuntimeSelectOption {
  readonly label: string;
  readonly type: TeamHubLocalRuntimeType;
}

export function resolveRuntimeSelectOptions(
  computer: LocalComputer | undefined,
  selectedRuntime: TeamHubLocalRuntimeType,
  t: Translate,
): readonly RuntimeSelectOption[] {
  const computerRuntimes = Array.isArray(computer?.runtimes)
    ? computer.runtimes.filter((runtime) =>
        supportsSystemModelInvoke(runtime.type),
      )
    : [];
  const baseOptions: RuntimeSelectOption[] =
    computerRuntimes.length > 0
      ? computerRuntimes.map((runtime) => {
          const baseName = runtimeLabels[runtime.type] ?? runtime.type;
          return {
            label:
              runtime.status === "ready"
                ? baseName
                : t(m.runtimeNotReadyLabel, { name: baseName }),
            type: runtime.type,
          };
        })
      : ALL_RUNTIMES.map((type) => ({
          label: runtimeLabels[type],
          type,
        }));
  if (
    !supportsSystemModelInvoke(selectedRuntime) ||
    baseOptions.some((option) => option.type === selectedRuntime)
  ) {
    return baseOptions;
  }
  return [
    ...baseOptions,
    {
      label: runtimeLabels[selectedRuntime] ?? selectedRuntime,
      type: selectedRuntime,
    },
  ];
}
