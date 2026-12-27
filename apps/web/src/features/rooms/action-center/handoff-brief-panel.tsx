import {
  ArrowLeft01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  LinkSquare02Icon,
  Note01Icon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubNeedsYouInbox,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { safeExternalHttpUrl } from "@/features/work-items/work-item-external-links";
import type { Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import {
  buildHandoffBrief,
  buildHandoffDraft,
  formatHandoffLocalDate,
  type HandoffAttempt,
  type HandoffAttemptStatus,
  type HandoffBrief,
} from "./handoff-brief-model";
import { handoffBriefMessages as m } from "./handoff-brief.messages";
import {
  readHandoffBriefState,
  writeHandoffBriefState,
} from "./handoff-brief-storage";

const LazyHandoffVerificationRollup = lazy(async () => ({
  default: (
    await import("../verification-rollup-lingerx/verification-rollup-mounts")
  ).HandoffVerificationRollup,
}));

function statusMessage(status: HandoffAttemptStatus, t: Translate) {
  switch (status) {
    case "completed":
      return t(m.completed);
    case "failed":
      return t(m.failed);
    case "needs_decision":
      return t(m.needsDecision);
    case "external_action":
      return t(m.externalAction);
  }
}

function statusClass(status: HandoffAttemptStatus): string {
  switch (status) {
    case "completed":
      return "border-app-success/30 bg-app-success/10 text-app-success";
    case "failed":
      return "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    case "needs_decision":
      return "border-app-warning/30 bg-app-warning/10 text-app-warning";
    case "external_action":
      return "border-border bg-app-surface-soft text-muted-foreground";
  }
}

function defaultStartValue(): string {
  return formatHandoffLocalDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
}

function isSnoozed(until: string | undefined): boolean {
  return Boolean(until && Date.parse(until) > Date.now());
}

function AttemptLinks({
  attempt,
  onOpenApproval,
  onOpenConversation,
  onOpenResult,
}: {
  attempt: HandoffAttempt;
  onOpenApproval?: (decisionId: string) => void;
  onOpenConversation?: (roomId: string) => void;
  onOpenResult?: (workItemId: string) => void;
}) {
  const { t } = useTranslation();
  const safeLink = attempt.externalLinks.find((link) =>
    safeExternalHttpUrl(link.url),
  );
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {attempt.workItemId && onOpenResult ? (
        <button
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => onOpenResult(attempt.workItemId!)}
          type="button"
        >
          <Icon icon={Note01Icon} size={12} />
          {t(m.result)}
        </button>
      ) : null}
      {safeLink?.url ? (
        <a
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          href={safeExternalHttpUrl(safeLink.url)}
          rel="noreferrer"
          target="_blank"
        >
          <Icon icon={LinkSquare02Icon} size={12} />
          {safeLink.label}
        </a>
      ) : null}
      {attempt.roomId && onOpenConversation ? (
        <button
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => onOpenConversation(attempt.roomId!)}
          type="button"
        >
          <Icon icon={LinkSquare02Icon} size={12} />
          {t(m.conversation)}
        </button>
      ) : null}
      {attempt.decisionIds[0] && onOpenApproval ? (
        <button
          className="inline-flex h-6 items-center gap-1 rounded-md border border-app-warning/30 px-2 text-[11px] font-medium text-app-warning hover:bg-app-warning/10"
          onClick={() => onOpenApproval(attempt.decisionIds[0]!)}
          type="button"
        >
          <Icon icon={Shield01Icon} size={12} />
          {t(m.approval)}
        </button>
      ) : null}
    </div>
  );
}

function AttemptCard({
  attempt,
  isSeen,
  snoozedUntil,
  onMarkSeen,
  onOpenApproval,
  onOpenConversation,
  onOpenResult,
  onSnooze,
}: {
  attempt: HandoffAttempt;
  isSeen: boolean;
  snoozedUntil?: string;
  onMarkSeen: () => void;
  onOpenApproval?: (decisionId: string) => void;
  onOpenConversation?: (roomId: string) => void;
  onOpenResult?: (workItemId: string) => void;
  onSnooze: () => void;
}) {
  const { t } = useTranslation();
  const unresolved = attempt.status !== "completed";
  return (
    <article
      className={cn(
        "rounded-xl border border-border/80 bg-card px-3 py-2.5 shadow-sm",
        isSeen && "opacity-75",
      )}
      data-testid={`handoff-attempt-${attempt.id}`}
    >
      <div className="flex items-start gap-2">
        <span
          className={cn(
            "mt-0.5 inline-flex shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold",
            statusClass(attempt.status),
          )}
        >
          {statusMessage(attempt.status, t)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-foreground">
            {attempt.title}
          </p>
          <p className="mt-0.5 text-[11px] leading-4 text-muted-foreground">
            {attempt.detail}
          </p>
          <p className="mt-1 text-[10px] text-muted-foreground/75">
            {formatDateTime(attempt.occurredAt)}
          </p>
          <AttemptLinks
            attempt={attempt}
            onOpenApproval={onOpenApproval}
            onOpenConversation={onOpenConversation}
            onOpenResult={onOpenResult}
          />
        </div>
      </div>
      {unresolved ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
          <button
            aria-label={
              compactAriaTarget(attempt.title)
                ? t(isSeen ? uxa.markUnseenTarget : uxa.markSeenTarget, {
                    title: compactAriaTarget(attempt.title),
                  })
                : undefined
            }
            className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onMarkSeen}
            type="button"
          >
            <Icon icon={CheckmarkCircle02Icon} size={12} />
            {isSeen ? t(m.markUnseen) : t(m.markSeen)}
          </button>
          <button
            aria-label={
              compactAriaTarget(attempt.title)
                ? t(uxa.snoozeAttemptTarget, {
                    title: compactAriaTarget(attempt.title),
                  })
                : undefined
            }
            className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={onSnooze}
            type="button"
          >
            <Icon icon={Clock01Icon} size={12} />
            {snoozedUntil
              ? t(m.snoozedUntil, { time: formatDateTime(snoozedUntil) })
              : t(m.snooze)}
          </button>
          {isSeen ? (
            <span className="ml-auto text-[10px] font-medium text-muted-foreground">
              {t(m.seen)}
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export interface HandoffBriefPanelProps {
  failedRooms: readonly TenantFailedRoomRun[];
  inbox: TeamHubNeedsYouInbox;
  onClose: () => void;
  onOpenApproval?: (decisionId: string) => void;
  onOpenConversation?: (roomId: string) => void;
  onOpenResult?: (workItemId: string) => void;
  runningTasks: readonly TenantRunningTask[];
  tenantId: string;
  workItems: readonly TeamHubWorkItem[];
}

export function HandoffBriefPanel(props: HandoffBriefPanelProps) {
  return <HandoffBriefPanelBody key={props.tenantId} {...props} />;
}

function HandoffBriefPanelBody({
  failedRooms,
  inbox,
  onClose,
  onOpenApproval,
  onOpenConversation,
  onOpenResult,
  runningTasks,
  tenantId,
  workItems,
}: HandoffBriefPanelProps) {
  const { t } = useTranslation();
  const [startValue, setStartValue] = useState(defaultStartValue);
  const [brief, setBrief] = useState<HandoffBrief | null>(null);
  const [draft, setDraft] = useState(
    () => readHandoffBriefState(tenantId).draft,
  );
  const [seenIds, setSeenIds] = useState<ReadonlySet<string>>(
    () => new Set(readHandoffBriefState(tenantId).seenIds),
  );
  const [snoozedUntil, setSnoozedUntil] = useState<ReadonlyMap<string, string>>(
    () => new Map(Object.entries(readHandoffBriefState(tenantId).snoozedUntil)),
  );
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    writeHandoffBriefState(tenantId, {
      draft,
      seenIds: [...seenIds],
      snoozedUntil: Object.fromEntries(snoozedUntil),
    });
  }, [draft, seenIds, snoozedUntil, tenantId]);

  const unresolvedCount = useMemo(
    () =>
      brief?.goals.reduce(
        (total, goal) =>
          total +
          goal.attempts.filter((attempt) => attempt.status !== "completed")
            .length,
        0,
      ) ?? 0,
    [brief],
  );
  const snoozedCount = useMemo(
    () =>
      brief?.goals.reduce(
        (total, goal) =>
          total +
          goal.attempts.filter((attempt) =>
            isSnoozed(snoozedUntil.get(attempt.id)),
          ).length,
        0,
      ) ?? 0,
    [brief, snoozedUntil],
  );

  const pendingDecisionWorkItemIds = useMemo(
    () =>
      new Set(
        (Array.isArray(inbox.decisions) ? inbox.decisions : [])
          .filter(
            (decision) =>
              decision?.card?.status === "pending" &&
              Boolean(decision.alter_ego_task_id),
          )
          .map((decision) => decision.alter_ego_task_id!),
      ),
    [inbox.decisions],
  );
  const hasVerificationRollupCandidates =
    workItems.length + runningTasks.length >= 2;

  const generate = () => {
    const parsed = new Date(startValue);
    const sinceMs = Number.isFinite(parsed.getTime())
      ? parsed.getTime()
      : Date.now() - 24 * 60 * 60 * 1000;
    const next = buildHandoffBrief({
      failedRooms,
      inbox,
      runningTasks,
      sinceMs,
      workItems,
    });
    setBrief(next);
    setDraft(buildHandoffDraft(next));
  };

  const toggleSeen = (id: string) => {
    setSeenIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const snooze = (id: string) => {
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setSnoozedUntil((current) => new Map(current).set(id, until));
  };

  const copyDraft = () => {
    if (!draft || !navigator.clipboard) return;
    void navigator.clipboard
      .writeText(draft)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 2_000);
      })
      .catch(() => undefined);
  };

  return (
    <div
      className="live-center-sidebar-surface flex min-h-0 flex-1 flex-col"
      data-testid="handoff-brief-panel"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border/75 px-3 py-3">
        <button
          aria-label={t(m.close)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          data-voice-close="true"
          onClick={onClose}
          type="button"
        >
          <Icon icon={ArrowLeft01Icon} size={15} />
        </button>
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-app-surface-soft text-foreground">
          <Icon icon={Note01Icon} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">
            {t(m.title)}
          </h2>
          <p className="truncate text-[11px] text-muted-foreground">
            {t(m.subtitle)}
          </p>
        </div>
        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
          {t(m.readOnly)}
        </span>
      </header>

      <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <div className="rounded-xl border border-border/80 bg-card p-3 shadow-sm">
          <label
            className="block text-xs font-semibold text-foreground"
            htmlFor="handoff-brief-start"
          >
            {t(m.chooseStart)}
          </label>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {t(m.startHint)}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <input
              aria-label={t(m.chooseStart)}
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs text-foreground focus:border-ring focus:outline-none"
              id="handoff-brief-start"
              onChange={(event) => setStartValue(event.target.value)}
              type="datetime-local"
              value={startValue}
            />
            <button
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-semibold text-background hover:opacity-90"
              data-testid="handoff-brief-generate"
              onClick={generate}
              type="button"
            >
              <Icon icon={Note01Icon} size={13} />
              {t(m.generate)}
            </button>
          </div>
        </div>

        {hasVerificationRollupCandidates ? (
          <div className="mt-3">
            <Suspense fallback={null}>
              <LazyHandoffVerificationRollup
                failedRooms={failedRooms}
                onClosePanel={onClose}
                onOpenConversation={onOpenConversation}
                pendingDecisionWorkItemIds={pendingDecisionWorkItemIds}
                runningTasks={runningTasks}
                tenantId={tenantId}
                workItems={workItems}
              />
            </Suspense>
          </div>
        ) : null}

        {brief ? (
          <div className="mt-3 flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span>
                {t(m.generatedFrom, {
                  time: formatDateTime(new Date(brief.sinceMs).toISOString()),
                })}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {t(m.completed)} {brief.totals.completed}
              </span>
              <span aria-hidden="true">·</span>
              <span className="text-app-warning">
                {t(m.needsDecision)} {brief.totals.needs_decision}
              </span>
              <span aria-hidden="true">·</span>
              <span className="text-(--app-status-danger-text)">
                {t(m.failed)} {brief.totals.failed}
              </span>
              {snoozedCount > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{t(m.snoozedSummary, { count: snoozedCount })}</span>
                </>
              ) : null}
            </div>

            {draft ? (
              <section className="rounded-xl border border-border/80 bg-card p-3 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-foreground">
                      {t(m.draftHeading)}
                    </h3>
                    <p className="mt-0.5 text-[11px] text-muted-foreground">
                      {t(m.draftHint)}
                    </p>
                  </div>
                  <button
                    aria-label={t(m.copyDraft)}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={copyDraft}
                    title={t(m.copyDraft)}
                    type="button"
                  >
                    <Icon icon={Copy01Icon} size={14} />
                  </button>
                </div>
                <textarea
                  aria-label={t(m.draftHeading)}
                  className="mt-2 min-h-28 w-full resize-y rounded-lg border border-border bg-app-surface-soft p-2 text-xs leading-5 text-foreground focus:border-ring focus:outline-none"
                  onChange={(event) => setDraft(event.target.value)}
                  value={draft}
                />
                <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                  <span>
                    {unresolvedCount > 0
                      ? t(m.keepUnresolved)
                      : t(m.noApproval)}
                  </span>
                  {copied ? (
                    <span className="text-app-success">{t(m.copiedDraft)}</span>
                  ) : null}
                </div>
              </section>
            ) : null}

            {brief.goals.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-5 text-center">
                <p className="text-xs font-semibold text-foreground">
                  {t(m.noActivity)}
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {t(m.noActivityDescription)}
                </p>
              </div>
            ) : (
              <section
                className="flex flex-col gap-2"
                data-testid="handoff-brief-goals"
              >
                <div className="flex items-center gap-2 px-1">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t(m.goalsHeading)}
                  </h3>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {brief.goals.length}
                  </span>
                </div>
                {brief.goals.map((goal) => {
                  const attempts = goal.attempts.filter(
                    (attempt) => !isSnoozed(snoozedUntil.get(attempt.id)),
                  );
                  if (attempts.length === 0) return null;
                  return (
                    <section
                      className="rounded-xl border border-border/80 bg-card p-3 shadow-sm"
                      key={goal.key}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="min-w-0 truncate text-xs font-semibold text-foreground">
                          {goal.title}
                        </h4>
                        <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                          {t(m.attempts, { count: goal.attempts.length })}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-col gap-2">
                        {attempts.map((attempt) => (
                          <AttemptCard
                            attempt={attempt}
                            isSeen={seenIds.has(attempt.id)}
                            key={attempt.id}
                            onMarkSeen={() => toggleSeen(attempt.id)}
                            onOpenApproval={onOpenApproval}
                            onOpenConversation={onOpenConversation}
                            onOpenResult={onOpenResult}
                            onSnooze={() => snooze(attempt.id)}
                            snoozedUntil={snoozedUntil.get(attempt.id)}
                          />
                        ))}
                      </div>
                    </section>
                  );
                })}
              </section>
            )}
          </div>
        ) : (
          <div
            className="mt-3 rounded-xl border border-dashed border-border p-5 text-center text-[11px] text-muted-foreground"
            data-testid="handoff-brief-empty-prompt"
          >
            <Icon
              className="mx-auto mb-2 text-muted-foreground/80"
              icon={Note01Icon}
              size={20}
            />
            {t(m.emptyPrompt)}
          </div>
        )}
      </div>
    </div>
  );
}
