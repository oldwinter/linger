import "@/app/library-surface.css";
import {
  ArrowTurnBackwardIcon,
  ClipboardCopyIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import { useQuery } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { PluginLogo } from "@/features/local-computer/local-plugin-brand";
import {
  pluginRuntimeStatus,
  pluginChoice,
  pluginModelName,
  stripPluginPrefixFromModelLabel,
} from "@/features/local-computer/local-plugin";
import {
  appNames,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { computerSetupMessages } from "@/features/local-computer/computer-setup.messages";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "@/features/local-computer/local-runtime-install-guidance";
import { localRuntimeMessage } from "@/features/local-computer/local-runtime-message";
import { LocalRuntimeUpdateGuidance } from "@/features/local-computer/local-runtime-update-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import {
  classifyPiLocalModelsState,
  piAuthRequiredStatusMessage,
  type PiLocalModelsState,
  PiRuntimeSetupGuidance,
} from "@/features/local-computer/pi-runtime-setup-guidance";
import {
  formatMagpieAttributionId,
  isExternalGatewayPiModel,
  isLocalLibraryPiModel,
  isMagpieRouteGroupModel,
  localGatewayModelsQueryOptions,
  localGatewayQueryOptions,
  stripExternalGatewayPiPrefix,
} from "@/features/local-models/local-gateway-queries";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import { magpieGatewayMessages } from "@/features/local-models/magpie-gateway.messages";
import { AssistantFileLocationRow } from "@/features/storage-manager-lingerx/assistant-file-location-row";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubTenantAgent,
  TeamHubTenantAgentUpdateInput,
} from "@/features/teamhub/teamhub-types";
import { b14aModelCalmExportMessages as b14a } from "@/i18n/b14a-model-calm-export.messages";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { createAgentMessages } from "../create-agent.messages";

import {
  agentRuntimeUpdate,
  describeMissingDefault,
  type LocalComputer,
  runtimeLabels,
} from "./agent-move-target";
import { agentRuntimeMessages } from "./agent-runtime.messages";
import {
  indexLocalGatewayModels,
  resolveModelDetailMetadata,
} from "./model-picker-ux-lingerx/model-detail-metadata";
import { ModelSettingSelect } from "./model-setting-select";
import { formatRuntimeModel } from "./runtime-model-label";
import {
  ChoiceLabel,
  ComputerStatus,
  hasMultipleLocalPiEngines,
  localPiModelMap,
  RuntimeModelOption,
  RuntimeModelTriggerLabel,
  SettingSelect,
  StatusDot,
} from "./runtime-setting-rows";
import { useAgentMoveTarget } from "./use-agent-move-target";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "./use-agent-model-selection";

type Runtime = NonNullable<TeamHubTenantAgentUpdateInput["runtime"]>;

/** The row that opened the dialog. Opened from Computer or Runtime, every
 * field is editable; opened from Model or Reasoning, the placement stays
 * locked, and Reasoning also locks the model. */
export type AgentRuntimeField = "computer" | "runtime" | "model" | "reasoning";

export interface AgentRuntimeUpdateInput {
  runtime: Runtime;
}

export function EditAgentRuntimeDialog({
  busy = false,
  chatAccountId,
  field = "runtime",
  client,
  error,
  isPending,
  onClose,
  onSave,
  registration,
  tenantId,
}: {
  busy?: boolean;
  chatAccountId?: string;
  client: Pick<TeamHubClient, "listTenantLocalComputers"> &
    Partial<Pick<TeamHubClient, "api">>;
  field?: AgentRuntimeField;
  error?: string;
  isPending: boolean;
  onClose: () => void;
  onSave: (input: AgentRuntimeUpdateInput) => void;
  registration: TeamHubTenantAgent;
  tenantId: string;
}) {
  const t = useT();
  const formId = useId();
  const computers = useQuery({
    queryFn: () => client.listTenantLocalComputers(tenantId),
    queryKey: localComputersQueryKey(tenantId),
    retry: false,
    refetchInterval: 5_000,
  });
  // Do not present a cached catalog after an explicit access denial.
  const accessRevoked =
    chatAccountId !== undefined &&
    computers.error instanceof TeamHubError &&
    [401, 403, 404].includes(computers.error.status);
  const computerItems = useMemo(() => {
    if (accessRevoked || !Array.isArray(computers.data?.items)) {
      return undefined;
    }
    const sanitized: LocalComputer[] = [];
    for (const item of computers.data.items) {
      if (item == null || typeof item !== "object") continue;
      const runtimes: LocalComputer["runtimes"] = [];
      if (Array.isArray(item.runtimes)) {
        for (const rt of item.runtimes) {
          if (rt == null || typeof rt !== "object") continue;
          const models: LocalComputer["runtimes"][number]["models"] = [];
          if (Array.isArray(rt.models)) {
            for (const entry of rt.models) {
              if (typeof entry?.id !== "string") continue;
              models.push(
                Array.isArray(entry.allowed_reasoning_effort)
                  ? {
                      ...entry,
                      allowed_reasoning_effort:
                        entry.allowed_reasoning_effort.filter(
                          (effort) =>
                            typeof effort === "string" &&
                            effort.trim().length > 0,
                        ),
                    }
                  : entry,
              );
            }
          }
          runtimes.push({ ...rt, models });
        }
      }
      sanitized.push({ ...item, runtimes });
    }
    return sanitized;
  }, [accessRevoked, computers.data?.items]);
  const selection = useAgentMoveTarget(registration, computerItems, tenantId);
  const {
    activePlugin,
    computer,
    defaultModel,
    enabledPlugins,
    grant,
    localReady,
    model,
    modelOptions,
    moving,
    runtime,
    runtimeType,
    target,
  } = selection;
  const modelIsAvailable = Boolean(selection.selectedModel);
  const computerRuntimes = Array.isArray(computer?.runtimes)
    ? computer.runtimes
    : [];
  const piAuthRequiredOnComputer = computerRuntimes.some(
    (item) => item.type === "pi" && item.status === "authentication_required",
  );
  const localModels = useQuery({
    ...localModelsQueryOptions(
      client as TeamHubClient,
      tenantId,
      selection.computerId,
    ),
    enabled: Boolean(
      client.api &&
      selection.computerId &&
      (selection.runtimeType === "pi" || piAuthRequiredOnComputer),
    ),
  });
  const localGateway = useQuery({
    ...localGatewayQueryOptions(
      client as TeamHubClient,
      tenantId,
      selection.computerId,
    ),
    enabled: Boolean(client.api && selection.computerId && computer),
  });
  const hasMagpiePiModels = useMemo(
    () =>
      runtimeType === "pi" &&
      modelOptions.some((item) => isExternalGatewayPiModel(item.id)),
    [modelOptions, runtimeType],
  );
  const localGatewayModels = useQuery({
    ...localGatewayModelsQueryOptions(
      client as TeamHubClient,
      tenantId,
      selection.computerId,
    ),
    enabled: Boolean(
      client.api &&
      selection.computerId &&
      hasMagpiePiModels &&
      localGateway.data?.supported !== false,
    ),
  });
  const gatewayModelsById = useMemo(
    () => indexLocalGatewayModels(localGatewayModels.data?.models),
    [localGatewayModels.data?.models],
  );
  const routeGroupModelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [key, entry] of gatewayModelsById) {
      if (isMagpieRouteGroupModel(entry)) {
        ids.add(key);
      }
    }
    return ids;
  }, [gatewayModelsById]);
  const groupedModelOptions = useMemo(() => {
    if (!hasMagpiePiModels) {
      return modelOptions.map((item) => ({
        group: undefined as string | undefined,
        item,
      }));
    }
    type ModelOption = (typeof modelOptions)[number];
    const routeGroups: ModelOption[] = [];
    const magpieModels: ModelOption[] = [];
    const localOmlx: ModelOption[] = [];
    const others: ModelOption[] = [];
    for (const item of modelOptions) {
      if (isExternalGatewayPiModel(item.id)) {
        const bareId = stripExternalGatewayPiPrefix(item.id).toLowerCase();
        if (routeGroupModelIds.has(bareId)) {
          routeGroups.push(item);
        } else {
          magpieModels.push(item);
        }
      } else if (isLocalLibraryPiModel(normalizeLocalPiModel(item.id))) {
        localOmlx.push(item);
      } else {
        others.push(item);
      }
    }
    return [
      ...routeGroups.map((item) => ({
        group: t(magpieGatewayMessages.modelGroupRouteGroups),
        item,
      })),
      ...magpieModels.map((item) => ({
        group: t(magpieGatewayMessages.modelGroupMagpieModels),
        item,
      })),
      ...localOmlx.map((item) => ({
        group: t(magpieGatewayMessages.modelGroupLocalOmlx),
        item,
      })),
      ...others.map((item) => ({
        group: t(magpieGatewayMessages.modelGroupOther),
        item,
      })),
    ];
  }, [hasMagpiePiModels, modelOptions, routeGroupModelIds, t]);
  const gatewayStatus =
    localGateway.data?.supported !== false
      ? localGateway.data?.status
      : undefined;
  const showMagpieAttribution = Boolean(
    gatewayStatus?.enabled &&
    selection.runtimeType &&
    (selection.runtimeType === "pi"
      ? isExternalGatewayPiModel(model)
      : selection.runtimeType !== "acp" &&
        Array.isArray(gatewayStatus.taken_over_runtimes) &&
        gatewayStatus.taken_over_runtimes.includes(selection.runtimeType)),
  );
  const attributionId = useMemo(
    () => formatMagpieAttributionId(registration.actor.id),
    [registration.actor.id],
  );
  const [attributionCopied, setAttributionCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );
  async function copyAttributionId() {
    try {
      await navigator.clipboard?.writeText(attributionId);
      setAttributionCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setAttributionCopied(false);
      }, 2_000);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }
  const piModelsState = classifyPiLocalModelsState(localModels.data);
  const localPiModels =
    selection.runtimeType === "pi"
      ? localPiModelMap(localModels.data)
      : undefined;
  const showStandardEngine = hasMultipleLocalPiEngines(localPiModels);
  const localModelEntries = Array.isArray(localModels.data?.models)
    ? localModels.data.models
    : [];
  const unavailableModelLabel =
    (!accessRevoked &&
    selection.runtimeType === "pi" &&
    localModels.data?.available
      ? localModelEntries.find((item) =>
          sameLocalPiModel(item.model.pi_model, model),
        )?.model.name
      : undefined) ??
    (selection.runtimeType === "acp" ? pluginModelName(model) : model);
  const loading = computers.isPending;
  const placementLocked = field === "model" || field === "reasoning";
  const reboundGrant =
    !moving &&
    grant &&
    grant.grant_id !== registration.runtime.placement?.workspace_grant_id
      ? grant
      : undefined;
  const noWritableGrant = Boolean(computer) && !grant;
  const unavailable =
    (computers.isError && !computers.data) || (!loading && !computer);
  const modelLocked =
    field === "reasoning" ||
    accessRevoked ||
    (chatAccountId !== undefined && noWritableGrant);
  const defaultModelDisplayName = defaultModel
    ? localPiModels?.get(normalizeLocalPiModel(defaultModel.id))
        ?.display_name || formatRuntimeModel(defaultModel, t).name
    : undefined;
  const showResetToDefaultModel = Boolean(
    defaultModel &&
    localReady &&
    !modelLocked &&
    selection.selectedModel?.id !== defaultModel.id,
  );
  const canSave = Boolean(modelIsAvailable && localReady && target);

  const modelsLink = (text: string) =>
    selection.computerId ? (
      <LocalModelsLink
        computerId={selection.computerId}
        onNavigate={onClose}
        tenantId={tenantId}
      >
        {text}
      </LocalModelsLink>
    ) : (
      text
    );

  const computersLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
    >
      {text}
    </Link>
  );

  const pluginsLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={
        selection.computerId
          ? `/t/${encodeURIComponent(tenantId)}/settings/plugins?computer=${encodeURIComponent(selection.computerId)}`
          : `/t/${encodeURIComponent(tenantId)}/settings/plugins`
      }
    >
      {text}
    </Link>
  );

  const piGuidanceCoversLocalModels =
    runtime?.type === "pi" &&
    (runtime.status === "authentication_required" ||
      runtime.status === "not_installed");

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave || !target || isPending || busy) return;
    onSave({ runtime: agentRuntimeUpdate(target) });
  }

  return (
    <ModalDialog
      className="runtime-settings-dialog"
      onClose={onClose}
      size="md"
      title={t(agentRuntimeMessages.title)}
      footer={
        <>
          <Button data-voice-close onClick={onClose} type="button">
            {t(commonMessages.cancel)}
          </Button>
          <Button
            data-voice-risk="never"
            disabled={busy || isPending || loading || unavailable || !canSave}
            form={formId}
            loading={isPending}
            tone="primary"
            type="submit"
          >
            {t(
              moving
                ? agentRuntimeMessages.moveAgent
                : agentRuntimeMessages.saveRuntime,
            )}
          </Button>
        </>
      }
    >
      <form className="px-5 pt-1 pb-2" id={formId} onSubmit={submit}>
        <fieldset className="min-w-0" disabled={isPending || loading}>
          <SettingSelect
            aria-label={t(agentRuntimeMessages.computerLabel)}
            disabled={placementLocked}
            label={t(agentRuntimeMessages.computer)}
            onValueChange={selection.selectComputer}
            placeholder={t(agentRuntimeMessages.chooseComputer)}
            value={selection.computerId}
          >
            {(computerItems ?? []).map((item) => (
              <SelectItem
                disabled={item.upgrade_required}
                key={item.computer_id}
                triggerLabel={
                  <ChoiceLabel
                    name={item.display_name}
                    status={<ComputerStatus computer={item} />}
                  />
                }
                value={item.computer_id}
              >
                <ChoiceLabel
                  name={item.display_name}
                  status={<ComputerStatus computer={item} labelled />}
                />
              </SelectItem>
            ))}
          </SettingSelect>
          <SettingSelect
            aria-label={t(agentRuntimeMessages.runtimeLabel)}
            disabled={placementLocked}
            label={t(agentRuntimeMessages.runtime)}
            onValueChange={selection.selectRuntime}
            placeholder={t(agentRuntimeMessages.chooseRuntime)}
            value={
              selection.runtimeType === "acp" && enabledPlugins.length > 0
                ? activePlugin &&
                  enabledPlugins.some((p) => p.id === activePlugin.id)
                  ? pluginChoice(activePlugin)
                  : ""
                : selection.runtimeType
            }
          >
            {computerRuntimes.flatMap((item) => {
              if (item.type === "acp") {
                if (enabledPlugins.length > 0) {
                  return enabledPlugins.map((plugin) => (
                    <SelectItem
                      key={pluginChoice(plugin)}
                      triggerLabel={
                        <ChoiceLabel
                          leading={<PluginLogo iconSvg={plugin.icon_svg} />}
                          name={plugin.name}
                        />
                      }
                      value={pluginChoice(plugin)}
                    >
                      <ChoiceLabel
                        leading={<PluginLogo iconSvg={plugin.icon_svg} />}
                        name={plugin.name}
                        status={
                          <>
                            <StatusDot
                              tone={
                                pluginRuntimeStatus(plugin) === "ready"
                                  ? "ok"
                                  : "warn"
                              }
                            />
                            {t(
                              runtimeStatusLabels[pluginRuntimeStatus(plugin)],
                            )}
                          </>
                        }
                      />
                    </SelectItem>
                  ));
                }
                if (
                  item.status === "not_installed" &&
                  selection.runtimeType !== "acp"
                ) {
                  return [];
                }
              }
              return [
                <SelectItem
                  key={item.type}
                  triggerLabel={
                    <ChoiceLabel
                      leading={<RuntimeLogo type={item.type} />}
                      name={runtimeLabels[item.type]}
                    />
                  }
                  value={item.type}
                >
                  <ChoiceLabel
                    leading={<RuntimeLogo type={item.type} />}
                    name={runtimeLabels[item.type]}
                    status={
                      <>
                        <StatusDot
                          tone={item.status === "ready" ? "ok" : "warn"}
                        />
                        {t(
                          item.type === "pi" &&
                            item.status === "authentication_required"
                            ? piAuthRequiredStatusMessage(piModelsState)
                            : runtimeStatusLabels[item.status],
                        )}
                      </>
                    }
                  />
                </SelectItem>,
              ];
            })}
          </SettingSelect>
          <ModelSettingSelect
            defaultModelName={defaultModelDisplayName}
            defaultModelValue={
              defaultModel && localReady && !modelLocked
                ? defaultModel.id
                : undefined
            }
            scope={
              chatAccountId && grant && localReady
                ? [
                    chatAccountId,
                    tenantId,
                    selection.computerId,
                    grant.grant_id,
                    runtimeType,
                  ]
                : undefined
            }
            disabled={modelLocked || (modelOptions.length === 0 && !model)}
            onValueChange={selection.selectModel}
            value={model}
            unavailableLabel={
              model && !modelIsAvailable
                ? loading
                  ? unavailableModelLabel
                  : t(agentRuntimeMessages.unavailableOption, {
                      name: unavailableModelLabel,
                    })
                : undefined
            }
            options={groupedModelOptions.map(({ group, item }) => {
              const displayLabel = activePlugin
                ? stripPluginPrefixFromModelLabel(item.label, activePlugin.name)
                : item.label;
              const localModel = localPiModels?.get(
                normalizeLocalPiModel(item.id),
              );
              const gatewayModel = isExternalGatewayPiModel(item.id)
                ? gatewayModelsById.get(
                    stripExternalGatewayPiPrefix(item.id).toLowerCase(),
                  )
                : undefined;
              const formatted = formatRuntimeModel(
                { ...item, label: displayLabel },
                t,
              );
              const displayName = localModel?.display_name || formatted.name;
              const detail = resolveModelDetailMetadata({
                agentModel: item,
                computerOffline: Boolean(
                  computer && computer.status !== "online",
                ),
                fallbackName: displayName,
                gatewayModel,
                localModel,
                localModelsView: localModels.data,
                rawId: item.id,
              });
              return {
                detail,
                group,
                name: displayName,
                label: displayLabel,
                value: item.id,
                triggerLabel: (
                  <RuntimeModelTriggerLabel
                    formatted={formatted}
                    localModel={localModel}
                    showStandardEngine={showStandardEngine}
                  />
                ),
                children: (
                  <RuntimeModelOption
                    formatted={formatted}
                    localModel={localModel}
                    selected={item.id === model}
                    showStandardEngine={showStandardEngine}
                  />
                ),
              };
            })}
          />
          {showResetToDefaultModel && defaultModel ? (
            <div className="pb-1 pl-[calc(7rem+1.5rem+1px)]">
              <button
                aria-label={
                  defaultModelDisplayName
                    ? t(b14a.resetToDefaultModelAria, {
                        name: defaultModelDisplayName,
                      })
                    : t(b14a.resetToDefaultModel)
                }
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                data-testid="agent-runtime-reset-default-model"
                data-voice-risk="confirm"
                disabled={isPending || loading}
                onClick={() => selection.selectModel(defaultModel.id)}
                type="button"
              >
                <Icon
                  aria-hidden="true"
                  className="shrink-0"
                  icon={ArrowTurnBackwardIcon}
                  size={12}
                />
                <span>
                  {defaultModelDisplayName
                    ? t(b14a.resetToDefaultModelWithName, {
                        name: defaultModelDisplayName,
                      })
                    : t(b14a.resetToDefaultModel)}
                </span>
              </button>
            </div>
          ) : null}
          {selection.runtimeType === "pi" &&
          selection.computerId &&
          !loading &&
          !unavailable &&
          localReady &&
          modelOptions.length > 0 ? (
            <p className="pb-1 pl-[calc(7rem+1.5rem+1px)] text-xs text-muted-foreground">
              <RichMessage
                message={createAgentMessages.manageModels}
                tags={{ link: modelsLink }}
              />
            </p>
          ) : null}
          <ReasoningSelect
            allowed={selection.selectedModel?.allowed_reasoning_effort}
            onChange={selection.selectReasoningEffort}
            savedUnavailableEffort={selection.savedUnavailableEffort}
            value={selection.reasoningEffort}
          />
          <AssistantFileLocationRow
            agentId={registration.agent_management_id}
            displayName={registration.actor.display_name}
            tenantId={tenantId}
          />
          {showMagpieAttribution ? (
            <div
              className="flex items-center gap-3 py-1.5"
              data-gateway="extgw-magpie"
              data-magpie-attribution-row=""
            >
              <span className="w-28 shrink-0 whitespace-nowrap pl-2.5 text-sm text-muted-foreground">
                {t(magpieGatewayMessages.attributionRowLabel)}
              </span>
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-1.5">
                <code
                  className="min-w-0 truncate font-mono text-xs text-foreground"
                  data-magpie-attribution-id=""
                >
                  {attributionId}
                </code>
                <button
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-muted/75 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  onClick={() => void copyAttributionId()}
                  type="button"
                >
                  <Icon
                    icon={attributionCopied ? Tick02Icon : ClipboardCopyIcon}
                    size={12}
                  />
                  {t(
                    attributionCopied
                      ? magpieGatewayMessages.copiedAttribution
                      : magpieGatewayMessages.copyAttributionAction,
                  )}
                </button>
              </div>
            </div>
          ) : null}
          <div className="space-y-3 px-2.5 pb-2 pt-2 empty:hidden">
            <EditAgentRuntimeFeedback
              acpAppName={activePlugin?.name}
              acpInstallCommand={activePlugin?.install_hint}
              busy={busy}
              computer={computer}
              computersLink={computersLink}
              error={error}
              hasModelOptions={modelOptions.length > 0}
              isLoadingLocalModels={localModels.isLoading}
              loading={loading}
              localModelsAvailable={localModels.data?.available}
              localReady={localReady}
              modelIsAvailable={modelIsAvailable}
              modelsLink={modelsLink}
              moving={moving}
              noWritableGrant={noWritableGrant}
              onRetryComputers={() => void computers.refetch()}
              piGuidanceCoversLocalModels={piGuidanceCoversLocalModels}
              piModelsState={piModelsState}
              placementLocked={placementLocked}
              pluginsLink={pluginsLink}
              reboundGrant={reboundGrant}
              registration={registration}
              runtime={runtime}
              runtimeType={selection.runtimeType}
              unavailable={unavailable}
            />
          </div>
        </fieldset>
      </form>
    </ModalDialog>
  );
}

function EditAgentRuntimeFeedback({
  acpAppName,
  acpInstallCommand,
  busy,
  computer,
  computersLink,
  error,
  hasModelOptions,
  isLoadingLocalModels,
  loading,
  localModelsAvailable,
  localReady,
  modelIsAvailable,
  modelsLink,
  moving,
  noWritableGrant,
  onRetryComputers,
  piGuidanceCoversLocalModels,
  piModelsState,
  placementLocked,
  pluginsLink,
  reboundGrant,
  registration,
  runtime,
  runtimeType,
  unavailable,
}: {
  acpAppName?: string;
  acpInstallCommand?: string;
  busy: boolean;
  computer: LocalComputer | undefined;
  computersLink: (text: string) => ReactNode;
  error?: string;
  hasModelOptions: boolean;
  isLoadingLocalModels: boolean;
  loading: boolean;
  localModelsAvailable?: boolean;
  localReady: boolean;
  modelIsAvailable: boolean;
  modelsLink: (text: string) => ReactNode;
  moving: boolean;
  noWritableGrant: boolean;
  onRetryComputers: () => void;
  piGuidanceCoversLocalModels: boolean;
  piModelsState: PiLocalModelsState;
  placementLocked: boolean;
  pluginsLink: (text: string) => ReactNode;
  reboundGrant?: LocalComputer["workspace_grants"][number];
  registration: TeamHubTenantAgent;
  runtime: LocalComputer["runtimes"][number] | undefined;
  runtimeType: TeamHubLocalRuntimeType | "";
  unavailable: boolean;
}) {
  const t = useT();
  const missingDefault = moving && computer && !runtimeType;
  const modelMissing =
    !loading &&
    !unavailable &&
    !modelIsAvailable &&
    runtime?.status === "ready";
  const showsError =
    Boolean(missingDefault) ||
    noWritableGrant ||
    modelMissing ||
    unavailable ||
    Boolean(error);
  const piHasNoModels =
    modelMissing &&
    !hasModelOptions &&
    !missingDefault &&
    !noWritableGrant &&
    !error;
  // One muted hint at most, and none while an error explains the state.
  const hint = showsError
    ? undefined
    : busy
      ? agentRuntimeMessages.waitForAgent
      : moving && computer
        ? agentRuntimeMessages.moveHint
        : undefined;
  return (
    <>
      {hint ? (
        <p className="text-sm text-app-subtle" role="status">
          {t(hint)}
        </p>
      ) : null}
      {reboundGrant && !showsError ? (
        <p className="text-sm text-app-subtle" role="status">
          {t(agentRuntimeMessages.workspaceRebindHint, {
            workspace: reboundGrant.label,
          })}
        </p>
      ) : null}
      {missingDefault ? (
        <p className="text-sm text-app-danger" role="alert">
          {describeMissingDefault(registration, [computer], t)}
        </p>
      ) : null}
      {noWritableGrant ? (
        <p className="text-sm text-app-danger" role="alert">
          {placementLocked ? (
            <RichMessage
              message={agentRuntimeMessages.noWritableWorkspaceLocked}
              tags={{ link: computersLink }}
            />
          ) : (
            t(agentRuntimeMessages.noWritableWorkspace)
          )}
        </p>
      ) : null}
      {modelMissing ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(
            hasModelOptions
              ? agentRuntimeMessages.currentModelUnavailable
              : agentRuntimeMessages.noRuntimeModels,
          )}
        </p>
      ) : null}
      {!localReady && !loading && !unavailable && computer && runtime ? (
        <RuntimeSetupGuidance
          acpAppName={acpAppName}
          acpInstallCommand={acpInstallCommand}
          computer={computer}
          computersLink={computersLink}
          isLoadingLocalModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          piModelsState={piModelsState}
          pluginsLink={pluginsLink}
          runtime={runtime}
        />
      ) : null}
      {runtimeType === "pi" &&
      computer &&
      !loading &&
      !unavailable &&
      (!localReady || !hasModelOptions) &&
      !computer.upgrade_required &&
      runtime?.status !== "incompatible" &&
      runtime?.status !== "unknown" &&
      localModelsAvailable !== false &&
      !piGuidanceCoversLocalModels &&
      !hint &&
      // An empty Pi model list is only fixable from Settings › Models, so
      // its link stays beside that error.
      (!showsError || piHasNoModels) ? (
        <p className="text-xs text-muted-foreground">
          <RichMessage
            message={createAgentMessages.downloadModel}
            tags={{ link: modelsLink }}
          />
        </p>
      ) : null}
      {unavailable ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(agentRuntimeMessages.optionsUnavailable)}
          <button
            className="ml-2 underline"
            type="button"
            onClick={onRetryComputers}
          >
            {t(commonMessages.retry)}
          </button>
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-app-danger" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/* Desktop setup installs only the runtime the person chose, so the other
   runtimes usually show up here not installed or signed out. Say which, and
   give the command that fixes it on that computer. */
function RuntimeSetupGuidance({
  acpAppName,
  acpInstallCommand,
  computer,
  computersLink,
  isLoadingLocalModels,
  modelsLink,
  piModelsState,
  pluginsLink,
  runtime,
}: {
  acpAppName?: string;
  acpInstallCommand?: string;
  computer: LocalComputer;
  computersLink: (text: string) => ReactNode;
  isLoadingLocalModels: boolean;
  modelsLink: (text: string) => ReactNode;
  piModelsState: PiLocalModelsState;
  pluginsLink: (text: string) => ReactNode;
  runtime: LocalComputer["runtimes"][number];
}) {
  const t = useT();
  const displayAppName =
    runtime.type === "acp" && acpAppName ? acpAppName : appNames[runtime.type];
  if (computer.upgrade_required)
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="alert"
      >
        <RichMessage
          message={computerSetupMessages.computerUpgradeRequired}
          tags={{ link: computersLink }}
          values={{ computer: computer.display_name }}
        />
      </div>
    );
  if (runtime.status === "incompatible")
    return (
      <LocalRuntimeUpdateGuidance
        computerName={computer.display_name}
        diagnosticMessage={runtime.message}
        platform={computer.platform}
        runtimeType={runtime.type}
      />
    );
  if (runtime.status === "not_installed") {
    if (runtime.type === "pi")
      return (
        <PiRuntimeSetupGuidance
          computerName={computer.display_name}
          isLoadingModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          state={piModelsState}
        />
      );
    return (
      <div role="status">
        <LocalRuntimeInstallGuidance
          acpAppName={acpAppName}
          acpInstallCommand={acpInstallCommand}
          computerName={computer.display_name}
          platform={computer.platform}
          runtimeTypes={[runtime.type]}
        />
      </div>
    );
  }
  if (runtime.status === "authentication_required") {
    if (runtime.type === "pi")
      return (
        <PiRuntimeSetupGuidance
          computerName={computer.display_name}
          isLoadingModels={isLoadingLocalModels}
          modelsLink={modelsLink}
          state={piModelsState}
        />
      );
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="status"
      >
        <LocalRuntimeAuthenticationGuidance
          appName={acpAppName}
          computer={computer}
          computerName={computer.display_name}
          pluginsLink={pluginsLink}
          runtimeType={runtime.type}
        />
      </div>
    );
  }
  if (runtime.status === "unknown")
    return (
      <div
        className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-app-body"
        role="status"
      >
        <p className="flex items-center gap-2 font-medium text-foreground">
          <Spinner size={14} />
          {t(computerSetupMessages.checkingRuntimeTitle, {
            app: displayAppName,
          })}
        </p>
        <p className="mt-1 text-muted-foreground">
          {t(computerSetupMessages.checkingRuntimeBody, {
            app: displayAppName,
            computer: computer.display_name,
          })}
        </p>
      </div>
    );
  if (runtime.status === "error")
    return (
      <div
        className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-sm text-app-body"
        role="alert"
      >
        <p className="font-medium text-foreground">
          {t(computerSetupMessages.runtimeCheckFailedTitle, {
            app: displayAppName,
          })}
        </p>
        {runtime.message ? (
          <p className="mt-1.5 rounded-md bg-background/60 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
            {runtime.message}
          </p>
        ) : null}
        <p className="mt-2 text-xs text-muted-foreground">
          <RichMessage
            message={computerSetupMessages.runtimeCheckFailedBody}
            tags={{
              link: runtime.type === "acp" ? pluginsLink : computersLink,
            }}
            values={{
              app: displayAppName,
              computer: computer.display_name,
            }}
          />
        </p>
      </div>
    );
  return (
    <p className="text-sm text-app-danger" role="alert" title={runtime.message}>
      {localRuntimeMessage(runtime, runtime.type, computer.display_name, t) ??
        t(agentRuntimeMessages.installAndSignIn)}
    </p>
  );
}

/* Model and Reasoning are separate choices. While the model's options can't
   be read, its saved Reasoning still shows, marked unavailable like the
   model. */
function ReasoningSelect({
  allowed,
  onChange,
  savedUnavailableEffort,
  value,
}: {
  allowed?: readonly TeamHubAgentReasoningEffort[];
  onChange: (value: TeamHubAgentReasoningEffort) => void;
  savedUnavailableEffort?: TeamHubAgentReasoningEffort;
  value?: TeamHubAgentReasoningEffort;
}) {
  const t = useT();
  const validAllowed = Array.isArray(allowed)
    ? allowed.filter(
        (effort): effort is TeamHubAgentReasoningEffort =>
          typeof effort === "string" && effort.trim().length > 0,
      )
    : [];
  const validSavedUnavailable =
    typeof savedUnavailableEffort === "string" &&
    savedUnavailableEffort.trim().length > 0
      ? savedUnavailableEffort
      : undefined;
  if (!validAllowed.length) {
    if (!validSavedUnavailable) return null;
    return (
      <SettingSelect
        aria-label={t(agentRuntimeMessages.reasoningLabel)}
        disabled
        label={t(agentRuntimeMessages.reasoning)}
        onValueChange={() => {}}
        value={validSavedUnavailable}
      >
        <SelectItem disabled value={validSavedUnavailable}>
          {t(agentRuntimeMessages.unavailableOption, {
            name: reasoningEffortLabel(validSavedUnavailable, t),
          })}
        </SelectItem>
      </SettingSelect>
    );
  }
  const safeValue =
    typeof value === "string" && validAllowed.includes(value)
      ? value
      : (validAllowed[0] ?? "");
  return (
    <SettingSelect
      aria-label={t(agentRuntimeMessages.reasoningLabel)}
      label={t(agentRuntimeMessages.reasoning)}
      onValueChange={(next) => onChange(next)}
      value={safeValue}
    >
      {validAllowed.map((effort) => (
        <SelectItem key={effort} value={effort}>
          {reasoningEffortLabel(effort, t)}
        </SelectItem>
      ))}
    </SettingSelect>
  );
}

function LocalModelsLink({
  children,
  computerId,
  onNavigate,
  tenantId,
}: {
  children: string;
  computerId: string;
  onNavigate: () => void;
  tenantId: string;
}) {
  const to = `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(computerId)}`;
  return (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onNavigate}
      to={to}
    >
      {children}
    </Link>
  );
}
