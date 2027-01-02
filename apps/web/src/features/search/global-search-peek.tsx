import {
  ArrowTurnBackwardIcon,
  ArrowUpRight01Icon,
  Clock01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { HelperPurposeBadge } from "@/features/helpers/helper-purpose-badge";
import { WorkspaceFileIcon } from "@/features/library/workspace-file-icon";
import { AgentHostTag } from "@/features/rooms/agent-computer-badge";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { RoomAvatar } from "@/features/rooms/members/room-avatar";
import { navInboxLingerxMessages as nim } from "@/features/rooms/nav-inbox-lingerx.messages";
import { channelDisplayName } from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { useT } from "@/i18n/use-translation";

import {
  resultTarget,
  SCOPES,
  scopeText,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
import { searchMessages as m } from "./global-search.messages";
import type { SearchTarget } from "./global-search-recent";
import { placeIcon } from "./global-search-rows";
import { HighlightedText } from "./search-highlight";
import { relativeTimeLabel } from "./search-text";

export interface GlobalSearchPeekProps {
  readonly onOpen: (result: SearchResult) => void;
  readonly onOpenSecondary?: (result: SearchResult) => void;
  readonly query: string;
  readonly result: SearchResult | undefined;
  readonly targetContext: TargetContext;
}

const BADGE_CLASS =
  "inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-app-muted";

function canOpenTargetInNewTab(
  result: SearchResult,
  target: SearchTarget,
): boolean {
  return (
    target.kind === "message" ||
    target.kind === "document" ||
    target.kind === "room" ||
    target.kind === "place" ||
    (target.kind === "command" &&
      Boolean(result.kind === "command" && result.command.path))
  );
}

export default function GlobalSearchPeek({
  onOpen,
  onOpenSecondary,
  query,
  result,
  targetContext,
}: GlobalSearchPeekProps) {
  const t = useT();
  if (!result) return <EmptyPeek />;

  const openPrimary = () => onOpen(result);
  if (result.kind === "scope") {
    return (
      <PeekCardShell kind="scope" onOpen={openPrimary} scrollable={false}>
        <ScopePeekBody result={result} />
      </PeekCardShell>
    );
  }
  if (result.kind === "query") {
    return (
      <PeekCardShell kind="query" onOpen={openPrimary} scrollable={false}>
        <RecentQueryPeekBody result={result} />
      </PeekCardShell>
    );
  }

  const target = resultTarget(result, targetContext, t);
  const openSecondary =
    onOpenSecondary && canOpenTargetInNewTab(result, target)
      ? () => onOpenSecondary(result)
      : undefined;
  const body = renderTargetBody(result, target, query, targetContext);
  if (!body) return null;

  return (
    <PeekCardShell
      kind={target.kind}
      onOpen={openPrimary}
      onOpenSecondary={openSecondary}
    >
      {body}
    </PeekCardShell>
  );
}

function renderTargetBody(
  result: SearchResult,
  target: SearchTarget,
  query: string,
  targetContext: TargetContext,
): ReactNode {
  if (result.kind === "message" && target.kind === "message") {
    return <MessagePeekBody query={query} result={result} target={target} />;
  }
  if (result.kind === "document" && target.kind === "document") {
    return <DocumentPeekBody query={query} result={result} target={target} />;
  }
  if (result.kind === "room" && target.kind === "room") {
    return <RoomPeekBody query={query} result={result} target={target} />;
  }
  if (result.kind === "agent" && target.kind === "agent") {
    return (
      <AgentPeekBody
        query={query}
        target={target}
        targetContext={targetContext}
      />
    );
  }
  if (target.kind === "command" || target.kind === "place") {
    return <PlaceOrCommandPeekBody query={query} target={target} />;
  }
  return null;
}

function EmptyPeek() {
  const t = useT();
  return (
    <aside
      aria-label={t(nim.searchPeekRegion)}
      className="global-search-peek items-center justify-center p-5 text-center"
      data-testid="global-search-peek"
    >
      <span className="mb-2 grid size-9 place-items-center rounded-xl bg-card text-app-subtle shadow-outline">
        <Icon icon={Search01Icon} size={16} />
      </span>
      <p className="text-xs font-medium text-app-ink">
        {t(nim.searchPeekEmptyTitle)}
      </p>
      <p className="mt-1 max-w-48 text-xs leading-5 text-app-muted">
        {t(nim.searchPeekEmptyDetail)}
      </p>
    </aside>
  );
}

function PeekCardShell({
  children,
  kind,
  onOpen,
  onOpenSecondary,
  scrollable = true,
}: {
  readonly children: ReactNode;
  readonly kind: string;
  readonly onOpen: () => void;
  readonly onOpenSecondary?: () => void;
  readonly scrollable?: boolean;
}) {
  const t = useT();
  return (
    <aside
      aria-label={t(nim.searchPeekRegion)}
      className={
        scrollable
          ? "global-search-peek justify-between gap-4 overflow-y-auto p-4"
          : "global-search-peek justify-between gap-4 p-4"
      }
      data-peek-kind={kind}
      data-testid="global-search-peek"
    >
      <div className={scrollable ? "min-h-0 space-y-3" : "space-y-3"}>
        {children}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-border/60 pt-3">
        <button
          className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-opacity duration-150 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={onOpen}
          type="button"
        >
          <span>{t(nim.searchPeekOpenAction)}</span>
          <Icon icon={ArrowTurnBackwardIcon} size={12} />
        </button>
        {onOpenSecondary ? (
          <button
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-ink transition-colors duration-150 hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            onClick={onOpenSecondary}
            type="button"
          >
            <span>{t(nim.searchPeekOpenNewTab)}</span>
            <Icon icon={ArrowUpRight01Icon} size={12} />
          </button>
        ) : null}
      </div>
    </aside>
  );
}

function ScopePeekBody({
  result,
}: {
  readonly result: Extract<SearchResult, { kind: "scope" }>;
}) {
  const t = useT();
  const scope = SCOPES[result.tab];
  return (
    <>
      <span className={BADGE_CLASS}>{t(nim.searchPeekScopeContext)}</span>
      <div className="flex items-center gap-2.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-card text-app-ink shadow-outline">
          <Icon icon={scope.icon} size={16} />
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-app-ink">
            {scopeText(scope.label, t)}
          </p>
          <p className="text-xs text-app-muted">{scopeText(scope.hint, t)}</p>
        </div>
      </div>
      <p className="text-xs leading-5 text-app-subtle">
        {t(nim.searchPeekScopeHint)}
      </p>
    </>
  );
}

function RecentQueryPeekBody({
  result,
}: {
  readonly result: Extract<SearchResult, { kind: "query" }>;
}) {
  const t = useT();
  return (
    <>
      <span className={BADGE_CLASS}>{t(nim.searchPeekRecentContext)}</span>
      <div className="flex items-center gap-2.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-card text-app-subtle shadow-outline">
          <Icon icon={Clock01Icon} size={16} />
        </span>
        <p className="min-w-0 break-words text-sm font-medium text-app-ink">
          {result.text}
        </p>
      </div>
      <p className="text-xs leading-5 text-app-subtle">
        {t(nim.searchPeekRecentHint)}
      </p>
    </>
  );
}

function MessagePeekBody({
  query,
  result,
  target,
}: {
  readonly query: string;
  readonly result: Extract<SearchResult, { kind: "message" }>;
  readonly target: Extract<SearchTarget, { kind: "message" }>;
}) {
  const t = useT();
  const fullText = markdownPlainText(result.hit.message.raw_message);
  const timeLabel = relativeTimeLabel(target.createdAt, t);
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate rounded-md bg-muted px-2 py-0.5 text-[11px] font-medium text-app-muted">
          {t(nim.searchPeekMessageContext, { room: target.roomLabel })}
        </span>
        {timeLabel ? (
          <span className="shrink-0 text-[11px] tabular-nums text-app-subtle">
            {timeLabel}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2.5">
        <ActorAvatar
          actorId={target.author.id}
          kind={target.author.kind}
          name={target.author.name}
          size="nav"
        />
        <p className="min-w-0 truncate text-sm font-medium text-app-ink">
          {target.author.name}
        </p>
      </div>
      <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-app-body">
        <HighlightedText query={query} text={fullText} />
      </p>
    </>
  );
}

function DocumentPeekBody({
  query,
  result,
  target,
}: {
  readonly query: string;
  readonly result: Extract<SearchResult, { kind: "document" }>;
  readonly target: Extract<SearchTarget, { kind: "document" }>;
}) {
  const t = useT();
  const snippet = result.document.search_match?.body_snippet?.trim();
  const updatedLabel = relativeTimeLabel(target.updatedAt, t);
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className={BADGE_CLASS}>{t(nim.searchPeekDocumentContext)}</span>
        {updatedLabel ? (
          <span className="shrink-0 text-[11px] tabular-nums text-app-subtle">
            {updatedLabel}
          </span>
        ) : null}
      </div>
      <div className="flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-card shadow-outline">
          <WorkspaceFileIcon compact filename={target.fileName} />
        </span>
        <div className="min-w-0">
          <p className="break-words text-sm font-medium text-app-ink">
            <HighlightedText query={query} text={target.fileName} />
          </p>
          <p className="mt-0.5 text-xs text-app-muted">
            {[target.location, target.ownerName].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>
      {snippet ? (
        <p className="rounded-lg border border-border/70 bg-card p-2.5 text-xs leading-5 text-app-body">
          <HighlightedText query={query} text={snippet} />
        </p>
      ) : null}
    </>
  );
}

function RoomPeekBody({
  query,
  result,
  target,
}: {
  readonly query: string;
  readonly result: Extract<SearchResult, { kind: "room" }>;
  readonly target: Extract<SearchTarget, { kind: "room" }>;
}) {
  const t = useT();
  const channel = result.room.channel;
  const title = channel
    ? channelDisplayName(channel, t, target.name)
    : target.roomKind === "room"
      ? `#${target.name}`
      : target.name;
  const latestText = result.room.latest_message
    ? markdownPlainText(result.room.latest_message.raw_message)
    : "";
  return (
    <>
      <span className={BADGE_CLASS}>{t(nim.searchPeekRoomContext)}</span>
      <div className="flex items-center gap-2.5">
        {channel ? (
          <ChannelBrandIcon
            channel={channel}
            className="rounded-lg"
            size={32}
          />
        ) : (
          <RoomAvatar
            members={(target.members ?? []).map((member) => ({
              display_name: member.name,
              id: member.id,
              kind: member.kind,
            }))}
            size="header"
          />
        )}
        <p className="min-w-0 truncate text-sm font-medium text-app-ink">
          <HighlightedText query={query} text={title} />
        </p>
      </div>
      {target.description ? (
        <p className="text-xs leading-5 text-app-muted">
          <HighlightedText query={query} text={target.description} />
        </p>
      ) : null}
      {latestText ? (
        <p className="line-clamp-4 rounded-lg border border-border/70 bg-card p-2.5 text-xs leading-5 text-app-body">
          {latestText}
        </p>
      ) : null}
    </>
  );
}

function AgentPeekBody({
  query,
  target,
  targetContext,
}: {
  readonly query: string;
  readonly target: Extract<SearchTarget, { kind: "agent" }>;
  readonly targetContext: TargetContext;
}) {
  const t = useT();
  const computer = targetContext.agentComputerByActorId?.get(target.id);
  return (
    <>
      <span className={BADGE_CLASS}>{t(nim.searchPeekAgentContext)}</span>
      <div className="flex items-center gap-3">
        <ActorAvatar
          actorId={target.id}
          avatarKey={target.avatarKey}
          kind="agent"
          name={target.name}
          size="md"
        />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-app-ink">
            <HighlightedText query={query} text={target.name} />
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {target.helperPurpose ? (
              <HelperPurposeBadge purpose={target.helperPurpose} />
            ) : null}
            {computer ? <AgentHostTag identity={computer} /> : null}
          </div>
        </div>
      </div>
      <p className="text-xs leading-5 text-app-muted">
        {target.description || t(m.noDescription)}
      </p>
    </>
  );
}

function PlaceOrCommandPeekBody({
  query,
  target,
}: {
  readonly query: string;
  readonly target: Extract<SearchTarget, { kind: "command" | "place" }>;
}) {
  const t = useT();
  const label =
    target.kind === "command"
      ? nim.searchPeekActionContext
      : nim.searchPeekPlaceContext;
  return (
    <>
      <span className={BADGE_CLASS}>{t(label)}</span>
      <div className="flex items-center gap-2.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-card text-app-ink shadow-outline">
          <Icon icon={placeIcon(target.id)} size={16} />
        </span>
        <p className="min-w-0 truncate text-sm font-medium text-app-ink">
          <HighlightedText query={query} text={target.name} />
        </p>
      </div>
      {target.detail ? (
        <p className="text-xs leading-5 text-app-muted">
          <HighlightedText query={query} text={target.detail} />
        </p>
      ) : null}
    </>
  );
}
