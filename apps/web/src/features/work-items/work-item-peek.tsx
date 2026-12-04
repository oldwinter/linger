import {
  Cancel01Icon,
  Copy01Icon,
  Note01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Link, useNavigate } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubWorkItem,
  TeamHubWorkItemComment,
  TeamHubWorkItemPriority,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { WorkItemAssigneePicker } from "./work-item-assignee-picker";
import {
  WorkItemCommentComposer,
  type WorkItemDraftStatus,
} from "./work-item-comment-composer";
import { workItemCommentsMarkdown } from "./work-item-comments-markdown";
import { WorkItemCopyStatus } from "./work-item-copy-status";
import { WORK_ITEM_TITLE_LIMIT } from "./work-item-create-draft";
import {
  createWorkItemDashboardFilters,
  currentDashboardActorId,
} from "./work-item-dashboard-filters";
import { updateFailureMessage } from "./work-item-failure";
import { formatWorkItemDate } from "./work-item-format";
import {
  workItemPriorities,
  workItemPriorityBadgeClassName,
  workItemPriorityLabel,
  workItemStateLabel,
} from "./work-item-labels";
import { workItemsMessages as m } from "./work-items.messages";
import {
  tenantWorkItemCommentsQueryOptions,
  tenantWorkItemTargetQueryOptions,
  tenantWorkItemTimelineQueryOptions,
  useArchiveWorkItem,
  useAssignWorkItem,
  useUnassignWorkItem,
  useUnarchiveWorkItem,
  useUpdateWorkItem,
  useWorkItemTransition,
} from "./work-item-queries";
import { WorkItemShareAction } from "./work-item-share-action";
import { workItemStoryPath, workRoomPath } from "./work-item-story";
import {
  useWorkItemClipboardCopy,
  useWorkItemCopy,
  type WorkItemCopyState,
} from "./use-work-item-copy";

const commentLimit = 3;
const timelineLimit = 8;

interface PeekTransition {
  label: string;
  resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  state: TeamHubWorkItem["state"];
  /** English starts with "Close", so Voice Mode needs the close marker. */
  voiceClose?: boolean;
}

type PeekDismissal = "close" | "full-page" | "work-room" | "cancel-edit";

/**
 * The board's peek: the Work Item's own facts, its recent conversation and
 * activity, and the moves TeamHub allows from its current state. The full page
 * stays one link away.
 */
export function WorkItemPeek({
  onClose,
  search,
  tenantId,
  workItem,
}: {
  onClose: () => void;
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
  const timeline = useQuery(
    tenantWorkItemTimelineQueryOptions(client, tenantId, workItem.id),
  );
  const transition = useWorkItemTransition(tenantId, workItem.id);
  const assign = useAssignWorkItem(tenantId, workItem.id);
  const unassign = useUnassignWorkItem(tenantId, workItem.id);
  const archive = useArchiveWorkItem(tenantId, workItem.id);
  const unarchive = useUnarchiveWorkItem(tenantId, workItem.id);
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const currentActorId = identity.data
    ? currentDashboardActorId(identity.data, tenantId)
    : undefined;
  const item = target.data ?? workItem;
  const [editing, setEditing] = useState(false);
  const editButtonId = useId();
  const [editStatus, setEditStatus] = useState<WorkItemDraftStatus>("clean");
  const [commentStatus, setCommentStatus] =
    useState<WorkItemDraftStatus>("clean");
  const [dismissal, setDismissal] = useState<PeekDismissal>();
  const [closeBlocked, setCloseBlocked] = useState(false);
  const dismissalFocus = useRef<HTMLElement | null>(null);
  const draftPending = editStatus === "pending" || commentStatus === "pending";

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

  // Both lists open short; expanding is a view of what is already loaded, so it
  // sends no request and stays with this peek's lifetime.
  const [allComments, setAllComments] = useState(false);
  const [allTimeline, setAllTimeline] = useState(false);
  const commentsCopy = useWorkItemClipboardCopy();
  // The row and the control read the same list, so they cannot disagree about
  // whether this Actor is an assignee.
  const assignedToMe =
    currentActorId !== undefined &&
    item.assignees.some(({ actor }) => actor.id === currentActorId);
  const assignmentPending = assign.isPending || unassign.isPending;
  const assignmentError = assign.error ?? unassign.error;
  function unassignActor(actorId: string) {
    if (assignmentPending) return;
    assign.reset();
    unassign.mutate(actorId);
  }
  function toggleAssignment() {
    if (!currentActorId || assignmentPending) return;
    if (assignedToMe) {
      unassignActor(currentActorId);
    } else {
      unassign.reset();
      assign.mutate({ actorId: currentActorId });
    }
  }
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
  const timelineEntries = timeline.data ?? [];
  const shownTimeline = allTimeline
    ? timelineEntries
    : timelineEntries.slice(-timelineLimit);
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
                  transition.mutate({
                    expectedVersion: item.version,
                    resolution: option.resolution,
                    state: option.state,
                  })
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
          <PeekCopyMarkdown tenantId={tenantId} workItem={item} />
          <PeekCopyLink tenantId={tenantId} workItem={item} />
          <WorkItemShareAction item={item} tenantId={tenantId} />
        </>
      }
      onCancel={() => requestDismissal(editing ? "cancel-edit" : "close")}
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
          <span className="text-app-muted">
            {t(m.updatedAt, {
              date: formatWorkItemDate(item.updated_at, locale),
            })}
          </span>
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
          <p className="text-xs text-app-danger" role="alert">
            {updateFailureMessage(archiveError)}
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
            <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-6 text-app-body">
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

        <section aria-label={t(m.assignees)} className="space-y-2">
          <h3 className="text-xs font-medium text-app-muted">
            {t(m.assignees)}
          </h3>
          {item.assignees.length ? (
            <ul className="space-y-1.5">
              {item.assignees.map(({ actor }) => (
                <li className="flex items-center gap-2 text-sm" key={actor.id}>
                  <ActorAvatar
                    actorId={actor.id}
                    kind={actor.kind}
                    name={actor.display_name}
                    size="micro"
                  />
                  <span className="min-w-0 flex-1 truncate text-app-ink">
                    {actor.display_name}
                  </span>
                  <Button
                    aria-busy={
                      (unassign.isPending && unassign.variables === actor.id) ||
                      undefined
                    }
                    aria-label={t(m.unassignNamed, {
                      name: actor.display_name,
                    })}
                    disabled={assignmentPending}
                    onClick={() => unassignActor(actor.id)}
                    size="compactIcon"
                    title={t(m.unassignNamed, { name: actor.display_name })}
                    tone="ghost"
                  >
                    <Icon icon={Cancel01Icon} size={14} />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-app-muted">{t(m.unassigned)}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {currentActorId ? (
              <Button
                aria-busy={assignmentPending || undefined}
                disabled={assignmentPending}
                onClick={toggleAssignment}
                size="compact"
                tone="secondary"
              >
                {assignedToMe ? t(m.unassignMe) : t(m.assignToMe)}
              </Button>
            ) : null}
            <WorkItemAssigneePicker
              assignedActorIds={item.assignees.map(({ actor }) => actor.id)}
              disabled={assignmentPending}
              tenantId={tenantId}
              workItemId={workItem.id}
            />
          </div>
          {assignmentError ? (
            <p className="text-xs text-app-danger" role="alert">
              {updateFailureMessage(assignmentError)}
            </p>
          ) : null}
        </section>

        <section aria-label={t(m.recentComments)} className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-app-muted">
              {t(m.recentComments)}
            </h3>
            <PeekCopyButton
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
            <p className="text-xs text-app-danger" role="alert">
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
            <PeekListToggle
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

        <section aria-label={t(m.timeline)} className="space-y-2">
          <h3 className="text-xs font-medium text-app-muted">
            {t(m.timeline)}
          </h3>
          {timeline.isPending ? (
            <p className="text-xs text-app-muted">{t(m.loadingTimeline)}</p>
          ) : null}
          {timeline.isError ? (
            <p className="text-xs text-app-danger" role="alert">
              {t(m.timelineCouldNotBeLoaded)}
            </p>
          ) : null}
          {timeline.isSuccess && !shownTimeline.length ? (
            <p className="text-sm text-app-muted">{t(m.noActivityYet)}</p>
          ) : null}
          <ol className="space-y-2">
            {shownTimeline.map((entry) => (
              <li
                className="flex items-baseline gap-2 text-xs text-app-muted"
                key={timelineEntryKey(entry)}
              >
                <time
                  className="shrink-0 tabular-nums"
                  dateTime={timelineEntryTime(entry)}
                >
                  {formatWorkItemDate(timelineEntryTime(entry), locale)}
                </time>
                <span className="text-app-body">
                  {timelineEntryLabel(entry, t)}
                </span>
              </li>
            ))}
          </ol>
          {timelineEntries.length > timelineLimit ? (
            <PeekListToggle
              expanded={allTimeline}
              noun="event"
              onToggle={setAllTimeline}
              total={timelineEntries.length}
            />
          ) : null}
        </section>

        {target.isError ? (
          <p className="text-xs text-app-danger" role="alert">
            {t(m.workItemDetailsLoadFailed)}
          </p>
        ) : null}
        {transition.error ? (
          <p className="text-xs text-app-danger" role="alert">
            {updateFailureMessage(transition.error)}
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
                  : dismissal === "full-page"
                    ? t(m.discardAndOpenPage)
                    : dismissal === "work-room"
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

/** Copies the same board link the card menu copies, with the same feedback. */
function PeekCopyLink({
  tenantId,
  workItem,
}: {
  tenantId: string;
  workItem: TeamHubWorkItem;
}) {
  const t = useT();
  const { copiedLabel, copyLink, state } = useWorkItemCopy(tenantId, workItem);
  return (
    <PeekCopyButton
      copiedLabel={copiedLabel}
      icon={Copy01Icon}
      label={t(m.copyLink)}
      onCopy={copyLink}
      state={state}
    />
  );
}

/** Copies the Item as Markdown, the same text the card menu copies. */
function PeekCopyMarkdown({
  tenantId,
  workItem,
}: {
  tenantId: string;
  workItem: TeamHubWorkItem;
}) {
  const t = useT();
  const { copiedLabel, copyMarkdown, state } = useWorkItemCopy(
    tenantId,
    workItem,
  );
  return (
    <PeekCopyButton
      copiedLabel={copiedLabel}
      icon={Note01Icon}
      label={t(m.copyAsMarkdown)}
      onCopy={copyMarkdown}
      state={state}
    />
  );
}

/** One header copy control: its own icon, its own feedback line. */
function PeekCopyButton({
  copiedLabel,
  disabled = false,
  icon,
  label,
  onCopy,
  state,
}: {
  copiedLabel?: string;
  /** Blocks the action until it has something to copy. */
  disabled?: boolean;
  icon: IconSvgElement;
  label: string;
  onCopy: () => void;
  state: WorkItemCopyState;
}) {
  return (
    <span className="relative inline-flex">
      <button
        aria-label={label}
        className="app-dialog-close disabled:opacity-50"
        disabled={disabled}
        onClick={onCopy}
        type="button"
      >
        <Icon
          icon={
            state === "copied"
              ? Tick02Icon
              : state === "failed"
                ? Cancel01Icon
                : icon
          }
          size={16}
        />
      </button>
      <WorkItemCopyStatus copiedLabel={copiedLabel} state={state} />
    </span>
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
        <span className="font-medium text-app-ink">
          {comment.author.display_name}
        </span>
        <span>{formatWorkItemDate(comment.created_at, locale)}</span>
      </div>
      <p className="mt-1 whitespace-pre-wrap text-sm leading-5 text-app-body">
        {comment.body}
      </p>
    </li>
  );
}

/**
 * Expands or collapses one peek list in place. The pressed control holds its
 * screen position across the change by shifting the drawer's scroll by the same
 * amount, so a person who was reading near the control stays there while the
 * list grows or shrinks around it.
 */
function PeekListToggle({
  expanded,
  noun,
  onToggle,
  total,
}: {
  expanded: boolean;
  /** The list's word, pluralized on the control; a count above the limit is two or more. */
  noun: "comment" | "event";
  onToggle: (expanded: boolean) => void;
  /** Every entry already loaded for this peek. */
  total: number;
}) {
  const t = useT();
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Captured on click, consumed by the render that shows the new height, so an
  // unrelated render in between cannot move the scroll.
  const pending = useRef<{ top: number; to: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request || request.to !== expanded) return;
    pending.current = undefined;
    const button = buttonRef.current;
    if (!button) return;
    const shift = button.getBoundingClientRect().top - request.top;
    if (!shift) return;
    const scroller = button.closest<HTMLElement>(".app-dialog-body");
    if (scroller) scroller.scrollTop += shift;
  }, [expanded]);
  return (
    <button
      className={buttonClassName({ size: "compact", tone: "ghost" })}
      onClick={() => {
        const button = buttonRef.current;
        if (button) {
          pending.current = {
            to: !expanded,
            top: button.getBoundingClientRect().top,
          };
        }
        onToggle(!expanded);
      }}
      ref={buttonRef}
      type="button"
    >
      {expanded
        ? t(m.showFewer)
        : t(noun === "comment" ? m.showAllComments : m.showAllEvents, {
            count: total,
          })}
    </button>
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
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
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
        <span className="block text-sm text-app-danger" role="alert">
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
        <p className="text-sm text-app-danger" role="alert">
          {updateFailureMessage(update.error)}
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
 * TeamHub refuses a transition on a managed Task, whose execution is owned by
 * its Agent, so the peek offers none there.
 */
function allowedTransitions(
  item: TeamHubWorkItem,
  t: Translate,
): PeekTransition[] {
  if (item.task_execution) return [];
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

function timelineEntryKey(entry: TeamHubWorkItemTimelineEntry) {
  return entry.type === "comment"
    ? `comment:${entry.comment.id}`
    : `activity:${entry.activity.id}`;
}

function timelineEntryTime(entry: TeamHubWorkItemTimelineEntry) {
  return entry.type === "comment"
    ? entry.comment.created_at
    : entry.activity.occurred_at;
}

function timelineEntryLabel(entry: TeamHubWorkItemTimelineEntry, t: Translate) {
  if (entry.type === "comment") {
    return t(m.timelineCommented, { name: entry.comment.author.display_name });
  }
  const { activity } = entry;
  return t(m.timelineActorAction, {
    action: activityAction(activity, t),
    name: activity.actor.display_name,
  });
}

function activityAction(
  activity: Extract<
    TeamHubWorkItemTimelineEntry,
    { type: "activity" }
  >["activity"],
  t: Translate,
) {
  switch (activity.kind) {
    case "created":
      return t(m.timelineCreated);
    case "metadata_updated":
      return t(m.timelineUpdated);
    case "state_transitioned":
      return activity.to_state
        ? t(m.timelineMovedTo, {
            state: workItemStateLabel({ state: activity.to_state }, t),
          })
        : t(m.timelineChangedState);
    case "archived":
      return t(m.timelineArchived);
    case "unarchived":
      return t(m.timelineUnarchived);
    case "assignment_added":
      return t(m.timelineAssigneeAdded);
    case "assignment_removed":
      return t(m.timelineAssigneeRemoved);
    case "access_grant_added":
      return t(m.timelineAccessGranted);
    case "access_grant_removed":
      return t(m.timelineAccessRevoked);
    case "comment_edited":
      return t(m.timelineCommentEdited);
    case "comment_deleted":
      return t(m.timelineCommentDeleted);
    case "work_room_created":
      return t(m.timelineWorkRoomCreated);
    case "execution_control_requested":
      return t(m.timelineExecutionChangeRequested);
    case "task_recovery_decision":
      return t(m.timelineRecoveryDecision);
    case "mandate_recorded":
      return t(m.timelineMandateRecorded);
  }
}
