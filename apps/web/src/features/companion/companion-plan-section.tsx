import {
  CheckmarkCircle02Icon,
  RefreshIcon,
  ServerStack01Icon,
  Shield01Icon,
  Ticket01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { pairedPhonesQueryOptions } from "@/features/settings/phone-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { formatDateTime } from "@/lib/date-format";

import { companionMessages as m } from "./companion.messages";
import { formatCompanionError } from "./companion-error";
import {
  formatCompanionBytes,
  invalidateCompanionQueries,
  redeemCompanionEntitlement,
  refreshCompanionEntitlement,
  updateCompanionConfig,
  type CompanionEntitlement,
  type CompanionMode,
  type CompanionStatus,
} from "./companion-queries";
import {
  CompanionCard,
  CompanionMetaRow,
  CompanionSection,
} from "./companion-ui";

function entitlementBadge(
  entitlement: CompanionEntitlement | null | undefined,
) {
  if (entitlement?.state === "grace_period") {
    return { text: m.planBadgeGracePeriod, tone: "warning" as const };
  }
  if (entitlement?.state === "expired") {
    return { text: m.planBadgeExpired, tone: "danger" as const };
  }
  switch (entitlement?.plan) {
    case "self_hosted":
      return { text: m.planBadgeSelfHosted, tone: "success" as const };
    case "companion_pro":
      return { text: m.planBadgeCompanionPro, tone: "info" as const };
    case "companion_sync":
      return { text: m.planBadgeCompanionSync, tone: "info" as const };
    default:
      return { text: m.planBadgeFree, tone: "neutral" as const };
  }
}

function quotaPercent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

export function CompanionPlanSection({
  expert,
  status,
  tenantId,
}: {
  expert: boolean;
  status: CompanionStatus;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();

  const phonesQuery = useQuery(pairedPhonesQueryOptions(client));
  const pairedDevices = Array.isArray(phonesQuery.data?.items)
    ? phonesQuery.data.items.filter(
        (phone): phone is NonNullable<typeof phone> =>
          Boolean(phone && typeof phone === "object"),
      )
    : [];
  const pairedDeviceCount = pairedDevices.length;
  const gardens = Array.isArray(status.gardens)
    ? status.gardens.filter((garden): garden is NonNullable<typeof garden> =>
        Boolean(garden && typeof garden === "object"),
      )
    : [];
  const activeGardenCount = gardens.filter(
    (garden) => garden.status === "published",
  ).length;

  const [modeDraft, setModeDraft] = useState<CompanionMode>(
    status.mode ?? "local_only",
  );
  const [endpointDraft, setEndpointDraft] = useState(status.endpoint_url ?? "");
  const [deviceNameDraft, setDeviceNameDraft] = useState(
    status.device_name ?? "",
  );
  const [pubKeyDraft, setPubKeyDraft] = useState(
    status.custom_entitlement_public_key ?? "",
  );
  const [voucherCode, setVoucherCode] = useState("");
  const [offlineToken, setOfflineToken] = useState("");
  const [configSavedNotice, setConfigSavedNotice] = useState(false);
  const [redeemNotice, setRedeemNotice] = useState(false);
  const saveConfigInFlightRef = useRef(false);
  const refreshEntitlementInFlightRef = useRef(false);
  const redeemInFlightRef = useRef(false);

  useEffect(() => {
    setModeDraft(status.mode ?? "local_only");
    setEndpointDraft(status.endpoint_url ?? "");
    setDeviceNameDraft(status.device_name ?? "");
    setPubKeyDraft(status.custom_entitlement_public_key ?? "");
  }, [
    status.custom_entitlement_public_key,
    status.device_name,
    status.endpoint_url,
    status.mode,
  ]);

  const saveConfigMutation = useMutation({
    mutationFn: () =>
      updateCompanionConfig(client, tenantId, {
        custom_entitlement_public_key: pubKeyDraft.trim(),
        device_name: deviceNameDraft.trim() || undefined,
        endpoint_url: endpointDraft.trim(),
        mode: modeDraft,
      }),
    onMutate: () => {
      setConfigSavedNotice(false);
    },
    onSuccess: () => {
      setConfigSavedNotice(true);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      saveConfigInFlightRef.current = false;
    },
  });

  const refreshEntitlementMutation = useMutation({
    mutationFn: () => refreshCompanionEntitlement(client, tenantId),
    onSuccess: () => void invalidateCompanionQueries(queryClient, tenantId),
    onSettled: () => {
      refreshEntitlementInFlightRef.current = false;
    },
  });

  const redeemMutation = useMutation({
    mutationFn: (payload: { code?: string; token?: string }) =>
      redeemCompanionEntitlement(client, tenantId, payload),
    onMutate: () => {
      setRedeemNotice(false);
    },
    onSuccess: () => {
      setVoucherCode("");
      setOfflineToken("");
      setRedeemNotice(true);
      void invalidateCompanionQueries(queryClient, tenantId);
    },
    onSettled: () => {
      redeemInFlightRef.current = false;
    },
  });

  function handleSaveConfig() {
    if (saveConfigInFlightRef.current || saveConfigMutation.isPending) return;
    saveConfigInFlightRef.current = true;
    saveConfigMutation.mutate();
  }

  function handleRefreshEntitlement() {
    if (
      refreshEntitlementInFlightRef.current ||
      refreshEntitlementMutation.isPending
    ) {
      return;
    }
    refreshEntitlementInFlightRef.current = true;
    refreshEntitlementMutation.mutate();
  }

  function handleRedeem(payload: { code?: string; token?: string }) {
    if (redeemInFlightRef.current || redeemMutation.isPending) return;
    redeemInFlightRef.current = true;
    redeemMutation.mutate(payload);
  }

  const entitlement = status.entitlement ?? null;
  const entitlementFeatures = Array.isArray(entitlement?.features)
    ? entitlement.features.filter(
        (feature): feature is string => typeof feature === "string",
      )
    : [];
  const badge = entitlementBadge(entitlement);
  const quotas = {
    max_devices: entitlement?.quotas?.max_devices ?? 0,
    max_gardens: entitlement?.quotas?.max_gardens ?? 0,
    snapshot_retention_days: entitlement?.quotas?.snapshot_retention_days ?? 0,
    sync_storage_bytes: entitlement?.quotas?.sync_storage_bytes ?? 0,
  };
  const storageUsedBytesRaw = (
    status as CompanionStatus & { readonly sync_storage_used_bytes?: unknown }
  ).sync_storage_used_bytes;
  const storageUsedBytes =
    typeof storageUsedBytesRaw === "number" &&
    Number.isFinite(storageUsedBytesRaw) &&
    storageUsedBytesRaw >= 0
      ? storageUsedBytesRaw
      : null;
  const storagePct =
    storageUsedBytes !== null
      ? quotaPercent(storageUsedBytes, quotas.sync_storage_bytes)
      : null;
  const devicePct = quotaPercent(pairedDeviceCount, quotas.max_devices);
  const gardenPct = quotaPercent(activeGardenCount, quotas.max_gardens);
  const voucherRedeemUnavailable =
    status.mode === "local_only" || !status.configured;

  return (
    <CompanionSection
      description={t(m.planSectionDescription)}
      meta={<StatusPill tone={badge.tone}>{t(badge.text)}</StatusPill>}
      title={t(m.planSectionTitle)}
    >
      <CompanionCard>
        <div
          className="flex items-start gap-3 px-4 py-3"
          data-testid="companion-free-promise"
        >
          <span className="flex size-8 shrink-0 items-center justify-center text-app-success">
            <Icon icon={CheckmarkCircle02Icon} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(m.planFreePromiseTitle)}
            </p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {t(m.planFreePromiseBody)}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 px-4 py-3 sm:grid-cols-2">
          <div
            className="flex flex-col justify-center space-y-1.5 rounded-xl border border-border bg-muted/40 p-3"
            data-testid="companion-quota-storage"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t(m.planQuotaStorage)}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {quotas.sync_storage_bytes > 0
                  ? storageUsedBytes !== null
                    ? `${formatCompanionBytes(storageUsedBytes)} / ${formatCompanionBytes(quotas.sync_storage_bytes)}`
                    : formatCompanionBytes(quotas.sync_storage_bytes)
                  : entitlement?.plan === "self_hosted"
                    ? t(m.planQuotaUnlimited)
                    : "0 B"}
              </span>
            </div>
            {storagePct !== null ? (
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                data-quota-progress-bar=""
              >
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${storagePct}%` }}
                />
              </div>
            ) : null}
          </div>

          <div
            className="flex flex-col justify-center space-y-1.5 rounded-xl border border-border bg-muted/40 p-3"
            data-testid="companion-quota-devices"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t(m.planQuotaDevices)}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {quotas.max_devices > 0
                  ? t(m.planQuotaCount, {
                      limit: quotas.max_devices,
                      used: pairedDeviceCount,
                    })
                  : t(m.planQuotaUnlimited)}
              </span>
            </div>
            {quotas.max_devices > 0 ? (
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                data-quota-progress-bar=""
              >
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${devicePct}%` }}
                />
              </div>
            ) : null}
          </div>

          <div
            className="flex flex-col justify-center space-y-1.5 rounded-xl border border-border bg-muted/40 p-3"
            data-testid="companion-quota-gardens"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t(m.planQuotaGardens)}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {quotas.max_gardens > 0
                  ? t(m.planQuotaCount, {
                      limit: quotas.max_gardens,
                      used: activeGardenCount,
                    })
                  : entitlement?.plan === "self_hosted"
                    ? t(m.planQuotaUnlimited)
                    : "0"}
              </span>
            </div>
            {quotas.max_gardens > 0 ? (
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                data-quota-progress-bar=""
              >
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${gardenPct}%` }}
                />
              </div>
            ) : null}
          </div>

          <div
            className="flex flex-col justify-center space-y-1.5 rounded-xl border border-border bg-muted/40 p-3"
            data-testid="companion-quota-retention"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">
                {t(m.planQuotaRetention)}
              </span>
              <span className="font-medium text-foreground tabular-nums">
                {quotas.snapshot_retention_days > 0
                  ? t(m.planQuotaRetentionDays, {
                      count: quotas.snapshot_retention_days,
                    })
                  : t(m.planQuotaUnlimited)}
              </span>
            </div>
          </div>
        </div>
      </CompanionCard>

      {expert ? (
        <CompanionCard>
          <div className="space-y-3 px-4 py-3">
            <div className="flex items-center gap-2">
              <Icon
                className="text-muted-foreground"
                icon={ServerStack01Icon}
                size={16}
              />
              <h3 className="text-sm font-medium text-foreground">
                {t(m.planEndpointHeading)}
              </h3>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <span className="block text-sm font-medium text-foreground">
                  {t(m.planModeLabel)}
                </span>
                <Select
                  aria-label={t(m.planModeLabel)}
                  className="w-full"
                  onValueChange={(value) => {
                    saveConfigMutation.reset();
                    setConfigSavedNotice(false);
                    setModeDraft(value as CompanionMode);
                  }}
                  value={modeDraft}
                >
                  <SelectItem value="local_only">
                    {t(m.planModeLocalOnly)}
                  </SelectItem>
                  <SelectItem value="self_hosted">
                    {t(m.planModeSelfHosted)}
                  </SelectItem>
                  <SelectItem value="official">
                    {t(m.planModeOfficial)}
                  </SelectItem>
                </Select>
              </div>

              <Field
                label={t(m.planDeviceNameLabel)}
                onChange={(event) => {
                  saveConfigMutation.reset();
                  setConfigSavedNotice(false);
                  setDeviceNameDraft(event.target.value);
                }}
                placeholder={t(m.planDeviceNamePlaceholder)}
                type="text"
                value={deviceNameDraft}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label={t(m.planEndpointUrlLabel)}
                onChange={(event) => {
                  saveConfigMutation.reset();
                  setConfigSavedNotice(false);
                  setEndpointDraft(event.target.value);
                }}
                placeholder={t(m.planEndpointUrlPlaceholder)}
                type="url"
                value={endpointDraft}
              />
              <Field
                label={t(m.planPubKeyPinLabel)}
                onChange={(event) => {
                  saveConfigMutation.reset();
                  setConfigSavedNotice(false);
                  setPubKeyDraft(event.target.value);
                }}
                placeholder={t(m.planPubKeyPinPlaceholder)}
                type="text"
                value={pubKeyDraft}
              />
            </div>

            {saveConfigMutation.isError ? (
              <FormFeedback tone="danger">
                {formatCompanionError(saveConfigMutation.error, t)}
              </FormFeedback>
            ) : null}
            {configSavedNotice ? (
              <FormFeedback tone="success">{t(m.planConfigSaved)}</FormFeedback>
            ) : null}

            <div className="flex justify-end">
              <Button
                loading={saveConfigMutation.isPending}
                onClick={handleSaveConfig}
                size="compact"
                tone="primary"
              >
                {t(m.planSaveConfigAction)}
              </Button>
            </div>
          </div>
        </CompanionCard>
      ) : null}

      {expert ? (
        <CompanionCard>
          <div className="space-y-3 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Icon
                  className="text-muted-foreground"
                  icon={Shield01Icon}
                  size={16}
                />
                <h3 className="text-sm font-medium text-foreground">
                  {t(m.planEntitlementInspectorHeading)}
                </h3>
              </div>
              <Button
                disabled={status.air_gapped || status.mode === "local_only"}
                loading={refreshEntitlementMutation.isPending}
                onClick={handleRefreshEntitlement}
                size="compact"
                tone="ghost"
              >
                <Icon icon={RefreshIcon} size={13} />
                <span>{t(m.planEntitlementRefreshAction)}</span>
              </Button>
            </div>

            <CompanionMetaRow>
              <StatusPill tone={badge.tone}>{t(badge.text)}</StatusPill>
              {entitlement?.key_id ? (
                <span className="font-mono">
                  {t(m.planEntitlementKeyId, { keyId: entitlement.key_id })}
                </span>
              ) : null}
              {entitlement?.expires_at ? (
                <span>
                  {t(m.planEntitlementExpires, {
                    time: formatDateTime(
                      entitlement.expires_at,
                      undefined,
                      formatLocale(),
                    ),
                  })}
                </span>
              ) : null}
              {entitlement?.grace_until ? (
                <span>
                  {t(m.planEntitlementGraceUntil, {
                    time: formatDateTime(
                      entitlement.grace_until,
                      undefined,
                      formatLocale(),
                    ),
                  })}
                </span>
              ) : null}
            </CompanionMetaRow>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {t(m.planEntitlementFeaturesLabel)}
              </p>
              {entitlementFeatures.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5">
                  {entitlementFeatures.map((feature) => (
                    <li
                      className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground"
                      key={feature}
                    >
                      {feature}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {t(m.planEntitlementNoFeatures)}
                </p>
              )}
            </div>

            {refreshEntitlementMutation.isError ? (
              <FormFeedback tone="danger">
                {formatCompanionError(refreshEntitlementMutation.error, t)}
              </FormFeedback>
            ) : null}
          </div>

          <div className="space-y-3 px-4 py-3">
            <div className="flex items-center gap-2">
              <Icon
                className="text-muted-foreground"
                icon={Ticket01Icon}
                size={16}
              />
              <h3 className="text-sm font-medium text-foreground">
                {t(m.planRedeemHeading)}
              </h3>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <Field
                  className="flex-1"
                  label={t(m.planRedeemCodeLabel)}
                  onChange={(event) => {
                    redeemMutation.reset();
                    setRedeemNotice(false);
                    setVoucherCode(event.target.value);
                  }}
                  placeholder={t(m.planRedeemCodePlaceholder)}
                  type="text"
                  value={voucherCode}
                />
                <Button
                  disabled={
                    status.air_gapped ||
                    voucherRedeemUnavailable ||
                    voucherCode.trim().length === 0 ||
                    redeemMutation.isPending
                  }
                  loading={redeemMutation.isPending}
                  onClick={() => handleRedeem({ code: voucherCode.trim() })}
                  size="compact"
                  tone="primary"
                >
                  {t(m.planRedeemCodeAction)}
                </Button>
              </div>
              {voucherRedeemUnavailable ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(m.planRedeemCodeLocalOnlyHint)}
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field
                className="flex-1"
                label={t(m.planRedeemTokenLabel)}
                onChange={(event) => {
                  redeemMutation.reset();
                  setRedeemNotice(false);
                  setOfflineToken(event.target.value);
                }}
                placeholder={t(m.planRedeemTokenPlaceholder)}
                type="text"
                value={offlineToken}
              />
              <Button
                disabled={
                  offlineToken.trim().length < 16 || redeemMutation.isPending
                }
                loading={redeemMutation.isPending}
                onClick={() => handleRedeem({ token: offlineToken.trim() })}
                size="compact"
                tone="secondary"
              >
                {t(m.planRedeemTokenAction)}
              </Button>
            </div>

            {redeemMutation.isError ? (
              <FormFeedback tone="danger">
                {formatCompanionError(redeemMutation.error, t)}
              </FormFeedback>
            ) : null}
            {redeemNotice ? (
              <FormFeedback tone="success">
                {t(m.planRedeemSuccess)}
              </FormFeedback>
            ) : null}
          </div>
        </CompanionCard>
      ) : null}
    </CompanionSection>
  );
}
