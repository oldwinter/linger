import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";
import { useRef, useState } from "react";

import { pluginRuntimeSelection } from "@/features/local-computer/local-plugin";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

import {
  type AgentMoveTarget,
  findReadyRuntime,
  findWritableGrant,
  type LocalComputer,
  resolveDefaultRuntimeModel,
  resolveModelOnRuntime,
  resolveReasoningEffort,
} from "./agent-move-target";
import {
  getRememberedAgentModelReasoningEffort,
  reasoningEffortEntryKey,
} from "./model-reasoning-effort-memory";

interface DirtyMoveFields {
  readonly computer: boolean;
  readonly model: boolean;
  readonly reasoningEffort: boolean;
  readonly runtime: boolean;
}

const CLEAN_FIELDS: DirtyMoveFields = {
  computer: false,
  model: false,
  reasoningEffort: false,
  runtime: false,
};

/** The Computer, Runtime, model, and reasoning an Agent's Runtime settings
 * change to. Choosing another Computer applies the move defaults: the current
 * Runtime stays when it is ready there (model kept or first, reasoning kept
 * or default); otherwise the Runtime is left empty for an explicit choice. */
export function useAgentMoveTarget(
  registration: TeamHubTenantAgent,
  computers: readonly LocalComputer[] | undefined,
  tenantId: string = registration.actor.tenant_id,
) {
  const current = registration.runtime.placement;
  const currentComputerId = current?.computer_id ?? "";
  const registrationIdentity = `${registration.actor.id}:${registration.configuration_revision}`;
  const [syncedIdentity, setSyncedIdentity] = useState(registrationIdentity);
  const [dirtyFields, setDirtyFields] = useState<DirtyMoveFields>(CLEAN_FIELDS);
  const [computerId, setComputerId] = useState(currentComputerId);
  const [runtimeType, setRuntimeType] = useState<TeamHubLocalRuntimeType | "">(
    current?.runtime_type ?? "codex",
  );
  const [pluginId, setPluginId] = useState<string | undefined>(undefined);
  const [requestedModel, setRequestedModel] = useState(
    registration.runtime.model,
  );
  const [requestedReasoningEffort, setRequestedReasoningEffort] =
    useState<TeamHubAgentReasoningEffort>(
      registration.runtime.reasoning_effort ?? "",
    );
  // Ephemeral in-dialog effort stash keyed by `${runtimeType}::${canonicalModelId}`
  // so first-time `Model A -> Model B -> Model A` inside an open dialog restores
  // Model A's effort immediately without persisting to browser storage before PATCH succeeds.
  const sessionEffortStashRef = useRef<
    Map<string, TeamHubAgentReasoningEffort>
  >(new Map());

  // When an out-of-band update (such as the quick thinking-effort switcher)
  // advances the agent's configuration revision while the dialog is open, sync
  // every untouched field to the latest server state without clobbering edits
  // the user explicitly made in this dialog.
  if (registrationIdentity !== syncedIdentity) {
    const sameAgent = syncedIdentity.startsWith(`${registration.actor.id}:`);
    setSyncedIdentity(registrationIdentity);
    if (!sameAgent) {
      setDirtyFields(CLEAN_FIELDS);
      setComputerId(currentComputerId);
      setRuntimeType(current?.runtime_type ?? "codex");
      setPluginId(undefined);
      setRequestedModel(registration.runtime.model);
      setRequestedReasoningEffort(registration.runtime.reasoning_effort ?? "");
    } else {
      if (!dirtyFields.computer) {
        setComputerId(currentComputerId);
      }
      if (!dirtyFields.computer && !dirtyFields.runtime) {
        setRuntimeType(current?.runtime_type ?? "codex");
        setPluginId(undefined);
      }
      if (!dirtyFields.computer && !dirtyFields.runtime && !dirtyFields.model) {
        setRequestedModel(registration.runtime.model);
      }
      if (
        !dirtyFields.computer &&
        !dirtyFields.runtime &&
        !dirtyFields.model &&
        !dirtyFields.reasoningEffort
      ) {
        setRequestedReasoningEffort(
          registration.runtime.reasoning_effort ?? "",
        );
      }
    }
  }

  const computerList: readonly LocalComputer[] | undefined = Array.isArray(
    computers,
  )
    ? computers
    : undefined;
  const moving = computerId !== currentComputerId;
  const computer = computerList?.find(
    (item) => item.computer_id === computerId,
  );
  const grants = Array.isArray(computer?.workspace_grants)
    ? computer.workspace_grants
    : [];
  const runtimes = Array.isArray(computer?.runtimes) ? computer.runtimes : [];
  // Keep the Agent's current writable workspace on its Computer; if that
  // grant was removed or downgraded, fall back to a writable workspace on the
  // same Computer because Runtime settings does not offer a workspace picker.
  const grant = !computer
    ? undefined
    : moving
      ? findWritableGrant(computer)
      : (grants.find(
          (item) =>
            item.grant_id === current?.workspace_grant_id &&
            item.mode === "workspace-write",
        ) ?? findWritableGrant(computer));
  const reported = runtimes.find((item) => item.type === runtimeType);
  const plugins = pluginRuntimeSelection({
    computer,
    runtime: reported,
    pluginId,
    modelId: requestedModel,
    models:
      reported?.status === "ready" && Array.isArray(reported.models)
        ? reported.models
        : [],
  });
  const { runtime, modelOptions } = plugins;
  const defaultModel = resolveDefaultRuntimeModel(modelOptions, runtimeType);
  // A Runtime chosen before it was ready has no model yet; once the Computer
  // reports it ready, it gets the model it would have had if chosen then.
  const rawModel =
    requestedModel ||
    (pluginId
      ? (plugins.defaultModel?.id ?? "")
      : runtime?.status === "ready"
        ? resolveModelOnRuntime(registration, runtime).model
        : "");
  const selectedModel = runtimeType
    ? findRuntimeModelMatch(modelOptions, runtimeType, rawModel)
    : undefined;
  const model = selectedModel?.id ?? rawModel;
  // Preserve logical default model IDs (e.g. `codex-default`, `pi-default`)
  // verbatim when the user has not explicitly picked a different model on the
  // same Computer and Runtime.
  const preserveSavedLogicalModel =
    !moving &&
    !dirtyFields.model &&
    runtimeType === current?.runtime_type &&
    selectedModel !== undefined &&
    rawModel === registration.runtime.model;
  const patchModel = preserveSavedLogicalModel
    ? registration.runtime.model
    : model;
  // The Runtime as the Computer last reported it; an offline Computer runs
  // the Agent once it connects.
  const localReady = runtime?.status === "ready" && !computer?.upgrade_required;
  const savedUnavailableEffort =
    !selectedModel && model === registration.runtime.model
      ? registration.runtime.reasoning_effort
      : undefined;
  const reasoningEffort = (() => {
    const allowed = Array.isArray(selectedModel?.allowed_reasoning_effort)
      ? selectedModel.allowed_reasoning_effort
      : [];
    if (
      requestedReasoningEffort &&
      allowed.includes(requestedReasoningEffort)
    ) {
      return requestedReasoningEffort;
    }
    const saved = registration.runtime.reasoning_effort;
    const savedMatchesSelected =
      registration.runtime.model === model ||
      (runtimeType !== "" &&
        selectedModel !== undefined &&
        findRuntimeModelMatch(
          modelOptions,
          runtimeType,
          registration.runtime.model,
        )?.id === selectedModel.id);
    if (
      current?.runtime_type === runtimeType &&
      savedMatchesSelected &&
      saved &&
      allowed.includes(saved)
    ) {
      return saved;
    }
    return resolveReasoningEffort(selectedModel, undefined);
  })();
  const target: AgentMoveTarget | undefined =
    computer && grant && runtimeType && patchModel
      ? {
          computerId: computer.computer_id,
          model: patchModel,
          reasoningEffort,
          runtimeType,
          workspaceGrantId: grant.grant_id,
        }
      : undefined;

  function stashOutgoingEffort() {
    if (!runtimeType || !model || !reasoningEffort) return;
    const key = reasoningEffortEntryKey(runtimeType, model);
    if (key) {
      sessionEffortStashRef.current.set(key, reasoningEffort);
    }
    if (patchModel && patchModel !== model) {
      const patchKey = reasoningEffortEntryKey(runtimeType, patchModel);
      if (patchKey) {
        sessionEffortStashRef.current.set(patchKey, reasoningEffort);
      }
    }
  }

  function resolveRememberedAllowedEffort(
    targetRuntimeType: TeamHubLocalRuntimeType,
    targetModels: readonly LocalComputer["runtimes"][number]["models"][number][],
    candidateModelId: string,
    includeSessionStash: boolean,
  ): TeamHubAgentReasoningEffort | undefined {
    const nextCatalogModel = findRuntimeModelMatch(
      targetModels,
      targetRuntimeType,
      candidateModelId,
    );
    const allowed = Array.isArray(nextCatalogModel?.allowed_reasoning_effort)
      ? nextCatalogModel.allowed_reasoning_effort
      : [];
    if (!nextCatalogModel || allowed.length === 0) return undefined;

    const allowedSet = new Set(allowed);
    const lookupIds =
      nextCatalogModel.id === candidateModelId
        ? [nextCatalogModel.id]
        : [nextCatalogModel.id, candidateModelId];
    for (const lookupId of lookupIds) {
      const stored = getRememberedAgentModelReasoningEffort({
        agentId: registration.actor.id,
        modelId: lookupId,
        runtimeType: targetRuntimeType,
        tenantId,
      });
      if (stored && allowedSet.has(stored)) {
        return stored;
      }
    }
    if (includeSessionStash) {
      for (const lookupId of lookupIds) {
        const entryKey = reasoningEffortEntryKey(targetRuntimeType, lookupId);
        const stashed = entryKey
          ? sessionEffortStashRef.current.get(entryKey)
          : undefined;
        if (stashed && allowedSet.has(stashed)) {
          return stashed;
        }
      }
    }
    return undefined;
  }

  function selectComputer(nextComputerId: string) {
    if (nextComputerId === computerId) return;
    stashOutgoingEffort();
    setDirtyFields({
      computer: nextComputerId !== currentComputerId,
      model: false,
      reasoningEffort: false,
      runtime: false,
    });
    setComputerId(nextComputerId);
    setPluginId(undefined);
    if (nextComputerId === currentComputerId) {
      const nextRuntimeType = current?.runtime_type ?? "codex";
      const homeComputer = computerList?.find(
        (item) => item.computer_id === currentComputerId,
      );
      const homeRuntime = homeComputer?.runtimes?.find(
        (item) => item.type === nextRuntimeType && item.status === "ready",
      );
      const remembered =
        homeRuntime && Array.isArray(homeRuntime.models)
          ? resolveRememberedAllowedEffort(
              nextRuntimeType,
              homeRuntime.models,
              registration.runtime.model,
              false,
            )
          : undefined;
      setRuntimeType(nextRuntimeType);
      setRequestedModel(registration.runtime.model);
      setRequestedReasoningEffort(
        remembered ?? registration.runtime.reasoning_effort ?? "",
      );
      return;
    }
    const nextComputer = computerList?.find(
      (item) => item.computer_id === nextComputerId,
    );
    const ready = nextComputer
      ? findReadyRuntime(nextComputer, current?.runtime_type)
      : undefined;
    if (!ready) {
      setRuntimeType("");
      setRequestedModel("");
      setRequestedReasoningEffort("");
      return;
    }
    const selection = resolveModelOnRuntime(registration, ready);
    if (ready.type === "acp" && !selection.model) {
      setRuntimeType("");
      setRequestedModel("");
      setRequestedReasoningEffort("");
      return;
    }
    const remembered = Array.isArray(ready.models)
      ? resolveRememberedAllowedEffort(
          ready.type,
          ready.models,
          selection.model,
          false,
        )
      : undefined;
    setRuntimeType(ready.type);
    setRequestedModel(selection.model);
    setRequestedReasoningEffort(remembered ?? selection.reasoningEffort ?? "");
  }

  function selectRuntime(value: string) {
    const next = plugins.runtimeChoice(value);
    const nextRuntimeType: TeamHubLocalRuntimeType | "" =
      next.runtimeType ?? "";
    if (nextRuntimeType === runtimeType && next.pluginId === pluginId) return;
    stashOutgoingEffort();
    setDirtyFields((prev) => ({
      ...prev,
      model: false,
      reasoningEffort: false,
      runtime: true,
    }));
    setRuntimeType(nextRuntimeType);
    setPluginId(next.pluginId);
    if (!next.pluginId && nextRuntimeType) {
      const nextRuntime = runtimes.find(
        (item) => item.type === nextRuntimeType,
      );
      if (nextRuntime?.status === "ready") {
        const selection = resolveModelOnRuntime(registration, nextRuntime);
        const remembered = Array.isArray(nextRuntime.models)
          ? resolveRememberedAllowedEffort(
              nextRuntimeType,
              nextRuntime.models,
              selection.model,
              true,
            )
          : undefined;
        setRequestedModel(selection.model);
        setRequestedReasoningEffort(
          remembered ?? selection.reasoningEffort ?? "",
        );
        return;
      }
    }
    setRequestedModel("");
    setRequestedReasoningEffort("");
  }

  function selectModel(nextModel: string) {
    if (nextModel === model) return;
    stashOutgoingEffort();
    const restoredSavedSentinel =
      !moving &&
      runtimeType !== "" &&
      runtimeType === current?.runtime_type &&
      registration.runtime.model === `${runtimeType}-default` &&
      defaultModel !== null &&
      nextModel === defaultModel.id;

    setDirtyFields((prev) => ({
      ...prev,
      model: !restoredSavedSentinel,
    }));
    setRequestedModel(
      restoredSavedSentinel ? registration.runtime.model : nextModel,
    );

    if (runtimeType !== "") {
      const remembered = resolveRememberedAllowedEffort(
        runtimeType,
        modelOptions,
        restoredSavedSentinel ? registration.runtime.model : nextModel,
        true,
      );
      if (remembered) {
        setRequestedReasoningEffort(remembered);
      }
    }
  }

  function selectReasoningEffort(nextEffort: TeamHubAgentReasoningEffort) {
    if (nextEffort === reasoningEffort) return;
    setDirtyFields((prev) => ({
      ...prev,
      reasoningEffort: true,
    }));
    setRequestedReasoningEffort(nextEffort);
  }

  return {
    computer,
    computerId,
    activePlugin: plugins.activePlugin,
    defaultModel,
    enabledPlugins: plugins.enabledPlugins,
    grant,
    localReady,
    model,
    modelOptions,
    moving,
    reasoningEffort,
    runtime,
    runtimeType,
    savedUnavailableEffort,
    selectComputer,
    selectModel,
    selectReasoningEffort,
    selectRuntime,
    selectedModel,
    target,
  };
}
