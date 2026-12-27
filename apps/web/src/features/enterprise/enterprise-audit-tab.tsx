import {
  CheckmarkCircle02Icon,
  Copy01Icon,
  Download04Icon,
  FileLockedIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import {
  formatAdaptiveTimestamp,
  formatDateTime,
  parseValidTimestamp,
} from "@/lib/date-format";
import { formatBytes } from "@/lib/format-bytes";

import {
  buildAuditExportCsv,
  buildComplianceHtmlCertificate,
  buildOfflineAuditVerifyCommand,
  evaluateAuditCompliance,
  triggerEnterpriseFileDownload,
  verifyAuditEventChain,
  type AuditChainVerification,
  type ComplianceVerdict,
} from "./enterprise-audit-utils";
import { enterpriseMessages as m } from "./enterprise.messages";
import {
  enterpriseAuditEventsQueryOptions,
  useExportEnterpriseAuditReportMutation,
  type EnterpriseAuditCategory,
  type EnterpriseAuditOutcome,
  type EnterpriseStatusResponse,
} from "./enterprise-queries";

export interface EnterpriseAuditTabProps {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly status: EnterpriseStatusResponse;
}

const AUDIT_CATEGORIES: readonly EnterpriseAuditCategory[] = [
  "auth",
  "rbac",
  "license",
  "policy",
  "inference",
  "audit",
  "session",
  "system",
];

const AUDIT_OUTCOMES: readonly EnterpriseAuditOutcome[] = [
  "success",
  "denied",
  "failure",
  "warning",
];

function isAuditCategory(value: string): value is EnterpriseAuditCategory {
  return (AUDIT_CATEGORIES as readonly string[]).includes(value);
}

function isAuditOutcome(value: string): value is EnterpriseAuditOutcome {
  return (AUDIT_OUTCOMES as readonly string[]).includes(value);
}

function categoryMessage(category: string) {
  switch (category) {
    case "auth":
      return m.auditCategoryAuth;
    case "rbac":
      return m.auditCategoryRbac;
    case "license":
      return m.auditCategoryLicense;
    case "policy":
      return m.auditCategoryPolicy;
    case "inference":
      return m.auditCategoryInference;
    case "audit":
      return m.auditCategoryAudit;
    case "session":
      return m.auditCategorySession;
    case "system":
      return m.auditCategorySystem;
    default:
      return m.auditCategoryUnknown;
  }
}

function outcomeMessage(outcome: string) {
  switch (outcome) {
    case "success":
      return m.auditOutcomeSuccess;
    case "denied":
      return m.auditOutcomeDenied;
    case "failure":
      return m.auditOutcomeFailure;
    case "warning":
      return m.auditOutcomeWarning;
    default:
      return m.auditOutcomeUnknown;
  }
}

function outcomeTone(
  outcome: string,
): "success" | "danger" | "warning" | "neutral" {
  switch (outcome) {
    case "success":
      return "success";
    case "denied":
    case "failure":
      return "danger";
    case "warning":
      return "warning";
    default:
      return "neutral";
  }
}

function boundaryMessage(domainClass: string) {
  switch (domainClass) {
    case "loopback":
      return m.auditBoundaryLoopback;
    case "private_lan":
      return m.auditBoundaryPrivateLan;
    case "allowlisted":
      return m.auditBoundaryAllowlisted;
    case "internet":
    case "metadata_blocked":
      return m.auditBoundaryInternet;
    default:
      return null;
  }
}

function verdictTone(
  verdict: ComplianceVerdict,
): "success" | "warning" | "danger" {
  switch (verdict) {
    case "ZERO_EXFILTRATION_VERIFIED":
      return "success";
    case "CONTROLLED_EGRESS_COMPLIANT":
      return "warning";
    case "CHAIN_INTEGRITY_VIOLATION":
      return "danger";
  }
}

function verdictLabel(verdict: ComplianceVerdict) {
  switch (verdict) {
    case "ZERO_EXFILTRATION_VERIFIED":
      return m.verdictZeroExfiltration;
    case "CONTROLLED_EGRESS_COMPLIANT":
      return m.verdictControlledEgress;
    case "CHAIN_INTEGRITY_VIOLATION":
      return m.verdictChainViolation;
  }
}

export function EnterpriseAuditTab({
  client,
  status,
  tenantId,
}: EnterpriseAuditTabProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [outcomeFilter, setOutcomeFilter] = useState("all");
  const [boundaryFilter, setBoundaryFilter] = useState("all");
  const [actionFilter, setActionFilter] = useState("");
  const [verifiedSnapshot, setVerifiedSnapshot] =
    useState<AuditChainVerification | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [cmdCopied, setCmdCopied] = useState(false);

  const hasServerFilter =
    (categoryFilter !== "all" && isAuditCategory(categoryFilter)) ||
    (outcomeFilter !== "all" && isAuditOutcome(outcomeFilter)) ||
    actionFilter.trim().length > 0;
  const hasActiveFilter = hasServerFilter || boundaryFilter !== "all";

  const fullChainQuery = useQuery(
    enterpriseAuditEventsQueryOptions(client, tenantId, {
      limit: 200,
    }),
  );

  const filteredEventsQuery = useQuery({
    ...enterpriseAuditEventsQueryOptions(client, tenantId, {
      ...(categoryFilter !== "all" && isAuditCategory(categoryFilter)
        ? { category: categoryFilter }
        : {}),
      ...(outcomeFilter !== "all" && isAuditOutcome(outcomeFilter)
        ? { outcome: outcomeFilter }
        : {}),
      ...(actionFilter.trim() ? { action: actionFilter.trim() } : {}),
      limit: 200,
    }),
    enabled: hasServerFilter,
  });

  const activeTableQuery = hasServerFilter
    ? filteredEventsQuery
    : fullChainQuery;

  const exportMutation = useExportEnterpriseAuditReportMutation(
    client,
    tenantId,
  );
  const exportPendingRef = useRef(false);

  const fullChainEvents = useMemo(
    () =>
      Array.isArray(fullChainQuery.data?.events)
        ? fullChainQuery.data.events.filter(
            (ev): ev is NonNullable<typeof ev> =>
              Boolean(ev) && typeof ev === "object",
          )
        : [],
    [fullChainQuery.data],
  );

  const rawEvents = useMemo(
    () =>
      Array.isArray(activeTableQuery.data?.events)
        ? activeTableQuery.data.events.filter(
            (ev): ev is NonNullable<typeof ev> =>
              Boolean(ev) && typeof ev === "object",
          )
        : [],
    [activeTableQuery.data],
  );

  const filteredEvents = useMemo(() => {
    if (boundaryFilter === "all") return rawEvents;
    return rawEvents.filter((ev) => {
      const domainClass =
        typeof ev.metadata?.domain_class === "string"
          ? ev.metadata.domain_class
          : "";
      if (boundaryFilter === "internet") {
        return domainClass === "internet" || domainClass === "metadata_blocked";
      }
      return domainClass === boundaryFilter;
    });
  }, [boundaryFilter, rawEvents]);

  // Always verify hash-chain continuity on the unfiltered sequence so active
  // category/outcome/action filters never cause false sequence-gap alerts.
  const chainResult = useMemo(
    () => verifiedSnapshot ?? verifyAuditEventChain(fullChainEvents),
    [fullChainEvents, verifiedSnapshot],
  );

  const compliance = useMemo(
    () =>
      evaluateAuditCompliance(
        fullChainEvents,
        chainResult,
        status.strict_airgap,
      ),
    [chainResult, fullChainEvents, status.strict_airgap],
  );

  const totalLocalAndPool = compliance.localTokens + compliance.poolTokens;
  const totalTokens = totalLocalAndPool + compliance.cloudTokens;
  const localSharePct =
    totalTokens > 0 ? Math.round((totalLocalAndPool / totalTokens) * 100) : 100;

  const jsonFilename = `lingerx-audit-${tenantId}.json`;
  const verifyCommand = buildOfflineAuditVerifyCommand(jsonFilename);

  function handleVerifyChain() {
    setExportError(null);
    const result = verifyAuditEventChain(fullChainEvents);
    setVerifiedSnapshot(result);
  }

  function handleExport(format: "json" | "csv" | "html") {
    if (exportPendingRef.current || exportMutation.isPending) return;
    exportPendingRef.current = true;
    setExportError(null);
    setExportNotice(null);
    exportMutation.mutate(
      { from_seq: 1, to_seq: 0, max_events: 10_000 },
      {
        onSuccess: (report) => {
          const reportEvents = Array.isArray(report.events)
            ? report.events.filter(
                (ev): ev is NonNullable<typeof ev> =>
                  Boolean(ev) && typeof ev === "object",
              )
            : [];
          const reportChain = verifyAuditEventChain(reportEvents, {
            expectedStartPrevHash: report.start_prev_hash,
          });
          setVerifiedSnapshot(reportChain);
          const reportCompliance = evaluateAuditCompliance(
            reportEvents,
            reportChain,
            status.strict_airgap,
          );
          if (format === "json") {
            triggerEnterpriseFileDownload(
              jsonFilename,
              `${JSON.stringify(report, null, 2)}\n`,
              "application/json",
            );
          } else if (format === "csv") {
            triggerEnterpriseFileDownload(
              `lingerx-audit-${tenantId}.csv`,
              buildAuditExportCsv(reportEvents),
              "text/csv;charset=utf-8",
            );
          } else {
            const html = buildComplianceHtmlCertificate({
              organizationName:
                status.organization?.display_name ??
                status.license?.customer_name ??
                tenantId,
              report: { ...report, events: reportEvents },
              summary: reportCompliance,
              jsonFilename,
            });
            triggerEnterpriseFileDownload(
              `lingerx-compliance-${tenantId}.html`,
              html,
              "text/html;charset=utf-8",
            );
          }
          const digest =
            typeof report.report_sha256 === "string" && report.report_sha256
              ? report.report_sha256.slice(0, 16)
              : "—";
          setExportNotice(
            t(m.auditExportReadyNotice, {
              count: report.event_count ?? reportEvents.length,
              digest,
            }),
          );
        },
        onError: (err) => setExportError(errorMessage(err)),
        onSettled: () => {
          exportPendingRef.current = false;
        },
      },
    );
  }

  function handleCopyVerifyCommand() {
    void writeClipboardText(verifyCommand).then(() => {
      setCmdCopied(true);
    });
  }

  return (
    <div className="flex flex-col gap-5" data-enterprise-tab-panel="audit">
      <section
        className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xs"
        data-enterprise-compliance-verdict={compliance.verdict}
      >
        <div className="flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-foreground">
              {t(m.auditHeading)}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {t(m.auditDescription)}
            </p>
          </div>
          <StatusPill tone={verdictTone(compliance.verdict)}>
            <Icon
              icon={
                compliance.verdict === "CHAIN_INTEGRITY_VIOLATION"
                  ? ShieldAlertIcon
                  : ShieldCheckIcon
              }
              size={14}
            />
            <span className="font-mono">
              {t(verdictLabel(compliance.verdict))}
            </span>
          </StatusPill>
        </div>

        <p className="text-xs text-muted-foreground">
          {compliance.verdict === "ZERO_EXFILTRATION_VERIFIED"
            ? t(m.verdictZeroExfiltrationHint)
            : compliance.verdict === "CONTROLLED_EGRESS_COMPLIANT"
              ? t(m.verdictControlledEgressHint)
              : t(m.verdictChainViolationHint, {
                  seq: chainResult.firstInvalidSeq ?? 0,
                })}
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3">
            <p className="text-xs text-muted-foreground">
              {t(m.auditKpiLocalShare)}
            </p>
            <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
              {String(localSharePct)}%
            </p>
            <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
              {t(m.auditKpiLocalVsCloud, {
                local: totalLocalAndPool.toLocaleString(),
                cloud: compliance.cloudTokens.toLocaleString(),
              })}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-muted/30 p-3">
            <p className="text-xs text-muted-foreground">
              {t(m.auditKpiInternetBytes)}
            </p>
            <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
              {formatBytes(compliance.internetBytesSent)}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-muted/30 p-3">
            <p className="text-xs text-muted-foreground">
              {t(m.auditKpiBlockedEgress)}
            </p>
            <p className="mt-1 font-mono text-lg font-semibold tabular-nums text-foreground">
              {String(compliance.blockedEgressCount)}
            </p>
          </div>

          <div className="rounded-lg border border-border/80 bg-muted/30 p-3">
            <p className="text-xs text-muted-foreground">
              {t(m.auditKpiChainStatus)}
            </p>
            <p
              className={`mt-1 text-xs font-semibold ${
                chainResult.valid ? "text-app-success" : "text-app-danger"
              }`}
              data-enterprise-chain-status={
                chainResult.valid ? "valid" : "invalid"
              }
            >
              {chainResult.valid
                ? t(m.auditChainValid, { count: chainResult.checkedEvents })
                : t(m.auditChainInvalid, {
                    seq: chainResult.firstInvalidSeq ?? 0,
                  })}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            data-enterprise-verify-chain="true"
            onClick={handleVerifyChain}
            size="compact"
            tone="secondary"
          >
            <Icon icon={FileLockedIcon} size={14} />
            {t(m.auditVerifyChainAction)}
          </Button>
          <Button
            data-enterprise-export-json="true"
            loading={exportMutation.isPending}
            onClick={() => handleExport("json")}
            size="compact"
            tone="primary"
          >
            <Icon icon={Download04Icon} size={14} />
            {exportMutation.isPending
              ? t(m.auditExportingAction)
              : t(m.auditExportJsonAction)}
          </Button>
          <Button
            data-enterprise-export-csv="true"
            disabled={exportMutation.isPending}
            onClick={() => handleExport("csv")}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Download04Icon} size={14} />
            {t(m.auditExportCsvAction)}
          </Button>
          <Button
            data-enterprise-export-html="true"
            disabled={exportMutation.isPending}
            onClick={() => handleExport("html")}
            size="compact"
            tone="secondary"
          >
            <Icon icon={CheckmarkCircle02Icon} size={14} />
            {t(m.auditExportHtmlAction)}
          </Button>
        </div>

        <div className="flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/40 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">
              {t(m.auditOfflineVerifyLabel)}
            </p>
            <code
              className="block break-all font-mono text-xs text-foreground select-all sm:truncate"
              data-enterprise-offline-verify-cmd="true"
            >
              {verifyCommand}
            </code>
          </div>
          <Button
            onClick={handleCopyVerifyCommand}
            size="compact"
            tone="secondary"
          >
            <Icon icon={cmdCopied ? Tick02Icon : Copy01Icon} size={14} />
            {t(cmdCopied ? m.auditVerifyCmdCopied : m.auditCopyVerifyCmdAction)}
          </Button>
        </div>
      </section>

      {exportError ? (
        <FormFeedback tone="danger">{exportError}</FormFeedback>
      ) : null}
      {exportNotice ? (
        <FormFeedback tone="info">{exportNotice}</FormFeedback>
      ) : null}

      <SettingsGroup label={t(m.tabAudit)}>
        <SettingsRow>
          <div className="flex w-full flex-col gap-3 py-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-full sm:w-40">
                <Select
                  aria-label={t(m.auditFilterCategoryAria)}
                  onValueChange={setCategoryFilter}
                  value={categoryFilter}
                  variant="field"
                >
                  <SelectItem value="all">{t(m.filterAll)}</SelectItem>
                  {AUDIT_CATEGORIES.map((category) => (
                    <SelectItem key={category} value={category}>
                      {t(categoryMessage(category))}
                    </SelectItem>
                  ))}
                </Select>
              </div>
              <div className="w-full sm:w-36">
                <Select
                  aria-label={t(m.auditFilterOutcomeAria)}
                  onValueChange={setOutcomeFilter}
                  value={outcomeFilter}
                  variant="field"
                >
                  <SelectItem value="all">{t(m.filterAll)}</SelectItem>
                  {AUDIT_OUTCOMES.map((outcome) => (
                    <SelectItem key={outcome} value={outcome}>
                      {t(outcomeMessage(outcome))}
                    </SelectItem>
                  ))}
                </Select>
              </div>
              <div className="w-full sm:w-44">
                <Select
                  aria-label={t(m.auditFilterBoundaryAria)}
                  onValueChange={setBoundaryFilter}
                  value={boundaryFilter}
                  variant="field"
                >
                  <SelectItem value="all">{t(m.auditBoundaryAll)}</SelectItem>
                  <SelectItem value="loopback">
                    {t(m.auditBoundaryLoopback)}
                  </SelectItem>
                  <SelectItem value="private_lan">
                    {t(m.auditBoundaryPrivateLan)}
                  </SelectItem>
                  <SelectItem value="allowlisted">
                    {t(m.auditBoundaryAllowlisted)}
                  </SelectItem>
                  <SelectItem value="internet">
                    {t(m.auditBoundaryInternet)}
                  </SelectItem>
                </Select>
              </div>
              <input
                aria-label={t(m.auditColAction)}
                className="h-9 w-full min-w-[12rem] flex-1 rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(event) => {
                  setActionFilter(event.target.value);
                }}
                placeholder={t(m.auditFilterActionPlaceholder)}
                type="search"
                value={actionFilter}
              />
            </div>

            {hasActiveFilter ? (
              <div data-enterprise-audit-filtered-note="true">
                <FormFeedback tone="info">
                  {t(m.auditFilteredChainNote, {
                    count: filteredEvents.length,
                  })}
                </FormFeedback>
              </div>
            ) : null}

            {activeTableQuery.isLoading ? (
              <Skeleton className="h-36 w-full rounded-lg" />
            ) : activeTableQuery.isError ? (
              <div className="flex flex-col gap-2">
                <FormFeedback tone="danger">
                  {errorMessage(activeTableQuery.error) || t(m.auditLoadError)}
                </FormFeedback>
                <div>
                  <Button
                    loading={activeTableQuery.isFetching}
                    onClick={() => void activeTableQuery.refetch()}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.retryAction)}
                  </Button>
                </div>
              </div>
            ) : filteredEvents.length === 0 ? (
              <p className="rounded-lg bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
                {t(m.auditEmpty)}
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-border/80 bg-card">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColSeq)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColTime)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColCategory)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColAction)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColActor)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColBoundary)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColOutcome)}
                      </th>
                      <th className="px-3 py-2 font-medium">
                        {t(m.auditColHash)}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredEvents.map((ev) => {
                      const rawDomainClass =
                        typeof ev.metadata?.domain_class === "string"
                          ? ev.metadata.domain_class
                          : "";
                      const domainClassMsg = boundaryMessage(rawDomainClass);
                      const domainClassDisplay = domainClassMsg
                        ? t(domainClassMsg)
                        : rawDomainClass || "—";
                      const occurredDate = parseValidTimestamp(ev.occurred_at);
                      return (
                        <tr key={ev.id}>
                          <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-foreground">
                            #{ev.chain_seq}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-mono tabular-nums text-muted-foreground">
                            {occurredDate ? (
                              <time
                                dateTime={occurredDate.toISOString()}
                                title={formatDateTime(
                                  occurredDate,
                                  undefined,
                                  locale,
                                )}
                              >
                                {formatAdaptiveTimestamp(occurredDate, {
                                  locale,
                                  seconds: true,
                                })}
                              </time>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <StatusPill tone="neutral">
                              {t(categoryMessage(ev.category))}
                            </StatusPill>
                          </td>
                          <td className="px-3 py-2 font-mono text-foreground">
                            {ev.action || "—"}
                          </td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {ev.actor_email ?? ev.actor_account_id ?? "—"}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                            {domainClassDisplay}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <StatusPill tone={outcomeTone(ev.outcome)}>
                              {t(outcomeMessage(ev.outcome))}
                            </StatusPill>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-muted-foreground">
                            {(ev.event_hash ?? "").slice(0, 14)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
