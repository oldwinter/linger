import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  RefreshIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  pluginRuntimeStatus,
  splitPluginModelId,
} from "@/features/local-computer/local-plugin";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";
import {
  type PropsWithChildren,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useInRouterContext } from "react-router";

import { resolveLocalRuntimeMessage } from "@/features/local-computer/local-runtime-message";
import { runtimeDiagnosticsLingerxMessages as rdm } from "@/features/local-computer/runtime-diagnostics-lingerx.messages";
import type {
  TeamHubLocalComputer,
  TeamHubRoom,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import {
  ChatComposerNotice,
  ChatNoticeRetryButton,
  ChatSoftBanner,
} from "./chat-notice-bar";
import {
  clearDismissedRuntimeNotice,
  dismissRuntimeNotice,
  readDismissedRuntimeNotice,
  subscribeChatNoticeDismissals,
} from "./chat-notice-dismissal";
import { composerMessages } from "./composer.messages";

const SYNC_RETRY_COOLDOWN_MS = 600;

// Keep the two blocked-plugin labels inline so Room Chat's static closure does
// not pull in the entire plugins management message catalog.
const PLUGIN_MANAGE_MESSAGE: Message<string> = {
  id: "plugins.manage",
  source: "Manage plugins",
};
const PLUGIN_UNAVAILABLE_MESSAGE: Message<string> = {
  id: "plugins.unavailable",
  source:
    "This Agent\u2019s runtime plugin is not ready. Check the plugin or choose another runtime.",
};

function tenantIdFromScope(scopeId: string): string | undefined {
  const separator = scopeId.indexOf(":");
  if (separator <= 0) return undefined;
  const tenantId = scopeId.slice(0, separator).trim();
  return tenantId.length > 0 ? tenantId : undefined;
}

export function projectDirectPeerState(
  room: TeamHubRoom,
  agents: TeamHubTenantAgent[] | undefined,
  availabilitySnapshots: TeamHubTenantAgentAvailabilitySnapshot[] | undefined,
  computers?: readonly TeamHubLocalComputer[],
) {
  const directAgent =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? agents?.find((agent) => agent.actor.id === room.direct_peer?.id)
      : undefined;
  const runtimeStatus = availabilitySnapshots?.find(
    (snapshot) => snapshot.actor_id === directAgent?.actor.id,
  )?.local_runtime_status;
  const runtimeCatalogStale =
    directAgent?.runtime.placement?.type === "local" &&
    runtimeStatus?.status === "ready" &&
    (!runtimeStatus.connection_status ||
      runtimeStatus.connection_status === "connected") &&
    runtimeStatus.error_code === "RUNTIME_CATALOG_STALE";
  const placement = directAgent?.runtime.placement;
  const pluginId =
    placement?.runtime_type === "acp"
      ? splitPluginModelId(directAgent?.runtime.model)?.pluginId
      : undefined;
  const computer = pluginId
    ? computers?.find((c) => c.computer_id === placement?.computer_id)
    : undefined;
  const plugin = computer?.local_plugins?.find((p) => p.id === pluginId);
  // A missing inventory from a legacy or disconnected Computer is inconclusive.
  const blockedPlugin =
    computer?.status === "online" &&
    computer.local_plugins !== undefined &&
    (!plugin || pluginRuntimeStatus(plugin) !== "ready")
      ? `/t/${encodeURIComponent(room.tenant_id)}/settings/plugins?computer=${encodeURIComponent(computer.computer_id)}`
      : undefined;
  const runtimeHealthy =
    directAgent?.runtime.placement?.type === "local" &&
    runtimeStatus?.status === "ready" &&
    (!runtimeStatus.connection_status ||
      runtimeStatus.connection_status === "connected") &&
    !runtimeCatalogStale;

  return {
    scopeId: `${room.tenant_id}:${room.id}`,
    deleted: room.kind === "direct" && room.direct_peer_active === false,
    directoryUnavailable:
      room.kind === "direct" &&
      room.direct_peer?.kind === "agent" &&
      !directAgent &&
      (agents !== undefined || room.direct_peer_active !== true),
    blockedPlugin,
    runtimeHealthy,
    runtimeStatusUnavailable:
      directAgent?.runtime.placement?.type === "local" && !runtimeStatus,
    runtimeIssue: runtimeHealthy ? undefined : runtimeStatus,
  };
}

export const directPeerCanCompose = (
  state: ReturnType<typeof projectDirectPeerState>,
): boolean => !state.deleted && !state.directoryUnavailable;

function runtimeNoticeSignature(
  state: ReturnType<typeof projectDirectPeerState>,
): string | undefined {
  if (state.runtimeStatusUnavailable) return "status_unavailable";
  const status = state.runtimeIssue;
  if (!status) return undefined;
  return [
    status.computer_id,
    status.runtime_type,
    status.status,
    status.connection_status ?? "",
    status.error_code ?? "",
    status.message?.trim() ?? "",
  ].join(":");
}

function DirectPeerAvailability({
  children,
  onRetry,
  state,
}: PropsWithChildren<{
  onRetry: () => unknown;
  state: ReturnType<typeof projectDirectPeerState>;
}>) {
  const t = useT();
  const signature = runtimeNoticeSignature(state);
  const dismissedSignature = useSyncExternalStore(
    subscribeChatNoticeDismissals,
    () => readDismissedRuntimeNotice(state.scopeId),
    () => undefined,
  );
  const tenantId = tenantIdFromScope(state.scopeId);

  // Clear persisted dismissal once the local runtime is confirmed healthy so a
  // later outage or auth drop surfaces again.
  useEffect(() => {
    if (state.runtimeHealthy) {
      clearDismissedRuntimeNotice(state.scopeId);
    }
  }, [state.runtimeHealthy, state.scopeId]);

  if (state.deleted) return null;
  if (state.directoryUnavailable) {
    return <AgentDirectoryUnavailableNotice onRetry={() => void onRetry()} />;
  }
  const dismissed = Boolean(signature && dismissedSignature === signature);
  return (
    <>
      {state.blockedPlugin ? (
        <ChatComposerNotice
          role="status"
          tone="neutral"
          action={
            <Link className="shrink-0 underline" to={state.blockedPlugin}>
              {t(PLUGIN_MANAGE_MESSAGE)}
            </Link>
          }
        >
          {t(PLUGIN_UNAVAILABLE_MESSAGE)}
        </ChatComposerNotice>
      ) : !dismissed && state.runtimeStatusUnavailable ? (
        <ChatComposerNotice
          onDismiss={
            signature
              ? () => dismissRuntimeNotice(state.scopeId, signature)
              : undefined
          }
          role="status"
          tone="neutral"
        >
          {t(composerMessages.localAgentStatusUnavailable)}
        </ChatComposerNotice>
      ) : !dismissed && state.runtimeIssue ? (
        <LocalRuntimeAttentionNotice
          key={`${state.scopeId}:${signature ?? ""}`}
          onDismiss={
            signature
              ? () => dismissRuntimeNotice(state.scopeId, signature)
              : undefined
          }
          onRetry={onRetry}
          status={state.runtimeIssue}
          tenantId={tenantId}
        />
      ) : null}
      {children}
    </>
  );
}

export function RoomComposerDock({
  children,
  onRetry,
  outboxError,
  state,
}: PropsWithChildren<{
  onRetry: () => unknown;
  outboxError?: string;
  state: ReturnType<typeof projectDirectPeerState>;
}>) {
  const [dismissedOutboxError, setDismissedOutboxError] = useState<
    string | undefined
  >();
  if (!outboxError && dismissedOutboxError !== undefined) {
    setDismissedOutboxError(undefined);
  }
  return (
    <div className="room-composer-dock shrink-0 px-3">
      {outboxError && dismissedOutboxError !== outboxError ? (
        <ChatComposerNotice
          onDismiss={() => setDismissedOutboxError(outboxError)}
          role="alert"
          tone="danger"
        >
          {outboxError}
        </ChatComposerNotice>
      ) : null}
      <DirectPeerAvailability onRetry={onRetry} state={state}>
        {children}
      </DirectPeerAvailability>
    </div>
  );
}

function AgentDirectoryUnavailableNotice({ onRetry }: { onRetry: () => void }) {
  const t = useT();
  return (
    <div className="py-2">
      <ChatSoftBanner
        action={<ChatNoticeRetryButton onClick={onRetry} />}
        role="alert"
        tone="danger"
      >
        {t(composerMessages.agentStatusUnavailable)}
      </ChatSoftBanner>
    </div>
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function LocalRuntimeAttentionNotice({
  onDismiss,
  onRetry,
  status,
  tenantId,
}: {
  onDismiss?: () => void;
  onRetry?: () => unknown;
  status: NonNullable<
    TeamHubTenantAgentAvailabilitySnapshot["local_runtime_status"]
  >;
  tenantId?: string;
}) {
  const { language, t } = useTranslation();
  const inRouter = useInRouterContext();
  const detailPanelId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const mountedRef = useRef(true);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current !== undefined) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = undefined;
      }
    };
  }, []);

  const handleRetry = useCallback(() => {
    if (!onRetry || retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);

    const finish = () => {
      retryingRef.current = false;
      if (mountedRef.current) {
        setRetrying(false);
      }
    };

    try {
      const result = onRetry();
      if (isPromiseLike(result)) {
        void Promise.resolve(result).then(finish, finish);
        return;
      }
    } catch {
      finish();
      return;
    }

    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = undefined;
      finish();
    }, SYNC_RETRY_COOLDOWN_MS);
  }, [onRetry]);

  const reconnecting = status.connection_status === "reconnecting";
  const unknown =
    status.status === "unknown" || status.connection_status === "unknown";
  const isCatalogStale =
    status.status === "ready" && status.error_code === "RUNTIME_CATALOG_STALE";
  const transient =
    !isCatalogStale &&
    (reconnecting || unknown) &&
    (status.status === "ready" || status.status === "unknown");
  const resolved = transient
    ? undefined
    : resolveLocalRuntimeMessage(
        status,
        status.runtime_type,
        status.display_name,
        t,
      );
  const reason = transient
    ? t(
        reconnecting
          ? composerMessages.reconnectingLocalComputer
          : composerMessages.checkingLocalComputer,
        { computer: status.display_name },
      )
    : (resolved?.text ?? t(composerMessages.checkLocalRuntime));
  const rawDiagnostic =
    resolved?.kind === "catalog_diagnostic" ||
    resolved?.kind === "empty_model_catalog"
      ? resolved.rawDiagnostic
      : undefined;
  const observedAtTitle = status.observed_at
    ? t(composerMessages.lastConfirmedAt, {
        time: formatDateTime(
          status.observed_at,
          undefined,
          formatLocale(language),
        ),
      })
    : undefined;
  const noticeTitle =
    observedAtTitle ??
    (resolved?.kind === "catalog_diagnostic" ||
    resolved?.kind === "empty_model_catalog" ||
    resolved?.kind === "coded"
      ? reason
      : status.message);

  const settingsHref =
    tenantId && status.computer_id
      ? `/t/${encodeURIComponent(tenantId)}/settings/models?computer=${encodeURIComponent(status.computer_id)}`
      : tenantId
        ? `/t/${encodeURIComponent(tenantId)}/settings/models`
        : undefined;

  const actionButtonClass =
    "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 motion-reduce:transition-none";

  const showActionRow =
    !transient &&
    (Boolean(onRetry) || Boolean(settingsHref) || Boolean(rawDiagnostic));

  const actionControls = showActionRow ? (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1"
      data-runtime-stale={isCatalogStale ? "true" : undefined}
    >
      {onRetry ? (
        <button
          aria-busy={retrying || undefined}
          aria-label={t(rdm.retryDiagnosticAria)}
          className={actionButtonClass}
          data-testid="runtime-diagnostic-retry-button"
          disabled={retrying}
          onClick={handleRetry}
          title={t(rdm.retryDiagnosticAria)}
          type="button"
        >
          <Icon
            className={cn(
              retrying && "animate-spin motion-reduce:animate-none",
            )}
            icon={RefreshIcon}
            size={12}
          />
          <span>{t(retrying ? rdm.retryingAction : rdm.retryAction)}</span>
        </button>
      ) : null}
      {settingsHref ? (
        inRouter ? (
          <Link
            aria-label={t(rdm.openModelSettingsAria)}
            className={actionButtonClass}
            data-testid="runtime-diagnostic-settings-link"
            title={t(rdm.openModelSettingsAria)}
            to={settingsHref}
          >
            <Icon icon={Settings01Icon} size={12} />
            <span>{t(rdm.settingsAction)}</span>
          </Link>
        ) : (
          <a
            aria-label={t(rdm.openModelSettingsAria)}
            className={actionButtonClass}
            data-testid="runtime-diagnostic-settings-link"
            href={settingsHref}
            title={t(rdm.openModelSettingsAria)}
          >
            <Icon icon={Settings01Icon} size={12} />
            <span>{t(rdm.settingsAction)}</span>
          </a>
        )
      ) : null}
      {rawDiagnostic ? (
        <button
          aria-controls={detailsOpen ? detailPanelId : undefined}
          aria-expanded={detailsOpen}
          aria-label={t(
            detailsOpen
              ? rdm.hideDiagnosticDetailsAria
              : rdm.showDiagnosticDetailsAria,
          )}
          className={actionButtonClass}
          data-testid="runtime-diagnostic-details-toggle"
          data-voice-close={detailsOpen || undefined}
          onClick={() => setDetailsOpen((open) => !open)}
          title={t(
            detailsOpen
              ? rdm.hideDiagnosticDetailsAria
              : rdm.showDiagnosticDetailsAria,
          )}
          type="button"
        >
          <Icon
            icon={detailsOpen ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
          />
          <span>
            {t(
              detailsOpen
                ? rdm.hideDiagnosticDetails
                : rdm.showDiagnosticDetails,
            )}
          </span>
        </button>
      ) : null}
    </div>
  ) : null;

  return (
    <ChatComposerNotice
      ariaLabel={reason}
      details={
        detailsOpen && rawDiagnostic ? (
          <div
            className="rounded-md border border-border/75 bg-card/85 px-2.5 py-2 max-h-36 overflow-y-auto select-text"
            data-testid="runtime-diagnostic-details-panel"
            id={detailPanelId}
          >
            <p className="text-[10px] font-medium text-muted-foreground">
              {t(rdm.diagnosticDetailsHeading)}
            </p>
            <p className="mt-1 font-mono text-[11px] leading-5 text-muted-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
              {rawDiagnostic}
            </p>
          </div>
        ) : undefined
      }
      onDismiss={transient ? undefined : onDismiss}
      pulse={transient}
      role="status"
      title={noticeTitle}
      tone={transient ? "neutral" : "warning"}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span
          className={cn(
            "min-w-0 flex-1 basis-48",
            transient ? "text-app-muted" : "font-medium text-app-ink",
          )}
        >
          {reason}
        </span>
        {actionControls}
      </div>
    </ChatComposerNotice>
  );
}
