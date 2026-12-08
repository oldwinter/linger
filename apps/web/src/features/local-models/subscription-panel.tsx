import type { ReactNode } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import {
  appNames,
  appStatus,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { modelSourceRuntimeLabels } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type { ModelSourceSwitcher } from "./model-source-panel";
import type { ModelSourceStatus } from "./model-source-queries";
import { SubscriptionAccountsPanel } from "./subscription-accounts-panel";
import type { SubscriptionAccountRuntime } from "./subscription-accounts-queries";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

const SUBSCRIPTION_RUNTIMES: readonly Exclude<TeamHubLocalRuntimeType, "pi">[] =
  ["claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes"];

export interface ResolvedSubscriptionStatus {
  activeRuntime: ModelSourceStatus["runtime"] | undefined;
  activeRuntimeReady: boolean;
  status: ModelSourceStatus;
}

/**
 * Resolves the effective active subscription runtime against the Computer's
 * live runtime inventory. An unconfigured daemon fallback (`runtime_model: ""`)
 * pointing at an uninstalled runtime maps to the ready subscription runtime so
 * Codex-only or BYOR-only hosts never show an uninstalled CLI as "In use".
 */
export function resolveSubscriptionStatus(
  status: ModelSourceStatus,
  computer?: InventoryComputer,
): ResolvedSubscriptionStatus {
  if (status.mode !== "subscription") {
    return { activeRuntime: undefined, activeRuntimeReady: true, status };
  }
  const runtimes = Array.isArray(computer?.runtimes) ? computer.runtimes : [];
  if (!computer || runtimes.length === 0) {
    return { activeRuntime: status.runtime, activeRuntimeReady: true, status };
  }
  const safeComputer =
    computer.runtimes === runtimes ? computer : { ...computer, runtimes };
  const reportedReady =
    status.runtime !== "pi" &&
    appStatus(safeComputer, status.runtime) === "ready";
  if (reportedReady) {
    return { activeRuntime: status.runtime, activeRuntimeReady: true, status };
  }
  if (!(status.runtime_model ?? "").trim()) {
    const readyFallback = SUBSCRIPTION_RUNTIMES.find(
      (runtimeType) => appStatus(safeComputer, runtimeType) === "ready",
    );
    if (readyFallback) {
      return {
        activeRuntime: readyFallback,
        activeRuntimeReady: true,
        status: { ...status, runtime: readyFallback },
      };
    }
  }
  return { activeRuntime: undefined, activeRuntimeReady: false, status };
}

function statusBadgeTone(
  status: InventoryComputer["runtimes"][number]["status"],
) {
  switch (status) {
    case "ready":
      return "bg-[var(--app-status-success-surface)] text-app-success";
    case "authentication_required":
      return "bg-[var(--app-status-warning-surface)] text-app-warning";
    case "incompatible":
    case "error":
      return "bg-[var(--app-status-danger-surface)] text-app-danger";
    default:
      return "bg-muted text-muted-foreground";
  }
}

export function SubscriptionPanel({
  computer,
  computerName,
  disabled,
  footerSlot,
  offline,
  status,
  switcher,
  tenantId,
}: {
  computer?: InventoryComputer;
  computerName: string;
  disabled: boolean;
  footerSlot?: ReactNode;
  offline: boolean;
  status: ModelSourceStatus;
  switcher: ModelSourceSwitcher;
  tenantId: string;
}) {
  const t = useT();
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;
  const runtimes = Array.isArray(computer?.runtimes) ? computer.runtimes : [];
  const safeComputer = computer
    ? computer.runtimes === runtimes
      ? computer
      : { ...computer, runtimes }
    : undefined;
  const resolved = resolveSubscriptionStatus(status, safeComputer);
  const effectiveStatus = resolved.status;

  // Always show Claude Code and Codex, plus any other subscription-capable
  // runtime that is active, installed, signed out, or has a reported status.
  const visibleRuntimes = SUBSCRIPTION_RUNTIMES.filter((runtimeType) => {
    if (runtimeType === "claude" || runtimeType === "codex") return true;
    if (resolved.activeRuntime === runtimeType) {
      return true;
    }
    if (!safeComputer) return false;
    const entry = runtimes.find((item) => item.type === runtimeType);
    return Boolean(entry && entry.status !== "not_installed");
  });

  const activeRuntimeLabel = Object.hasOwn(
    modelSourceRuntimeLabels,
    effectiveStatus.runtime,
  )
    ? modelSourceRuntimeLabels[effectiveStatus.runtime]
    : String(effectiveStatus.runtime ?? "");
  const readySubscriptionRuntime = safeComputer
    ? SUBSCRIPTION_RUNTIMES.find(
        (runtimeType) => appStatus(safeComputer, runtimeType) === "ready",
      )
    : undefined;
  const defaultPoolRuntime: SubscriptionAccountRuntime =
    resolved.activeRuntime && resolved.activeRuntime !== "pi"
      ? resolved.activeRuntime
      : (readySubscriptionRuntime ?? "claude");
  const antigravityAvailable = Boolean(
    resolved.activeRuntime === "antigravity" ||
    runtimes.some(
      (item) => item.type === "antigravity" && item.status !== "not_installed",
    ),
  );

  return (
    <section
      aria-label={t(m.modeSubscription)}
      className="mt-5 flex flex-col gap-4"
    >
      <div className="rounded-2xl bg-card p-5 shadow-outline">
        <div className="flex flex-col items-start justify-between gap-2.5 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-medium text-foreground">
              {t(m.subscriptionHeading)}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(m.subscriptionDescription, { computer: computerName })}
            </p>
          </div>
          {effectiveStatus.mode === "subscription" &&
          resolved.activeRuntimeReady ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--app-status-success-surface)] px-2.5 py-1 text-xs font-medium text-app-success">
              <span className="size-1.5 rounded-full bg-app-success" />
              {t(m.sourceSubscription, { runtime: activeRuntimeLabel })}
            </span>
          ) : null}
        </div>

        <div className="mt-4 divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60">
          {visibleRuntimes.map((runtimeType) => {
            const entry = runtimes.find((item) => item.type === runtimeType);
            const runtimeStatus = safeComputer
              ? appStatus(safeComputer, runtimeType)
              : "ready";
            const isReady = runtimeStatus === "ready";
            const isCurrent = isReady && resolved.activeRuntime === runtimeType;
            const isPending =
              switcher.pending?.mode === "subscription" &&
              switcher.pending.runtime === runtimeType;
            const canSwitch = !disabled && !offline && !isCurrent && isReady;

            return (
              <div
                key={runtimeType}
                className="flex flex-col gap-2.5 px-4 py-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65">
                      <RuntimeLogo size={18} type={runtimeType} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {appNames[runtimeType]}
                        </span>
                        {entry?.version ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {entry.version}
                          </span>
                        ) : null}
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            statusBadgeTone(runtimeStatus),
                          )}
                        >
                          {Object.hasOwn(runtimeStatusLabels, runtimeStatus)
                            ? t(runtimeStatusLabels[runtimeStatus])
                            : String(runtimeStatus ?? "")}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {isCurrent ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-foreground">
                        <span className="size-1.5 rounded-full bg-app-success" />
                        {t(m.inUse)}
                      </span>
                    ) : isReady ? (
                      <Button
                        disabled={!canSwitch}
                        loading={isPending}
                        onClick={() =>
                          switcher.request({
                            mode: "subscription",
                            runtime: runtimeType,
                          })
                        }
                        size="compact"
                        tone="primary"
                      >
                        {t(m.subscriptionSwitchTo, {
                          runtime: appNames[runtimeType],
                        })}
                      </Button>
                    ) : (
                      <Link
                        className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
                        to={computersHref}
                      >
                        {t(m.subscriptionOpenComputers)}
                      </Link>
                    )}
                  </div>
                </div>

                {runtimeStatus === "authentication_required" ? (
                  <div className="rounded-lg bg-muted/45 px-3 py-2.5 text-xs">
                    <LocalRuntimeAuthenticationGuidance
                      computer={computer}
                      computerName={computerName}
                      runtimeType={runtimeType}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="mt-4">
          <FormFeedback tone="info">
            {t(m.subscriptionStandbyHint)}
          </FormFeedback>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t(m.subscriptionManageHint)}</span>
          <Link
            className="font-medium text-app-link underline-offset-2 hover:underline"
            to={computersHref}
          >
            {t(m.subscriptionOpenComputers)}
          </Link>
        </div>
      </div>

      <SubscriptionAccountsPanel
        antigravityAvailable={antigravityAvailable}
        computerId={computer?.computer_id}
        defaultRuntime={defaultPoolRuntime}
        disabled={disabled}
        offline={offline}
        tenantId={tenantId}
      />
      {footerSlot}
    </section>
  );
}
