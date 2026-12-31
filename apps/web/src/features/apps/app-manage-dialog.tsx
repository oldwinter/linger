import "@/app/library-surface.css";
import {
  ArrowDown01Icon,
  Delete02Icon,
  PlusSignIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubExternalApp,
  TeamHubExternalConnection,
  TeamHubExternalConnectionWritePolicy,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  externalConnectionAgentAccessQueryKey,
  externalConnectionAgentAccessQueryOptions,
  externalConnectionQueryOptions,
  externalConnectionsQueryKey,
} from "./connected-apps-queries";
import { ConnectAppStatus, useConnectAppFlow } from "./connect-app-flow";
import {
  establishedExternalConnections,
  externalConnectionNeedsAttention,
  openPendingExternalConnection,
  accountIdentityText,
  externalConnectionEstablished,
  externalConnectionUnconfirmed,
} from "./connection-state";
import { connectorMessages as m } from "./connectors.messages";

import {
  FeishuConnectGuide,
  isFeishuConnectError,
  useFeishuMailSetup,
} from "./feishu-connect-guide";

export function AppManageDialog({
  app,
  connections,
  onClose,
  onReady,
}: {
  app: TeamHubExternalApp;
  connections: TeamHubExternalConnection[];
  onClose: () => void;
  onReady?: () => void;
}) {
  useLayoutEffect(() => onReady?.(), [onReady]);
  const t = useT();
  const [disconnecting, setDisconnecting] =
    useState<TeamHubExternalConnection | null>(null);
  // Without a Composio key, Connect opens the key dialog on top of this one.
  const connectFlow = useConnectAppFlow();
  const safeConnections = Array.isArray(connections)
    ? connections.filter((conn): conn is TeamHubExternalConnection =>
        Boolean(
          conn && typeof conn === "object" && typeof conn.id === "string",
        ),
      )
    : [];
  const appDisplayName =
    typeof app.display_name === "string" && app.display_name.trim()
      ? app.display_name
      : typeof app.key === "string"
        ? app.key
        : "";
  const established = establishedExternalConnections(safeConnections);
  // Accounts that need reconnecting or confirming stay listed so the Human
  // can repair them.
  const rows = safeConnections.filter(
    (connection) =>
      externalConnectionEstablished(connection) ||
      externalConnectionUnconfirmed(connection) ||
      externalConnectionNeedsAttention(connection),
  );
  const canConnect = connectFlow.canStart(app);
  const checksFeishuSetup = app.key === "feishu_mail" && canConnect;
  const setup = useFeishuMailSetup(checksFeishuSetup);
  const connectionError = connectFlow.connection.error;
  const failedConnect =
    checksFeishuSetup && isFeishuConnectError(connectionError);
  const setupError = checksFeishuSetup ? setup.error : undefined;
  const canAuthorize =
    canConnect &&
    (!checksFeishuSetup ||
      (!setup.isFetching && !setup.isPending && !setupError && !failedConnect));
  const capabilities = Array.isArray(app.capabilities) ? app.capabilities : [];
  const supportsAutoReminders = capabilities.includes("proactive_reminders");
  const supportsAgentTools = capabilities.includes("agent_tools");

  return (
    <>
      <ModalDialog
        closeOnBackdrop
        onClose={onClose}
        size="md"
        title={appDisplayName}
      >
        <div className="px-5 py-4">
          {setupError || failedConnect ? (
            <Button
              disabled={setup.isFetching || connectFlow.connection.isPending}
              onClick={() => {
                connectFlow.connection.clearError();
                void setup.refetch();
              }}
              size="compact"
              tone="secondary"
            >
              {t(m.feishuCheckAgain)}
            </Button>
          ) : canConnect ? (
            <Button
              aria-label={
                established.length
                  ? t(m.addAnotherAccount, { app: appDisplayName })
                  : t(m.connectApp, { app: appDisplayName })
              }
              disabled={!canAuthorize || connectFlow.connection.isPending}
              onClick={() =>
                connectFlow.start(
                  app,
                  openPendingExternalConnection(safeConnections, app.key),
                )
              }
              size="compact"
              tone="secondary"
            >
              <Icon icon={PlusSignIcon} size={14} />
              {established.length ? t(m.addAccount) : t(m.connect)}
            </Button>
          ) : (
            <Button disabled size="compact">
              {t(m.connect)}
            </Button>
          )}
          {setupError && !failedConnect ? (
            isFeishuConnectError(setupError) ? (
              <FeishuConnectGuide className="mt-3" error={setupError} />
            ) : (
              <p className="mt-3 text-xs text-app-danger" role="alert">
                {formatSafeUiError(setupError, t(m.connectionActionFailed))}
              </p>
            )
          ) : null}
          <ConnectAppStatus className="mt-3" flow={connectFlow} />
          {rows.length ? (
            <div className="mt-4">
              {rows.map((connection) => (
                <ConnectionRow
                  canReconnect={canAuthorize}
                  connection={connection}
                  key={connection.id}
                  supportsAgentTools={supportsAgentTools}
                  supportsAutoReminders={supportsAutoReminders}
                  reconnecting={connectFlow.connection.isPending}
                  onDisconnect={() => setDisconnecting(connection)}
                  onReconnect={() =>
                    app.supports_reauthorization === false
                      ? connectFlow.start(
                          app,
                          openPendingExternalConnection(
                            safeConnections,
                            app.key,
                          ),
                        )
                      : connectFlow.reconnect(connection)
                  }
                />
              ))}
            </div>
          ) : null}
        </div>
      </ModalDialog>
      {disconnecting ? (
        <DisconnectConnectionDialog
          connection={disconnecting}
          onClose={() => setDisconnecting(null)}
        />
      ) : null}
    </>
  );
}

function ConnectionRow({
  canReconnect,
  connection,
  supportsAgentTools,
  supportsAutoReminders,
  reconnecting,
  onReconnect,
  onDisconnect,
}: {
  canReconnect: boolean;
  connection: TeamHubExternalConnection;
  supportsAgentTools: boolean;
  supportsAutoReminders: boolean;
  reconnecting: boolean;
  onReconnect: () => void;
  onDisconnect: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const needsReconnecting = externalConnectionNeedsAttention(connection);
  const statusCheckInFlightRef = useRef(false);
  const statusCheck = useMutation({
    mutationFn: () =>
      client.createExternalConnectionStatusCheck(
        connection.id,
        connection.revision,
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: externalConnectionsQueryKey(),
      }),
    onSettled: () => {
      statusCheckInFlightRef.current = false;
    },
  });
  // TeamHub clears the request once the check writes its result.
  const checking = Boolean(connection.status_check_requested_at);
  const duplicateIdentity =
    connection.status_error_code === "duplicate_remote_principal";
  const unconfirmed = externalConnectionUnconfirmed(connection);
  const reauthorizationError =
    !connection.reauthorizing &&
    connection.reauthorization_error_code &&
    connection.reauthorization_error_code !== "stale_revision"
      ? connection.reauthorization_error_code
      : undefined;
  const authFailureMessage = !needsReconnecting
    ? null
    : connection.status_error_code === "provider_auth_failed" ||
        reauthorizationError === "provider_auth_failed"
      ? m.insufficientPermission
      : reauthorizationError === "duplicate_remote_principal"
        ? m.accountAlreadyConnected
        : connection.status === "failed" || Boolean(reauthorizationError)
          ? m.authorizationFailed
          : null;
  const account = safeConnectionAccount(connection);

  return (
    <div className="flex min-h-[58px] flex-wrap items-center gap-3 py-2.5">
      <div className="min-w-[180px] flex-1">
        <p className="truncate text-sm font-medium text-foreground">
          {accountIdentityText(
            safeConnectionProvider(connection),
            safeConnectionIdentityLabel(connection),
            t,
          ) ?? t(m.authorizationInProgress)}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {needsReconnecting ? (
            <StatusPill tone="warning">{t(m.needsReconnecting)}</StatusPill>
          ) : (
            <ConnectionStatus
              status={connection.status}
              unconfirmed={unconfirmed}
            />
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {connection.status === "active" || unconfirmed ? (
          <Button
            aria-label={t(unconfirmed ? m.checkAccountAgain : m.checkAccount, {
              account,
            })}
            disabled={statusCheck.isPending || checking}
            onClick={() => {
              if (statusCheckInFlightRef.current) return;
              statusCheckInFlightRef.current = true;
              statusCheck.mutate();
            }}
            size="compactIcon"
            title={t(unconfirmed ? m.checkAgain : m.checkConnection)}
            tone="ghost"
          >
            <Icon
              icon={RefreshIcon}
              className={
                statusCheck.isPending || checking
                  ? "motion-safe:animate-spin"
                  : ""
              }
              size={14}
            />
          </Button>
        ) : null}
        {needsReconnecting && canReconnect ? (
          <Button
            aria-label={t(m.reconnectAccount, { account })}
            disabled={reconnecting}
            onClick={onReconnect}
            size="compact"
            tone="secondary"
          >
            {t(m.reconnect)}
          </Button>
        ) : null}
        {!["disconnecting", "revoke_pending"].includes(connection.status) ? (
          <Button
            aria-label={t(m.disconnectAccount, { account })}
            data-voice-risk="never"
            onClick={onDisconnect}
            size="compactIcon"
            title={t(m.disconnect)}
            tone="ghost"
          >
            <Icon icon={Delete02Icon} size={14} />
          </Button>
        ) : null}
      </div>
      {unconfirmed ? (
        <p className="basis-full text-xs text-app-danger" role="alert">
          {t(
            connection.status_error_code === "discord_guild_required"
              ? m.discordUnconfirmedInDialog
              : m.connectionUnconfirmed,
          )}
        </p>
      ) : null}
      {authFailureMessage ? (
        <p className="basis-full text-xs text-app-danger" role="alert">
          {t(authFailureMessage)}
        </p>
      ) : null}
      {statusCheck.error ? (
        <p className="basis-full text-xs text-app-danger" role="alert">
          {errorMessage(statusCheck.error, t(m.connectionActionFailed))}
        </p>
      ) : null}
      {duplicateIdentity ? (
        <p className="basis-full text-xs text-app-danger" role="alert">
          {t(m.accountAlreadyConnected)}
        </p>
      ) : null}
      {connection.status === "active" && supportsAutoReminders ? (
        <AutoReminders connection={connection} />
      ) : null}
      {connection.status === "active" && supportsAgentTools ? (
        <ConnectionWritePolicies connection={connection} />
      ) : null}
    </div>
  );
}

const KNOWN_WRITE_POLICIES = new Set<string>([
  "auto",
  "always_allow",
  "always_ask",
]);

function isKnownWritePolicy(
  value: string | null | undefined,
): value is TeamHubExternalConnectionWritePolicy {
  return typeof value === "string" && KNOWN_WRITE_POLICIES.has(value);
}

function writePolicyLabel(
  policy: TeamHubExternalConnectionWritePolicy,
  t: Translate,
): string {
  switch (policy) {
    case "always_allow":
      return t(m.writePolicyAlwaysAllow);
    case "always_ask":
      return t(m.writePolicyAlwaysAsk);
    case "auto":
    default:
      return t(m.writePolicyAuto);
  }
}

function ConnectionWritePolicies({
  connection,
}: {
  connection: TeamHubExternalConnection;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [appliedToAll, setAppliedToAll] = useState(false);
  const [pendingApplyAllPolicy, setPendingApplyAllPolicy] =
    useState<TeamHubExternalConnectionWritePolicy | null>(null);
  const [applyConfirmError, setApplyConfirmError] = useState<string | null>(
    null,
  );
  const access = useQuery({
    ...externalConnectionAgentAccessQueryOptions(client, connection.id),
    enabled: expanded,
  });
  const updateDefaultInFlightRef = useRef(false);
  const updateAgentInFlightRef = useRef<Set<string>>(new Set());
  const updateDefault = useMutation({
    mutationFn: ({
      applyToExisting,
      policy,
    }: {
      applyToExisting: boolean;
      policy: TeamHubExternalConnectionWritePolicy;
    }) =>
      client.setExternalConnectionDefaultWritePolicy(connection.id, policy, {
        applyToExisting,
      }),
    onError: (error, variables) => {
      if (variables.applyToExisting) {
        setApplyConfirmError(errorMessage(error, t(m.connectionActionFailed)));
      }
    },
    onMutate: () => {
      setAppliedToAll(false);
      setApplyConfirmError(null);
    },
    onSuccess: async (_data, variables) => {
      if (variables.applyToExisting) {
        setAppliedToAll(true);
        setPendingApplyAllPolicy(null);
        setApplyConfirmError(null);
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: externalConnectionsQueryKey(),
        }),
        ...(variables.applyToExisting
          ? [
              queryClient.invalidateQueries({
                queryKey: externalConnectionAgentAccessQueryKey(connection.id),
              }),
            ]
          : []),
      ]);
    },
    onSettled: () => {
      updateDefaultInFlightRef.current = false;
    },
  });
  const update = useMutation({
    mutationFn: ({
      agentActorId,
      writePolicy,
    }: {
      agentActorId: string;
      writePolicy: TeamHubExternalConnectionWritePolicy;
    }) =>
      client.setExternalConnectionAgentAccess(
        connection.id,
        agentActorId,
        true,
        writePolicy,
        { requireActive: true },
      ),
    onMutate: () => {
      setAppliedToAll(false);
    },
    onSettled: async (_data, _error, variables) => {
      updateAgentInFlightRef.current.delete(variables.agentActorId);
      await queryClient.invalidateQueries({
        queryKey: externalConnectionAgentAccessQueryKey(connection.id),
      });
    },
  });
  const grantedAgents = (
    Array.isArray(access.data?.agents) ? access.data.agents : []
  ).filter((item) =>
    Boolean(
      item &&
      typeof item === "object" &&
      typeof item.agent_actor_id === "string" &&
      item.granted,
    ),
  );
  const candidateDefaultPolicy = updateDefault.isPending
    ? updateDefault.variables.policy
    : connection.default_write_policy;
  const rawDefaultPolicy: string =
    typeof candidateDefaultPolicy === "string" && candidateDefaultPolicy
      ? candidateDefaultPolicy
      : "auto";
  const hasKnownDefaultPolicy = isKnownWritePolicy(rawDefaultPolicy);
  const isMutating = updateDefault.isPending || update.isPending;
  const account = safeConnectionAccount(connection);

  return (
    <div className="basis-full pt-2">
      <button
        aria-controls={panelId}
        aria-expanded={expanded}
        className="inline-flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/35 px-3 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
        onClick={() => setExpanded((current) => !current)}
        type="button"
      >
        <span>{t(m.writePermissions)}</span>
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      </button>
      {expanded ? (
        <div
          className="mt-2 flex flex-col gap-2.5 rounded-lg border border-border/70 p-2.5"
          id={panelId}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                {t(m.defaultWritePolicy)}
              </span>
              <Select
                aria-label={t(m.defaultWritePolicyFor, { account })}
                className="min-h-0 h-7 shrink-0 rounded-md border border-input bg-background px-2 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                disabled={isMutating}
                onValueChange={(next) => {
                  if (
                    !isKnownWritePolicy(next) ||
                    updateDefaultInFlightRef.current
                  )
                    return;
                  updateDefaultInFlightRef.current = true;
                  setPendingApplyAllPolicy(null);
                  setApplyConfirmError(null);
                  updateDefault.mutate({
                    applyToExisting: false,
                    policy: next,
                  });
                }}
                value={rawDefaultPolicy}
                variant="field"
              >
                {!hasKnownDefaultPolicy ? (
                  <SelectItem disabled value={rawDefaultPolicy}>
                    {t(m.writePolicyUnknown, { policy: rawDefaultPolicy })}
                  </SelectItem>
                ) : null}
                <SelectItem value="auto">{t(m.writePolicyAuto)}</SelectItem>
                <SelectItem value="always_allow">
                  {t(m.writePolicyAlwaysAllow)}
                </SelectItem>
                <SelectItem value="always_ask">
                  {t(m.writePolicyAlwaysAsk)}
                </SelectItem>
              </Select>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t(m.defaultWritePolicyHint)}
            </p>
            {!access.isPending && !access.error && grantedAgents.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  data-voice-risk="never"
                  disabled={isMutating || !hasKnownDefaultPolicy}
                  onClick={() => {
                    if (!isKnownWritePolicy(rawDefaultPolicy)) return;
                    setApplyConfirmError(null);
                    setPendingApplyAllPolicy(rawDefaultPolicy);
                  }}
                  size="compact"
                  tone="secondary"
                >
                  {t(
                    updateDefault.isPending &&
                      updateDefault.variables?.applyToExisting
                      ? m.applyingPolicyToAllAgents
                      : m.applyPolicyToAllAgents,
                  )}
                </Button>
                {appliedToAll ? (
                  <span className="text-xs text-muted-foreground" role="status">
                    {t(m.policyAppliedToAllAgents)}
                  </span>
                ) : null}
              </div>
            ) : null}
            {updateDefault.error && !pendingApplyAllPolicy ? (
              <p className="text-xs text-app-danger" role="alert">
                {errorMessage(updateDefault.error, t(m.connectionActionFailed))}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
            {access.isPending ? (
              <p className="text-xs text-muted-foreground" role="status">
                {t(m.loadingAccess)}
              </p>
            ) : access.error ? (
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-app-danger" role="alert">
                  {errorMessage(access.error, t(m.connectionActionFailed))}
                </p>
                <Button size="compact" onClick={() => void access.refetch()}>
                  {t(m.retryAccess)}
                </Button>
              </div>
            ) : grantedAgents.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t(m.noAgentsWithAccess)}
              </p>
            ) : (
              <>
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.authorizedAgents)}
                </span>
                {grantedAgents.map((agent) => {
                  const agentName =
                    typeof agent.agent_display_name === "string" &&
                    agent.agent_display_name.trim()
                      ? agent.agent_display_name
                      : agent.agent_actor_id;
                  const agentPolicy: string =
                    typeof agent.write_policy === "string" && agent.write_policy
                      ? agent.write_policy
                      : "auto";
                  const hasKnownAgentPolicy = isKnownWritePolicy(agentPolicy);
                  return (
                    <div
                      className="flex items-center justify-between gap-2"
                      key={agent.agent_actor_id}
                    >
                      <span className="truncate text-xs font-medium text-foreground">
                        {agentName}
                      </span>
                      <Select
                        aria-label={t(m.writePolicyForAgent, {
                          agent: agentName,
                        })}
                        className="min-h-0 h-7 shrink-0 rounded-md border border-input bg-background px-2 py-0 text-xs hover:border-border-hover hover:bg-accent focus-visible:border-foreground/70 aria-expanded:border-foreground/70 aria-expanded:bg-accent"
                        disabled={isMutating}
                        onValueChange={(next) => {
                          if (
                            !isKnownWritePolicy(next) ||
                            updateAgentInFlightRef.current.has(
                              agent.agent_actor_id,
                            )
                          ) {
                            return;
                          }
                          updateAgentInFlightRef.current.add(
                            agent.agent_actor_id,
                          );
                          update.mutate({
                            agentActorId: agent.agent_actor_id,
                            writePolicy: next,
                          });
                        }}
                        value={agentPolicy}
                        variant="field"
                      >
                        {!hasKnownAgentPolicy ? (
                          <SelectItem disabled value={agentPolicy}>
                            {t(m.writePolicyUnknown, { policy: agentPolicy })}
                          </SelectItem>
                        ) : null}
                        <SelectItem value="auto">
                          {t(m.writePolicyAuto)}
                        </SelectItem>
                        <SelectItem value="always_allow">
                          {t(m.writePolicyAlwaysAllow)}
                        </SelectItem>
                        <SelectItem value="always_ask">
                          {t(m.writePolicyAlwaysAsk)}
                        </SelectItem>
                      </Select>
                    </div>
                  );
                })}
              </>
            )}
            {update.error ? (
              <p className="text-xs text-app-danger" role="alert">
                {errorMessage(update.error, t(m.connectionActionFailed))}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
      {pendingApplyAllPolicy ? (
        <ConfirmDialog
          confirmLabel={t(m.applyPolicyConfirmAction)}
          confirmTone={
            pendingApplyAllPolicy === "always_allow" ? "danger" : "primary"
          }
          description={
            pendingApplyAllPolicy === "always_allow"
              ? t(m.applyPolicyAlwaysAllowConfirmDescription, {
                  account,
                  count: grantedAgents.length,
                })
              : t(m.applyPolicyConfirmDescription, {
                  account,
                  count: grantedAgents.length,
                  policy: writePolicyLabel(pendingApplyAllPolicy, t),
                })
          }
          error={applyConfirmError}
          onCancel={() => {
            setApplyConfirmError(null);
            setPendingApplyAllPolicy(null);
          }}
          onConfirm={() => {
            if (updateDefaultInFlightRef.current) return;
            updateDefaultInFlightRef.current = true;
            setApplyConfirmError(null);
            updateDefault.mutate({
              applyToExisting: true,
              policy: pendingApplyAllPolicy,
            });
          }}
          pending={updateDefault.isPending}
          title={t(m.applyPolicyConfirmTitle)}
        />
      ) : null}
    </div>
  );
}

function AutoReminders({
  connection,
}: {
  connection: TeamHubExternalConnection;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const updateInFlightRef = useRef(false);
  const update = useMutation({
    mutationFn: (enabled: boolean) =>
      client.setExternalConnectionAutoReminders(connection.id, enabled),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: externalConnectionsQueryKey(),
      });
    },
    onSettled: () => {
      updateInFlightRef.current = false;
    },
  });
  const enabled = Boolean(
    update.isPending ? update.variables : connection.auto_reminders,
  );

  return (
    <div className="basis-full pt-2.5">
      <label className="flex min-h-8 items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">
            {t(m.autoReminders)}
          </span>
          <span className="block text-xs text-muted-foreground">
            {t(m.autoRemindersHint)}
          </span>
        </span>
        <input
          aria-label={t(m.autoRemindersFor, {
            account: safeConnectionAccount(connection),
          })}
          checked={enabled}
          className="agent-connector-switch"
          disabled={update.isPending}
          onChange={(event) => {
            if (updateInFlightRef.current) return;
            updateInFlightRef.current = true;
            update.mutate(event.target.checked);
          }}
          role="switch"
          type="checkbox"
        />
      </label>
      {update.error ? (
        <p className="mt-1 text-xs text-app-danger" role="alert">
          {errorMessage(update.error, t(m.autoRemindersNotUpdated))}
        </p>
      ) : null}
    </div>
  );
}

export function DisconnectConnectionDialog({
  connection,
  onClose,
}: {
  connection: TeamHubExternalConnection;
  onClose: () => void;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const [disconnected, setDisconnected] = useState(false);
  const disconnectInFlightRef = useRef(false);
  const disconnect = useMutation({
    mutationFn: () =>
      client.disconnectExternalConnection(connection.id, {
        expected_revision: connection.revision,
      }),
    onSuccess: async () => {
      setDisconnected(true);
      await queryClient.invalidateQueries({
        queryKey: externalConnectionsQueryKey(),
      });
    },
    onSettled: () => {
      disconnectInFlightRef.current = false;
    },
  });
  // The connection is disconnecting until TeamHub revokes the provider
  // account, then revoked; account change events refresh it.
  const current = useQuery({
    ...externalConnectionQueryOptions(client, connection.id),
    enabled: disconnected,
  });
  const ended =
    current.data &&
    typeof current.data === "object" &&
    !Array.isArray(current.data)
      ? current.data
      : disconnect.data &&
          typeof disconnect.data === "object" &&
          !Array.isArray(disconnect.data)
        ? disconnect.data
        : undefined;

  useEffect(() => {
    if (current.data?.status !== "revoked") return;
    void queryClient.invalidateQueries({
      queryKey: externalConnectionsQueryKey(),
    });
  }, [current.data?.status, queryClient]);

  function requestClose() {
    if (!disconnect.isPending && !disconnectInFlightRef.current) onClose();
  }

  return (
    <ModalDialog
      closeOnBackdrop={!disconnect.isPending}
      description={
        accountIdentityText(
          safeConnectionProvider(connection),
          safeConnectionIdentityLabel(connection),
          t,
        ) ?? safeConnectionProvider(connection)
      }
      onClose={requestClose}
      size="md"
      title={t(m.disconnectTitle)}
      footer={
        <>
          <Button
            data-voice-close={disconnected ? "" : undefined}
            disabled={disconnect.isPending}
            onClick={requestClose}
          >
            {t(disconnected ? commonMessages.close : commonMessages.cancel)}
          </Button>
          {!disconnected ? (
            <Button
              data-voice-risk="never"
              loading={disconnect.isPending}
              onClick={() => {
                if (disconnectInFlightRef.current) return;
                disconnectInFlightRef.current = true;
                disconnect.mutate();
              }}
              tone="danger"
            >
              {t(m.disconnect)}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="px-5 py-4">
        <p className="text-sm text-muted-foreground">{t(m.disconnectBody)}</p>
        {ended ? (
          <p className="mt-4 py-3 text-sm" role="status">
            {t(providerAuthorization(ended))}
          </p>
        ) : null}
        {disconnect.error || current.error ? (
          <p className="mt-3 text-sm text-app-danger" role="alert">
            {errorMessage(
              disconnect.error ?? current.error,
              t(m.accountNotDisconnected),
            )}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

function ConnectionStatus({
  status,
  unconfirmed,
}: {
  status: TeamHubExternalConnection["status"];
  unconfirmed: boolean;
}) {
  const t = useT();
  return (
    <StatusPill tone={status === "active" ? "success" : "warning"}>
      {t(
        status === "active"
          ? m.statusActive
          : unconfirmed
            ? m.statusNotConfirmed
            : m.statusDisconnecting,
      )}
    </StatusPill>
  );
}

function safeConnectionProvider(connection: TeamHubExternalConnection) {
  return typeof connection.provider === "string" ? connection.provider : "";
}

function safeConnectionIdentityLabel(connection: TeamHubExternalConnection) {
  return typeof connection.identity_label === "string"
    ? connection.identity_label
    : undefined;
}

function safeConnectionAccount(connection: TeamHubExternalConnection) {
  return (
    safeConnectionIdentityLabel(connection) ??
    safeConnectionProvider(connection)
  );
}

function errorMessage(error: unknown, fallback: string) {
  return formatSafeUiError(error, fallback);
}

/** How far the provider is with taking the authorization back. */
function providerAuthorization(connection: TeamHubExternalConnection) {
  if (connection.status === "revoked") return m.providerAuthorizationRevoked;
  if (connection.status_error_code?.startsWith("provider_revoke_"))
    return m.providerAuthorizationRetrying;
  return m.providerAuthorizationPending;
}
