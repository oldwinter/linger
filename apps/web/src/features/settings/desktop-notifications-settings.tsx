import { type KeyboardEvent, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  ARRIVAL_NOTIFICATION_POSITIONS,
  type ArrivalNotificationPosition,
  useArrivalNotificationPosition,
  writeArrivalNotificationPosition,
} from "@/features/rooms/arrival-notification-position";
import {
  clearDesktopNotificationPause,
  desktopNotificationPauseUntil,
  isDesktopNotificationPaused,
  setDesktopNotificationPause,
  useDesktopNotificationPause,
  type DesktopNotificationPauseChoice,
} from "@/features/rooms/desktop-notification-pause";

import {
  desktopNotificationPermission,
  type DesktopNotificationPermission,
  requestDesktopNotificationPermission,
} from "./desktop-notification-permission";
import {
  DesktopNotificationTestButton,
  DesktopNotificationTestDiagnosticBanner,
  useDesktopNotificationTestController,
} from "./desktop-notification-test-panel";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { accountSettingsMessages as m } from "./account-settings.messages";
import { arrivalNotificationPositionMessages as pm } from "./arrival-notification-position.messages";
import { useAccountNotificationPreferences } from "./notification-preferences";
import { SettingRow } from "./settings-ui";
import { subsessionNotificationsMessages as sm } from "./subsession-notifications.messages";

const POSITION_OPTIONS = [
  { value: "top-right", label: pm.topRight },
  { value: "bottom", label: pm.bottomBanner },
] as const satisfies ReadonlyArray<{
  readonly value: ArrivalNotificationPosition;
  readonly label: (typeof pm)[keyof typeof pm];
}>;

const statusCopy: Record<DesktopNotificationPermission, Message<string>> = {
  denied: m.notificationsDenied,
  default: m.notificationsDefault,
  granted: m.notificationsGranted,
  unsupported: m.notificationsUnsupported,
};

function formatPauseEnd(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  }).format(new Date(iso));
}

/**
 * The one place in the app that asks for notification permission, so the
 * browser prompt appears when the person chooses it instead of on first load.
 * The pause choice sits beside it and is stored per Account in this browser.
 */
export function DesktopNotificationsSettings({
  accountId,
  embedded = false,
}: {
  accountId?: string;
  embedded?: boolean;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const positionLabelId = useId();
  const positionDescId = useId();
  const positionRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const subsessionLabelId = useId();
  const subsessionDescId = useId();
  const [permissionState, setPermissionState] = useState<{
    readonly accountId: string | undefined;
    readonly value: DesktopNotificationPermission;
  }>(() => ({
    accountId,
    value: desktopNotificationPermission(),
  }));
  const permission =
    permissionState.accountId === accountId
      ? permissionState.value
      : desktopNotificationPermission();
  const setPermission = (next: DesktopNotificationPermission) => {
    setPermissionState({ accountId, value: next });
  };
  const [requesting, setRequesting] = useState(false);
  const requestingRef = useRef(false);
  const arrivalPosition = useArrivalNotificationPosition(accountId);
  const pauseUntil = useDesktopNotificationPause(accountId);
  const pausedUntil =
    pauseUntil && isDesktopNotificationPaused(pauseUntil, new Date())
      ? pauseUntil
      : undefined;
  const {
    saveError: subsessionSaveError,
    saving: subsessionSaving,
    setSubsessionCompletionNotifications,
    subsessionCompletionNotifications,
  } = useAccountNotificationPreferences(accountId);

  const testController = useDesktopNotificationTestController({
    accountId,
    pausedUntil,
    permissionRequestInFlightRef: requestingRef,
    setPermission,
  });

  async function enable() {
    if (
      requestingRef.current ||
      requesting ||
      testController.testing ||
      testController.isInFlight()
    ) {
      return;
    }
    requestingRef.current = true;
    setRequesting(true);
    try {
      const next = await requestDesktopNotificationPermission();
      if (!testController.mountedRef.current) return;
      setPermission(next);
      if (next === "granted") {
        testController.clearDismissedPromptNotice();
      }
    } finally {
      requestingRef.current = false;
      if (testController.mountedRef.current) setRequesting(false);
    }
  }

  function pause(choice: DesktopNotificationPauseChoice) {
    setDesktopNotificationPause(
      accountId,
      desktopNotificationPauseUntil(choice, new Date()),
    );
  }

  const statusText = t(
    Object.hasOwn(statusCopy, permission)
      ? statusCopy[permission]
      : m.notificationsUnsupported,
  );

  const enableButton =
    permission === "default" ? (
      <Button
        disabled={requesting || testController.testing}
        loading={requesting}
        onClick={() => void enable()}
        size="compact"
        tone="secondary"
      >
        {t(m.enable)}
      </Button>
    ) : null;

  const actionControls = (
    <div className="flex flex-wrap items-center gap-2">
      {enableButton}
      <DesktopNotificationTestButton
        controller={testController}
        requesting={requesting}
      />
    </div>
  );

  const testDiagnosticBanner = (
    <DesktopNotificationTestDiagnosticBanner
      controller={testController}
      embedded={embedded}
    />
  );

  const pauseControls =
    permission === "granted" ? (
      pausedUntil ? (
        <div
          className={
            embedded
              ? "mt-2.5 flex flex-wrap items-center gap-2"
              : "mt-3 flex flex-wrap items-center gap-2"
          }
        >
          <p
            className={
              embedded ? "text-xs text-foreground" : "text-sm text-foreground"
            }
            role="status"
          >
            {t(m.pausedUntil)}{" "}
            <time className="tabular-nums" dateTime={pausedUntil}>
              {formatPauseEnd(pausedUntil, locale)}
            </time>
            {t(m.pausedUntilEnd)}
          </p>
          <Button
            onClick={() => clearDesktopNotificationPause(accountId)}
            size="compact"
            tone="secondary"
          >
            {t(m.resumeNow)}
          </Button>
        </div>
      ) : (
        <div
          className={
            embedded
              ? "mt-2.5 flex flex-wrap items-center gap-2"
              : "mt-3 flex flex-wrap items-center gap-2"
          }
        >
          <span
            className={
              embedded
                ? "text-xs text-muted-foreground"
                : "text-sm text-muted-foreground"
            }
          >
            {t(m.pauseNotifications)}
          </span>
          <Button onClick={() => pause("hour")} size="compact" tone="secondary">
            {t(m.pauseForHour)}
          </Button>
          <Button
            onClick={() => pause("morning")}
            size="compact"
            tone="secondary"
          >
            {t(m.pauseUntilMorning)}
          </Button>
        </div>
      )
    ) : null;

  function handlePositionKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % POSITION_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (index - 1 + POSITION_OPTIONS.length) % POSITION_OPTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = POSITION_OPTIONS.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = POSITION_OPTIONS[nextIndex];
    if (!next) return;
    writeArrivalNotificationPosition(accountId, next.value);
    positionRadioRefs.current[nextIndex]?.focus();
  }

  const hasSelectedPosition =
    ARRIVAL_NOTIFICATION_POSITIONS.includes(arrivalPosition);

  const positionControl = (
    <div
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5 border-t border-border/60 pt-3",
        embedded ? "mt-3" : "mt-4",
      )}
      data-testid="arrival-notification-position-row"
    >
      <div className="min-w-0 flex-1 basis-44">
        <p
          className={cn(
            "font-medium text-foreground",
            embedded ? "text-xs leading-5" : "text-sm leading-5",
          )}
          id={positionLabelId}
        >
          {t(pm.label)}
        </p>
        <p
          className="mt-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
          id={positionDescId}
        >
          {t(pm.description)}
        </p>
      </div>
      <div
        aria-describedby={positionDescId}
        aria-labelledby={positionLabelId}
        className="inline-flex w-fit max-w-full shrink-0 flex-wrap items-center gap-0.5 self-start rounded-lg bg-muted p-[3px]"
        data-testid="arrival-notification-position-group"
        role="radiogroup"
      >
        {POSITION_OPTIONS.map((option, index) => {
          const active = arrivalPosition === option.value;
          const focusable = active || (!hasSelectedPosition && index === 0);
          return (
            <button
              aria-checked={active}
              className={cn(
                "inline-flex min-h-7 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                active
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              data-position-option={option.value}
              key={option.value}
              onClick={() =>
                writeArrivalNotificationPosition(accountId, option.value)
              }
              onKeyDown={(event) => handlePositionKeyDown(event, index)}
              ref={(node) => {
                positionRadioRefs.current[index] = node;
              }}
              role="radio"
              tabIndex={focusable ? 0 : -1}
              type="button"
            >
              {t(option.label)}
            </button>
          );
        })}
      </div>
    </div>
  );

  const subsessionToggleControl = (
    <div
      className={cn(
        "flex items-start justify-between gap-4 border-t border-border/60 pt-3",
        embedded ? "mt-3" : "mt-4",
      )}
      data-testid="subsession-completion-notifications-row"
    >
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            "font-medium text-foreground",
            embedded ? "text-xs leading-5" : "text-sm leading-5",
          )}
          id={subsessionLabelId}
        >
          {t(sm.toggleLabel)}
        </p>
        <p
          className="mt-1 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]"
          id={subsessionDescId}
        >
          {t(sm.toggleDescription)}
        </p>
        {subsessionSaveError ? (
          <p
            className="mt-1 text-xs text-app-danger"
            data-testid="subsession-completion-notifications-error"
            role="alert"
          >
            {t(sm.saveFailed)}
          </p>
        ) : null}
      </div>
      <button
        aria-checked={subsessionCompletionNotifications}
        aria-describedby={subsessionDescId}
        aria-labelledby={subsessionLabelId}
        className={cn(
          "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          subsessionCompletionNotifications
            ? "bg-foreground"
            : "bg-muted-foreground/30",
        )}
        data-testid="subsession-completion-notifications-switch"
        disabled={subsessionSaving}
        onClick={() =>
          void setSubsessionCompletionNotifications(
            !subsessionCompletionNotifications,
          )
        }
        role="switch"
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none inline-block size-4 rounded-full bg-background shadow-xs transition-transform",
            subsessionCompletionNotifications
              ? "translate-x-4"
              : "translate-x-0.5",
          )}
        />
      </button>
    </div>
  );

  if (embedded) {
    return (
      <SettingRow
        description={statusText}
        footer={
          <>
            {testDiagnosticBanner}
            {pauseControls}
            <p className="mt-2 text-xs text-muted-foreground">
              {t(m.desktopNotificationsFooter)}
            </p>
            {positionControl}
            {subsessionToggleControl}
          </>
        }
        label={t(m.desktopNotifications)}
      >
        {actionControls}
      </SettingRow>
    );
  }

  return (
    <section className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-app-ink">
          {t(m.desktopNotifications)}
        </h2>
        {actionControls}
      </div>
      <p className="mt-3 text-sm text-muted-foreground">{statusText}</p>
      {testDiagnosticBanner}
      {pauseControls}
      <p className="mt-2 text-xs text-muted-foreground">
        {t(m.desktopNotificationsFooter)}
      </p>
      {positionControl}
      {subsessionToggleControl}
    </section>
  );
}
