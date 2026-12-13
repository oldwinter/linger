import {
  isArchivedCleanupOperation,
  isCrewRemovalOperation,
  operationHelperStatus,
  resolveEffectiveOperation,
  resolveGroupMembers,
  type CrewGroup,
  type CrewHandoffMode,
  type CrewHelperSummary,
  type CrewLifeWheelArea,
  type CrewLocalOverride,
  type CrewProposedOperation,
  type CrewRouteStep,
  type CrewScenario,
} from "./crew-model";

export type CrewPlanIssueCode =
  | "helper_archived"
  | "helper_unavailable"
  | "missing_parent_group"
  | "missing_parent_scenario"
  | "missing_direct_report_recipient"
  | "self_handoff_recipient"
  | "direct_report_recipient_not_in_scenario"
  | "ambiguous_helper_name"
  | "conflicting_scenario_entry_override"
  | "focus_area_scope_mismatch";

export interface CrewPlanIssue {
  readonly code: CrewPlanIssueCode;
  readonly operationId: string;
  readonly targetName?: string;
  readonly parentName?: string;
  readonly parentOperationId?: string;
  readonly helperName?: string;
}

export interface ResolvedHelperDisplay {
  readonly actorId: string;
  readonly status: "eligible" | "archived" | "unavailable";
  readonly displayName?: string;
  /** Human-readable label with optional description hint when names collide; never leaks raw actor IDs. */
  readonly label?: string;
  /** True when multiple helpers share the same name AND cannot be uniquely distinguished by description. */
  readonly ambiguous: boolean;
}

export interface CrewHelperRosterIndex {
  readonly helpersLoaded: boolean;
  readonly helpersById: ReadonlyMap<string, CrewHelperSummary> | undefined;
  readonly duplicateNameKeys: ReadonlySet<string>;
  readonly ambiguousHelperIds: ReadonlySet<string>;
}

export const DEFAULT_DIRECT_REPORT_CONTENT_SCOPE =
  "Only this scenario's deliverable (no extra memory or permissions)";

export interface DirectReportDisclosure {
  readonly sender: ResolvedHelperDisplay | undefined;
  readonly recipient: ResolvedHelperDisplay | undefined;
  readonly deliveryScope: string;
  readonly responsibility?: string;
}

export interface EffectiveCrewOperationView {
  readonly operation: CrewProposedOperation;
  readonly checked: boolean;
  readonly selectable: boolean;
  readonly helperStatus: "eligible" | "archived" | "unavailable";
  readonly isArchivedCleanup: boolean;
  readonly customized: boolean;
  readonly actorId?: string;
  readonly targetHelper?: ResolvedHelperDisplay;
  readonly entryHelper?: ResolvedHelperDisplay;
  readonly effectiveScenarioEntryHelper?: ResolvedHelperDisplay;
  readonly scenarioHasActiveRoles?: boolean;
  readonly scenarioParticipantActorIds?: ReadonlySet<string>;
  readonly handoffRecipient?: ResolvedHelperDisplay;
  readonly effectiveGroupName?: string;
  readonly effectiveScenarioName?: string;
  readonly effectiveHandoffMode?: CrewHandoffMode;
  readonly effectiveHandoffToActorId?: string;
  readonly effectiveResponsibility?: string;
  readonly groupMembers: readonly ResolvedHelperDisplay[];
  readonly directReport?: DirectReportDisclosure;
  /** Non-blocking notice when upsert_scenario references an unchecked parent group. */
  readonly unlinkedParentGroupName?: string;
  readonly issues: readonly CrewPlanIssue[];
}

export interface EffectiveCrewPlan {
  readonly roster: CrewHelperRosterIndex;
  readonly items: readonly EffectiveCrewOperationView[];
  readonly itemsById: ReadonlyMap<string, EffectiveCrewOperationView>;
  readonly selectedItems: readonly EffectiveCrewOperationView[];
  readonly selectedBlockingIssues: readonly CrewPlanIssue[];
  readonly hasBlockingSelectedIssues: boolean;
}

function normalizeVisibleText(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function normalizeNameKey(name: string): string {
  return normalizeVisibleText(name).toLocaleLowerCase();
}

function clipHint(text: string, maxChars = 24): string {
  const cleaned = normalizeVisibleText(text);
  if (!cleaned) return "";
  const chars = [...cleaned];
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function buildHelperRosterIndex(
  helpers: readonly CrewHelperSummary[],
  helpersLoaded: boolean,
): CrewHelperRosterIndex {
  if (!helpersLoaded) {
    return {
      ambiguousHelperIds: new Set(),
      duplicateNameKeys: new Set(),
      helpersById: undefined,
      helpersLoaded: false,
    };
  }
  const helpersById = new Map<string, CrewHelperSummary>();
  const byName = new Map<string, CrewHelperSummary[]>();
  for (const helper of helpers) {
    helpersById.set(helper.actor_id, helper);
    const key = normalizeNameKey(helper.display_name);
    if (!key) continue;
    const list = byName.get(key);
    if (list) list.push(helper);
    else byName.set(key, [helper]);
  }

  const duplicateNameKeys = new Set<string>();
  for (const [nameKey, group] of byName.entries()) {
    if (group.length >= 2) {
      duplicateNameKeys.add(nameKey);
    }
  }

  // Compare final rendered visible labels after NFC + whitespace normalization
  // so visually identical helpers (NFC/NFD, collapsed spaces, newline hints,
  // or identical descriptions) are flagged ambiguous without exposing raw IDs.
  const byVisibleLabel = new Map<string, CrewHelperSummary[]>();
  for (const helper of helpers) {
    const baseName = normalizeVisibleText(helper.display_name);
    if (!baseName) continue;
    const nameKey = baseName.toLocaleLowerCase();
    const hint = duplicateNameKeys.has(nameKey)
      ? clipHint(helper.description ?? "")
      : "";
    const label = hint ? `${baseName} · ${hint}` : baseName;
    const labelKey = normalizeNameKey(label);
    const bucket = byVisibleLabel.get(labelKey);
    if (bucket) bucket.push(helper);
    else byVisibleLabel.set(labelKey, [helper]);
  }

  const ambiguousHelperIds = new Set<string>();
  for (const bucket of byVisibleLabel.values()) {
    if (bucket.length < 2) continue;
    for (const helper of bucket) {
      ambiguousHelperIds.add(helper.actor_id);
    }
  }

  return {
    ambiguousHelperIds,
    duplicateNameKeys,
    helpersById,
    helpersLoaded: true,
  };
}

export function formatHelperOptionLabel(
  helper: CrewHelperSummary,
  roster: CrewHelperRosterIndex,
): string {
  const name = normalizeVisibleText(helper.display_name);
  if (!name) return "";
  const key = name.toLocaleLowerCase();
  if (roster.duplicateNameKeys.has(key)) {
    const hint = clipHint(helper.description ?? "");
    if (hint) return `${name} · ${hint}`;
  }
  return name;
}

export function resolveHelperDisplay(
  actorId: string | undefined,
  roster: CrewHelperRosterIndex,
): ResolvedHelperDisplay | undefined {
  if (!actorId) return undefined;
  if (!roster.helpersLoaded || !roster.helpersById) {
    return { actorId, ambiguous: false, status: "unavailable" };
  }
  const helper = roster.helpersById.get(actorId);
  if (!helper) {
    return { actorId, ambiguous: false, status: "unavailable" };
  }
  const displayName = normalizeVisibleText(helper.display_name) || undefined;
  const label = displayName
    ? formatHelperOptionLabel(helper, roster)
    : undefined;
  const status =
    helper.status === "archived"
      ? ("archived" as const)
      : helper.eligible_for_crew
        ? ("eligible" as const)
        : ("unavailable" as const);
  return {
    actorId,
    ambiguous: roster.ambiguousHelperIds.has(actorId),
    displayName,
    label,
    status,
  };
}

export function resolveRouteStepDirectReport(
  step: CrewRouteStep,
  roster: CrewHelperRosterIndex,
): DirectReportDisclosure | undefined {
  const disclosure = step.direct_report_disclosure;
  if (!disclosure) return undefined;
  const resolveParty = (
    actorId: string,
    fallbackName: string,
  ): ResolvedHelperDisplay => {
    const fromRoster = resolveHelperDisplay(actorId, roster);
    if (fromRoster && fromRoster.label) return fromRoster;
    const cleaned = normalizeVisibleText(fallbackName);
    const safeName = cleaned && cleaned !== actorId ? cleaned : undefined;
    return {
      actorId,
      ambiguous: false,
      displayName: safeName,
      label: safeName,
      status: safeName ? "eligible" : "unavailable",
    };
  };
  return {
    deliveryScope: normalizeVisibleText(disclosure.content_scope),
    recipient: resolveParty(
      disclosure.recipient_actor_id,
      disclosure.recipient_display_name,
    ),
    sender: resolveParty(
      disclosure.sender_actor_id,
      disclosure.sender_display_name,
    ),
  };
}

export function evaluateEffectiveCrewPlan({
  activeFocusAreas = [],
  existingGroups = [],
  existingScenarios = [],
  helpers,
  helpersLoaded,
  operations,
  overridesByOperationId,
  selectedIds,
}: {
  readonly activeFocusAreas?: readonly CrewLifeWheelArea[];
  readonly existingGroups?: readonly CrewGroup[];
  readonly existingScenarios?: readonly CrewScenario[];
  readonly helpers: readonly CrewHelperSummary[];
  readonly helpersLoaded: boolean;
  readonly operations: readonly CrewProposedOperation[];
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly selectedIds: ReadonlySet<string>;
}): EffectiveCrewPlan {
  const roster = buildHelperRosterIndex(helpers, helpersLoaded);
  const existingGroupByKey = new Map(
    existingGroups.map((group) => [group.group_key, group]),
  );
  const existingScenarioByKey = new Map(
    existingScenarios.map((scenario) => [scenario.scenario_key, scenario]),
  );

  // Track parent creation operations in this suggestion without ever auto-selecting them.
  const proposedGroupOps = new Map<string, CrewProposedOperation>();
  const proposedScenarioOps = new Map<string, CrewProposedOperation>();
  const selectedValidGroupKeys = new Set<string>();
  const selectedValidScenarioKeys = new Set<string>();

  for (const op of operations) {
    const override = overridesByOperationId[op.operation_id];
    const helperStatus = operationHelperStatus(
      op,
      roster.helpersById,
      override,
      existingGroups,
      existingScenarios,
    );
    const baseSelectable = op.selectable && helperStatus === "eligible";
    if (op.kind === "upsert_group" && op.payload.group_key) {
      proposedGroupOps.set(op.payload.group_key, op);
      if (selectedIds.has(op.operation_id) && baseSelectable) {
        selectedValidGroupKeys.add(op.payload.group_key);
      }
    }
    if (op.kind === "upsert_scenario" && op.payload.scenario_key) {
      proposedScenarioOps.set(op.payload.scenario_key, op);
      if (selectedIds.has(op.operation_id) && baseSelectable) {
        selectedValidScenarioKeys.add(op.payload.scenario_key);
      }
    }
  }

  // Simulate final scenario membership & entry state in canonical planner.go
  // phase order (existing -> selected upsert_scenario -> selected role adds &
  // removals in proposal order) without ever auto-selecting unchecked rows.
  interface SimulatedScenarioState {
    entryActorId?: string;
    roleActorIds: Set<string>;
    directReportByActor: Map<string, string | undefined>;
  }

  const finalScenarioByKey = new Map<string, SimulatedScenarioState>();
  for (const sc of existingScenarios) {
    const roleActorIds = new Set<string>();
    const directReportByActor = new Map<string, string | undefined>();
    for (const role of sc.roles) {
      if (role.actor_id) {
        roleActorIds.add(role.actor_id);
        if (role.handoff_mode === "direct_report") {
          directReportByActor.set(role.actor_id, role.handoff_to_actor_id);
        }
      }
    }
    finalScenarioByKey.set(sc.scenario_key, {
      directReportByActor,
      entryActorId: sc.entry_agent_actor_id || undefined,
      roleActorIds,
    });
  }

  // Phase 2: selected upsert_scenario operations
  for (const op of operations) {
    if (op.kind !== "upsert_scenario" || !op.payload.scenario_key) continue;
    const override = overridesByOperationId[op.operation_id];
    const helperStatus = operationHelperStatus(
      op,
      roster.helpersById,
      override,
      existingGroups,
      existingScenarios,
    );
    if (!op.selectable || helperStatus !== "eligible") continue;
    if (!selectedIds.has(op.operation_id)) continue;
    const sk = op.payload.scenario_key;
    const entry =
      override?.entryAgentActorId?.trim() ||
      op.payload.entry_agent_actor_id?.trim() ||
      undefined;
    const existingSim = finalScenarioByKey.get(sk);
    if (existingSim) {
      if (entry) existingSim.entryActorId = entry;
    } else {
      finalScenarioByKey.set(sk, {
        directReportByActor: new Map(),
        entryActorId: entry,
        roleActorIds: new Set(),
      });
    }
  }

  // Phase 3: selected set_scenario_role and remove_scenario_role in proposal order
  for (const op of operations) {
    if (
      (op.kind !== "set_scenario_role" && op.kind !== "remove_scenario_role") ||
      !op.payload.scenario_key
    ) {
      continue;
    }
    const override = overridesByOperationId[op.operation_id];
    const helperStatus = operationHelperStatus(
      op,
      roster.helpersById,
      override,
      existingGroups,
      existingScenarios,
    );
    if (!op.selectable || helperStatus !== "eligible") continue;
    if (!selectedIds.has(op.operation_id)) continue;
    const sc = finalScenarioByKey.get(op.payload.scenario_key);
    if (!sc) continue;
    const effective = resolveEffectiveOperation(op, override);
    if (op.kind === "set_scenario_role") {
      // Only an explicit user entryAgentActorId override updates scenario entry.
      if (override?.entryAgentActorId?.trim()) {
        sc.entryActorId = override.entryAgentActorId.trim();
      }
      if (effective.actorId) {
        sc.roleActorIds.add(effective.actorId);
        if (effective.handoffMode === "direct_report") {
          sc.directReportByActor.set(
            effective.actorId,
            effective.handoffToActorId,
          );
        } else {
          sc.directReportByActor.delete(effective.actorId);
        }
      }
    } else if (effective.actorId) {
      sc.roleActorIds.delete(effective.actorId);
      sc.directReportByActor.delete(effective.actorId);
    }
  }

  // Track explicit user entry overrides per scenario_key across checked ops so
  // conflicting choices (parent + role, or multiple roles) block dry-run/apply
  // while a single explicit override over a raw model default remains valid.
  const explicitScenarioEntriesByKey = new Map<string, Set<string>>();
  for (const op of operations) {
    if (
      (op.kind !== "upsert_scenario" && op.kind !== "set_scenario_role") ||
      !op.payload.scenario_key
    ) {
      continue;
    }
    const override = overridesByOperationId[op.operation_id];
    const explicitEntry = override?.entryAgentActorId?.trim();
    if (!explicitEntry) continue;
    const helperStatus = operationHelperStatus(
      op,
      roster.helpersById,
      override,
      existingGroups,
      existingScenarios,
    );
    if (!op.selectable || helperStatus !== "eligible") continue;
    if (!selectedIds.has(op.operation_id)) continue;
    const bucket = explicitScenarioEntriesByKey.get(op.payload.scenario_key);
    if (bucket) bucket.add(explicitEntry);
    else {
      explicitScenarioEntriesByKey.set(
        op.payload.scenario_key,
        new Set([explicitEntry]),
      );
    }
  }

  function buildScenarioParticipantSet(
    sc: SimulatedScenarioState | undefined,
  ): ReadonlySet<string> | undefined {
    if (!sc) return undefined;
    const participants = new Set<string>(sc.roleActorIds);
    if (sc.entryActorId) participants.add(sc.entryActorId);
    return participants;
  }

  const items: EffectiveCrewOperationView[] = [];
  const itemsById = new Map<string, EffectiveCrewOperationView>();
  const selectedItems: EffectiveCrewOperationView[] = [];
  const selectedBlockingIssues: CrewPlanIssue[] = [];

  for (const op of operations) {
    const override = overridesByOperationId[op.operation_id];
    const effective = resolveEffectiveOperation(op, override);
    const helperStatus = operationHelperStatus(
      op,
      roster.helpersById,
      override,
      existingGroups,
      existingScenarios,
    );
    const selectable = op.selectable && helperStatus === "eligible";
    const checked = selectable && selectedIds.has(op.operation_id);
    const archivedCleanup = isArchivedCleanupOperation(op, roster.helpersById);

    const groupKey = op.payload.group_key;
    const scenarioKey = op.payload.scenario_key;
    const existingGroup = groupKey
      ? existingGroupByKey.get(groupKey)
      : undefined;
    const existingScenario = scenarioKey
      ? existingScenarioByKey.get(scenarioKey)
      : undefined;
    const parentGroupOp = groupKey ? proposedGroupOps.get(groupKey) : undefined;
    const parentScenarioOp = scenarioKey
      ? proposedScenarioOps.get(scenarioKey)
      : undefined;

    const parentGroupOverride = parentGroupOp
      ? overridesByOperationId[parentGroupOp.operation_id]
      : undefined;

    const effectiveGroupName = (() => {
      if (op.kind === "upsert_group") {
        return (
          override?.groupName?.trim() ||
          op.payload.group_name?.trim() ||
          existingGroup?.name ||
          undefined
        );
      }
      if (
        op.kind === "assign_group_member" ||
        op.kind === "remove_group_member"
      ) {
        if (parentGroupOp && selectedIds.has(parentGroupOp.operation_id)) {
          return (
            parentGroupOverride?.groupName?.trim() ||
            parentGroupOp.payload.group_name?.trim() ||
            override?.groupName?.trim() ||
            op.payload.group_name?.trim() ||
            existingGroup?.name ||
            undefined
          );
        }
        return (
          override?.groupName?.trim() ||
          existingGroup?.name ||
          op.payload.group_name?.trim() ||
          undefined
        );
      }
      return undefined;
    })();

    const effectiveScenarioName = (() => {
      if (op.kind === "upsert_scenario") {
        return (
          op.payload.scenario_name?.trim() ||
          existingScenario?.name ||
          undefined
        );
      }
      if (
        op.kind === "set_scenario_role" ||
        op.kind === "remove_scenario_role"
      ) {
        if (
          parentScenarioOp &&
          selectedIds.has(parentScenarioOp.operation_id)
        ) {
          return (
            parentScenarioOp.payload.scenario_name?.trim() ||
            op.payload.scenario_name?.trim() ||
            existingScenario?.name ||
            undefined
          );
        }
        return (
          existingScenario?.name ||
          op.payload.scenario_name?.trim() ||
          undefined
        );
      }
      return undefined;
    })();

    const targetHelper =
      op.kind === "upsert_scenario"
        ? resolveHelperDisplay(effective.entryAgentActorId, roster)
        : resolveHelperDisplay(effective.actorId, roster);
    const entryHelper = resolveHelperDisplay(
      effective.entryAgentActorId,
      roster,
    );

    // Never infer a direct_report recipient from stale proposal disclosure or
    // scenario entry when payload.handoff_to_actor_id and overrides are absent;
    // backend validateDirectReportRecipient strictly requires an explicit target.
    const effectiveHandoffToActorId = effective.handoffToActorId;
    const handoffRecipient = resolveHelperDisplay(
      effectiveHandoffToActorId,
      roster,
    );

    const groupMembers: ResolvedHelperDisplay[] = resolveGroupMembers(
      op,
      roster.helpersById,
    ).map((member) => {
      const resolved = resolveHelperDisplay(member.actorId, roster);
      return (
        resolved ?? {
          actorId: member.actorId,
          ambiguous: false,
          displayName: member.displayName,
          label: member.displayName,
          status: member.status,
        }
      );
    });

    const issues: CrewPlanIssue[] = [];

    // 1. Helper availability / archived checks
    if (!isCrewRemovalOperation(op)) {
      if (helperStatus === "archived") {
        issues.push({ code: "helper_archived", operationId: op.operation_id });
      } else if (helperStatus === "unavailable") {
        issues.push({
          code: "helper_unavailable",
          operationId: op.operation_id,
        });
      }
    } else if (helperStatus === "unavailable") {
      issues.push({
        code: "helper_unavailable",
        operationId: op.operation_id,
      });
    }

    // 2. Duplicate-name ambiguity guard (never silently apply indistinguishable names)
    if (!isCrewRemovalOperation(op)) {
      const referencedHelpers = [
        targetHelper,
        entryHelper,
        handoffRecipient,
        ...groupMembers,
      ].filter((ref): ref is ResolvedHelperDisplay => Boolean(ref));
      const ambiguousRef = referencedHelpers.find(
        (ref) => ref.status === "eligible" && ref.ambiguous,
      );
      if (ambiguousRef) {
        issues.push({
          code: "ambiguous_helper_name",
          helperName: ambiguousRef.displayName,
          operationId: op.operation_id,
        });
      }
    }

    // 3. Required parent dependency guard (B2): unchecked parent group/scenario
    // must NEVER be auto-created or silently re-selected; existing parents stay editable.
    if (op.kind === "assign_group_member" && groupKey) {
      const hasExistingParent = existingGroupByKey.has(groupKey);
      const hasSelectedParent = selectedValidGroupKeys.has(groupKey);
      if (!hasExistingParent && !hasSelectedParent) {
        issues.push({
          code: "missing_parent_group",
          operationId: op.operation_id,
          parentName:
            parentGroupOverride?.groupName?.trim() ||
            parentGroupOp?.payload.group_name?.trim() ||
            op.payload.group_name?.trim(),
          parentOperationId: parentGroupOp?.operation_id,
        });
      }
    }

    if (op.kind === "set_scenario_role" && scenarioKey) {
      const hasExistingParent = existingScenarioByKey.has(scenarioKey);
      const hasSelectedParent = selectedValidScenarioKeys.has(scenarioKey);
      if (!hasExistingParent && !hasSelectedParent) {
        issues.push({
          code: "missing_parent_scenario",
          operationId: op.operation_id,
          parentName:
            parentScenarioOp?.payload.scenario_name?.trim() ||
            op.payload.scenario_name?.trim(),
          parentOperationId: parentScenarioOp?.operation_id,
        });
      }
    }

    // 3b. Conflicting explicit scenario entry overrides across checked items on
    // the same scenario_key (parent + role, or multiple roles).
    if (
      checked &&
      scenarioKey &&
      (op.kind === "upsert_scenario" || op.kind === "set_scenario_role") &&
      override?.entryAgentActorId?.trim()
    ) {
      const explicitEntries = explicitScenarioEntriesByKey.get(scenarioKey);
      if (explicitEntries && explicitEntries.size > 1) {
        issues.push({
          code: "conflicting_scenario_entry_override",
          operationId: op.operation_id,
          targetName: effectiveScenarioName,
        });
      }
    }

    // 4. Handoff recipient & direct_report scope/reachability guard (B5 + ask_user_first self-handoff)
    if (
      op.kind === "set_scenario_role" &&
      effective.actorId &&
      effectiveHandoffToActorId &&
      effectiveHandoffToActorId === effective.actorId
    ) {
      issues.push({
        code: "self_handoff_recipient",
        operationId: op.operation_id,
      });
    }

    let directReport: DirectReportDisclosure | undefined;
    if (
      op.kind === "set_scenario_role" &&
      effective.handoffMode === "direct_report"
    ) {
      const serverScope = op.direct_report_disclosure?.content_scope
        ? normalizeVisibleText(op.direct_report_disclosure.content_scope)
        : "";
      const deliveryScope = serverScope || DEFAULT_DIRECT_REPORT_CONTENT_SCOPE;
      const responsibility = op.payload.responsibility?.trim() || undefined;
      directReport = {
        deliveryScope,
        recipient: handoffRecipient,
        responsibility,
        sender: targetHelper,
      };
      if (!effectiveHandoffToActorId) {
        issues.push({
          code: "missing_direct_report_recipient",
          operationId: op.operation_id,
        });
      } else if (
        effective.actorId &&
        effectiveHandoffToActorId === effective.actorId
      ) {
        // Already recorded as self_handoff_recipient above.
      } else if (handoffRecipient?.status === "archived") {
        if (!issues.some((i) => i.code === "helper_archived")) {
          issues.push({
            code: "helper_archived",
            operationId: op.operation_id,
          });
        }
      } else if (handoffRecipient?.status === "unavailable") {
        if (!issues.some((i) => i.code === "helper_unavailable")) {
          issues.push({
            code: "helper_unavailable",
            operationId: op.operation_id,
          });
        }
      } else {
        const finalSc = scenarioKey
          ? finalScenarioByKey.get(scenarioKey)
          : undefined;
        const participants = buildScenarioParticipantSet(finalSc);
        if (participants && !participants.has(effectiveHandoffToActorId)) {
          issues.push({
            code: "direct_report_recipient_not_in_scenario",
            helperName:
              handoffRecipient?.label ?? handoffRecipient?.displayName,
            operationId: op.operation_id,
            targetName: effectiveScenarioName,
          });
        }
      }
    }

    // 4b. Removing a role or moving scenario entry must not strand an active
    // direct_report role on a recipient who is no longer a scenario participant.
    if (
      checked &&
      scenarioKey &&
      (op.kind === "remove_scenario_role" || op.kind === "upsert_scenario")
    ) {
      const finalSc = finalScenarioByKey.get(scenarioKey);
      const participants = buildScenarioParticipantSet(finalSc);
      if (finalSc && participants) {
        const departedActorId =
          op.kind === "remove_scenario_role"
            ? effective.actorId
            : existingScenario?.entry_agent_actor_id &&
                existingScenario.entry_agent_actor_id !== finalSc.entryActorId
              ? existingScenario.entry_agent_actor_id
              : undefined;
        if (
          departedActorId &&
          !participants.has(departedActorId) &&
          Array.from(finalSc.directReportByActor.values()).includes(
            departedActorId,
          )
        ) {
          const departedDisplay = resolveHelperDisplay(departedActorId, roster);
          issues.push({
            code: "direct_report_recipient_not_in_scenario",
            helperName: departedDisplay?.label ?? departedDisplay?.displayName,
            operationId: op.operation_id,
            targetName: effectiveScenarioName,
          });
        }
      }
    }

    // 5. Strict Life Wheel focus_area scope guard (B3): when the user filters
    // specific Life Wheel areas, block mutations targeting untagged or
    // unselected-area existing groups/scenarios as well as unscoped operations
    // across groups, scenarios, and mixed proposals.
    if (activeFocusAreas.length > 0) {
      const activeFocusAreaSet = new Set(activeFocusAreas);
      const opArea = op.payload.focus_area;
      const existingGroupOutOfScope =
        existingGroup !== undefined &&
        (!existingGroup.focus_area ||
          !activeFocusAreaSet.has(existingGroup.focus_area));
      const existingScenarioOutOfScope =
        existingScenario !== undefined &&
        (!existingScenario.focus_area ||
          !activeFocusAreaSet.has(existingScenario.focus_area));
      const opAreaOutOfScope = !opArea || !activeFocusAreaSet.has(opArea);

      if (
        existingGroupOutOfScope ||
        existingScenarioOutOfScope ||
        opAreaOutOfScope
      ) {
        issues.push({
          code: "focus_area_scope_mismatch",
          operationId: op.operation_id,
          targetName: existingGroupOutOfScope
            ? existingGroup?.name
            : existingScenarioOutOfScope
              ? existingScenario?.name
              : (effectiveGroupName ??
                effectiveScenarioName ??
                op.target_label),
        });
      }
    }

    // 6. Non-blocking note when upsert_scenario references an unchecked group
    const unlinkedParentGroupName =
      op.kind === "upsert_scenario" &&
      groupKey &&
      !existingGroupByKey.has(groupKey) &&
      !selectedValidGroupKeys.has(groupKey) &&
      parentGroupOp
        ? parentGroupOverride?.groupName?.trim() ||
          parentGroupOp.payload.group_name?.trim()
        : undefined;

    const finalScenarioForOp = scenarioKey
      ? finalScenarioByKey.get(scenarioKey)
      : undefined;
    const scenarioParticipantActorIds =
      buildScenarioParticipantSet(finalScenarioForOp);
    const scenarioHasActiveRoles = finalScenarioForOp
      ? finalScenarioForOp.roleActorIds.size > 0
      : undefined;
    const effectiveScenarioEntryHelper = resolveHelperDisplay(
      finalScenarioForOp?.entryActorId,
      roster,
    );

    const view: EffectiveCrewOperationView = {
      actorId: effective.actorId,
      checked,
      customized: effective.customized,
      directReport,
      effectiveGroupName,
      effectiveHandoffMode: effective.handoffMode,
      effectiveHandoffToActorId,
      effectiveResponsibility: op.payload.responsibility?.trim() || undefined,
      effectiveScenarioEntryHelper,
      effectiveScenarioName,
      entryHelper,
      groupMembers,
      handoffRecipient,
      helperStatus,
      isArchivedCleanup: archivedCleanup,
      issues,
      operation: op,
      scenarioHasActiveRoles,
      scenarioParticipantActorIds,
      selectable,
      targetHelper,
      unlinkedParentGroupName,
    };

    items.push(view);
    itemsById.set(op.operation_id, view);
    if (checked) {
      selectedItems.push(view);
      for (const issue of issues) {
        selectedBlockingIssues.push(issue);
      }
    }
  }

  return {
    hasBlockingSelectedIssues: selectedBlockingIssues.length > 0,
    items,
    itemsById,
    roster,
    selectedBlockingIssues,
    selectedItems,
  };
}

/**
 * Identifies persisted scenarios that currently reference an archived helper
 * (entry, role, or handoff target) so the UI surfaces N1 cleanup visibility.
 */
export function findScenariosWithArchivedHelpers(
  scenarios: readonly CrewScenario[],
  helpersById: ReadonlyMap<string, CrewHelperSummary> | undefined,
): ReadonlySet<string> {
  const affected = new Set<string>();
  if (!helpersById) return affected;
  for (const scenario of scenarios) {
    if (helpersById.get(scenario.entry_agent_actor_id)?.status === "archived") {
      affected.add(scenario.id);
      continue;
    }
    for (const role of scenario.roles) {
      if (
        helpersById.get(role.actor_id)?.status === "archived" ||
        (role.handoff_to_actor_id &&
          helpersById.get(role.handoff_to_actor_id)?.status === "archived")
      ) {
        affected.add(scenario.id);
        break;
      }
    }
  }
  return affected;
}
