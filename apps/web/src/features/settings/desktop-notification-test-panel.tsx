import { type RefObject, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { clearDesktopNotificationPause } from "@/features/rooms/desktop-notification-pause";
import { globalPinnedAndNotifTestMessages as tm } from "@/features/rooms/sidebar-organization/global-pinned-and-notif-test.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  desktopNotificationPermission,
  type DesktopNotificationPermission,
} from "./desktop-notification-permission";
import {
  resolveDesktopNotificationTestPlatform,
  sendTestDesktopNotification,
  type DesktopNotificationTestPlatform,
  type DesktopNotificationTestResult,
} from "./desktop-notification-test";

const TEST_NOTIFICATION_COOLDOWN_MS = 1_000;

const deniedGuidanceCopy: Record<
  DesktopNotificationTestPlatform,
  Message<string>
> = {
  darwin: tm.testResultDeniedDarwin,
  linux: tm.testResultDeniedLinux,
  web: tm.testResultDeniedWeb,
  win32: tm.testResultDeniedWin32,
};

interface ScopedTestState {
  readonly accountId: string | undefined;
  readonly cooldown: boolean;
  readonly recheckGranted: boolean;
  readonly result: DesktopNotificationTestResult | null;
  readonly testing: boolean;
}

export interface DesktopNotificationTestController {
  readonly clearDismissedPromptNotice: () => void;
  readonly cooldown: boolean;
  readonly handleRecheckPermission: () => void;
  readonly handleResumeFromDiagnostic: () => void;
  readonly isInFlight: () => boolean;
  readonly mountedRef: RefObject<boolean>;
  readonly recheckGranted: boolean;
  readonly result: DesktopNotificationTestResult | null;
  readonly sendTest: (options?: { bypassCooldown?: boolean }) => Promise<void>;
  readonly testing: boolean;
}

function emptyTestState(accountId: string | undefined): ScopedTestState {
  return {
    accountId,
    cooldown: false,
    recheckGranted: false,
    result: null,
    testing: false,
  };
}

const pauseTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getPauseTimeFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = pauseTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "short",
    });
    pauseTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

function formatDiagnosticPauseTime(
  iso: string | undefined,
  locale: string,
): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "";
  return getPauseTimeFormatter(locale).format(new Date(iso));
}

/**
 * Manages user-initiated desktop test notifications with synchronous
 * anti-double-click guards, StrictMode-safe unmount/account-switch cleanup,
 * and generation-guarded async `onerror` diagnostics.
 */
export function useDesktopNotificationTestController({
  accountId,
  pausedUntil,
  permissionRequestInFlightRef,
  setPermission,
}: {
  readonly accountId: string | undefined;
  readonly pausedUntil: string | undefined;
  readonly permissionRequestInFlightRef?: RefObject<boolean>;
  readonly setPermission: (next: DesktopNotificationPermission) => void;
}): DesktopNotificationTestController {
  const { t } = useTranslation();
  const [trackedAccountId, setTrackedAccountId] = useState(accountId);
  const [rawTestState, setRawTestState] = useState<ScopedTestState>(() =>
    emptyTestState(accountId),
  );
  // Reset scoped state synchronously during render when switching accounts so
  // switching A -> B -> A never resurrects stale `cooldown` or `testing` locks.
  if (trackedAccountId !== accountId) {
    setTrackedAccountId(accountId);
    setRawTestState(emptyTestState(accountId));
  }
  const testState =
    trackedAccountId === accountId && rawTestState.accountId === accountId
      ? rawTestState
      : emptyTestState(accountId);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const cooldownActiveRef = useRef(false);
  const testGenerationRef = useRef(0);
  const cooldownTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current = false;
      cooldownActiveRef.current = false;
      testGenerationRef.current += 1;
      if (cooldownTimerRef.current !== undefined) {
        clearTimeout(cooldownTimerRef.current);
        cooldownTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    inFlightRef.current = false;
    cooldownActiveRef.current = false;
    testGenerationRef.current += 1;
    if (cooldownTimerRef.current !== undefined) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = undefined;
    }
  }, [accountId]);

  const updateScopedTestState = (
    updater: (current: ScopedTestState) => ScopedTestState,
  ) => {
    setRawTestState((prev) =>
      updater(prev.accountId === accountId ? prev : emptyTestState(accountId)),
    );
  };

  function startCooldown(generation: number) {
    if (cooldownTimerRef.current !== undefined) {
      clearTimeout(cooldownTimerRef.current);
      cooldownTimerRef.current = undefined;
    }
    cooldownActiveRef.current = true;
    updateScopedTestState((current) => ({ ...current, cooldown: true }));
    cooldownTimerRef.current = setTimeout(() => {
      cooldownTimerRef.current = undefined;
      if (mountedRef.current && testGenerationRef.current === generation) {
        cooldownActiveRef.current = false;
        updateScopedTestState((current) => ({ ...current, cooldown: false }));
      }
    }, TEST_NOTIFICATION_COOLDOWN_MS);
  }

  async function sendTest(options?: { bypassCooldown?: boolean }) {
    if (
      permissionRequestInFlightRef?.current ||
      inFlightRef.current ||
      testState.testing ||
      (!options?.bypassCooldown &&
        (cooldownActiveRef.current || testState.cooldown))
    ) {
      return;
    }
    const generation = testGenerationRef.current + 1;
    testGenerationRef.current = generation;
    inFlightRef.current = true;
    updateScopedTestState((current) => ({
      ...current,
      recheckGranted: false,
      testing: true,
    }));

    try {
      const result = await sendTestDesktopNotification({
        body: t(tm.testNotificationBody),
        onAsyncBlocked: () => {
          if (!mountedRef.current || testGenerationRef.current !== generation) {
            return;
          }
          updateScopedTestState((current) => ({
            ...current,
            result: {
              kind: "blocked",
              permission: desktopNotificationPermission(),
              platform:
                current.result?.platform ??
                resolveDesktopNotificationTestPlatform(),
            },
          }));
        },
        pausedUntil,
        title: t(tm.testNotificationTitle),
      });
      if (!mountedRef.current || testGenerationRef.current !== generation) {
        return;
      }
      setPermission(result.permission);
      updateScopedTestState((current) => ({ ...current, result }));
      if (result.kind === "sent" || result.kind === "sent_while_paused") {
        startCooldown(generation);
      }
    } finally {
      if (testGenerationRef.current === generation) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          updateScopedTestState((current) => ({ ...current, testing: false }));
        }
      }
    }
  }

  function handleRecheckPermission() {
    const latest = desktopNotificationPermission();
    setPermission(latest);
    if (latest === "granted") {
      updateScopedTestState((current) => ({
        ...current,
        recheckGranted: true,
        result: null,
      }));
    } else if (latest === "denied") {
      updateScopedTestState((current) => ({
        ...current,
        recheckGranted: false,
        result: {
          kind: "denied",
          permission: "denied",
          platform:
            current.result?.platform ??
            resolveDesktopNotificationTestPlatform(),
        },
      }));
    } else if (latest === "unsupported") {
      updateScopedTestState((current) => ({
        ...current,
        recheckGranted: false,
        result: {
          kind: "unsupported",
          permission: "unsupported",
          platform:
            current.result?.platform ??
            resolveDesktopNotificationTestPlatform(),
        },
      }));
    } else {
      updateScopedTestState((current) => ({
        ...current,
        recheckGranted: false,
        result: null,
      }));
    }
  }

  function handleResumeFromDiagnostic() {
    clearDesktopNotificationPause(accountId);
    updateScopedTestState((current) =>
      current.result?.kind === "sent_while_paused"
        ? {
            ...current,
            result: {
              kind: "sent",
              permission: current.result.permission,
              platform: current.result.platform,
            },
          }
        : current,
    );
  }

  function clearDismissedPromptNotice() {
    updateScopedTestState((current) =>
      current.result?.kind === "permission_prompt_dismissed"
        ? { ...current, result: null }
        : current,
    );
  }

  // If the user resumed notifications via the main pause control (or pause
  // expired naturally), keep the diagnostic banner synchronized immediately.
  const effectiveResult =
    testState.result?.kind === "sent_while_paused" && !pausedUntil
      ? {
          kind: "sent" as const,
          permission: testState.result.permission,
          platform: testState.result.platform,
        }
      : testState.result;

  return {
    clearDismissedPromptNotice,
    cooldown: testState.cooldown,
    handleRecheckPermission,
    handleResumeFromDiagnostic,
    isInFlight: () => inFlightRef.current,
    mountedRef,
    recheckGranted: testState.recheckGranted,
    result: effectiveResult,
    sendTest,
    testing: testState.testing,
  };
}

/** Compact secondary button triggering a real test notification + diagnostics. */
export function DesktopNotificationTestButton({
  controller,
  requesting,
}: {
  readonly controller: DesktopNotificationTestController;
  readonly requesting: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Button
      data-testid="desktop-notifications-test-button"
      disabled={requesting || controller.testing || controller.cooldown}
      loading={controller.testing}
      onClick={() => void controller.sendTest()}
      size="compact"
      tone="secondary"
    >
      {t(tm.sendTestNotification)}
    </Button>
  );
}

/**
 * Compact diagnostic banner rendered beneath desktop notification controls
 * only after a test or permission recheck occurs (`null` when idle).
 */
export function DesktopNotificationTestDiagnosticBanner({
  controller,
  embedded,
}: {
  readonly controller: DesktopNotificationTestController;
  readonly embedded: boolean;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { recheckGranted, result, testing } = controller;

  if (recheckGranted) {
    return (
      <div
        aria-live="polite"
        className={cn(
          "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/50 px-3 py-2 text-xs leading-5 text-foreground",
          embedded ? "mt-2.5" : "mt-3",
        )}
        data-diagnostic-kind="recheck_granted"
        data-testid="desktop-notifications-test-result"
        role="status"
      >
        <span className="min-w-0 flex-1">{t(tm.testResultRecheckGranted)}</span>
      </div>
    );
  }
  if (!result) return null;

  const isAlert =
    result.kind === "denied" ||
    result.kind === "blocked" ||
    result.kind === "unsupported";
  const isWarning =
    result.kind === "sent_while_paused" ||
    result.kind === "permission_prompt_dismissed";

  const toneClassName = isAlert
    ? "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
    : isWarning
      ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
      : "border-border/70 bg-muted/50 text-foreground";

  const messageText =
    result.kind === "sent"
      ? t(tm.testResultSent)
      : result.kind === "sent_while_paused"
        ? t(tm.testResultSentWhilePaused, {
            time: formatDiagnosticPauseTime(result.pausedUntil, locale),
          })
        : result.kind === "permission_prompt_dismissed"
          ? t(tm.testResultPromptDismissed)
          : result.kind === "denied"
            ? t(deniedGuidanceCopy[result.platform])
            : result.kind === "blocked"
              ? t(tm.testResultBlocked)
              : t(tm.testResultUnsupported);

  const actionButton =
    result.kind === "sent_while_paused" ? (
      <Button
        data-testid="desktop-notifications-test-resume"
        onClick={controller.handleResumeFromDiagnostic}
        size="compact"
        tone="secondary"
      >
        {t(tm.testResultResumeNow)}
      </Button>
    ) : result.kind === "permission_prompt_dismissed" ? (
      <Button
        data-testid="desktop-notifications-test-retry-permission"
        disabled={testing}
        onClick={() => void controller.sendTest({ bypassCooldown: true })}
        size="compact"
        tone="secondary"
      >
        {t(tm.testResultRetryPermission)}
      </Button>
    ) : result.kind === "denied" ? (
      <Button
        data-testid="desktop-notifications-test-recheck"
        onClick={controller.handleRecheckPermission}
        size="compact"
        tone="secondary"
      >
        {t(tm.testResultRecheckPermission)}
      </Button>
    ) : result.kind === "blocked" ? (
      <Button
        data-testid="desktop-notifications-test-retry"
        disabled={testing}
        onClick={() => void controller.sendTest({ bypassCooldown: true })}
        size="compact"
        tone="secondary"
      >
        {t(tm.testResultRetry)}
      </Button>
    ) : null;

  return (
    <div
      aria-live={isAlert ? undefined : "polite"}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-5",
        toneClassName,
        embedded ? "mt-2.5" : "mt-3",
      )}
      data-diagnostic-kind={result.kind}
      data-diagnostic-platform={result.platform}
      data-testid="desktop-notifications-test-result"
      role={isAlert ? "alert" : "status"}
    >
      <span className="min-w-0 flex-1 tabular-nums [overflow-wrap:anywhere]">
        {messageText}
      </span>
      {actionButton ? <div className="shrink-0">{actionButton}</div> : null}
    </div>
  );
}
