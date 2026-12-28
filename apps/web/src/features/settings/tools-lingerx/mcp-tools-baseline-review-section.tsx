import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldKeyIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  useMutation,
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import {
  type CliActionConfirmationView,
  resolveCliActionPresentation,
} from "@/features/rooms/cards/cli-action-confirmation";
import { CliActionDecisionView } from "@/features/rooms/cards/decision-cli-action-view";
import {
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { mcpToolsBaselineMessages as bm } from "./mcp-tools-baseline.messages";

type LocalMcpToolsBaselinesView =
  components["schemas"]["LocalMcpToolsBaselinesView"];
type McpToolBaselineDiff = components["schemas"]["McpToolBaselineDiff"];
type McpToolBaselineDiffEntry =
  components["schemas"]["McpToolBaselineDiffEntry"];
type McpToolBaselinePendingView =
  components["schemas"]["McpToolBaselinePendingView"];
type McpToolsBaselineApprovalConfirmationView =
  components["schemas"]["McpToolsBaselineApprovalConfirmationView"];

const DECISION_POLL_INTERVAL_MS = 150;
const DECISION_POLL_MAX_ATTEMPTS = 40;

const STORAGE_ERROR_CODES = new Set([
  "MCP_BASELINE_STORE_CORRUPTED",
  "BASELINE_PERSIST_FAILED",
  "MCP_BASELINE_UNAVAILABLE",
]);

const OFFLINE_ERROR_CODES = new Set([
  "LOCAL_COMPUTER_OFFLINE",
  "COMPUTER_OFFLINE",
]);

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

function isDigestMismatchError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "MCP_BASELINE_DIGEST_MISMATCH"
  );
}

/**
 * Strictly classifies ONLY explicit local baseline storage corruption /
 * persistence failures — never catch-all 503 responses such as offline
 * computers or transient lookup failures.
 */
function isStorageError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    Boolean(error.code && STORAGE_ERROR_CODES.has(error.code))
  );
}

function isOfflineError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    Boolean(error.code && OFFLINE_ERROR_CODES.has(error.code))
  );
}

function isUnsupportedError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "LOCAL_AI_CONTROL_UNSUPPORTED"
  );
}

function isConfirmationRoomUnavailableError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    error.code === "CONFIRMATION_ROOM_UNAVAILABLE"
  );
}

function isTerminalDecisionStatus(status: string | undefined): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "denied" ||
    status === "expired" ||
    status === "unknown"
  );
}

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

/**
 * Formats a localized human-friendly change summary strictly from structured
 * counts and initial/drifted state — never displaying raw English backend
 * prose `plain_summary` in non-English locales.
 */
function formatLocalizedDiffSummary(
  t: Translate,
  diff: McpToolBaselineDiff,
): string {
  const addedCount = diff.added?.length ?? 0;
  const modifiedCount = diff.modified?.length ?? 0;
  const removedCount = diff.removed?.length ?? 0;
  const partSep = t(bm.summaryPartSeparator);
  const riskSep = t(bm.summaryRiskSeparator);

  const countParts: string[] = [];
  if (addedCount > 0) {
    countParts.push(t(bm.summaryAdded, { count: addedCount }));
  }
  if (modifiedCount > 0) {
    countParts.push(t(bm.summaryChanged, { count: modifiedCount }));
  }
  if (removedCount > 0) {
    countParts.push(t(bm.summaryRemoved, { count: removedCount }));
  }
  const countsText =
    countParts.length > 0 ? countParts.join(partSep) : t(bm.summaryNoToolDiff);

  const riskParts: string[] = [];
  if (diff.high_risk_count > 0) {
    riskParts.push(t(bm.summaryHighRisk, { count: diff.high_risk_count }));
  }
  if (diff.exempt_claim_count > 0) {
    riskParts.push(
      t(bm.summaryExemptClaim, { count: diff.exempt_claim_count }),
    );
  }
  const details =
    riskParts.length > 0
      ? `${countsText}${riskSep}${riskParts.join(partSep)}`
      : countsText;

  return t(
    diff.initial_unverified ? bm.summaryInitialPrefix : bm.summaryDriftedPrefix,
    { details },
  );
}

function toCliActionView(
  raw: McpToolsBaselineApprovalConfirmationView["cli_action_confirmation"],
  isInitial: boolean,
): CliActionConfirmationView {
  const rawDiff = raw.frozen_diff ?? [];
  const hasReviewType = rawDiff.some(
    (item) => item.field.trim().toLowerCase() === "review_type",
  );
  const frozenDiff = hasReviewType
    ? rawDiff
    : [
        {
          after: isInitial ? "initial_unverified" : "baseline_drift",
          field: "review_type",
        },
        ...rawDiff,
      ];
  return {
    action_code: raw.action_code,
    action_digest: raw.action_digest,
    ...(raw.agent_rationale ? { agent_rationale: raw.agent_rationale } : {}),
    can_remember: false,
    ...(raw.command_preview ? { command_preview: raw.command_preview } : {}),
    domain: raw.domain,
    ...(frozenDiff.length > 0 ? { frozen_diff: frozenDiff } : {}),
    ...(raw.risk_flags ? { risk_flags: raw.risk_flags } : {}),
    risk_level: raw.risk_level,
    ...(raw.target_summary ? { target_summary: raw.target_summary } : {}),
  };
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
  const fallbackDescription = t(bm.noDescription);
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-medium text-muted-foreground">{heading}</p>
      <ul className="space-y-1.5">
        {entries.map((entry) => {
          const riskTags = formatRiskTags(t, entry);
          const changeLabels = formatChangeLabels(t, entry);
          const beforeText = entry.before_summary?.trim() || "";
          const afterText = entry.after_summary?.trim() || "";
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
              {kind === "modified" ? (
                <>
                  <p className="mt-1 text-[11.5px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                    {t(bm.previousSummaryLabel, {
                      text: beforeText || fallbackDescription,
                    })}
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                    {t(bm.updatedSummaryLabel, {
                      text: afterText || fallbackDescription,
                    })}
                  </p>
                </>
              ) : (
                <p className="mt-0.5 text-[11.5px] leading-4 text-foreground/90 [overflow-wrap:anywhere]">
                  {(kind === "removed" ? beforeText : afterText) ||
                    fallbackDescription}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

interface PendingConfirmationDialogState {
  readonly computerId: string;
  readonly computerName: string;
  readonly confirmation: McpToolsBaselineApprovalConfirmationView;
  readonly isInitial: boolean;
  readonly serverId: string;
  readonly serverKey: string;
}

interface ServerNotice {
  readonly pendingDigest: string;
  readonly retryable?: boolean;
  readonly text: string;
  readonly tone: "warning" | "danger";
}

function hasAttention(data: LocalMcpToolsBaselinesView | undefined): boolean {
  if (!data || data.online === false || data.unsupported) return false;
  return Boolean(data.fail_closed || (data.pending?.length ?? 0) > 0);
}

/**
 * Calm conditional MCP tool-change review panel embedded inside
 * `Settings -> Extensions -> MCP`.
 *
 * Renders 0px when every online Computer matches its trusted baseline and has
 * no errors. When multiple Computers exist and any Computer has pending drift
 * or a store error, surfaces a calm Computer switcher so drift on a secondary
 * Computer is never hidden behind a clean or offline default Computer.
 */
export function McpToolsBaselineReviewSection({
  onSelectQueryComputer,
  queryComputerId,
  tenantId,
}: {
  readonly onSelectQueryComputer?: (computerId: string) => void;
  readonly queryComputerId?: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const activeComputer = useActiveComputer({
    onSelectQueryComputer,
    queryComputerId,
    tenantIdOverride: tenantId,
  });
  const [manualComputerId, setManualComputerId] = useState<string | undefined>(
    undefined,
  );
  const [noticeByKey, setNoticeByKey] = useState<
    Readonly<Record<string, ServerNotice>>
  >({});
  const [pendingConfirmation, setPendingConfirmation] =
    useState<PendingConfirmationDialogState | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const computers = activeComputer.computers;
  const onlineComputers = useMemo(
    () => computers.filter((item) => item.status === "online"),
    [computers],
  );

  const baselineQueries = useQueries({
    queries: onlineComputers.map((item) => ({
      enabled: Boolean(tenantId && item.computer_id),
      queryFn: async () => {
        const data = await teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines",
            {
              params: { path: { computerId: item.computer_id, tenantId } },
            },
          ),
        );
        if (mountedRef.current) {
          syncNoticesForComputer(item.computer_id, data);
        }
        return data;
      },
      queryKey: localMcpToolsBaselinesQueryKey(tenantId, item.computer_id),
      retry: false,
    })),
  });

  const queryByComputerId = useMemo(() => {
    const map = new Map<
      string,
      UseQueryResult<LocalMcpToolsBaselinesView, Error>
    >();
    onlineComputers.forEach((item, index) => {
      const q = baselineQueries[index];
      if (q) map.set(item.computer_id, q);
    });
    return map;
  }, [baselineQueries, onlineComputers]);

  const computersWithAttention = useMemo(
    () =>
      onlineComputers.filter((item) => {
        const q = queryByComputerId.get(item.computer_id);
        return Boolean(q && (q.isError || hasAttention(q.data)));
      }),
    [onlineComputers, queryByComputerId],
  );

  // Honor explicit ?computerId= or user picker choice first; otherwise focus
  // the active Computer if it has attention, or auto-surface the first
  // secondary Computer with pending drift so it is never hidden behind a clean
  // or offline default Computer.
  const explicitComputerId = queryComputerId ?? manualComputerId;
  const explicitComputer = explicitComputerId
    ? computers.find((item) => item.computer_id === explicitComputerId)
    : undefined;
  const defaultComputer = activeComputer.selectedComputer;
  const defaultHasAttention = Boolean(
    defaultComputer &&
    computersWithAttention.some(
      (item) => item.computer_id === defaultComputer.computer_id,
    ),
  );
  const displayedComputer =
    explicitComputer ??
    (defaultHasAttention
      ? defaultComputer
      : (computersWithAttention[0] ?? defaultComputer));
  const displayedComputerId = displayedComputer?.computer_id ?? "";
  const displayedOnline = displayedComputer?.status === "online";
  const displayedQuery = displayedComputerId
    ? queryByComputerId.get(displayedComputerId)
    : undefined;
  const displayedData = displayedQuery?.data;
  const otherAttentionCount = computersWithAttention.filter(
    (item) => item.computer_id !== displayedComputerId,
  ).length;

  function noticeKey(computerId: string, serverKey: string): string {
    return `${computerId}:${serverKey}`;
  }

  function clearNotice(computerId: string, serverKey: string) {
    const key = noticeKey(computerId, serverKey);
    setNoticeByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function syncNoticesForComputer(
    computerId: string,
    latest: LocalMcpToolsBaselinesView | undefined,
    options?: {
      readonly clearRetryableFor?: {
        readonly pendingDigest: string;
        readonly serverKey: string;
      };
    },
  ) {
    const prefix = `${computerId}:`;
    const activePendingDigestByKey = new Map(
      (latest?.pending ?? []).map((item) => [
        item.server_key,
        item.pending_digest,
      ]),
    );
    const clearTarget = options?.clearRetryableFor;
    setNoticeByKey((prev) => {
      let changed = false;
      const next: Record<string, ServerNotice> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (!key.startsWith(prefix)) {
          next[key] = value;
          continue;
        }
        const serverKey = key.slice(prefix.length);
        const liveDigest = activePendingDigestByKey.get(serverKey);
        const matchesExplicitRetryTarget = Boolean(
          clearTarget &&
          value.retryable &&
          clearTarget.serverKey === serverKey &&
          clearTarget.pendingDigest === value.pendingDigest,
        );
        // Prune notices whose server disappeared or moved to a different
        // pending_digest, or whose exact row Retry button was clicked.
        // Never wipe an unchanged sibling server's valid notice on auto-refresh.
        if (
          matchesExplicitRetryTarget ||
          !liveDigest ||
          liveDigest !== value.pendingDigest
        ) {
          changed = true;
          continue;
        }
        next[key] = value;
      }
      return changed ? next : prev;
    });
  }

  function setNotice(
    computerId: string,
    serverKey: string,
    notice: ServerNotice,
  ) {
    const key = noticeKey(computerId, serverKey);
    setNoticeByKey((prev) => ({
      ...prev,
      [key]: notice,
    }));
  }

  async function refetchComputerBaselines(
    computerId: string,
    options?: {
      readonly clearRetryableFor?: {
        readonly pendingDigest: string;
        readonly serverKey: string;
      };
    },
  ): Promise<{
    readonly data?: LocalMcpToolsBaselinesView;
    readonly ok: boolean;
  }> {
    const targetQuery = queryByComputerId.get(computerId);
    if (!targetQuery) {
      await queryClient.invalidateQueries({
        queryKey: localMcpToolsBaselinesQueryKey(tenantId, computerId),
      });
      if (mountedRef.current) {
        syncNoticesForComputer(computerId, undefined, options);
      }
      return { data: undefined, ok: true };
    }
    const result = await targetQuery.refetch();
    if (result.status === "success") {
      if (mountedRef.current) {
        syncNoticesForComputer(computerId, result.data, options);
      }
      return { data: result.data, ok: true };
    }
    return { ok: false };
  }

  function handleRetryRefresh(
    computerId: string,
    retryTarget?: {
      readonly pendingDigest: string;
      readonly serverKey: string;
    },
  ) {
    void refetchComputerBaselines(
      computerId,
      retryTarget ? { clearRetryableFor: retryTarget } : undefined,
    );
  }

  async function handleDigestMismatch(
    computerId: string,
    serverKey: string,
    fallbackDigest: string,
  ) {
    const refreshed = await refetchComputerBaselines(computerId);
    if (!mountedRef.current) return;
    if (refreshed.ok) {
      const matched = (refreshed.data?.pending ?? []).find(
        (item) => item.server_key === serverKey,
      );
      if (matched) {
        setNotice(computerId, serverKey, {
          pendingDigest: matched.pending_digest,
          text: t(bm.conflictNotice),
          tone: "warning",
        });
      }
    } else {
      setNotice(computerId, serverKey, {
        pendingDigest: fallbackDigest,
        retryable: true,
        text: t(bm.conflictRefreshFailedNotice),
        tone: "danger",
      });
    }
  }

  function reportActionError(
    error: unknown,
    computerId: string,
    computerName: string,
    serverKey: string,
    expectedDigest: string,
  ) {
    if (isDigestMismatchError(error)) {
      void handleDigestMismatch(computerId, serverKey, expectedDigest);
      return;
    }
    if (isStorageError(error)) {
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.storageErrorNotice, { computer: computerName }),
        tone: "danger",
      });
      return;
    }
    if (isOfflineError(error)) {
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.computerOfflineNotice, { computer: computerName }),
        tone: "warning",
      });
      return;
    }
    if (isUnsupportedError(error)) {
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.unsupportedErrorNotice),
        tone: "warning",
      });
      return;
    }
    if (isConfirmationRoomUnavailableError(error)) {
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.confirmRoomUnavailableNotice),
        tone: "warning",
      });
      return;
    }
    setNotice(computerId, serverKey, {
      pendingDigest: expectedDigest,
      retryable: true,
      text: t(bm.actionErrorNotice),
      tone: "danger",
    });
  }

  async function readDecisionCardState(
    roomId: string,
    messageId: string,
  ): Promise<{ readonly status?: string; readonly outcome?: string }> {
    const latest = await teamHubData(
      client.api.GET("/v0/rooms/{roomId}/messages/{messageId}", {
        params: { path: { messageId, roomId } },
      }),
    );
    const card = latest.card;
    return {
      outcome: card && "outcome" in card ? card.outcome : undefined,
      status: card?.status,
    };
  }

  async function pollDecisionToTerminal(
    roomId: string,
    messageId: string,
    initial: TeamHubMessage,
  ): Promise<{ readonly status?: string; readonly outcome?: string }> {
    const initialCard = initial.card;
    if (isTerminalDecisionStatus(initialCard?.status)) {
      return {
        outcome:
          initialCard && "outcome" in initialCard
            ? initialCard.outcome
            : undefined,
        status: initialCard?.status,
      };
    }
    for (let attempt = 0; attempt < DECISION_POLL_MAX_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) =>
        setTimeout(resolve, DECISION_POLL_INTERVAL_MS),
      );
      if (!mountedRef.current) {
        return { status: "cancelled" };
      }
      const latest = await readDecisionCardState(roomId, messageId);
      if (isTerminalDecisionStatus(latest.status)) {
        return latest;
      }
    }
    return { status: "pending_timeout" };
  }

  async function applyTerminalDecisionOutcome(
    result: { readonly status?: string; readonly outcome?: string },
    state: PendingConfirmationDialogState,
  ) {
    if (!mountedRef.current) return;
    const { computerId, computerName, confirmation, serverKey } = state;
    const expectedDigest = confirmation.expected_digest;
    if (result.status === "denied") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.confirmDeniedNotice),
        tone: "warning",
      });
      return;
    }
    if (result.status === "succeeded") {
      setPendingConfirmation(null);
      setConfirmError(null);
      clearNotice(computerId, serverKey);
      await refetchComputerBaselines(computerId);
      return;
    }
    if (result.status === "expired") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        text: t(bm.confirmExpiredNotice),
        tone: "warning",
      });
      return;
    }
    if (result.status === "unknown") {
      setPendingConfirmation(null);
      setConfirmError(null);
      const refreshed = await refetchComputerBaselines(computerId);
      if (!mountedRef.current) return;
      const matchedSameDigest =
        !refreshed.ok ||
        (refreshed.data?.pending ?? []).some(
          (item) =>
            item.server_key === serverKey &&
            item.pending_digest === expectedDigest,
        );
      if (matchedSameDigest) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.confirmUnknownNotice, { computer: computerName }),
          tone: "warning",
        });
      }
      return;
    }
    if (result.status === "pending_timeout") {
      setPendingConfirmation(null);
      setConfirmError(null);
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.confirmPendingTimeoutNotice, { computer: computerName }),
        tone: "warning",
      });
      return;
    }
    if (result.status === "failed") {
      setPendingConfirmation(null);
      setConfirmError(null);
      const outcome = result.outcome ?? "";
      if (outcome.startsWith("state_conflict")) {
        await handleDigestMismatch(computerId, serverKey, expectedDigest);
        return;
      }
      if (outcome.startsWith("storage_unavailable")) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.storageErrorNotice, { computer: computerName }),
          tone: "danger",
        });
        return;
      }
      if (outcome.startsWith("computer_offline")) {
        setNotice(computerId, serverKey, {
          pendingDigest: expectedDigest,
          retryable: true,
          text: t(bm.computerOfflineNotice, { computer: computerName }),
          tone: "warning",
        });
        return;
      }
      setNotice(computerId, serverKey, {
        pendingDigest: expectedDigest,
        retryable: true,
        text: t(bm.actionErrorNotice),
        tone: "danger",
      });
    }
  }

  const startApprovalMutation = useMutation({
    mutationFn: async (input: {
      readonly computerId: string;
      readonly computerName: string;
      readonly expectedDigest: string;
      readonly isInitial: boolean;
      readonly serverId: string;
      readonly serverKey: string;
    }) => {
      const confirmation = await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/approve",
          {
            body: {
              expected_digest: input.expectedDigest,
              server_key: input.serverKey,
            },
            params: { path: { computerId: input.computerId, tenantId } },
          },
        ),
      );
      return { confirmation, input };
    },
    onError: (error, variables) => {
      reportActionError(
        error,
        variables.computerId,
        variables.computerName,
        variables.serverKey,
        variables.expectedDigest,
      );
    },
    onSuccess: ({ confirmation, input }) => {
      clearNotice(input.computerId, input.serverKey);
      setConfirmError(null);
      setPendingConfirmation({
        computerId: input.computerId,
        computerName: input.computerName,
        confirmation,
        isInitial: input.isInitial,
        serverId: input.serverId,
        serverKey: input.serverKey,
      });
    },
  });

  const confirmDecisionMutation = useMutation({
    mutationFn: async (input: {
      readonly decision: "approve" | "deny";
      readonly state: PendingConfirmationDialogState;
    }) => {
      const { confirmation } = input.state;
      const decided = await teamHubData(
        client.api.POST("/v0/decisions/{decisionId}", {
          body: {
            decision: input.decision,
            ...(input.decision === "approve" && confirmation.payload_digest
              ? { expected_payload_digest: confirmation.payload_digest }
              : {}),
            expected_version: confirmation.card_version,
          },
          params: { path: { decisionId: confirmation.decision_id } },
        }),
      );
      if (input.decision === "deny") {
        const card = decided.card;
        return {
          outcome: card && "outcome" in card ? card.outcome : undefined,
          status: card?.status ?? "denied",
        };
      }
      return pollDecisionToTerminal(
        confirmation.room_id,
        confirmation.message_id,
        decided,
      );
    },
    onError: async (error, variables) => {
      if (variables.decision === "deny") {
        // Re-read the card from the server before assuming whether deny failed
        // or succeeded on the server with a lost response.
        try {
          const latest = await readDecisionCardState(
            variables.state.confirmation.room_id,
            variables.state.confirmation.message_id,
          );
          if (!mountedRef.current) return;
          if (isTerminalDecisionStatus(latest.status)) {
            await applyTerminalDecisionOutcome(latest, variables.state);
            return;
          }
        } catch {
          // Keep the confirmation dialog open with a retryable error below.
        }
        if (mountedRef.current) {
          setConfirmError(t(bm.confirmDenyErrorNotice));
        }
        return;
      }
      if (
        error instanceof TeamHubError &&
        error.code === "PAYLOAD_DIGEST_MISMATCH"
      ) {
        setPendingConfirmation(null);
        void handleDigestMismatch(
          variables.state.computerId,
          variables.state.serverKey,
          variables.state.confirmation.expected_digest,
        );
        return;
      }
      if (mountedRef.current) {
        setConfirmError(t(bm.actionErrorNotice));
      }
    },
    onSuccess: async (result, variables) => {
      await applyTerminalDecisionOutcome(result, variables.state);
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async (input: {
      readonly computerId: string;
      readonly computerName: string;
      readonly expectedDigest: string;
      readonly serverKey: string;
    }): Promise<LocalMcpToolsBaselinesView> =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/mcp-tools-baselines/reject",
          {
            body: {
              expected_digest: input.expectedDigest,
              server_key: input.serverKey,
            },
            params: { path: { computerId: input.computerId, tenantId } },
          },
        ),
      ),
    onError: (error, variables) => {
      reportActionError(
        error,
        variables.computerId,
        variables.computerName,
        variables.serverKey,
        variables.expectedDigest,
      );
    },
    onSuccess: (updated, variables) => {
      queryClient.setQueryData(
        localMcpToolsBaselinesQueryKey(tenantId, variables.computerId),
        updated,
      );
      clearNotice(variables.computerId, variables.serverKey);
    },
  });

  const displayedHasError = Boolean(displayedQuery?.isError);
  const displayedHasAttention = hasAttention(displayedData);

  const selectedLoading = Boolean(
    displayedOnline &&
    displayedQuery &&
    !displayedQuery.isError &&
    !displayedQuery.isSuccess,
  );
  const selectedOffline = Boolean(
    !displayedOnline ||
    (displayedQuery?.isSuccess && displayedData?.online === false),
  );
  const selectedUnsupported = Boolean(
    displayedOnline &&
    displayedQuery?.isSuccess &&
    displayedData?.online !== false &&
    displayedData?.unsupported,
  );
  const pending: readonly McpToolBaselinePendingView[] =
    !selectedLoading &&
    !selectedOffline &&
    !selectedUnsupported &&
    displayedData &&
    Array.isArray(displayedData.pending)
      ? displayedData.pending
      : [];
  const selectedHealthy = Boolean(
    displayedOnline &&
    displayedQuery?.isSuccess &&
    displayedData &&
    displayedData.online !== false &&
    !displayedData.unsupported &&
    !displayedData.fail_closed &&
    !displayedHasError &&
    pending.length === 0,
  );

  // Calm UI (#2638): render 0px when every online Computer matches its trusted
  // baseline, has no errors, and no confirmation flow is open. Never keep an
  // empty shell mounted solely because of an orphaned row-level notice key.
  const shouldRender = Boolean(
    displayedComputer &&
    (pendingConfirmation ||
      displayedHasAttention ||
      displayedHasError ||
      computersWithAttention.length > 0 ||
      (queryComputerId && (selectedOffline || selectedUnsupported))),
  );
  if (!shouldRender || !displayedComputer) {
    return null;
  }

  const allInitial =
    pending.length > 0 && pending.every((item) => item.diff.initial_unverified);
  const someInitial = pending.some((item) => item.diff.initial_unverified);

  const sectionTitle = allInitial
    ? t(bm.sectionTitleInitial)
    : t(bm.sectionTitle);
  const sectionDescription =
    pending.length === 0
      ? undefined
      : allInitial
        ? t(bm.sectionDescriptionInitial, {
            computer: displayedComputer.display_name,
          })
        : someInitial
          ? t(bm.sectionDescriptionMixed, {
              computer: displayedComputer.display_name,
            })
          : t(bm.sectionDescription, {
              computer: displayedComputer.display_name,
            });

  const loadErrorIsStorage = isStorageError(displayedQuery?.error);
  const loadErrorIsOffline = isOfflineError(displayedQuery?.error);
  const confirmCliView = pendingConfirmation
    ? toCliActionView(
        pendingConfirmation.confirmation.cli_action_confirmation,
        pendingConfirmation.isInitial,
      )
    : null;
  const confirmPresentation = confirmCliView
    ? resolveCliActionPresentation(confirmCliView)
    : null;

  return (
    <div data-testid="mcp-tools-baseline-review-section">
      <SettingsSection
        description={sectionDescription}
        meta={
          <div className="flex flex-wrap items-center gap-2">
            {computers.length > 1 ? (
              <ComputerPicker
                onSelect={(nextComputerId) => {
                  setManualComputerId(nextComputerId);
                  activeComputer.selectComputer(nextComputerId);
                }}
                options={activeComputer.pickerOptions}
                value={displayedComputerId}
              />
            ) : null}
            {pending.length > 0 ? (
              <SettingsStatusBadge tone="warning">
                {t(bm.pendingBadge, { count: pending.length })}
              </SettingsStatusBadge>
            ) : null}
          </div>
        }
        title={sectionTitle}
      >
        {otherAttentionCount > 0 ? (
          <p
            className="text-xs text-muted-foreground"
            data-testid="mcp-baseline-other-computers-hint"
          >
            {t(bm.otherComputersPendingHint, { count: otherAttentionCount })}
          </p>
        ) : null}

        {displayedHasError ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs leading-5",
              loadErrorIsOffline
                ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
            )}
            data-testid="mcp-tools-baseline-load-error"
            role="alert"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Icon
                className="mt-0.5 shrink-0"
                icon={ShieldAlertIcon}
                size={15}
              />
              <span>
                {loadErrorIsStorage
                  ? t(bm.storageErrorNotice, {
                      computer: displayedComputer.display_name,
                    })
                  : loadErrorIsOffline
                    ? t(bm.computerOfflineNotice, {
                        computer: displayedComputer.display_name,
                      })
                    : t(bm.loadErrorNotice, {
                        computer: displayedComputer.display_name,
                      })}
              </span>
            </div>
            <Button
              data-testid="mcp-baseline-retry-load"
              disabled={displayedQuery?.isFetching}
              onClick={() => handleRetryRefresh(displayedComputerId)}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              <span>{t(bm.retryLoadAction)}</span>
            </Button>
          </div>
        ) : null}

        {displayedData?.fail_closed ? (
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

        {!displayedHasError && selectedLoading ? (
          <p
            className="rounded-xl border border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
            data-testid="mcp-baseline-selected-loading"
            role="status"
          >
            {t(bm.selectedComputerLoading, {
              computer: displayedComputer.display_name,
            })}
          </p>
        ) : null}

        {!displayedHasError && selectedOffline ? (
          <p
            className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="mcp-baseline-selected-offline"
            role="status"
          >
            {t(bm.sectionDescriptionOffline, {
              computer: displayedComputer.display_name,
            })}
          </p>
        ) : null}

        {!displayedHasError && selectedUnsupported ? (
          <p
            className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-4 py-3 text-xs text-(--app-status-warning-text)"
            data-testid="mcp-baseline-selected-unsupported"
            role="status"
          >
            {t(bm.selectedComputerUnsupported, {
              computer: displayedComputer.display_name,
            })}
          </p>
        ) : null}

        {selectedHealthy && otherAttentionCount > 0 ? (
          <p
            className="rounded-xl border border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
            data-testid="mcp-baseline-selected-healthy"
          >
            {t(bm.selectedComputerHealthy, {
              computer: displayedComputer.display_name,
            })}
          </p>
        ) : null}

        {pending.length > 0 ? (
          <SettingsCard>
            {pending.map((item) => {
              const storedNotice =
                noticeByKey[noticeKey(displayedComputerId, item.server_key)];
              const notice =
                storedNotice &&
                storedNotice.pendingDigest === item.pending_digest
                  ? storedNotice
                  : undefined;
              const preparingApproval =
                startApprovalMutation.isPending &&
                startApprovalMutation.variables?.computerId ===
                  displayedComputerId &&
                startApprovalMutation.variables?.serverKey === item.server_key;
              const rejecting =
                rejectMutation.isPending &&
                rejectMutation.variables?.computerId === displayedComputerId &&
                rejectMutation.variables?.serverKey === item.server_key;
              const busy =
                preparingApproval ||
                rejecting ||
                confirmDecisionMutation.isPending;
              const isInitial = Boolean(item.diff.initial_unverified);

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
                        <p
                          className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                          data-testid={`mcp-baseline-summary-${item.server_id}`}
                        >
                          {formatLocalizedDiffSummary(t, item.diff)}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                      <Button
                        data-testid={`mcp-baseline-reject-${item.server_id}`}
                        disabled={busy || Boolean(displayedData?.fail_closed)}
                        onClick={() =>
                          rejectMutation.mutate({
                            computerId: displayedComputerId,
                            computerName: displayedComputer.display_name,
                            expectedDigest: item.pending_digest,
                            serverKey: item.server_key,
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
                        disabled={busy || Boolean(displayedData?.fail_closed)}
                        onClick={() =>
                          startApprovalMutation.mutate({
                            computerId: displayedComputerId,
                            computerName: displayedComputer.display_name,
                            expectedDigest: item.pending_digest,
                            isInitial,
                            serverId: item.server_id,
                            serverKey: item.server_key,
                          })
                        }
                        size="compact"
                        tone="primary"
                        type="button"
                      >
                        <Icon icon={CheckmarkCircle02Icon} size={14} />
                        <span>
                          {t(
                            preparingApproval
                              ? bm.approvingAction
                              : isInitial
                                ? bm.approveInitialAction
                                : bm.approveAction,
                          )}
                        </span>
                      </Button>
                    </div>
                  </div>

                  {notice ? (
                    <div
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-5",
                        notice.tone === "warning"
                          ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                          : "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
                      )}
                      data-testid={`mcp-baseline-notice-${item.server_id}`}
                      role="alert"
                    >
                      <span className="min-w-0 flex-1">{notice.text}</span>
                      {notice.retryable ? (
                        <Button
                          data-testid={`mcp-baseline-retry-${item.server_id}`}
                          disabled={displayedQuery?.isFetching}
                          onClick={() =>
                            handleRetryRefresh(displayedComputerId, {
                              pendingDigest: item.pending_digest,
                              serverKey: item.server_key,
                            })
                          }
                          size="compact"
                          tone="secondary"
                          type="button"
                        >
                          <Icon icon={RefreshIcon} size={13} />
                          <span>{t(bm.retryLoadAction)}</span>
                        </Button>
                      ) : null}
                    </div>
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

      {pendingConfirmation && confirmCliView && confirmPresentation ? (
        <ConfirmDialog
          cancelLabel={t(bm.confirmCancelAction)}
          confirmLabel={t(
            confirmDecisionMutation.isPending
              ? bm.confirmSubmittingAction
              : bm.confirmSubmitAction,
          )}
          confirmTone={confirmPresentation.approveTone}
          description={t(bm.confirmModalSubtitle, {
            computer: pendingConfirmation.computerName,
          })}
          error={confirmError}
          onCancel={() => {
            if (confirmDecisionMutation.isPending) return;
            setConfirmError(null);
            confirmDecisionMutation.mutate({
              decision: "deny",
              state: pendingConfirmation,
            });
          }}
          onConfirm={() => {
            if (confirmDecisionMutation.isPending) return;
            setConfirmError(null);
            confirmDecisionMutation.mutate({
              decision: "approve",
              state: pendingConfirmation,
            });
          }}
          pending={confirmDecisionMutation.isPending}
          title={t(
            pendingConfirmation.isInitial
              ? bm.confirmModalInitialTitle
              : bm.confirmModalTitle,
          )}
        >
          <div className="px-5 pt-3" data-testid="mcp-baseline-confirm-panel">
            <CliActionDecisionView
              hideTechnicalActionCode
              presentation={confirmPresentation}
              requesterKind="human"
              requesterName={t(bm.confirmOwnerRequester)}
              view={confirmCliView}
            />
          </div>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
