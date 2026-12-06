import {
  Alert02Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Shield02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import {
  needsYouInboxQueryKey,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { diffStats } from "@/features/rooms/cards/decision-runtime-permission-view";
import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";
import { resolveAgentAvatarKey } from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouWorkItemEntry,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { liveStudioMessages as m } from "./live-studio.messages";
import { liveStudioSnapshotQueryKey } from "./queries";
import type {
  DecisionRiskLevel,
  LiveStudioAgentEntry,
  LiveStudioSnapshotResponse,
} from "./types";

const READ_ONLY_RUNTIME_TOOLS = new Set([
  "find_by_name",
  "glob",
  "grep_search",
  "list_dir",
  "list_files",
  "ls",
  "read",
  "read_file",
  "search_files",
  "view_file",
]);

const SENSITIVE_PATH_OR_SECRET_PATTERN =
  /(?:^|[\s"'`=/\\:])(?:\.env(?:\.[^/\s"'`]+)?|credentials?\.json|\.lingerx\b|\.orca\b|\.ssh\b|\.gnupg\b|\.kube\b|\.netrc\b|keychains?\b|id_rsa\b|id_ed25519\b|\.npmrc\b|\.pypirc\b|\.git-credentials\b|\/etc\/shadow\b)|(?:\.(?:pem|key|p8|p12)\b)/iu;

const SHELL_CONTROL_METACHAR_PATTERN = /(?:&&|\|\||[;|`<>]|\$\(|[\r\n])/u;

/**
 * Fail-closed classification determining whether a pending decision is safe
 * for 1-click in-place approval inside Live Studio, or high-risk and must be
 * reviewed with its full payload in the Room.
 */
export function classifyDecisionRisk(
  card: DecisionMessageCard,
): DecisionRiskLevel {
  if (card.kind === "runtime_permission") {
    const perm = card.runtime_permission;
    if (
      !perm ||
      perm.kind !== "code" ||
      Boolean(perm.patch) ||
      Boolean(perm.script) ||
      Boolean(perm.computer_app) ||
      Boolean(perm.page) ||
      Boolean(perm.screenshot)
    ) {
      return "high";
    }
    const normalizedTool = perm.tool.trim().toLowerCase();
    if (!READ_ONLY_RUNTIME_TOOLS.has(normalizedTool)) {
      return "high";
    }
    const rawInput = perm.input ?? "";
    if (
      SHELL_CONTROL_METACHAR_PATTERN.test(rawInput) ||
      SENSITIVE_PATH_OR_SECRET_PATTERN.test(rawInput)
    ) {
      return "high";
    }
    return "standard";
  }

  // External writes and external access grants hide full recipients/identities
  // in the compact studio drawer and must always be reviewed in the full Room.
  if (
    card.kind === "connector_write" ||
    card.kind === "external_access_request"
  ) {
    return "high";
  }

  if (card.kind === "room_creation") {
    return "standard";
  }

  return "high";
}

function summarizeDecisionCard(card: DecisionMessageCard): string {
  if (card.runtime_permission?.rationale) {
    return card.runtime_permission.rationale;
  }
  if (card.runtime_permission?.title) {
    return card.runtime_permission.title;
  }
  if (card.connector_write?.title) {
    return `${card.connector_write.app} · ${card.connector_write.title}`;
  }
  if (card.agent_change?.agent_name) {
    return card.agent_change.agent_name;
  }
  if (card.room_creation?.description) {
    return card.room_creation.description;
  }
  if (card.external_access_request) {
    const req = card.external_access_request;
    const workspace = req.workspace_name || req.workspace_id;
    const identity = `${req.external_display_name}${workspace ? ` @ ${workspace}` : ""}`;
    const summaryParts = [req.provider, identity, req.agent_display_name]
      .filter(Boolean)
      .join(" · ");
    return req.message_preview
      ? `${summaryParts}: ${req.message_preview}`
      : summaryParts;
  }
  return card.title;
}

function findMatchingDecision(
  agent: LiveStudioAgentEntry,
  decisions: readonly TeamHubNeedsYouDecisionItem[],
): TeamHubNeedsYouDecisionItem | undefined {
  const pending = decisions.filter((item) => item.card.status === "pending");
  if (agent.decision_id) {
    const byDecision = pending.find(
      (item) => item.decision_id === agent.decision_id,
    );
    if (byDecision) return byDecision;
  }
  if (agent.room_id) {
    const byRoomAndRequester = pending.find(
      (item) =>
        item.room_id === agent.room_id &&
        item.card.requester.id === agent.actor_id,
    );
    if (byRoomAndRequester) return byRoomAndRequester;
    const byRoom = pending.find((item) => item.room_id === agent.room_id);
    if (byRoom) return byRoom;
  }
  return pending.find((item) => item.card.requester.id === agent.actor_id);
}

function findMatchingWorkItem(
  agent: LiveStudioAgentEntry,
  workItems: readonly TeamHubNeedsYouWorkItemEntry[],
): TeamHubNeedsYouWorkItemEntry | undefined {
  if (agent.work_item_id) {
    const byWorkItem = workItems.find(
      (entry) => entry.work_item.id === agent.work_item_id,
    );
    if (byWorkItem) return byWorkItem;
  }
  if (agent.room_id) {
    return workItems.find(
      (entry) => entry.work_item.origin_room_id === agent.room_id,
    );
  }
  return undefined;
}

export interface StudioApprovalDrawerProps {
  readonly agent: LiveStudioAgentEntry;
  readonly onClose: () => void;
  readonly onDecisionResolved: (agentName: string) => void;
  readonly tenantId: string;
}

/**
 * In-place quick approval and context drawer rendered directly inside Live
 * Studio when clicking a `needs_you` sign-holding Agent or an `error` desk.
 */
export function StudioApprovalDrawer({
  agent,
  onClose,
  onDecisionResolved,
  tenantId,
}: StudioApprovalDrawerProps) {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const isNeedsYou = agent.state === "needs_you";
  const isError = agent.state === "error";
  const inbox = useNeedsYouInbox(tenantId, isNeedsYou);

  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const matchedDecision = useMemo(
    () =>
      isNeedsYou
        ? findMatchingDecision(agent, inbox.data.decisions)
        : undefined,
    [agent, inbox.data.decisions, isNeedsYou],
  );

  const matchedWorkItem = useMemo(
    () =>
      isNeedsYou && !matchedDecision
        ? findMatchingWorkItem(agent, inbox.data.waiting_work_items)
        : undefined,
    [agent, inbox.data.waiting_work_items, isNeedsYou, matchedDecision],
  );

  const riskLevel: DecisionRiskLevel = matchedDecision
    ? classifyDecisionRisk(matchedDecision.card)
    : "standard";
  const patchDiff = matchedDecision?.card.runtime_permission?.patch
    ? diffStats(matchedDecision.card.runtime_permission.patch)
    : null;

  const avatarKey = resolveAgentAvatarKey({
    actorId: agent.actor_id,
    avatarKey: agent.avatar_key,
    name: agent.display_name,
  });

  const targetRoomId =
    matchedDecision?.room_id ??
    matchedWorkItem?.work_item.origin_room_id ??
    agent.room_id;
  const targetMessageId = matchedDecision?.message_id;
  const roomHref = targetRoomId
    ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(targetRoomId)}/chat${
        targetMessageId ? `?message=${encodeURIComponent(targetMessageId)}` : ""
      }`
    : null;
  const workItemId = matchedWorkItem?.work_item.id ?? agent.work_item_id;
  const workItemHref = workItemId
    ? `/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(workItemId)}`
    : null;

  const submitDecision = async (decision: "approve" | "deny") => {
    if (!runtime || !matchedDecision || submitting) return;
    if (decision === "approve" && riskLevel === "high") return;

    setSubmitting(decision);
    setSubmitError(null);
    try {
      await teamHubData(
        runtime.client.api.POST("/v0/decisions/{decisionId}", {
          body: {
            decision,
            expected_version: matchedDecision.card.version,
          },
          params: { path: { decisionId: matchedDecision.decision_id } },
        }),
      );

      // Update Live Studio snapshot immediately so the Agent returns to
      // working/idle in place without waiting for the next poll cycle.
      queryClient.setQueryData<LiveStudioSnapshotResponse>(
        liveStudioSnapshotQueryKey(tenantId),
        (current) => {
          if (!current) return current;
          return {
            ...current,
            agents: current.agents.map((entry) =>
              entry.actor_id === agent.actor_id
                ? {
                    ...entry,
                    decision_id: undefined,
                    state: decision === "approve" ? "working" : "idle",
                    updated_at: new Date().toISOString(),
                  }
                : entry,
            ),
          };
        },
      );

      await Promise.all([
        queryClient.invalidateQueries({
          exact: true,
          queryKey: liveStudioSnapshotQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
      ]);

      onDecisionResolved(agent.display_name);
      onClose();
    } catch {
      setSubmitError(t(m.drawerDecisionFailed));
    } finally {
      setSubmitting(null);
    }
  };

  const title = isNeedsYou
    ? t(m.drawerNeedsYouTitle)
    : isError
      ? t(m.drawerErrorTitle)
      : t(m.drawerAgentTitle);

  return (
    <aside
      aria-label={title}
      className="rounded-2xl border border-border bg-app-surface p-4 shadow-lg"
      data-testid="live-studio-approval-drawer"
      data-voice-closable="true"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-10 shrink-0">
            <AgentAvatarPortrait animate={false} avatarKey={avatarKey} />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-app-ink">
              {agent.display_name}
            </h2>
            <p className="truncate text-xs text-app-muted">
              {agent.role || title}
            </p>
          </div>
        </div>
        <button
          aria-label={t(m.drawerClose)}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      <div className="mt-4 space-y-3">
        {isNeedsYou ? (
          inbox.isLoading ? (
            <p className="text-xs text-app-muted">
              {t(m.drawerLoadingDecision)}
            </p>
          ) : matchedDecision ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone={riskLevel === "high" ? "danger" : "warning"}>
                  <span className="inline-flex items-center gap-1">
                    <Icon
                      icon={riskLevel === "high" ? Shield02Icon : Alert02Icon}
                      size={12}
                    />
                    {riskLevel === "high"
                      ? t(m.drawerRiskHigh)
                      : t(m.drawerRiskStandard)}
                  </span>
                </StatusPill>
                <span className="text-xs text-app-muted">
                  {t(m.drawerDecisionRoomLabel, {
                    room: matchedDecision.room_name,
                  })}
                </span>
              </div>

              <div className="rounded-xl border border-border bg-app-surface-soft p-3">
                <p className="text-sm font-medium text-app-ink">
                  {matchedDecision.card.title}
                </p>
                <p className="mt-1 text-xs leading-5 text-app-body">
                  {summarizeDecisionCard(matchedDecision.card)}
                </p>
                {patchDiff ? (
                  <p className="mt-2 font-mono text-xs text-app-muted tabular-nums">
                    {t(m.drawerDiffLines, {
                      added: patchDiff.added,
                      removed: patchDiff.removed,
                    })}
                  </p>
                ) : null}
              </div>

              {riskLevel === "high" ? (
                <div
                  className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3 text-xs leading-5 text-(--app-status-danger-text)"
                  data-testid="high-risk-review-guard"
                >
                  {t(m.drawerHighRiskNotice)}
                </div>
              ) : null}

              {submitError ? (
                <p
                  className="text-xs text-(--app-status-danger-text)"
                  role="alert"
                >
                  {submitError}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {riskLevel === "standard" ? (
                  <Button
                    data-voice-risk="confirm"
                    disabled={submitting !== null}
                    loading={submitting === "approve"}
                    onClick={() => void submitDecision("approve")}
                    size="compact"
                    tone="primary"
                  >
                    <Icon icon={Tick02Icon} size={14} />
                    <span>
                      {submitting === "approve"
                        ? t(m.drawerApproving)
                        : t(m.drawerApprove)}
                    </span>
                  </Button>
                ) : null}

                <Button
                  data-voice-risk="confirm"
                  disabled={submitting !== null}
                  loading={submitting === "deny"}
                  onClick={() => void submitDecision("deny")}
                  size="compact"
                  tone="danger"
                >
                  <Icon icon={Cancel01Icon} size={14} />
                  <span>
                    {submitting === "deny"
                      ? t(m.drawerDeclining)
                      : t(m.drawerDecline)}
                  </span>
                </Button>

                {roomHref ? (
                  <Link
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                    to={roomHref}
                  >
                    <span>
                      {riskLevel === "high"
                        ? t(m.drawerOpenRoomDiff)
                        : t(m.drawerOpenRoom)}
                    </span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                ) : null}
              </div>
            </>
          ) : matchedWorkItem ? (
            <div className="space-y-3">
              <div className="rounded-xl border border-border bg-app-surface-soft p-3">
                <p className="text-sm font-medium text-app-ink">
                  {matchedWorkItem.work_item.title}
                </p>
                {matchedWorkItem.work_item.wait_reason ? (
                  <p className="mt-1 text-xs leading-5 text-app-body">
                    {matchedWorkItem.work_item.wait_reason}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {roomHref ? (
                  <Link
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                    to={roomHref}
                  >
                    <span>{t(m.drawerOpenRoom)}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                ) : null}
                {workItemHref ? (
                  <Link
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                    to={workItemHref}
                  >
                    <span>{t(m.drawerOpenWorkItem)}</span>
                    <Icon icon={ArrowRight01Icon} size={12} />
                  </Link>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs leading-5 text-app-muted">
                {t(m.drawerNoMatchingDecision)}
              </p>
              {roomHref ? (
                <Link
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                  to={roomHref}
                >
                  <span>{t(m.drawerOpenRoom)}</span>
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              ) : null}
            </div>
          )
        ) : (
          <div className="space-y-3">
            {agent.activity_label ? (
              <p className="rounded-xl border border-border bg-app-surface-soft p-3 text-xs leading-5 text-app-body">
                {agent.activity_label}
              </p>
            ) : null}
            {isError && agent.error_streak > 0 ? (
              <p className="text-xs leading-5 text-(--app-status-danger-text)">
                {t(m.drawerErrorStreakDetail, { count: agent.error_streak })}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {roomHref ? (
                <Link
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                  to={roomHref}
                >
                  <span>{t(m.drawerOpenRoom)}</span>
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              ) : null}
              {workItemHref ? (
                <Link
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                  to={workItemHref}
                >
                  <span>{t(m.drawerOpenWorkItem)}</span>
                  <Icon icon={ArrowRight01Icon} size={12} />
                </Link>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
