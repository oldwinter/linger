import {
  Cancel01Icon,
  Delete02Icon,
  LinkSquare02Icon,
  PlusSignIcon,
  Shield01Icon,
  UserAdd01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  asNonEmptyString,
  askerLabel,
  bindingLabel,
  filterValidExternalItems,
  finiteCountOr,
  safeExternalDeepLinkUrl,
} from "./external-channels-normalize";
import { externalChannelsMessages as m } from "./external-channels.messages";

type ExternalChannelProvider = components["schemas"]["ExternalChannelProvider"];
type ExternalAsker = components["schemas"]["ExternalAsker"];
type ExternalChannelBinding = components["schemas"]["ExternalChannelBinding"];
type ExternalConversationLink =
  components["schemas"]["ExternalConversationLink"];

type PendingDestructiveAction =
  | { kind: "revoke-asker"; asker: ExternalAsker }
  | { kind: "delete-binding"; binding: ExternalChannelBinding }
  | { kind: "leave-thread"; link: ExternalConversationLink };

const PROVIDERS: readonly ExternalChannelProvider[] = [
  "slack",
  "github",
  "linear",
];

function externalAskersQueryKey(tenantId: string, agentId: string) {
  return ["agent-external-askers", tenantId, agentId] as const;
}

function externalChannelBindingsQueryKey(tenantId: string, agentId: string) {
  return ["agent-external-channel-bindings", tenantId, agentId] as const;
}

function externalConversationLinksQueryKey(tenantId: string, agentId: string) {
  return ["agent-external-conversation-links", tenantId, agentId] as const;
}

function providerLabel(provider: unknown, t: ReturnType<typeof useT>) {
  switch (provider) {
    case "slack":
      return t(m.providerSlack);
    case "github":
      return t(m.providerGitHub);
    case "linear":
      return t(m.providerLinear);
    default:
      return typeof provider === "string" ? provider : "";
  }
}

/**
 * Per-Agent External Channels & "Who can ask" management section mounted in
 * the Agent settings Connectors tab.
 */
export function AgentExternalChannelsSection({
  tenantId,
  agentId,
}: {
  tenantId: string;
  agentId: string;
}) {
  return (
    <AgentExternalChannelsSectionBody
      agentId={agentId}
      key={`${tenantId}:${agentId}`}
      tenantId={tenantId}
    />
  );
}

function AgentExternalChannelsSectionBody({
  tenantId,
  agentId,
}: {
  tenantId: string;
  agentId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const allowAskerSubmittingRef = useRef(false);
  const createBindingSubmittingRef = useRef(false);
  const confirmSubmittingRef = useRef(false);
  const inFlightBindingIdsRef = useRef<Set<string>>(new Set());
  // Keep plaintext signing secret strictly in a short-lived ref instead of
  // TanStack Query MutationCache variables so secrets never persist in cache.
  const pendingSigningSecretRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const inFlightBindingIds = inFlightBindingIdsRef.current;
    return () => {
      mountedRef.current = false;
      pendingSigningSecretRef.current = null;
      inFlightBindingIds.clear();
    };
  }, []);

  // Allowlist form state
  const [showAddAsker, setShowAddAsker] = useState(false);
  const [askerProvider, setAskerProvider] =
    useState<ExternalChannelProvider>("slack");
  const [askerWorkspace, setAskerWorkspace] = useState("");
  const [askerUserId, setAskerUserId] = useState("");
  const [askerDisplayName, setAskerDisplayName] = useState("");
  const [askerError, setAskerError] = useState<string | null>(null);

  // Binding form state
  const [showAddBinding, setShowAddBinding] = useState(false);
  const [bindingProvider, setBindingProvider] =
    useState<ExternalChannelProvider>("slack");
  const [bindingWorkspaceId, setBindingWorkspaceId] = useState("");
  const [bindingWorkspaceName, setBindingWorkspaceName] = useState("");
  const [bindingBotId, setBindingBotId] = useState("");
  const [bindingBotHandle, setBindingBotHandle] = useState("");
  const [bindingOwnerUser, setBindingOwnerUser] = useState("");
  const [bindingSigningSecret, setBindingSigningSecret] = useState("");
  const [bindingMirrorOwner, setBindingMirrorOwner] = useState(true);
  const scopeKey = `${tenantId}:${agentId}`;
  const [createBindingErrorState, setCreateBindingErrorState] = useState<{
    readonly error: string | null;
    readonly scopeKey: string;
  }>(() => ({ error: null, scopeKey }));
  const createBindingError =
    createBindingErrorState.scopeKey === scopeKey
      ? createBindingErrorState.error
      : null;
  function setCreateBindingError(message: string | null) {
    setCreateBindingErrorState({ error: message, scopeKey });
  }

  const [bindingErrorsState, setBindingErrorsState] = useState<{
    readonly errors: ReadonlyMap<string, string>;
    readonly scopeKey: string;
  }>(() => ({ errors: new Map<string, string>(), scopeKey }));
  const bindingErrors =
    bindingErrorsState.scopeKey === scopeKey
      ? bindingErrorsState.errors
      : new Map<string, string>();

  function setBindingRowError(bindingId: string, message: string) {
    setBindingErrorsState((current) => {
      const next = new Map(
        current.scopeKey === scopeKey ? current.errors : undefined,
      );
      next.set(bindingId, message);
      return { errors: next, scopeKey };
    });
  }

  function clearBindingRowError(bindingId: string) {
    setBindingErrorsState((current) => {
      if (current.scopeKey !== scopeKey || !current.errors.has(bindingId)) {
        return current;
      }
      const next = new Map(current.errors);
      next.delete(bindingId);
      return { errors: next, scopeKey };
    });
  }
  const [threadError, setThreadError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingDestructiveAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [busyBindingIds, setBusyBindingIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  const errorText = (error: unknown) =>
    error instanceof Error && error.message.trim()
      ? error.message
      : t(m.actionFailed);

  const askersKey = externalAskersQueryKey(tenantId, agentId);
  const bindingsKey = externalChannelBindingsQueryKey(tenantId, agentId);
  const linksKey = externalConversationLinksQueryKey(tenantId, agentId);

  const askersQuery = useQuery({
    queryKey: askersKey,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
          { params: { path: { tenantId, agentId } } },
        ),
      ),
  });

  const bindingsQuery = useQuery({
    queryKey: bindingsKey,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
          { params: { path: { tenantId, agentId } } },
        ),
      ),
  });

  const linksQuery = useQuery({
    queryKey: linksKey,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-threads",
          {
            params: {
              path: { tenantId, agentId },
              query: { include_muted: true, limit: 25 },
            },
          },
        ),
      ),
  });

  const allowAsker = useMutation({
    mutationFn: (body: components["schemas"]["ExternalAskerAllowRequest"]) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-askers",
          { params: { path: { tenantId, agentId } }, body },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: askersKey });
      setAskerWorkspace("");
      setAskerUserId("");
      setAskerDisplayName("");
      setAskerError(null);
      setShowAddAsker(false);
    },
    onError: (error) => {
      setAskerError(errorText(error));
    },
  });

  const revokeAsker = useMutation({
    mutationFn: (asker: ExternalAsker) =>
      teamHubData(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-askers/{askerId}",
          { params: { path: { tenantId, agentId, askerId: asker.id } } },
        ),
      ),
    onSuccess: (_data, asker) => {
      setAskerError(null);
      setConfirmError(null);
      setPendingConfirm(null);
      setStatusNotice(t(m.revokeAskerSuccess, { name: askerLabel(asker) }));
      return queryClient.invalidateQueries({ queryKey: askersKey });
    },
    onError: (error) => {
      const message = errorText(error);
      setAskerError(message);
      setConfirmError(message);
    },
  });

  const [creatingBinding, setCreatingBinding] = useState(false);

  const toggleBinding = useMutation({
    mutationFn: ({
      bindingId,
      enabled,
    }: {
      bindingId: string;
      enabled: boolean;
    }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
          {
            params: { path: { tenantId, agentId, bindingId } },
            body: { enabled },
          },
        ),
      ),
    onSuccess: (_data, variables) => {
      clearBindingRowError(variables.bindingId);
      return queryClient.invalidateQueries({ queryKey: bindingsKey });
    },
    onError: (error, variables) => {
      setBindingRowError(variables.bindingId, errorText(error));
    },
  });

  function markBindingBusy(bindingId: string) {
    inFlightBindingIdsRef.current.add(bindingId);
    setBusyBindingIds((current) => {
      const next = new Set(current);
      next.add(bindingId);
      return next;
    });
  }

  function unmarkBindingBusy(bindingId: string) {
    inFlightBindingIdsRef.current.delete(bindingId);
    if (!mountedRef.current) return;
    setBusyBindingIds((current) => {
      if (!current.has(bindingId)) return current;
      const next = new Set(current);
      next.delete(bindingId);
      return next;
    });
  }

  async function handleToggleBinding(binding: ExternalChannelBinding) {
    if (inFlightBindingIdsRef.current.has(binding.id)) {
      return;
    }
    clearBindingRowError(binding.id);
    markBindingBusy(binding.id);
    try {
      await toggleBinding.mutateAsync({
        bindingId: binding.id,
        enabled: !binding.enabled,
      });
    } catch {
      // Mutation onError records the error scoped to binding.id.
    } finally {
      unmarkBindingBusy(binding.id);
    }
  }

  const deleteBinding = useMutation({
    mutationFn: (binding: ExternalChannelBinding) =>
      teamHubData(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-channels/{bindingId}",
          { params: { path: { tenantId, agentId, bindingId: binding.id } } },
        ),
      ),
    onSuccess: (_data, binding) => {
      clearBindingRowError(binding.id);
      setConfirmError(null);
      setPendingConfirm(null);
      setStatusNotice(
        t(m.bindingRemoveSuccess, { workspace: bindingLabel(binding) }),
      );
      return queryClient.invalidateQueries({ queryKey: bindingsKey });
    },
    onError: (error, binding) => {
      const message = errorText(error);
      setBindingRowError(binding.id, message);
      setConfirmError(message);
    },
  });

  const leaveThread = useMutation({
    mutationFn: (link: ExternalConversationLink) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-threads/{linkId}/leave",
          { params: { path: { tenantId, agentId, linkId: link.id } } },
        ),
      ),
    onSuccess: (_data, link) => {
      setThreadError(null);
      setConfirmError(null);
      setPendingConfirm(null);
      setStatusNotice(
        t(m.threadLeaveSuccess, {
          thread: asNonEmptyString(link.thread_id) || link.id,
        }),
      );
      return queryClient.invalidateQueries({ queryKey: linksKey });
    },
    onError: (error) => {
      const message = errorText(error);
      setThreadError(message);
      setConfirmError(message);
    },
  });

  function openConfirm(action: PendingDestructiveAction) {
    if (
      action.kind === "delete-binding" &&
      inFlightBindingIdsRef.current.has(action.binding.id)
    ) {
      return;
    }
    setConfirmError(null);
    setStatusNotice(null);
    setPendingConfirm(action);
  }

  const confirmPending =
    (pendingConfirm?.kind === "revoke-asker" && revokeAsker.isPending) ||
    (pendingConfirm?.kind === "delete-binding" && deleteBinding.isPending) ||
    (pendingConfirm?.kind === "leave-thread" && leaveThread.isPending);

  async function handleConfirmDestructiveAction() {
    if (!pendingConfirm || confirmPending || confirmSubmittingRef.current) {
      return;
    }
    if (
      pendingConfirm.kind === "delete-binding" &&
      inFlightBindingIdsRef.current.has(pendingConfirm.binding.id)
    ) {
      return;
    }
    confirmSubmittingRef.current = true;
    const lockedBindingId =
      pendingConfirm.kind === "delete-binding"
        ? pendingConfirm.binding.id
        : null;
    if (lockedBindingId) {
      markBindingBusy(lockedBindingId);
    }
    setConfirmError(null);
    try {
      switch (pendingConfirm.kind) {
        case "revoke-asker":
          await revokeAsker.mutateAsync(pendingConfirm.asker);
          break;
        case "delete-binding":
          await deleteBinding.mutateAsync(pendingConfirm.binding);
          break;
        case "leave-thread":
          await leaveThread.mutateAsync(pendingConfirm.link);
          break;
      }
    } catch {
      // Mutation onError populates the inline and dialog alert state.
    } finally {
      confirmSubmittingRef.current = false;
      if (lockedBindingId) {
        unmarkBindingBusy(lockedBindingId);
      }
    }
  }

  async function handleAllowAskerSubmit(event: FormEvent) {
    event.preventDefault();
    if (allowAskerSubmittingRef.current || allowAsker.isPending) return;
    const workspaceId = askerWorkspace.trim();
    const externalUserId = askerUserId.trim();
    if (!workspaceId) {
      setAskerError(t(m.askerWorkspaceRequired));
      return;
    }
    if (!externalUserId) {
      setAskerError(t(m.askerUserIdRequired));
      return;
    }
    allowAskerSubmittingRef.current = true;
    setAskerError(null);
    try {
      await allowAsker.mutateAsync({
        provider: askerProvider,
        workspace_id: workspaceId,
        external_user_id: externalUserId,
        ...(askerDisplayName.trim()
          ? { display_name: askerDisplayName.trim() }
          : {}),
      });
    } catch {
      // Mutation onError populates askerError.
    } finally {
      allowAskerSubmittingRef.current = false;
    }
  }

  async function handleCreateBindingSubmit(event: FormEvent) {
    event.preventDefault();
    if (createBindingSubmittingRef.current || creatingBinding) return;
    const workspaceId = bindingWorkspaceId.trim();
    if (!workspaceId) {
      setCreateBindingError(t(m.bindingWorkspaceRequired));
      return;
    }
    createBindingSubmittingRef.current = true;
    setCreatingBinding(true);
    setCreateBindingError(null);
    pendingSigningSecretRef.current = bindingSigningSecret.trim() || null;
    try {
      const signingSecret = pendingSigningSecretRef.current;
      pendingSigningSecretRef.current = null;
      await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/agents/{agentId}/external-channels",
          {
            params: { path: { tenantId, agentId } },
            body: {
              provider: bindingProvider,
              workspace_id: workspaceId,
              ...(bindingWorkspaceName.trim()
                ? { workspace_name: bindingWorkspaceName.trim() }
                : {}),
              ...(bindingBotId.trim()
                ? { external_bot_id: bindingBotId.trim() }
                : {}),
              ...(bindingBotHandle.trim()
                ? { external_bot_handle: bindingBotHandle.trim() }
                : {}),
              ...(bindingOwnerUser.trim()
                ? { owner_external_user_id: bindingOwnerUser.trim() }
                : {}),
              ...(signingSecret ? { signing_secret: signingSecret } : {}),
              mirror_owner_replies: bindingMirrorOwner,
              enabled: true,
            },
          },
        ),
      );
      await queryClient.invalidateQueries({ queryKey: bindingsKey });
      if (!mountedRef.current) return;
      setBindingWorkspaceId("");
      setBindingWorkspaceName("");
      setBindingBotId("");
      setBindingBotHandle("");
      setBindingOwnerUser("");
      setBindingSigningSecret("");
      setBindingMirrorOwner(true);
      setCreateBindingError(null);
      setShowAddBinding(false);
    } catch (error) {
      if (mountedRef.current) {
        setCreateBindingError(errorText(error));
      }
    } finally {
      pendingSigningSecretRef.current = null;
      createBindingSubmittingRef.current = false;
      if (mountedRef.current) {
        setCreatingBinding(false);
      }
    }
  }

  const askers = filterValidExternalItems<ExternalAsker>(
    askersQuery.data?.items,
  );
  const activeCount = finiteCountOr(askersQuery.data?.active_count, 0);
  const maxActive = finiteCountOr(askersQuery.data?.max_active, 200);
  const bindings = filterValidExternalItems<ExternalChannelBinding>(
    bindingsQuery.data?.items,
  );
  const links = filterValidExternalItems<ExternalConversationLink>(
    linksQuery.data?.items,
  );

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="@container/ext-channels space-y-4"
      ref={sectionRef}
    >
      <div className="space-y-1 px-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-app-ink">
          <Icon icon={Shield01Icon} size={14} />
          <h3>{t(m.sectionTitle)}</h3>
        </div>
        <p className="text-xs text-app-muted">{t(m.sectionDescription)}</p>
        {statusNotice ? (
          <p
            aria-live="polite"
            className="text-xs text-(--app-status-success-text)"
            role="status"
          >
            {statusNotice}
          </p>
        ) : null}
      </div>

      {/* Who can ask allowlist */}
      <SettingsGroup>
        <SettingsRow>
          <SettingsRowText
            description={t(m.askersCount, {
              active: activeCount,
              max: maxActive,
            })}
            title={t(m.askersTitle)}
          />
          <Button
            aria-expanded={showAddAsker}
            onClick={() => {
              setAskerError(null);
              setShowAddAsker((open) => !open);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={UserAdd01Icon} size={13} />
            {showAddAsker ? t(m.cancelAddAsker) : t(m.addAsker)}
          </Button>
        </SettingsRow>

        {showAddAsker ? (
          <form
            className="space-y-2.5 border-t border-border/60 p-3"
            onSubmit={(event) => void handleAllowAskerSubmit(event)}
          >
            <div className="grid grid-cols-1 gap-2 @min-[340px]/ext-channels:grid-cols-2">
              <div className="space-y-1 text-xs">
                <label
                  className="block font-medium text-app-body"
                  htmlFor={`${formId}-ap`}
                >
                  {t(m.askerProviderLabel)}
                </label>
                <Select
                  aria-label={t(m.askerProviderLabel)}
                  className="h-8 w-full px-2 text-xs"
                  id={`${formId}-ap`}
                  onValueChange={(nextValue) =>
                    setAskerProvider(nextValue as ExternalChannelProvider)
                  }
                  value={askerProvider}
                >
                  {PROVIDERS.map((p) => (
                    <SelectItem key={p} value={p}>
                      {providerLabel(p, t)}
                    </SelectItem>
                  ))}
                </Select>
              </div>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-aw`}>
                <span className="font-medium text-app-body">
                  {t(m.askerWorkspaceLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-aw`}
                  onChange={(e) => setAskerWorkspace(e.target.value)}
                  placeholder={t(m.askerWorkspacePlaceholder)}
                  type="text"
                  value={askerWorkspace}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-au`}>
                <span className="font-medium text-app-body">
                  {t(m.askerUserIdLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-au`}
                  onChange={(e) => setAskerUserId(e.target.value)}
                  placeholder={t(m.askerUserIdPlaceholder)}
                  type="text"
                  value={askerUserId}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-an`}>
                <span className="font-medium text-app-body">
                  {t(m.askerDisplayNameLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-an`}
                  onChange={(e) => setAskerDisplayName(e.target.value)}
                  placeholder={t(m.askerDisplayNamePlaceholder)}
                  type="text"
                  value={askerDisplayName}
                />
              </label>
            </div>
            {askerError ? (
              <p className="text-xs text-destructive" role="alert">
                {askerError}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button
                data-voice-risk="confirm"
                disabled={allowAsker.isPending}
                size="compact"
                tone="primary"
                type="submit"
              >
                {allowAsker.isPending ? t(m.savingAsker) : t(m.saveAsker)}
              </Button>
            </div>
          </form>
        ) : null}

        {!showAddAsker && askerError ? (
          <p
            className="border-t border-border/60 px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            {askerError}
          </p>
        ) : null}

        {askersQuery.isLoading ? (
          <div className="p-3 text-xs text-app-muted" role="status">
            {t(m.askersLoading)}
          </div>
        ) : askersQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 p-3 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.askersLoadError)}</span>
            <Button
              onClick={() => void askersQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : askers.length === 0 ? (
          <div className="p-3 text-xs text-app-muted">{t(m.askersEmpty)}</div>
        ) : (
          askers.map((asker) => (
            <AskerRow
              asker={asker}
              busy={revokeAsker.isPending}
              key={asker.id}
              onRevoke={() => openConfirm({ kind: "revoke-asker", asker })}
            />
          ))
        )}
      </SettingsGroup>

      {/* Connected external channels */}
      <SettingsGroup>
        <SettingsRow>
          <SettingsRowText title={t(m.bindingsTitle)} />
          <Button
            aria-expanded={showAddBinding}
            onClick={() => {
              setShowAddBinding((open) => !open);
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={PlusSignIcon} size={13} />
            {showAddBinding ? t(m.cancelAddBinding) : t(m.addBinding)}
          </Button>
        </SettingsRow>

        {showAddBinding ? (
          <form
            className="space-y-2.5 border-t border-border/60 p-3"
            onSubmit={(event) => void handleCreateBindingSubmit(event)}
          >
            <div className="grid grid-cols-1 gap-2 @min-[340px]/ext-channels:grid-cols-2">
              <div className="space-y-1 text-xs">
                <label
                  className="block font-medium text-app-body"
                  htmlFor={`${formId}-bp`}
                >
                  {t(m.bindingProviderLabel)}
                </label>
                <Select
                  aria-label={t(m.bindingProviderLabel)}
                  className="h-8 w-full px-2 text-xs"
                  id={`${formId}-bp`}
                  onValueChange={(nextValue) =>
                    setBindingProvider(nextValue as ExternalChannelProvider)
                  }
                  value={bindingProvider}
                >
                  {PROVIDERS.map((p) => (
                    <SelectItem key={p} value={p}>
                      {providerLabel(p, t)}
                    </SelectItem>
                  ))}
                </Select>
              </div>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-bw`}>
                <span className="font-medium text-app-body">
                  {t(m.bindingWorkspaceIdLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-bw`}
                  onChange={(e) => setBindingWorkspaceId(e.target.value)}
                  placeholder={t(m.bindingWorkspaceIdPlaceholder)}
                  type="text"
                  value={bindingWorkspaceId}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-bwn`}>
                <span className="font-medium text-app-body">
                  {t(m.bindingWorkspaceNameLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-bwn`}
                  onChange={(e) => setBindingWorkspaceName(e.target.value)}
                  placeholder={t(m.bindingWorkspaceNamePlaceholder)}
                  type="text"
                  value={bindingWorkspaceName}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-bbid`}>
                <span className="font-medium text-app-body">
                  {t(m.bindingBotIdLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-bbid`}
                  onChange={(e) => setBindingBotId(e.target.value)}
                  placeholder={t(m.bindingBotIdPlaceholder)}
                  type="text"
                  value={bindingBotId}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-bh`}>
                <span className="font-medium text-app-body">
                  {t(m.bindingBotHandleLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-bh`}
                  onChange={(e) => setBindingBotHandle(e.target.value)}
                  placeholder={t(m.bindingBotHandlePlaceholder)}
                  type="text"
                  value={bindingBotHandle}
                />
              </label>

              <label className="space-y-1 text-xs" htmlFor={`${formId}-bow`}>
                <span className="font-medium text-app-body">
                  {t(m.bindingOwnerUserLabel)}
                </span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  id={`${formId}-bow`}
                  onChange={(e) => setBindingOwnerUser(e.target.value)}
                  placeholder={t(m.bindingOwnerUserPlaceholder)}
                  type="text"
                  value={bindingOwnerUser}
                />
              </label>
            </div>

            <label className="block space-y-1 text-xs" htmlFor={`${formId}-bs`}>
              <span className="font-medium text-app-body">
                {t(m.bindingSigningSecretLabel)}
              </span>
              <input
                autoComplete="off"
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id={`${formId}-bs`}
                onChange={(e) => setBindingSigningSecret(e.target.value)}
                placeholder={t(m.bindingSigningSecretPlaceholder)}
                type="password"
                value={bindingSigningSecret}
              />
            </label>

            <label
              className="flex items-center gap-2 text-xs text-app-body"
              htmlFor={`${formId}-bm`}
            >
              <input
                checked={bindingMirrorOwner}
                id={`${formId}-bm`}
                onChange={(e) => setBindingMirrorOwner(e.target.checked)}
                type="checkbox"
              />
              <span>{t(m.bindingMirrorOwnerLabel)}</span>
            </label>

            <div className="flex justify-end gap-2">
              <Button
                disabled={creatingBinding}
                size="compact"
                tone="primary"
                type="submit"
              >
                {creatingBinding ? t(m.savingBinding) : t(m.saveBinding)}
              </Button>
            </div>
          </form>
        ) : null}

        {createBindingError ? (
          <p
            className="border-t border-border/60 px-3 py-2 text-xs text-app-danger"
            data-testid="create-binding-error"
            role="alert"
          >
            {createBindingError}
          </p>
        ) : null}

        {bindingsQuery.isLoading ? (
          <div className="p-3 text-xs text-app-muted" role="status">
            {t(m.bindingsLoading)}
          </div>
        ) : bindingsQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 p-3 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.bindingsLoadError)}</span>
            <Button
              onClick={() => void bindingsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : bindings.length === 0 ? (
          <div className="p-3 text-xs text-app-muted">{t(m.bindingsEmpty)}</div>
        ) : (
          bindings.map((binding) => {
            const rowError = bindingErrors.get(binding.id);
            return (
              <div key={binding.id}>
                <BindingRow
                  binding={binding}
                  busy={busyBindingIds.has(binding.id)}
                  onDelete={() =>
                    openConfirm({ kind: "delete-binding", binding })
                  }
                  onToggle={() => void handleToggleBinding(binding)}
                />
                {rowError ? (
                  <p
                    className="border-t border-border/60 px-3 py-1.5 text-xs text-app-danger"
                    data-testid={`binding-error-${binding.id}`}
                    role="alert"
                  >
                    {rowError}
                  </p>
                ) : null}
              </div>
            );
          })
        )}
      </SettingsGroup>

      {/* Linked external threads */}
      <SettingsGroup>
        <SettingsRow>
          <SettingsRowText title={t(m.threadsTitle)} />
        </SettingsRow>
        {threadError ? (
          <p
            className="border-t border-border/60 px-3 py-2 text-xs text-app-danger"
            role="alert"
          >
            {threadError}
          </p>
        ) : null}
        {linksQuery.isLoading ? (
          <div className="p-3 text-xs text-app-muted" role="status">
            {t(m.threadsLoading)}
          </div>
        ) : linksQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 p-3 text-xs text-app-danger"
            role="alert"
          >
            <span>{t(m.threadsLoadError)}</span>
            <Button
              onClick={() => void linksQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : links.length === 0 ? (
          <div className="p-3 text-xs text-app-muted">{t(m.threadsEmpty)}</div>
        ) : (
          links.map((link) => (
            <ThreadLinkRow
              busy={leaveThread.isPending}
              key={link.id}
              link={link}
              onLeave={() => openConfirm({ kind: "leave-thread", link })}
            />
          ))
        )}
      </SettingsGroup>

      {pendingConfirm ? (
        <ConfirmDialog
          confirmLabel={
            pendingConfirm.kind === "revoke-asker"
              ? t(m.revokeAskerConfirmAction)
              : pendingConfirm.kind === "delete-binding"
                ? t(m.bindingRemoveConfirmAction)
                : t(m.threadLeaveConfirmAction)
          }
          description={
            pendingConfirm.kind === "revoke-asker"
              ? t(m.revokeAskerConfirmDescription, {
                  name: askerLabel(pendingConfirm.asker),
                  provider: providerLabel(pendingConfirm.asker.provider, t),
                  workspace: asNonEmptyString(
                    pendingConfirm.asker.workspace_id,
                  ),
                })
              : pendingConfirm.kind === "delete-binding"
                ? t(m.bindingRemoveConfirmDescription, {
                    provider: providerLabel(pendingConfirm.binding.provider, t),
                  })
                : t(m.threadLeaveConfirmDescription, {
                    provider: providerLabel(pendingConfirm.link.provider, t),
                    thread:
                      asNonEmptyString(pendingConfirm.link.thread_id) ||
                      pendingConfirm.link.id,
                  })
          }
          error={confirmError}
          onCancel={() => {
            if (confirmSubmittingRef.current || confirmPending) return;
            setConfirmError(null);
            setPendingConfirm(null);
          }}
          onConfirm={() => void handleConfirmDestructiveAction()}
          pending={confirmPending}
          returnFocusTo={() =>
            sectionRef.current?.querySelector<HTMLElement>(
              "button:not([disabled])",
            ) ?? null
          }
          title={
            pendingConfirm.kind === "revoke-asker"
              ? t(m.revokeAskerConfirmTitle, {
                  name: askerLabel(pendingConfirm.asker),
                })
              : pendingConfirm.kind === "delete-binding"
                ? t(m.bindingRemoveConfirmTitle, {
                    workspace: bindingLabel(pendingConfirm.binding),
                  })
                : t(m.threadLeaveConfirmTitle)
          }
        />
      ) : null}
    </section>
  );
}

function AskerRow({
  asker,
  busy,
  onRevoke,
}: {
  asker: ExternalAsker;
  busy: boolean;
  onRevoke: () => void;
}) {
  const t = useT();
  const externalUserId = asNonEmptyString(asker.external_user_id);
  const workspaceId = asNonEmptyString(asker.workspace_id);
  const label = askerLabel(asker);
  const description = [
    providerLabel(asker.provider, t),
    workspaceId,
    externalUserId,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsRow>
      <SettingsRowText description={description} title={label} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
          {asker.status === "active"
            ? t(m.askerStatusActive)
            : t(m.askerStatusRevoked)}
        </span>
        {asker.status === "active" ? (
          <Button
            aria-label={t(m.revokeAskerLabel, { name: label })}
            data-voice-risk="confirm"
            disabled={busy}
            onClick={onRevoke}
            size="compact"
            tone="ghost"
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
            {t(m.revokeAsker)}
          </Button>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function BindingRow({
  binding,
  busy,
  onToggle,
  onDelete,
}: {
  binding: ExternalChannelBinding;
  busy: boolean;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const workspaceId = asNonEmptyString(binding.workspace_id);
  const workspaceLabel = bindingLabel(binding);
  const relayRouteId = asNonEmptyString(binding.relay_route_id);
  const hasSecret =
    Boolean(binding.credentials) &&
    typeof binding.credentials === "object" &&
    binding.credentials.has_signing_secret === true;
  const details = [
    providerLabel(binding.provider, t),
    workspaceId,
    relayRouteId
      ? t(m.bindingRouteLabel, { routeId: relayRouteId })
      : undefined,
    hasSecret ? t(m.bindingSecretConfigured) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <SettingsRow>
      <SettingsRowText description={details} title={workspaceLabel} />
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          aria-label={
            binding.enabled
              ? t(m.bindingDisableAction, { workspace: workspaceLabel })
              : t(m.bindingEnableAction, { workspace: workspaceLabel })
          }
          disabled={busy}
          onClick={onToggle}
          size="compact"
          tone="secondary"
          type="button"
        >
          {binding.enabled ? t(m.bindingEnabled) : t(m.bindingDisabled)}
        </Button>
        <Button
          aria-label={t(m.bindingRemoveAction, { workspace: workspaceLabel })}
          data-voice-risk="never"
          disabled={busy}
          onClick={onDelete}
          size="compact"
          tone="ghost"
          type="button"
        >
          <Icon icon={Delete02Icon} size={13} />
          {t(m.bindingRemove)}
        </Button>
      </div>
    </SettingsRow>
  );
}

function ThreadLinkRow({
  link,
  busy,
  onLeave,
}: {
  link: ExternalConversationLink;
  busy: boolean;
  onLeave: () => void;
}) {
  const t = useT();
  const channelId = asNonEmptyString(link.channel_id);
  const threadId = asNonEmptyString(link.thread_id);
  const coords =
    [providerLabel(link.provider, t), channelId, threadId]
      .filter(Boolean)
      .join(" · ") || link.id;
  const triggerName =
    asNonEmptyString(link.trigger_display_name) ||
    asNonEmptyString(link.trigger_external_user_id);
  const origin = link.triggered_by_owner
    ? t(m.threadTriggeredByOwner)
    : t(m.threadTriggeredByAsker, { name: triggerName });
  const deepLinkUrl = safeExternalDeepLinkUrl(link.deep_link);

  return (
    <SettingsRow>
      <SettingsRowText description={origin} title={coords} />
      <div className="flex flex-wrap items-center gap-2">
        {link.muted_at ? (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
            {t(m.threadMutedBadge)}
          </span>
        ) : (
          <Button
            aria-label={t(m.threadLeaveAction, { thread: threadId || link.id })}
            data-voice-risk="never"
            disabled={busy}
            onClick={onLeave}
            size="compact"
            tone="ghost"
            type="button"
          >
            {t(m.threadLeave)}
          </Button>
        )}
        {deepLinkUrl ? (
          <a
            className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            href={deepLinkUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            <Icon icon={LinkSquare02Icon} size={12} />
            {t(m.openInLinger)}
          </a>
        ) : null}
      </div>
    </SettingsRow>
  );
}
