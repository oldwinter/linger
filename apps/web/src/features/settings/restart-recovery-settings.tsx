import "@/app/library-surface.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { enterpriseStatusQueryOptions } from "@/features/enterprise/enterprise-discovery";
import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRestartResumeSettings,
  TeamHubRestartResumeSettingsUpdateRequest,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { restartRecoverySettingsMessages as m } from "./restart-recovery-settings.messages";
import { SettingRow, SettingsCard, SettingsSection } from "./settings-ui";

const FRESHNESS_OPTIONS = [10, 20, 30, 60] as const;
const DEFAULT_FRESHNESS_MINUTES = 20;
const MIN_FRESHNESS_MINUTES = 5;
const MAX_FRESHNESS_MINUTES = 120;

const MAX_RETRY_OPTIONS = [1, 2, 3] as const;
const DEFAULT_MAX_RETRIES = 2;
const MIN_MAX_RETRIES = 1;
const MAX_MAX_RETRIES = 5;

const MAX_CONCURRENT_OPTIONS = [1, 2, 3] as const;
const DEFAULT_MAX_CONCURRENT = 2;
const MIN_MAX_CONCURRENT = 1;
const MAX_MAX_CONCURRENT = 4;

export function restartResumeSettingsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "restart-resume-settings"] as const;
}

function normalizeNumericSetting(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    return fallback;
  }
  return value;
}

function buildNumericOptions(
  presets: readonly number[],
  current: number,
): readonly number[] {
  if (
    typeof current !== "number" ||
    !Number.isFinite(current) ||
    !Number.isInteger(current) ||
    current <= 0 ||
    presets.includes(current)
  ) {
    return presets;
  }
  return [...presets, current].sort((a, b) => a - b);
}

/**
 * Per-Tenant L2 Restart-Resume recovery preferences synced through TeamHub
 * (`GET/PUT /v1/tenants/:tenantId/restart-resume-settings`), working
 * identically across Desktop and Web. Simple Mode shows a single master toggle;
 * Expert Mode reveals staleness, retry cap, concurrency, and manual-quit tuning.
 */
export function RestartRecoverySettings({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const mode = useInterfaceMode();
  const isExpert = Boolean(mode && !mode.simple && !mode.preview);
  const toggleId = useId();
  const [saveError, setSaveError] = useState(false);
  const inFlightRef = useRef(false);

  const enterpriseStatusQuery = useQuery({
    ...enterpriseStatusQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
    retry: false,
  });
  const enterpriseStatus = enterpriseStatusQuery.data;
  const canEditRestartSettings = !(
    Boolean(enterpriseStatus?.enterprise_mode) &&
    enterpriseStatus?.caller_role !== "owner" &&
    enterpriseStatus?.caller_role !== "admin" &&
    enterpriseStatus?.caller_role !== "security_admin"
  );

  const queryKey = restartResumeSettingsQueryKey(tenantId);
  const settingsQuery = useQuery({
    queryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v1/tenants/{tenantId}/restart-resume-settings", {
          params: { path: { tenantId } },
        }),
      ),
  });

  const updateMutation = useMutation({
    mutationFn: (patch: TeamHubRestartResumeSettingsUpdateRequest) =>
      teamHubData(
        client.api.PUT("/v1/tenants/{tenantId}/restart-resume-settings", {
          params: { path: { tenantId } },
          body: patch,
        }),
      ),
    onMutate: async (patch) => {
      setSaveError(false);
      await queryClient.cancelQueries({ queryKey });
      const previous =
        queryClient.getQueryData<TeamHubRestartResumeSettings>(queryKey);
      if (previous) {
        queryClient.setQueryData<TeamHubRestartResumeSettings>(queryKey, {
          ...previous,
          ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
          ...(patch.staleness_window_minutes === undefined
            ? {}
            : { staleness_window_minutes: patch.staleness_window_minutes }),
          ...(patch.max_auto_attempts === undefined
            ? {}
            : { max_auto_attempts: patch.max_auto_attempts }),
          ...(patch.max_concurrent_resumes === undefined
            ? {}
            : { max_concurrent_resumes: patch.max_concurrent_resumes }),
          ...(patch.resume_after_manual_quit === undefined
            ? {}
            : { resume_after_manual_quit: patch.resume_after_manual_quit }),
        });
      }
      return { previous };
    },
    onError: (_error, _patch, context) => {
      if (context?.previous) {
        queryClient.setQueryData(queryKey, context.previous);
      }
      setSaveError(true);
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(queryKey, updated);
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });

  const settings = settingsQuery.data;
  const saving = updateMutation.isPending;

  const applyPatch = (patch: TeamHubRestartResumeSettingsUpdateRequest) => {
    if (!settings || !canEditRestartSettings || inFlightRef.current) return;
    inFlightRef.current = true;
    updateMutation.mutate(patch);
  };

  if (settingsQuery.isPending) {
    return (
      <SettingsSection title={t(m.sectionTitle)}>
        <SettingsCard>
          <div
            aria-busy="true"
            aria-label={t(m.loadingStatus)}
            className="px-4 py-3.5"
            role="status"
          >
            <Skeleton className="h-4 w-56" />
            <Skeleton className="mt-2 h-3 w-80 max-w-full" />
          </div>
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settingsQuery.error || !settings) {
    return (
      <SettingsSection title={t(m.sectionTitle)}>
        <SettingsCard>
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs text-(--app-status-danger-text)"
            role="alert"
          >
            <span>{t(m.loadFailed)}</span>
            <Button
              onClick={() => void settingsQuery.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.retry)}
            </Button>
          </div>
        </SettingsCard>
      </SettingsSection>
    );
  }

  const enabled = Boolean(settings.enabled);
  const stalenessWindowMinutes = normalizeNumericSetting(
    settings.staleness_window_minutes,
    DEFAULT_FRESHNESS_MINUTES,
    MIN_FRESHNESS_MINUTES,
    MAX_FRESHNESS_MINUTES,
  );
  const maxAutoAttempts = normalizeNumericSetting(
    settings.max_auto_attempts,
    DEFAULT_MAX_RETRIES,
    MIN_MAX_RETRIES,
    MAX_MAX_RETRIES,
  );
  const maxConcurrentResumes = normalizeNumericSetting(
    settings.max_concurrent_resumes,
    DEFAULT_MAX_CONCURRENT,
    MIN_MAX_CONCURRENT,
    MAX_MAX_CONCURRENT,
  );
  const resumeAfterManualQuit = Boolean(settings.resume_after_manual_quit);

  const freshnessOptions = buildNumericOptions(
    FRESHNESS_OPTIONS,
    stalenessWindowMinutes,
  );
  const retryOptions = buildNumericOptions(MAX_RETRY_OPTIONS, maxAutoAttempts);
  const concurrentOptions = buildNumericOptions(
    MAX_CONCURRENT_OPTIONS,
    maxConcurrentResumes,
  );
  const expertDisabled = saving || !enabled || !canEditRestartSettings;

  return (
    <SettingsSection
      data-mode={isExpert ? "expert" : "simple"}
      data-testid="restart-recovery-settings"
      title={t(m.sectionTitle)}
    >
      <SettingsCard>
        <SettingRow
          description={t(m.autoResumeCaption)}
          footer={
            !canEditRestartSettings ? (
              <p
                className="mt-2 text-xs text-muted-foreground"
                data-testid="restart-recovery-admin-managed-notice"
                role="note"
              >
                {t(m.adminManagedNotice)}
              </p>
            ) : saveError ? (
              <p
                className="mt-2 text-xs text-(--app-status-danger-text)"
                role="alert"
              >
                {t(m.saveFailed)}
              </p>
            ) : undefined
          }
          label={
            <label
              className={
                canEditRestartSettings ? "cursor-pointer" : "cursor-default"
              }
              htmlFor={toggleId}
            >
              {t(m.autoResumeLabel)}
            </label>
          }
        >
          <input
            aria-label={t(m.autoResumeLabel)}
            checked={enabled}
            className="agent-connector-switch"
            data-testid="restart-recovery-enabled-switch"
            disabled={saving || !canEditRestartSettings}
            id={toggleId}
            onChange={(event) => applyPatch({ enabled: event.target.checked })}
            role="switch"
            type="checkbox"
          />
        </SettingRow>

        {isExpert ? (
          <>
            <SettingRow
              className={cn(!enabled && "opacity-60")}
              description={t(m.freshnessWindowDescription)}
              label={t(m.freshnessWindowLabel)}
            >
              <div className="min-w-0 sm:max-w-64">
                <Select
                  align="right"
                  aria-label={t(m.freshnessWindowLabel)}
                  disabled={expertDisabled}
                  onValueChange={(value) => {
                    const parsed = Number.parseInt(value, 10);
                    if (
                      Number.isFinite(parsed) &&
                      parsed !== stalenessWindowMinutes
                    ) {
                      applyPatch({ staleness_window_minutes: parsed });
                    }
                  }}
                  value={String(stalenessWindowMinutes)}
                  variant="pill"
                >
                  {freshnessOptions.map((minutes) => (
                    <SelectItem key={minutes} value={String(minutes)}>
                      {minutes === DEFAULT_FRESHNESS_MINUTES
                        ? t(m.freshnessOptionMinutesDefault, { minutes })
                        : t(m.freshnessOptionMinutes, { minutes })}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </SettingRow>

            <SettingRow
              className={cn(!enabled && "opacity-60")}
              description={t(m.maxRetriesDescription)}
              label={t(m.maxRetriesLabel)}
            >
              <div className="min-w-0 sm:max-w-64">
                <Select
                  align="right"
                  aria-label={t(m.maxRetriesLabel)}
                  disabled={expertDisabled}
                  onValueChange={(value) => {
                    const parsed = Number.parseInt(value, 10);
                    if (Number.isFinite(parsed) && parsed !== maxAutoAttempts) {
                      applyPatch({ max_auto_attempts: parsed });
                    }
                  }}
                  value={String(maxAutoAttempts)}
                  variant="pill"
                >
                  {retryOptions.map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count === DEFAULT_MAX_RETRIES
                        ? t(m.countOptionDefault, { count })
                        : t(m.countOption, { count })}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </SettingRow>

            <SettingRow
              className={cn(!enabled && "opacity-60")}
              description={t(m.maxConcurrentDescription)}
              label={t(m.maxConcurrentLabel)}
            >
              <div className="min-w-0 sm:max-w-64">
                <Select
                  align="right"
                  aria-label={t(m.maxConcurrentLabel)}
                  disabled={expertDisabled}
                  onValueChange={(value) => {
                    const parsed = Number.parseInt(value, 10);
                    if (
                      Number.isFinite(parsed) &&
                      parsed !== maxConcurrentResumes
                    ) {
                      applyPatch({ max_concurrent_resumes: parsed });
                    }
                  }}
                  value={String(maxConcurrentResumes)}
                  variant="pill"
                >
                  {concurrentOptions.map((count) => (
                    <SelectItem key={count} value={String(count)}>
                      {count === DEFAULT_MAX_CONCURRENT
                        ? t(m.countOptionDefault, { count })
                        : t(m.countOption, { count })}
                    </SelectItem>
                  ))}
                </Select>
              </div>
            </SettingRow>

            <SettingRow
              className={cn(!enabled && "opacity-60")}
              description={t(m.manualQuitDescription)}
              label={t(m.manualQuitLabel)}
            >
              <div className="min-w-0 sm:max-w-72">
                <Select
                  align="right"
                  aria-label={t(m.manualQuitLabel)}
                  disabled={expertDisabled}
                  onValueChange={(value) => {
                    const resumeAfterQuit = value === "auto";
                    if (resumeAfterQuit !== resumeAfterManualQuit) {
                      applyPatch({
                        resume_after_manual_quit: resumeAfterQuit,
                      });
                    }
                  }}
                  value={resumeAfterManualQuit ? "auto" : "manual"}
                  variant="pill"
                >
                  <SelectItem value="manual">
                    {t(m.manualQuitOfferButton)}
                  </SelectItem>
                  <SelectItem value="auto">
                    {t(m.manualQuitAutoResume)}
                  </SelectItem>
                </Select>
              </div>
            </SettingRow>
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
