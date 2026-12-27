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
import {
  isPlainRecord,
  safeString,
  trimmedString,
} from "./agent-package-guards";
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
  if (typeof runtimeType !== "string" || !runtimeType) return "";
  return Object.hasOwn(RUNTIME_LABELS, runtimeType)
    ? RUNTIME_LABELS[runtimeType]!
    : runtimeType;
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
    safeString(parts.computerName),
    runtimeDisplayLabel(parts.runtimeType),
    safeString(parts.model),
    safeString(parts.effort),
  ]
    .filter(Boolean)
    .join(" · ");
}

function validRuntimeModels(models: unknown): string[] {
  if (!Array.isArray(models)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    const value = trimmedString(item);
    if (value && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function pickValidModel(
  models: readonly string[],
  preferredModel?: string,
  defaultModel?: string,
): string | undefined {
  const normalizedPreferred = trimmedString(preferredModel);
  if (normalizedPreferred && models.includes(normalizedPreferred)) {
    return normalizedPreferred;
  }
  const normalizedDefault = trimmedString(defaultModel);
  if (normalizedDefault && models.includes(normalizedDefault)) {
    return normalizedDefault;
  }
  return models[0];
}

function validComputers(
  computers: readonly AgentPackageTargetComputer[] | null | undefined,
): AgentPackageTargetComputer[] {
  if (!Array.isArray(computers)) return [];
  return computers.filter(
    (computer): computer is AgentPackageTargetComputer =>
      isPlainRecord(computer) && trimmedString(computer.computer_id).length > 0,
  );
}

function validWorkspaceGrants(
  computer: AgentPackageTargetComputer | null | undefined,
) {
  if (!isPlainRecord(computer) || !Array.isArray(computer.workspace_grants)) {
    return [];
  }
  return computer.workspace_grants.filter(
    (grant) => isPlainRecord(grant) && trimmedString(grant.grant_id).length > 0,
  );
}

function validRuntimes(
  computer: AgentPackageTargetComputer | null | undefined,
) {
  if (!isPlainRecord(computer) || !Array.isArray(computer.runtimes)) {
    return [];
  }
  return computer.runtimes.filter(
    (runtime) =>
      isPlainRecord(runtime) && trimmedString(runtime.type).length > 0,
  );
}

function isComputerReady(
  computer: AgentPackageTargetComputer | null | undefined,
): boolean {
  if (!isPlainRecord(computer) || !trimmedString(computer.computer_id)) {
    return false;
  }
  return (
    validWorkspaceGrants(computer).length > 0 &&
    validRuntimes(computer).some(
      (runtime) => validRuntimeModels(runtime.models).length > 0,
    )
  );
}

export function isCompleteRuntimeDraft(draft: TargetRuntimeDraft): boolean {
  return Boolean(
    trimmedString(draft.computerId) &&
    trimmedString(draft.workspaceGrantId) &&
    trimmedString(draft.runtimeType) &&
    trimmedString(draft.model),
  );
}

export function resolveDraftForComputer(
  computers: readonly AgentPackageTargetComputer[],
  draft: TargetRuntimeDraft,
): TargetRuntimeDraft {
  const safeComputers = validComputers(computers);
  const draftComputerId = trimmedString(draft.computerId);
  const computer =
    safeComputers.find(
      (c) => trimmedString(c.computer_id) === draftComputerId,
    ) ??
    safeComputers.find((c) => c.status === "online" && isComputerReady(c)) ??
    safeComputers.find((c) => isComputerReady(c)) ??
    safeComputers[0];
  if (!computer) return {};
  const grants = validWorkspaceGrants(computer);
  const runtimes = validRuntimes(computer);
  const draftGrantId = trimmedString(draft.workspaceGrantId);
  const draftRuntimeType = trimmedString(draft.runtimeType);
  const draftModel = trimmedString(draft.model);
  const grant =
    grants.find((g) => trimmedString(g.grant_id) === draftGrantId) ?? grants[0];
  const runtime =
    runtimes.find((r) => trimmedString(r.type) === draftRuntimeType) ??
    runtimes.find(
      (r) => r.status === "ready" && validRuntimeModels(r.models).length > 0,
    ) ??
    runtimes.find((r) => validRuntimeModels(r.models).length > 0) ??
    runtimes[0];
  const models = validRuntimeModels(runtime?.models);
  const model = pickValidModel(models, draftModel, runtime?.default_model);
  return {
    computerId: trimmedString(computer.computer_id) || undefined,
    workspaceGrantId: trimmedString(grant?.grant_id) || undefined,
    runtimeType: trimmedString(runtime?.type) || undefined,
    model,
    reasoningEffort: trimmedString(draft.reasoningEffort) || undefined,
  };
}

export function hasReadyComputerRuntime(
  computers: readonly AgentPackageTargetComputer[],
): boolean {
  return validComputers(computers).some((computer) =>
    isComputerReady(computer),
  );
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
  const safeComputers = validComputers(computers);
  const resolved = resolveDraftForComputer(safeComputers, value);
  const selectedComputer = safeComputers.find(
    (c) => trimmedString(c.computer_id) === resolved.computerId,
  );
  const grants = validWorkspaceGrants(selectedComputer);
  const runtimes = validRuntimes(selectedComputer);
  const selectedRuntime = runtimes.find(
    (r) => trimmedString(r.type) === resolved.runtimeType,
  );
  const models = validRuntimeModels(selectedRuntime?.models);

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
          {safeComputers.map((computer) => {
            const computerId = trimmedString(computer.computer_id);
            return (
              <SelectItem key={computerId} value={computerId}>
                {trimmedString(computer.display_name) || computerId}
              </SelectItem>
            );
          })}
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
          {grants.map((grant) => {
            const grantId = trimmedString(grant.grant_id);
            return (
              <SelectItem key={grantId} value={grantId}>
                {trimmedString(grant.label) || grantId}
              </SelectItem>
            );
          })}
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
            const normalizedRuntimeType = trimmedString(runtimeType);
            if (!normalizedRuntimeType) return;
            const nextRuntime = runtimes.find(
              (r) => trimmedString(r.type) === normalizedRuntimeType,
            );
            const nextModels = validRuntimeModels(nextRuntime?.models);
            const nextModel = pickValidModel(
              nextModels,
              undefined,
              nextRuntime?.default_model,
            );
            onChange({
              ...resolved,
              runtimeType: normalizedRuntimeType,
              model: nextModel,
            });
          }}
          value={resolved.runtimeType ?? ""}
          variant="field"
        >
          {runtimes.map((runtime) => {
            const runtimeType = trimmedString(runtime.type);
            if (!runtimeType) return null;
            return (
              <SelectItem key={runtimeType} value={runtimeType}>
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {isLocalRuntimeType(runtimeType) ? (
                    <RuntimeLogo size={15} type={runtimeType} />
                  ) : null}
                  <span className="truncate">
                    {runtimeDisplayLabel(runtimeType)}
                  </span>
                </span>
              </SelectItem>
            );
          })}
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
          onValueChange={(model) =>
            onChange({
              ...resolved,
              model: pickValidModel(models, model),
            })
          }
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
