import {
  Add01Icon,
  Archive02Icon,
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  Cancel01Icon,
  Edit02Icon,
  SentIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { showToast } from "@/components/ui/toast-store";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomMessagesQueryKey } from "../room-queries";
import { sideChatMessages } from "./side-chat.messages";
import {
  invalidateRoomSideChats,
  recapRoomSideChat,
  roomSideChatsQueryOptions,
  updateRoomSideChat,
} from "./side-chat-queries";

interface SideChatStripProps {
  canCreate: boolean;
  creating: boolean;
  currentRoom: TeamHubRoom;
  directRoomId: string;
  mainChatLabel: string;
  onCreateSideChat: () => void;
  runningRoomIds: readonly string[];
  tenantId: string;
}

function roomChatHref(tenantId: string, roomId: string) {
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(roomId)}/chat`;
}

export function SideChatStrip({
  canCreate,
  creating,
  currentRoom,
  directRoomId,
  mainChatLabel,
  onCreateSideChat,
  runningRoomIds,
  tenantId,
}: SideChatStripProps) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const t = useT();
  const isSideChat = Boolean(currentRoom.side_chat_of_room_id);

  const sideChatsQuery = useQuery(
    roomSideChatsQueryOptions(client, tenantId, directRoomId, true),
  );
  const allItems = sideChatsQuery.data?.items ?? [];
  const activeItems = allItems.filter((item) => !item.archived_at);
  const archivedItems = allItems.filter((item) => Boolean(item.archived_at));
  const currentSideChat = isSideChat
    ? allItems.find((item) => item.id === currentRoom.id)
    : undefined;
  const currentIsArchived = Boolean(
    currentRoom.archived_at || currentSideChat?.archived_at,
  );

  const [archivedOpen, setArchivedOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(currentRoom.name);
  const [recapOpen, setRecapOpen] = useState(false);
  const [recapSummary, setRecapSummary] = useState("");
  const [recapArchive, setRecapArchive] = useState(true);
  const [recapError, setRecapError] = useState<string | null>(null);
  const archivedMenuRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!renaming) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renaming]);

  useEffect(() => {
    setRenaming(false);
    setRenameDraft(currentRoom.name);
    setArchivedOpen(false);
  }, [currentRoom.id, currentRoom.name]);

  useEffect(() => {
    if (!archivedOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (
        archivedMenuRef.current &&
        event.target instanceof Node &&
        !archivedMenuRef.current.contains(event.target)
      ) {
        setArchivedOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [archivedOpen]);

  const updateMutation = useMutation({
    mutationFn: ({
      sideChatId,
      title,
      archived,
    }: {
      sideChatId: string;
      title?: string;
      archived?: boolean;
    }) =>
      updateRoomSideChat(client, directRoomId, sideChatId, {
        ...(title !== undefined ? { title } : {}),
        ...(archived !== undefined ? { archived } : {}),
      }),
    onSuccess: (updated, variables) => {
      invalidateRoomSideChats(queryClient, tenantId, directRoomId, updated.id);
      if (variables.title !== undefined) {
        setRenaming(false);
      }
      if (variables.archived === true) {
        showToast({
          message: t(sideChatMessages.archivedNotice),
          tone: "neutral",
        });
        if (updated.id === currentRoom.id) {
          void navigate(roomChatHref(tenantId, directRoomId));
        }
      } else if (variables.archived === false) {
        showToast({
          message: t(sideChatMessages.restoredNotice),
          tone: "success",
        });
      }
    },
    onError: () => {
      showToast({
        message: t(sideChatMessages.updateFailed),
        tone: "danger",
      });
    },
  });

  const recapMutation = useMutation({
    mutationFn: () =>
      recapRoomSideChat(client, directRoomId, currentRoom.id, {
        ...(recapSummary.trim() ? { summary: recapSummary.trim() } : {}),
        archive: recapArchive,
      }),
    onSuccess: (result) => {
      setRecapError(null);
      setRecapOpen(false);
      setRecapSummary("");
      invalidateRoomSideChats(
        queryClient,
        tenantId,
        directRoomId,
        currentRoom.id,
      );
      void queryClient.invalidateQueries({
        queryKey: roomMessagesQueryKey(tenantId, directRoomId),
      });
      showToast({
        message: t(sideChatMessages.recapSuccess),
        tone: "success",
      });
      if (result.side_chat.archived_at) {
        void navigate(roomChatHref(tenantId, directRoomId));
      }
    },
    onError: (error) => {
      if (error instanceof TeamHubError && error.code === "SIDE_CHAT_EMPTY") {
        setRecapError(t(sideChatMessages.recapEmptyError));
        return;
      }
      setRecapError(t(sideChatMessages.recapFailed));
    },
  });

  if (!isSideChat && allItems.length === 0) {
    return null;
  }

  const mainChatRunning = runningRoomIds.includes(directRoomId);

  function submitRename() {
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === currentRoom.name) {
      setRenaming(false);
      setRenameDraft(currentRoom.name);
      return;
    }
    updateMutation.mutate({ sideChatId: currentRoom.id, title: trimmed });
  }

  return (
    <div
      aria-label={t(sideChatMessages.sideChatsRegion)}
      className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-app-surface/95 px-3 py-1.5"
      data-testid="side-chat-strip"
      role="region"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
        <button
          aria-current={!isSideChat ? "page" : undefined}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            !isSideChat
              ? "bg-primary/12 text-foreground shadow-xs ring-1 ring-primary/25"
              : "bg-transparent text-app-muted hover:bg-app-hover hover:text-foreground",
          )}
          data-testid="side-chat-tab-main"
          onClick={() => {
            if (isSideChat) {
              void navigate(roomChatHref(tenantId, directRoomId));
            }
          }}
          title={mainChatLabel}
          type="button"
        >
          <span
            aria-label={
              mainChatRunning
                ? t(sideChatMessages.runningStatus)
                : t(sideChatMessages.idleStatus)
            }
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              mainChatRunning
                ? "motion-safe:animate-pulse bg-emerald-500"
                : "bg-muted-foreground/40",
            )}
          />
          <span className="max-w-32 truncate">
            {t(sideChatMessages.mainChatTab)}
          </span>
        </button>

        {activeItems.map((item) => (
          <SideChatTabPill
            active={item.id === currentRoom.id}
            item={item}
            key={item.id}
            onSelect={() => {
              if (item.id !== currentRoom.id) {
                void navigate(roomChatHref(tenantId, item.id));
              }
            }}
            running={
              item.run_state === "running" || runningRoomIds.includes(item.id)
            }
          />
        ))}

        {isSideChat && currentIsArchived && currentSideChat ? (
          <SideChatTabPill
            active
            archived
            item={currentSideChat}
            onSelect={() => undefined}
            running={
              currentSideChat.run_state === "running" ||
              runningRoomIds.includes(currentSideChat.id)
            }
          />
        ) : null}

        {canCreate ? (
          <button
            aria-label={t(sideChatMessages.newSideChatAria)}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-testid="side-chat-strip-add"
            disabled={creating}
            onClick={onCreateSideChat}
            title={t(sideChatMessages.newSideChatAria)}
            type="button"
          >
            <Icon icon={Add01Icon} size={14} />
          </button>
        ) : null}
      </div>

      {archivedItems.length > 0 ? (
        <div className="relative shrink-0" ref={archivedMenuRef}>
          <button
            aria-expanded={archivedOpen}
            className="inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs text-app-muted transition-colors duration-150 hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="side-chat-archived-toggle"
            data-voice-risk="never"
            onClick={() => setArchivedOpen((open) => !open)}
            type="button"
          >
            <Icon icon={Archive02Icon} size={13} />
            <span>
              {t(sideChatMessages.archivedToggle, {
                count: archivedItems.length,
              })}
            </span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
          {archivedOpen ? (
            <div
              className="absolute right-0 top-full z-30 mt-1 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-popover p-1.5 shadow-lg"
              data-testid="side-chat-archived-menu"
            >
              {archivedItems.map((item) => (
                <div
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-app-hover"
                  key={item.id}
                >
                  <button
                    className="min-w-0 flex-1 truncate text-left text-foreground"
                    onClick={() => {
                      setArchivedOpen(false);
                      void navigate(roomChatHref(tenantId, item.id));
                    }}
                    title={item.title}
                    type="button"
                  >
                    {item.title}
                  </button>
                  <Button
                    className="!h-6 !rounded-md !px-2 text-2xs"
                    disabled={updateMutation.isPending}
                    onClick={() => {
                      setArchivedOpen(false);
                      updateMutation.mutate({
                        sideChatId: item.id,
                        archived: false,
                      });
                    }}
                    size="compact"
                    tone="ghost"
                  >
                    {t(sideChatMessages.restoreAction)}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {isSideChat ? (
        <div
          className="flex shrink-0 items-center gap-1"
          data-testid="side-chat-actions"
        >
          {renaming ? (
            <form
              className="flex items-center gap-1"
              onSubmit={(event) => {
                event.preventDefault();
                submitRename();
              }}
            >
              <input
                aria-label={t(sideChatMessages.renameTitle)}
                className="h-7 w-40 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                data-testid="side-chat-rename-input"
                maxLength={120}
                onChange={(event) => setRenameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === "Enter") {
                      event.preventDefault();
                    }
                    return;
                  }
                  if (event.key === "Escape") {
                    setRenaming(false);
                    setRenameDraft(currentRoom.name);
                  }
                }}
                placeholder={t(sideChatMessages.renamePlaceholder)}
                ref={renameInputRef}
                value={renameDraft}
              />
              <Button
                aria-label={t(sideChatMessages.saveAction)}
                className="!rounded-lg"
                data-testid="side-chat-rename-save"
                disabled={updateMutation.isPending}
                size="compactIcon"
                tone="primary"
                type="submit"
              >
                <Icon icon={Tick02Icon} size={13} />
              </Button>
              <Button
                aria-label={t(sideChatMessages.cancelAction)}
                className="!rounded-lg"
                onClick={() => {
                  setRenaming(false);
                  setRenameDraft(currentRoom.name);
                }}
                size="compactIcon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </Button>
            </form>
          ) : (
            <>
              <Button
                className="!h-7 !rounded-lg !px-2 text-xs"
                data-testid="side-chat-rename-button"
                onClick={() => {
                  setRenameDraft(currentRoom.name);
                  setRenaming(true);
                }}
                size="compact"
                tone="ghost"
              >
                <Icon icon={Edit02Icon} size={13} />
                <span className="hidden sm:inline">
                  {t(sideChatMessages.renameAction)}
                </span>
              </Button>
              <Button
                className="!h-7 !rounded-lg !px-2 text-xs"
                data-testid="side-chat-recap-button"
                disabled={currentRoom.direct_peer_active === false}
                onClick={() => {
                  setRecapError(null);
                  setRecapOpen(true);
                }}
                size="compact"
                tone="ghost"
              >
                <Icon icon={SentIcon} size={13} />
                <span className="hidden sm:inline">
                  {t(sideChatMessages.recapAction)}
                </span>
              </Button>
              {currentIsArchived ? (
                <Button
                  className="!h-7 !rounded-lg !px-2 text-xs"
                  data-testid="side-chat-restore-button"
                  disabled={updateMutation.isPending}
                  onClick={() =>
                    updateMutation.mutate({
                      sideChatId: currentRoom.id,
                      archived: false,
                    })
                  }
                  size="compact"
                  tone="subtle"
                >
                  <Icon icon={ArrowTurnBackwardIcon} size={13} />
                  <span>{t(sideChatMessages.restoreAction)}</span>
                </Button>
              ) : (
                <Button
                  className="!h-7 !rounded-lg !px-2 text-xs"
                  data-testid="side-chat-archive-button"
                  data-voice-risk="never"
                  disabled={updateMutation.isPending}
                  onClick={() =>
                    updateMutation.mutate({
                      sideChatId: currentRoom.id,
                      archived: true,
                    })
                  }
                  size="compact"
                  tone="ghost"
                >
                  <Icon icon={Archive02Icon} size={13} />
                  <span className="hidden sm:inline">
                    {t(sideChatMessages.archiveAction)}
                  </span>
                </Button>
              )}
            </>
          )}
        </div>
      ) : null}

      {recapOpen ? (
        <ModalDialog
          description={t(sideChatMessages.recapDialogDescription)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <Button
                disabled={recapMutation.isPending}
                onClick={() => setRecapOpen(false)}
                tone="secondary"
              >
                {t(sideChatMessages.cancelAction)}
              </Button>
              <Button
                data-testid="side-chat-recap-submit"
                disabled={recapMutation.isPending}
                loading={recapMutation.isPending}
                onClick={() => recapMutation.mutate()}
                tone="primary"
              >
                {t(sideChatMessages.recapSubmit)}
              </Button>
            </div>
          }
          onClose={() => setRecapOpen(false)}
          size="sm"
          title={t(sideChatMessages.recapDialogTitle)}
        >
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-xs font-medium text-foreground">
              <span>{t(sideChatMessages.recapSummaryLabel)}</span>
              <textarea
                className="min-h-24 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
                data-testid="side-chat-recap-textarea"
                maxLength={10000}
                onChange={(event) => setRecapSummary(event.target.value)}
                placeholder={t(sideChatMessages.recapSummaryPlaceholder)}
                value={recapSummary}
              />
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <input
                checked={recapArchive}
                className="size-4 rounded border-border accent-primary"
                data-testid="side-chat-recap-archive-checkbox"
                onChange={(event) => setRecapArchive(event.target.checked)}
                type="checkbox"
              />
              <span>{t(sideChatMessages.recapArchiveCheckbox)}</span>
            </label>
            {recapError ? (
              <p className="text-xs text-destructive" role="alert">
                {recapError}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}

function SideChatTabPill({
  active,
  archived = false,
  item,
  onSelect,
  running,
}: {
  active: boolean;
  archived?: boolean;
  item: TeamHubSideChatSummary;
  onSelect: () => void;
  running: boolean;
}) {
  const t = useT();
  const unread = !active ? item.unread_message_count : 0;
  return (
    <button
      aria-current={active ? "page" : undefined}
      className={cn(
        "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        active
          ? "bg-primary/12 text-foreground shadow-xs ring-1 ring-primary/25"
          : "bg-muted/50 text-app-muted hover:bg-app-hover hover:text-foreground",
      )}
      data-run-state={running ? "running" : "idle"}
      data-testid={`side-chat-tab-${item.id}`}
      data-voice-risk={archived ? "never" : undefined}
      onClick={onSelect}
      title={item.title}
      type="button"
    >
      <span
        aria-label={
          running
            ? t(sideChatMessages.runningStatus)
            : t(sideChatMessages.idleStatus)
        }
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          running
            ? "motion-safe:animate-pulse bg-emerald-500"
            : "bg-muted-foreground/40",
        )}
      />
      <span className="max-w-44 truncate">{item.title}</span>
      {archived ? (
        <span className="rounded bg-muted px-1 py-0.5 text-2xs text-muted-foreground">
          {t(sideChatMessages.archivedBadge)}
        </span>
      ) : null}
      {unread > 0 ? (
        <span
          aria-label={t(sideChatMessages.unreadCount, { count: unread })}
          className="inline-flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-2xs font-semibold text-destructive-foreground"
          data-testid={`side-chat-unread-${item.id}`}
        >
          {unread > 99 ? "99+" : unread}
        </span>
      ) : null}
    </button>
  );
}
