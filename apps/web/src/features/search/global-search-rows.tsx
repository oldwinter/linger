import {
  Activity01Icon,
  AiBrain01Icon,
  AiChipIcon,
  ArrowRight01Icon,
  ArrowTurnBackwardIcon,
  BookOpen01Icon,
  Building02Icon,
  Calendar03Icon,
  Cancel01Icon,
  Clock01Icon,
  Compass01Icon,
  DashboardSquare01Icon,
  Flag01Icon,
  FlashIcon,
  Globe02Icon,
  HeadphonesIcon,
  Idea01Icon,
  InformationCircleIcon,
  Key01Icon,
  KeyboardIcon,
  LaptopIcon,
  LibrariesIcon,
  Message01Icon,
  Mic01Icon,
  PinIcon,
  Plug01Icon,
  Pulse01Icon,
  Search01Icon,
  Settings01Icon,
  Shield01Icon,
  ShuffleIcon,
  SmartPhone01Icon,
  SparklesIcon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import type { CSSProperties, ReactNode } from "react";

import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { WorkspaceFileIcon } from "@/features/library/workspace-file-icon";
import { HelperPurposeBadge } from "@/features/helpers/helper-purpose-badge";
import { helperUiMsg } from "@/features/helpers/ui.messages";
import { AgentHostTag } from "@/features/rooms/agent-computer-badge";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { RoomAvatar } from "@/features/rooms/members/room-avatar";
import { anotherMeChannelsMessages } from "@/features/rooms/side-chat/another-me-channels-lingerx/another-me-channels.messages";
import { channelDisplayName } from "@/features/rooms/side-chat/another-me-channels-lingerx/channel-registry";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  resultTarget,
  SCOPES,
  scopeText,
  type AgentComputerIdentity,
  type GroupTab,
  type SearchResult,
  type TargetContext,
} from "./global-search-model";
import { searchMessages as m } from "./global-search.messages";
import type { SearchTarget } from "./global-search-recent";
import { commandPaletteLingerxMessages as cpm } from "./command-palette-lingerx/command-palette-lingerx.messages";
import { canonicalPinId } from "./command-palette-lingerx/command-palette-pins-storage";
import { derivedSettingsIcon } from "./command-palette-lingerx/derived-settings-places";
import { HighlightedText } from "./search-highlight";
import { relativeTimeLabel, snippetAround } from "./search-text";

export function EmptyState({
  action,
  detail,
  title,
  tone = "muted",
}: {
  action?: { label: string; onSelect: () => void };
  detail: string;
  title: string;
  tone?: "danger" | "muted";
}) {
  return (
    <div
      className="global-search-enter flex h-full flex-col items-center justify-center gap-1 px-6 text-center"
      role={tone === "danger" ? "alert" : "status"}
    >
      <span className="mb-2 grid size-10 place-items-center rounded-xl bg-(--app-field-surface) text-muted-foreground shadow-outline">
        <Icon icon={Search01Icon} size={20} />
      </span>
      <p className="max-w-full text-sm font-medium text-foreground [overflow-wrap:anywhere]">
        {title}
      </p>
      <p
        className={`max-w-full text-sm [overflow-wrap:anywhere] ${tone === "danger" ? "text-(--app-status-danger-text)" : "text-muted-foreground"}`}
      >
        {detail}
      </p>
      {action ? (
        <button
          className="mt-3 h-8 rounded-full border border-border px-3 text-xs font-medium text-foreground transition-colors duration-150 hover:border-foreground/15 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          onClick={action.onSelect}
          type="button"
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

/** Placeholder rows with the real row geometry, so results replace them in place. */
export function SkeletonRows() {
  return (
    <div aria-hidden>
      {["w-2/5", "w-1/3", "w-1/2"].map((width) => (
        <div className="flex h-[52px] items-center gap-3 px-3" key={width}>
          <Skeleton className="size-8 shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className={`h-2.5 ${width}`} />
            <Skeleton className="h-2 w-3/4" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function ScopeCard({
  active,
  highlighted,
  index,
  onActivate,
  onOpen,
  tab,
}: {
  active: boolean;
  highlighted: boolean;
  index: number;
  onActivate: () => void;
  onOpen: () => void;
  tab: GroupTab;
}) {
  const t = useT();
  const scope = SCOPES[tab];
  return (
    <button
      aria-selected={active}
      className={`global-search-enter group/scope grid h-14 grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border px-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
        highlighted
          ? "border-app-border-strong bg-app-hover"
          : "border-app-border hover:border-app-border-strong hover:bg-app-hover"
      }`}
      id={`global-search-result-${index}`}
      onClick={onOpen}
      onMouseMove={onActivate}
      role="option"
      style={{ "--enter-index": index } as CSSProperties}
      type="button"
    >
      <span className="grid size-9 place-items-center rounded-md bg-muted text-muted-foreground">
        <Icon icon={scope.icon} size={16} />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-medium text-app-ink">
          {scopeText(scope.label, t)}
        </span>
        <span className="block truncate text-xs text-app-muted">
          {scopeText(scope.hint, t)}
        </span>
      </span>
      <Icon
        className={`text-muted-foreground transition-[opacity,transform] duration-[var(--app-micro-duration)] ${
          highlighted ? "translate-x-0 opacity-100" : "-translate-x-1 opacity-0"
        } group-hover/scope:translate-x-0 group-hover/scope:opacity-100`}
        icon={ArrowRight01Icon}
        size={14}
      />
    </button>
  );
}

export function ResultRow({
  active,
  context,
  highlighted,
  enterIndex,
  index,
  onActivate,
  onOpen,
  onRemoveRecent,
  onTogglePin,
  pinned = false,
  query,
  result,
}: {
  active: boolean;
  context: TargetContext;
  highlighted: boolean;
  enterIndex: number;
  index: number;
  onActivate: () => void;
  onOpen: () => void;
  /** Forgets a recent query; only recent rows carry the control. */
  onRemoveRecent: (text: string) => void;
  /** Toggles pinning for commands, settings, and navigation places. */
  onTogglePin?: (pinId: string) => void;
  pinned?: boolean;
  query: string;
  result: SearchResult;
}) {
  // Read before the early return so the row follows a language switch.
  const t = useT();
  if (result.kind === "query") {
    return (
      <div
        className="global-search-enter flex h-10 items-center"
        onMouseMove={onActivate}
        role="presentation"
        style={{ "--enter-index": enterIndex } as CSSProperties}
      >
        <button
          aria-selected={active}
          className="relative z-[1] grid h-10 min-w-0 flex-1 grid-cols-[32px_minmax(0,1fr)] items-center gap-3 rounded-sm px-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-row
          id={`global-search-result-${index}`}
          onClick={onOpen}
          role="option"
          type="button"
        >
          <span className="grid size-8 place-items-center text-app-subtle">
            <Icon
              className="global-search-query-glyph"
              icon={Clock01Icon}
              size={14}
            />
          </span>
          <span className="truncate text-sm text-app-ink">{result.text}</span>
        </button>
        <button
          aria-keyshortcuts="Delete"
          aria-label={t(m.removeRecentSearch, { query: result.text })}
          className="relative z-[1] mr-2 grid size-8 shrink-0 place-items-center rounded-md text-app-subtle opacity-60 transition-[opacity,color,background-color] duration-150 hover:bg-app-hover hover:text-app-ink hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-voice-risk="never"
          onClick={() => onRemoveRecent(result.text)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </div>
    );
  }
  if (result.kind === "scope") return null;
  const target = resultTarget(result, context, t);
  const pinId = canonicalPinId(result);
  const canPin = Boolean(pinId && onTogglePin);
  const meta =
    target.kind === "message"
      ? relativeTimeLabel(target.createdAt, t)
      : target.kind === "document"
        ? relativeTimeLabel(target.updatedAt, t)
        : "";
  const rowContent = (
    <>
      <TargetRowContent
        agentComputer={
          target.kind === "agent"
            ? context.agentComputerByActorId?.get(target.id)
            : undefined
        }
        query={query}
        roomChannel={result.kind === "room" ? result.room.channel : undefined}
        target={target}
        text={
          result.kind === "message"
            ? markdownPlainText(result.hit.message.raw_message)
            : undefined
        }
      />
      <span className="grid min-w-10 justify-items-end">
        <span
          className={`col-start-1 row-start-1 whitespace-nowrap text-xs tabular-nums text-app-subtle transition-opacity duration-[var(--app-micro-duration)] ${
            highlighted ? "opacity-0" : "opacity-100"
          }`}
        >
          {meta}
        </span>
        <span
          className={`col-start-1 row-start-1 transition-[opacity,transform] duration-[var(--app-micro-duration)] ${
            highlighted
              ? "translate-x-0 opacity-100"
              : "translate-x-1 opacity-0"
          }`}
        >
          <ShortcutKey>
            <Icon icon={ArrowTurnBackwardIcon} size={12} />
          </ShortcutKey>
        </span>
      </span>
    </>
  );
  if (
    canPin &&
    pinId &&
    onTogglePin &&
    (target.kind === "command" || target.kind === "place")
  ) {
    const pinLabel = pinned
      ? t(cpm.unpinActionAria, { name: target.name })
      : t(cpm.pinActionAria, { name: target.name });
    return (
      <div
        className="group/search-row flex h-[52px] items-center"
        onMouseMove={onActivate}
        role="presentation"
      >
        <button
          aria-selected={active}
          className="global-search-enter relative z-[1] grid h-[52px] min-w-0 flex-1 grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-3 rounded-sm px-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-row
          id={`global-search-result-${index}`}
          onClick={onOpen}
          role="option"
          style={{ "--enter-index": enterIndex } as CSSProperties}
          type="button"
        >
          {rowContent}
        </button>
        <button
          aria-label={pinLabel}
          aria-pressed={pinned}
          className={`global-search-enter relative z-[1] mr-2 grid size-8 shrink-0 place-items-center rounded-md transition-[opacity,color,background-color] duration-150 hover:bg-app-hover hover:text-app-ink focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus ${
            pinned
              ? "text-app-ink opacity-100"
              : highlighted
                ? "text-app-subtle opacity-70 hover:opacity-100"
                : "text-app-subtle opacity-0 group-hover/search-row:opacity-75 group-focus-within/search-row:opacity-100 hover:opacity-100"
          }`}
          data-pinned={pinned ? "true" : undefined}
          onClick={(event) => {
            event.stopPropagation();
            onTogglePin(pinId);
          }}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          style={{ "--enter-index": enterIndex } as CSSProperties}
          title={pinLabel}
          type="button"
        >
          <Icon icon={PinIcon} size={14} />
        </button>
      </div>
    );
  }
  return (
    <button
      aria-selected={active}
      className="global-search-enter relative z-[1] grid h-[52px] w-full grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-3 rounded-sm px-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
      data-row
      id={`global-search-result-${index}`}
      onClick={onOpen}
      onMouseMove={onActivate}
      role="option"
      style={{ "--enter-index": enterIndex } as CSSProperties}
      type="button"
    >
      {rowContent}
    </button>
  );
}

/** Tile and two text lines for a live hit. */
function TargetRowContent({
  agentComputer,
  query,
  roomChannel,
  target,
  text,
}: {
  agentComputer?: AgentComputerIdentity;
  query: string;
  roomChannel?: string;
  target: SearchTarget;
  /** A live Message's full text; a stored entry only keeps a preview. */
  text?: string;
}) {
  const t = useT();
  const [title, detail] = rowLines(target, query, t, text, roomChannel);
  return (
    <>
      <TargetTile roomChannel={roomChannel} target={target} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 overflow-hidden text-sm font-medium leading-5 text-app-ink">
          <span
            className={
              target.kind === "message"
                ? "min-w-0 max-w-[55%] shrink-0 truncate"
                : "min-w-0 truncate"
            }
          >
            {target.kind === "message" ? (
              target.author.name
            ) : (
              <HighlightedText query={query} text={title} />
            )}
          </span>
          {target.kind === "message" ? (
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {t(m.inRoom, { room: target.roomLabel })}
            </span>
          ) : null}
          {target.kind === "agent" ? <AgentTag /> : null}
          {target.kind === "agent" && target.helperPurpose ? (
            <HelperPurposeBadge purpose={target.helperPurpose} />
          ) : null}
          {target.kind === "agent" && agentComputer ? (
            <AgentHostTag identity={agentComputer} />
          ) : null}
          {target.kind === "agent" && target.helperArchived ? (
            <span
              className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-0.5 text-2xs font-medium leading-none text-muted-foreground"
              data-testid="search-archived-helper-badge"
            >
              {t(helperUiMsg.archivedReadOnlyBadge)}
            </span>
          ) : (target.kind === "message" ||
              target.kind === "room" ||
              target.kind === "agent") &&
            target.archived ? (
            <ArchivedTag />
          ) : null}
        </span>
        <span
          className={`truncate text-xs leading-[18px] ${
            target.kind === "message" ? "text-app-body" : "text-app-subtle"
          }`}
        >
          <HighlightedText query={query} text={detail} />
        </span>
      </span>
    </>
  );
}

function rowLines(
  target: SearchTarget,
  query: string,
  t: Translate,
  text?: string,
  roomChannel?: string,
): [string, string] {
  switch (target.kind) {
    case "message":
      // The line opens a few characters before the match, so the highlighted
      // word stays inside the single visible line however late it appears.
      return [
        target.author.name,
        snippetAround(text ?? target.text, query, 120, 12),
      ];
    case "document":
      return [target.fileName, `${target.location} · ${target.ownerName}`];
    case "agent":
      return [target.name, target.description || t(m.noDescription)];
    case "room":
      if (roomChannel) {
        return [
          channelDisplayName(roomChannel, t, target.name),
          t(anotherMeChannelsMessages.searchChannelSubtitle),
        ];
      }
      return [
        target.roomKind === "room" ? `#${target.name}` : target.name,
        target.description ||
          (target.roomKind === "thread"
            ? t(m.threadIn, { name: target.parentName ?? "" })
            : t(m.roomKind)),
      ];
    case "place":
    case "command":
      return [target.name, target.detail];
  }
}

export function placeIcon(id: string): IconSvgElement {
  const derived = derivedSettingsIcon(id);
  if (derived) return derived;
  if (id === "dashboard") return DashboardSquare01Icon;
  if (id === "library") return LibrariesIcon;
  if (id === "moments") return Sun03Icon;
  if (id === "ideas") return Idea01Icon;
  if (id === "goals") return Flag01Icon;
  if (id === "meetings" || id.startsWith("meeting-")) return Mic01Icon;
  if (id === "wiki" || id.startsWith("wiki-")) return BookOpen01Icon;
  if (id === "briefing") return HeadphonesIcon;
  if (
    id === "radio" ||
    id === "world-radio-roam" ||
    id === "world-radio-toggle" ||
    id === "world-radio-break-5m"
  )
    return Globe02Icon;
  if (id === "studio") return Building02Icon;
  if (id === "connectors") return Plug01Icon;
  if (id === "messages") return Message01Icon;
  if (id === "settings") return Settings01Icon;
  if (id === "my-rules") return Idea01Icon;
  if (id === "shortcuts") return KeyboardIcon;
  if (id === "computers") return LaptopIcon;
  if (id === "phones") return SmartPhone01Icon;
  if (id === "models") return AiChipIcon;
  if (id === "system-models") return AiBrain01Icon;
  if (id === "voice") return Mic01Icon;
  if (id === "services") return Key01Icon;
  if (id === "system") return Activity01Icon;
  if (id === "privacy-router") return Shield01Icon;
  if (id === "about") return InformationCircleIcon;
  if (id === "daily-review") return Calendar03Icon;
  if (id === "who-is-awake") return FlashIcon;
  if (id === "catch-up") return SparklesIcon;
  if (id === "surprise-room") return ShuffleIcon;
  if (id === "cycle-theme") return Sun03Icon;
  if (id === "new-helper") return SparklesIcon;
  if (id === "new-room") return Message01Icon;
  if (id === "new-work-item") return DashboardSquare01Icon;
  if (id === "new-document") return LibrariesIcon;
  if (id === "capture-spark") return Idea01Icon;
  if (id === "new-goal") return Flag01Icon;
  if (id === "open-action-center") return Pulse01Icon;
  if (id === "toggle-sidebar") return Compass01Icon;
  if (id === "toggle-airgap") return LockIcon;
  if (id === "core-modules") return Layers01Icon;
  if (
    id === "interface-mode-expert" ||
    id === "interface-mode-simple" ||
    id === "interface-mode-preview"
  )
    return Layers01Icon;
  if (id === "organize-crew") return SparklesIcon;
  if (id === "pair-phone") return SmartPhone01Icon;
  if (id === "open-guide") return Compass01Icon;
  if (id === "room-tool-routines") return Clock01Icon;
  if (id === "room-tool-agent-tasks") return DashboardSquare01Icon;
  if (id === "room-tool-terminals") return LaptopIcon;
  if (id === "room-tool-collaboration") return SparklesIcon;
  return Compass01Icon;
}

/** The 32px identity tile every row starts with. */
function TargetTile({
  roomChannel,
  target,
}: {
  roomChannel?: string;
  target: SearchTarget;
}) {
  switch (target.kind) {
    case "message":
      return (
        <ActorAvatar
          actorId={target.author.id}
          kind={target.author.kind}
          name={target.author.name}
          size="nav"
        />
      );
    case "document":
      return (
        <span className="grid size-8 shrink-0 place-items-center">
          <WorkspaceFileIcon compact filename={target.fileName} />
        </span>
      );
    case "agent":
      return (
        <ActorAvatar
          actorId={target.id}
          avatarKey={target.avatarKey}
          kind="agent"
          name={target.name}
          size="nav"
        />
      );
    case "room":
      if (roomChannel) {
        return (
          <ChannelBrandIcon
            channel={roomChannel}
            className="rounded-lg"
            size={32}
          />
        );
      }
      // Mirrors the Room sidebar: the member mosaic, which for a thread
      // previews its parent's members.
      return (
        <RoomAvatar
          members={(target.members ?? []).map((member) => ({
            display_name: member.name,
            id: member.id,
            kind: member.kind,
          }))}
          size="header"
        />
      );
    case "place":
    case "command":
      return (
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
          <Icon icon={placeIcon(target.id)} size={16} />
        </span>
      );
  }
}

function AgentTag() {
  const t = useT();
  return (
    <span className="shrink-0 rounded-full bg-(--app-mention-surface) px-1.5 text-xs leading-[18px] font-medium text-(--app-mention-text)">
      {t(m.agentTag)}
    </span>
  );
}

function ArchivedTag() {
  const t = useT();
  return (
    <span
      className="shrink-0 rounded-full bg-muted px-1.5 text-xs leading-[18px] font-medium text-muted-foreground"
      data-testid="search-archived-badge"
    >
      {t(m.archivedTag)}
    </span>
  );
}

export function ShortcutKey({ children }: { children: ReactNode }) {
  return (
    <kbd className="grid h-5 min-w-5 place-items-center rounded-md border border-app-border-strong border-b-2 bg-app-surface px-1 font-sans text-[12px] font-medium text-app-muted">
      {children}
    </kbd>
  );
}
