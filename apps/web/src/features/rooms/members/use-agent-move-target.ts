import { findRuntimeModelMatch } from "@linger/service-kit/local-pi-model";
import { useState } from "react";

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
  resolveModelOnRuntime,
} from "./agent-move-target";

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
  const [requestedModel, setRequestedModel] = useState(
    registration.runtime.model,
  );
  const [requestedReasoningEffort, setRequestedReasoningEffort] =
    useState<TeamHubAgentReasoningEffort>(
      registration.runtime.reasoning_effort ?? "",
    );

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
      setRequestedModel(registration.runtime.model);
      setRequestedReasoningEffort(registration.runtime.reasoning_effort ?? "");
    } else {
      if (!dirtyFields.computer) {
        setComputerId(currentComputerId);
      }
      if (!dirtyFields.computer && !dirtyFields.runtime) {
        setRuntimeType(current?.runtime_type ?? "codex");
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
  const runtime = runtimes.find((item) => item.type === runtimeType);
  const modelOptions =
    runtime?.status === "ready" && Array.isArray(runtime.models)
      ? runtime.models
      : [];
  // A Runtime chosen before it was ready has no model yet; once the Computer
  // reports it ready, it gets the model it would have had if chosen then.
  const rawModel =
    requestedModel ||
    (runtime?.status === "ready"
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
    if (allowed.includes(requestedReasoningEffort)) {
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
    const selectedDefault = selectedModel?.default_reasoning_effort;
    if (selectedDefault && allowed.includes(selectedDefault)) {
      return selectedDefault;
    }
    return allowed[0];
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

  function selectComputer(nextComputerId: string) {
    if (nextComputerId === computerId) return;
    setDirtyFields({
      computer: nextComputerId !== currentComputerId,
      model: false,
      reasoningEffort: false,
      runtime: false,
    });
    setComputerId(nextComputerId);
    if (nextComputerId === currentComputerId) {
      setRuntimeType(current?.runtime_type ?? "codex");
      setRequestedModel(registration.runtime.model);
      setRequestedReasoningEffort(registration.runtime.reasoning_effort ?? "");
      return;
    }
    const target = computerList?.find(
      (item) => item.computer_id === nextComputerId,
    );
    const ready = target
      ? findReadyRuntime(target, current?.runtime_type)
      : undefined;
    if (!ready) {
      setRuntimeType("");
      setRequestedModel("");
      setRequestedReasoningEffort("");
      return;
    }
    const selection = resolveModelOnRuntime(registration, ready);
    setRuntimeType(ready.type);
    setRequestedModel(selection.model);
    setRequestedReasoningEffort(selection.reasoningEffort ?? "");
  }

  function selectRuntime(next: TeamHubLocalRuntimeType) {
    if (next === runtimeType) return;
    const nextRuntime = runtimes.find((item) => item.type === next);
    setDirtyFields((prev) => ({
      ...prev,
      model: false,
      reasoningEffort: false,
      runtime: true,
    }));
    setRuntimeType(next);
    if (nextRuntime?.status === "ready") {
      const selection = resolveModelOnRuntime(registration, nextRuntime);
      setRequestedModel(selection.model);
      setRequestedReasoningEffort(selection.reasoningEffort ?? "");
      return;
    }
    setRequestedModel("");
    setRequestedReasoningEffort("");
  }

  function selectModel(nextModel: string) {
    if (nextModel === model) return;
    setDirtyFields((prev) => ({
      ...prev,
      model: true,
    }));
    setRequestedModel(nextModel);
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
