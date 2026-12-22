import { ArrowDown01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";
import {
  type PropsWithChildren,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";

import { resolveLocalRuntimeMessage } from "@/features/local-computer/local-runtime-message";
import { matchEmptyCatalogDiagnostic } from "@/features/local-computer/runtime-diagnostics-lingerx";
import { runtimeDiagnosticsLingerxMessages as rdm } from "@/features/local-computer/runtime-diagnostics-lingerx.messages";
import type {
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

export function projectDirectPeerState(
  room: TeamHubRoom,
  agents: TeamHubTenantAgent[] | undefined,
  availabilitySnapshots: TeamHubTenantAgentAvailabilitySnapshot[] | undefined,
) {
  const directAgent =
    room.kind === "direct" && room.direct_peer?.kind === "agent"
      ? agents?.find((agent) => agent.actor.id === room.direct_peer?.id)
      : undefined;
  const runtimeStatus = availabilitySnapshots?.find(
    (snapshot) => snapshot.actor_id === directAgent?.actor.id,
  )?.local_runtime_status;
  const runtimeHealthy =
    directAgent?.runtime.placement?.type === "local" &&
    runtimeStatus?.status === "ready" &&
    (!runtimeStatus.connection_status ||
      runtimeStatus.connection_status === "connected");

  return {
    scopeId: `${room.tenant_id}:${room.id}`,
    deleted: room.kind === "direct" && room.direct_peer_active === false,
    directoryUnavailable:
      room.kind === "direct" &&
      room.direct_peer?.kind === "agent" &&
      !directAgent &&
      (agents !== undefined || room.direct_peer_active !== true),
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
  const diagnosticKind = matchEmptyCatalogDiagnostic({
    errorCode: status.error_code,
    message: status.message,
    runtimeType: status.runtime_type,
  }).kind;
  return [
    status.computer_id,
    status.runtime_type,
    status.status,
    status.connection_status ?? "",
    status.error_code ?? "",
    diagnosticKind === "empty_model_catalog" ? diagnosticKind : "",
  ].join(":");
}

function DirectPeerAvailability({
  children,
  onRetry,
  state,
}: PropsWithChildren<{
  onRetry: () => void;
  state: ReturnType<typeof projectDirectPeerState>;
}>) {
  const t = useT();
  const signature = runtimeNoticeSignature(state);
  const dismissedSignature = useSyncExternalStore(
    subscribeChatNoticeDismissals,
    () => readDismissedRuntimeNotice(state.scopeId),
    () => undefined,
  );

  // Clear persisted dismissal once the local runtime is confirmed healthy so a
  // later outage or auth drop surfaces again.
  useEffect(() => {
    if (state.runtimeHealthy) {
      clearDismissedRuntimeNotice(state.scopeId);
    }
  }, [state.runtimeHealthy, state.scopeId]);

  if (state.deleted) return null;
  if (state.directoryUnavailable) {
    return <AgentDirectoryUnavailableNotice onRetry={onRetry} />;
  }
  const dismissed = Boolean(signature && dismissedSignature === signature);
  return (
    <>
      {!dismissed && state.runtimeStatusUnavailable ? (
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
          onDismiss={
            signature
              ? () => dismissRuntimeNotice(state.scopeId, signature)
              : undefined
          }
          status={state.runtimeIssue}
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
  onRetry: () => void;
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

function LocalRuntimeAttentionNotice({
  onDismiss,
  status,
}: {
  onDismiss?: () => void;
  status: NonNullable<
    TeamHubTenantAgentAvailabilitySnapshot["local_runtime_status"]
  >;
}) {
  const { language, t } = useTranslation();
  const detailPanelId = useId();
  const [expandedDiagnostic, setExpandedDiagnostic] = useState<string | null>(
    null,
  );
  const reconnecting = status.connection_status === "reconnecting";
  const unknown =
    status.status === "unknown" || status.connection_status === "unknown";
  const transient =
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
    resolved?.kind === "empty_model_catalog"
      ? resolved.rawDiagnostic
      : undefined;
  const detailsOpen = Boolean(
    rawDiagnostic && expandedDiagnostic === rawDiagnostic,
  );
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
    (resolved?.kind === "empty_model_catalog" || resolved?.kind === "coded"
      ? reason
      : status.message);

  return (
    <ChatComposerNotice
      action={
        rawDiagnostic ? (
          <button
            aria-controls={detailPanelId}
            aria-expanded={detailsOpen}
            aria-label={t(
              detailsOpen
                ? rdm.hideDiagnosticDetailsAria
                : rdm.showDiagnosticDetailsAria,
            )}
            className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-app-subtle transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-testid="runtime-diagnostic-details-toggle"
            data-voice-close={detailsOpen || undefined}
            onClick={() =>
              setExpandedDiagnostic((current) =>
                current === rawDiagnostic ? null : rawDiagnostic,
              )
            }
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
        ) : undefined
      }
      ariaLabel={reason}
      details={
        detailsOpen && rawDiagnostic ? (
          <div
            className="rounded-md border border-border/75 bg-card/85 px-2.5 py-1.5"
            data-testid="runtime-diagnostic-details-panel"
            id={detailPanelId}
          >
            <p className="text-[10px] font-medium text-muted-foreground">
              {t(rdm.diagnosticDetailsHeading)}
            </p>
            <p className="mt-0.5 font-mono text-[11px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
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
      <span
        className={transient ? "text-app-muted" : "font-medium text-app-ink"}
      >
        {reason}
      </span>
    </ChatComposerNotice>
  );
}
