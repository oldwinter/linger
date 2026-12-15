import {
  Building03Icon,
  CheckmarkCircle02Icon,
  LockIcon,
  ShieldCheckIcon,
  Upload04Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FileDropTarget } from "@/components/ui/file-drop-target";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { parseLicenseEnvelopeText } from "./enterprise-audit-utils";
import { enterpriseMessages as m } from "./enterprise.messages";
import {
  isEnterpriseOwner,
  useInstallEnterpriseLicenseMutation,
  useUpdateEnterpriseOrganizationMutation,
  type EnterpriseLicenseDecision,
  type EnterpriseLicenseModules,
  type EnterpriseStatusResponse,
} from "./enterprise-queries";

export interface EnterpriseLicenseTabProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly status: EnterpriseStatusResponse;
  readonly canWriteOrg: boolean;
  readonly canInstallLicense: boolean;
}

function editionLabelMessage(edition: string) {
  switch (edition) {
    case "community":
      return m.editionCommunity;
    case "team":
      return m.editionTeam;
    case "enterprise":
      return m.editionEnterprise;
    case "airgap_enterprise":
      return m.editionAirgapEnterprise;
    default:
      return m.editionUnknown;
  }
}

function licenseStateMessage(state: string) {
  switch (state) {
    case "unlicensed":
      return m.stateUnlicensed;
    case "active":
      return m.stateActive;
    case "grace":
      return m.stateGrace;
    case "expired_readonly":
      return m.stateExpiredReadOnly;
    default:
      return m.stateUnknown;
  }
}

function licenseStateTone(
  state: string,
): "success" | "warning" | "danger" | "neutral" {
  switch (state) {
    case "active":
      return "success";
    case "grace":
      return "warning";
    case "expired_readonly":
      return "danger";
    case "unlicensed":
    default:
      return "neutral";
  }
}

function formatDateShort(iso: string | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().slice(0, 10);
}

function computeDaysUntil(iso: string | undefined): number | null {
  if (!iso) return null;
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return null;
  return Math.ceil((target - Date.now()) / 86_400_000);
}

const MODULE_KEYS: readonly {
  key: keyof EnterpriseLicenseModules;
  message:
    | typeof m.moduleSso
    | typeof m.moduleRbac
    | typeof m.modulePolicyLock
    | typeof m.moduleAuditExport
    | typeof m.moduleSharedInferencePool
    | typeof m.moduleLdap;
}[] = [
  { key: "sso", message: m.moduleSso },
  { key: "rbac", message: m.moduleRbac },
  { key: "policy_lock", message: m.modulePolicyLock },
  { key: "audit_export", message: m.moduleAuditExport },
  { key: "shared_inference_pool", message: m.moduleSharedInferencePool },
  { key: "ldap", message: m.moduleLdap },
];

export function EnterpriseLicenseTab({
  canInstallLicense,
  canWriteOrg,
  client,
  status,
  tenantId,
}: EnterpriseLicenseTabProps) {
  const t = useT();
  const decision: EnterpriseLicenseDecision | null | undefined = status.license;
  const effectiveModules = decision?.effective_modules ?? {};
  const org = status.organization;
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [displayName, setDisplayName] = useState(org?.display_name ?? "");
  const [fingerprint, setFingerprint] = useState(
    org?.deployment_fingerprint ?? "",
  );
  const [orgNotice, setOrgNotice] = useState<string | null>(null);
  const [orgError, setOrgError] = useState<string | null>(null);

  const [rawEnvelope, setRawEnvelope] = useState("");
  const [licenseError, setLicenseError] = useState<string | null>(null);
  const [licenseNotice, setLicenseNotice] = useState<string | null>(null);

  const updateOrg = useUpdateEnterpriseOrganizationMutation(client, tenantId);
  const installLicense = useInstallEnterpriseLicenseMutation(client, tenantId);
  const installPendingRef = useRef(false);
  const updateOrgPendingRef = useRef(false);
  const isOwner = isEnterpriseOwner(status);
  const effectiveCanWriteOrg = canWriteOrg && isOwner;
  const effectiveCanInstallLicense = canInstallLicense && isOwner;
  const isNonOwnerAdmin =
    status.caller_role === "admin" || status.caller_role === "security_admin";

  const parsedEnvelope = rawEnvelope.trim()
    ? parseLicenseEnvelopeText(rawEnvelope)
    : null;
  const seatCap = Math.max(1, decision?.effective_seat_cap ?? 1);
  const occupiedSeats = status.occupied_seats ?? 0;
  const seatPercent = Math.min(
    100,
    Math.round((occupiedSeats / seatCap) * 100),
  );
  const daysUntilExpiry = computeDaysUntil(decision?.expires_at);

  function handleLicenseFiles(files: File[]) {
    if (!effectiveCanInstallLicense) return;
    const file = files[0];
    if (!file) return;
    setLicenseError(null);
    setLicenseNotice(null);
    void file
      .text()
      .then((text) => {
        setRawEnvelope(text);
        if (!parseLicenseEnvelopeText(text)) {
          setLicenseError(t(m.licenseInvalidEnvelope));
        }
      })
      .catch((error: unknown) => {
        setLicenseError(errorMessage(error));
      });
  }

  function handleInstallLicense() {
    if (
      !effectiveCanInstallLicense ||
      installPendingRef.current ||
      installLicense.isPending
    ) {
      return;
    }
    setLicenseError(null);
    setLicenseNotice(null);
    const parsed = parseLicenseEnvelopeText(rawEnvelope);
    if (!parsed) {
      setLicenseError(t(m.licenseInvalidEnvelope));
      return;
    }
    installPendingRef.current = true;
    installLicense.mutate(parsed.envelope, {
      onSuccess: () => {
        setLicenseNotice(t(m.licenseInstalledNotice));
        setRawEnvelope("");
      },
      onError: (error) => {
        setLicenseError(errorMessage(error));
      },
      onSettled: () => {
        installPendingRef.current = false;
      },
    });
  }

  function handleSaveOrg() {
    if (
      !effectiveCanWriteOrg ||
      updateOrgPendingRef.current ||
      updateOrg.isPending
    ) {
      return;
    }
    setOrgError(null);
    setOrgNotice(null);
    const trimmedName = displayName.trim();
    if (!trimmedName) return;
    updateOrgPendingRef.current = true;
    updateOrg.mutate(
      {
        display_name: trimmedName,
        ...(fingerprint.trim()
          ? { deployment_fingerprint: fingerprint.trim() }
          : {}),
      },
      {
        onSuccess: () => {
          setOrgNotice(t(m.orgSavedNotice));
        },
        onError: (error) => {
          setOrgError(errorMessage(error));
        },
        onSettled: () => {
          updateOrgPendingRef.current = false;
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-5" data-enterprise-tab-panel="license">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t(m.customerLabel)}</p>
          <p className="mt-1 truncate text-sm font-semibold text-foreground">
            {decision?.customer_name || org?.display_name || "—"}
          </p>
          {decision?.license_id ? (
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {decision.license_id}
            </p>
          ) : null}
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t(m.editionLabel)}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <StatusPill tone="info">
              <Icon icon={ShieldCheckIcon} size={12} />
              <span>
                {t(editionLabelMessage(decision?.edition ?? "community"))}
              </span>
            </StatusPill>
            <StatusPill
              tone={licenseStateTone(decision?.state ?? "unlicensed")}
            >
              {t(licenseStateMessage(decision?.state ?? "unlicensed"))}
            </StatusPill>
          </div>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">{t(m.validityLabel)}</p>
          <p className="mt-1 font-mono text-xs font-medium tabular-nums text-foreground">
            {decision?.expires_at
              ? t(m.validityRange, {
                  from: formatDateShort(decision.not_before),
                  to: formatDateShort(decision.expires_at),
                })
              : t(m.validityUnset)}
          </p>
          {daysUntilExpiry !== null ? (
            <p className="mt-1 text-xs tabular-nums text-muted-foreground">
              {daysUntilExpiry >= 0
                ? t(m.daysRemainingLabel, { days: daysUntilExpiry })
                : t(m.expiredLabel)}
            </p>
          ) : null}
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">
            {t(m.signingKeyLabel)}
          </p>
          <p className="mt-1 truncate font-mono text-xs font-medium text-foreground">
            {decision?.key_id || "—"}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t(m.nodeCapSummary, {
              count: decision?.effective_max_inference_nodes ?? 0,
            })}
          </p>
        </div>
      </div>

      <SettingsGroup
        label={t(m.seatUsageHeading)}
        meta={t(m.seatUsagePercent, { percent: seatPercent })}
      >
        <SettingsRow>
          <div className="flex w-full flex-col gap-2 py-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium tabular-nums text-app-ink">
                {t(m.seatUsageSummary, { used: occupiedSeats, cap: seatCap })}
              </span>
              <span className="font-mono tabular-nums text-muted-foreground">
                {t(m.seatUsagePercent, { percent: seatPercent })}
              </span>
            </div>
            <div
              aria-label={t(m.seatUsageHeading)}
              aria-valuemax={seatCap}
              aria-valuemin={0}
              aria-valuenow={occupiedSeats}
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
            >
              <div
                className={
                  seatPercent >= 90
                    ? "h-full rounded-full bg-destructive"
                    : "h-full rounded-full bg-primary"
                }
                style={{ width: `${String(seatPercent)}%` }}
              />
            </div>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t(m.modulesHeading)}>
        <SettingsRow>
          <div className="grid w-full grid-cols-1 gap-2 py-1 sm:grid-cols-2 lg:grid-cols-3">
            {MODULE_KEYS.map(({ key, message }) => {
              const enabled = Boolean(effectiveModules[key]);
              return (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-3 py-2"
                  data-enterprise-module={key}
                  key={key}
                >
                  <span className="truncate text-xs font-medium text-app-ink">
                    {t(message)}
                  </span>
                  <StatusPill tone={enabled ? "success" : "neutral"}>
                    <Icon
                      icon={enabled ? CheckmarkCircle02Icon : LockIcon}
                      size={12}
                    />
                    <span>{t(enabled ? m.moduleEnabled : m.moduleLocked)}</span>
                  </StatusPill>
                </div>
              );
            })}
          </div>
        </SettingsRow>
      </SettingsGroup>

      {org && (effectiveCanWriteOrg || isNonOwnerAdmin) ? (
        <SettingsGroup label={t(m.orgSummaryHeading)}>
          <SettingsRow icon={<Icon icon={Building03Icon} size={16} />}>
            <div className="flex w-full flex-col gap-3 py-1">
              {!effectiveCanWriteOrg ? (
                <div data-enterprise-owner-only-notice="organization">
                  <FormFeedback tone="info">
                    {t(m.orgOwnerOnlyNotice)}
                  </FormFeedback>
                </div>
              ) : null}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  disabled={!effectiveCanWriteOrg}
                  label={t(m.organizationNameLabel)}
                  onChange={(event) => setDisplayName(event.target.value)}
                  value={displayName}
                />
                <Field
                  disabled={!effectiveCanWriteOrg}
                  label={t(m.deploymentFingerprintLabel)}
                  onChange={(event) => setFingerprint(event.target.value)}
                  value={fingerprint}
                />
              </div>
              {orgError ? (
                <FormFeedback tone="danger">{orgError}</FormFeedback>
              ) : null}
              {orgNotice ? (
                <FormFeedback tone="info">{orgNotice}</FormFeedback>
              ) : null}
              <div className="flex justify-end">
                <Button
                  data-enterprise-save-org="true"
                  disabled={
                    !effectiveCanWriteOrg ||
                    !displayName.trim() ||
                    updateOrg.isPending
                  }
                  loading={updateOrg.isPending}
                  onClick={handleSaveOrg}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.orgUpdateAction)}
                </Button>
              </div>
            </div>
          </SettingsRow>
        </SettingsGroup>
      ) : null}

      {effectiveCanInstallLicense || isNonOwnerAdmin ? (
        <SettingsGroup label={t(m.licenseUploadHeading)}>
          <SettingsRow>
            <FileDropTarget
              canAccept={() =>
                effectiveCanInstallLicense && !installLicense.isPending
              }
              className="relative flex w-full flex-col gap-3 py-2"
              onFiles={(files) => handleLicenseFiles(files)}
              outlined
              subtitle={t(m.licenseDropSubtitle)}
              testId="enterprise-license-dropzone"
              title={t(m.licenseDropTitle)}
            >
              {!effectiveCanInstallLicense ? (
                <div data-enterprise-owner-only-notice="license">
                  <FormFeedback tone="info">
                    {t(m.licenseOwnerOnlyNotice)}
                  </FormFeedback>
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {t(m.licenseUploadDescription)}
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  accept=".lingerx-license,.json,application/json"
                  className="hidden"
                  data-testid="enterprise-license-file-input"
                  disabled={!effectiveCanInstallLicense}
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    if (files.length > 0) handleLicenseFiles(files);
                    event.target.value = "";
                  }}
                  ref={fileInputRef}
                  type="file"
                />
                <Button
                  disabled={
                    !effectiveCanInstallLicense || installLicense.isPending
                  }
                  onClick={() => fileInputRef.current?.click()}
                  size="compact"
                  tone="secondary"
                >
                  <Icon icon={Upload04Icon} size={14} />
                  {t(m.licenseChooseFile)}
                </Button>
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="enterprise-license-envelope-json"
                >
                  {t(m.licensePasteLabel)}
                </label>
                <textarea
                  className="min-h-24 w-full resize-y rounded-lg border border-border bg-background p-3 font-mono text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
                  disabled={!effectiveCanInstallLicense}
                  id="enterprise-license-envelope-json"
                  onChange={(event) => {
                    setRawEnvelope(event.target.value);
                    setLicenseError(null);
                    setLicenseNotice(null);
                  }}
                  placeholder={t(m.licensePastePlaceholder)}
                  value={rawEnvelope}
                />
              </div>

              {parsedEnvelope ? (
                <div
                  className="rounded-lg border border-border/80 bg-muted/40 px-3 py-2 text-xs text-app-ink"
                  data-enterprise-license-preview="true"
                >
                  {t(m.licensePreviewSummary, {
                    keyId: parsedEnvelope.envelope.key_id,
                    customer:
                      parsedEnvelope.payloadPreview?.customer_name ?? "—",
                    edition: parsedEnvelope.payloadPreview?.edition ?? "—",
                  })}
                </div>
              ) : null}

              {licenseError ? (
                <FormFeedback tone="danger">{licenseError}</FormFeedback>
              ) : null}
              {licenseNotice ? (
                <FormFeedback tone="info">{licenseNotice}</FormFeedback>
              ) : null}

              <div className="flex justify-end">
                <Button
                  data-enterprise-install-license="true"
                  disabled={
                    !effectiveCanInstallLicense ||
                    !rawEnvelope.trim() ||
                    installLicense.isPending
                  }
                  loading={installLicense.isPending}
                  onClick={handleInstallLicense}
                  size="compact"
                  tone="primary"
                >
                  {installLicense.isPending
                    ? t(m.licenseInstallingAction)
                    : t(m.licenseInstallAction)}
                </Button>
              </div>
            </FileDropTarget>
          </SettingsRow>
        </SettingsGroup>
      ) : null}
    </div>
  );
}
