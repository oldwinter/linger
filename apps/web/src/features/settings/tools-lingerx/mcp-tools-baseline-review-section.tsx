import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  ShieldAlertIcon,
  ShieldKeyIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { mcpToolsBaselineMessages as bm } from "./mcp-tools-baseline.messages";

type LocalMcpToolsBaselinesView =
  components["schemas"]["LocalMcpToolsBaselinesView"];
type McpToolBaselineDiffEntry =
  components["schemas"]["McpToolBaselineDiffEntry"];
type McpToolBaselinePendingView =
  components["schemas"]["McpToolBaselinePendingView"];

export function localMcpToolsBaselinesQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["teamhub", tenantId, "mcp-tools-baselines", computerId] as const;
}

const RISK_REASON_MESSAGES: Readonly<Record<string, Message<string>>> = {
  browser_control: bm.riskBrowserControl,
  confirmation_exempt: bm.riskConfirmationExempt,
  credential_access: bm.riskCredentialAccess,
  destructive_hint: bm.riskDestructive,
  destructive_op: bm.riskDestructive,
  exec_shell: bm.riskExecShell,
  filesystem_write: bm.riskFilesystemWrite,
  network_outbound: bm.riskNetworkOutbound,
  not_read_only: bm.riskNotReadOnly,
  open_world_hint: bm.riskNetworkOutbound,
};

const CHANGE_KIND_MESSAGES: Readonly<Record<string, Message<string>>> = {
  annotations_changed: bm.changeAnnotations,
  confirmation_exempt_claimed: bm.changeExemptClaim,
  description_changed: bm.changeDescription,
  input_schema_changed: bm.changeInputSchema,
  meta_changed: bm.changeMeta,
  output_schema_changed: bm.changeOutputSchema,
  readonly_hint_flipped: bm.changeReadOnlyFlip,
  title_changed: bm.changeTitle,
};

function formatRiskTags(
  t: Translate,
  entry: McpToolBaselineDiffEntry,
): readonly { readonly label: string; readonly high: boolean }[] {
  if (entry.risk_level === "low" && !entry.claims_confirmation_exempt) {
    return [{ label: t(bm.riskReadOnly), high: false }];
  }
  const seen = new Set<string>();
  const tags: { label: string; high: boolean }[] = [];
  if (entry.claims_confirmation_exempt) {
    const label = t(bm.riskConfirmationExempt);
    seen.add(label);
    tags.push({ label, high: true });
  }
  for (const reason of entry.risk_reasons ?? []) {
    const msg = RISK_REASON_MESSAGES[reason];
    if (!msg) continue;
    const label = t(msg);
    if (seen.has(label)) continue;
    seen.add(label);
    tags.push({ label, high: true });
  }
  if (tags.length === 0) {
    tags.push({ label: t(bm.riskNotReadOnly), high: true });
  }
  return tags;
}

function formatChangeLabels(
  t: Translate,
  entry: McpToolBaselineDiffEntry,
): readonly string[] {
  const labels: string[] = [];
  for (const kind of entry.change_kinds ?? []) {
    const msg = CHANGE_KIND_MESSAGES[kind];
    if (!msg) continue;
    const label = t(msg);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

function DiffToolGroup({
  entries,
  heading,
  kind,
}: {
  readonly entries: readonly McpToolBaselineDiffEntry[];
  readonly heading: string;
  readonly kind: "added" | "modified" | "removed";
}) {
  const t = useT();
  if (entries.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-medium text-muted-foreground">{heading}</p>
      <ul className="space-y-1.5">
        {entries.map((entry) => {
          const riskTags = formatRiskTags(t, entry);
          const changeLabels = formatChangeLabels(t, entry);
          return (
            <li
              className="rounded-lg border border-border/80 bg-background px-2.5 py-2 text-xs"
              data-testid={`mcp-baseline-tool-${kind}-${entry.name}`}
              key={`${kind}:${entry.name}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-[11.5px] font-medium text-foreground [overflow-wrap:anywhere]">
                  {entry.name}
                </span>
                {riskTags.map((tag) => (
                  <span
                    className={cn(
                      "inline-flex items-center rounded-full border px-2 py-0.5 text-[10.5px] font-medium",
                      tag.high
                        ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                        : "border-border bg-muted/60 text-muted-foreground",
                    )}
                    key={tag.label}
                  >
                    {tag.label}
                  </span>
                ))}
                {changeLabels.map((label) => (
                  <span
                    className="inline-flex items-center rounded-full border border-border bg-muted/45 px-2 py-0.5 text-[10.5px] text-muted-foreground"
                    key={label}
                  >
                    {label}
                  </span>
                ))}
              </div>
              {entry.before_summary && kind === "modified" ? (
                <p className="mt-1 text-[11.5px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                  {t(bm.previousSummaryLabel, { text: entry.before_summary })}
                </p>
              ) : null}
              {entry.after_summary ? (
                <p className="mt-0.5 text-[11.5px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                  {kind === "modified"
                    ? t(bm.updatedSummaryLabel, { text: entry.after_summary })
                    : entry.after_summary}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Calm conditional MCP tool-change review panel embedded inside
 * `Settings -> Extensions -> MCP`. Renders 0px when every MCP server matches
 * its trusted baseline and the local trust store is healthy.
 */
export function McpToolsBaselineReviewSection({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const activeComputer = useActiveComputer({ tenantIdOverride: tenantId });
  const computer = activeComputer.selectedComputer;
  const computerId = activeComputer.computerId ?? "";
  const isOnline = computer?.status === "online";

  const [noticeByServer, setNoticeByServer] = useState<
    Readonly<
      Record<
        string,
        { readonly text: string; readonly tone: "warning" | "danger" }
      >
    >
  >({});

  const queryKey = localMcpToolsBaselinesQueryKey(tenantId, computerId);
  const query = useQuery({
    queryKey,
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
          {
            params: { path: { tenantId, computerId } },
          },
        ),
      ),
    enabled: Boolean(tenantId && computerId && isOnline),
    retry: false,
  });

  const decideMutation = useMutation({
    mutationFn: async (input: {
      readonly action: "approve" | "reject";
      readonly serverKey: string;
      readonly expectedDigest: string;
    }): Promise<LocalMcpToolsBaselinesView> => {
      if (input.action === "approve") {
        return teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
            {
              params: { path: { tenantId, computerId } },
              body: {
                server_key: input.serverKey,
                expected_digest: input.expectedDigest,
              },
            },
          ),
        );
      }
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/reject",
          {
            params: { path: { tenantId, computerId } },
            body: {
              server_key: input.serverKey,
              expected_digest: input.expectedDigest,
            },
          },
        ),
      );
    },
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(queryKey, updated);
      setNoticeByServer((prev) => {
        if (!(variables.serverKey in prev)) return prev;
        const next = { ...prev };
        delete next[variables.serverKey];
        return next;
      });
    },
    onError: (error, variables) => {
      const isConflict =
        error instanceof TeamHubError &&
        (error.status === 409 || error.code === "MCP_BASELINE_DIGEST_MISMATCH");
      setNoticeByServer((prev) => ({
        ...prev,
        [variables.serverKey]: {
          text: t(isConflict ? bm.conflictNotice : bm.actionErrorNotice),
          tone: isConflict ? "warning" : "danger",
        },
      }));
      if (isConflict) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  if (!computer || !isOnline || !query.isSuccess) {
    return null;
  }
  const data = query.data;
  if (!data || data.online === false || data.unsupported) {
    return null;
  }
  const pending: readonly McpToolBaselinePendingView[] = Array.isArray(
    data.pending,
  )
    ? data.pending
    : [];
  if (!data.fail_closed && pending.length === 0) {
    return null;
  }

  return (
    <div data-testid="mcp-tools-baseline-review-section">
      <SettingsSection
        description={t(bm.sectionDescription, {
          computer: computer.display_name,
        })}
        meta={
          pending.length > 0 ? (
            <SettingsStatusBadge tone="warning">
              {t(bm.pendingBadge, { count: pending.length })}
            </SettingsStatusBadge>
          ) : null
        }
        title={t(bm.sectionTitle)}
      >
        {data.fail_closed ? (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-3 text-xs leading-5 text-(--app-status-danger-text)"
            data-testid="mcp-tools-baseline-fail-closed"
            role="alert"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={ShieldAlertIcon}
              size={15}
            />
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium">{t(bm.failClosedTitle)}</p>
              <p>{t(bm.failClosedDescription)}</p>
            </div>
          </div>
        ) : null}

        {pending.length > 0 ? (
          <SettingsCard>
            {pending.map((item) => {
              const notice = noticeByServer[item.server_key];
              const busy =
                decideMutation.isPending &&
                decideMutation.variables?.serverKey === item.server_key;
              const approving =
                busy && decideMutation.variables?.action === "approve";
              const rejecting =
                busy && decideMutation.variables?.action === "reject";
              return (
                <div
                  className="space-y-3 px-4 py-3.5"
                  data-testid={`mcp-baseline-pending-${item.server_id}`}
                  key={item.server_key}
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-(--app-status-warning-surface) text-(--app-status-warning-text)">
                        <Icon
                          icon={
                            item.diff.exempt_claim_count > 0
                              ? Alert02Icon
                              : ShieldKeyIcon
                          }
                          size={15}
                        />
                      </span>
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-sm text-foreground [overflow-wrap:anywhere]">
                            {item.display_name}
                          </span>
                          <SettingsStatusBadge
                            tone={item.rejected ? "danger" : "warning"}
                          >
                            {t(
                              item.rejected
                                ? bm.statusKeptBlocked
                                : bm.statusBlocked,
                            )}
                          </SettingsStatusBadge>
                        </div>
                        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                          {item.diff.plain_summary}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                      <Button
                        data-testid={`mcp-baseline-reject-${item.server_id}`}
                        disabled={busy || data.fail_closed}
                        onClick={() =>
                          decideMutation.mutate({
                            action: "reject",
                            serverKey: item.server_key,
                            expectedDigest: item.pending_digest,
                          })
                        }
                        size="compact"
                        tone="secondary"
                        type="button"
                      >
                        {t(rejecting ? bm.rejectingAction : bm.rejectAction)}
                      </Button>
                      <Button
                        data-testid={`mcp-baseline-approve-${item.server_id}`}
                        disabled={busy || data.fail_closed}
                        onClick={() =>
                          decideMutation.mutate({
                            action: "approve",
                            serverKey: item.server_key,
                            expectedDigest: item.pending_digest,
                          })
                        }
                        size="compact"
                        tone="primary"
                        type="button"
                      >
                        <Icon icon={CheckmarkCircle02Icon} size={14} />
                        <span>
                          {t(approving ? bm.approvingAction : bm.approveAction)}
                        </span>
                      </Button>
                    </div>
                  </div>

                  {notice ? (
                    <p
                      className={cn(
                        "rounded-lg border px-3 py-2 text-xs leading-5",
                        notice.tone === "warning"
                          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                          : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
                      )}
                      data-testid={`mcp-baseline-notice-${item.server_id}`}
                      role="alert"
                    >
                      {notice.text}
                    </p>
                  ) : null}

                  <div className="space-y-2.5">
                    <DiffToolGroup
                      entries={item.diff.added ?? []}
                      heading={t(bm.addedHeading)}
                      kind="added"
                    />
                    <DiffToolGroup
                      entries={item.diff.modified ?? []}
                      heading={t(bm.changedHeading)}
                      kind="modified"
                    />
                    <DiffToolGroup
                      entries={item.diff.removed ?? []}
                      heading={t(bm.removedHeading)}
                      kind="removed"
                    />
                  </div>
                </div>
              );
            })}
          </SettingsCard>
        ) : null}
      </SettingsSection>
    </div>
  );
}
