import {
  AiBrain02Icon,
  ArrowUpRight01Icon,
  Message01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useMemo } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/date-format";

import { cardNoticeLines, type NoticeTarget } from "../../cards/card-notice";
import { ActorAvatar } from "../../members/actor-avatar";
import { chatMessages } from "../chat.messages";
import { MessageMarkdown } from "../message-markdown";
import {
  computeMemoryLineDiff,
  formatMemorySourceLabel,
  type ActivityEntry,
  type AgentCommActivityEntry,
  type MemoryUpdateActivityEntry,
  type RoomNoticeActivityEntry,
  type SettledCardActivityEntry,
} from "./activity-group-model";
import { activityGroupMessages as m } from "./activity-group.messages";

const LazyAgentChangeFields = lazy(async () => ({
  default: (await import("../../cards/agent-change-fields")).AgentChangeFields,
}));

export interface AgentActivityDetailDialogProps {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly currentActorId?: string;
  readonly directPeerId?: string;
  readonly entry: ActivityEntry | null;
  readonly onClose: () => void;
  readonly onOpenAgentActivity?: (actorId: string) => void;
  readonly onOpenAgentMemory?: (actor: TeamHubActorRef) => void;
  readonly onOpenDirectChat?: (actorId: string) => void;
  readonly onOpenProfile: (actorId: string) => void;
  readonly onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly tenantId: string;
}

/**
 * Lazy-loaded structured inspection modal for Agent-to-Agent communications,
 * dispatches, memory updates, profile-change notices, and settled approvals,
 * with direct one-click jump actions to the related Agent chat, Info, Memory,
 * Run Activity, or Thread.
 */
export function AgentActivityDetailDialog({
  actorDisplayNames,
  currentActorId,
  directPeerId,
  entry,
  onClose,
  onOpenAgentActivity,
  onOpenAgentMemory,
  onOpenDirectChat,
  onOpenProfile,
  onOpenThread,
  onOpenUrl,
  tenantId,
}: AgentActivityDetailDialogProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);

  if (!entry) return null;

  const title = detailTitleForEntry(entry, t);
  const formattedTime = formatDateTime(
    entry.createdAt,
    {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    },
    locale,
  );

  return (
    <ModalDialog closeOnBackdrop onClose={onClose} size="md" title={title}>
      <div
        className="flex flex-col gap-4 px-5 pt-2 pb-5"
        data-activity-detail-dialog={entry.kind}
      >
        {entry.kind === "agent_comm" ||
        entry.kind === "agent_dispatch" ||
        entry.kind === "agent_progress" ? (
          <AgentCommDetailBody
            actorDisplayNames={actorDisplayNames}
            directPeerId={directPeerId}
            entry={entry}
            formattedTime={formattedTime}
            onClose={onClose}
            onOpenAgentActivity={onOpenAgentActivity}
            onOpenDirectChat={onOpenDirectChat}
            onOpenProfile={onOpenProfile}
            onOpenThread={onOpenThread}
            onOpenUrl={onOpenUrl}
          />
        ) : entry.kind === "memory_update" ? (
          <MemoryUpdateDetailBody
            actorDisplayNames={actorDisplayNames}
            entry={entry}
            formattedTime={formattedTime}
            onClose={onClose}
            onOpenAgentMemory={onOpenAgentMemory}
            onOpenProfile={onOpenProfile}
          />
        ) : entry.kind === "room_notice" ? (
          <RoomNoticeDetailBody
            actorDisplayNames={actorDisplayNames}
            entry={entry}
            formattedTime={formattedTime}
            onClose={onClose}
            onOpenDirectChat={onOpenDirectChat}
            onOpenProfile={onOpenProfile}
          />
        ) : entry.kind === "settled_card" ? (
          <SettledCardDetailBody
            actorDisplayNames={actorDisplayNames}
            currentActorId={currentActorId}
            entry={entry}
            formattedTime={formattedTime}
            onClose={onClose}
            tenantId={tenantId}
          />
        ) : null}
      </div>
    </ModalDialog>
  );
}

function detailTitleForEntry(
  entry: ActivityEntry,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (entry.kind) {
    case "agent_dispatch":
      return t(m.detailDispatchTitle);
    case "agent_comm":
      return t(m.detailCommTitle);
    case "agent_progress":
      return t(m.detailProgressTitle);
    case "memory_update":
      return t(m.detailMemoryTitle);
    case "room_notice":
      return t(m.detailNoticeTitle);
    case "settled_card":
      return t(m.detailCardTitle);
    default:
      return t(m.detailDialogTitle);
  }
}

function AgentCommDetailBody({
  actorDisplayNames,
  directPeerId,
  entry,
  formattedTime,
  onClose,
  onOpenAgentActivity,
  onOpenDirectChat,
  onOpenProfile,
  onOpenThread,
  onOpenUrl,
}: {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly directPeerId?: string;
  readonly entry: AgentCommActivityEntry;
  readonly formattedTime: string;
  readonly onClose: () => void;
  readonly onOpenAgentActivity?: (actorId: string) => void;
  readonly onOpenDirectChat?: (actorId: string) => void;
  readonly onOpenProfile: (actorId: string) => void;
  readonly onOpenThread?: (
    message: TeamHubMessage,
    options?: { focusComposer?: boolean },
  ) => void;
  readonly onOpenUrl?: (url: string) => void;
}) {
  const { t } = useTranslation();
  const senderName =
    actorDisplayNames[entry.sender.id] ?? actorDisplayName(entry.sender, t);
  const recipientNames = entry.recipients.map((recipient) => ({
    actor: recipient,
    name: actorDisplayNames[recipient.id] ?? actorDisplayName(recipient, t),
  }));
  const primaryRecipient = recipientNames[0];
  const threadReplyCount = entry.message.thread?.reply_count ?? 0;

  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-xl border border-border bg-app-surface-soft/50 px-3.5 py-2.5 text-xs">
        <dt className="text-app-muted">{t(m.detailFrom)}</dt>
        <dd className="flex min-w-0 items-center gap-2">
          <span className="block size-5 shrink-0 overflow-hidden rounded-full">
            <ActorAvatar
              actorId={entry.sender.id}
              kind={entry.sender.kind}
              name={senderName}
              showTitle={false}
              size="xxs"
            />
          </span>
          <span className="truncate font-medium text-foreground">
            {senderName}
          </span>
        </dd>
        {recipientNames.length > 0 ? (
          <>
            <dt className="text-app-muted">{t(m.detailTo)}</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-2">
              {recipientNames.map(({ actor, name }) => (
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground"
                  key={actor.id}
                >
                  <span className="block size-4 shrink-0 overflow-hidden rounded-full">
                    <ActorAvatar
                      actorId={actor.id}
                      kind={actor.kind}
                      name={name}
                      showTitle={false}
                      size="micro"
                    />
                  </span>
                  <span className="truncate">{name}</span>
                </span>
              ))}
            </dd>
          </>
        ) : null}
        <dt className="text-app-muted">{t(m.detailTime)}</dt>
        <dd className="text-foreground tabular-nums">{formattedTime}</dd>
      </dl>

      {entry.replyToMessage ? (
        <div className="rounded-lg border-l-2 border-border-hover bg-muted/40 px-3 py-2 text-xs text-app-muted">
          <p className="font-medium text-foreground">
            {t(m.detailRepliedTo, {
              author:
                actorDisplayNames[entry.replyToMessage.author.id] ??
                actorDisplayName(entry.replyToMessage.author, t),
            })}
          </p>
          <p className="mt-0.5 truncate">{entry.replyToMessage.raw_message}</p>
        </div>
      ) : null}

      <div
        className="max-h-[48vh] overflow-y-auto rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground"
        data-activity-detail-body="true"
      >
        {entry.message.raw_message.trim() ? (
          <MessageMarkdown
            authorKind={entry.sender.kind}
            body={entry.message.raw_message}
            mentions={entry.recipients}
            onOpenActor={(actorId) => {
              onClose();
              onOpenProfile(actorId);
            }}
            onOpenUrl={onOpenUrl}
            segments={entry.message.segments}
          />
        ) : (
          <p className="text-app-muted">{t(m.detailNoBody)}</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {onOpenDirectChat && entry.sender.id !== directPeerId ? (
          <Button
            onClick={() => {
              onClose();
              onOpenDirectChat(entry.sender.id);
            }}
            size="compact"
            tone="primary"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
            {t(m.detailOpenDirectChat, { name: senderName })}
          </Button>
        ) : null}
        {onOpenDirectChat &&
        primaryRecipient &&
        primaryRecipient.actor.id !== directPeerId &&
        primaryRecipient.actor.id !== entry.sender.id ? (
          <Button
            onClick={() => {
              onClose();
              onOpenDirectChat(primaryRecipient.actor.id);
            }}
            size="compact"
            tone="secondary"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
            {t(m.detailOpenDirectChat, { name: primaryRecipient.name })}
          </Button>
        ) : null}
        {onOpenThread ? (
          <Button
            onClick={() => {
              onClose();
              onOpenThread(entry.message);
            }}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Message01Icon} size={14} />
            {threadReplyCount > 0
              ? `${t(m.detailOpenThread)} (${threadReplyCount})`
              : t(m.detailOpenThread)}
          </Button>
        ) : null}
        <Button
          onClick={() => {
            onClose();
            onOpenProfile(entry.sender.id);
          }}
          size="compact"
          tone="ghost"
        >
          {t(m.detailOpenAgentInfo)}
        </Button>
        {onOpenAgentActivity ? (
          <Button
            onClick={() => {
              onClose();
              onOpenAgentActivity(entry.sender.id);
            }}
            size="compact"
            tone="ghost"
          >
            {t(m.detailOpenAgentActivity)}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function MemoryUpdateDetailBody({
  actorDisplayNames,
  entry,
  formattedTime,
  onClose,
  onOpenAgentMemory,
  onOpenProfile,
}: {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly entry: MemoryUpdateActivityEntry;
  readonly formattedTime: string;
  readonly onClose: () => void;
  readonly onOpenAgentMemory?: (actor: TeamHubActorRef) => void;
  readonly onOpenProfile: (actorId: string) => void;
}) {
  const { t } = useTranslation();
  const { agent, revision } = entry.event;
  const agentName = actorDisplayNames[agent.id] ?? actorDisplayName(agent, t);
  const diffLines = useMemo(
    () =>
      computeMemoryLineDiff(
        revision.before_memory || revision.before_summary || "",
        revision.after_memory || revision.after_summary || "",
      ),
    [
      revision.after_memory,
      revision.after_summary,
      revision.before_memory,
      revision.before_summary,
    ],
  );

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-app-surface-soft/50 px-3.5 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-app-activity-muted">
            <Icon icon={AiBrain02Icon} size={14} />
          </span>
          <div className="min-w-0">
            <p className="truncate font-medium text-foreground">{agentName}</p>
            <p className="text-app-muted">
              {t(m.detailMemoryRevision, { revision: revision.revision })} ·{" "}
              {formatMemorySourceLabel(revision.source, t)} · {formattedTime}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {revision.added_lines > 0 ? (
            <span className="rounded-md bg-app-activity-diff-add-surface px-2 py-0.5 font-medium text-app-activity-diff-add">
              {t(m.detailMemoryAddedBadge, { count: revision.added_lines })}
            </span>
          ) : null}
          {revision.removed_lines > 0 ? (
            <span className="rounded-md bg-app-activity-diff-del-surface px-2 py-0.5 font-medium text-app-activity-diff-del">
              {t(m.detailMemoryRemovedBadge, { count: revision.removed_lines })}
            </span>
          ) : null}
        </div>
      </div>

      {revision.note.trim() ? (
        <p className="text-xs text-app-muted">{revision.note}</p>
      ) : null}

      <div
        className="max-h-[45vh] overflow-y-auto rounded-xl border border-border bg-card p-3 font-mono text-xs leading-5"
        data-activity-memory-diff="true"
      >
        {diffLines.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {diffLines.map((line, idx) => (
              <li
                className={cn(
                  "rounded-md px-2 py-0.5 break-words",
                  line.kind === "added"
                    ? "bg-app-activity-diff-add-surface text-app-activity-diff-add"
                    : "bg-app-activity-diff-del-surface text-app-activity-diff-del line-through opacity-85",
                )}
                key={`${line.kind}:${idx}`}
              >
                <span aria-hidden="true" className="mr-1.5 select-none">
                  {line.kind === "added" ? "+" : "−"}
                </span>
                {line.text}
              </li>
            ))}
          </ul>
        ) : (
          <p className="font-sans text-app-muted">{t(m.detailMemoryNoDiff)}</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {onOpenAgentMemory ? (
          <Button
            onClick={() => {
              onClose();
              onOpenAgentMemory(agent);
            }}
            size="compact"
            tone="primary"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
            {t(m.detailOpenAgentMemory)}
          </Button>
        ) : null}
        <Button
          onClick={() => {
            onClose();
            onOpenProfile(agent.id);
          }}
          size="compact"
          tone="ghost"
        >
          {t(m.detailOpenAgentInfo)}
        </Button>
      </div>
    </>
  );
}

function RoomNoticeDetailBody({
  actorDisplayNames,
  entry,
  formattedTime,
  onClose,
  onOpenDirectChat,
  onOpenProfile,
}: {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly entry: RoomNoticeActivityEntry;
  readonly formattedTime: string;
  readonly onClose: () => void;
  readonly onOpenDirectChat?: (actorId: string) => void;
  readonly onOpenProfile: (actorId: string) => void;
}) {
  const { t } = useTranslation();
  const notice = entry.notice;
  const authorName =
    actorDisplayNames[entry.message.author.id] ??
    actorDisplayName(entry.message.author, t);

  if (notice?.type === "agent_profile_changed") {
    const changes = Array.isArray(notice.changes)
      ? notice.changes.filter(
          (change) =>
            change != null &&
            typeof change === "object" &&
            typeof change.field === "string",
        )
      : [];
    const targetName =
      actorDisplayNames[notice.agent.id] ?? actorDisplayName(notice.agent, t);
    return (
      <>
        <div className="flex items-center justify-between gap-2 text-xs text-app-muted">
          <span>
            <strong className="font-medium text-foreground">
              {authorName}
            </strong>
            {" · "}
            {targetName}
          </span>
          <span className="tabular-nums">{formattedTime}</span>
        </div>
        {changes.length > 0 ? (
          <div className="rounded-xl border border-border bg-card p-3.5 text-xs">
            <Suspense fallback={null}>
              <LazyAgentChangeFields changes={changes} />
            </Suspense>
          </div>
        ) : null}
        {notice.instructions_changed ? (
          <p className="text-xs text-app-muted">
            {t(chatMessages.instructionsUpdated)}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            onClick={() => {
              onClose();
              onOpenProfile(notice.agent.id);
            }}
            size="compact"
            tone="primary"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
            {t(chatMessages.viewInAgentInfo)}
          </Button>
          {onOpenDirectChat ? (
            <Button
              onClick={() => {
                onClose();
                onOpenDirectChat(notice.agent.id);
              }}
              size="compact"
              tone="ghost"
            >
              {t(m.detailOpenDirectChat, { name: targetName })}
            </Button>
          ) : null}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 text-xs text-app-muted">
        <span className="font-medium text-foreground">{authorName}</span>
        <span className="tabular-nums">{formattedTime}</span>
      </div>
      <p className="rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
        {entry.message.raw_message}
      </p>
    </>
  );
}

function SettledCardDetailBody({
  actorDisplayNames,
  currentActorId,
  entry,
  formattedTime,
  onClose,
  tenantId,
}: {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly currentActorId?: string;
  readonly entry: SettledCardActivityEntry;
  readonly formattedTime: string;
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const inRouter = useInRouterContext();
  const lines = cardNoticeLines(
    { card: entry.card, viewerId: currentActorId },
    translation,
  );
  const firstLink = lines.find((line) => line.link)?.link;
  const requesterName = entry.card.requester
    ? (actorDisplayNames[entry.card.requester.id] ??
      actorDisplayName(entry.card.requester, t))
    : undefined;

  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-xl border border-border bg-app-surface-soft/50 px-3.5 py-2.5 text-xs">
        {requesterName ? (
          <>
            <dt className="text-app-muted">{t(m.detailFrom)}</dt>
            <dd className="font-medium text-foreground">{requesterName}</dd>
          </>
        ) : null}
        <dt className="text-app-muted">{t(m.detailTime)}</dt>
        <dd className="text-foreground tabular-nums">{formattedTime}</dd>
      </dl>
      <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground">
        {lines.map((line, index) => (
          <p className="m-0" key={index}>
            {line.parts.map((part) => part.text).join("")}
          </p>
        ))}
      </div>
      {firstLink ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <NoticeTargetButton
            href={noticeTargetHref(tenantId, firstLink)}
            inRouter={inRouter}
            label={
              firstLink === "apps"
                ? t(m.detailOpenApps)
                : t(m.detailOpenTargetRoom)
            }
            onClose={onClose}
          />
        </div>
      ) : null}
    </>
  );
}

function noticeTargetHref(tenantId: string, target: NoticeTarget): string {
  const base = `/t/${encodeURIComponent(tenantId)}`;
  return target === "apps"
    ? `${base}/apps`
    : `${base}/rooms/${encodeURIComponent(target.room)}/chat`;
}

function NoticeTargetButton({
  href,
  inRouter,
  label,
  onClose,
}: {
  readonly href: string;
  readonly inRouter: boolean;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const className =
    "inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus";
  if (inRouter) {
    return (
      <Link className={className} onClick={onClose} to={href}>
        <Icon icon={ArrowUpRight01Icon} size={14} />
        {label}
      </Link>
    );
  }
  return (
    <a className={className} href={href} onClick={onClose}>
      <Icon icon={ArrowUpRight01Icon} size={14} />
      {label}
    </a>
  );
}
