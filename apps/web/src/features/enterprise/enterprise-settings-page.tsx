import {
  Building03Icon,
  LockIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { EnterpriseAuditTab } from "./enterprise-audit-tab";
import { EnterpriseIdentityTab } from "./enterprise-identity-tab";
import { EnterpriseInferenceTab } from "./enterprise-inference-tab";
import { EnterpriseLicenseTab } from "./enterprise-license-tab";
import { enterpriseMessages as m } from "./enterprise.messages";
import { EnterprisePolicyTab } from "./enterprise-policy-tab";
import { TeamBotsPanel } from "@/features/team-bots/team-bots-page";
import {
  canEditEnterpriseOrganization,
  canInstallEnterpriseLicense,
  canMutateEnterpriseConsole,
  canViewEnterpriseConsole,
  enterpriseStatusQueryOptions,
  isEnterpriseAuditorOnly,
  isEnterpriseOwner,
} from "./enterprise-queries";

type EnterpriseConsoleTab =
  | "license"
  | "identity"
  | "policy"
  | "audit"
  | "inference"
  | "team-bots";

function parseTab(raw: string | null): EnterpriseConsoleTab {
  if (
    raw === "license" ||
    raw === "identity" ||
    raw === "policy" ||
    raw === "audit" ||
    raw === "inference" ||
    raw === "team-bots"
  ) {
    return raw;
  }
  return "license";
}

function formatDateShort(iso: string | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toISOString().slice(0, 10);
}

/**
 * Lazy-loaded On-Premises Enterprise Security Console mounted at
 * `/t/:tenantId/settings/enterprise`.
 */
export function EnterpriseSettingsPage() {
  const t = useT();
  const { tenantId = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { client } = useTeamHubRuntime();

  const activeTab = parseTab(searchParams.get("tab"));
  const statusQuery = useQuery({
    ...enterpriseStatusQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });

  const status = statusQuery.data;

  const tabs: readonly SegmentedTab<EnterpriseConsoleTab>[] = [
    { id: "license", label: t(m.tabLicense) },
    { id: "identity", label: t(m.tabIdentity) },
    { id: "policy", label: t(m.tabPolicy) },
    { id: "audit", label: t(m.tabAudit) },
    { id: "inference", label: t(m.tabInference) },
    { id: "team-bots", label: t(m.tabTeamBots) },
  ];

  function handleSelectTab(nextTab: EnterpriseConsoleTab) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", nextTab);
        return next;
      },
      { replace: true },
    );
  }

  if (statusQuery.isLoading) {
    return (
      <div
        aria-busy="true"
        aria-label={t(m.loading)}
        className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-6"
        data-enterprise-console-loading="true"
        role="status"
      >
        <span className="sr-only">{t(m.loading)}…</span>
        <Skeleton className="h-10 w-72 rounded-xl" />
        <Skeleton className="h-32 w-full rounded-2xl" />
        <Skeleton className="h-64 w-full rounded-2xl" />
      </div>
    );
  }

  if (statusQuery.isError) {
    return (
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 pb-6">
        <FormFeedback tone="danger">
          {errorMessage(statusQuery.error) || t(m.loadError)}
        </FormFeedback>
        <div>
          <Button
            onClick={() => void statusQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryAction)}
          </Button>
        </div>
      </div>
    );
  }

  if (!status || !status.enterprise_mode) {
    return (
      <section
        className="mx-auto flex w-full max-w-5xl flex-col items-center gap-2 rounded-2xl border border-border bg-card p-6 text-center"
        data-enterprise-console-disabled="true"
      >
        <Icon icon={Building03Icon} size={24} />
        <h1 className="text-lg font-semibold text-foreground">
          {t(m.notEnabledTitle)}
        </h1>
        <p className="max-w-md text-sm text-muted-foreground">
          {t(m.notEnabledDescription)}
        </p>
      </section>
    );
  }

  if (!canViewEnterpriseConsole(status)) {
    return (
      <section
        className="mx-auto flex w-full max-w-5xl flex-col items-center gap-2 rounded-2xl border border-border bg-card p-6 text-center"
        data-enterprise-console-forbidden="true"
      >
        <Icon icon={LockIcon} size={24} />
        <h1 className="text-lg font-semibold text-foreground">
          {t(m.accessDeniedTitle)}
        </h1>
        <p className="max-w-md text-sm text-muted-foreground">
          {t(m.accessDeniedDescription)}
        </p>
      </section>
    );
  }

  const isAuditor = isEnterpriseAuditorOnly(status.caller_role);
  const isOwner = isEnterpriseOwner(status);
  const canWrite = canMutateEnterpriseConsole(status);
  const canWriteOrg = canEditEnterpriseOrganization(status);
  const canInstall = canInstallEnterpriseLicense(status);
  const decision = status.license ?? null;

  return (
    <div
      className="mx-auto flex min-h-0 w-full max-w-5xl flex-col gap-5 pb-6"
      data-enterprise-console-page="true"
      data-enterprise-role={status.caller_role ?? ""}
    >
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl text-foreground">{t(m.pageTitle)}</h1>
            {status.strict_airgap ? (
              <StatusPill tone="info">
                <Icon icon={ShieldCheckIcon} size={13} />
                <span>{t(m.strictAirgapBadge)}</span>
              </StatusPill>
            ) : null}
            {isAuditor ? (
              <StatusPill tone="neutral">
                <Icon icon={LockIcon} size={13} />
                <span>{t(m.auditorReadOnlyBadge)}</span>
              </StatusPill>
            ) : null}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(m.pageDescription)}
          </p>
        </div>

        <Button
          loading={statusQuery.isFetching}
          onClick={() => void statusQuery.refetch()}
          size="compact"
          tone="secondary"
        >
          {statusQuery.isFetching ? null : (
            <Icon icon={RefreshIcon} size={14} />
          )}
          {t(m.refreshAction)}
        </Button>
      </header>

      {decision?.clock_rollback_detected ? (
        <div data-enterprise-clock-rollback-banner="true">
          <FormFeedback tone="danger">
            {t(m.licenseClockRollbackBanner, {
              seconds: decision.clock_rollback_seconds ?? 0,
            })}
          </FormFeedback>
        </div>
      ) : null}

      {decision?.state === "expired_readonly" ? (
        <div data-enterprise-license-expired-banner="true">
          <FormFeedback tone="danger">
            <span className="inline-flex items-center gap-2">
              <Icon icon={ShieldAlertIcon} size={15} />
              <span>{t(m.licenseExpiredBanner)}</span>
            </span>
          </FormFeedback>
        </div>
      ) : null}

      {decision?.state === "grace" ? (
        <div
          className="rounded-xl border border-border bg-muted/50 px-4 py-3 text-xs text-app-warning"
          data-enterprise-license-grace-banner="true"
          role="status"
        >
          {t(m.licenseGraceBanner, {
            days: decision.grace_days_remaining ?? 0,
            date: formatDateShort(decision.grace_ends_at),
          })}
        </div>
      ) : null}

      {(decision?.state ?? "unlicensed") === "unlicensed" ? (
        <div data-enterprise-license-unlicensed-banner="true">
          <FormFeedback tone="info">
            {t(m.licenseUnlicensedBanner)}
          </FormFeedback>
        </div>
      ) : null}

      {isAuditor ? (
        <div data-enterprise-auditor-banner="true">
          <FormFeedback tone="info">{t(m.auditorReadOnlyBanner)}</FormFeedback>
        </div>
      ) : null}

      <SegmentedTabs
        className="flex-wrap sm:flex-nowrap"
        items={tabs}
        label={t(m.tabsAria)}
        onChange={handleSelectTab}
        value={activeTab}
      />

      {activeTab === "license" ? (
        <EnterpriseLicenseTab
          canInstallLicense={canInstall}
          canWriteOrg={canWriteOrg}
          client={client}
          key={tenantId}
          status={status}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "identity" ? (
        <EnterpriseIdentityTab
          canWrite={canWrite}
          client={client}
          isOwner={isOwner}
          key={tenantId}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "policy" ? (
        <EnterprisePolicyTab
          canWrite={canWrite}
          client={client}
          key={tenantId}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "audit" ? (
        <EnterpriseAuditTab
          client={client}
          key={tenantId}
          status={status}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "inference" ? (
        <EnterpriseInferenceTab
          canWrite={canWrite}
          client={client}
          key={tenantId}
          tenantId={tenantId}
        />
      ) : null}

      {activeTab === "team-bots" ? (
        <TeamBotsPanel
          canWrite={canWrite}
          client={client}
          isAuditor={isAuditor}
          key={tenantId}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}
