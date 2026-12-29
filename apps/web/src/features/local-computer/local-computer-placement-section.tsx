import "@/app/library-surface.css";
import { ArrowDown01Icon, ComputerIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { chooseLocalAgentPlacement } from "@linger/service-kit/agent-defaults";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { createAgentMessages } from "@/features/rooms/create-agent.messages";
import { formatRuntimeModel } from "@/features/rooms/members/runtime-model-label";
import {
  ChoiceLabel,
  ComputerStatus,
  hasMultipleLocalPiEngines,
  localPiModelMap,
  RuntimeModelOption,
  RuntimeModelTriggerLabel,
  SettingSelect,
  StatusDot,
} from "@/features/rooms/members/runtime-setting-rows";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "@/features/rooms/members/use-agent-model-selection";
import {
  anotherMeQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsQueryOptions } from "../local-models/local-models-queries";
import { appNames, runtimeStatusLabels } from "./computer-readiness";
import { ComputerSetupInstructions } from "./computer-setup-instructions";
import { computerSetupMessages } from "./computer-setup.messages";
import { useDesktopComputer } from "./desktop-computer";
import { DesktopComputerSetup } from "./desktop-computer-setup";
import { localComputersQueryKey } from "./local-computer-queries";
import { LocalRuntimeAuthSection } from "./local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "./local-runtime-install-guidance";
import { LocalRuntimeUpdateGuidance } from "./local-runtime-update-guidance";
import {
  classifyPiLocalModelsState,
  piAuthRequiredStatusMessage,
  PiRuntimeSetupGuidance,
} from "./pi-runtime-setup-guidance";
import { RuntimeLogo } from "./runtime-logo";
import { ServerConnection } from "./server-connection";

export interface SelectedLocalPlacement {
  readonly computerId: string;
  readonly workspaceGrantId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly model: string;
  readonly reasoningEffort?: TeamHubAgentReasoningEffort;
}

const LOCAL_RUNTIME_LABELS: Record<TeamHubLocalRuntimeType, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
  acp: "ACP",
};

/**
 * Shared local-computer, runtime, and model selection state for guided helper
 * creation and snippet-to-helper flows.
 */
export function useLocalComputerPlacement({
  client,
  enabled,
  tenantId,
}: {
  readonly client: TeamHubClient;
  readonly enabled: boolean;
  readonly tenantId: string;
}) {
  const [computerId, setComputerId] = useState("");
  const [runtimeType, setRuntimeType] = useState<TeamHubLocalRuntimeType>();
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState<TeamHubAgentReasoningEffort>();

  const desktop = useDesktopComputer();
  const desktopComputerId = desktop?.status?.computerId;
  const anotherMe = useQuery({
    ...anotherMeQueryOptions(client, tenantId),
    enabled,
    retry: false,
  });
  const agents = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    enabled,
    retry: false,
  });
  const anotherMeId = anotherMe.data?.agent_actor_id;
  const inherited =
    enabled && anotherMeId
      ? agents.data?.items.find((agent) => agent.actor.id === anotherMeId)
          ?.runtime
      : undefined;
  const inheritedComputerId = inherited?.placement?.computer_id;

  const computers = useQuery({
    queryKey: localComputersQueryKey(tenantId),
    queryFn: () => client.listTenantLocalComputers(tenantId),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });

  const computerItems = useMemo(
    () =>
      (Array.isArray(computers.data?.items) ? computers.data.items : []).map(
        (computer) => ({
          ...computer,
          workspace_grants: Array.isArray(computer.workspace_grants)
            ? computer.workspace_grants
            : [],
          runtimes: (Array.isArray(computer.runtimes)
            ? computer.runtimes
            : []
          ).map((runtime) => ({
            ...runtime,
            models: Array.isArray(runtime.models) ? runtime.models : [],
          })),
        }),
      ),
    [computers.data?.items],
  );

  const preferredComputerId = computerItems.some(
    (computer) =>
      computer.computer_id === inheritedComputerId &&
      !computer.upgrade_required &&
      computer.workspace_grants.length > 0 &&
      computer.runtimes.some(
        (runtime) => runtime.status === "ready" && runtime.models.length > 0,
      ),
  )
    ? inheritedComputerId
    : desktopComputerId;
  const placement = useMemo(
    () =>
      chooseLocalAgentPlacement(
        computers.isFetchedAfterMount && !computers.error ? computerItems : [],
        {
          computerId,
          preferredComputerId,
          runtimeType,
          preferredRuntimeType: inherited?.placement?.runtime_type,
          modelId,
          preferredModelId: inherited?.model,
          effort,
          preferredEffort: inherited?.reasoning_effort,
        },
      ),
    [
      computerId,
      computerItems,
      computers.error,
      computers.isFetchedAfterMount,
      effort,
      inherited,
      modelId,
      preferredComputerId,
      runtimeType,
    ],
  );

  const selectedComputer = placement.computer;
  const selectedRuntime = placement.runtime;
  const selectedModel = placement.model;
  const selectedEffort = placement.effort;
  const selectedGrants = Array.isArray(selectedComputer?.workspace_grants)
    ? selectedComputer.workspace_grants
    : [];
  const selectedRuntimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes
    : [];
  const piModelsComputerId = selectedComputer?.computer_id ?? "";

  const localModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, piModelsComputerId),
    enabled: Boolean(
      enabled &&
      piModelsComputerId &&
      (selectedRuntime?.type === "pi" ||
        selectedRuntimes.some(
          (runtime) =>
            runtime.type === "pi" &&
            runtime.status === "authentication_required",
        )),
    ),
  });

  const inheritedGrant =
    selectedComputer?.computer_id === inheritedComputerId
      ? selectedGrants.find(
          (grant) =>
            grant.grant_id === inherited?.placement?.workspace_grant_id,
        )
      : undefined;
  const grant = inheritedGrant ?? selectedGrants[0];
  // Do not submit a temporary host default while the initial preferences load.
  const placementPending =
    enabled &&
    (anotherMe.isPending ||
      (Boolean(anotherMeId) && agents.isPending) ||
      computers.isPending ||
      (!computers.isFetchedAfterMount && computers.isFetching));
  const resolvedPlacement: SelectedLocalPlacement | undefined =
    !placementPending &&
    selectedComputer &&
    selectedRuntime &&
    selectedModel &&
    grant
      ? {
          computerId: selectedComputer.computer_id,
          model: selectedModel.id,
          reasoningEffort: selectedEffort,
          runtimeType: selectedRuntime.type,
          workspaceGrantId: grant.grant_id,
        }
      : undefined;

  const placementReady = !enabled || Boolean(resolvedPlacement);
  const setupNeeded =
    enabled &&
    !placementPending &&
    !computers.error &&
    placement.computers.length === 0;

  return {
    allowedEfforts: selectedModel?.allowed_reasoning_effort ?? [],
    computers,
    desktop,
    directoryAgents: agents.data?.items,
    localModels,
    localPiModels:
      selectedRuntime?.type === "pi"
        ? localPiModelMap(localModels.data)
        : undefined,
    loginRuntime:
      selectedRuntime?.status === "authentication_required"
        ? selectedRuntime
        : undefined,
    modelOptions: placement.models,
    piModelsComputerId,
    piModelsState: classifyPiLocalModelsState(localModels.data),
    placementPending,
    placementReady,
    resolvedPlacement,
    selectableComputers: placement.computers,
    selectedComputer,
    selectedEffort,
    selectedModel,
    selectedRuntime,
    selectedRuntimes,
    setComputerId,
    setEffort,
    setModelId,
    setRuntimeType,
    setupNeeded,
  };
}

export type LocalComputerPlacementState = ReturnType<
  typeof useLocalComputerPlacement
>;

/**
 * Collapsible Raycast-style local computer, runtime, and model selector with
 * inline setup/auth/install guidance when the computer is not ready yet.
 */
export function LocalComputerPlacementSection({
  hideLabel,
  onNavigateAway,
  setupNeededLabel,
  showLabel,
  state,
  summaryLabel,
  tenantId,
}: {
  readonly hideLabel: string;
  readonly onNavigateAway: () => void;
  readonly setupNeededLabel: string;
  readonly showLabel: string;
  readonly state: LocalComputerPlacementState;
  readonly summaryLabel: (computer: string, model: string) => string;
  readonly tenantId: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  const {
    allowedEfforts,
    computers,
    desktop,
    localModels,
    localPiModels,
    loginRuntime,
    modelOptions,
    piModelsComputerId,
    piModelsState,
    placementPending,
    placementReady,
    selectableComputers,
    selectedComputer,
    selectedEffort,
    selectedModel,
    selectedRuntime,
    selectedRuntimes,
    setComputerId,
    setEffort,
    setModelId,
    setRuntimeType,
    setupNeeded,
  } = state;

  const showStandardEngine = hasMultipleLocalPiEngines(localPiModels);
  const formattedModelLabel = selectedModel
    ? formatRuntimeModel(selectedModel, t).name
    : "";
  const modelsPath = `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(piModelsComputerId)}`;

  const modelsLink = (text: string) => (
    <Link
      className="font-medium text-foreground underline underline-offset-2 whitespace-nowrap"
      onClick={onNavigateAway}
      to={modelsPath}
    >
      {text}
    </Link>
  );

  return (
    <section className="rounded-xl border border-border bg-muted/30">
      {placementPending ? (
        <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-app-muted">
          <Spinner size={13} />
          <span>{t(commonMessages.loading)}</span>
        </div>
      ) : computers.error ? (
        <div
          className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs text-app-danger"
          role="alert"
        >
          <span>{t(createAgentMessages.computersUnavailable)}</span>
          <Button
            onClick={() => void computers.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(createAgentMessages.retry)}
          </Button>
        </div>
      ) : setupNeeded ? (
        <div className="space-y-3 px-3.5 py-3">
          {desktop ? (
            <DesktopComputerSetup desktop={desktop} />
          ) : (
            <>
              <ComputerSetupInstructions
                connected={false}
                waitingForNewComputer={false}
              />
              <ServerConnection tenantId={tenantId} />
            </>
          )}
        </div>
      ) : (
        <div>
          <button
            aria-expanded={open || !placementReady}
            className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs text-app-muted transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setOpen((current) => !current)}
            type="button"
          >
            <Icon className="shrink-0" icon={ComputerIcon} size={14} />
            <span className="min-w-0 flex-1 truncate">
              {selectedComputer && selectedModel
                ? summaryLabel(
                    selectedComputer.display_name,
                    formattedModelLabel,
                  )
                : setupNeededLabel}
            </span>
            <span className="shrink-0 text-2xs font-medium text-foreground">
              {open || !placementReady ? hideLabel : showLabel}
            </span>
            <Icon
              className={cn(
                "shrink-0 transition-transform",
                open || !placementReady ? "rotate-180" : "",
              )}
              icon={ArrowDown01Icon}
              size={13}
            />
          </button>
          {open || !placementReady ? (
            <div className="space-y-1 border-t border-border px-2 pb-2.5 pt-1.5">
              <SettingSelect
                aria-label={t(createAgentMessages.computer)}
                label={t(createAgentMessages.computer)}
                onValueChange={(value) => {
                  setComputerId(value);
                  setRuntimeType(undefined);
                  setModelId("");
                  setEffort(undefined);
                }}
                placeholder={t(createAgentMessages.selectComputer)}
                value={selectedComputer?.computer_id ?? ""}
              >
                {selectableComputers.map((computer) => (
                  <SelectItem
                    key={computer.computer_id}
                    triggerLabel={
                      <ChoiceLabel
                        name={computer.display_name}
                        status={<ComputerStatus computer={computer} />}
                      />
                    }
                    value={computer.computer_id}
                  >
                    <ChoiceLabel
                      name={computer.display_name}
                      status={<ComputerStatus computer={computer} labelled />}
                    />
                  </SelectItem>
                ))}
              </SettingSelect>
              {selectedComputer ? (
                <>
                  <SettingSelect
                    aria-label={t(createAgentMessages.runtime)}
                    disabled={!selectedRuntimes.length}
                    label={t(createAgentMessages.runtime)}
                    onValueChange={(value) => {
                      setRuntimeType(value as TeamHubLocalRuntimeType);
                      setModelId("");
                      setEffort(undefined);
                    }}
                    placeholder={t(createAgentMessages.noRuntimes)}
                    value={selectedRuntime?.type ?? ""}
                  >
                    {selectedRuntimes.map((runtime) => (
                      <SelectItem
                        key={runtime.type}
                        triggerLabel={
                          <ChoiceLabel
                            leading={<RuntimeLogo type={runtime.type} />}
                            name={LOCAL_RUNTIME_LABELS[runtime.type]}
                          />
                        }
                        value={runtime.type}
                      >
                        <ChoiceLabel
                          leading={<RuntimeLogo type={runtime.type} />}
                          name={LOCAL_RUNTIME_LABELS[runtime.type]}
                          status={
                            <>
                              <StatusDot
                                tone={
                                  runtime.status === "ready" ? "ok" : "warn"
                                }
                              />
                              {t(
                                runtime.type === "pi" &&
                                  runtime.status === "authentication_required"
                                  ? piAuthRequiredStatusMessage(piModelsState)
                                  : runtimeStatusLabels[runtime.status],
                              )}
                            </>
                          }
                        />
                      </SelectItem>
                    ))}
                  </SettingSelect>
                  <SettingSelect
                    aria-label={t(createAgentMessages.model)}
                    disabled={!modelOptions.length}
                    label={t(createAgentMessages.model)}
                    onValueChange={(value) => {
                      setModelId(value);
                      setEffort(undefined);
                    }}
                    placeholder={t(createAgentMessages.noModels)}
                    popupClassName="runtime-model-select-popup"
                    value={selectedModel?.id ?? ""}
                  >
                    {modelOptions.map((model) => {
                      const formatted = formatRuntimeModel(model, t);
                      const localModel = localPiModels?.get(
                        normalizeLocalPiModel(model.id),
                      );
                      return (
                        <SelectItem
                          key={model.id}
                          triggerLabel={
                            <RuntimeModelTriggerLabel
                              formatted={formatted}
                              localModel={localModel}
                              showStandardEngine={showStandardEngine}
                            />
                          }
                          value={model.id}
                        >
                          <RuntimeModelOption
                            formatted={formatted}
                            localModel={localModel}
                            selected={model.id === selectedModel?.id}
                            showStandardEngine={showStandardEngine}
                          />
                        </SelectItem>
                      );
                    })}
                  </SettingSelect>
                  {allowedEfforts.length > 0 ? (
                    <SettingSelect
                      aria-label={t(createAgentMessages.thinkingEffort)}
                      label={t(createAgentMessages.thinkingEffort)}
                      onValueChange={(value) => setEffort(value)}
                      placeholder={t(createAgentMessages.effortNotSupported)}
                      value={selectedEffort ?? ""}
                    >
                      {allowedEfforts.map((value) => (
                        <SelectItem key={value} value={value}>
                          {reasoningEffortLabel(value, t)}
                        </SelectItem>
                      ))}
                    </SettingSelect>
                  ) : null}
                  {!selectedModel && !loginRuntime ? (
                    <div className="px-2 pt-1">
                      {selectedRuntime?.status === "incompatible" ? (
                        <LocalRuntimeUpdateGuidance
                          computerName={selectedComputer.display_name}
                          diagnosticMessage={selectedRuntime.message}
                          platform={selectedComputer.platform}
                          runtimeType={selectedRuntime.type}
                        />
                      ) : selectedRuntime?.status === "not_installed" ? (
                        <LocalRuntimeInstallGuidance
                          computerName={selectedComputer.display_name}
                          platform={selectedComputer.platform}
                          runtimeTypes={[selectedRuntime.type]}
                        />
                      ) : selectedRuntime?.type === "pi" ? (
                        <p
                          className="text-xs text-muted-foreground"
                          role="status"
                        >
                          <RichMessage
                            message={createAgentMessages.downloadModel}
                            tags={{ link: modelsLink }}
                          />
                        </p>
                      ) : selectedRuntime?.status === "error" ? (
                        <p
                          className="text-xs text-(--app-status-warning-text)"
                          role="alert"
                        >
                          {t(computerSetupMessages.runtimeCheckFailedTitle, {
                            app: appNames[selectedRuntime.type],
                          })}
                        </p>
                      ) : (
                        <p className="text-xs text-app-muted" role="status">
                          {t(createAgentMessages.noRuntimeModels)}
                        </p>
                      )}
                    </div>
                  ) : null}
                  {loginRuntime ? (
                    <div className="px-2 pt-1">
                      {loginRuntime.type === "pi" ? (
                        <PiRuntimeSetupGuidance
                          computerName={selectedComputer.display_name}
                          isLoadingModels={localModels.isLoading}
                          modelsLink={modelsLink}
                          state={piModelsState}
                        />
                      ) : (
                        <LocalRuntimeAuthSection
                          computer={selectedComputer}
                          computerName={selectedComputer.display_name}
                          runtimeType={loginRuntime.type}
                        />
                      )}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
