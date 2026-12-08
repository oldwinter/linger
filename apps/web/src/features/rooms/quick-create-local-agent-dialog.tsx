import {
  Add01Icon,
  ArrowLeft01Icon,
  Download01Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link } from "react-router";
import { chooseLocalAgentPlacement } from "@linger/service-kit/agent-defaults";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { agentPackageMessages } from "@/features/agents/package/agent-package.messages";
import {
  appNames,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { ComputerSetupInstructions } from "@/features/local-computer/computer-setup-instructions";
import { computerSetupMessages } from "@/features/local-computer/computer-setup.messages";
import {
  useCliInstallAvailable,
  useDesktopComputer,
} from "@/features/local-computer/desktop-computer";
import { DesktopComputerSetup } from "@/features/local-computer/desktop-computer-setup";
import { subscribeLocalComputerEnrollment } from "@/features/local-computer/local-computer-enrollment-events";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { LocalRuntimeInstallGuidance } from "@/features/local-computer/local-runtime-install-guidance";
import { LocalRuntimeUpdateGuidance } from "@/features/local-computer/local-runtime-update-guidance";
import {
  classifyPiLocalModelsState,
  piAuthRequiredStatusMessage,
  PiRuntimeSetupGuidance,
} from "@/features/local-computer/pi-runtime-setup-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { ServerConnection } from "@/features/local-computer/server-connection";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubAgentTemplatePackage,
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";

import {
  AgentTemplateGallery,
  tenantAgentTemplatesQueryOptions,
} from "./agent-template-gallery";
import { agentTemplateMessages } from "./agent-template-gallery.messages";
import {
  QuickCreateGeneralAgent,
  type LocalAgentTarget,
} from "./quick-create-general-agent-page";
import { AgentCreationProgress } from "./agent-creation-progress";
import { createAgentMessages } from "./create-agent.messages";
import { formatRuntimeModel } from "./members/runtime-model-label";
import {
  ChoiceLabel,
  ComputerStatus,
  hasMultipleLocalPiEngines,
  localPiModelMap,
  RuntimeModelOption,
  RuntimeModelTriggerLabel,
  SettingSelect,
  StatusDot,
} from "./members/runtime-setting-rows";
import {
  normalizeLocalPiModel,
  reasoningEffortLabel,
} from "./members/use-agent-model-selection";

const AgentPackagePanel = lazy(async () => ({
  default: (await import("@/features/agents/package/agent-package-panel"))
    .AgentPackagePanel,
}));

const localRuntimeLabels: Record<TeamHubLocalRuntimeType, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
};

export function QuickCreateLocalAgentDialog({
  initialPackageMode,
  tenantId,
  onClose,
}: {
  initialPackageMode?: "export" | "import";
  tenantId: string;
  onClose: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const [computerId, setComputerId] = useState("");
  const [runtimeType, setRuntimeType] = useState<TeamHubLocalRuntimeType>();
  const [modelId, setModelId] = useState("");
  const [effort, setEffort] = useState<TeamHubAgentReasoningEffort>();
  const [selectedTemplate, setSelectedTemplate] =
    useState<TeamHubAgentTemplatePackage | null>(null);
  const [packageMode, setPackageMode] = useState<"export" | "import" | null>(
    initialPackageMode ?? null,
  );
  const [target, setTarget] = useState<LocalAgentTarget>();
  const templatesQuery = useQuery(
    tenantAgentTemplatesQueryOptions(client, tenantId),
  );
  const templates = Array.isArray(templatesQuery.data?.items)
    ? templatesQuery.data.items
    : [];
  const desktop = useDesktopComputer();
  const cliInstallAvailable = useCliInstallAvailable();
  const desktopComputerId = desktop?.status?.computerId;
  const [connection, setConnection] = useState<{
    knownIds: ReadonlySet<string>;
    expectedId?: string;
  }>();
  useEffect(
    () =>
      subscribeLocalComputerEnrollment((event) => {
        if (event.tenantId === tenantId)
          setConnection((current) =>
            current ? { ...current, expectedId: event.computerId } : current,
          );
      }),
    [tenantId],
  );
  const computers = useQuery({
    queryKey: localComputersQueryKey(tenantId),
    queryFn: () => client.listTenantLocalComputers(tenantId),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: (query) =>
      query.state.error ||
      target ||
      (!connection &&
        hasReadyLocalModel(
          query.state.data,
          computerId || desktopComputerId || "",
          runtimeType,
        ))
        ? false
        : 2_000,
  });
  // A Computer is always chosen, as in the desktop app, so the Agent's
  // settings show at once; the one the desktop app runs on comes first.
  const computerItems = (
    Array.isArray(computers.data?.items) ? computers.data.items : []
  ).map((computer) => ({
    ...computer,
    workspace_grants: Array.isArray(computer.workspace_grants)
      ? computer.workspace_grants
      : [],
    runtimes: (Array.isArray(computer.runtimes) ? computer.runtimes : []).map(
      (runtime) => ({
        ...runtime,
        models: Array.isArray(runtime.models) ? runtime.models : [],
      }),
    ),
  }));
  const placement = chooseLocalAgentPlacement(
    computers.isFetchedAfterMount && !computers.error ? computerItems : [],
    {
      computerId,
      preferredComputerId: desktopComputerId,
      runtimeType,
      modelId,
      effort,
    },
  );
  const selectableComputers = placement.computers;
  const desktopComputer = selectableComputers.find(
    (computer) => computer.computer_id === desktopComputerId,
  );
  const selectedComputer = placement.computer;
  const selectedRuntime = placement.runtime;
  const modelOptions = placement.models;
  const selectedModel = placement.model;
  const selectedEffort = placement.effort;
  const selectedComputerId = selectedComputer?.computer_id ?? "";
  const allowedEfforts = selectedModel?.allowed_reasoning_effort ?? [];
  const pending =
    computers.isPending ||
    (!computers.isFetchedAfterMount && computers.isFetching);
  // The desktop app connects its own computer, so it never shows the CLI
  // setup until the user asks to connect another one.
  const desktopSetupOpen =
    !computers.error && !connection && Boolean(desktop) && !desktopComputer;
  const setupOpen =
    !computers.error &&
    (Boolean(connection) || desktopSetupOpen || !selectableComputers.length);
  const connectedComputer = connection
    ? selectableComputers.find(
        (computer) =>
          computer.status === "online" &&
          (connection.expectedId
            ? computer.computer_id === connection.expectedId
            : !connection.knownIds.has(computer.computer_id)),
      )
    : undefined;
  const connectedReady = connectedComputer
    ? hasReadyLocalModel(
        { items: [connectedComputer] },
        connectedComputer.computer_id,
      )
    : false;
  const loginComputer = setupOpen ? connectedComputer : selectedComputer;
  const loginRuntimes = Array.isArray(loginComputer?.runtimes)
    ? loginComputer.runtimes
    : [];
  const selectedRuntimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes
    : [];
  const selectedGrants = Array.isArray(selectedComputer?.workspace_grants)
    ? selectedComputer.workspace_grants
    : [];
  const connectedGrants = Array.isArray(connectedComputer?.workspace_grants)
    ? connectedComputer.workspace_grants
    : [];
  const loginRuntime = setupOpen
    ? loginRuntimes.find(
        (runtime) => runtime.status === "authentication_required",
      )
    : selectedRuntime?.status === "authentication_required"
      ? selectedRuntime
      : undefined;
  const piModelsComputerId = loginComputer?.computer_id ?? "";
  const localModels = useQuery({
    ...localModelsQueryOptions(client, tenantId, piModelsComputerId),
    // The Runtime list and setup guidance word Pi's status from its local
    // models, and the Pi Model picker marks downloaded unloaded models as
    // Standby.
    enabled: Boolean(
      piModelsComputerId &&
      (setupOpen
        ? loginRuntime?.type === "pi"
        : selectedRuntime?.type === "pi" ||
          selectedRuntimes.some(
            (runtime) =>
              runtime.type === "pi" &&
              runtime.status === "authentication_required",
          )),
    ),
  });
  const piModelsState = classifyPiLocalModelsState(localModels.data);
  const localPiModels =
    !setupOpen && selectedRuntime?.type === "pi"
      ? localPiModelMap(localModels.data)
      : undefined;
  const showStandardEngine = hasMultipleLocalPiEngines(localPiModels);

  function selectComputer(value: string) {
    setComputerId(value);
    setRuntimeType(undefined);
    setModelId("");
    setEffort(undefined);
  }

  // Where the downloaded models of the active Computer are managed.
  const modelsLink = (text: string) => (
    <Link
      className="whitespace-nowrap font-medium text-foreground underline underline-offset-2"
      onClick={onClose}
      to={`/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(piModelsComputerId)}`}
    >
      {text}
    </Link>
  );

  if (packageMode) {
    return (
      <ModalDialog
        onClose={onClose}
        size="lg"
        title={t(createAgentMessages.title)}
      >
        <Suspense
          fallback={
            <div className="flex justify-center px-5 py-8">
              <Spinner />
            </div>
          }
        >
          <AgentPackagePanel
            mode={packageMode}
            onBack={() => setPackageMode(null)}
            onImported={onClose}
            runtimeOverride={
              selectedComputer && selectedRuntime && selectedModel
                ? {
                    computerId: selectedComputer.computer_id,
                    workspaceGrantId: selectedGrants[0]?.grant_id,
                    runtimeType: selectedRuntime.type,
                    model: selectedModel.id,
                    reasoningEffort: selectedEffort,
                  }
                : undefined
            }
            tenantId={tenantId}
          />
        </Suspense>
      </ModalDialog>
    );
  }

  if (target)
    return (
      <ModalDialog
        onClose={onClose}
        size="md"
        title={t(createAgentMessages.title)}
      >
        <div className="px-5 py-4">
          <QuickCreateGeneralAgent
            embedded
            tenantId={tenantId}
            localTarget={target}
            onCreated={onClose}
          />
        </div>
      </ModalDialog>
    );

  return (
    <ModalDialog
      onClose={onClose}
      size={!setupOpen && templates.length > 0 ? "lg" : "md"}
      title={t(createAgentMessages.title)}
      footer={
        !pending ? (
          <>
            <Button
              onClick={connection ? () => setConnection(undefined) : onClose}
            >
              {t(
                connection
                  ? createAgentMessages.back
                  : createAgentMessages.cancel,
              )}
            </Button>
            {connection ? (
              <Button
                tone="primary"
                disabled={!connectedReady}
                onClick={() => {
                  if (!connectedComputer) return;
                  selectComputer(connectedComputer.computer_id);
                  setConnection(undefined);
                }}
              >
                {t(createAgentMessages.useThisComputer)}
              </Button>
            ) : !setupOpen ? (
              <Button
                tone="primary"
                disabled={
                  !selectedComputer ||
                  !selectedRuntime ||
                  !selectedModel ||
                  !selectedGrants[0]
                }
                onClick={() => {
                  const firstGrant = selectedGrants[0];
                  if (
                    !selectedComputer ||
                    !selectedRuntime ||
                    !selectedModel ||
                    !firstGrant
                  )
                    return;
                  setTarget({
                    computerId: selectedComputer.computer_id,
                    workspaceGrantId: firstGrant.grant_id,
                    runtimeType: selectedRuntime.type,
                    model: selectedModel.id,
                    reasoningEffort: selectedEffort,
                    ...(selectedTemplate
                      ? {
                          template: {
                            id: selectedTemplate.id,
                            name: selectedTemplate.name,
                            description: selectedTemplate.description,
                            avatarKey: selectedTemplate.avatar_key,
                            prompt: selectedTemplate.prompt,
                          },
                        }
                      : {}),
                  });
                }}
              >
                {t(
                  selectedTemplate
                    ? agentTemplateMessages.deployFromTemplate
                    : createAgentMessages.create,
                )}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      <div
        className={`min-w-0 ${pending || computers.error || setupOpen ? "space-y-4 px-5 py-4" : "space-y-1 px-3 pb-2"}`}
      >
        {pending ? (
          <div className="flex justify-center px-4 py-3">
            <AgentCreationProgress stage="preparing" />
          </div>
        ) : computers.error ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 text-sm text-app-danger"
          >
            {t(createAgentMessages.computersUnavailable)}
            <Button onClick={() => void computers.refetch()} size="compact">
              {t(createAgentMessages.retry)}
            </Button>
          </div>
        ) : desktop && desktopSetupOpen ? (
          <DesktopComputerSetup desktop={desktop} />
        ) : setupOpen ? (
          <>
            {connection && selectableComputers.length > 0 ? (
              <Button
                size="compact"
                tone="ghost"
                onClick={() => setConnection(undefined)}
              >
                <Icon icon={ArrowLeft01Icon} size={14} />{" "}
                {t(createAgentMessages.backToComputers)}
              </Button>
            ) : null}
            <ComputerSetupInstructions
              connected={Boolean(connectedComputer)}
              waitingForNewComputer={Boolean(connection)}
            />
            {connectedComputer ? (
              <p className="text-sm" role="status">
                {t(createAgentMessages.connected, {
                  name: connectedComputer.display_name,
                })}
              </p>
            ) : null}
            {connectedComputer && !connectedGrants.length ? (
              <p className="text-xs text-app-muted" role="status">
                {t(createAgentMessages.authorizeWorkspace)}
              </p>
            ) : null}
            <ServerConnection tenantId={tenantId} />
          </>
        ) : (
          <>
            {templates.length > 0 ? (
              <div className="px-2 pt-2">
                <AgentTemplateGallery
                  onExportPackage={() => setPackageMode("export")}
                  onImportPackage={() => setPackageMode("import")}
                  onSelectTemplate={setSelectedTemplate}
                  selectedTemplateId={selectedTemplate?.id ?? null}
                  templates={templates}
                />
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-1.5 border-b border-border px-2 pb-2.5 pt-2">
                <Button
                  onClick={() => setPackageMode("import")}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={Upload01Icon} size={13} />
                  {t(agentPackageMessages.importPackageButton)}
                </Button>
                <Button
                  onClick={() => setPackageMode("export")}
                  size="compact"
                  tone="ghost"
                  type="button"
                >
                  <Icon icon={Download01Icon} size={13} />
                  {t(agentPackageMessages.exportButton)}
                </Button>
              </div>
            )}
            <SettingSelect
              aria-label={t(createAgentMessages.computer)}
              label={t(createAgentMessages.computer)}
              onValueChange={selectComputer}
              placeholder={t(createAgentMessages.selectComputer)}
              value={selectedComputerId}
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
            {cliInstallAvailable ? (
              // Starts where the value's text does.
              <p className="pb-1 pl-[calc(7rem+1.5rem+1px)] text-xs">
                <button
                  className="inline-flex items-center gap-1 rounded-sm text-app-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    setConnection({
                      knownIds: new Set(
                        computerItems.map((computer) => computer.computer_id),
                      ),
                    })
                  }
                  type="button"
                >
                  <Icon icon={Add01Icon} size={12} />
                  {t(createAgentMessages.connectNewComputer)}
                </button>
              </p>
            ) : null}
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
                          name={localRuntimeLabels[runtime.type]}
                        />
                      }
                      value={runtime.type}
                    >
                      <ChoiceLabel
                        leading={<RuntimeLogo type={runtime.type} />}
                        name={localRuntimeLabels[runtime.type]}
                        status={
                          <>
                            <StatusDot
                              tone={runtime.status === "ready" ? "ok" : "warn"}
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
                {selectedRuntime?.type === "pi" && modelOptions.length > 0 ? (
                  <p className="pb-1 pl-[calc(7rem+1.5rem+1px)] text-xs text-muted-foreground">
                    <RichMessage
                      message={createAgentMessages.manageModels}
                      tags={{ link: modelsLink }}
                    />
                  </p>
                ) : null}
                <SettingSelect
                  aria-label={t(createAgentMessages.thinkingEffort)}
                  disabled={!allowedEfforts.length}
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
                {!selectedModel && !loginRuntime ? (
                  selectedComputer &&
                  selectedRuntime?.status === "incompatible" ? (
                    <LocalRuntimeUpdateGuidance
                      computerName={selectedComputer.display_name}
                      diagnosticMessage={selectedRuntime.message}
                      platform={selectedComputer.platform}
                      runtimeType={selectedRuntime.type}
                    />
                  ) : selectedComputer &&
                    selectedRuntime?.status === "unknown" ? (
                    <div
                      className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
                      role="status"
                    >
                      <Spinner size={14} />
                      <span>
                        {t(computerSetupMessages.checkingRuntimeBody, {
                          app: appNames[selectedRuntime.type],
                          computer: selectedComputer.display_name,
                        })}
                      </span>
                    </div>
                  ) : selectedComputer &&
                    selectedRuntime?.status === "error" ? (
                    <div
                      className="rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] p-3 text-xs text-app-body"
                      role="alert"
                    >
                      <p className="font-medium text-foreground">
                        {t(computerSetupMessages.runtimeCheckFailedTitle, {
                          app: appNames[selectedRuntime.type],
                        })}
                      </p>
                      {selectedRuntime.message ? (
                        <p className="mt-1 font-mono text-muted-foreground">
                          {selectedRuntime.message}
                        </p>
                      ) : null}
                    </div>
                  ) : selectedRuntime?.type === "pi" ? (
                    <p className="text-xs text-muted-foreground" role="status">
                      <RichMessage
                        message={createAgentMessages.downloadModel}
                        tags={{ link: modelsLink }}
                      />
                    </p>
                  ) : selectedComputer &&
                    selectedRuntime?.status === "not_installed" ? (
                    <div role="status">
                      <LocalRuntimeInstallGuidance
                        computerName={selectedComputer.display_name}
                        platform={selectedComputer.platform}
                        runtimeTypes={[selectedRuntime.type]}
                      />
                    </div>
                  ) : (
                    <p className="text-xs text-app-muted" role="status">
                      {t(createAgentMessages.noRuntimeModels)}
                    </p>
                  )
                ) : null}
              </>
            ) : null}
          </>
        )}
        {loginComputer && loginRuntime ? (
          loginRuntime.type === "pi" ? (
            <PiRuntimeSetupGuidance
              computerName={loginComputer.display_name}
              isLoadingModels={localModels.isLoading}
              modelsLink={modelsLink}
              state={piModelsState}
            />
          ) : (
            <div className="text-xs text-app-muted" role="status">
              <LocalRuntimeAuthenticationGuidance
                computer={loginComputer}
                computerName={loginComputer.display_name}
                runtimeType={loginRuntime.type}
              />
            </div>
          )
        ) : null}
      </div>
    </ModalDialog>
  );
}

function hasReadyLocalModel(
  page: TeamHubLocalComputerPage | undefined,
  computerId: string,
  runtimeType?: TeamHubLocalRuntimeType,
) {
  const items = Array.isArray(page?.items) ? page.items : [];
  return items.some(
    (computer) =>
      (!computerId || computer.computer_id === computerId) &&
      computer.status === "online" &&
      Array.isArray(computer.workspace_grants) &&
      computer.workspace_grants.length > 0 &&
      Array.isArray(computer.runtimes) &&
      computer.runtimes.some(
        (runtime) =>
          (!runtimeType || runtime.type === runtimeType) &&
          runtime.status === "ready" &&
          Array.isArray(runtime.models) &&
          runtime.models.length > 0,
      ),
  );
}
