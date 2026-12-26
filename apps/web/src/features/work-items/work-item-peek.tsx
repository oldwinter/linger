import "@/app/library-surface.css";
import { Copy01Icon, Flag01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Link, useNavigate } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
  TeamHubWorkItemComment,
  TeamHubWorkItemPriority,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AgentTaskCloseGuardBanner,
  WorkItemSupplementalSections,
} from "./work-item-close-guard";
import {
  WorkItemCommentComposer,
  type WorkItemDraftStatus,
} from "./work-item-comment-composer";
import { workItemCommentsMarkdown } from "./work-item-comments-markdown";
import { WORK_ITEM_TITLE_LIMIT } from "./work-item-create-draft";
import {
  createWorkItemDashboardFilters,
  currentDashboardActorId,
} from "./work-item-dashboard-filters";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import {
  WorkItemAssigneesSection,
  WorkItemCopyButton,
  WorkItemCopyLinkButton,
  WorkItemCopyMarkdownButton,
  WorkItemExpandListToggle,
  WorkItemTimelineSection,
} from "./work-item-detail-sections";
import { updateFailureMessage } from "./work-item-failure";
import { formatWorkItemDate } from "./work-item-format";
import {
  workItemPriorities,
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
  workItemStateLabel,
} from "./work-item-labels";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemRoomDisplayName } from "./work-item-room-filter";
import {
  tenantWorkItemCommentsQueryOptions,
  tenantWorkItemTargetQueryOptions,
  useArchiveWorkItem,
  useUnarchiveWorkItem,
  useUpdateWorkItem,
  useWorkItemTransition,
} from "./work-item-queries";
import { WorkItemShareAction } from "./work-item-share-action";
import { workItemStoryPath, workRoomPath } from "./work-item-story";
import { WorkItemSubscriptionsSection } from "./work-item-subscriptions";
import { isManagedTaskRunning } from "./work-item-transitions";
import { useWorkItemClipboardCopy } from "./use-work-item-copy";

const commentLimit = 3;

interface PeekTransition {
  label: string;
  resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  state: TeamHubWorkItem["state"];
  /** English starts with "Close", so Voice Mode needs the close marker. */
  voiceClose?: boolean;
}

type PeekDismissal =
  | "close"
  | "full-page"
  | "goal"
  | "origin-room"
  | "work-room"
  | "cancel-edit";

/**
 * The board's peek: the Work Item's own facts, its recent conversation and
 * activity, and the moves TeamHub allows from its current state. The full page
 * stays one link away.
 */
export function WorkItemPeek({
  onClose,
  onOpenWorkItem,
  originRoomLabel,
  rooms,
  search,
  tenantId,
  workItem,
}: {
  onClose: () => void;
  onOpenWorkItem?: (workItemId: string) => void;
  originRoomLabel?: string;
  rooms?: readonly TeamHubRoomListItem[];
  /** The board's filters, kept on the full-page link. */
  search: string;
  tenantId: string;
  workItem: TeamHubWorkItem;
}) {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const navigate = useNavigate();
  const target = useQuery(
    tenantWorkItemTargetQueryOptions(client, tenantId, workItem.id),
  );
  const comments = useQuery(
    tenantWorkItemCommentsQueryOptions(client, tenantId, workItem.id),
  );
  const transition = useWorkItemTransition(tenantId, workItem.id);
  const archive = useArchiveWorkItem(tenantId, workItem.id);
  const unarchive = useUnarchiveWorkItem(tenantId, workItem.id);
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const currentActorId = identity.data
    ? currentDashboardActorId(identity.data, tenantId)
    : undefined;
  const item = target.data ?? workItem;
  const originRoom = item.origin_room_id
    ? rooms?.find((room) => room.id === item.origin_room_id)
    : undefined;
  const [editing, setEditing] = useState(false);
  const editButtonId = useId();
  const [editStatus, setEditStatus] = useState<WorkItemDraftStatus>("clean");
  const [commentStatus, setCommentStatus] =
    useState<WorkItemDraftStatus>("clean");
  const [dismissal, setDismissal] = useState<PeekDismissal>();
  const [closeBlocked, setCloseBlocked] = useState(false);
  const [closeGuardBlock, setCloseGuardBlock] = useState<{
    error: TeamHubError;
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  } | null>(null);
  const [transitionError, setTransitionError] = useState<unknown>(null);
  const transitionPendingRef = useRef(false);
  const dismissalFocus = useRef<HTMLElement | null>(null);
  const draftPending = editStatus === "pending" || commentStatus === "pending";

  function openRelatedWorkItem(targetId: string) {
    if (onOpenWorkItem) {
      onClose();
      onOpenWorkItem(targetId);
      return;
    }
    onClose();
    void navigate({
      pathname: workItemStoryPath(tenantId, targetId),
      search,
    });
  }

  async function runTransition(
    nextState: TeamHubWorkItem["state"],
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>,
    forceOpts?: { force: true; forceReason: string },
  ) {
    if (transitionPendingRef.current) return;
    transitionPendingRef.current = true;
    setTransitionError(null);
    if (!forceOpts) setCloseGuardBlock(null);
    try {
      await transition.mutateAsync({
        expectedVersion: item.version,
        force: forceOpts?.force,
        forceReason: forceOpts?.forceReason,
        resolution,
        state: nextState,
      });
      setCloseGuardBlock(null);
    } catch (cause) {
      if (
        nextState === "resolved" &&
        cause instanceof TeamHubError &&
        cause.code === "WORK_ITEM_HAS_OPEN_WORK"
      ) {
        setCloseGuardBlock({ error: cause, resolution });
        return;
      }
      setCloseGuardBlock(null);
      setTransitionError(cause);
    } finally {
      transitionPendingRef.current = false;
    }
  }

  function finishEditing() {
    setEditing(false);
    setEditStatus("clean");
    requestAnimationFrame(() => document.getElementById(editButtonId)?.focus());
  }

  function finishDismissal(action: PeekDismissal) {
    setDismissal(undefined);
    if (action === "cancel-edit") {
      finishEditing();
      return;
    }
    onClose();
    if (action === "full-page") {
      void navigate({
        pathname: workItemStoryPath(tenantId, item.id),
        search,
      });
    } else if (action === "goal" && item.goal_id) {
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`,
      );
    } else if (action === "origin-room" && originRoom) {
      void navigate(
        `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`,
      );
    } else if (action === "work-room" && item.work_room_id) {
      void navigate(workRoomPath(tenantId, item.work_room_id));
    }
  }

  function requestDismissal(action: PeekDismissal) {
    const cancelEdit = action === "cancel-edit";
    if (editStatus === "pending" || (!cancelEdit && draftPending)) {
      setCloseBlocked(true);
      return;
    }
    setCloseBlocked(false);
    if (editStatus === "dirty" || (!cancelEdit && commentStatus === "dirty")) {
      dismissalFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDismissal(action);
      return;
    }
    finishDismissal(action);
  }

  function continueEditing() {
    setDismissal(undefined);
    requestAnimationFrame(() => dismissalFocus.current?.focus());
  }

  // Comments open short; expanding is a view of what is already loaded, so it
  // sends no request and stays with this peek's lifetime.
  const [allComments, setAllComments] = useState(false);
  const commentsCopy = useWorkItemClipboardCopy();
  const archived = Boolean(item.archived_at);
  const archivePending = archive.isPending || unarchive.isPending;
  const archiveError = archive.error ?? unarchive.error;
  const boardShowsArchived = createWorkItemDashboardFilters(
    new URLSearchParams(search),
  ).archived;
  // The drawer outlives the card, so archiving says where the Item went
  // instead of leaving a board behind it that silently lost a card.
  const archiveStatus = unarchive.isSuccess
    ? t(m.archiveStatusUnarchived)
    : archive.isSuccess
      ? boardShowsArchived
        ? t(m.archiveStatusArchived)
        : t(m.archiveStatusArchivedHidden)
      : undefined;
  function toggleArchive() {
    if (archivePending) return;
    if (archived) {
      archive.reset();
      unarchive.mutate(item.version);
    } else {
      unarchive.reset();
      archive.mutate(item.version);
    }
  }
  // Comments arrive oldest first; the peek reads as a conversation, newest on top.
  const visibleComments = (comments.data ?? []).filter(
    (comment) => !comment.deleted_at,
  );
  const shownComments = allComments
    ? [...visibleComments].reverse()
    : visibleComments.slice(-commentLimit).reverse();
  const transitions = allowedTransitions(item, t);
  // The note carries the whole loaded discussion, whatever the short view shows.
  function copyComments() {
    commentsCopy.copy(
      workItemCommentsMarkdown({
        comments: [...visibleComments].reverse().map((comment) => ({
          authorName: comment.author.display_name,
          body: comment.body,
          createdAt: comment.created_at,
        })),
        title: item.title,
      }),
      t(commonMessages.copied),
    );
  }

  const peek = (
    <ModalDialog
      className="work-item-peek"
      closeOnBackdrop
      description={t(item.kind === "issue" ? m.issueNumber : m.taskNumber, {
        number: item.number,
      })}
      footer={
        <div className="flex w-full flex-col gap-3">
          {closeBlocked && draftPending ? (
            <p className="text-sm text-app-muted" role="status">
              {t(m.waitForDraftFinish)}
            </p>
          ) : null}
          {closeGuardBlock ? (
            <AgentTaskCloseGuardBanner
              error={closeGuardBlock.error}
              isSubmitting={transition.isPending}
              onDismiss={() => setCloseGuardBlock(null)}
              onForceClose={(reason) =>
                void runTransition("resolved", closeGuardBlock.resolution, {
                  force: true,
                  forceReason: reason,
                })
              }
              onOpenItem={openRelatedWorkItem}
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Link
              className={`${buttonClassName({ size: "compact" })} mr-auto`}
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  requestDismissal("full-page");
                }
              }}
              to={{
                pathname: workItemStoryPath(tenantId, item.id),
                search,
              }}
            >
              {t(m.openFullPage)}
            </Link>
            {transitions.map((option) => (
              <Button
                data-voice-close={option.voiceClose || undefined}
                disabled={transition.isPending}
                key={`${option.state}:${option.resolution ?? ""}`}
                onClick={() =>
                  void runTransition(option.state, option.resolution)
                }
                size="compact"
                tone={
                  option.state === "resolved" &&
                  option.resolution === "completed"
                    ? "primary"
                    : "secondary"
                }
              >
                {option.label}
              </Button>
            ))}
            <Button
              aria-busy={archivePending || undefined}
              data-voice-risk="never"
              disabled={archivePending}
              onClick={toggleArchive}
              size="compact"
              tone="secondary"
            >
              {archived ? t(m.unarchive) : t(m.archive)}
            </Button>
          </div>
        </div>
      }
      headerActions={
        <>
          <WorkItemCopyMarkdownButton tenantId={tenantId} workItem={item} />
          <WorkItemCopyLinkButton tenantId={tenantId} workItem={item} />
          <WorkItemShareAction item={item} tenantId={tenantId} />
        </>
      }
      onCancel={() => {
        if (editing) {
          requestDismissal("cancel-edit");
          return;
        }
        if (closeGuardBlock) {
          setCloseGuardBlock(null);
          return;
        }
        requestDismissal("close");
      }}
      onClose={() => requestDismissal("close")}
      title={item.title}
    >
      <div className="space-y-5 px-5 py-4">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-full bg-app-selected px-2 py-0.5 font-medium text-app-ink">
            {workItemStateLabel(item, t)}
          </span>
          <span
            className={cn(
              "rounded-full border px-2 py-0.5 font-medium capitalize",
              workItemPriorityBadgeClassName(item.priority),
            )}
            data-priority={item.priority}
          >
            {workItemPriorityLabel(item.priority, t)}
          </span>
          <WorkItemSpecialistBadge item={item} />
          {item.goal_id ? (
            <Link
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  requestDismissal("goal");
                }
              }}
              to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
            >
              <Icon className="shrink-0" icon={Flag01Icon} size={11} />
              <span className="truncate">
                {item.goal_title || t(m.openGoal)}
              </span>
            </Link>
          ) : null}
          <span className="text-app-muted">
            {t(m.updatedAt, {
              date: formatWorkItemDate(item.updated_at, locale),
            })}
          </span>
          {originRoom ? (
            <Link
              className="text-xs font-medium text-app-link underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  requestDismissal("origin-room");
                }
              }}
              to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`}
            >
              {originRoomLabel ?? `#${workItemRoomDisplayName(originRoom, t)}`}
            </Link>
          ) : null}
          {item.work_room_id ? (
            <Link
              className="ml-auto text-xs font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(event) => {
                if (
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  event.preventDefault();
                  requestDismissal("work-room");
                }
              }}
              to={workRoomPath(tenantId, item.work_room_id)}
            >
              {t(m.openWorkRoomLink)}
            </Link>
          ) : null}
        </div>

        {archiveStatus ? (
          <p className="text-xs text-app-muted" role="status">
            {archiveStatus}
          </p>
        ) : null}
        {archiveError ? (
          <p
            className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
            role="alert"
          >
            {updateFailureMessage(archiveError, t)}
          </p>
        ) : null}

        {editing ? (
          <WorkItemEditForm
            item={item}
            onCancel={() => requestDismissal("cancel-edit")}
            onDone={finishEditing}
            onDraftStatusChange={setEditStatus}
            tenantId={tenantId}
          />
        ) : (
          <div className="flex items-start gap-3">
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-6 text-app-body [overflow-wrap:anywhere]">
              {item.description || t(m.noDescription)}
            </p>
            <Button
              id={editButtonId}
              onClick={() => setEditing(true)}
              size="compact"
              tone="secondary"
            >
              {t(commonMessages.edit)}
            </Button>
          </div>
        )}

        <WorkItemSupplementalSections
          item={item}
          onOpenItem={openRelatedWorkItem}
        />

        <WorkItemAssigneesSection
          currentActorId={currentActorId}
          item={item}
          tenantId={tenantId}
        />

        <WorkItemSubscriptionsSection
          kind={item.kind}
          tenantId={tenantId}
          workItemId={item.id}
        />

        <section aria-label={t(m.recentComments)} className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-app-muted">
              {t(m.recentComments)}
            </h3>
            <WorkItemCopyButton
              copiedLabel={commentsCopy.copiedLabel}
              disabled={!visibleComments.length}
              icon={Copy01Icon}
              label={t(m.copyComments)}
              onCopy={copyComments}
              state={commentsCopy.state}
            />
          </div>
          {comments.isPending ? (
            <p className="text-xs text-app-muted">{t(m.loadingComments)}</p>
          ) : null}
          {comments.isError ? (
            <p className="text-xs text-(--app-status-danger-text)" role="alert">
              {t(m.commentsCouldNotBeLoaded)}
            </p>
          ) : null}
          {comments.isSuccess && !shownComments.length ? (
            <p className="text-sm text-app-muted">{t(m.noComments)}</p>
          ) : null}
          <ul className="space-y-3">
            {shownComments.map((comment) => (
              <CommentEntry comment={comment} key={comment.id} />
            ))}
          </ul>
          {visibleComments.length > commentLimit ? (
            <WorkItemExpandListToggle
              expanded={allComments}
              noun="comment"
              onToggle={setAllComments}
              total={visibleComments.length}
            />
          ) : null}
        </section>

        <WorkItemCommentComposer
          onDraftStatusChange={setCommentStatus}
          tenantId={tenantId}
          workItemId={workItem.id}
        />

        <WorkItemTimelineSection tenantId={tenantId} workItemId={workItem.id} />

        {target.isError ? (
          <p className="text-xs text-(--app-status-danger-text)" role="alert">
            {t(m.workItemDetailsLoadFailed)}
          </p>
        ) : null}
        {transitionError ? (
          <p
            className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
            role="alert"
          >
            {updateFailureMessage(transitionError, t)}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );

  return (
    <>
      {peek}
      {dismissal ? (
        <ModalDialog
          closeOnBackdrop
          description={
            editStatus === "dirty"
              ? dismissal !== "cancel-edit" && commentStatus === "dirty"
                ? t(m.unsavedChangesAndComment)
                : t(m.unsavedChanges)
              : t(m.unsavedComment)
          }
          footer={
            <>
              <Button
                // eslint-disable-next-line jsx-a11y/no-autofocus -- keeping the draft is the safe default for this explicit dismissal decision
                autoFocus
                onClick={continueEditing}
                tone="primary"
              >
                {t(m.continueEditing)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={() => finishDismissal(dismissal)}
                tone="danger"
              >
                {dismissal === "cancel-edit"
                  ? t(m.discardEdits)
                  : dismissal === "full-page" || dismissal === "goal"
                    ? t(m.discardAndOpenPage)
                    : dismissal === "work-room" || dismissal === "origin-room"
                      ? t(m.discardAndOpenRoom)
                      : t(m.discardAndClose)}
              </Button>
            </>
          }
          onClose={continueEditing}
          size="sm"
          title={t(m.discardUnsavedWork)}
        >
          {null}
        </ModalDialog>
      ) : null}
    </>
  );
}

function CommentEntry({ comment }: { comment: TeamHubWorkItemComment }) {
  const { language } = useTranslation();
  const locale = formatLocale(language);
  return (
    <li>
      <div className="flex items-center gap-2 text-xs text-app-muted">
        <ActorAvatar
          actorId={comment.author.id}
          kind={comment.author.kind}
          name={comment.author.display_name}
          size="micro"
        />
        <span className="min-w-0 truncate font-medium text-app-ink">
          {comment.author.display_name}
        </span>
        <span className="shrink-0 tabular-nums">
          {formatWorkItemDate(comment.created_at, locale)}
        </span>
      </div>
      <p className="mt-1 whitespace-pre-wrap text-sm leading-5 text-app-body [overflow-wrap:anywhere]">
        {comment.body}
      </p>
    </li>
  );
}

/**
 * Inline editing for the facts a Human can change from the peek. Saves are
 * checked against the revision the form opened with, so a change made
 * elsewhere conflicts instead of being overwritten. Title and description
 * submit trimmed, as the create dialog stores them.
 */
function WorkItemEditForm({
  item,
  onCancel,
  onDone,
  onDraftStatusChange,
  tenantId,
}: {
  item: TeamHubWorkItem;
  onCancel: () => void;
  onDone: () => void;
  onDraftStatusChange: (status: WorkItemDraftStatus) => void;
  tenantId: string;
}) {
  const t = useT();
  const update = useUpdateWorkItem(tenantId, item.id);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [baseline] = useState(item);
  const [title, setTitle] = useState(item.title);
  const [description, setDescription] = useState(item.description);
  const [priority, setPriority] = useState(item.priority);
  const submitting = useRef(false);

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  const trimmedTitle = title.trim();
  const trimmedDescription = description.trim();
  const titleTooLong = trimmedTitle.length > WORK_ITEM_TITLE_LIMIT;
  const changes = {
    ...(trimmedTitle === baseline.title ? {} : { title: trimmedTitle }),
    ...(trimmedDescription === baseline.description
      ? {}
      : { description: trimmedDescription }),
    ...(priority === baseline.priority ? {} : { priority }),
  };
  const canSave = trimmedTitle.length > 0 && !titleTooLong;
  const draftStatus = update.isPending
    ? "pending"
    : Object.keys(changes).length
      ? "dirty"
      : "clean";

  useEffect(() => {
    onDraftStatusChange(draftStatus);
  }, [draftStatus, onDraftStatusChange]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || submitting.current) return;
    // An edit that ends where it started has nothing to send.
    if (!Object.keys(changes).length) {
      onDone();
      return;
    }
    submitting.current = true;
    onDraftStatusChange("pending");
    update.mutate(
      { ...changes, expectedVersion: baseline.version },
      {
        onError: () => onDraftStatusChange("dirty"),
        onSettled: () => {
          submitting.current = false;
        },
        onSuccess: onDone,
      },
    );
  }

  function handleFieldKeyDown(
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Enter" && event.currentTarget.tagName === "INPUT") {
        event.preventDefault();
      }
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  }

  return (
    <form className="space-y-3" onSubmit={handleSubmit}>
      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-app-ink">
          {t(m.titleLabel)}
        </span>
        <input
          aria-invalid={titleTooLong || undefined}
          className={`ui-field-control w-full ${
            titleTooLong ? "!border-app-danger" : ""
          }`}
          disabled={update.isPending}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={handleFieldKeyDown}
          placeholder={t(m.titlePlaceholder)}
          ref={titleInputRef}
          value={title}
        />
      </label>
      {titleTooLong ? (
        <span
          className="block text-sm text-(--app-status-danger-text)"
          role="alert"
        >
          {t(m.titleTooLong, { limit: WORK_ITEM_TITLE_LIMIT })}
        </span>
      ) : null}

      <label className="block">
        <span className="mb-1.5 block text-sm font-medium text-app-ink">
          {t(m.descriptionLabel)}
        </span>
        <textarea
          className="ui-field-control min-h-20 w-full"
          disabled={update.isPending}
          onChange={(event) => setDescription(event.target.value)}
          onKeyDown={handleFieldKeyDown}
          placeholder={t(m.descriptionPlaceholder)}
          value={description}
        />
      </label>

      <label className="block text-sm font-medium text-app-body">
        {t(m.priority)}
        <Select
          aria-label={t(m.priority)}
          className="mt-1 w-full"
          disabled={update.isPending}
          onValueChange={(value) =>
            setPriority(value as TeamHubWorkItemPriority)
          }
          value={priority}
        >
          {workItemPriorities.map((option) => (
            <SelectItem key={option} value={option}>
              {workItemPriorityLabel(option, t)}
            </SelectItem>
          ))}
        </Select>
      </label>

      {update.error ? (
        <p
          className="text-sm text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {updateFailureMessage(update.error, t)}
        </p>
      ) : null}

      <div className="flex items-center gap-2">
        <Button
          disabled={!canSave}
          loading={update.isPending}
          size="compact"
          tone="primary"
          type="submit"
        >
          {t(commonMessages.save)}
        </Button>
        <Button
          disabled={update.isPending}
          onClick={onCancel}
          size="compact"
          tone="secondary"
        >
          {t(commonMessages.cancel)}
        </Button>
      </div>
    </form>
  );
}

/**
 * TeamHub refuses transitions on actively executing managed Tasks (`running` or
 * `waiting_for_approval`), while allowing non-running managed Tasks to be
 * resolved or reopened to `in_progress`.
 */
function allowedTransitions(
  item: TeamHubWorkItem,
  t: Translate,
): PeekTransition[] {
  if (isManagedTaskRunning(item)) return [];
  if (item.task_execution) {
    if (item.state === "resolved") {
      return [{ label: t(m.actionReopen), state: "in_progress" }];
    }
    return [
      {
        label: t(m.actionResolve),
        resolution: "completed",
        state: "resolved",
      },
      {
        label: t(m.actionCloseAsNotPlanned),
        resolution: "not_planned",
        state: "resolved",
        voiceClose: true,
      },
    ];
  }
  switch (item.state) {
    case "open":
      return [
        { label: t(m.actionStart), state: "in_progress" },
        {
          label: t(m.actionResolve),
          resolution: "completed",
          state: "resolved",
        },
        {
          label: t(m.actionCloseAsNotPlanned),
          resolution: "not_planned",
          state: "resolved",
          voiceClose: true,
        },
      ];
    case "in_progress":
      return [
        { label: t(m.actionMoveToTodo), state: "open" },
        {
          label: t(m.actionResolve),
          resolution: "completed",
          state: "resolved",
        },
        {
          label: t(m.actionCloseAsNotPlanned),
          resolution: "not_planned",
          state: "resolved",
          voiceClose: true,
        },
      ];
    case "waiting":
      return [
        { label: t(m.actionResume), state: "in_progress" },
        { label: t(m.actionMoveToTodo), state: "open" },
        {
          label: t(m.actionResolve),
          resolution: "completed",
          state: "resolved",
        },
        {
          label: t(m.actionCloseAsNotPlanned),
          resolution: "not_planned",
          state: "resolved",
          voiceClose: true,
        },
      ];
    case "resolved":
      return [{ label: t(m.actionReopen), state: "open" }];
  }
}
