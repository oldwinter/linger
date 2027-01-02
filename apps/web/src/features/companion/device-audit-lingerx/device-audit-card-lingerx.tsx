import {
  ArrowDown01Icon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { pairedPhonesQueryKey } from "@/features/settings/phone-queries";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  CompanionCard,
  CompanionSegmentedTabs,
  CompanionWarningCallout,
} from "../companion-ui";
import {
  DEVICE_AUDIT_MAX_ENTRIES,
  DEVICE_AUDIT_RETENTION_DAYS,
  DEVICE_INACTIVITY_AUTO_REVOKE_DAYS,
  DEVICE_INACTIVITY_WARNING_LEAD_DAYS,
  deviceAuditQueryKey,
  getDeviceAuditDesktopBridge,
  type DeviceAuditEntry,
  type DeviceAuditFailureCode,
  type DeviceAuditResult,
} from "./device-audit-bridge";
import { deviceAuditLingerxMessages as m } from "./device-audit.messages";

type AuditFilterKind = "all" | "device" | "security" | "relay";

const DEFAULT_VISIBLE_ENTRIES = 8;

function matchesFilter(
  entry: DeviceAuditEntry,
  filter: AuditFilterKind,
): boolean {
  switch (filter) {
    case "device":
      return (
        entry.eventType === "device_paired" ||
        entry.eventType === "device_connected" ||
        entry.eventType === "device_disconnected"
      );
    case "security":
      return (
        entry.eventType === "device_revoked_manual" ||
        entry.eventType === "device_revoked_inactive_90d"
      );
    case "relay":
      return (
        entry.eventType === "relay_switched" ||
        entry.eventType === "relay_disabled" ||
        entry.eventType === "relay_removed"
      );
    default:
      return true;
  }
}

function formatAuditTimestamp(rawIso: string): string {
  const ms = Date.parse(rawIso);
  if (!Number.isFinite(ms)) return rawIso;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return `${date.getFullYear()}-${monthDay} ${time}`;
}

function formatAuditEventLabel(
  entry: DeviceAuditEntry,
  t: ReturnType<typeof useT>,
): string {
  switch (entry.eventType) {
    case "device_paired":
      return t(m.eventPaired);
    case "device_connected":
      return t(m.eventConnected);
    case "device_disconnected":
      return t(m.eventDisconnected);
    case "device_revoked_manual":
      return t(m.eventRevokedManual);
    case "device_revoked_inactive_90d":
      return entry.inactiveDays && entry.inactiveDays > 0
        ? t(m.eventRevokedInactive90d, { days: entry.inactiveDays })
        : t(m.eventRevokedInactiveGeneric);
    case "relay_switched":
      return t(m.eventRelaySwitched);
    case "relay_disabled":
      return t(m.eventRelayDisabled);
    case "relay_removed":
      return t(m.eventRelayRemoved);
  }
}

function getAuditOutcomeBadge(
  entry: DeviceAuditEntry,
  t: ReturnType<typeof useT>,
): {
  readonly text: string;
  readonly tone: "success" | "warning" | "danger";
} {
  switch (entry.outcome) {
    case "warning":
      return { text: t(m.outcomeWarning), tone: "warning" };
    case "blocked":
      return { text: t(m.outcomeBlocked), tone: "danger" };
    default:
      return { text: t(m.outcomeOk), tone: "success" };
  }
}

export function DeviceAuditCard({
  airGapped,
  localClient,
  tenantId,
}: {
  readonly airGapped: boolean;
  readonly localClient: boolean;
  readonly tenantId: string;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const bridge = localClient ? getDeviceAuditDesktopBridge() : undefined;
  const queryKey = deviceAuditQueryKey(tenantId);
  const panelId = useId();

  const [expanded, setExpanded] = useState(true);
  const [filter, setFilter] = useState<AuditFilterKind>("all");
  const [showAll, setShowAll] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [problem, setProblem] = useState<DeviceAuditFailureCode>();

  const auditQuery = useQuery({
    queryKey,
    queryFn: async (): Promise<DeviceAuditResult> =>
      bridge ? bridge.get() : { ok: false, reason: "hostOnly" },
    enabled: Boolean(bridge),
    gcTime: 0,
    retry: false,
  });

  const sweepMutation = useMutation({
    mutationFn: async () => {
      if (!bridge) throw new Error("Host unavailable");
      return bridge.sweep();
    },
    onSuccess: (res) => {
      if (!res.ok) {
        setNotice(undefined);
        setProblem(res.reason);
        return;
      }
      setProblem(undefined);
      queryClient.setQueryData(queryKey, {
        ok: true,
        snapshot: res.snapshot,
      } satisfies DeviceAuditResult);
      void queryClient.invalidateQueries({ queryKey: pairedPhonesQueryKey() });
      setNotice(
        res.revokedCount > 0
          ? t(m.sweepRevokedNotice, { count: res.revokedCount })
          : t(m.sweepCleanNotice),
      );
    },
    onError: () => {
      setNotice(undefined);
      setProblem("unavailable");
    },
  });

  const snapshot =
    bridge && auditQuery.data?.ok ? auditQuery.data.snapshot : undefined;
  const loading = Boolean(bridge && auditQuery.isPending);
  const failure =
    problem ??
    (auditQuery.isError
      ? "unavailable"
      : bridge && auditQuery.data && !auditQuery.data.ok
        ? auditQuery.data.reason
        : undefined);

  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const dev of snapshot?.devices ?? []) {
      if (dev.deviceId && dev.deviceName) {
        map.set(dev.deviceId, dev.deviceName);
      }
    }
    return map;
  }, [snapshot?.devices]);

  const filteredEntries = useMemo(() => {
    const entries = snapshot?.entries ?? [];
    return entries.filter((entry) => matchesFilter(entry, filter));
  }, [filter, snapshot?.entries]);

  const visibleEntries = showAll
    ? filteredEntries
    : filteredEntries.slice(0, DEFAULT_VISIBLE_ENTRIES);

  const retentionDays = snapshot?.retentionDays ?? DEVICE_AUDIT_RETENTION_DAYS;
  const maxEntries = snapshot?.maxEntries ?? DEVICE_AUDIT_MAX_ENTRIES;
  const revokeDays =
    snapshot?.inactivityAutoRevokeDays ?? DEVICE_INACTIVITY_AUTO_REVOKE_DAYS;
  const leadDays =
    snapshot?.inactivityWarningLeadDays ?? DEVICE_INACTIVITY_WARNING_LEAD_DAYS;

  return (
    <CompanionCard
      className="min-w-0 space-y-3 px-4 py-4"
      data-testid="device-audit-card"
      divided={false}
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
            <Icon className="shrink-0" icon={Shield01Icon} size={17} />
            <span className="truncate">{t(m.cardTitle)}</span>
          </h3>
          {snapshot ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                data-voice-risk="never"
                disabled={airGapped || sweepMutation.isPending}
                loading={sweepMutation.isPending}
                onClick={() => {
                  setNotice(undefined);
                  setProblem(undefined);
                  sweepMutation.mutate();
                }}
                size="compact"
                tone="secondary"
              >
                <Icon icon={RefreshIcon} size={14} />
                <span>
                  {sweepMutation.isPending
                    ? t(m.checkingAction)
                    : t(m.checkAction)}
                </span>
              </Button>
              <Button
                aria-controls={panelId}
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
                size="compact"
                tone="ghost"
              >
                <Icon
                  className={expanded ? "rotate-180" : undefined}
                  icon={ArrowDown01Icon}
                  size={13}
                />
                <span>
                  {expanded ? t(m.collapseAction) : t(m.expandAction)}
                </span>
              </Button>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums" data-testid="device-audit-retention">
            <StatusPill tone="neutral">
              {t(m.retentionBadge, {
                days: retentionDays,
                max: maxEntries,
              })}
            </StatusPill>
          </span>
          {loading ? (
            <StatusPill tone="neutral">{t(m.loading)}</StatusPill>
          ) : null}
        </div>
      </div>

      <div
        className="space-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        data-testid="device-audit-privacy-note"
      >
        <p className="font-medium text-foreground">{t(m.privacyGuarantee)}</p>
        <p className="leading-5 tabular-nums">
          {t(m.inactivityPolicyHint, { leadDays, revokeDays })}
        </p>
      </div>

      {airGapped ? (
        <CompanionWarningCallout>{t(m.airgapHint)}</CompanionWarningCallout>
      ) : null}

      {notice ? <FormFeedback tone="success">{notice}</FormFeedback> : null}

      {snapshot && expanded ? (
        <div className="space-y-2.5 border-t border-border pt-3" id={panelId}>
          <CompanionSegmentedTabs
            ariaLabel={t(m.filterLabel)}
            items={[
              { id: "all", label: t(m.filterAll) },
              { id: "device", label: t(m.filterDevice) },
              { id: "security", label: t(m.filterSecurity) },
              { id: "relay", label: t(m.filterRelay) },
            ]}
            onChange={(nextFilter) => {
              setFilter(nextFilter);
              setShowAll(false);
            }}
            value={filter}
          />

          {filteredEntries.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border bg-muted/20 px-3 py-4 text-xs text-muted-foreground">
              {snapshot.entries.length === 0
                ? t(m.emptyState)
                : t(m.emptyFilterState)}
            </p>
          ) : (
            <>
              <ul
                aria-label={t(m.cardTitle)}
                className="divide-y divide-border rounded-xl border border-border bg-card"
                data-testid="device-audit-list"
              >
                {visibleEntries.map((entry) => {
                  const badge = getAuditOutcomeBadge(entry, t);
                  const resolvedDeviceName =
                    entry.deviceName ||
                    (entry.deviceId
                      ? deviceNameById.get(entry.deviceId)
                      : undefined) ||
                    "";
                  const subject = resolvedDeviceName || entry.relayLabel || "";
                  const relayDetail =
                    resolvedDeviceName && entry.relayLabel
                      ? t(m.viaRelayDetail, { relay: entry.relayLabel })
                      : "";
                  return (
                    <li
                      className={cn(
                        "flex flex-col gap-1.5 px-3 py-2.5",
                        "sm:flex-row sm:items-center sm:justify-between sm:gap-3",
                      )}
                      data-event-type={entry.eventType}
                      key={entry.id}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-medium text-foreground">
                            {formatAuditEventLabel(entry, t)}
                          </span>
                          <StatusPill tone={badge.tone}>
                            {badge.text}
                          </StatusPill>
                        </div>
                        {subject || relayDetail ? (
                          <p className="truncate text-[11px] text-muted-foreground">
                            {[subject, relayDetail].filter(Boolean).join(" · ")}
                          </p>
                        ) : null}
                      </div>
                      <time
                        className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground"
                        dateTime={entry.occurredAt}
                      >
                        {formatAuditTimestamp(entry.occurredAt)}
                      </time>
                    </li>
                  );
                })}
              </ul>
              {filteredEntries.length > DEFAULT_VISIBLE_ENTRIES ? (
                <div className="flex justify-end">
                  <Button
                    onClick={() => setShowAll((prev) => !prev)}
                    size="compact"
                    tone="ghost"
                  >
                    {showAll
                      ? t(m.showLessAction)
                      : t(m.showAllAction, { count: filteredEntries.length })}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {!bridge ? (
        <CompanionWarningCallout>{t(m.hostOnly)}</CompanionWarningCallout>
      ) : failure ? (
        <FormFeedback tone="danger">
          {failure === "hostOnly" ? t(m.hostOnly) : t(m.unavailable)}
        </FormFeedback>
      ) : null}
    </CompanionCard>
  );
}
