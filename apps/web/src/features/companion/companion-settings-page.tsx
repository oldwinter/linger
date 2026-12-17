import "@/app/library-surface.css";
import { AirplaneModeIcon, Shield01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import { SettingsPage } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import { CompanionGardenSection } from "./companion-garden-section";
import { CompanionPlanSection } from "./companion-plan-section";
import {
  companionStatusQueryOptions,
  invalidateCompanionQueries,
  updateCompanionConfig,
} from "./companion-queries";
import { CompanionRemoteSection } from "./companion-remote-section";
import { CompanionSyncSection } from "./companion-sync-section";

/**
 * Settings › Companion (`/t/:tenantId/settings/companion`).
 *
 * Simple mode presents four restrained status cards with zero upsell modals.
 * Expert mode reveals self-hosted endpoints, Ed25519 key pins, lossless sync
 * conflict diffs, Cloud Time Machine rollbacks, Public Garden DNS TXT steps,
 * and offline LGRENT1 entitlement inspection & redemption.
 */
export function CompanionSettingsPage() {
  const t = useT();
  const { tenantId = "" } = useParams();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const workspaceMode = useWorkspaceMode();
  const isSimpleMode = Boolean(workspaceMode?.simple);
  const expert = !isSimpleMode;

  const statusQuery = useQuery({
    ...companionStatusQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });

  const airGapInFlightRef = useRef(false);
  const airGapMutation = useMutation({
    mutationFn: (nextAirGapped: boolean) =>
      updateCompanionConfig(client, tenantId, { air_gapped: nextAirGapped }),
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
    onSettled: () => {
      airGapInFlightRef.current = false;
    },
  });

  const status = statusQuery.data;

  return (
    <SettingsPage title={t(m.pageTitle)}>
      <p className="text-sm text-muted-foreground">{t(m.pageSubtitle)}</p>

      {statusQuery.isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-20 w-full rounded-2xl" />
          <Skeleton className="h-40 w-full rounded-2xl" />
          <Skeleton className="h-40 w-full rounded-2xl" />
        </div>
      ) : statusQuery.isError || !status ? (
        <div className="flex flex-col items-start gap-3">
          <FormFeedback tone="danger">
            {formatCompanionError(statusQuery.error, t, t(m.loadFailed))}
          </FormFeedback>
          <Button onClick={() => void statusQuery.refetch()}>
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : (
        <>
          <section
            aria-label={t(m.airGapTitle)}
            className={cn(
              "rounded-2xl border p-4",
              status.air_gapped && "border-[var(--app-status-warning-border)]",
              status.air_gapped && "bg-[var(--app-status-warning-surface)]",
              !status.air_gapped && "border-border bg-card shadow-outline",
            )}
            data-air-gapped={status.air_gapped ? "true" : "false"}
            data-testid="companion-airgap-bar"
          >
            <label
              className={cn(
                "flex min-h-8 w-full items-center justify-between gap-4",
                status.air_gapped_by_env || airGapMutation.isPending
                  ? "cursor-default"
                  : "cursor-pointer",
              )}
            >
              <span className="flex min-w-0 flex-1 items-start gap-3">
                <span
                  className={cn(
                    "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg",
                    status.air_gapped
                      ? "text-[var(--app-status-warning-text)]"
                      : "text-foreground/70",
                  )}
                >
                  <Icon
                    icon={status.air_gapped ? AirplaneModeIcon : Shield01Icon}
                    size={18}
                  />
                </span>
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground">
                      {status.air_gapped
                        ? t(m.airGapActiveTitle)
                        : t(m.airGapTitle)}
                    </span>
                    <StatusPill
                      tone={status.air_gapped ? "warning" : "neutral"}
                    >
                      {status.air_gapped
                        ? t(m.airGapBadgeActive)
                        : t(m.airGapBadgeOff)}
                    </StatusPill>
                  </span>
                  <span
                    className={cn(
                      "block text-xs leading-relaxed",
                      status.air_gapped
                        ? "text-[var(--app-status-warning-text)]"
                        : "text-muted-foreground",
                    )}
                  >
                    {status.air_gapped
                      ? t(m.airGapActiveDescription)
                      : t(m.airGapInactiveDescription)}
                  </span>
                  {status.air_gapped_by_env ? (
                    <span className="block text-xs font-medium text-[var(--app-status-warning-text)]">
                      {t(m.airGapLockedByEnv)}
                    </span>
                  ) : null}
                </span>
              </span>
              <input
                aria-checked={status.air_gapped}
                aria-label={t(m.airGapToggleLabel)}
                checked={status.air_gapped}
                className="agent-connector-switch"
                disabled={status.air_gapped_by_env || airGapMutation.isPending}
                onChange={(event) => {
                  if (airGapInFlightRef.current) return;
                  airGapInFlightRef.current = true;
                  airGapMutation.mutate(event.target.checked);
                }}
                role="switch"
                type="checkbox"
              />
            </label>
            {airGapMutation.isError ? (
              <div className="mt-2">
                <FormFeedback tone="danger">
                  {formatCompanionError(airGapMutation.error, t)}
                </FormFeedback>
              </div>
            ) : null}
          </section>

          {isSimpleMode ? (
            <p className="text-xs text-muted-foreground">
              {t(m.simpleModeNote)}
            </p>
          ) : null}

          <CompanionSyncSection
            expert={expert}
            status={status}
            tenantId={tenantId}
          />
          <CompanionRemoteSection
            expert={expert}
            status={status}
            tenantId={tenantId}
          />
          <CompanionGardenSection
            expert={expert}
            status={status}
            tenantId={tenantId}
          />
          <CompanionPlanSection
            expert={expert}
            status={status}
            tenantId={tenantId}
          />
        </>
      )}
    </SettingsPage>
  );
}
