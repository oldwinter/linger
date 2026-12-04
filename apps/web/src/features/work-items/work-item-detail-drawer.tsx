import { Cancel01Icon, PencilEdit02Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useReducer,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
  TeamHubWorkItemPriority,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import type { WorkItemDraftStatus } from "./work-item-comment-composer";
import { WORK_ITEM_TITLE_LIMIT } from "./work-item-create-draft";
import { createWorkItemDashboardFilters } from "./work-item-dashboard-filters";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import {
  WorkItemAssigneesSection,
  WorkItemCopyLinkButton,
  WorkItemCopyMarkdownButton,
  WorkItemTimelineSection,
} from "./work-item-detail-sections";
import { updateFailureMessage } from "./work-item-failure";
import {
  formatWorkItemCommentTime,
  formatWorkItemDate,
} from "./work-item-format";
import { workItemPriorities, workItemPriorityLabel } from "./work-item-labels";
import {
  createWorkItemComment,
  tenantWorkItemCommentsQueryKey,
  tenantWorkItemCommentsQueryOptions,
  useArchiveWorkItem,
  useUnarchiveWorkItem,
  useUpdateWorkItem,
  useWorkItemTransition,
  type TeamHubWorkItemComment,
} from "./work-item-queries";
import { WorkItemShareAction } from "./work-item-share-action";
import { workItemStoryPath } from "./work-item-story";
import { drawerStatusKey, drawerStatusOptions } from "./work-item-transitions";
import { WorkItemSubscriptionsSection } from "./work-item-subscriptions";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

type DrawerDismissal = "cancel-edit" | "close" | "full-page";

interface WorkItemEditFormHandle {
  getDraftStatus: () => WorkItemDraftStatus;
}

interface WorkItemEditDraftState {
  baseline: TeamHubWorkItem;
  description: string;
  priority: TeamHubWorkItemPriority;
  saveError: string | null;
  statusValue: string;
  title: string;
}

type WorkItemEditDraftAction =
  | { baseline: TeamHubWorkItem; type: "setBaseline" }
  | { description: string; type: "setDescription" }
  | { item: TeamHubWorkItem; type: "loadLatest" }
  | { priority: TeamHubWorkItemPriority; type: "setPriority" }
  | { saveError: string | null; type: "setSaveError" }
  | { statusValue: string; type: "setStatusValue" }
  | { title: string; type: "setTitle" };

function createInitialEditDraft(item: TeamHubWorkItem): WorkItemEditDraftState {
  return {
    baseline: item,
    description: item.description,
    priority: item.priority,
    saveError: null,
    statusValue: drawerStatusKey(item.state, item.resolution),
    title: item.title,
  };
}

function workItemEditDraftReducer(
  state: WorkItemEditDraftState,
  action: WorkItemEditDraftAction,
): WorkItemEditDraftState {
  switch (action.type) {
    case "setBaseline":
      return { ...state, baseline: action.baseline };
    case "setDescription":
      return { ...state, description: action.description };
    case "loadLatest":
      return createInitialEditDraft(action.item);
    case "setPriority":
      return { ...state, priority: action.priority };
    case "setSaveError":
      return { ...state, saveError: action.saveError };
    case "setStatusValue":
      return { ...state, statusValue: action.statusValue };
    case "setTitle":
      return { ...state, title: action.title };
  }
}

export interface WorkItemDetailDrawerProps {
  currentActorId?: string;
  item: TeamHubWorkItem;
  onClose: () => void;
  originRoomLabel: string;
  rooms: readonly TeamHubRoomListItem[];
  /** Preserved board search parameters for the full-page link and archive copy. */
  search?: string;
  statusBadge: ReactNode;
  tenantId: string;
}

export function WorkItemDetailDrawer({
  currentActorId,
  item,
  onClose,
  originRoomLabel,
  rooms,
  search = "",
  statusBadge,
  tenantId,
}: WorkItemDetailDrawerProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const navigate = useNavigate();
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [dismissal, setDismissal] = useState<DrawerDismissal>();
  const [closeBlocked, setCloseBlocked] = useState(false);
  const dismissalFocus = useRef<HTMLElement | null>(null);
  const editFormRef = useRef<WorkItemEditFormHandle | null>(null);
  const editing = editingItemId === item.id;
  const archive = useArchiveWorkItem(tenantId, item.id);
  const unarchive = useUnarchiveWorkItem(tenantId, item.id);
  const archived = Boolean(item.archived_at);
  const archivePending = archive.isPending || unarchive.isPending;
  const archiveError = archive.error ?? unarchive.error;
  const boardShowsArchived = createWorkItemDashboardFilters(
    new URLSearchParams(search),
  ).archived;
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

  function finishEditing() {
    setEditingItemId(null);
    setCloseBlocked(false);
  }

  function finishDismissal(action: DrawerDismissal) {
    setDismissal(undefined);
    setCloseBlocked(false);
    if (action === "cancel-edit") {
      finishEditing();
      return;
    }
    if (action === "full-page") {
      finishEditing();
      void navigate({
        pathname: workItemStoryPath(tenantId, item.id),
        search,
      });
      return;
    }
    finishEditing();
    onClose();
  }

  function requestDismissal(action: DrawerDismissal) {
    const status = editing
      ? (editFormRef.current?.getDraftStatus() ?? "clean")
      : "clean";
    if (editing && status === "pending") {
      setCloseBlocked(true);
      return;
    }
    setCloseBlocked(false);
    if (editing && status === "dirty") {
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

  const handleEscapeKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key !== "Escape") return;
    if (document.querySelector("dialog[open]")) return;
    if (editing) {
      event.preventDefault();
      requestDismissal("cancel-edit");
      return;
    }
    onClose();
  });

  useEffect(() => {
    window.addEventListener("keydown", handleEscapeKey);
    return () => window.removeEventListener("keydown", handleEscapeKey);
  }, []);

  const originRoom = item.origin_room_id
    ? rooms.find((room) => room.id === item.origin_room_id)
    : undefined;
  const workRoom = item.work_room_id
    ? rooms.find((room) => room.id === item.work_room_id)
    : undefined;
  const executionLabel = item.task_execution
    ? formatExecutionStatus(
        item.task_execution.status,
        item.task_execution.reason_code,
        t,
      )
    : undefined;

  return (
    <>
      <aside
        aria-label={t(m.detailTitle)}
        className="absolute inset-0 z-20 flex min-h-0 w-full flex-col overflow-hidden bg-app-surface lg:static lg:inset-auto lg:z-auto lg:w-[400px] lg:shrink-0 lg:border-l lg:border-app-border"
        data-voice-closable
      >
        <header className="shrink-0 space-y-1.5 px-5 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t(item.kind === "issue" ? m.issueNumber : m.taskNumber, {
                  number: String(item.number),
                })}
              </span>
              {statusBadge}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!editing ? (
                <Button
                  aria-label={t(vm.editWorkItem)}
                  onClick={() => {
                    setCloseBlocked(false);
                    setEditingItemId(item.id);
                  }}
                  size="compact"
                  title={t(vm.editWorkItem)}
                  tone="ghost"
                >
                  <Icon icon={PencilEdit02Icon} size={14} />
                  <span>{t(commonMessages.edit)}</span>
                </Button>
              ) : null}
              <WorkItemCopyMarkdownButton tenantId={tenantId} workItem={item} />
              <WorkItemCopyLinkButton tenantId={tenantId} workItem={item} />
              <WorkItemShareAction item={item} tenantId={tenantId} />
              <Button
                aria-label={t(m.closeDetail)}
                data-voice-close
                onClick={() => requestDismissal("close")}
                size="compactIcon"
                title={t(m.closeDetail)}
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            </div>
          </div>
          <WorkItemSpecialistBadge item={item} />
        </header>

        <div className="workspace-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {closeBlocked ? (
            <p className="text-xs text-app-muted" role="status">
              {t(m.waitForDraftFinish)}
            </p>
          ) : null}

          {editing ? (
            <WorkItemDrawerEditForm
              item={item}
              key={item.id}
              onCancel={() => requestDismissal("cancel-edit")}
              onSaveSettled={() => setCloseBlocked(false)}
              onSaved={finishEditing}
              ref={editFormRef}
              statusBadge={statusBadge}
              tenantId={tenantId}
            />
          ) : (
            <div>
              <h2 className="text-base font-semibold leading-6 text-foreground [overflow-wrap:anywhere]">
                {item.title}
              </h2>
              {item.description.trim() ? (
                <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-app-body [overflow-wrap:anywhere]">
                  {item.description}
                </p>
              ) : (
                <p className="mt-2 text-sm text-muted-foreground">
                  {t(m.noDescription)}
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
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

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 pt-2 text-xs">
            <dt className="text-muted-foreground">{t(m.priority)}</dt>
            <dd className="font-medium text-foreground">
              {workItemPriorityLabel(item.priority, t)}
            </dd>

            {item.resolution ? (
              <>
                <dt className="text-muted-foreground">{t(m.resolution)}</dt>
                <dd className="font-medium text-foreground">
                  {formatResolution(item.resolution, t)}
                </dd>
              </>
            ) : null}

            {executionLabel ? (
              <>
                <dt className="text-muted-foreground">{t(m.runActivity)}</dt>
                <dd className="font-medium text-foreground">
                  {executionLabel}
                </dd>
              </>
            ) : null}

            {item.wait_reason ? (
              <>
                <dt className="text-muted-foreground">{t(m.waitReason)}</dt>
                <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                  {item.wait_reason}
                </dd>
              </>
            ) : null}

            {item.wake_source ? (
              <>
                <dt className="text-muted-foreground">{t(m.wakeSource)}</dt>
                <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                  {item.wake_source}
                </dd>
              </>
            ) : null}

            {item.snoozed_until ? (
              <>
                <dt className="text-muted-foreground">{t(m.snoozedUntil)}</dt>
                <dd className="text-foreground">
                  <time dateTime={item.snoozed_until}>
                    {formatWorkItemDate(item.snoozed_until, locale)}
                  </time>
                </dd>
              </>
            ) : null}

            {item.external_links?.length ? (
              <>
                <dt className="text-muted-foreground">{t(m.externalLinks)}</dt>
                <dd className="min-w-0">
                  <ul className="flex flex-wrap gap-1.5">
                    {item.external_links.map((link, index) => {
                      const key = `${link.kind}:${link.ref ?? link.url ?? link.label}:${index}`;
                      const safeUrl =
                        link.url && /^https?:\/\//i.test(link.url)
                          ? link.url
                          : undefined;
                      const inner = (
                        <>
                          <span className="font-semibold uppercase text-app-subtle">
                            {link.kind}
                          </span>
                          <span className="truncate font-medium text-foreground">
                            {link.label}
                          </span>
                          {link.status ? (
                            <span className="rounded bg-app-surface-soft px-1 py-0.5 text-[10px] text-app-muted">
                              {link.status}
                            </span>
                          ) : null}
                        </>
                      );
                      return (
                        <li className="max-w-full" key={key}>
                          {safeUrl ? (
                            <a
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-2xs transition-colors hover:border-border-hover hover:bg-app-hover"
                              href={safeUrl}
                              rel="noopener noreferrer"
                              target="_blank"
                              title={link.summary ?? link.ref ?? link.label}
                            >
                              {inner}
                            </a>
                          ) : (
                            <span
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-2xs"
                              title={link.summary ?? link.ref ?? link.label}
                            >
                              {inner}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t(m.room)}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">
              {originRoom ? (
                <Link
                  className="font-medium text-app-link hover:underline"
                  to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(originRoom.id)}/chat`}
                >
                  {originRoomLabel}
                </Link>
              ) : (
                <span className="text-foreground">{originRoomLabel}</span>
              )}
            </dd>

            {workRoom ? (
              <>
                <dt className="text-muted-foreground">{t(m.workRoom)}</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  <Link
                    className="font-medium text-app-link hover:underline"
                    to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(workRoom.id)}/chat`}
                  >
                    {workRoom.name}
                  </Link>
                </dd>
              </>
            ) : null}

            <dt className="text-muted-foreground">{t(m.createdBy)}</dt>
            <dd className="flex min-w-0 items-center gap-1.5 text-foreground">
              <ActorAvatar
                actorId={item.created_by.id}
                kind={item.created_by.kind}
                name={item.created_by.display_name}
                size="micro"
              />
              <span className="truncate">{item.created_by.display_name}</span>
            </dd>

            <dt className="text-muted-foreground">{t(m.created)}</dt>
            <dd className="text-foreground">
              <time dateTime={item.created_at}>
                {formatWorkItemDate(item.created_at, locale)}
              </time>
            </dd>

            <dt className="text-muted-foreground">{t(m.updated)}</dt>
            <dd className="text-foreground">
              <time dateTime={item.updated_at}>
                {formatWorkItemDate(item.updated_at, locale)}
              </time>
            </dd>
          </dl>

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

          <WorkItemCommentsList tenantId={tenantId} workItemId={item.id} />

          <WorkItemTimelineSection tenantId={tenantId} workItemId={item.id} />
        </div>

        <WorkItemCommentForm
          key={item.id}
          tenantId={tenantId}
          workItemId={item.id}
        />
      </aside>
      {dismissal ? (
        <ModalDialog
          closeOnBackdrop
          description={t(m.unsavedChanges)}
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

/**
 * Inline editor for Title, Description, Status, and Priority directly inside
 * the detail drawer. Keyed only on `item.id` so background refetches or the
 * first step of a metadata + status save never remount the form or drop drafts.
 */
function WorkItemDrawerEditForm({
  item,
  onCancel,
  onSaveSettled,
  onSaved,
  ref,
  statusBadge,
  tenantId,
}: {
  item: TeamHubWorkItem;
  onCancel: () => void;
  onSaveSettled: () => void;
  onSaved: () => void;
  ref?: Ref<WorkItemEditFormHandle>;
  statusBadge: ReactNode;
  tenantId: string;
}) {
  const t = useT();
  const update = useUpdateWorkItem(tenantId, item.id);
  const transition = useWorkItemTransition(tenantId, item.id);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);

  const [draft, dispatch] = useReducer(
    workItemEditDraftReducer,
    item,
    createInitialEditDraft,
  );
  const { baseline, description, priority, saveError, statusValue, title } =
    draft;

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  const baselineStatus = drawerStatusKey(baseline.state, baseline.resolution);
  const statusOptions = drawerStatusOptions(baseline, t);
  const trimmedTitle = title.trim();
  const trimmedDescription = description.trim();
  const titleTooLong = trimmedTitle.length > WORK_ITEM_TITLE_LIMIT;
  const metadataChanges = {
    ...(trimmedTitle === baseline.title ? {} : { title: trimmedTitle }),
    ...(trimmedDescription === baseline.description
      ? {}
      : { description: trimmedDescription }),
    ...(priority === baseline.priority ? {} : { priority }),
  };
  const hasMetadataChanges = Object.keys(metadataChanges).length > 0;
  const hasStatusChange =
    !baseline.task_execution && statusValue !== baselineStatus;
  const isDirty = hasMetadataChanges || hasStatusChange;
  const saving = update.isPending || transition.isPending;
  const canSave = trimmedTitle.length > 0 && !titleTooLong && !saving;
  const remoteChanged = !saving && item.version > baseline.version;

  useImperativeHandle(
    ref,
    () => ({
      getDraftStatus: () =>
        submitting.current || saving ? "pending" : isDirty ? "dirty" : "clean",
    }),
    [isDirty, saving],
  );

  function loadLatest() {
    dispatch({ item, type: "loadLatest" });
  }

  async function saveChanges(expectedVersion: number) {
    if (!canSave || submitting.current) return;
    if (!hasMetadataChanges && !hasStatusChange) {
      onSaved();
      return;
    }
    submitting.current = true;
    dispatch({ saveError: null, type: "setSaveError" });
    try {
      let currentVersion = expectedVersion;
      if (hasMetadataChanges) {
        const updated = await update.mutateAsync({
          ...metadataChanges,
          expectedVersion: currentVersion,
        });
        currentVersion = updated.version;
        dispatch({ baseline: updated, type: "setBaseline" });
      }
      if (hasStatusChange) {
        const chosen = statusOptions.find(
          (option) => option.value === statusValue,
        );
        if (chosen) {
          const transitioned = await transition.mutateAsync({
            expectedVersion: currentVersion,
            resolution: chosen.resolution,
            state: chosen.state,
          });
          dispatch({ baseline: transitioned, type: "setBaseline" });
        }
      }
      onSaved();
    } catch (cause) {
      dispatch({
        saveError: updateFailureMessage(cause),
        type: "setSaveError",
      });
    } finally {
      submitting.current = false;
      onSaveSettled();
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void saveChanges(baseline.version);
  }

  return (
    <form
      className="space-y-3 rounded-xl border border-app-border bg-card p-3.5"
      onSubmit={handleSubmit}
    >
      {remoteChanged ? (
        <div
          className="space-y-2 rounded-lg border border-app-border bg-app-surface-soft px-3 py-2 text-xs text-foreground"
          role="status"
        >
          <p className="leading-5">{t(vm.concurrentUpdateNotice)}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={saving}
              onClick={loadLatest}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(vm.loadLatest)}
            </Button>
            {isDirty ? (
              <Button
                disabled={!canSave}
                onClick={() => void saveChanges(item.version)}
                size="compact"
                tone="primary"
                type="button"
              >
                {t(vm.saveOverLatest)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <label className="block">
        <span className="mb-1 block text-xs font-medium text-muted-foreground">
          {t(m.titleLabel)}
        </span>
        <input
          aria-invalid={titleTooLong || undefined}
          aria-label={t(m.titleLabel)}
          className={`ui-field-control w-full ${titleTooLong ? "!border-app-danger" : ""}`}
          disabled={saving}
          onChange={(event) =>
            dispatch({ title: event.target.value, type: "setTitle" })
          }
          placeholder={t(m.titlePlaceholder)}
          ref={titleInputRef}
          value={title}
        />
      </label>
      {titleTooLong ? (
        <p className="text-xs text-app-danger" role="alert">
          {t(m.titleTooLong, { limit: WORK_ITEM_TITLE_LIMIT })}
        </p>
      ) : null}

      <label className="block">
        <span className="mb-1 block text-xs font-medium text-muted-foreground">
          {t(m.descriptionLabel)}
        </span>
        <textarea
          aria-label={t(m.descriptionLabel)}
          className="ui-field-control min-h-20 w-full resize-y"
          disabled={saving}
          onChange={(event) =>
            dispatch({
              description: event.target.value,
              type: "setDescription",
            })
          }
          placeholder={t(m.descriptionPlaceholder)}
          value={description}
        />
      </label>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t(vm.statusLabel)}
          </span>
          {baseline.task_execution ? (
            <div className="space-y-1">
              <div>{statusBadge}</div>
              <p className="text-xs text-muted-foreground">
                {t(vm.managedTaskStatusHint)}
              </p>
            </div>
          ) : (
            <Select
              aria-label={t(vm.statusLabel)}
              className="w-full"
              disabled={saving}
              onValueChange={(value) =>
                dispatch({ statusValue: value, type: "setStatusValue" })
              }
              value={statusValue}
            >
              {statusOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </Select>
          )}
        </div>

        <div className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">
            {t(m.priority)}
          </span>
          <Select
            aria-label={t(m.priority)}
            className="w-full"
            disabled={saving}
            onValueChange={(value) =>
              dispatch({
                priority: value as TeamHubWorkItemPriority,
                type: "setPriority",
              })
            }
            value={priority}
          >
            {workItemPriorities.map((option) => (
              <SelectItem key={option} value={option}>
                {workItemPriorityLabel(option, t)}
              </SelectItem>
            ))}
          </Select>
        </div>
      </div>

      {saveError ? (
        <p className="text-xs text-app-danger" role="alert">
          {saveError}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button
          disabled={saving}
          onClick={onCancel}
          size="compact"
          tone="secondary"
          type="button"
        >
          {t(commonMessages.cancel)}
        </Button>
        <Button
          disabled={!canSave}
          loading={saving}
          size="compact"
          tone="primary"
          type="submit"
        >
          {saving ? t(vm.saving) : t(commonMessages.save)}
        </Button>
      </div>
    </form>
  );
}

function WorkItemCommentsList({
  tenantId,
  workItemId,
}: {
  tenantId: string;
  workItemId: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const commentsQuery = useQuery(
    tenantWorkItemCommentsQueryOptions(client, tenantId, workItemId),
  );
  const comments = commentsQuery.data ?? [];

  return (
    <section aria-label={t(m.comments)} className="space-y-3 pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {comments.length
            ? t(m.commentsCount, { count: comments.length })
            : t(m.comments)}
        </h3>
      </div>

      {commentsQuery.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t(m.loadingComments)}
        </p>
      ) : commentsQuery.isError ? (
        <div className="space-y-2 text-xs text-app-danger" role="alert">
          <p>{commentsQuery.error.message || t(m.commentsLoadFailed)}</p>
          <Button
            onClick={() => void commentsQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(commonMessages.tryAgain)}
          </Button>
        </div>
      ) : comments.length ? (
        <ul className="space-y-2.5">
          {comments.map((comment) => (
            <li
              className="rounded-lg border border-app-border bg-card px-3 py-2.5 text-xs"
              key={comment.id}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <ActorAvatar
                    actorId={comment.author.id}
                    kind={comment.author.kind}
                    name={comment.author.display_name}
                    size="micro"
                  />
                  <span className="truncate">
                    {comment.author.display_name}
                  </span>
                </span>
                <time
                  className="shrink-0 text-muted-foreground"
                  dateTime={comment.created_at}
                >
                  {formatWorkItemCommentTime(comment.created_at, locale)}
                </time>
              </div>
              {comment.deleted_at ? (
                <p className="mt-1.5 italic text-muted-foreground">
                  {t(m.commentDeleted)}
                </p>
              ) : (
                <p className="mt-1.5 whitespace-pre-wrap text-sm leading-5 text-app-body [overflow-wrap:anywhere]">
                  {comment.body}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{t(m.noComments)}</p>
      )}
    </section>
  );
}

function WorkItemCommentForm({
  tenantId,
  workItemId,
}: {
  tenantId: string;
  workItemId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState("");
  const submissionKeyRef = useRef<string | null>(null);
  const addComment = useMutation({
    mutationFn: ({
      body,
      idempotencyKey,
    }: {
      body: string;
      idempotencyKey: string;
    }) => createWorkItemComment(client, workItemId, body, idempotencyKey),
    onSuccess: (created) => {
      submissionKeyRef.current = null;
      setDraft("");
      queryClient.setQueryData<TeamHubWorkItemComment[]>(
        tenantWorkItemCommentsQueryKey(tenantId, workItemId),
        (current) =>
          current
            ? current.some((entry) => entry.id === created.id)
              ? current
              : [...current, created]
            : [created],
      );
      void queryClient.invalidateQueries({
        queryKey: tenantWorkItemCommentsQueryKey(tenantId, workItemId),
      });
    },
  });

  function submitComment(event: FormEvent) {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || addComment.isPending) return;
    const idempotencyKey =
      submissionKeyRef.current ?? createTeamHubIdempotencyKey();
    submissionKeyRef.current = idempotencyKey;
    addComment.mutate({ body: trimmed, idempotencyKey });
  }

  return (
    <form
      className="shrink-0 space-y-2 bg-app-surface px-5 py-3"
      onSubmit={submitComment}
    >
      <textarea
        aria-label={t(m.addCommentLabel)}
        className="w-full resize-none rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-app-placeholder hover:border-border-hover focus-visible:border-foreground focus-visible:ring-2 focus-visible:ring-ring"
        disabled={addComment.isPending}
        onChange={(event) => {
          submissionKeyRef.current = null;
          setDraft(event.target.value);
          if (addComment.isError) addComment.reset();
        }}
        placeholder={t(m.addCommentPlaceholder)}
        rows={2}
        value={draft}
      />
      {addComment.isError ? (
        <p className="text-xs text-app-danger" role="alert">
          {addComment.error.message || t(m.commentPostFailed)}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          data-voice-risk="never"
          disabled={!draft.trim() || addComment.isPending}
          loading={addComment.isPending}
          size="compact"
          tone="primary"
          type="submit"
        >
          {t(m.postComment)}
        </Button>
      </div>
    </form>
  );
}

function formatResolution(
  resolution: NonNullable<TeamHubWorkItem["resolution"]>,
  t: Translate,
) {
  switch (resolution) {
    case "completed":
      return t(m.resolutionCompleted);
    case "failed":
      return t(m.resolutionFailed);
    case "not_planned":
      return t(m.resolutionNotPlanned);
    case "duplicate":
      return t(m.resolutionDuplicate);
  }
}

function formatExecutionStatus(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
  reasonCode: string | undefined,
  t: Translate,
) {
  switch (status) {
    case "running":
      return t(m.executionRunning);
    case "waiting_for_approval":
      return t(m.executionWaitingForApproval);
    case "idle":
      return reasonCode === "run_succeeded"
        ? t(m.executionFinishedAwaitingResolution)
        : t(m.executionIdle);
    case "failed":
      return t(m.executionFailed);
    case "canceled":
      return t(m.executionCanceled);
  }
}
