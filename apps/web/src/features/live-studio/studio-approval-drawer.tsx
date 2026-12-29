import {
  ArrowRight01Icon,
  Cancel01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { navigationScrollBehavior } from "@/app/scroll-behavior";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import {
  needsYouInboxQueryKey,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { isCliActionConfirmationCard } from "@/features/rooms/cards/cli-action-confirmation";
import { diffStats } from "@/features/rooms/cards/decision-runtime-permission-view";
import { resolveAgentAvatarKey } from "@/features/rooms/members/agent-avatar";
import { useAgentAvatarRecord } from "@/features/rooms/members/actor-avatar-image";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouWorkItemEntry,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { liveStudioMessages as m } from "./live-studio.messages";
import { liveStudioSnapshotQueryKey } from "./queries";
import {
  canDenyFromStudioDrawer,
  classifyDecisionRisk,
  decisionDrawerTitle,
  isRoomOnlyInteractiveCard,
  summarizeDecisionCard,
} from "./studio-decision-risk";
import type {
  DecisionRiskLevel,
  LiveStudioAgentEntry,
  LiveStudioSnapshotResponse,
} from "./types";

function findMatchingDecision(
  agent: LiveStudioAgentEntry,
  decisions: readonly TeamHubNeedsYouDecisionItem[] | null | undefined,
): TeamHubNeedsYouDecisionItem | undefined {
  if (!Array.isArray(decisions)) return undefined;
  const pending = decisions.filter((item) => item?.card?.status === "pending");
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
        item.card?.requester?.id === agent.actor_id,
    );
    if (byRoomAndRequester) return byRoomAndRequester;
    const byRoom = pending.find(
      (item) =>
        item.room_id === agent.room_id &&
        (!item.card?.requester?.id ||
          item.card.requester.id === agent.actor_id),
    );
    if (byRoom) return byRoom;
  }
  return pending.find((item) => item.card?.requester?.id === agent.actor_id);
}

function findMatchingWorkItem(
  agent: LiveStudioAgentEntry,
  workItems: readonly TeamHubNeedsYouWorkItemEntry[] | null | undefined,
): TeamHubNeedsYouWorkItemEntry | undefined {
  if (!Array.isArray(workItems)) return undefined;
  if (agent.work_item_id) {
    const byWorkItem = workItems.find(
      (entry) => entry?.work_item?.id === agent.work_item_id,
    );
    if (byWorkItem) return byWorkItem;
  }
  if (agent.room_id) {
    return workItems.find(
      (entry) => entry?.work_item?.origin_room_id === agent.room_id,
    );
  }
  return undefined;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function getDrawerFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-disabled") !== "true" &&
      !el.closest("[inert], [aria-hidden='true']"),
  );
}

function isNarrowOverlayViewport(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 1279.98px)").matches
  );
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

  const [submittingState, setSubmittingState] = useState<{
    readonly agentId: string;
    readonly decision: "approve" | "deny";
    readonly decisionId: string;
  } | null>(null);
  const [submitErrorState, setSubmitErrorState] = useState<{
    readonly agentId: string;
    readonly decisionId: string;
    readonly message: string;
  } | null>(null);
  const inflightDecisionIdsRef = useRef(new Set<string>());
  const resolvedDecisionIdsRef = useRef(new Set<string>());
  const activeAgentIdRef = useRef(agent.actor_id);
  const mountedRef = useRef(true);
  const drawerRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // Capture the triggering opener BEFORE the initial focus effect moves focus
  // into the drawer, and restore focus via microtask on close/unmount unless
  // another control (such as a newly opened drawer) has already taken focus.
  useEffect(() => {
    mountedRef.current = true;
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !drawerRef.current?.contains(active)
      ) {
        openerRef.current = active;
      }
    }
    const drawerEl = drawerRef.current;
    return () => {
      mountedRef.current = false;
      const opener = openerRef.current;
      if (!opener) return;
      const activeAtUnmount =
        typeof document !== "undefined" ? document.activeElement : null;
      const focusWasInClosingDrawer =
        activeAtUnmount === null ||
        activeAtUnmount === document.body ||
        activeAtUnmount === document.documentElement ||
        Boolean(drawerEl && drawerEl.contains(activeAtUnmount));
      if (!focusWasInClosingDrawer) return;
      queueMicrotask(() => {
        const currentActive =
          typeof document !== "undefined" ? document.activeElement : null;
        const safeToRestore =
          currentActive === null ||
          currentActive === document.body ||
          currentActive === document.documentElement ||
          Boolean(drawerEl && drawerEl.contains(currentActive));
        if (
          safeToRestore &&
          opener.isConnected &&
          typeof opener.focus === "function"
        ) {
          opener.focus({ preventScroll: true });
        }
      });
    };
  }, []);

  useEffect(() => {
    activeAgentIdRef.current = agent.actor_id;
    const el = drawerRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({
        behavior: navigationScrollBehavior(),
        block: "nearest",
      });
    }
  }, [agent.actor_id]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (
        event.key === "Tab" &&
        !event.defaultPrevented &&
        isNarrowOverlayViewport()
      ) {
        const drawerEl = drawerRef.current;
        if (!drawerEl) return;
        const focusables = getDrawerFocusables(drawerEl);
        if (focusables.length === 0) {
          event.preventDefault();
          drawerEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        if (!active || !drawerEl.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus({ preventScroll: true });
          return;
        }
        if (event.shiftKey) {
          if (active === first || active === drawerEl) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (active === last) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [onClose]);

  const matchedDecision = useMemo(
    () =>
      isNeedsYou
        ? findMatchingDecision(agent, inbox.data?.decisions)
        : undefined,
    [agent, inbox.data?.decisions, isNeedsYou],
  );

  const matchedWorkItem = useMemo(
    () =>
      isNeedsYou && !matchedDecision
        ? findMatchingWorkItem(agent, inbox.data?.waiting_work_items)
        : undefined,
    [agent, inbox.data?.waiting_work_items, isNeedsYou, matchedDecision],
  );

  const roomOnlyInteractive = matchedDecision
    ? isRoomOnlyInteractiveCard(matchedDecision.card)
    : false;
  const riskLevel: DecisionRiskLevel = matchedDecision
    ? classifyDecisionRisk(matchedDecision.card)
    : "standard";
  const showHighRiskGuard = Boolean(
    matchedDecision && riskLevel === "high" && !roomOnlyInteractive,
  );
  const allowDrawerApprove = Boolean(
    matchedDecision && riskLevel === "standard" && !roomOnlyInteractive,
  );
  const allowDrawerDeny = Boolean(
    matchedDecision && canDenyFromStudioDrawer(matchedDecision.card),
  );
  const drawerCardTitle = matchedDecision
    ? decisionDrawerTitle(matchedDecision.card, t)
    : "";
  const drawerCardSummary = matchedDecision
    ? summarizeDecisionCard(matchedDecision.card)
    : "";
  const showDistinctSummary =
    drawerCardSummary.trim() !== "" &&
    drawerCardSummary.trim() !== drawerCardTitle.trim();
  const patchDiff = matchedDecision?.card.runtime_permission?.patch
    ? diffStats(matchedDecision.card.runtime_permission.patch)
    : null;

  const avatar = useAgentAvatarRecord(agent.actor_id);
  const avatarKey = resolveAgentAvatarKey({
    actorId: agent.actor_id,
    avatarKey: agent.avatar_key,
    storedKey: avatar?.avatarKey,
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

  const currentDecisionId = matchedDecision?.decision_id;
  const submitting =
    submittingState &&
    submittingState.agentId === agent.actor_id &&
    submittingState.decisionId === currentDecisionId
      ? submittingState.decision
      : null;
  const submitError =
    submitErrorState &&
    submitErrorState.agentId === agent.actor_id &&
    submitErrorState.decisionId === currentDecisionId
      ? submitErrorState.message
      : null;

  const submitDecision = async (decision: "approve" | "deny") => {
    if (
      !runtime ||
      !matchedDecision ||
      submitting ||
      inflightDecisionIdsRef.current.has(matchedDecision.decision_id) ||
      resolvedDecisionIdsRef.current.has(matchedDecision.decision_id)
    ) {
      return;
    }
    if (decision === "approve" && !allowDrawerApprove) return;
    if (decision === "deny" && !allowDrawerDeny) return;

    const targetActorId = agent.actor_id;
    const targetAgentName = agent.display_name;
    const targetDecisionId = matchedDecision.decision_id;

    inflightDecisionIdsRef.current.add(targetDecisionId);
    setSubmittingState({
      agentId: targetActorId,
      decision,
      decisionId: targetDecisionId,
    });
    setSubmitErrorState((prev) =>
      prev &&
      prev.agentId === targetActorId &&
      prev.decisionId === targetDecisionId
        ? null
        : prev,
    );
    try {
      await teamHubData(
        runtime.client.api.POST("/v0/decisions/{decisionId}", {
          body: {
            decision,
            expected_version: matchedDecision.card.version,
          },
          params: { path: { decisionId: targetDecisionId } },
        }),
      );
      resolvedDecisionIdsRef.current.add(targetDecisionId);

      // A poll can move this Agent to another job while the POST is in flight.
      // Only settle the pending decision that is still on the original desk.
      queryClient.setQueryData<LiveStudioSnapshotResponse>(
        liveStudioSnapshotQueryKey(tenantId),
        (current) => {
          if (!current) return current;
          if (!Array.isArray(current.agents)) return { ...current, agents: [] };
          const agents = current.agents.filter(
            (entry): entry is NonNullable<typeof entry> =>
              Boolean(entry) && typeof entry === "object",
          );
          let changed = agents.length !== current.agents.length;
          for (const [index, entry] of agents.entries()) {
            if (
              entry.actor_id === targetActorId &&
              entry.state === "needs_you" &&
              entry.decision_id &&
              entry.decision_id === targetDecisionId &&
              entry.room_id === agent.room_id &&
              entry.work_item_id === agent.work_item_id
            ) {
              agents[index] = {
                ...entry,
                decision_id: undefined,
                state: decision === "approve" ? "working" : "idle",
                updated_at: new Date().toISOString(),
              };
              changed = true;
            }
          }
          // Skip the cache write (including its freshness timestamp) on a miss.
          return changed ? { ...current, agents } : undefined;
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

      onDecisionResolved(targetAgentName);
      if (mountedRef.current && activeAgentIdRef.current === targetActorId) {
        onClose();
      }
    } catch {
      if (mountedRef.current && activeAgentIdRef.current === targetActorId) {
        setSubmitErrorState({
          agentId: targetActorId,
          decisionId: targetDecisionId,
          message: t(m.drawerDecisionFailed),
        });
      }
    } finally {
      inflightDecisionIdsRef.current.delete(targetDecisionId);
      if (mountedRef.current) {
        setSubmittingState((prev) =>
          prev &&
          prev.agentId === targetActorId &&
          prev.decisionId === targetDecisionId
            ? null
            : prev,
        );
      }
    }
  };

  const title = isNeedsYou
    ? t(m.drawerNeedsYouTitle)
    : isError
      ? t(m.drawerErrorTitle)
      : t(m.drawerAgentTitle);

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center p-3 sm:items-center sm:p-6 xl:static xl:inset-auto xl:z-auto xl:block xl:p-0"
      data-testid="live-studio-approval-drawer-shell"
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-(--app-overlay) xl:hidden"
        data-testid="live-studio-approval-drawer-backdrop"
        onClick={onClose}
        style={{
          WebkitBackdropFilter: "blur(2px)",
          backdropFilter: "blur(2px)",
        }}
      />
      <aside
        aria-label={title}
        className="relative z-10 max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-border bg-app-surface p-4 shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:static xl:z-auto xl:max-h-none xl:max-w-none xl:overflow-visible"
        data-testid="live-studio-approval-drawer"
        data-voice-closable="true"
        ref={drawerRef}
        tabIndex={-1}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="size-10 shrink-0">
              <AgentAvatarPortrait
                avatarKey={avatarKey}
                fallbackSeed={agent.actor_id}
                image={avatar?.image}
              />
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
                  <StatusPill tone={showHighRiskGuard ? "danger" : "warning"}>
                    {showHighRiskGuard
                      ? t(m.drawerRiskHigh)
                      : t(m.drawerRiskStandard)}
                  </StatusPill>
                  <span className="text-xs text-app-muted">
                    {t(m.drawerDecisionRoomLabel, {
                      room: matchedDecision.room_name,
                    })}
                  </span>
                </div>

                <div className="rounded-xl border border-border bg-app-surface-soft p-3">
                  <p className="text-sm font-medium text-app-ink">
                    {drawerCardTitle}
                  </p>
                  {showDistinctSummary ? (
                    <p className="mt-1 text-xs leading-5 text-app-body">
                      {drawerCardSummary}
                    </p>
                  ) : null}
                  {patchDiff ? (
                    <p className="mt-2 font-mono text-xs text-app-muted tabular-nums">
                      {t(m.drawerDiffLines, {
                        added: patchDiff.added,
                        removed: patchDiff.removed,
                      })}
                    </p>
                  ) : null}
                </div>

                {showHighRiskGuard ? (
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
                  {allowDrawerApprove ? (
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

                  {allowDrawerDeny ? (
                    <Button
                      data-voice-risk={
                        isCliActionConfirmationCard(matchedDecision.card)
                          ? "never"
                          : "confirm"
                      }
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
                  ) : null}

                  {roomHref ? (
                    <Link
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                      to={roomHref}
                    >
                      <span>
                        {showHighRiskGuard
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
    </div>
  );
}
