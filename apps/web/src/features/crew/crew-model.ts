import type { components } from "@linger/wire-contracts/teamhub-public/types";

/**
 * Domain model & reducer for Another Me's "Organize my crew" experience,
 * bound directly to the generated TeamHub OpenAPI contract (`e5369fe19`).
 *
 * Design invariants:
 * - Zero fabricated facts or hardcoded demo scenarios.
 * - A helper can belong to multiple groups while keeping one identity.
 * - Organizing groups never bundles helper creation, archiving, handoff
 *   transfer, group chat creation, memory sharing, or enabling routines.
 * - All state is scoped to (accountId, tenantId) so switching users or spaces
 *   never leaks stale selections or commits against the wrong workspace.
 */

export type CrewAvailability = components["schemas"]["CrewAvailability"];
export type CrewAvailabilityStatus =
  components["schemas"]["CrewAvailabilityStatus"];
export type CrewTemplateKind = components["schemas"]["CrewTemplateKind"];
export type CrewTemplateLens = components["schemas"]["CrewTemplateLens"];
export type CrewEffectiveTemplateKind =
  components["schemas"]["CrewEffectiveTemplateKind"];
export type CrewLifeWheelArea = components["schemas"]["CrewLifeWheelArea"];
export type CrewPreferences = components["schemas"]["CrewPreferences"];
export type CrewHelperSummary = components["schemas"]["CrewHelperSummary"];
export type CrewGroup = components["schemas"]["CrewGroup"];
export type CrewScenario = components["schemas"]["CrewScenario"];
export type CrewHandoffMode = components["schemas"]["CrewHandoffMode"];
export type CrewDirectReportDisclosure =
  components["schemas"]["CrewDirectReportDisclosure"];
export type CrewRouteStep = components["schemas"]["CrewRouteStep"];
export type CrewProposedOperation =
  components["schemas"]["CrewProposedOperation"];
export type CrewOperationOverride =
  components["schemas"]["CrewOperationOverride"];
export type CrewSuggestion = components["schemas"]["CrewSuggestion"];
export type CrewUnchangedGuaranteeCode =
  components["schemas"]["CrewUnchangedGuaranteeCode"];
export type CrewOutOfScopeFollowup =
  components["schemas"]["CrewOutOfScopeFollowup"];
export type CrewRevisionSummary = components["schemas"]["CrewRevisionSummary"];
export type CrewRevisionReview = components["schemas"]["CrewRevisionReview"];
export type CrewFeedbackOutcome = components["schemas"]["CrewFeedbackOutcome"];
export type CrewOverview = components["schemas"]["CrewOverview"];
export type CrewDryRunResponse = components["schemas"]["CrewDryRunResponse"];
export type CrewApplyResponse = components["schemas"]["CrewApplyResponse"];
export type CrewUndoResponse = components["schemas"]["CrewUndoResponse"];
export type CrewSuggestionActionResponse =
  components["schemas"]["CrewSuggestionActionResponse"];
export type CrewFeedbackResponse =
  components["schemas"]["CrewFeedbackResponse"];
export type CrewDiagnoseResponse =
  components["schemas"]["CrewDiagnoseResponse"];
export type CrewDiagnosisJobStatus =
  components["schemas"]["CrewDiagnosisJobStatus"];
export type CrewDiagnosisJobStage =
  components["schemas"]["CrewDiagnosisJobStage"];
export type CrewDiagnosisJob = components["schemas"]["CrewDiagnosisJob"];
export type CrewDiagnoseAcceptedResponse =
  components["schemas"]["CrewDiagnoseAcceptedResponse"];
export type CrewDiagnoseCancelResponse =
  components["schemas"]["CrewDiagnoseCancelResponse"];

export const CREW_TEMPLATE_KINDS: readonly CrewTemplateKind[] = [
  "by_purpose",
  "expert_panel",
  "life_assistant",
  "life_wheel",
] as const;

export const CREW_LIFE_AREA_IDS: readonly CrewLifeWheelArea[] = [
  "health",
  "career",
  "finances",
  "growth",
  "family",
  "intimacy",
  "friends",
  "leisure",
] as const;

const LIFE_AREA_ORDER_MAP = new Map<CrewLifeWheelArea, number>(
  CREW_LIFE_AREA_IDS.map((id, index) => [id, index]),
);

export function normalizeSelectedLifeAreas(
  areas: readonly CrewLifeWheelArea[] | undefined,
): readonly CrewLifeWheelArea[] {
  if (!areas || areas.length === 0) return [];
  const unique = new Set<CrewLifeWheelArea>();
  for (const area of areas) {
    if (LIFE_AREA_ORDER_MAP.has(area)) unique.add(area);
  }
  return [...unique].sort(
    (a, b) =>
      (LIFE_AREA_ORDER_MAP.get(a) ?? 0) - (LIFE_AREA_ORDER_MAP.get(b) ?? 0),
  );
}

export function toggleLifeAreaSelection(
  current: readonly CrewLifeWheelArea[],
  areaId: CrewLifeWheelArea,
): readonly CrewLifeWheelArea[] {
  const next = new Set(current);
  if (next.has(areaId)) next.delete(areaId);
  else next.add(areaId);
  return normalizeSelectedLifeAreas([...next]);
}

export function lifeAreasSignature(
  areas: readonly CrewLifeWheelArea[] | undefined,
): string {
  return normalizeSelectedLifeAreas(areas).join(",");
}

export type CrewErrorKind =
  | "stale_revision"
  | "expired"
  | "stale_suggestion"
  | "helper_archived"
  | "helper_unavailable"
  | "undo_conflict"
  | "already_undone"
  | "diagnosis_invalid"
  | "model_unconfigured"
  | "computer_offline"
  | "runtime_unavailable"
  | "diagnosis_timeout"
  | "diagnosis_cancelled"
  | "conflict"
  | "unauthorized"
  | "network"
  | "unknown";

export interface CrewActionError {
  readonly kind: CrewErrorKind;
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
}

export type CrewDialogStep =
  | "preview"
  | "confirm"
  | "applied"
  | "review"
  | "paused"
  | "opted_out";

export interface CrewLocalOverride {
  readonly targetActorId?: string;
  readonly targetDisplayName?: string;
  readonly entryAgentActorId?: string;
  readonly handoffToActorId?: string;
  readonly groupName?: string;
  readonly handoffMode?: CrewHandoffMode;
}

export interface CrewDraftState {
  readonly scopeKey: string;
  readonly suggestionId: string;
  readonly crewStateVersion: number;
  readonly activeTemplateKind: CrewTemplateKind;
  readonly explicitTemplateSelected: boolean;
  readonly selectedLifeAreas: readonly CrewLifeWheelArea[];
  readonly step: CrewDialogStep;
  readonly selectedIds: ReadonlySet<string>;
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly editingOperationId: string | null;
  readonly evidenceExpanded: boolean;
  readonly dryRunExpanded: boolean;
  readonly dryRunPrompt: string;
  readonly dryRunResult: CrewDryRunResponse | null;
  readonly dryRunSignature: string;
  readonly statusNotice:
    | "undone"
    | "kept"
    | "adjusted"
    | "restored"
    | "restored_without_undo"
    | null;
  readonly actionError: CrewActionError | null;
}

export function crewScopeKey(
  accountId: string | undefined,
  tenantId: string,
): string {
  return `${accountId ?? "anon"}:${tenantId}`;
}

export function normalizeTemplateKind(
  value: CrewTemplateLens | CrewEffectiveTemplateKind | undefined,
): CrewTemplateKind {
  if (
    value === "by_purpose" ||
    value === "expert_panel" ||
    value === "life_assistant" ||
    value === "life_wheel"
  ) {
    return value;
  }
  return "by_purpose";
}

export function isHelperEligibleForCrew(
  helper: CrewHelperSummary | undefined,
): boolean {
  return Boolean(
    helper && helper.status === "active" && helper.eligible_for_crew,
  );
}

function collectOperationActorIds(
  operation: CrewProposedOperation,
  override?: CrewLocalOverride,
): ReadonlySet<string> {
  const actorIds = new Set<string>();
  const targetActor =
    operation.kind === "upsert_scenario"
      ? (override?.entryAgentActorId ??
        operation.payload.entry_agent_actor_id ??
        operation.target_actor_id)
      : (override?.targetActorId ?? operation.target_actor_id);
  if (targetActor) actorIds.add(targetActor);

  if (operation.kind !== "upsert_scenario") {
    const alignedEntry =
      !override?.entryAgentActorId &&
      override?.targetActorId &&
      operation.target_actor_id &&
      operation.payload.entry_agent_actor_id === operation.target_actor_id
        ? override.targetActorId
        : (override?.entryAgentActorId ??
          operation.payload.entry_agent_actor_id);
    if (alignedEntry) actorIds.add(alignedEntry);
  }

  const handoffTo =
    override?.handoffToActorId ?? operation.payload.handoff_to_actor_id;
  if (handoffTo) actorIds.add(handoffTo);

  if (operation.payload.member_actor_ids) {
    for (const memberId of operation.payload.member_actor_ids) {
      if (memberId) actorIds.add(memberId);
    }
  }
  return actorIds;
}

export function isCrewRemovalOperation(
  operation: CrewProposedOperation,
): boolean {
  return (
    operation.kind === "remove_group_member" ||
    operation.kind === "remove_scenario_role"
  );
}

export function isArchivedCleanupOperation(
  operation: CrewProposedOperation,
  helpersById?: ReadonlyMap<string, CrewHelperSummary>,
): boolean {
  if (!isCrewRemovalOperation(operation) || !helpersById) return false;
  const targetId = operation.target_actor_id;
  if (!targetId) return false;
  return helpersById.get(targetId)?.status === "archived";
}

export function operationHelperStatus(
  operation: CrewProposedOperation,
  helpersById?: ReadonlyMap<string, CrewHelperSummary>,
  override?: CrewLocalOverride,
  existingGroups?: readonly CrewGroup[],
  existingScenarios?: readonly CrewScenario[],
): "eligible" | "archived" | "unavailable" {
  const actorIds = collectOperationActorIds(operation, override);
  if (actorIds.size === 0) return "eligible";
  if (!helpersById) return "unavailable";

  // Removing an archived helper from an existing group or scenario (N1 cleanup)
  // is explicitly allowed so owners can tidy broken scenario roles safely.
  if (isCrewRemovalOperation(operation)) {
    const targetId = operation.target_actor_id;
    if (!targetId) return "unavailable";
    const helper = helpersById.get(targetId);
    if (
      helper &&
      (helper.status === "archived" || helper.status === "active")
    ) {
      return "eligible";
    }
    if (
      operation.kind === "remove_group_member" &&
      existingGroups?.some(
        (group) =>
          group.group_key === operation.payload.group_key &&
          group.member_actor_ids.includes(targetId),
      )
    ) {
      return "eligible";
    }
    if (
      operation.kind === "remove_scenario_role" &&
      existingScenarios?.some(
        (scenario) =>
          scenario.scenario_key === operation.payload.scenario_key &&
          scenario.roles.some((role) => role.actor_id === targetId),
      )
    ) {
      return "eligible";
    }
    return "unavailable";
  }

  let hasArchived = false;
  let hasUnavailable = false;
  for (const actorId of actorIds) {
    const helper = helpersById.get(actorId);
    if (!helper) {
      hasUnavailable = true;
      continue;
    }
    if (helper.status === "archived") {
      hasArchived = true;
      continue;
    }
    if (!helper.eligible_for_crew) {
      hasUnavailable = true;
    }
  }
  if (hasArchived) return "archived";
  if (hasUnavailable) return "unavailable";
  return "eligible";
}

export function isOperationSelectable(
  operation: CrewProposedOperation,
  helpersById?: ReadonlyMap<string, CrewHelperSummary>,
  override?: CrewLocalOverride,
  existingGroups?: readonly CrewGroup[],
  existingScenarios?: readonly CrewScenario[],
): boolean {
  if (!operation.selectable) return false;
  return (
    operationHelperStatus(
      operation,
      helpersById,
      override,
      existingGroups,
      existingScenarios,
    ) === "eligible"
  );
}

export function canEditOperationAssignee(
  operation: CrewProposedOperation,
): boolean {
  return (
    operation.kind === "set_scenario_role" ||
    operation.kind === "assign_group_member" ||
    operation.kind === "upsert_scenario"
  );
}

export function canEditOperationHandoffTarget(
  operation: CrewProposedOperation,
  override?: CrewLocalOverride,
): boolean {
  const effectiveMode = override?.handoffMode ?? operation.payload.handoff_mode;
  return (
    operation.kind === "set_scenario_role" &&
    (Boolean(operation.payload.handoff_to_actor_id) ||
      effectiveMode === "direct_report")
  );
}

export function canEditOperationEntryAgent(
  operation: CrewProposedOperation,
): boolean {
  return (
    operation.kind === "set_scenario_role" &&
    Boolean(operation.payload.entry_agent_actor_id) &&
    operation.payload.entry_agent_actor_id !== operation.target_actor_id
  );
}

export function canEditOperationGroupName(
  operation: CrewProposedOperation,
): boolean {
  return (
    (operation.kind === "upsert_group" ||
      operation.kind === "assign_group_member") &&
    Boolean(operation.payload.group_name || operation.target_kind === "group")
  );
}

export function canEditOperationHandoffMode(
  operation: CrewProposedOperation,
): boolean {
  return (
    operation.kind === "set_scenario_role" &&
    Boolean(operation.payload.handoff_mode)
  );
}

const supportedOperationKinds = new Set<CrewProposedOperation["kind"]>([
  "upsert_group",
  "assign_group_member",
  "remove_group_member",
  "upsert_scenario",
  "set_scenario_role",
  "remove_scenario_role",
]);

/** Only show operations this client can describe, rehearse and confirm. */
export function supportedCrewOperations(
  operations: CrewSuggestion["operations"] | undefined,
): CrewProposedOperation[] {
  if (!Array.isArray(operations)) return [];
  return operations.filter(
    (op) => op?.payload && supportedOperationKinds.has(op.kind),
  );
}

export function defaultSelectedOperationIds(
  operations: readonly CrewProposedOperation[],
  helpersById?: ReadonlyMap<string, CrewHelperSummary>,
  existingGroups?: readonly CrewGroup[],
  existingScenarios?: readonly CrewScenario[],
): ReadonlySet<string> {
  const next = new Set<string>();
  for (const op of operations) {
    if (
      isOperationSelectable(
        op,
        helpersById,
        undefined,
        existingGroups,
        existingScenarios,
      )
    ) {
      next.add(op.operation_id);
    }
  }
  return next;
}

export function createInitialCrewDraft({
  crewStateVersion,
  existingGroups,
  existingScenarios,
  helpersById,
  initialStep,
  preserveSelection,
  scopeKey,
  suggestion,
}: {
  readonly crewStateVersion: number;
  readonly existingGroups?: readonly CrewGroup[];
  readonly existingScenarios?: readonly CrewScenario[];
  readonly helpersById?: ReadonlyMap<string, CrewHelperSummary>;
  readonly initialStep?: CrewDialogStep;
  readonly preserveSelection?: {
    readonly activeTemplateKind: CrewTemplateKind;
    readonly explicitTemplateSelected: boolean;
    readonly selectedLifeAreas: readonly CrewLifeWheelArea[];
  };
  readonly scopeKey: string;
  readonly suggestion: CrewSuggestion | undefined;
}): CrewDraftState {
  const suggestionTemplateKind = normalizeTemplateKind(
    suggestion?.template_lens === "auto"
      ? suggestion.recommended_template
      : (suggestion?.template_lens ?? suggestion?.recommended_template),
  );
  const activeTemplateKind =
    preserveSelection?.activeTemplateKind ?? suggestionTemplateKind;
  const explicitTemplateSelected =
    preserveSelection?.explicitTemplateSelected ??
    Boolean(suggestion?.template_lens && suggestion.template_lens !== "auto");
  const selectedLifeAreas =
    activeTemplateKind === "life_wheel"
      ? normalizeSelectedLifeAreas(
          preserveSelection?.selectedLifeAreas ?? suggestion?.focus_areas,
        )
      : [];
  const derivedStep: CrewDialogStep =
    initialStep ??
    (suggestion?.status === "snoozed"
      ? "paused"
      : suggestion?.status === "dismissed"
        ? "opted_out"
        : "preview");

  return {
    scopeKey,
    suggestionId: suggestion?.id ?? "",
    crewStateVersion,
    activeTemplateKind,
    explicitTemplateSelected,
    selectedLifeAreas,
    step: derivedStep,
    selectedIds: defaultSelectedOperationIds(
      suggestion?.operations ?? [],
      helpersById,
      existingGroups,
      existingScenarios,
    ),
    overridesByOperationId: {},
    editingOperationId: null,
    evidenceExpanded: false,
    dryRunExpanded: false,
    dryRunPrompt: suggestion?.dry_run_example?.sample_request ?? "",
    dryRunResult: null,
    dryRunSignature: "",
    statusNotice: null,
    actionError: null,
  };
}

/**
 * Returns true whenever the user switched to another template perspective or
 * changed their selected `life_wheel` areas without generating a fresh
 * suggestion yet, so an older preview can never be applied by mistake.
 */
export function isDraftSelectionStaleForSuggestion(
  draft: CrewDraftState,
  suggestion: CrewSuggestion | undefined,
): boolean {
  if (!suggestion || suggestion.verdict !== "propose") return false;
  if (draft.activeTemplateKind === "life_wheel") {
    if (suggestion.template_lens !== "life_wheel") return true;
    return (
      lifeAreasSignature(draft.selectedLifeAreas) !==
      lifeAreasSignature(suggestion.focus_areas)
    );
  }
  if (
    draft.explicitTemplateSelected &&
    suggestion.template_lens !== draft.activeTemplateKind
  ) {
    return true;
  }
  return false;
}

export interface ResolvedGroupMember {
  readonly actorId: string;
  readonly displayName?: string;
  readonly status: "eligible" | "archived" | "unavailable";
}

/**
 * Resolves group members from the loaded helper roster without ever leaking
 * raw internal `actor_id` strings into user-facing labels.
 */
export function resolveGroupMembers(
  operation: CrewProposedOperation,
  helpersById?: ReadonlyMap<string, CrewHelperSummary>,
): readonly ResolvedGroupMember[] {
  if (operation.kind !== "upsert_group") return [];
  const ids = operation.payload.member_actor_ids;
  if (!ids || ids.length === 0) return [];
  return ids.map((actorId) => {
    const helper = helpersById?.get(actorId);
    if (!helper) {
      return { actorId, status: "unavailable" as const };
    }
    const name = helper.display_name.trim() || undefined;
    const status =
      helper.status === "archived"
        ? ("archived" as const)
        : helper.eligible_for_crew
          ? ("eligible" as const)
          : ("unavailable" as const);
    return { actorId, displayName: name, status };
  });
}

export function resolveEffectiveOperation(
  operation: CrewProposedOperation,
  override: CrewLocalOverride | undefined,
): {
  readonly targetLabel: string;
  readonly actorId?: string;
  readonly entryAgentActorId?: string;
  readonly handoffToActorId?: string;
  readonly groupName?: string;
  readonly handoffMode?: CrewHandoffMode;
  readonly afterSummary: string;
  readonly customized: boolean;
} {
  const actorId =
    operation.kind === "upsert_scenario"
      ? (override?.entryAgentActorId ??
        operation.payload.entry_agent_actor_id ??
        operation.target_actor_id)
      : (override?.targetActorId ?? operation.target_actor_id);
  // Scenario-level entry_agent_actor_id belongs exclusively to upsert_scenario;
  // set_scenario_role only changes the scenario entry helper when the user
  // provides an explicit entryAgentActorId override.
  const entryAgentActorId =
    operation.kind === "set_scenario_role"
      ? override?.entryAgentActorId
      : (override?.entryAgentActorId ?? operation.payload.entry_agent_actor_id);
  const handoffToActorId =
    override?.handoffToActorId ?? operation.payload.handoff_to_actor_id;
  const baseGroupName = operation.payload.group_name ?? "";
  const effectiveGroupName =
    override?.groupName !== undefined ? override.groupName : baseGroupName;
  const targetLabel =
    operation.target_kind === "group" && effectiveGroupName.trim()
      ? effectiveGroupName.trim()
      : override?.targetDisplayName?.trim() || operation.target_label;
  const groupChanged =
    override?.groupName !== undefined &&
    override.groupName.trim().length > 0 &&
    override.groupName.trim() !== baseGroupName.trim();
  const actorChanged = Boolean(
    (override?.targetActorId &&
      override.targetActorId !== operation.target_actor_id) ||
    (override?.entryAgentActorId &&
      (operation.kind === "set_scenario_role" ||
        override.entryAgentActorId !==
          operation.payload.entry_agent_actor_id)) ||
    (override?.handoffToActorId &&
      override.handoffToActorId !== operation.payload.handoff_to_actor_id),
  );
  const handoffMode = override?.handoffMode ?? operation.payload.handoff_mode;
  const handoffChanged = Boolean(
    override?.handoffMode &&
    override.handoffMode !== operation.payload.handoff_mode,
  );

  return {
    actorId,
    afterSummary: operation.after_summary,
    customized: groupChanged || actorChanged || handoffChanged,
    entryAgentActorId,
    groupName: effectiveGroupName || undefined,
    handoffMode,
    handoffToActorId,
    targetLabel,
  };
}

export function buildOperationOverridesPayload({
  operations,
  overridesByOperationId,
  selectedIds,
}: {
  readonly operations: readonly CrewProposedOperation[];
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly selectedIds: ReadonlySet<string>;
}): CrewOperationOverride[] {
  const out: CrewOperationOverride[] = [];
  for (const op of operations) {
    if (!selectedIds.has(op.operation_id)) continue;
    const override = overridesByOperationId[op.operation_id];
    if (!override) continue;
    const payload: CrewOperationOverride = {
      operation_id: op.operation_id,
    };
    let hasChange = false;
    if (
      override.targetActorId &&
      override.targetActorId !== op.target_actor_id
    ) {
      payload.target_actor_id = override.targetActorId;
      hasChange = true;
    }
    if (
      override.entryAgentActorId &&
      (op.kind === "set_scenario_role" ||
        override.entryAgentActorId !== op.payload.entry_agent_actor_id)
    ) {
      payload.entry_agent_actor_id = override.entryAgentActorId;
      hasChange = true;
    }
    if (
      override.handoffToActorId &&
      override.handoffToActorId !== op.payload.handoff_to_actor_id
    ) {
      payload.handoff_to_actor_id = override.handoffToActorId;
      hasChange = true;
    }
    if (
      override.groupName?.trim() &&
      override.groupName.trim() !== (op.payload.group_name ?? "").trim()
    ) {
      payload.group_name = override.groupName.trim();
      hasChange = true;
    }
    if (
      override.handoffMode &&
      override.handoffMode !== op.payload.handoff_mode
    ) {
      payload.handoff_mode = override.handoffMode;
      hasChange = true;
    }
    if (hasChange) {
      out.push(payload);
    }
  }
  return out;
}

export function collectSelectedOperations({
  existingGroups,
  existingScenarios,
  helpersById,
  operations,
  overridesByOperationId,
  selectedIds,
}: {
  readonly existingGroups?: readonly CrewGroup[];
  readonly existingScenarios?: readonly CrewScenario[];
  readonly helpersById?: ReadonlyMap<string, CrewHelperSummary>;
  readonly operations: readonly CrewProposedOperation[];
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly selectedIds: ReadonlySet<string>;
}): {
  readonly selectedOperations: readonly CrewProposedOperation[];
  readonly selectedOperationIds: string[];
  readonly overrides: CrewOperationOverride[];
} {
  const selectedOperations: CrewProposedOperation[] = [];
  const selectedOperationIds: string[] = [];
  const validIds = new Set<string>();
  for (const op of operations) {
    if (!selectedIds.has(op.operation_id)) continue;
    const override = overridesByOperationId[op.operation_id];
    if (
      !isOperationSelectable(
        op,
        helpersById,
        override,
        existingGroups,
        existingScenarios,
      )
    ) {
      continue;
    }
    selectedOperations.push(op);
    selectedOperationIds.push(op.operation_id);
    validIds.add(op.operation_id);
  }
  const overrides = buildOperationOverridesPayload({
    operations,
    overridesByOperationId,
    selectedIds: validIds,
  });
  return { overrides, selectedOperationIds, selectedOperations };
}

export function buildDryRunSignature(
  selectedIds: ReadonlySet<string>,
  overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>,
  prompt: string,
  focusAreas?: readonly CrewLifeWheelArea[],
): string {
  const sortedIds = [...selectedIds].sort();
  const entries = sortedIds.map((id) => {
    const ov = overridesByOperationId[id];
    return ov
      ? `${id}:${ov.targetActorId ?? ""}:${ov.entryAgentActorId ?? ""}:${ov.handoffToActorId ?? ""}:${ov.groupName ?? ""}:${ov.handoffMode ?? ""}`
      : id;
  });
  return `${prompt.trim()}|${lifeAreasSignature(focusAreas)}|${entries.join(",")}`;
}

export function findLatestActiveRevision(
  revisions: readonly CrewRevisionSummary[] | undefined,
): CrewRevisionSummary | undefined {
  if (!revisions) return undefined;
  return revisions.find((rev) => !rev.undone_at);
}

export function findPendingReviewRevision(
  revisions: readonly CrewRevisionSummary[] | undefined,
): CrewRevisionSummary | undefined {
  if (!revisions) return undefined;
  return revisions.find(
    (rev) =>
      !rev.undone_at &&
      rev.review?.readiness === "ready" &&
      rev.review.feedback?.length === 0,
  );
}

/**
 * Determines whether the proactive crew card should render inside the current
 * room. Strictly scoped to the user's own Another Me direct room, never group
 * rooms, other helpers' rooms, side chats, channels, or while quiet hold is on.
 */
export function resolveProactiveCrewBanner({
  activeRoomId,
  anotherMeRoomId,
  isChannel,
  isDirectRoom,
  isSideChat,
  overview,
  quietActive,
}: {
  readonly activeRoomId: string | undefined;
  readonly anotherMeRoomId: string | undefined;
  readonly isChannel: boolean;
  readonly isDirectRoom: boolean;
  readonly isSideChat: boolean;
  readonly overview: CrewOverview | null | undefined;
  readonly quietActive: boolean;
}):
  | { readonly kind: "suggestion"; readonly suggestion: CrewSuggestion }
  | { readonly kind: "review"; readonly revision: CrewRevisionSummary }
  | null {
  const effectiveAnotherMeRoomId =
    anotherMeRoomId ?? overview?.another_me_room_id;
  if (!activeRoomId || !effectiveAnotherMeRoomId) return null;
  if (activeRoomId !== effectiveAnotherMeRoomId) return null;
  if (!isDirectRoom || isSideChat || isChannel) return null;
  if (quietActive) return null;
  if (!overview) return null;

  if (overview.preferences?.proactive_enabled === false) {
    return null;
  }
  const snoozedUntil = overview.preferences?.snoozed_until;
  if (snoozedUntil && Date.parse(snoozedUntil) > Date.now()) {
    return null;
  }

  const active = overview.active_suggestion;
  if (
    active &&
    active.status === "proposed" &&
    active.verdict === "propose" &&
    !active.stale &&
    Date.parse(active.expires_at) > Date.now()
  ) {
    return { kind: "suggestion", suggestion: active };
  }

  const reviewDue = findPendingReviewRevision(overview.recent_revisions);
  if (reviewDue) {
    return { kind: "review", revision: reviewDue };
  }

  return null;
}

export type CrewDraftAction =
  | { readonly type: "reset"; readonly draft: CrewDraftState }
  | { readonly type: "sync_version"; readonly crewStateVersion: number }
  | { readonly type: "set_template"; readonly templateKind: CrewTemplateKind }
  | { readonly type: "toggle_life_area"; readonly areaId: CrewLifeWheelArea }
  | { readonly type: "clear_life_areas" }
  | { readonly type: "toggle_operation"; readonly operationId: string }
  | { readonly type: "clear_selection" }
  | {
      readonly type: "set_editing_operation";
      readonly operationId: string | null;
    }
  | {
      readonly type: "set_override";
      readonly operationId: string;
      readonly override: CrewLocalOverride;
      readonly autoSelect?: boolean;
    }
  | { readonly type: "toggle_evidence" }
  | { readonly type: "toggle_dry_run" }
  | { readonly type: "set_dry_run_prompt"; readonly prompt: string }
  | {
      readonly type: "set_dry_run_result";
      readonly result: CrewDryRunResponse | null;
      readonly signature: string;
    }
  | { readonly type: "set_step"; readonly step: CrewDialogStep }
  | { readonly type: "set_error"; readonly error: CrewActionError | null }
  | {
      readonly type: "set_notice";
      readonly notice: CrewDraftState["statusNotice"];
    };

export function crewDraftReducer(
  state: CrewDraftState,
  action: CrewDraftAction,
): CrewDraftState {
  switch (action.type) {
    case "reset":
      return action.draft;
    case "sync_version":
      return {
        ...state,
        crewStateVersion: action.crewStateVersion,
      };
    case "set_template":
      return {
        ...state,
        activeTemplateKind: action.templateKind,
        explicitTemplateSelected: true,
        // Switching away from life_wheel clears old focus_areas so another
        // template never inherits stale life-wheel selections.
        selectedLifeAreas:
          action.templateKind === "life_wheel" ? state.selectedLifeAreas : [],
        editingOperationId: null,
        actionError: null,
      };
    case "toggle_life_area":
      return {
        ...state,
        selectedLifeAreas: toggleLifeAreaSelection(
          state.selectedLifeAreas,
          action.areaId,
        ),
        actionError: null,
      };
    case "clear_life_areas":
      return {
        ...state,
        selectedLifeAreas: [],
        actionError: null,
      };
    case "toggle_operation": {
      const next = new Set(state.selectedIds);
      if (next.has(action.operationId)) next.delete(action.operationId);
      else next.add(action.operationId);
      return {
        ...state,
        selectedIds: next,
        statusNotice: null,
        actionError: null,
      };
    }
    case "clear_selection":
      return {
        ...state,
        selectedIds: new Set<string>(),
        dryRunResult: null,
        dryRunSignature: "",
      };
    case "set_editing_operation":
      return {
        ...state,
        editingOperationId: action.operationId,
      };
    case "set_override": {
      const prev = state.overridesByOperationId[action.operationId] ?? {};
      const nextSelected = action.autoSelect
        ? new Set(state.selectedIds).add(action.operationId)
        : state.selectedIds;
      return {
        ...state,
        overridesByOperationId: {
          ...state.overridesByOperationId,
          [action.operationId]: { ...prev, ...action.override },
        },
        selectedIds: nextSelected,
        actionError: null,
      };
    }
    case "toggle_evidence":
      return {
        ...state,
        evidenceExpanded: !state.evidenceExpanded,
      };
    case "toggle_dry_run":
      return {
        ...state,
        dryRunExpanded: !state.dryRunExpanded,
        actionError: null,
      };
    case "set_dry_run_prompt":
      return {
        ...state,
        dryRunPrompt: action.prompt,
      };
    case "set_dry_run_result":
      return {
        ...state,
        dryRunResult: action.result,
        dryRunSignature: action.signature,
      };
    case "set_step":
      return {
        ...state,
        step: action.step,
        editingOperationId: null,
        actionError: null,
      };
    case "set_error":
      return {
        ...state,
        actionError: action.error,
      };
    case "set_notice":
      return {
        ...state,
        statusNotice: action.notice,
      };
  }
}
