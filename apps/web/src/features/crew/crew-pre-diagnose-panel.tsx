import { AlertCircleIcon, RefreshIcon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";

import { CrewDataScopeNotice } from "./crew-data-scope-notice";
import { resolveCrewActionErrorText } from "./crew-dialog-presentation";
import type { CrewActionError } from "./crew-model";
import { crewMessages as m } from "./crew.messages";

export function CrewDialogLoadingState() {
  const t = useT();
  return (
    <div
      aria-busy="true"
      className="space-y-3 py-2"
      data-testid="crew-loading"
      role="status"
    >
      <p className="text-sm font-medium text-foreground">{t(m.loadingTitle)}</p>
      <p className="text-xs text-muted-foreground">{t(m.loadingDescription)}</p>
      <Skeleton className="h-24 w-full rounded-2xl" />
      <Skeleton className="h-36 w-full rounded-xl" />
    </div>
  );
}

export function CrewDialogLoadError({
  onClose,
  onRetry,
}: {
  readonly onClose: () => void;
  readonly onRetry: () => void;
}) {
  const t = useT();
  return (
    <div
      className="space-y-3 rounded-2xl border border-border bg-card p-5"
      data-testid="crew-load-error"
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <Icon
          className="mt-0.5 shrink-0 text-(--app-status-danger-text)"
          icon={AlertCircleIcon}
          size={18}
        />
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">
            {t(m.loadFailedTitle)}
          </p>
          <p className="text-xs text-muted-foreground">
            {t(m.loadFailedDescription)}
          </p>
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} size="compact" tone="ghost">
          {t(m.doneCloseAction)}
        </Button>
        <Button onClick={onRetry} size="compact" tone="primary">
          <Icon icon={RefreshIcon} size={13} />
          <span>{t(m.retryDiagnose)}</span>
        </Button>
      </div>
    </div>
  );
}

export function CrewDialogPausedFooter({
  canReopen,
  diagnosing,
  isOptedOut,
  isPaused,
  onClose,
  onReenable,
  onRefresh,
  onReopen,
  reenabling,
  reopening,
}: {
  readonly canReopen: boolean;
  readonly diagnosing: boolean;
  readonly isOptedOut: boolean;
  readonly isPaused: boolean;
  readonly onClose: () => void;
  readonly onReenable: () => void;
  readonly onRefresh: () => void;
  readonly onReopen: () => void;
  readonly reenabling: boolean;
  readonly reopening: boolean;
}) {
  const t = useT();
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 pt-1"
      data-testid="crew-paused-footer"
    >
      {canReopen ? (
        <Button
          data-testid="crew-reopen-button"
          loading={reopening}
          onClick={onReopen}
          size="compact"
          tone="secondary"
        >
          {t(m.reopenSuggestion)}
        </Button>
      ) : isPaused ? (
        <Button
          data-testid="crew-reopen-refresh-button"
          loading={diagnosing}
          onClick={onRefresh}
          size="compact"
          tone="secondary"
        >
          <Icon icon={RefreshIcon} size={13} />
          <span>{t(m.refreshLatest)}</span>
        </Button>
      ) : isOptedOut ? (
        <Button
          data-testid="crew-reenable-button"
          loading={reenabling || diagnosing}
          onClick={onReenable}
          size="compact"
          tone="secondary"
        >
          {t(m.reenableProactive)}
        </Button>
      ) : (
        <span />
      )}
      <Button onClick={onClose} size="compact" tone="primary">
        {t(m.doneCloseAction)}
      </Button>
    </div>
  );
}

export function CrewPreDiagnosePanel({
  actionError,
  diagnosing,
  onClose,
  onRetry,
  onStartDiagnose,
  perspectiveControls,
  showStartButton,
}: {
  readonly actionError: CrewActionError | null;
  readonly diagnosing: boolean;
  readonly onClose: () => void;
  readonly onRetry: () => void;
  readonly onStartDiagnose: () => void;
  readonly perspectiveControls: ReactNode;
  readonly showStartButton: boolean;
}) {
  const t = useT();

  return (
    <div className="space-y-3" data-testid="crew-pre-diagnose-panel">
      <CrewDataScopeNotice variant="diagnose" />
      {perspectiveControls}
      {actionError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3.5 text-xs text-(--app-status-danger-text)"
          data-testid="crew-diagnose-error"
          role="alert"
        >
          <span className="[overflow-wrap:anywhere]">
            {resolveCrewActionErrorText(
              actionError,
              t(m.loadFailedDescription),
              t,
            )}
          </span>
          <Button
            loading={diagnosing}
            onClick={onRetry}
            size="compact"
            tone="secondary"
          >
            {t(m.retryDiagnose)}
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button onClick={onClose} size="compact" tone="ghost">
          {t(m.doneCloseAction)}
        </Button>
        {showStartButton ? (
          <Button
            data-testid="crew-start-diagnose-button"
            loading={diagnosing}
            onClick={onStartDiagnose}
            tone="primary"
          >
            {diagnosing
              ? t(m.startingDiagnoseAction)
              : t(m.startDiagnoseAction)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
