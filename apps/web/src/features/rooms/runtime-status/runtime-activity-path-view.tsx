import {
  ArrowRight01Icon,
  BubbleChatIcon,
  CheckListIcon,
  Loading03Icon,
  SparklesIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HeadlessMantineProvider, Spoiler } from "@mantine/core";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type {
  TeamHubMessage,
  TeamHubRuntimePresentationEventRecord,
  TeamHubRunVisibilityKind,
} from "@/features/teamhub/teamhub-types";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import { MessageMarkdown } from "../chat/message-markdown";
import {
  projectRuntimeActivityPath,
  type ActivityRecovery,
  type RuntimeActivityPathItem,
  type RuntimeActivityLifecycle,
  type RuntimeActivityPathToolCall,
} from "./runtime-activity-path";
import type { RuntimeActivityEntry } from "./runtime-presentation-events";
import { RuntimeActivityEntries } from "./runtime-activity-entries";
import {
  formatFailureTimestamp,
  formatRuntimeFailureDiagnostics,
  runtimeFailureDiagnostic,
  runtimeFailureMessage,
  runtimeRunTriggerLabel,
} from "./runtime-failure-message";
import { CopyDiagnosticsButton } from "./failure-diagnostics-card";
import type { RuntimeExecutionFailure } from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import { TaskActivityBlock } from "./task-activity-block";
import {
  toolAppearance,
  toolGroupPresentation,
  toolPresentation,
} from "./runtime-tool-presentation";

const EMPTY_MESSAGES: readonly TeamHubMessage[] = [];

export interface RuntimeActivityRunMetadata {
  agentDisplayName?: string;
  attemptCount?: number;
  failedAt?: string;
  failure?: RuntimeExecutionFailure;
  roomId?: string;
  runId?: string;
  stopReason?: string;
  visibilityKind?: TeamHubRunVisibilityKind;
  visibilityTitle?: string;
}

export function RuntimeActivityPath({
  messages = EMPTY_MESSAGES,
  records,
  lifecycle = "active",
  embedded = false,
  runMetadata,
}: {
  messages?: readonly TeamHubMessage[];
  lifecycle?: RuntimeActivityLifecycle;
  embedded?: boolean;
  records: readonly TeamHubRuntimePresentationEventRecord[];
  runMetadata?: RuntimeActivityRunMetadata;
}) {
  const t = useT();
  const items = useMemo(
    () =>
      projectRuntimeActivityPath(records, replyTextById(messages), lifecycle),
    [messages, records, lifecycle],
  );
  const containerRef = useRef<HTMLOListElement>(null);
  const shouldFollowLatestRef = useRef(true);
  const [showEarlier, setShowEarlier] = useState(false);
  const latestKey = items.at(-1)?.key;
  const conciseItems = useMemo(
    () => compactActivityItems(items, t),
    [items, t],
  );
  const recentItems = conciseItems.slice(-8);
  const latestPlan = [...conciseItems]
    .reverse()
    .find((item) => item.kind === "plan");
  const pinnedPlan =
    latestPlan && !recentItems.some((item) => item.key === latestPlan.key)
      ? [latestPlan]
      : [];
  const earlierCount = Math.max(
    0,
    items.length - recentItems.length - pinnedPlan.length,
  );
  const visibleItems = showEarlier ? items : [...pinnedPlan, ...recentItems];

  useEffect(() => {
    if (embedded || !shouldFollowLatestRef.current) return;
    const container = containerRef.current;
    if (!container) return;
    const animationFrame = requestAnimationFrame(() => {
      if (!container.lastElementChild) return;
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const top = Math.max(0, container.scrollHeight - container.clientHeight);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({
          behavior: reduceMotion ? "auto" : "smooth",
          top,
        });
        return;
      }
      container.scrollTop = top;
    });
    return () => cancelAnimationFrame(animationFrame);
  }, [latestKey, items.length, showEarlier, embedded]);

  return (
    <ol
      aria-label={t(m.activityLog)}
      className={
        embedded
          ? "space-y-2 bg-card px-4 py-3 text-xs leading-5 text-app-muted"
          : "workspace-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain bg-card px-4 py-3 text-xs font-normal leading-5 text-app-muted"
      }
      onScroll={(event) => {
        const container = event.currentTarget;
        shouldFollowLatestRef.current =
          container.scrollHeight -
            container.scrollTop -
            container.clientHeight <=
          32;
      }}
      ref={containerRef}
    >
      {earlierCount > 0 || showEarlier ? (
        <li className="pb-1">
          <button
            className="inline-flex min-h-7 items-center rounded-md px-1 text-[12px] font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
            onClick={() => {
              const next = !showEarlier;
              shouldFollowLatestRef.current = !next;
              setShowEarlier(next);
            }}
            type="button"
          >
            {showEarlier
              ? t(m.showLessActivity)
              : t(m.showAllActivity, { count: earlierCount })}
          </button>
        </li>
      ) : null}
      {visibleItems.map((item) => (
        <RuntimeActivityPathRow
          item={item}
          key={item.key}
          runMetadata={runMetadata}
        />
      ))}
    </ol>
  );
}

function compactActivityItems(
  items: readonly RuntimeActivityPathItem[],
  t: Translate,
): RuntimeActivityPathItem[] {
  const lastReplyKey = [...items]
    .reverse()
    .find((item) => item.kind === "reply")?.key;
  const concise: RuntimeActivityPathItem[] = [];
  for (const item of items) {
    if (item.kind === "reply" && item.key !== lastReplyKey) continue;
    if (item.kind === "tool_calls" && isSuccessfulMessageOnlyGroup(item)) {
      continue;
    }
    const previous = concise.at(-1);
    if (
      previous &&
      isRepeatableActivityItem(item) &&
      isRepeatableActivityItem(previous) &&
      activityItemLabel(previous, t) === activityItemLabel(item, t)
    ) {
      // One row per repeated step. A failure this same step then got past
      // would otherwise vanish, so the two lines it published stay on the row.
      const failed = publishedLine(previous);
      const succeeded = publishedLine(item);
      if (
        (item.kind === "command" ||
          item.kind === "activity" ||
          item.kind === "tool_calls") &&
        activityIdentity(previous) === activityIdentity(item) &&
        stepOutcome(previous) === "failed" &&
        stepOutcome(item) === "succeeded" &&
        failed &&
        succeeded &&
        failed !== succeeded
      ) {
        concise[concise.length - 1] = {
          ...item,
          recovery: { failed, succeeded },
        };
        continue;
      }
      concise[concise.length - 1] = item;
      continue;
    }
    concise.push(item);
  }
  return concise;
}

function isSuccessfulMessageOnlyGroup(
  item: Extract<RuntimeActivityPathItem, { kind: "tool_calls" }>,
) {
  return (
    item.calls.length > 0 &&
    item.calls.every((call) => {
      return (
        toolAppearance(call.kind).category === "message" &&
        call.outcome !== "failed" &&
        !call.unconfirmed
      );
    })
  );
}

function isRepeatableActivityItem(item: RuntimeActivityPathItem) {
  return ["command", "activity", "tool_calls", "reply"].includes(item.kind);
}

/** The command, interaction, or tool names that make two steps the same step. */
function activityIdentity(item: RuntimeActivityPathItem): string {
  if (item.kind === "command") return `command:${item.name}`;
  if (item.kind === "activity") return `activity:${item.title}`;
  if (item.kind === "tool_calls") {
    return `tools:${item.calls.map((call) => `${call.kind}:${call.name}`).join("\n")}`;
  }
  return item.kind;
}

function stepOutcome(
  item: RuntimeActivityPathItem,
): "failed" | "succeeded" | undefined {
  if (item.kind === "command" || item.kind === "activity") {
    return item.outcome === "failed" || item.outcome === "succeeded"
      ? item.outcome
      : undefined;
  }
  if (item.kind !== "tool_calls" || item.calls.length === 0) return undefined;
  if (item.calls.every((call) => call.outcome === "failed")) return "failed";
  if (item.calls.every((call) => call.outcome === "succeeded"))
    return "succeeded";
  return undefined;
}

/**
 * One tool group is already a single row. When every call is the same tool
 * and an earlier call failed before a later one succeeded, both lines belong
 * on that row.
 */
function recoveryAcrossCalls(
  calls: readonly RuntimeActivityPathToolCall[],
): ActivityRecovery | undefined {
  const first = calls[0];
  if (!first || calls.length < 2) return undefined;
  if (
    !calls.every((call) => call.kind === first.kind && call.name === first.name)
  ) {
    return undefined;
  }
  let failed: string | undefined;
  let succeeded: string | undefined;
  for (const call of calls) {
    const line = firstPublishedLine(call.entries);
    if (!line) continue;
    if (call.outcome === "failed") failed = line;
    if (call.outcome === "succeeded" && failed && line !== failed)
      succeeded = line;
  }
  if (!failed || !succeeded) return undefined;
  return { failed, succeeded };
}

/** The first line a step published besides the command or input it was given. */
function publishedLine(item: RuntimeActivityPathItem): string | undefined {
  const entries =
    item.kind === "command" || item.kind === "activity"
      ? item.entries
      : item.kind === "tool_calls"
        ? (item.calls.at(-1)?.entries ?? [])
        : [];
  return firstPublishedLine(entries);
}

function firstPublishedLine(
  entries: readonly RuntimeActivityEntry[],
): string | undefined {
  const input = entries.find(
    (entry) =>
      entry.type === "content" &&
      (entry.block.format === "code" || entry.block.format === "json"),
  );
  for (const entry of entries) {
    if (entry === input) continue;
    const line = entryLine(entry);
    if (!line) continue;
    return line.length > 160 ? `${line.slice(0, 157).trimEnd()}...` : line;
  }
  return undefined;
}

function entryLine(entry: RuntimeActivityEntry): string | undefined {
  const text = entry.type === "content" ? entry.block.content : entry.detail;
  const line = text.trim().split("\n", 1)[0]?.trim();
  return line || undefined;
}

function activityItemLabel(
  item: RuntimeActivityPathItem,
  t: Translate,
): string {
  if (item.kind === "command") {
    return toolPresentation(t, "command").summary;
  }
  if (item.kind === "activity") {
    return toolPresentation(t, item.activityKind).summary;
  }
  if (item.kind === "tool_calls") {
    return toolGroupPresentation(
      t,
      item.calls.map((call) =>
        toolPresentation(t, call.kind, call.name, call.entries),
      ),
    ).label;
  }
  if (item.kind === "reply") return t(m.preparedReply);
  return item.kind;
}

function RuntimeActivityPathRow({
  item,
  runMetadata,
}: {
  item: RuntimeActivityPathItem;
  runMetadata?: RuntimeActivityRunMetadata;
}) {
  const { language, t } = useTranslation();
  if (item.kind === "thinking") {
    return (
      <li className="runtime-activity-step flex min-h-8 items-start gap-2 py-1.5">
        <Icon
          icon={SparklesIcon}
          className="mt-0.5 shrink-0 text-app-muted"
          size={14}
        />
        <ThinkingText>
          <div className="whitespace-pre-wrap break-words leading-5">
            {item.title}
            {item.active ? (
              <span aria-hidden="true" className="town-caret" />
            ) : null}
          </div>
        </ThinkingText>
        {item.active ? <ActiveMark /> : null}
      </li>
    );
  }
  if (item.kind === "task") {
    return (
      <TaskActivityBlock
        active={item.active}
        command={item.command}
        failed={item.failed}
        taskId={item.taskId}
      />
    );
  }
  if (item.kind === "command") {
    const presentation = toolPresentation(t, "command");
    return (
      <ActivitySummaryRow
        active={item.active}
        unconfirmed={item.unconfirmed}
        entries={item.entries}
        icon={presentation.glyph}
        outcome={item.outcome}
        recovery={item.recovery}
        summary={presentation.summary}
        tool={item.title}
      />
    );
  }
  if (item.kind === "activity") {
    const presentation = toolPresentation(t, item.activityKind);
    return (
      <ActivitySummaryRow
        active={item.active}
        unconfirmed={item.unconfirmed}
        entries={item.entries}
        icon={presentation.glyph}
        outcome={item.outcome}
        recovery={item.recovery}
        summary={presentation.summary}
        tool={item.title}
      />
    );
  }
  if (item.kind === "tool_calls") {
    return <ToolCallsRow calls={item.calls} recovery={item.recovery} />;
  }
  if (item.kind === "plan") {
    return <PlanRow item={item} />;
  }
  if (item.kind === "reply") {
    return <ReplyRow text={item.text} />;
  }
  const effectiveFailure = item.failure ?? runMetadata?.failure;
  const detail = effectiveFailure?.detail?.trim();
  const diagnostic = runtimeFailureDiagnostic(effectiveFailure);
  const isFailureOutcome = item.tone === "failed" || Boolean(effectiveFailure);
  const locale = formatLocale(language);
  const formattedFailedAt = formatFailureTimestamp(
    runMetadata?.failedAt,
    locale,
  );
  const formattedQuotaReset = formatFailureTimestamp(
    effectiveFailure?.quota_resets_at,
    locale,
  );
  const triggerLabel = runtimeRunTriggerLabel(
    t,
    runMetadata?.visibilityKind,
    runMetadata?.visibilityTitle,
  );
  const trimmedProfile = effectiveFailure?.profile_id?.trim();
  const reasonText = isFailureOutcome
    ? runtimeFailureMessage(t, effectiveFailure)
    : t(m.runCanceled);
  const diagnosticsText = isFailureOutcome
    ? formatRuntimeFailureDiagnostics({
        agentDisplayName: runMetadata?.agentDisplayName,
        attemptCount: runMetadata?.attemptCount,
        failedAt: runMetadata?.failedAt,
        failure: effectiveFailure,
        reason: reasonText,
        roomId: runMetadata?.roomId,
        runId: runMetadata?.runId,
        stopReason: runMetadata?.stopReason,
        visibilityKind: runMetadata?.visibilityKind,
        visibilityTitle: runMetadata?.visibilityTitle,
      })
    : "";
  const hasMetadata = Boolean(
    formattedFailedAt ||
    (runMetadata?.attemptCount !== undefined && runMetadata.attemptCount > 1) ||
    formattedQuotaReset ||
    trimmedProfile ||
    triggerLabel ||
    runMetadata?.runId,
  );
  return (
    <li className="runtime-activity-step py-1.5">
      {/* A failed Run reads as a quiet note with an amber dot, never error
          red; an interrupted one says why it stopped without the dot. */}
      <p
        className={
          item.tone === "failed"
            ? "flex items-baseline gap-1.5 text-app-muted"
            : undefined
        }
      >
        {item.tone === "failed" ? (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 -translate-y-px rounded-full bg-app-warning"
          />
        ) : null}
        <span>{reasonText}</span>
      </p>
      {diagnostic ? (
        <p
          className="mt-1 font-mono text-[11px] leading-4 text-app-subtle select-text"
          data-runtime-failure-diagnostic=""
        >
          {diagnostic}
        </p>
      ) : null}
      {detail ? (
        <p
          className="mt-1.5 break-words rounded-sm border border-app-border bg-app-surface-soft px-2 py-1.5 font-mono text-[12px] leading-4 text-app-muted select-text"
          data-runtime-failure-detail=""
        >
          {detail}
        </p>
      ) : null}
      {isFailureOutcome && hasMetadata ? (
        <dl
          className="mt-2 space-y-0.5 rounded-sm border border-app-border/70 bg-app-surface-soft/50 px-2 py-1.5 text-[11px] leading-4 text-app-muted"
          data-runtime-failure-metadata=""
        >
          {triggerLabel ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureTriggerLabel)}
              </dt>
              <dd className="min-w-0 truncate text-right">{triggerLabel}</dd>
            </div>
          ) : null}
          {formattedFailedAt ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureFailedAt)}
              </dt>
              <dd className="min-w-0 truncate text-right tabular-nums">
                {formattedFailedAt}
                {runMetadata?.attemptCount !== undefined &&
                runMetadata.attemptCount > 1
                  ? ` · ${t(m.failureAttempts, { count: runMetadata.attemptCount })}`
                  : null}
              </dd>
            </div>
          ) : runMetadata?.attemptCount !== undefined &&
            runMetadata.attemptCount > 1 ? (
            <div className="tabular-nums">
              {t(m.failureAttempts, { count: runMetadata.attemptCount })}
            </div>
          ) : null}
          {formattedQuotaReset ? (
            <div className="text-(--app-status-warning-text)">
              {t(m.failureQuotaResetsAt, { time: formattedQuotaReset })}
            </div>
          ) : null}
          {trimmedProfile ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="shrink-0 text-app-subtle">
                {t(m.failureProfileId)}
              </dt>
              <dd className="min-w-0 truncate text-right font-mono select-text">
                {trimmedProfile}
              </dd>
            </div>
          ) : null}
          {runMetadata?.runId ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="shrink-0 text-app-subtle">{t(m.failureRunId)}</dt>
              <dd className="min-w-0 truncate text-right font-mono text-[10px] text-app-subtle select-text">
                {runMetadata.runId}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {isFailureOutcome && diagnosticsText ? (
        <div className="mt-2">
          <CopyDiagnosticsButton compact diagnosticsText={diagnosticsText} />
        </div>
      ) : null}
    </li>
  );
}

function ActivitySummaryRow({
  active,
  unconfirmed,
  entries,
  icon,
  outcome,
  recovery,
  summary,
  tool,
}: {
  active: boolean;
  unconfirmed?: boolean;
  entries: RuntimeActivityPathToolCall["entries"];
  icon: IconSvgElement;
  outcome: RuntimeActivityPathToolCall["outcome"];
  recovery?: ActivityRecovery;
  summary: string;
  tool: string;
}) {
  const t = useT();
  return (
    <li className="runtime-activity-step">
      <details className="group">
        <summary
          className={`flex min-h-8 cursor-pointer list-none gap-2 py-1.5 hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden ${recovery ? "items-start" : "items-center"}`}
        >
          <Icon
            className={recovery ? "mt-0.5 shrink-0" : "shrink-0"}
            icon={icon}
            size={14}
          />
          <span className="min-w-0 flex-1">
            <span
              className={
                active ? "block truncate town-shimmer-text" : "block truncate"
              }
              title={summary}
            >
              {summary}
            </span>
            {recovery ? <RecoveryLines recovery={recovery} /> : null}
          </span>
          {active ? <ActiveMark /> : null}
          {unconfirmed ? (
            <span className="text-[10px] text-app-muted">
              {t(m.unconfirmed)}
            </span>
          ) : null}
          <Icon
            icon={ArrowRight01Icon}
            className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
            size={14}
          />
        </summary>
        <div className="pb-2 pl-[1.45rem]">
          <RuntimeActivityEntries
            entries={entries}
            outcome={outcome}
            title={summary}
            tool={tool}
          />
        </div>
      </details>
    </li>
  );
}

function RecoveryLines({ recovery }: { recovery: ActivityRecovery }) {
  return (
    <span className="mt-0.5 block min-w-0">
      <span className="block truncate text-app-danger">{recovery.failed}</span>
      <span className="block truncate text-app-body">{recovery.succeeded}</span>
    </span>
  );
}

function ToolCallsRow({
  calls,
  recovery,
}: {
  calls: readonly RuntimeActivityPathToolCall[];
  recovery?: ActivityRecovery;
}) {
  const t = useT();
  const active = calls.some((call) => call.active);
  const presentedCalls = calls.map((call) => {
    return {
      ...call,
      ...toolPresentation(t, call.kind, call.name, call.entries),
    };
  });
  const { glyph: groupGlyph, label } = toolGroupPresentation(t, presentedCalls);
  const lines = recovery ?? recoveryAcrossCalls(calls);
  return (
    <li className="runtime-activity-step">
      <details className="group">
        <summary
          className={`flex min-h-8 cursor-pointer list-none gap-2 py-1.5 hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden ${lines ? "items-start" : "items-center"}`}
        >
          <span
            className={`relative inline-flex size-[15px] shrink-0 items-center justify-center ${lines ? "mt-0.5" : ""}`}
          >
            <Icon
              className="absolute inset-0 m-auto transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 group-open:opacity-0 [@media(hover:none)]:opacity-0 motion-reduce:transition-none"
              icon={groupGlyph}
              size={14}
            />
            <Icon
              icon={ArrowRight01Icon}
              className="absolute inset-0 m-auto opacity-0 transition-[opacity,transform] group-hover:opacity-100 group-focus-within:opacity-100 group-open:opacity-100 group-open:rotate-90 [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
              size={14}
            />
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={
                active ? "block truncate town-shimmer-text" : "block truncate"
              }
              title={label}
            >
              {label}
            </span>
            {lines ? <RecoveryLines recovery={lines} /> : null}
          </span>
          {active ? <ActiveMark /> : null}
        </summary>
        <ul className="space-y-1 pb-2 pl-[1.45rem]">
          {presentedCalls.map((call) => {
            const { glyph, label } = call;
            const labeledName = t(m.labeled, { label, value: call.name });
            const name = (
              <>
                <span
                  aria-label={label}
                  className="inline-flex shrink-0"
                  role="img"
                >
                  <Icon icon={glyph} size={14} />
                </span>
                <span className="min-w-0 flex-1 truncate" title={labeledName}>
                  {call.summary}
                </span>
                {call.active ? <ActiveMark /> : null}
                {call.unconfirmed ? (
                  <span className="text-[10px] text-app-muted">
                    {t(m.unconfirmed)}
                  </span>
                ) : null}
              </>
            );
            return (
              <li className="min-w-0" key={call.id}>
                <details className="group/tool">
                  <summary className="flex min-h-7 cursor-pointer list-none items-center gap-2 py-0.5 hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden">
                    {name}
                  </summary>
                  <RuntimeActivityEntries
                    entries={call.entries}
                    outcome={call.outcome}
                    title={labeledName}
                    tool={call.name}
                  />
                </details>
              </li>
            );
          })}
        </ul>
      </details>
    </li>
  );
}

function ReplyRow({ text }: { text: string }) {
  const t = useT();
  return (
    <li className="runtime-activity-step py-1.5">
      <details className="group/reply">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 hover:text-app-body focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-app-focus [&::-webkit-details-marker]:hidden">
          <Icon icon={BubbleChatIcon} className="shrink-0" size={14} />
          <span className="min-w-0 flex-1 truncate">{t(m.preparedReply)}</span>
          <Icon
            icon={ArrowRight01Icon}
            className="shrink-0 transition-transform group-open/reply:rotate-90 motion-reduce:transition-none"
            size={14}
          />
        </summary>
        <div className="pb-2 pl-[1.45rem] pt-1 text-app-body">
          <MessageMarkdown authorKind="agent" body={text} />
        </div>
      </details>
    </li>
  );
}

function PlanRow({
  item,
}: {
  item: Extract<RuntimeActivityPathItem, { kind: "plan" }>;
}) {
  const t = useT();
  return (
    <li className="runtime-activity-step py-1.5">
      <div className="flex min-h-8 items-center gap-2">
        <Icon icon={CheckListIcon} className="shrink-0" size={14} />
        <span className="min-w-0 flex-1 truncate">{t(m.plan)}</span>
      </div>
      {item.explanation ? (
        <p className="whitespace-pre-wrap break-words pb-1 pl-[1.45rem]">
          {item.explanation}
        </p>
      ) : null}
      <ol aria-label={t(m.runPlan)} className="space-y-1 pb-1 pl-[1.45rem]">
        {item.steps.map((step) => (
          <li
            className="flex min-w-0 items-start gap-2"
            key={`${step.status}:${step.content}`}
          >
            <PlanMark status={step.status} />
            <span className="min-w-0 break-words">{step.content}</span>
          </li>
        ))}
      </ol>
    </li>
  );
}

function PlanMark({
  status,
}: {
  status: Extract<
    RuntimeActivityPathItem,
    { kind: "plan" }
  >["steps"][number]["status"];
}) {
  const t = useT();
  if (status === "in_progress") {
    return (
      <Icon
        icon={Loading03Icon}
        className="mt-1 shrink-0 animate-spin text-app-info motion-reduce:animate-none"
        size={12}
      />
    );
  }
  if (status === "completed") {
    return (
      <span
        aria-label={t(m.stateCompleted)}
        className="mt-1 inline-flex shrink-0 text-app-success"
        role="img"
      >
        <Icon icon={Tick02Icon} size={12} />
      </span>
    );
  }
  return (
    <span className="mt-2 size-1.5 shrink-0 rounded-full bg-app-border-strong" />
  );
}

// Spoiler owns measurement, resize updates, disclosure state and ARIA wiring.
// Headless mode keeps the existing app styles and avoids global Mantine CSS.
function ThinkingText({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <HeadlessMantineProvider>
      <Spoiler
        className="flex min-w-0 flex-1 flex-col items-start [--mantine-scale:1]"
        classNames={{
          content: "order-first w-full overflow-hidden",
          control:
            "mt-1 inline-flex min-h-7 items-center rounded-md px-1 text-xs font-medium text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus",
        }}
        hideLabel={t(m.showLess)}
        maxHeight={40}
        showLabel={t(m.showMore)}
      >
        {children}
      </Spoiler>
    </HeadlessMantineProvider>
  );
}

function replyTextById(messages: readonly TeamHubMessage[]) {
  return new Map(
    messages.map((message) => [message.id, message.raw_message.trim()]),
  );
}

function ActiveMark() {
  const t = useT();
  return (
    <span
      aria-label={t(m.inProgress)}
      className="town-dots shrink-0 text-app-muted"
      role="img"
    >
      <span />
      <span />
      <span />
    </span>
  );
}
