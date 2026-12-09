import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";

import { Add01Icon, ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  modelSourceQueryKey,
  modelSourceQueryOptions,
} from "@/features/local-models/model-source-queries";
import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { projectAgentAvailabilitySnapshots } from "./agent-availability";
import { ComputerBrowserConnection } from "./browser-connection/computer-browser-connection";
import { ComputerAppGrants } from "./computer-app-grants";
import {
  computerCanDoPath,
  summarizeComputerPermissions,
} from "./computer-can-do";
import { ComputerDetail } from "./computer-detail";
import { ComputerDirectory } from "./computer-directory";
import {
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
} from "./computer-permissions-api";
import { computerTheDesktopOpens } from "./this-computer";
import {
  ConnectComputerDialog,
  NoComputers,
  UnavailableComputer,
} from "./computer-empty-states";
import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { DesktopConnectComputerDialog } from "./desktop-connect-computer-dialog";
import { desktopTailscaleMesh } from "./desktop-tailscale-mesh";
import { DesktopTailscaleMeshSection } from "./desktop-tailscale-mesh-section";
import { useCliInstallAvailable, useDesktopComputer } from "./desktop-computer";
import { subscribeLocalComputerEnrollment } from "./local-computer-enrollment-events";
import {
  localComputersQueryKey,
  localComputersQueryOptions,
} from "./local-computer-queries";
import { RemoveComputerDialog } from "./remove-computer-dialog";

export function ComputersPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const navigate = useNavigate();
  const openAgent = useMutation({
    mutationFn: async (peerActorId: string) =>
      (
        await teamHubData(
          client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
            params: { path: { tenantId } },
            body: { peer_actor_id: peerActorId },
          }),
        )
      ).id,
    onSuccess: async (roomId) => {
      await queryClient.invalidateQueries({
        queryKey: tenantRoomsQueryOptions(client, tenantId).queryKey,
      });
      await navigate(`/t/${tenantId}/rooms/${roomId}/chat`, {
        state: { focusComposer: true },
      });
    },
  });

  const [searchParams, setSearchParams] = useSearchParams();
  const cliInstallAvailable = useCliInstallAvailable();
  const [setupOpen, setSetupOpen] = useState(false);
  const [expectedComputerId, setExpectedComputerId] = useState<string | null>(
    null,
  );
  const [knownComputerIds, setKnownComputerIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [removeComputerId, setRemoveComputerId] = useState<string | null>(null);
  const [showingDirectory, setShowingDirectory] = useState(false);
  // Checked in the auto-open effect so a Back click before the passive effect
  // flushes cannot have its directory navigation overwritten by a stale render.
  const showingDirectoryRef = useRef(false);
  const desktop = useDesktopComputer();
  const tailscaleMeshBridge = desktopTailscaleMesh();
  const canConnectComputer =
    cliInstallAvailable || Boolean(tailscaleMeshBridge);
  const { data: inventory } = useSuspenseQuery(
    localComputersQueryOptions(client, tenantId),
  );
  const { data: agents } = useSuspenseQuery(
    tenantAgentsQueryOptions(client, tenantId),
  );
  const { data: agentAvailability } = useSuspenseQuery(
    tenantAgentAvailabilityQueryOptions(client, tenantId),
  );
  const agentAvailabilities = projectAgentAvailabilitySnapshots(
    agentAvailability.items,
  );
  const requestedComputerId = searchParams.get("computer");
  const openThisComputer = computerTheDesktopOpens(
    inventory.items.map((computer) => computer.computer_id),
    {
      requestedId: requestedComputerId,
      showingDirectory,
      thisComputerId: desktop?.status?.computerId,
    },
  );
  const selectedComputer = requestedComputerId
    ? inventory.items.find(
        (computer) => computer.computer_id === requestedComputerId,
      )
    : openThisComputer
      ? inventory.items.find(
          (computer) => computer.computer_id === openThisComputer,
        )
      : inventory.items.length === 1
        ? inventory.items[0]
        : undefined;
  const removeComputer = inventory.items.find(
    (computer) => computer.computer_id === removeComputerId,
  );
  const selectedAgents = selectedComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === selectedComputer.computer_id,
      )
    : [];
  const modelSource = useQuery({
    ...modelSourceQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
    ),
    enabled: Boolean(selectedComputer && selectedComputer.status === "online"),
  });
  const macPermissions = useQuery({
    ...computerPermissionsQueryOptions(
      client,
      tenantId,
      selectedComputer?.computer_id ?? "",
      false,
    ),
    enabled: Boolean(
      selectedComputer &&
      selectedComputer.platform === "darwin" &&
      selectedComputer.status === "online",
    ),
  });
  const permissionSummary =
    selectedComputer?.platform === "darwin"
      ? summarizeComputerPermissions(macPermissions.data)
      : undefined;
  const removeAgents = removeComputer
    ? agents.items.filter(
        (agent) =>
          agent.runtime.placement?.type === "local" &&
          agent.runtime.placement.computer_id === removeComputer.computer_id,
      )
    : [];
  const removeMutation = useMutation({
    mutationFn: (computerId: string) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/local-computers/{computerId}",
          { params: { path: { tenantId, computerId } } },
        ),
      ),
    onSuccess: async (_, computerId) => {
      setRemoveComputerId(null);
      if (requestedComputerId === computerId) {
        setSearchParams(
          (current) => {
            const next = new URLSearchParams(current);
            next.delete("computer");
            return next;
          },
          { replace: true },
        );
      }
      await queryClient.invalidateQueries({
        queryKey: localComputersQueryKey(tenantId),
      });
    },
  });
  const setupConnected =
    setupOpen &&
    inventory.items.some((computer) => {
      if (computer.status !== "online") return false;
      return expectedComputerId
        ? computer.computer_id === expectedComputerId
        : !knownComputerIds.has(computer.computer_id);
    });

  useEffect(
    () =>
      subscribeLocalComputerEnrollment((event) => {
        if (event.tenantId === tenantId)
          setExpectedComputerId(event.computerId);
      }),
    [tenantId],
  );

  useEffect(() => {
    if (!openThisComputer || showingDirectoryRef.current) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (next.get("computer") === openThisComputer) return current;
        next.set("computer", openThisComputer);
        return next;
      },
      { replace: true },
    );
  }, [openThisComputer, setSearchParams]);

  function openSetup() {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
    setSetupOpen(true);
  }

  function closeSetup() {
    setSetupOpen(false);
    setExpectedComputerId(null);
    setKnownComputerIds(() => new Set());
  }

  function resetSetupConnected() {
    setExpectedComputerId(null);
    setKnownComputerIds(
      () => new Set(inventory.items.map(({ computer_id }) => computer_id)),
    );
  }

  function showDirectory() {
    showingDirectoryRef.current = true;
    setShowingDirectory(true);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("computer");
      return next;
    });
  }

  function selectComputer(computerId: string) {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set("computer", computerId);
        return next;
      },
      { flushSync: true },
    );
  }

  const showBackButton = Boolean(
    (requestedComputerId || openThisComputer) && inventory.items.length > 1,
  );

  return (
    <>
      <div
        aria-hidden={setupOpen ? true : undefined}
        // Settings owns the scrolling and main landmark, so this page nests neither.
        className="mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10"
      >
        <header className="space-y-1.5">
          {showBackButton ? (
            <button
              aria-label={t(computersMessages.allComputers)}
              className="-ml-2 inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
              onClick={showDirectory}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
              {t(computersMessages.allComputers)}
            </button>
          ) : null}
          <div className="flex items-center justify-between gap-4">
            <h1 className="text-2xl text-foreground">
              {t(computersMessages.pageTitle)}
            </h1>
            {canConnectComputer && inventory.items.length ? (
              <Button
                aria-label={t(computerSetupMessages.label)}
                onClick={openSetup}
                size="compact"
              >
                <Icon icon={Add01Icon} size={14} />
                {t(computersMessages.connect)}
              </Button>
            ) : null}
          </div>
        </header>

        <div className="mt-6 min-w-0">
          {openAgent.error ? (
            <p
              role="alert"
              className="mb-4 rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-4 py-3 text-sm text-app-danger"
            >
              {openAgent.error.message}
            </p>
          ) : null}
          {inventory.items.length === 0 ? (
            <NoComputers
              onConnect={canConnectComputer ? openSetup : undefined}
            />
          ) : selectedComputer ? (
            <ComputerDetail
              activeRuntime={modelSource.data?.status?.runtime}
              agentAvailabilities={agentAvailabilities}
              agents={selectedAgents}
              teamHubApi={client.api}
              appGrants={
                <ComputerAppGrants
                  computerId={selectedComputer.computer_id}
                  tenantId={tenantId}
                />
              }
              browserConnection={(variant) => (
                <ComputerBrowserConnection
                  computerId={selectedComputer.computer_id}
                  online={selectedComputer.status === "online"}
                  tenantId={tenantId}
                  variant={variant}
                />
              )}
              canDoHref={
                selectedComputer.platform === "darwin"
                  ? computerCanDoPath(tenantId, selectedComputer.computer_id)
                  : undefined
              }
              cliInstallAvailable={cliInstallAvailable}
              computer={selectedComputer}
              key={selectedComputer.computer_id}
              localModelsHref={`/t/${tenantId}/settings/models?computer=${encodeURIComponent(selectedComputer.computer_id)}`}
              onConnect={canConnectComputer ? openSetup : undefined}
              onOpenAgent={(actorId) => {
                if (!openAgent.isPending) openAgent.mutate(actorId);
              }}
              onOpenCanDo={
                selectedComputer.platform === "darwin"
                  ? () =>
                      void navigate(
                        computerCanDoPath(
                          tenantId,
                          selectedComputer.computer_id,
                        ),
                      )
                  : undefined
              }
              onRefreshStatus={async () => {
                await Promise.all([
                  queryClient.invalidateQueries({
                    queryKey: localComputersQueryKey(tenantId),
                  }),
                  queryClient.invalidateQueries({
                    queryKey: modelSourceQueryKey(
                      tenantId,
                      selectedComputer.computer_id,
                    ),
                  }),
                  ...(selectedComputer.platform === "darwin"
                    ? [
                        queryClient.invalidateQueries({
                          queryKey: computerPermissionsQueryKey(
                            tenantId,
                            selectedComputer.computer_id,
                          ),
                        }),
                      ]
                    : []),
                ]);
              }}
              onRemove={() => {
                removeMutation.reset();
                setRemoveComputerId(selectedComputer.computer_id);
              }}
              permissionSummary={permissionSummary}
            />
          ) : requestedComputerId ? (
            <UnavailableComputer
              onBack={showDirectory}
              onConnect={canConnectComputer ? openSetup : undefined}
            />
          ) : (
            <ComputerDirectory
              agents={agents.items}
              computers={inventory.items}
              onSelect={selectComputer}
            />
          )}
          {tailscaleMeshBridge ? (
            <DesktopTailscaleMeshSection bridge={tailscaleMeshBridge} />
          ) : null}
        </div>
      </div>

      {setupOpen && tailscaleMeshBridge ? (
        <DesktopConnectComputerDialog
          bridge={tailscaleMeshBridge}
          connected={setupConnected}
          onClose={closeSetup}
          onResetConnected={resetSetupConnected}
          tenantId={tenantId}
        />
      ) : cliInstallAvailable && setupOpen ? (
        <ConnectComputerDialog
          tenantId={tenantId}
          connected={setupConnected}
          onClose={closeSetup}
          onDone={closeSetup}
        />
      ) : null}
      {removeComputer ? (
        <RemoveComputerDialog
          agents={removeAgents}
          computer={removeComputer}
          computers={inventory.items}
          error={removeMutation.error}
          onClose={() => setRemoveComputerId(null)}
          onConfirm={() => removeMutation.mutate(removeComputer.computer_id)}
          onConnect={
            canConnectComputer
              ? () => {
                  setRemoveComputerId(null);
                  openSetup();
                }
              : undefined
          }
          pending={removeMutation.isPending}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}
