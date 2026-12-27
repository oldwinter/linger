import { BellOffIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { actionHomeMessages as m } from "./action-home.messages";
import {
  actionHomeSourceLabel,
  localizeActionHomeMuteLabel,
} from "./action-home-model";
import { useActionHomeMuteManager } from "./action-home-queries";

export function ActionHomeMuteSettingsSection({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  if (!runtime || typeof runtime.client?.api?.GET !== "function" || !tenantId) {
    return null;
  }
  return (
    <ActionHomeMuteSettingsConnected
      client={runtime.client}
      tenantId={tenantId}
    />
  );
}

function ActionHomeMuteSettingsConnected({
  client,
  tenantId,
}: {
  readonly client: NonNullable<
    ReturnType<typeof useOptionalTeamHubRuntime>
  >["client"];
  readonly tenantId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const headingId = useId();
  const manager = useActionHomeMuteManager(client, tenantId);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const actionPendingRef = useRef(false);

  const handleRestoreOne = async (ruleKey: string, label: string) => {
    if (actionPendingRef.current || busyKey || restoringAll) return;
    actionPendingRef.current = true;
    setBusyKey(ruleKey);
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      await manager.unmute(ruleKey);
      setStatusMessage(t(m.settingsRestoredToast, { label }));
    } catch {
      setErrorMessage(t(m.settingsRestoreFailed));
    } finally {
      actionPendingRef.current = false;
      setBusyKey(null);
    }
  };

  const handleRestoreAll = async () => {
    if (
      actionPendingRef.current ||
      restoringAll ||
      busyKey !== null ||
      manager.rules.length === 0
    ) {
      return;
    }
    actionPendingRef.current = true;
    setRestoringAll(true);
    setStatusMessage(null);
    setErrorMessage(null);
    try {
      for (const rule of [...manager.rules]) {
        await manager.unmute(rule.rule_key);
      }
      setStatusMessage(t(m.settingsRestoredAllToast));
    } catch {
      setErrorMessage(t(m.settingsRestoreFailed));
    } finally {
      actionPendingRef.current = false;
      setRestoringAll(false);
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-2xl border border-border bg-background p-6"
      data-testid="action-home-mutes-settings"
      id="action-home-mutes"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-sm font-medium text-app-ink" id={headingId}>
            {t(m.settingsTitle)}
          </h2>
          {manager.rules.length > 0 ? (
            <span className="rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
              {t(m.settingsMutedCount, { count: manager.rules.length })}
            </span>
          ) : null}
        </div>
        {manager.rules.length >= 2 ? (
          <Button
            data-testid="action-home-restore-all"
            disabled={restoringAll || busyKey !== null}
            loading={restoringAll}
            onClick={() => void handleRestoreAll()}
            size="compact"
            tone="secondary"
          >
            {t(m.settingsRestoreAll)}
          </Button>
        ) : null}
      </div>

      <p className="mt-2.5 text-sm leading-relaxed text-muted-foreground">
        {t(m.settingsDescription)}
      </p>

      {errorMessage ? (
        <p
          className="mt-3 text-xs font-medium text-app-danger"
          data-testid="action-home-mutes-error"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}

      {statusMessage ? (
        <p
          className="mt-3 flex items-center gap-1.5 text-xs font-medium text-app-success"
          role="status"
        >
          <Icon className="shrink-0" icon={Tick02Icon} size={13} />
          <span>{statusMessage}</span>
        </p>
      ) : null}

      {manager.isLoading && manager.rules.length === 0 ? (
        <div className="mt-4 space-y-2">
          <Skeleton className="h-11 w-full rounded-xl" />
        </div>
      ) : manager.rules.length === 0 ? (
        <p
          className="mt-4 rounded-xl border border-dashed border-border bg-app-surface-soft/45 px-3.5 py-3 text-xs text-muted-foreground"
          data-testid="action-home-mutes-empty"
        >
          {t(m.settingsEmpty)}
        </p>
      ) : (
        <ul
          className="mt-4 divide-y divide-border/75 overflow-hidden rounded-xl border border-border bg-card"
          data-testid="action-home-mutes-list"
        >
          {manager.rules.map((rule) => {
            const label = localizeActionHomeMuteLabel(rule, t);
            const parsedMutedAt = rule.muted_at
              ? new Date(rule.muted_at)
              : null;
            const mutedDate =
              parsedMutedAt && !Number.isNaN(parsedMutedAt.getTime())
                ? parsedMutedAt.toLocaleDateString(locale, {
                    day: "numeric",
                    month: "short",
                  })
                : "";
            return (
              <li
                className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
                data-testid={`action-home-mute-row-${rule.rule_key}`}
                key={rule.rule_key}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-muted-foreground">
                    <Icon icon={BellOffIcon} size={13} />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {label}
                    </p>
                    <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                      <span>{actionHomeSourceLabel(rule.source, t)}</span>
                      {mutedDate ? (
                        <span className="tabular-nums">
                          {t(m.settingsMutedOn, { date: mutedDate })}
                        </span>
                      ) : null}
                    </p>
                  </div>
                </div>
                <Button
                  aria-label={
                    compactAriaTarget(label)
                      ? t(uxa.restoreMutedRuleTarget, {
                          target: compactAriaTarget(label),
                        })
                      : undefined
                  }
                  data-testid={`action-home-unmute-${rule.rule_key}`}
                  disabled={restoringAll || busyKey !== null}
                  loading={busyKey === rule.rule_key}
                  onClick={() => void handleRestoreOne(rule.rule_key, label)}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.settingsRestoreOne)}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default ActionHomeMuteSettingsSection;
