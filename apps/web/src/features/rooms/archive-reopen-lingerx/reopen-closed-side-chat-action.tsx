import {
  Add01Icon,
  Archive02Icon,
  ArrowTurnBackwardIcon,
  MoreHorizontalIcon,
} from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import type { SearchCommand } from "@/features/search/global-search-model";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { cleanupMessages } from "../safe-cleanup-lingerx/safe-cleanup.messages";
import { sideChatMessages } from "../side-chat/side-chat.messages";
import {
  invalidateRoomSideChats,
  updateRoomSideChat,
} from "../side-chat/side-chat-queries";
import { archiveReopenMessages as m } from "./archive-reopen-lingerx.messages";
import {
  getClosedSideChatAuthEpoch,
  latestClosedParentRoomId,
  getClosedSideChatStack,
  removeClosedSideChat,
  useClosedSideChatStack,
  type ClosedSideChatEntry,
  type ClosedSideChatScope,
} from "./closed-side-chat-stack";

export const REOPEN_SIDE_CHAT_SHORTCUT_HINT = "Alt+Shift+T";
export const REOPEN_SIDE_CHAT_QUERY_PARAM = "reopenSideChat";
export const REOPEN_SIDE_CHAT_COMMAND_ID = "reopen-closed-side-chat";

const FOREGROUND_MODAL_SELECTOR = "[aria-modal='true'], dialog[open]";

function isEditableElement(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return Boolean(
    node.closest(
      "input, textarea, select, [contenteditable='true'], [contenteditable='']",
    ),
  );
}

/**
 * Global conflict-free shortcut predicate for `Alt+Shift+T`.
 * Explicitly NEVER matches `Cmd+Shift+T` or `Ctrl+Shift+T` (owned by browser
 * and `panel-tab-store.ts`), ignores editable fields, IME composition, and open
 * foreground modals.
 */
export function isReopenClosedSideChatShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }
  // HARD SHORTCUT RULE: never intercept Cmd/Ctrl+Shift+T.
  if (event.metaKey || event.ctrlKey) {
    return false;
  }
  if (!event.altKey || !event.shiftKey) {
    return false;
  }
  const matchesT = event.code === "KeyT" || event.key.toLowerCase() === "t";
  if (!matchesT) {
    return false;
  }
  if (
    isEditableElement(event.target) ||
    isEditableElement(document.activeElement)
  ) {
    return false;
  }
  if (document.querySelector(FOREGROUND_MODAL_SELECTOR)) {
    return false;
  }
  return true;
}

function isPermanentUnavailableError(error: unknown): boolean {
  if (error instanceof TeamHubError) {
    return (
      error.status === 404 ||
      error.status === 403 ||
      error.status === 410 ||
      error.code === "NOT_FOUND" ||
      error.code === "ROOM_NOT_FOUND" ||
      error.code === "FORBIDDEN"
    );
  }
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (status === 404 || status === 403 || status === 410) {
      return true;
    }
  }
  return false;
}

export type ReopenClosedSideChatOutcome =
  | {
      readonly status: "reopened";
      readonly sideChat: TeamHubSideChatSummary;
      readonly entry: ClosedSideChatEntry;
    }
  | { readonly status: "empty" }
  | { readonly status: "stale" }
  | { readonly status: "failed"; readonly error: unknown };

// Retain each entry in its original position until the request settles.
// A later close, including a new closure of the same id, owns its own place.
const reopening = new WeakSet<ClosedSideChatEntry>();

export async function reopenNextClosedSideChat({
  client,
  queryClient,
  scope,
  startEpoch = getClosedSideChatAuthEpoch(),
}: {
  readonly client: TeamHubClient;
  readonly queryClient: QueryClient;
  readonly scope: ClosedSideChatScope;
  readonly startEpoch?: number;
}): Promise<ReopenClosedSideChatOutcome> {
  for (const candidate of getClosedSideChatStack(scope)) {
    if (getClosedSideChatAuthEpoch() !== startEpoch) {
      return { status: "stale" };
    }
    if (!getClosedSideChatStack(scope).includes(candidate)) continue;
    if (reopening.has(candidate)) return { status: "stale" };
    reopening.add(candidate);
    try {
      const updated = await updateRoomSideChat(
        client,
        scope.parentRoomId,
        candidate.sideChatId,
        { archived: false },
      );
      if (
        getClosedSideChatAuthEpoch() !== startEpoch ||
        !getClosedSideChatStack(scope).includes(candidate)
      ) {
        return { status: "stale" };
      }
      removeClosedSideChat(scope, candidate.sideChatId);
      invalidateRoomSideChats(
        queryClient,
        scope.tenantId,
        scope.parentRoomId,
        updated.id,
      );
      return { entry: candidate, sideChat: updated, status: "reopened" };
    } catch (error) {
      if (
        getClosedSideChatAuthEpoch() !== startEpoch ||
        !getClosedSideChatStack(scope).includes(candidate)
      ) {
        return { status: "stale" };
      }
      if (isPermanentUnavailableError(error)) {
        removeClosedSideChat(scope, candidate.sideChatId);
        continue;
      }
      return { error, status: "failed" };
    } finally {
      reopening.delete(candidate);
    }
  }
  return { status: "empty" };
}

function roomChatPath(tenantId: string, roomId: string): string {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;
}

function roomIdFromPathname(pathname: string): string | null {
  const match = pathname.match(/^\/t\/[^/]+\/rooms\/([^/]+)(?:\/|$)/);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Builds the `⌘K` Command Palette action for reopening the most recently closed
 * side chat with `Alt+Shift+T` hint and bilingual/pinyin search keywords.
 */
export function buildReopenClosedSideChatCommand({
  accountId,
  currentPathname,
  currentSearch,
  roomId,
  t,
  tenantId,
}: {
  readonly accountId: string;
  readonly currentPathname: string;
  readonly currentSearch?: string;
  readonly roomId?: string;
  readonly t: Translate;
  readonly tenantId: string;
}): SearchCommand {
  const activeRoomId = roomId ?? roomIdFromPathname(currentPathname);
  const fallbackParentRoomId = activeRoomId
    ? null
    : latestClosedParentRoomId(accountId, tenantId);
  const targetPathname = activeRoomId
    ? roomChatPath(tenantId, activeRoomId)
    : fallbackParentRoomId
      ? roomChatPath(tenantId, fallbackParentRoomId)
      : currentPathname || `/t/${encodeURIComponent(tenantId)}/rooms`;
  const params = new URLSearchParams(
    activeRoomId || !fallbackParentRoomId ? (currentSearch ?? "") : "",
  );
  params.set(REOPEN_SIDE_CHAT_QUERY_PARAM, "1");

  return {
    detail: t(m.reopenClosedSideChatCommandDetail, {
      shortcut: REOPEN_SIDE_CHAT_SHORTCUT_HINT,
    }),
    id: REOPEN_SIDE_CHAT_COMMAND_ID,
    keywords: [
      "reopen",
      "reopen closed side chat",
      "side chat",
      "closed",
      "restore",
      "undo",
      "alt+shift+t",
      "huifu",
      "huifufuduihua",
      "fuduihua",
      "pangliao",
      "hf",
      "fdh",
      "pl",
      "\u6062\u590d",
      "\u6062\u590d\u521a\u5173\u95ed\u7684\u526f\u5bf9\u8bdd",
      "\u526f\u5bf9\u8bdd",
      "\u65c1\u804a",
      "\u521a\u5173\u95ed",
    ],
    path: `${targetPathname}?${params.toString()}`,
    title: t(m.reopenClosedSideChat),
  };
}

/**
 * Mounts conflict-free `Alt+Shift+T` shortcut listener and `⌘K` query-param
 * trigger consumer inside `SideChatStrip`, guarded by `inFlightRef` against
 * double-press races.
 */
export function useReopenClosedSideChat({
  accountId,
  busy,
  client,
  defaultSideChatTitle,
  directRoomId,
  queryClient,
  tenantId,
}: {
  readonly accountId: string;
  readonly busy: boolean;
  readonly client: TeamHubClient;
  readonly defaultSideChatTitle: string;
  readonly directRoomId: string;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const scope: ClosedSideChatScope = {
    accountId,
    parentRoomId: directRoomId,
    tenantId,
  };
  const closedStack = useClosedSideChatStack(scope);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const activeContextRef = useRef({ accountId, directRoomId, tenantId });
  const [reopenPending, setReopenPending] = useState(false);

  useLayoutEffect(() => {
    activeContextRef.current = { accountId, directRoomId, tenantId };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reopenClosedSideChat = useCallback(async () => {
    if (busy || inFlightRef.current) return;
    inFlightRef.current = true;
    const startEpoch = getClosedSideChatAuthEpoch();
    const startAccountId = accountId;
    const startTenantId = tenantId;
    const startDirectRoomId = directRoomId;
    if (mountedRef.current) {
      setReopenPending(true);
    }
    try {
      const outcome = await reopenNextClosedSideChat({
        client,
        queryClient,
        scope: {
          accountId: startAccountId,
          parentRoomId: startDirectRoomId,
          tenantId: startTenantId,
        },
        startEpoch,
      });
      const stillCurrent =
        mountedRef.current &&
        getClosedSideChatAuthEpoch() === startEpoch &&
        activeContextRef.current.accountId === startAccountId &&
        activeContextRef.current.tenantId === startTenantId &&
        activeContextRef.current.directRoomId === startDirectRoomId;
      if (!stillCurrent || outcome.status === "stale") {
        return;
      }
      if (outcome.status === "reopened") {
        const displayTitle =
          outcome.sideChat.title?.trim() ||
          outcome.entry.title.trim() ||
          defaultSideChatTitle;
        showToast({
          message: t(m.reopenClosedSideChatSuccess, { title: displayTitle }),
          tone: "success",
        });
        void navigate(roomChatPath(startTenantId, outcome.sideChat.id));
      } else if (outcome.status === "empty") {
        showToast({
          message: t(m.reopenClosedSideChatEmpty),
          tone: "neutral",
        });
      } else {
        showToast({
          message: t(m.reopenClosedSideChatFailed),
          tone: "danger",
        });
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setReopenPending(false);
      }
    }
  }, [
    accountId,
    busy,
    client,
    defaultSideChatTitle,
    directRoomId,
    navigate,
    queryClient,
    t,
    tenantId,
  ]);

  const onShortcutTrigger = useEffectEvent(() => {
    void reopenClosedSideChat();
  });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isReopenClosedSideChatShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onShortcutTrigger();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Consume `?reopenSideChat=1` dispatched by the ⌘K Command Palette action.
  const hasCommandTrigger =
    new URLSearchParams(location.search).get(REOPEN_SIDE_CHAT_QUERY_PARAM) ===
    "1";
  const onCommandTrigger = useEffectEvent(() => {
    const nextParams = new URLSearchParams(location.search);
    nextParams.delete(REOPEN_SIDE_CHAT_QUERY_PARAM);
    const nextSearch = nextParams.toString();
    void navigate(
      `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`,
      { replace: true },
    );
    void reopenClosedSideChat();
  });

  useEffect(() => {
    if (!hasCommandTrigger) return;
    onCommandTrigger();
  }, [hasCommandTrigger]);

  return {
    closedStack,
    reopenClosedSideChat,
    reopenPending,
  };
}

export function SideChatStripOverflowMenu({
  canCleanup,
  canCreate,
  closedStack,
  creating,
  isGroup,
  mutating,
  onCleanupIdle,
  onCreateSideChat,
  onReopenClosedSideChat,
  reopenPending,
}: {
  readonly canCleanup: boolean;
  readonly canCreate: boolean;
  readonly closedStack: readonly ClosedSideChatEntry[];
  readonly creating: boolean;
  readonly isGroup: boolean;
  readonly mutating: boolean;
  readonly onCleanupIdle: () => void;
  readonly onCreateSideChat: () => void;
  readonly onReopenClosedSideChat: () => void;
  readonly reopenPending: boolean;
}) {
  const t = useT();
  const topClosed = closedStack[0];

  const items: ActionMenuItem[] = [
    {
      ariaKeyShortcuts: "Alt+Shift+T",
      description: topClosed?.title
        ? t(m.reopenClosedSideChatTopHint, { title: topClosed.title })
        : t(m.reopenClosedSideChatNoneHint),
      disabled: reopenPending || mutating,
      icon: <Icon icon={ArrowTurnBackwardIcon} size={14} />,
      id: "reopen-closed-side-chat",
      label: t(m.reopenClosedSideChat),
      onSelect: onReopenClosedSideChat,
      shortcut: REOPEN_SIDE_CHAT_SHORTCUT_HINT,
      testId: "side-chat-overflow-reopen",
      voiceRisk: "confirm",
    },
  ];

  if (canCreate) {
    items.push({
      disabled: creating,
      icon: <Icon icon={Add01Icon} size={14} />,
      id: "new-side-chat",
      label: t(
        isGroup
          ? sideChatMessages.newGroupThreadAction
          : sideChatMessages.newSideChatAction,
      ),
      onSelect: onCreateSideChat,
      separatorBefore: true,
      testId: "side-chat-overflow-new",
    });
  }

  if (canCleanup) {
    items.push({
      disabled: mutating,
      icon: <Icon icon={Archive02Icon} size={14} />,
      id: "cleanup-idle",
      label: t(cleanupMessages.cleanup),
      onSelect: onCleanupIdle,
      separatorBefore: !canCreate,
      testId: "side-chat-overflow-cleanup",
      voiceRisk: "never",
    });
  }

  return (
    <ActionMenu
      buttonClassName="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      buttonTitle={t(m.stripOverflowMenuAria)}
      items={items}
      label={t(m.stripOverflowMenuAria)}
      menuClassName="app-popover-card fixed z-[100] w-[308px] max-w-[calc(100vw-16px)] border border-border/70 p-1"
      menuTestId="side-chat-strip-overflow-menu"
      placement="bottom-end"
      trigger={<Icon icon={MoreHorizontalIcon} size={15} />}
      triggerTestId="side-chat-strip-overflow-trigger"
    />
  );
}
