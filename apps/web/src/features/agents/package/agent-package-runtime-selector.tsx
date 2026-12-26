import { Select, SelectItem } from "@/components/ui/select";
import {
  isLocalRuntimeType,
  RuntimeLogo,
} from "@/features/local-computer/runtime-logo";
import { useT } from "@/i18n/use-translation";

import type {
  AgentPackageRuntimeResolutionMatchKind,
  AgentPackageTargetComputer,
} from "./agent-package-api";
import { agentPackageMessages as m } from "./agent-package.messages";
import { PACKAGE_SELECT_FIELD_CLASS } from "./agent-package-ui-styles";

const RUNTIME_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
};

const EFFORT_OPTIONS = [
  ["low", m.runtimeEffortLow],
  ["medium", m.runtimeEffortMedium],
  ["high", m.runtimeEffortHigh],
] as const;
const GLOBAL_INHERIT_VALUE = "__inherit__";
const DEFAULT_EFFORT_VALUE = "__default__";

export interface TargetRuntimeDraft {
  computerId?: string;
  workspaceGrantId?: string;
  runtimeType?: string;
  model?: string;
  reasoningEffort?: string;
}

export function runtimeDisplayLabel(runtimeType?: string): string {
  if (!runtimeType) return "";
  return RUNTIME_LABELS[runtimeType] ?? runtimeType;
}

export function effortDisplayLabel(
  effort: string | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (typeof effort !== "string" || !effort) return undefined;
  switch (effort.toLowerCase()) {
    case "low":
      return t(m.runtimeEffortLow);
    case "medium":
      return t(m.runtimeEffortMedium);
    case "high":
      return t(m.runtimeEffortHigh);
    default:
      return effort;
  }
}

export function formatRuntimeSummary(parts: {
  computerName?: string;
  runtimeType?: string;
  model?: string;
  effort?: string;
}): string {
  return [
    parts.computerName,
    runtimeDisplayLabel(parts.runtimeType),
    parts.model,
    parts.effort,
  ]
    .filter(Boolean)
    .join(" · ");
}

function isComputerReady(
  computer: AgentPackageTargetComputer | null | undefined,
): boolean {
  if (!computer || typeof computer !== "object") return false;
  return (
    Array.isArray(computer.workspace_grants) &&
    computer.workspace_grants.some((grant) =>
      Boolean(grant && typeof grant === "object"),
    ) &&
    Array.isArray(computer.runtimes) &&
    computer.runtimes.some(
      (runtime) =>
        Boolean(runtime && typeof runtime === "object") &&
        Array.isArray(runtime.models) &&
        runtime.models.length > 0,
    )
  );
}

export function isCompleteRuntimeDraft(draft: TargetRuntimeDraft): boolean {
  return Boolean(
    draft.computerId &&
    draft.workspaceGrantId &&
    draft.runtimeType &&
    draft.model,
  );
}

export function resolveDraftForComputer(
  computers: readonly AgentPackageTargetComputer[],
  draft: TargetRuntimeDraft,
): TargetRuntimeDraft {
  const safeComputers: readonly AgentPackageTargetComputer[] = Array.isArray(
    computers,
  )
    ? computers.filter((c): c is AgentPackageTargetComputer =>
        Boolean(c && typeof c === "object"),
      )
    : [];
  const computer =
    safeComputers.find((c) => c.computer_id === draft.computerId) ??
    safeComputers.find((c) => c.status === "online" && isComputerReady(c)) ??
    safeComputers.find((c) => isComputerReady(c)) ??
    safeComputers[0];
  if (!computer) return {};
  const grants = Array.isArray(computer.workspace_grants)
    ? computer.workspace_grants.filter((g) =>
        Boolean(g && typeof g === "object"),
      )
    : [];
  const runtimes = Array.isArray(computer.runtimes)
    ? computer.runtimes.filter((r) => Boolean(r && typeof r === "object"))
    : [];
  const grant =
    grants.find((g) => g.grant_id === draft.workspaceGrantId) ?? grants[0];
  const runtime =
    runtimes.find((r) => r.type === draft.runtimeType) ??
    runtimes.find(
      (r) =>
        r.status === "ready" && Array.isArray(r.models) && r.models.length > 0,
    ) ??
    runtimes.find((r) => Array.isArray(r.models) && r.models.length > 0) ??
    runtimes[0];
  const models = Array.isArray(runtime?.models) ? runtime.models : [];
  const defaultModel = runtime?.default_model?.trim() || undefined;
  const model =
    models.find((item) => item === draft.model) ?? defaultModel ?? models[0];
  return {
    computerId: computer.computer_id,
    workspaceGrantId: grant?.grant_id,
    runtimeType: runtime?.type,
    model,
    reasoningEffort: draft.reasoningEffort,
  };
}

export function hasReadyComputerRuntime(
  computers: readonly AgentPackageTargetComputer[],
): boolean {
  const safeComputers: readonly AgentPackageTargetComputer[] = Array.isArray(
    computers,
  )
    ? computers.filter((c): c is AgentPackageTargetComputer =>
        Boolean(c && typeof c === "object"),
      )
    : [];
  return safeComputers.some((computer) => isComputerReady(computer));
}

export function RuntimeMatchBadge({
  matchKind,
}: {
  matchKind: AgentPackageRuntimeResolutionMatchKind;
}) {
  const t = useT();
  switch (matchKind) {
    case "exact":
    case "explicit":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-success-text)">
          {t(
            matchKind === "explicit"
              ? m.runtimeMatchExplicit
              : m.runtimeMatchExact,
          )}
        </span>
      );
    case "same_harness_fallback":
    case "cross_harness_fallback":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-warning-text)">
          {t(
            matchKind === "same_harness_fallback"
              ? m.runtimeMatchSameHarness
              : m.runtimeMatchCrossHarness,
          )}
        </span>
      );
    case "needs_setup":
      return (
        <span className="shrink-0 rounded-full border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2.5 py-0.5 text-[11px] font-medium text-(--app-status-danger-text)">
          {t(m.runtimeMatchNeedsSetup)}
        </span>
      );
    default:
      return (
        <span className="shrink-0 rounded-full border border-border bg-muted px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          {t(m.runtimeMatchDefault)}
        </span>
      );
  }
}

export function InlineRuntimeSelector({
  computers,
  onChange,
  prefix,
  value,
}: {
  computers: readonly AgentPackageTargetComputer[];
  onChange: (next: TargetRuntimeDraft) => void;
  prefix: string;
  value: TargetRuntimeDraft;
}) {
  const t = useT();
  const safeComputers: readonly AgentPackageTargetComputer[] = Array.isArray(
    computers,
  )
    ? computers.filter((c): c is AgentPackageTargetComputer =>
        Boolean(c && typeof c === "object"),
      )
    : [];
  const resolved = resolveDraftForComputer(safeComputers, value);
  const selectedComputer = safeComputers.find(
    (c) => c.computer_id === resolved.computerId,
  );
  const grants = Array.isArray(selectedComputer?.workspace_grants)
    ? selectedComputer.workspace_grants.filter((g) =>
        Boolean(g && typeof g === "object"),
      )
    : [];
  const runtimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes.filter((r) =>
        Boolean(r && typeof r === "object"),
      )
    : [];
  const selectedRuntime = runtimes.find((r) => r.type === resolved.runtimeType);
  const models = Array.isArray(selectedRuntime?.models)
    ? selectedRuntime.models
    : [];

  return (
    <div
      className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2 lg:grid-cols-3"
      data-testid={`inline-runtime-selector-${prefix}`}
    >
      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetComputer)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetComputer)}
          className={PACKAGE_SELECT_FIELD_CLASS}
          onValueChange={(computerId) =>
            onChange(
              resolveDraftForComputer(safeComputers, {
                computerId,
                reasoningEffort: resolved.reasoningEffort,
              }),
            )
          }
          value={resolved.computerId ?? GLOBAL_INHERIT_VALUE}
          variant="field"
        >
          {safeComputers.map((computer) => (
            <SelectItem key={computer.computer_id} value={computer.computer_id}>
              {computer.display_name}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetWorkspace)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetWorkspace)}
          className={PACKAGE_SELECT_FIELD_CLASS}
          disabled={grants.length === 0}
          onValueChange={(workspaceGrantId) =>
            onChange({ ...resolved, workspaceGrantId })
          }
          value={resolved.workspaceGrantId ?? ""}
          variant="field"
        >
          {grants.map((grant) => (
            <SelectItem key={grant.grant_id} value={grant.grant_id}>
              {grant.label || grant.grant_id}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetHarness)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetHarness)}
          className={PACKAGE_SELECT_FIELD_CLASS}
          disabled={runtimes.length === 0}
          onValueChange={(runtimeType) => {
            const nextRuntime = runtimes.find((r) => r.type === runtimeType);
            const nextModels = Array.isArray(nextRuntime?.models)
              ? nextRuntime.models
              : [];
            const nextModel =
              nextRuntime?.default_model?.trim() || nextModels[0];
            onChange({
              ...resolved,
              runtimeType,
              model: nextModel,
            });
          }}
          value={resolved.runtimeType ?? ""}
          variant="field"
        >
          {runtimes.map((runtime) => (
            <SelectItem key={runtime.type} value={runtime.type}>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {isLocalRuntimeType(runtime.type) ? (
                  <RuntimeLogo size={15} type={runtime.type} />
                ) : null}
                <span className="truncate">
                  {runtimeDisplayLabel(runtime.type)}
                </span>
              </span>
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1 sm:col-span-2 lg:col-span-2">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetModel)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetModel)}
          className={PACKAGE_SELECT_FIELD_CLASS}
          disabled={models.length === 0}
          onValueChange={(model) => onChange({ ...resolved, model })}
          value={resolved.model ?? ""}
          variant="field"
        >
          {models.map((model) => (
            <SelectItem key={model} value={model}>
              {model}
            </SelectItem>
          ))}
        </Select>
      </div>

      <div className="space-y-1">
        <span className="block font-medium text-foreground">
          {t(m.runtimeTargetEffort)}
        </span>
        <Select
          aria-label={t(m.runtimeTargetEffort)}
          className={PACKAGE_SELECT_FIELD_CLASS}
          onValueChange={(effort) =>
            onChange({
              ...resolved,
              reasoningEffort:
                effort === DEFAULT_EFFORT_VALUE ? undefined : effort,
            })
          }
          value={resolved.reasoningEffort || DEFAULT_EFFORT_VALUE}
          variant="field"
        >
          <SelectItem value={DEFAULT_EFFORT_VALUE}>
            {t(m.runtimeEffortDefault)}
          </SelectItem>
          {EFFORT_OPTIONS.map(([effortValue, effortLabel]) => (
            <SelectItem key={effortValue} value={effortValue}>
              {t(effortLabel)}
            </SelectItem>
          ))}
        </Select>
      </div>
    </div>
  );
}
