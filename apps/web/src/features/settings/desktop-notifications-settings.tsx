import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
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
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { accountSettingsMessages as m } from "./account-settings.messages";
import { useAccountNotificationPreferences } from "./notification-preferences";
import { SettingRow } from "./settings-ui";
import { subsessionNotificationsMessages as sm } from "./subsession-notifications.messages";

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
  const subsessionLabelId = useId();
  const subsessionDescId = useId();
  const [permission, setPermission] = useState<DesktopNotificationPermission>(
    desktopNotificationPermission,
  );
  const [requesting, setRequesting] = useState(false);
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

  async function enable() {
    setRequesting(true);
    try {
      setPermission(await requestDesktopNotificationPermission());
    } finally {
      setRequesting(false);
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
        loading={requesting}
        onClick={() => void enable()}
        size="compact"
        tone="secondary"
      >
        {t(m.enable)}
      </Button>
    ) : null;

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
            {pauseControls}
            <p className="mt-2 text-xs text-muted-foreground">
              {t(m.desktopNotificationsFooter)}
            </p>
            {subsessionToggleControl}
          </>
        }
        label={t(m.desktopNotifications)}
      >
        {enableButton}
      </SettingRow>
    );
  }

  return (
    <section className="rounded-2xl border border-border/70 bg-card p-6 shadow-outline">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-app-ink">
          {t(m.desktopNotifications)}
        </h2>
        {enableButton}
      </div>
      <p className="mt-3 text-sm text-muted-foreground">{statusText}</p>
      {pauseControls}
      <p className="mt-2 text-xs text-muted-foreground">
        {t(m.desktopNotificationsFooter)}
      </p>
      {subsessionToggleControl}
    </section>
  );
}
