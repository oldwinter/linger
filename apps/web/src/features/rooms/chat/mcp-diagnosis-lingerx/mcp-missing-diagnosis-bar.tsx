import {
  ArrowDown01Icon,
  Cancel01Icon,
  RefreshIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { runtimeStatusMessages } from "@/features/rooms/runtime-status/runtime-status.messages";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { teamHubErrorMessages } from "@/features/teamhub/teamhub-error.messages";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { mcpDiagnosisMessages as m } from "./mcp-diagnosis.messages";
import {
  createRoomMcpDiagnosisSelector,
  resolveSafeMcpSettingsRoute,
  type ActiveRoomMcpDiagnosis,
  type McpFailureReason,
} from "./mcp-diagnosis-state";

const reasonMessages: Record<McpFailureReason, Message<string>> = {
  credentials_missing: m.reasonCredentialsMissing,
  policy_blocked: m.reasonPolicyBlocked,
  start_failed: m.reasonStartFailed,
  timeout: m.reasonTimeout,
};

function formatReasonLabel(t: Translate, reason: McpFailureReason): string {
  return t(reasonMessages[reason] ?? m.reasonStartFailed);
}

const SAFE_TEAMHUB_ERROR_MESSAGES: Readonly<Record<string, Message<string>>> = {
  FORBIDDEN: teamHubErrorMessages.refused,
  HTTP_401: teamHubErrorMessages.refused,
  HTTP_403: teamHubErrorMessages.refused,
  HTTP_429: teamHubErrorMessages.rateLimited,
  INTERNAL_ERROR: teamHubErrorMessages.internal,
  LOCAL_COMPUTER_OFFLINE: teamHubErrorMessages.computerOffline,
  RATE_LIMITED: teamHubErrorMessages.rateLimited,
  SERVICE_UNAVAILABLE: teamHubErrorMessages.unavailable,
  UNAUTHENTICATED: teamHubErrorMessages.unauthenticated,
  UNAVAILABLE: teamHubErrorMessages.unavailable,
};

function resolveUserSafeRetryError(error: unknown, t: Translate): string {
  if (error instanceof TeamHubTransportError) {
    return t(teamHubErrorMessages.unreachable);
  }
  if (error instanceof TeamHubError) {
    const code = typeof error.code === "string" ? error.code : "";
    const mapped = Object.hasOwn(SAFE_TEAMHUB_ERROR_MESSAGES, code)
      ? SAFE_TEAMHUB_ERROR_MESSAGES[code]
      : undefined;
    if (mapped) {
      return t(mapped);
    }
    if (typeof error.status === "number") {
      if (error.status === 401 || error.status === 403) {
        return t(teamHubErrorMessages.refused);
      }
      if (error.status === 429) {
        return t(teamHubErrorMessages.rateLimited);
      }
      if (error.status >= 500) {
        return t(teamHubErrorMessages.unavailable);
      }
    }
  }
  return t(runtimeStatusMessages.resendFailed);
}

export interface McpMissingDiagnosisHostProps {
  readonly redeliverRoomRun?: (runId: string) => Promise<unknown> | void;
  readonly roomId?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly tenantId: string;
}

/**
 * Lazy-loadable room host that projects active MCP diagnosis state off the
 * static Room Chat bundle and renders 0px when all bound servers are healthy.
 * Owns per-run in-flight retry locks and generation-scoped retry error feedback
 * across transient diagnosis disappearances while preserving `#2970` caching.
 */
export function McpMissingDiagnosisHost({
  redeliverRoomRun,
  roomId,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  tenantId,
}: McpMissingDiagnosisHostProps) {
  const t = useT();
  const [selector] = useState(() => createRoomMcpDiagnosisSelector());
  useEffect(() => selector.mount(), [selector]);

  const diagnosis = useMemo(
    () =>
      selector.select({
        roomId,
        runStatuses,
        runtimePresentationEventsByRunStatusId,
      }),
    [roomId, runStatuses, runtimePresentationEventsByRunStatusId, selector],
  );

  const effectiveRoomKey = roomId ?? runStatuses[0]?.room_id ?? "";
  const currentSignature = diagnosis?.signature ?? null;

  const [sessionState, setSessionState] = useState<{
    readonly appearanceEpoch: number;
    readonly lastNonNullSignature: string | null;
    readonly nonNullEpoch: number;
    readonly roomKey: string;
    readonly signature: string | null;
  }>(() => ({
    appearanceEpoch: 0,
    lastNonNullSignature: currentSignature,
    nonNullEpoch: 0,
    roomKey: effectiveRoomKey,
    signature: currentSignature,
  }));

  const roomChanged = sessionState.roomKey !== effectiveRoomKey;
  const signatureChanged = sessionState.signature !== currentSignature;
  const nextAppearanceEpoch =
    roomChanged || signatureChanged
      ? sessionState.appearanceEpoch + 1
      : sessionState.appearanceEpoch;
  const switchedNonNullDiagnosis =
    roomChanged ||
    (currentSignature !== null &&
      sessionState.lastNonNullSignature !== null &&
      sessionState.lastNonNullSignature !== currentSignature);
  const nextNonNullEpoch = switchedNonNullDiagnosis
    ? sessionState.nonNullEpoch + 1
    : sessionState.nonNullEpoch;
  const nextLastNonNullSignature = roomChanged
    ? currentSignature
    : (currentSignature ?? sessionState.lastNonNullSignature);

  if (
    roomChanged ||
    signatureChanged ||
    nextLastNonNullSignature !== sessionState.lastNonNullSignature
  ) {
    setSessionState({
      appearanceEpoch: nextAppearanceEpoch,
      lastNonNullSignature: nextLastNonNullSignature,
      nonNullEpoch: nextNonNullEpoch,
      roomKey: effectiveRoomKey,
      signature: currentSignature,
    });
  }

  const [retryingLockKeys, setRetryingLockKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [retryErrorState, setRetryErrorState] = useState<{
    readonly appearanceEpoch: number;
    readonly message: string;
    readonly roomKey: string;
    readonly signature: string;
  } | null>(null);

  const retryingLockKeysRef = useRef<Set<string>>(new Set());
  const activeRoomKeyRef = useRef(effectiveRoomKey);
  const activeSignatureRef = useRef<string | null>(currentSignature);
  const activeAppearanceEpochRef = useRef(nextAppearanceEpoch);
  const activeNonNullEpochRef = useRef(nextNonNullEpoch);
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    activeRoomKeyRef.current = effectiveRoomKey;
    activeSignatureRef.current = currentSignature;
    activeAppearanceEpochRef.current = nextAppearanceEpoch;
    activeNonNullEpochRef.current = nextNonNullEpoch;
  }, [
    currentSignature,
    effectiveRoomKey,
    nextAppearanceEpoch,
    nextNonNullEpoch,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    const retryingSet = retryingLockKeysRef.current;
    return () => {
      mountedRef.current = false;
      retryingSet.clear();
    };
  }, []);

  if (!diagnosis) return null;

  const retryRunId = diagnosis.retryRunId;
  const retryLockKey = retryRunId
    ? `${effectiveRoomKey}::${retryRunId}`
    : `${effectiveRoomKey}::${diagnosis.retryRunStatusId ?? diagnosis.signature}`;
  const isRetrying = retryingLockKeys.has(retryLockKey);
  const activeRetryError =
    retryErrorState !== null &&
    retryErrorState.roomKey === effectiveRoomKey &&
    retryErrorState.signature === diagnosis.signature &&
    retryErrorState.appearanceEpoch === nextAppearanceEpoch
      ? retryErrorState.message
      : null;

  async function handleHostRetry() {
    if (!diagnosis || !redeliverRoomRun || !retryRunId) return;
    if (retryingLockKeysRef.current.has(retryLockKey)) return;

    const targetLockKey = retryLockKey;
    const targetRoomKey = effectiveRoomKey;
    const targetSignature = diagnosis.signature;
    const targetNonNullEpoch = activeNonNullEpochRef.current;

    retryingLockKeysRef.current.add(targetLockKey);
    setRetryingLockKeys((current) => {
      const next = new Set(current);
      next.add(targetLockKey);
      return next;
    });
    setRetryErrorState((current) =>
      current?.roomKey === targetRoomKey &&
      current.signature === targetSignature
        ? null
        : current,
    );

    try {
      await redeliverRoomRun(retryRunId);
    } catch (error) {
      if (
        mountedRef.current &&
        activeRoomKeyRef.current === targetRoomKey &&
        activeSignatureRef.current === targetSignature &&
        activeNonNullEpochRef.current === targetNonNullEpoch
      ) {
        setRetryErrorState({
          appearanceEpoch: activeAppearanceEpochRef.current,
          message: resolveUserSafeRetryError(error, t),
          roomKey: targetRoomKey,
          signature: targetSignature,
        });
      }
    } finally {
      retryingLockKeysRef.current.delete(targetLockKey);
      setRetryingLockKeys((current) => {
        if (!current.has(targetLockKey)) return current;
        const next = new Set(current);
        next.delete(targetLockKey);
        return next;
      });
    }
  }

  return (
    <McpMissingDiagnosisBar
      diagnosis={diagnosis}
      key={effectiveRoomKey}
      managedRetryError={activeRetryError}
      managedRetrying={isRetrying}
      onClearManagedRetryError={() => setRetryErrorState(null)}
      onRetry={
        diagnosis.retryable && retryRunId && redeliverRoomRun
          ? handleHostRetry
          : undefined
      }
      tenantId={tenantId}
    />
  );
}

export interface McpMissingDiagnosisBarProps {
  readonly diagnosis: ActiveRoomMcpDiagnosis | null;
  readonly managedRetryError?: string | null;
  readonly managedRetrying?: boolean;
  readonly onClearManagedRetryError?: () => void;
  readonly onRetry?: () => Promise<void> | void;
  readonly tenantId: string;
}

/**
 * Restrained human-friendly in-chat diagnosis bar shown ONLY when one or more
 * bound MCP servers fail to start, time out, lack credentials, or are blocked
 * by policy. Renders 0 pixels and 0 DOM nodes when all servers are healthy.
 */
export function McpMissingDiagnosisBar({
  diagnosis,
  managedRetryError,
  managedRetrying,
  onClearManagedRetryError,
  onRetry,
  tenantId,
}: McpMissingDiagnosisBarProps) {
  const t = useT();
  const isRetryManagedExternally = managedRetrying !== undefined;
  const [dismissedSignature, setDismissedSignature] = useState<
    string | undefined
  >();
  const [expanded, setExpanded] = useState(false);

  const currentSignature = diagnosis?.signature ?? null;
  const [diagnosisSession, setDiagnosisSession] = useState<{
    readonly epoch: number;
    readonly signature: string | null;
  }>(() => ({ epoch: 0, signature: currentSignature }));
  const activeEpoch =
    diagnosisSession.signature === currentSignature
      ? diagnosisSession.epoch
      : diagnosisSession.epoch + 1;
  if (diagnosisSession.signature !== currentSignature) {
    setDiagnosisSession({ epoch: activeEpoch, signature: currentSignature });
  }

  const [retryingKeys, setRetryingKeys] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [retryErrorState, setRetryErrorState] = useState<{
    readonly epoch: number;
    readonly message: string;
    readonly signature: string;
  } | null>(null);

  const retryingKeysRef = useRef<Set<string>>(new Set());
  const activeEpochRef = useRef(activeEpoch);
  const activeSignatureRef = useRef<string | null>(currentSignature);
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    activeEpochRef.current = activeEpoch;
    activeSignatureRef.current = currentSignature;
  }, [activeEpoch, currentSignature]);

  useEffect(() => {
    mountedRef.current = true;
    const retryingSet = retryingKeysRef.current;
    return () => {
      mountedRef.current = false;
      retryingSet.clear();
    };
  }, []);

  if (!diagnosis || diagnosis.servers.length === 0) {
    return null;
  }
  if (dismissedSignature === diagnosis.signature) {
    return null;
  }

  const retryLockKey =
    diagnosis.retryRunId ?? diagnosis.retryRunStatusId ?? diagnosis.signature;
  const retrying = isRetryManagedExternally
    ? managedRetrying
    : retryingKeys.has(retryLockKey);
  const retryError = isRetryManagedExternally
    ? (managedRetryError ?? null)
    : retryErrorState !== null &&
        retryErrorState.signature === diagnosis.signature &&
        retryErrorState.epoch === activeEpoch
      ? retryErrorState.message
      : null;

  const itemSeparator = t(m.itemSeparator);
  const inlineDetails = diagnosis.servers
    .map((server) =>
      t(m.itemFormat, {
        name: server.display_name,
        reason: formatReasonLabel(t, server.reason),
      }),
    )
    .join(itemSeparator);

  const summaryText = t(m.summary, {
    count: diagnosis.servers.length,
    details: inlineDetails,
  });

  const hasExpandedDetails = diagnosis.servers.some((server) =>
    Boolean(server.detail?.trim()),
  );
  const hasDangerReason = diagnosis.servers.some(
    (server) =>
      server.reason === "start_failed" || server.reason === "policy_blocked",
  );
  const settingsTo = resolveSafeMcpSettingsRoute(
    tenantId,
    diagnosis.settingsRoute,
  );
  const showRetry = Boolean(diagnosis.retryable && onRetry);

  async function handleRetry() {
    if (!diagnosis || !onRetry) {
      return;
    }
    if (isRetryManagedExternally) {
      await onRetry();
      return;
    }
    if (retryingKeysRef.current.has(retryLockKey)) {
      return;
    }
    const targetLockKey = retryLockKey;
    const targetSignature = diagnosis.signature;
    const targetEpoch = activeEpochRef.current;

    retryingKeysRef.current.add(targetLockKey);
    setRetryingKeys((current) => {
      const next = new Set(current);
      next.add(targetLockKey);
      return next;
    });
    setRetryErrorState((current) =>
      current?.signature === targetSignature && current.epoch === targetEpoch
        ? null
        : current,
    );

    try {
      await onRetry();
    } catch (error) {
      if (
        mountedRef.current &&
        activeSignatureRef.current === targetSignature &&
        activeEpochRef.current === targetEpoch
      ) {
        setRetryErrorState({
          epoch: targetEpoch,
          message: resolveUserSafeRetryError(error, t),
          signature: targetSignature,
        });
      }
    } finally {
      retryingKeysRef.current.delete(targetLockKey);
      if (mountedRef.current) {
        setRetryingKeys((current) => {
          if (!current.has(targetLockKey)) return current;
          const next = new Set(current);
          next.delete(targetLockKey);
          return next;
        });
      }
    }
  }

  return (
    <div
      aria-label={t(m.regionLabel)}
      className="room-notice-enter shrink-0 px-3 pb-1.5 sm:px-4"
      data-testid="mcp-missing-diagnosis-bar"
      role="status"
    >
      <div className="room-readable mx-auto w-full rounded-xl border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-app-ink shadow-2xs">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-x-2.5">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span
              aria-hidden="true"
              className={cn(
                "mt-[7px] size-1.5 shrink-0 rounded-full",
                hasDangerReason ? "bg-app-danger" : "bg-app-warning",
              )}
            />
            <p className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
              {summaryText}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
            {hasExpandedDetails ? (
              <Button
                aria-expanded={expanded}
                className="h-7 gap-1 px-2 text-xs text-app-muted hover:text-app-ink"
                data-voice-close={expanded ? "" : undefined}
                onClick={() => setExpanded((value) => !value)}
                size="compact"
                tone="ghost"
                type="button"
              >
                <span>{t(expanded ? m.hideDetails : m.showDetails)}</span>
                <Icon
                  className={cn(
                    "transition-transform duration-150 motion-reduce:transition-none",
                    expanded && "rotate-180",
                  )}
                  icon={ArrowDown01Icon}
                  size={12}
                />
              </Button>
            ) : null}

            {showRetry ? (
              <Button
                className="h-7 gap-1 px-2.5 text-xs"
                data-testid="mcp-diagnosis-retry"
                data-voice-risk="never"
                disabled={retrying}
                onClick={() => void handleRetry()}
                size="compact"
                tone="secondary"
                type="button"
              >
                <Icon
                  className={cn(retrying && "motion-safe:animate-spin")}
                  icon={RefreshIcon}
                  size={13}
                />
                <span>{t(retrying ? m.retrying : m.retry)}</span>
              </Button>
            ) : null}

            <Link
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
              data-testid="mcp-diagnosis-settings-link"
              to={settingsTo}
            >
              <Icon icon={Settings01Icon} size={13} />
              <span>{t(m.checkSettings)}</span>
            </Link>

            <Button
              aria-label={t(m.dismiss)}
              className="size-7 shrink-0 text-app-subtle hover:text-app-ink"
              data-testid="mcp-diagnosis-dismiss"
              data-voice-close=""
              onClick={() => {
                setRetryErrorState(null);
                onClearManagedRetryError?.();
                setDismissedSignature(diagnosis.signature);
              }}
              size="compactIcon"
              title={t(m.dismiss)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        </div>

        {retryError ? (
          <p
            className="mt-1.5 border-t border-app-border pt-1.5 text-[11.5px] leading-4 text-app-danger [overflow-wrap:anywhere]"
            data-testid="mcp-diagnosis-retry-error"
            role="alert"
          >
            {retryError}
          </p>
        ) : null}

        {expanded && hasExpandedDetails ? (
          <ul
            className="mt-2 space-y-1 border-t border-app-border pt-2 text-[11.5px] leading-4 text-app-muted"
            data-testid="mcp-diagnosis-details"
          >
            {diagnosis.servers.map((server) => (
              <li
                className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 [overflow-wrap:anywhere]"
                key={server.server_id}
              >
                <span className="font-medium text-app-ink">
                  {server.display_name}
                </span>
                <span>{formatReasonLabel(t, server.reason)}</span>
                {server.detail ? (
                  <span className="min-w-0 text-app-subtle">
                    · {server.detail}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
