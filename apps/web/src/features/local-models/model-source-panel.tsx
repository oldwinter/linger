import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Hint } from "@/features/local-computer/computer-hint";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import {
  anotherMeQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
} from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  type ModelSourceFailure,
  modelSourceFailureCopy,
  modelSourceModeLabels,
  modelSourceRuntimeLabels,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import {
  invalidateOfflineComputer,
  tenantLocalModelsQueryKey,
} from "./local-models-queries";
import { joinList } from "./local-models-rules";
import {
  type ModelSourceMode,
  type ModelSourceStatus,
  type ModelSourceSwitchRequest,
  type ModelSourceView,
  modelSourceQueryKey,
  switchModelSource,
} from "./model-source-queries";
import { resolveByokDisplayLabel } from "./locmodel-ux-lingerx/byok-alias-helpers";
import {
  ModelStorageRelocateShortcut,
  type ModelMoveDetailsScope,
} from "./locmodel-ux-lingerx/model-storage-relocate-panel";

const modes: readonly ModelsPageTab[] = [
  "local",
  "self_hosted",
  "subscription",
  "byok",
];

function safeRuntimeLabel(runtime: string | null | undefined): string {
  if (runtime && Object.hasOwn(modelSourceRuntimeLabels, runtime)) {
    return modelSourceRuntimeLabels[
      runtime as keyof typeof modelSourceRuntimeLabels
    ];
  }
  return typeof runtime === "string" ? runtime : "";
}

export interface MagpieSourceContext {
  readonly magpieActive?: boolean;
  readonly magpieTakenOverRuntimes?: ReadonlySet<string>;
}

/** What the page says the Computer's Agents run on now. */
export function activeSourceLabel(
  status: ModelSourceStatus,
  t: Translate,
  magpie?: MagpieSourceContext,
) {
  const runtime = safeRuntimeLabel(status.runtime);
  if (status.self_hosted?.active) {
    const endpointModel =
      typeof status.self_hosted.endpoint?.model_id === "string" &&
      status.self_hosted.endpoint.model_id.trim()
        ? status.self_hosted.endpoint.model_id.trim()
        : runtime;
    return t(m.sourceHosted, {
      model: endpointModel,
    });
  }
  if (status.mode === "byok") {
    const model = resolveByokDisplayLabel(status.byok, runtime);
    return model ? t(m.sourceByok, { model }) : t(m.modeByok);
  }
  if (status.mode === "subscription") {
    if (magpie?.magpieActive) {
      if (
        status.runtime &&
        magpie.magpieTakenOverRuntimes?.has(status.runtime)
      ) {
        return t(m.sourceMagpie, {
          runtime: runtime || t(m.modeAgentRuntimes),
        });
      }
      return t(m.sourceDirect, {
        runtime: runtime || t(m.modeAgentRuntimes),
      });
    }
    return runtime
      ? t(m.sourceSubscription, { runtime })
      : t(m.modeSubscription);
  }
  return t(m.modeLocal);
}

export interface ModelSourceSwitcher {
  clearFeedback: () => void;
  failure: string | undefined;
  pending: ModelSourceSwitchRequest | undefined;
  request: (body: ModelSourceSwitchRequest) => void;
  saveRevision: number;
}

interface SwitchMutationVariables {
  body: ModelSourceSwitchRequest;
  computerId: string;
  seq: number;
  targetKey: string;
  tenantId: string;
}

function extractBusyAgentNames(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  const names: string[] = [];
  for (const detail of details) {
    if (detail === null || typeof detail !== "object") continue;
    const entry = detail as { field?: unknown; reason?: unknown };
    if (
      entry.field !== undefined &&
      typeof entry.field === "string" &&
      entry.field !== "" &&
      entry.field !== "agent"
    ) {
      continue;
    }
    if (typeof entry.reason !== "string") continue;
    const trimmed = entry.reason.trim();
    if (trimmed && !names.includes(trimmed)) {
      names.push(trimmed);
    }
  }
  return names;
}

/**
 * Switching may take minutes while the Computer installs a Runtime or starts
 * its gateway. When Agents are working, the owner chooses whether to end
 * their tasks; nothing changes until they do. Work that starts during the
 * switch is asked about once the Computer has switched.
 */
export function useModelSourceSwitch({
  computerId,
  computerName,
  currentStatus,
  magpieActive = false,
  magpieTakenOverRuntimes,
  offline = false,
  onSwitched,
  tenantId,
}: {
  computerId: string;
  computerName: string;
  currentStatus?: ModelSourceStatus;
  magpieActive?: boolean;
  magpieTakenOverRuntimes?: ReadonlySet<string>;
  offline?: boolean;
  onSwitched?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const targetKey = `${tenantId}:${computerId}`;
  const [stateTargetKey, setStateTargetKey] = useState(targetKey);
  const [busy, setBusy] = useState<{
    agents: string[];
    body: ModelSourceSwitchRequest;
  } | null>(null);
  const [leaveSubscription, setLeaveSubscription] =
    useState<ModelSourceSwitchRequest | null>(null);
  // The answer to the last switch, kept so its notice follows the language.
  const [switched, setSwitched] = useState<{
    forgetSelfHosted: boolean;
    view: ModelSourceView;
  } | null>(null);
  const [failureError, setFailureError] = useState<ModelSourceFailure | null>(
    null,
  );
  const [pendingBody, setPendingBody] = useState<
    ModelSourceSwitchRequest | undefined
  >(undefined);
  const [saveRevision, setSaveRevision] = useState(0);

  if (stateTargetKey !== targetKey) {
    setStateTargetKey(targetKey);
    setBusy(null);
    setLeaveSubscription(null);
    setSwitched(null);
    setFailureError(null);
    setPendingBody(undefined);
  }

  // Synchronous guards prevent double-submit clicks in the same tick and stop
  // late responses from a previous Computer or unmounted view from overwriting
  // local feedback state.
  const mountedRef = useRef(true);
  const activeTargetKeyRef = useRef(targetKey);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const onSwitchedRef = useRef(onSwitched);
  useEffect(() => {
    onSwitchedRef.current = onSwitched;
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const mutation = useMutation({
    mutationFn: (vars: SwitchMutationVariables) =>
      switchModelSource(client, vars.tenantId, vars.computerId, vars.body),
    onError: (error, vars) => {
      if (
        error instanceof TeamHubError &&
        error.code === "LOCAL_COMPUTER_OFFLINE"
      ) {
        void invalidateOfflineComputer(
          queryClient,
          vars.tenantId,
          vars.computerId,
        );
      } else {
        // A switch can fail after the Computer changed (work started meanwhile,
        // runtime auth expired, or no answer in time), so converge all related
        // caches to the authoritative backend state.
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: modelSourceQueryKey(vars.tenantId, vars.computerId),
          }),
          queryClient.invalidateQueries({
            queryKey: tenantLocalModelsQueryKey(vars.tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: localComputersQueryKey(vars.tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: tenantAgentsQueryKey(vars.tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: tenantAgentAvailabilityQueryKey(vars.tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: anotherMeQueryKey(vars.tenantId),
          }),
        ]);
      }
      if (
        !mountedRef.current ||
        activeTargetKeyRef.current !== vars.targetKey ||
        requestSeqRef.current !== vars.seq
      ) {
        return;
      }
      inFlightRef.current = false;
      setPendingBody(undefined);
      if (
        error instanceof TeamHubError &&
        error.code === "AGENT_HAS_ACTIVE_RUNS"
      ) {
        setFailureError(null);
        setBusy({
          agents: extractBusyAgentNames(error.details),
          body: vars.body,
        });
      } else {
        setFailureError(error instanceof TeamHubError ? error : {});
      }
    },
    onSuccess: (view, vars) => {
      queryClient.setQueryData(
        modelSourceQueryKey(vars.tenantId, vars.computerId),
        view,
      );
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: tenantLocalModelsQueryKey(vars.tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(vars.tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentsQueryKey(vars.tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: tenantAgentAvailabilityQueryKey(vars.tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: anotherMeQueryKey(vars.tenantId),
        }),
      ]);
      if (
        !mountedRef.current ||
        activeTargetKeyRef.current !== vars.targetKey ||
        requestSeqRef.current !== vars.seq
      ) {
        return;
      }
      inFlightRef.current = false;
      setPendingBody(undefined);
      setFailureError(null);
      setBusy(null);
      setLeaveSubscription(null);
      setSwitched({
        forgetSelfHosted: Boolean(vars.body.forget_self_hosted),
        view,
      });
      setSaveRevision((current) => current + 1);
      onSwitchedRef.current?.();
    },
  });

  const { reset: resetMutation } = mutation;
  useEffect(() => {
    if (activeTargetKeyRef.current === targetKey) return;
    activeTargetKeyRef.current = targetKey;
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    resetMutation();
  }, [resetMutation, targetKey]);

  function submit(body: ModelSourceSwitchRequest) {
    if (inFlightRef.current || offline) return;
    inFlightRef.current = true;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    setSwitched(null);
    setFailureError(null);
    setPendingBody(body);
    mutation.mutate({
      body,
      computerId,
      seq,
      targetKey,
      tenantId,
    });
  }

  const switcher: ModelSourceSwitcher = {
    clearFeedback: () => {
      setSwitched(null);
      setFailureError(null);
      if (mutation.isError) mutation.reset();
    },
    failure: failureError ? modelSourceFailureCopy(failureError, t) : undefined,
    pending: pendingBody,
    request: (body) => {
      if (inFlightRef.current || offline) return;
      if (
        currentStatus?.mode === "subscription" &&
        body.mode !== "subscription" &&
        !body.force_terminate &&
        !body.forget_self_hosted
      ) {
        setLeaveSubscription(body);
        return;
      }
      submit(body);
    },
    saveRevision,
  };
  const feedback = (
    <>
      {switched ? (
        <div className="mt-4">
          <FormFeedback tone="success">
            {switched.forgetSelfHosted
              ? t(m.hostedRemoved)
              : switchedNotice(switched.view, t, {
                  magpieActive,
                  magpieTakenOverRuntimes,
                })}
          </FormFeedback>
        </div>
      ) : null}
      {leaveSubscription && currentStatus ? (
        <LeaveSubscriptionDialog
          computerName={computerName}
          confirmDisabled={offline || pendingBody !== undefined}
          onClose={() => setLeaveSubscription(null)}
          onConfirm={() => {
            if (inFlightRef.current || offline) return;
            const body = leaveSubscription;
            setLeaveSubscription(null);
            submit(body);
          }}
          piScoped={isPiScopedSwitch(
            leaveSubscription.mode,
            currentStatus.direct_pi,
          )}
          runtimeLabel={safeRuntimeLabel(currentStatus.runtime)}
          targetLabel={t(
            leaveSubscription.self_hosted
              ? m.modeHosted
              : Object.hasOwn(modelSourceModeLabels, leaveSubscription.mode)
                ? modelSourceModeLabels[leaveSubscription.mode]
                : m.modeLocal,
          )}
        />
      ) : null}
      {busy ? (
        <TerminateTasksDialog
          agents={busy.agents}
          computerName={computerName}
          confirmDisabled={offline || pendingBody !== undefined}
          onClose={() => setBusy(null)}
          onConfirm={() => {
            if (inFlightRef.current || offline) return;
            const nextBody = { ...busy.body, force_terminate: true };
            setBusy(null);
            submit(nextBody);
          }}
          piScoped={isPiScopedSwitch(
            busy.body.mode,
            queryClient.getQueryData<ModelSourceView>(
              modelSourceQueryKey(tenantId, computerId),
            )?.status?.direct_pi,
          )}
        />
      ) : null}
    </>
  );
  return { feedback, switcher };
}

function isPiScopedSwitch(
  mode: ModelSourceMode,
  directPi: boolean | undefined,
) {
  return directPi === true && (mode === "byok" || mode === "local");
}

function nonNegativeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function formatAffectedAgentsNotice(
  message: typeof m.agentsDeferred | typeof m.agentsSkipped,
  count: number,
  names: readonly string[],
  t: Translate,
): string {
  if (names.length > 0) {
    return t(message, { count, names: joinList(names, t) });
  }
  return t(message, { count, names: "" })
    .replace(/\s*\(\)/u, "")
    .replace(/\uff08\uff09/u, "");
}

function switchedNotice(
  view: ModelSourceView,
  t: Translate,
  magpie?: MagpieSourceContext,
) {
  if (!view || typeof view !== "object") return t(m.switched);
  const updated = nonNegativeCount(view.updated_agent_count) ?? 0;
  const deferredAgents = Array.isArray(view.deferred_agents)
    ? view.deferred_agents.filter(
        (agent): agent is NonNullable<typeof agent> =>
          Boolean(agent) &&
          typeof agent === "object" &&
          typeof agent.name === "string" &&
          agent.name.trim().length > 0,
      )
    : [];
  const deferred =
    nonNegativeCount(view.deferred_agent_count) ?? deferredAgents.length;
  const skippedAgents = Array.isArray(view.skipped_agents)
    ? view.skipped_agents.filter(
        (agent): agent is NonNullable<typeof agent> =>
          Boolean(agent) &&
          typeof agent === "object" &&
          typeof agent.name === "string" &&
          agent.name.trim().length > 0,
      )
    : [];
  const skipped =
    nonNegativeCount(view.skipped_agent_count) ?? skippedAgents.length;
  const ended = nonNegativeCount(view.terminated_run_count) ?? 0;
  const status = view.status;
  if (
    !updated &&
    !deferred &&
    !skipped &&
    !ended &&
    status?.self_hosted?.active
  ) {
    return t(m.hostedSaved);
  }
  let headline: string;
  if (!status) {
    headline = t(m.switched);
  } else {
    const piScoped = isPiScopedSwitch(status.mode, status.direct_pi);
    const runtimeModel =
      typeof status.runtime_model === "string" ? status.runtime_model : "";
    const hasExplicitModel =
      status.mode === "subscription" &&
      Boolean(runtimeModel) &&
      !runtimeModel.endsWith("-default");
    const isMagpieRuntime = Boolean(
      magpie?.magpieActive &&
      typeof status.runtime === "string" &&
      status.runtime &&
      magpie.magpieTakenOverRuntimes?.has(status.runtime),
    );
    const sourceLabel = hasExplicitModel
      ? t(
          magpie?.magpieActive
            ? isMagpieRuntime
              ? m.sourceMagpieDetail
              : m.sourceDirectDetail
            : m.sourceSubscriptionDetail,
          {
            model: runtimeModel,
            runtime: safeRuntimeLabel(status.runtime),
          },
        )
      : activeSourceLabel(status, t, magpie);
    headline = t(piScoped ? m.agentsNowUse : m.agentsNowUseAll, {
      source: sourceLabel,
    });
  }
  const parts = [headline];
  if (updated > 0) parts.push(t(m.agentsMoved, { count: updated }));
  if (deferred > 0) {
    parts.push(
      formatAffectedAgentsNotice(
        m.agentsDeferred,
        deferred,
        deferredAgents.map((agent) => agent.name.trim()),
        t,
      ),
    );
  }
  if (skipped > 0) {
    parts.push(
      formatAffectedAgentsNotice(
        m.agentsSkipped,
        skipped,
        skippedAgents.map((agent) => agent.name.trim()),
        t,
      ),
    );
  }
  if (ended > 0) parts.push(t(m.tasksEnded, { count: ended }));
  return parts.reduce((first, second) => t(m.sentences, { first, second }));
}

function LeaveSubscriptionDialog({
  computerName,
  confirmDisabled = false,
  onClose,
  onConfirm,
  piScoped,
  runtimeLabel,
  targetLabel,
}: {
  computerName: string;
  confirmDisabled?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  piScoped: boolean;
  runtimeLabel: string;
  targetLabel: string;
}) {
  const t = useT();
  return (
    <ModalDialog
      footer={
        <>
          <Button onClick={onClose} size="compact" tone="secondary">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={confirmDisabled}
            onClick={onConfirm}
            size="compact"
            tone="primary"
          >
            {t(m.leaveSubscriptionConfirm)}
          </Button>
        </>
      }
      onClose={onClose}
      size="sm"
      title={t(m.leaveSubscriptionTitle)}
    >
      <p className="px-5 py-4 text-sm text-muted-foreground">
        {t(
          piScoped
            ? m.leaveSubscriptionDescriptionPi
            : m.leaveSubscriptionDescription,
          {
            computer: computerName,
            runtime: runtimeLabel,
            target: targetLabel,
          },
        )}
      </p>
    </ModalDialog>
  );
}

function TerminateTasksDialog({
  agents,
  computerName,
  confirmDisabled = false,
  onClose,
  onConfirm,
  piScoped,
}: {
  agents: string[];
  computerName: string;
  confirmDisabled?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  piScoped: boolean;
}) {
  const t = useT();
  return (
    <ModalDialog
      footer={
        <>
          <Button onClick={onClose}>{t(commonMessages.cancel)}</Button>
          <Button
            data-voice-risk="never"
            disabled={confirmDisabled}
            onClick={onConfirm}
            tone="danger"
          >
            {t(m.terminateConfirm)}
          </Button>
        </>
      }
      onClose={onClose}
      size="md"
      title={t(m.terminateTitle)}
    >
      <p className="px-5 py-4 text-sm text-muted-foreground">
        {agents.length
          ? t(piScoped ? m.terminateDescription : m.terminateDescriptionAll, {
              computer: computerName,
              count: agents.length,
              names: joinList(agents, t),
            })
          : t(
              piScoped
                ? m.terminateDescriptionSome
                : m.terminateDescriptionSomeAll,
              { computer: computerName },
            )}
      </p>
    </ModalDialog>
  );
}

/** Tab union for Settings → Models. */
export type ModelsPageTab = ModelSourceMode | "self_hosted";

/** The offered model sources as a segmented control. */
export function ModelSourceTabs({
  active,
  activeSummary,
  computerId,
  hosted = false,
  moveDetailsScope,
  isLocalDesktop,
  magpieActive = false,
  onChange,
  showByokTab = true,
  value,
}: {
  /** The source Agents on this Computer use now, marked on its tab. */
  active?: ModelsPageTab;
  activeSummary?: string;
  /** The computer being viewed; gates the local-only relocate shortcut. */
  computerId?: string;
  hosted?: boolean;
  moveDetailsScope?: ModelMoveDetailsScope;
  isLocalDesktop?: boolean;
  magpieActive?: boolean;
  onChange: (mode: ModelsPageTab) => void;
  showByokTab?: boolean;
  value: ModelsPageTab;
}) {
  const t = useT();
  const visibleModes = modes.filter(
    (mode) =>
      (mode !== "self_hosted" || hosted) && (mode !== "byok" || showByokTab),
  );

  function tabLabel(mode: ModelsPageTab) {
    if (mode === "self_hosted") {
      return t(m.modeHosted);
    }
    if (mode === "subscription" && magpieActive) {
      return t(m.modeAgentRuntimes);
    }
    if (mode === "byok" && magpieActive) {
      return t(m.modeByokPiOnly);
    }
    return t(modelSourceModeLabels[mode]);
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <SegmentedTabs
        items={visibleModes.map((mode) => ({
          id: mode,
          label: tabLabel(mode),
          wrap:
            mode === "byok"
              ? (tab) => (
                  <Hint
                    align="start"
                    floating
                    placement="top"
                    text={t(m.byokExplanation)}
                  >
                    {tab}
                  </Hint>
                )
              : undefined,
        }))}
        label={t(m.modelSource)}
        marked={{ id: active, label: t(m.inUse) }}
        onChange={onChange}
        value={value}
      />
      {activeSummary ? (
        <span className="inline-flex items-center gap-1.5 rounded-md bg-muted/65 px-2.5 py-1 text-xs font-medium text-muted-foreground">
          <span className="size-1.5 rounded-full bg-app-success" />
          {t(m.activeSourceSummary, { source: activeSummary })}
        </span>
      ) : null}
      <ModelStorageRelocateShortcut
        computerId={computerId}
        detailsScope={moveDetailsScope}
        isLocalDesktop={isLocalDesktop}
      />
    </div>
  );
}
