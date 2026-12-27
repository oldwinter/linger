import { TaskTerminalButton } from "../herdr-core/task-terminal-button";
import {
  Cancel01Icon,
  Delete02Icon,
  Flag01Icon,
  PencilEdit02Icon,
  PlusSignIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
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
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoomListItem,
  TeamHubWorkItem,
  TeamHubWorkItemExternalLink,
  TeamHubWorkItemExternalLinkKind,
  TeamHubWorkItemPriority,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { deriveWorkItemWaitingBasis } from "./clarity-lingerx/work-item-clarity-model";
import { WorkItemLifecycleStrip } from "./clarity-lingerx/work-item-lifecycle-strip";
import { WorkItemWaitingBasisCard } from "./clarity-lingerx/work-item-waiting-basis-card";
import {
  AgentTaskCloseGuardBanner,
  isWorkItemCloseGuardError,
  useWorkItemEditCloseGuard,
  WorkItemSupplementalSections,
} from "./work-item-close-guard";
import type { WorkItemDraftStatus } from "./work-item-comment-composer";
import { WORK_ITEM_TITLE_LIMIT } from "./work-item-create-draft";
import { createWorkItemDashboardFilters } from "./work-item-dashboard-filters";
import { WorkItemSpecialistBadge } from "./work-item-delegated-specialist";
import { WorkItemCommentsList } from "./work-item-detail-comments";
import {
  WorkItemAssigneesSection,
  WorkItemCopyLinkButton,
  WorkItemCopyMarkdownButton,
  WorkItemTimelineSection,
} from "./work-item-detail-sections";
import {
  ExternalLinkChips,
  externalLinkKindLabel,
  formatWakeSource,
  safeExternalHttpUrl,
  WORK_ITEM_EXTERNAL_LINK_KINDS,
} from "./work-item-external-links";
import { updateFailureMessage } from "./work-item-failure";
import { formatWorkItemDate } from "./work-item-format";
import { workItemPriorities, workItemPriorityLabel } from "./work-item-labels";
import {
  createWorkItemComment,
  tenantWorkItemCommentsQueryKey,
  useArchiveWorkItem,
  useUnarchiveWorkItem,
  useUpdateWorkItem,
  useWorkItemTransition,
  type TeamHubWorkItemComment,
} from "./work-item-queries";
import { WorkItemShareAction } from "./work-item-share-action";
import { workItemStoryPath } from "./work-item-story";
import {
  drawerStatusKey,
  drawerStatusOptions,
  isManagedTaskRunning,
} from "./work-item-transitions";
import { TaskBudget } from "./task-budget";
import { taskBudgetMessages as budgetMessages } from "./task-budget.messages";
import { WorkItemSubscriptionsSection } from "./work-item-subscriptions";
import { workItemsMessages as m } from "./work-items.messages";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

type DrawerDismissal = "cancel-edit" | "close" | "full-page";

const COMPACT_DRAWER_MEDIA_QUERY = "(max-width: 1023.98px)";
const DRAWER_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function matchesCompactDrawerViewport(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia(COMPACT_DRAWER_MEDIA_QUERY).matches;
}

function captureDrawerOpener(): HTMLElement | null {
  if (typeof document === "undefined") {
    return null;
  }
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
    ? active
    : null;
}

function getDrawerFocusables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE_SELECTOR),
  ).filter(
    (element) =>
      !element.closest("[inert]") &&
      !element.hasAttribute("disabled") &&
      element.getAttribute("aria-disabled") !== "true",
  );
}

interface WorkItemEditFormHandle {
  getDraftStatus: () => WorkItemDraftStatus;
}

interface EditableExternalLink {
  id: number;
  kind: TeamHubWorkItemExternalLinkKind;
  label: string;
  ref: string;
  status?: string;
  summary?: string;
  url: string;
}

interface WorkItemEditDraftState {
  baseline: TeamHubWorkItem;
  description: string;
  externalLinks: EditableExternalLink[];
  nextLinkId: number;
  priority: TeamHubWorkItemPriority;
  saveError: string | null;
  statusValue: string;
  title: string;
  waitReason: string;
  wakeSource: string;
}

type WorkItemEditDraftAction =
  | { type: "addExternalLink" }
  | { id: number; type: "removeExternalLink" }
  | {
      id: number;
      patch: Partial<
        Pick<EditableExternalLink, "kind" | "label" | "ref" | "url">
      >;
      type: "updateExternalLink";
    }
  | { baseline: TeamHubWorkItem; type: "setBaseline" }
  | { description: string; type: "setDescription" }
  | { item: TeamHubWorkItem; type: "loadLatest" }
  | { priority: TeamHubWorkItemPriority; type: "setPriority" }
  | { saveError: string | null; type: "setSaveError" }
  | { statusValue: string; type: "setStatusValue" }
  | { title: string; type: "setTitle" }
  | { waitReason: string; type: "setWaitReason" }
  | { wakeSource: string; type: "setWakeSource" };

function editableExternalLinksFrom(
  links: readonly TeamHubWorkItemExternalLink[] | undefined,
): EditableExternalLink[] {
  return (links ?? []).map((link, index) => ({
    id: index + 1,
    kind: link.kind,
    label: link.label,
    ref: link.ref ?? "",
    status: link.status,
    summary: link.summary,
    url: link.url ?? "",
  }));
}

function normalizeExternalLink(
  link: Pick<
    TeamHubWorkItemExternalLink,
    "kind" | "label" | "ref" | "status" | "summary" | "url"
  >,
): TeamHubWorkItemExternalLink {
  const url = link.url?.trim();
  const ref = link.ref?.trim();
  const status = link.status?.trim();
  const summary = link.summary?.trim();
  return {
    kind: link.kind,
    label: link.label.trim(),
    ...(ref ? { ref } : {}),
    ...(status ? { status } : {}),
    ...(summary ? { summary } : {}),
    ...(url ? { url } : {}),
  };
}

function externalLinksEqual(
  left: readonly TeamHubWorkItemExternalLink[],
  right: readonly TeamHubWorkItemExternalLink[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index]!;
    return (
      entry.kind === other.kind &&
      entry.label === other.label &&
      (entry.url ?? "") === (other.url ?? "") &&
      (entry.ref ?? "") === (other.ref ?? "") &&
      (entry.status ?? "") === (other.status ?? "") &&
      (entry.summary ?? "") === (other.summary ?? "")
    );
  });
}

function createInitialEditDraft(item: TeamHubWorkItem): WorkItemEditDraftState {
  const externalLinks = editableExternalLinksFrom(item.external_links);
  return {
    baseline: item,
    description: typeof item.description === "string" ? item.description : "",
    externalLinks,
    nextLinkId: externalLinks.length + 1,
    priority: item.priority,
    saveError: null,
    statusValue: drawerStatusKey(item.state, item.resolution),
    title: item.title,
    waitReason: item.wait_reason ?? "",
    wakeSource: item.wake_source ?? "",
  };
}

function workItemEditDraftReducer(
  state: WorkItemEditDraftState,
  action: WorkItemEditDraftAction,
): WorkItemEditDraftState {
  switch (action.type) {
    case "addExternalLink":
      return {
        ...state,
        externalLinks: [
          ...state.externalLinks,
          {
            id: state.nextLinkId,
            kind: "url",
            label: "",
            ref: "",
            url: "",
          },
        ],
        nextLinkId: state.nextLinkId + 1,
      };
    case "removeExternalLink":
      return {
        ...state,
        externalLinks: state.externalLinks.filter(
          (link) => link.id !== action.id,
        ),
      };
    case "updateExternalLink":
      return {
        ...state,
        externalLinks: state.externalLinks.map((link) =>
          link.id === action.id ? { ...link, ...action.patch } : link,
        ),
      };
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
    case "setWaitReason":
      return { ...state, waitReason: action.waitReason };
    case "setWakeSource":
      return { ...state, wakeSource: action.wakeSource };
  }
}

export interface WorkItemDetailDrawerProps {
  currentActorId?: string;
  item: TeamHubWorkItem;
  onClose: () => void;
  onOpenWorkItem?: (workItemId: string) => void;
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
  onOpenWorkItem,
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
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    matchesCompactDrawerViewport(),
  );
  const [openerElement] = useState<HTMLElement | null>(() =>
    captureDrawerOpener(),
  );
  const drawerRef = useRef<HTMLElement | null>(null);
  const restoredFocusRef = useRef(false);
  const dismissalFocus = useRef<HTMLElement | null>(null);
  const editFormRef = useRef<WorkItemEditFormHandle | null>(null);
  const editing = editingItemId === item.id;
  const archive = useArchiveWorkItem(tenantId, item.id);
  const unarchive = useUnarchiveWorkItem(tenantId, item.id);
  const archivePendingRef = useRef(false);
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
    if (archivePendingRef.current || archivePending) return;
    archivePendingRef.current = true;
    const onSettled = () => {
      archivePendingRef.current = false;
    };
    if (archived) {
      archive.reset();
      unarchive.mutate(item.version, { onSettled });
    } else {
      unarchive.reset();
      archive.mutate(item.version, { onSettled });
    }
  }

  function finishEditing() {
    setEditingItemId(null);
    setCloseBlocked(false);
  }

  function openRelatedWorkItem(targetId: string) {
    if (onOpenWorkItem) {
      onOpenWorkItem(targetId);
      return;
    }
    void navigate({
      pathname: workItemStoryPath(tenantId, targetId),
      search,
    });
  }

  function restoreOpenerFocus() {
    if (restoredFocusRef.current || !matchesCompactDrawerViewport()) return;
    const opener = openerElement;
    if (!opener) return;
    restoredFocusRef.current = true;
    queueMicrotask(() => {
      if (
        opener.isConnected &&
        !opener.hasAttribute("disabled") &&
        opener.getAttribute("aria-disabled") !== "true"
      ) {
        opener.focus();
      }
    });
  }

  const restoreOpenerFocusOnUnmount = useEffectEvent(() => {
    restoreOpenerFocus();
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia(COMPACT_DRAWER_MEDIA_QUERY);
    const syncViewport = () => setIsCompactViewport(mediaQuery.matches);
    syncViewport();
    mediaQuery.addEventListener?.("change", syncViewport);
    return () => mediaQuery.removeEventListener?.("change", syncViewport);
  }, []);

  useEffect(() => {
    if (!isCompactViewport) return;
    if (document.querySelector("dialog[open]")) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    if (drawer.contains(document.activeElement)) return;
    const firstFocusable = getDrawerFocusables(drawer)[0];
    (firstFocusable ?? drawer).focus();
  }, [isCompactViewport, item.id]);

  useEffect(() => () => restoreOpenerFocusOnUnmount(), []);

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
    restoreOpenerFocus();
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

  const handleDrawerKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || isImeComposition(event)) {
      return;
    }
    if (document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      if (editing) {
        event.preventDefault();
        requestDismissal("cancel-edit");
        return;
      }
      event.preventDefault();
      restoreOpenerFocus();
      onClose();
      return;
    }
    if (event.key === "Tab" && matchesCompactDrawerViewport()) {
      const drawer = drawerRef.current;
      if (!drawer) return;
      const focusables = getDrawerFocusables(drawer);
      if (focusables.length === 0) {
        event.preventDefault();
        drawer.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (event.shiftKey) {
        if (
          !active ||
          !drawer.contains(active) ||
          active === first ||
          active === drawer
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || !drawer.contains(active) || active === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", handleDrawerKeyDown);
    return () => window.removeEventListener("keydown", handleDrawerKeyDown);
  }, []);

  const isSimpleMode = useInterfaceMode()?.simple ?? false;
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
  const showWaitingBasisCard =
    !editing && deriveWorkItemWaitingBasis(item).shouldShow;

  return (
    <>
      <aside
        aria-label={t(m.detailTitle)}
        aria-modal={isCompactViewport ? true : undefined}
        className="fixed inset-0 z-40 flex min-h-0 w-full flex-col overflow-hidden bg-app-surface lg:static lg:inset-auto lg:z-auto lg:w-[400px] lg:shrink-0 lg:border-l lg:border-app-border"
        data-compact-overlay={isCompactViewport ? "true" : undefined}
        data-voice-closable
        ref={drawerRef}
        role={isCompactViewport ? "dialog" : undefined}
        tabIndex={isCompactViewport ? -1 : undefined}
      >
        <header className="shrink-0 space-y-1.5 border-b border-app-border/70 px-4 py-3 sm:px-5 lg:border-b-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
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
          {!isSimpleMode ? <TaskTerminalButton item={item} /> : null}
        </header>

        <div className="workspace-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pt-4 pb-6">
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
              onOpenItem={openRelatedWorkItem}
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
              {typeof item.description === "string" &&
              item.description.trim() ? (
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
            <p
              className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
              role="alert"
            >
              {updateFailureMessage(archiveError, t)}
            </p>
          ) : null}

          {!editing ? (
            <>
              <WorkItemLifecycleStrip
                item={item}
                key={item.id}
                onOpenItem={openRelatedWorkItem}
                tenantId={tenantId}
              />
              <WorkItemWaitingBasisCard item={item} tenantId={tenantId} />
            </>
          ) : null}

          <WorkItemSupplementalSections
            item={item}
            onOpenItem={openRelatedWorkItem}
          />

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

            {!showWaitingBasisCard && item.wait_reason ? (
              <>
                <dt className="text-muted-foreground">{t(m.waitReason)}</dt>
                <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                  {item.wait_reason}
                </dd>
              </>
            ) : null}

            {!showWaitingBasisCard && item.wake_source ? (
              <>
                <dt className="text-muted-foreground">{t(m.wakeSource)}</dt>
                <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                  {formatWakeSource(item.wake_source, t)}
                </dd>
              </>
            ) : null}

            {!showWaitingBasisCard &&
            Array.isArray(item.active_automations) &&
            item.active_automations.length > 0 ? (
              <>
                <dt className="text-muted-foreground">
                  {t(m.wakeAutomations)}
                </dt>
                <dd
                  className="flex min-w-0 flex-wrap gap-1.5"
                  data-testid="work-item-drawer-active-automations"
                >
                  {item.active_automations
                    .filter(
                      (auto) => auto != null && typeof auto.id === "string",
                    )
                    .map((auto) => (
                      <Link
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-accent"
                        key={auto.id}
                        to={`/t/${encodeURIComponent(tenantId)}/automations`}
                      >
                        <span
                          aria-hidden="true"
                          className={`size-1.5 shrink-0 rounded-full ${
                            auto.enabled
                              ? "bg-(--app-status-success-text)"
                              : "bg-muted-foreground/50"
                          }`}
                        />
                        <span className="truncate">{auto.name}</span>
                        {!auto.enabled ? (
                          <span className="shrink-0 text-muted-foreground">
                            · {t(m.wakeAutomationPaused)}
                          </span>
                        ) : null}
                      </Link>
                    ))}
                </dd>
              </>
            ) : null}

            {!showWaitingBasisCard && item.snoozed_until ? (
              <>
                <dt className="text-muted-foreground">{t(m.snoozedUntil)}</dt>
                <dd className="tabular-nums text-foreground">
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
                  <ExternalLinkChips
                    className="mt-0"
                    links={item.external_links}
                  />
                </dd>
              </>
            ) : null}

            {item.goal_id ? (
              <>
                <dt className="text-muted-foreground">{t(m.goal)}</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  <Link
                    className="inline-flex max-w-full items-center gap-1 font-medium text-app-link hover:underline"
                    to={`/t/${encodeURIComponent(tenantId)}/goals?goal=${encodeURIComponent(item.goal_id)}`}
                  >
                    <Icon className="shrink-0" icon={Flag01Icon} size={12} />
                    <span className="truncate">
                      {item.goal_title || t(m.openGoal)}
                    </span>
                  </Link>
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
              {item.created_by ? (
                <>
                  <ActorAvatar
                    actorId={item.created_by.id}
                    kind={item.created_by.kind}
                    name={item.created_by.display_name}
                    size="micro"
                  />
                  <span className="truncate">
                    {item.created_by.display_name}
                  </span>
                </>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>

            <dt className="text-muted-foreground">{t(m.created)}</dt>
            <dd className="tabular-nums text-foreground">
              <time dateTime={item.created_at}>
                {formatWorkItemDate(item.created_at, locale)}
              </time>
            </dd>

            <dt className="text-muted-foreground">{t(m.updated)}</dt>
            <dd className="tabular-nums text-foreground">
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

          {item.task_execution ? (
            <TaskBudget key={item.id} taskId={item.id} tenantId={tenantId} />
          ) : null}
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
  onOpenItem,
  onSaveSettled,
  onSaved,
  ref,
  statusBadge,
  tenantId,
}: {
  item: TeamHubWorkItem;
  onCancel: () => void;
  onOpenItem?: (workItemId: string) => void;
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
  const closeGuard = useWorkItemEditCloseGuard({
    onError: (saveError) => dispatch({ saveError, type: "setSaveError" }),
    onSettled: onSaveSettled,
    onTransitioned: (baseline) => {
      dispatch({ baseline, type: "setBaseline" });
      onSaved();
    },
    submittingRef: submitting,
    t,
    transition,
  });
  const {
    baseline,
    description,
    externalLinks,
    priority,
    saveError,
    statusValue,
    title,
    waitReason,
    wakeSource,
  } = draft;

  useEffect(() => {
    titleInputRef.current?.focus();
  }, []);

  const statusLocked = isManagedTaskRunning(baseline);
  const baselineStatus = drawerStatusKey(baseline.state, baseline.resolution);
  const statusOptions = drawerStatusOptions(baseline, t);
  const chosenStatusOption = statusOptions.find(
    (option) => option.value === statusValue,
  );
  const targetState = statusLocked
    ? baseline.state
    : (chosenStatusOption?.state ?? baseline.state);
  const trimmedTitle = title.trim();
  const trimmedDescription = description.trim();
  const trimmedWaitReason = waitReason.trim();
  const trimmedWakeSource = wakeSource.trim();
  const titleTooLong = trimmedTitle.length > WORK_ITEM_TITLE_LIMIT;
  const externalLinkMissingLabel = externalLinks.some(
    (link) => !link.label.trim(),
  );
  const externalLinkInvalidUrl = externalLinks.some(
    (link) => Boolean(link.url.trim()) && !safeExternalHttpUrl(link.url),
  );
  const normalizedLinks = externalLinks.map(normalizeExternalLink);
  const baselineNormalizedLinks = (baseline.external_links ?? []).map(
    normalizeExternalLink,
  );
  const hasExternalLinksChange = !externalLinksEqual(
    normalizedLinks,
    baselineNormalizedLinks,
  );
  const enteringWaiting =
    baseline.state !== "waiting" && targetState === "waiting";
  const stayingWaiting =
    baseline.state === "waiting" && targetState === "waiting";
  const waitReasonChanged = trimmedWaitReason !== (baseline.wait_reason ?? "");
  const wakeSourceChanged = trimmedWakeSource !== (baseline.wake_source ?? "");
  const metadataChanges = {
    ...(trimmedTitle === baseline.title ? {} : { title: trimmedTitle }),
    ...(trimmedDescription === baseline.description
      ? {}
      : { description: trimmedDescription }),
    ...(priority === baseline.priority ? {} : { priority }),
    ...(hasExternalLinksChange ? { externalLinks: normalizedLinks } : {}),
    ...(stayingWaiting && waitReasonChanged
      ? { waitReason: trimmedWaitReason }
      : {}),
    ...(stayingWaiting && wakeSourceChanged
      ? { wakeSource: trimmedWakeSource }
      : {}),
  };
  const hasMetadataChanges = Object.keys(metadataChanges).length > 0;
  const hasStatusChange = !statusLocked && statusValue !== baselineStatus;
  const isDirty =
    hasMetadataChanges ||
    hasStatusChange ||
    (enteringWaiting && (waitReasonChanged || wakeSourceChanged));
  const saving = update.isPending || transition.isPending;
  const canSave =
    trimmedTitle.length > 0 &&
    !titleTooLong &&
    !externalLinkMissingLabel &&
    !externalLinkInvalidUrl &&
    !saving;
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
    closeGuard.setBlock(null);
    dispatch({ item, type: "loadLatest" });
  }

  async function saveChanges(expectedVersion: number) {
    if (!canSave || submitting.current) return;
    if (!hasMetadataChanges && !hasStatusChange) {
      onSaved();
      return;
    }
    submitting.current = true;
    closeGuard.setBlock(null);
    dispatch({ saveError: null, type: "setSaveError" });
    let currentVersion = expectedVersion;
    try {
      if (hasMetadataChanges) {
        const updated = await update.mutateAsync({
          ...metadataChanges,
          expectedVersion: currentVersion,
        });
        currentVersion = updated.version;
        dispatch({ baseline: updated, type: "setBaseline" });
      }
      if (hasStatusChange && chosenStatusOption) {
        const transitioned = await transition.mutateAsync({
          expectedVersion: currentVersion,
          resolution: chosenStatusOption.resolution,
          state: chosenStatusOption.state,
          ...(enteringWaiting && trimmedWaitReason
            ? { waitReason: trimmedWaitReason }
            : {}),
          ...(enteringWaiting && trimmedWakeSource
            ? { wakeSource: trimmedWakeSource }
            : {}),
        });
        dispatch({ baseline: transitioned, type: "setBaseline" });
      }
      onSaved();
    } catch (cause) {
      if (
        hasStatusChange &&
        chosenStatusOption?.state === "resolved" &&
        isWorkItemCloseGuardError(cause)
      ) {
        closeGuard.setBlock({
          error: cause,
          expectedVersion: currentVersion,
          resolution: chosenStatusOption.resolution,
        });
        return;
      }
      dispatch({
        saveError: updateFailureMessage(cause, t),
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
    <div className="space-y-3 rounded-xl border border-app-border bg-card p-3.5">
      <form className="space-y-3" onSubmit={handleSubmit}>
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
            onKeyDown={(event) => {
              if (event.key === "Enter" && isImeComposition(event)) {
                event.preventDefault();
              }
            }}
            placeholder={t(m.titlePlaceholder)}
            ref={titleInputRef}
            value={title}
          />
        </label>
        {titleTooLong ? (
          <p className="text-xs text-(--app-status-danger-text)" role="alert">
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
            {statusLocked ? (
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
                onValueChange={(value) => {
                  closeGuard.setBlock(null);
                  dispatch({ statusValue: value, type: "setStatusValue" });
                }}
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

        {targetState === "waiting" ? (
          <div className="space-y-2.5 rounded-lg border border-app-border bg-app-surface-soft/50 p-2.5">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t(m.waitReason)}
              </span>
              <input
                aria-label={t(m.waitReason)}
                className="ui-field-control w-full"
                disabled={saving}
                onChange={(event) =>
                  dispatch({
                    type: "setWaitReason",
                    waitReason: event.target.value,
                  })
                }
                placeholder={t(vm.waitReasonPlaceholder)}
                value={waitReason}
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t(m.wakeSource)}
              </span>
              <input
                aria-label={t(m.wakeSource)}
                className="ui-field-control w-full"
                disabled={saving}
                onChange={(event) =>
                  dispatch({
                    type: "setWakeSource",
                    wakeSource: event.target.value,
                  })
                }
                placeholder={t(vm.wakeSourcePlaceholder)}
                value={wakeSource}
              />
            </label>
          </div>
        ) : null}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t(m.externalLinks)}
            </span>
            <Button
              disabled={saving}
              onClick={() => dispatch({ type: "addExternalLink" })}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={PlusSignIcon} size={12} />
              <span>{t(vm.addExternalLink)}</span>
            </Button>
          </div>
          {externalLinks.length > 0 ? (
            <ul className="space-y-2">
              {externalLinks.map((link) => {
                const urlInvalid =
                  Boolean(link.url.trim()) && !safeExternalHttpUrl(link.url);
                return (
                  <li
                    className="space-y-2 rounded-lg border border-app-border bg-app-surface-soft/40 p-2.5"
                    key={link.id}
                  >
                    <div className="flex items-center gap-2">
                      <Select
                        aria-label={t(vm.externalLinkKind)}
                        className="w-28 shrink-0"
                        disabled={saving}
                        onValueChange={(value) =>
                          dispatch({
                            id: link.id,
                            patch: {
                              kind: value as TeamHubWorkItemExternalLinkKind,
                            },
                            type: "updateExternalLink",
                          })
                        }
                        value={link.kind}
                      >
                        {WORK_ITEM_EXTERNAL_LINK_KINDS.map((kind) => (
                          <SelectItem key={kind} value={kind}>
                            {externalLinkKindLabel(kind, t)}
                          </SelectItem>
                        ))}
                      </Select>
                      <input
                        aria-invalid={!link.label.trim() || undefined}
                        aria-label={t(vm.externalLinkLabel)}
                        className={`ui-field-control min-w-0 flex-1 ${!link.label.trim() ? "!border-app-danger" : ""}`}
                        disabled={saving}
                        onChange={(event) =>
                          dispatch({
                            id: link.id,
                            patch: { label: event.target.value },
                            type: "updateExternalLink",
                          })
                        }
                        placeholder={t(vm.externalLinkLabelPlaceholder)}
                        value={link.label}
                      />
                      <Button
                        aria-label={t(vm.removeExternalLink)}
                        data-voice-risk="never"
                        disabled={saving}
                        onClick={() =>
                          dispatch({ id: link.id, type: "removeExternalLink" })
                        }
                        size="compactIcon"
                        title={t(vm.removeExternalLink)}
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={Delete02Icon} size={14} />
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        aria-invalid={urlInvalid || undefined}
                        aria-label={t(vm.externalLinkUrl)}
                        className={`ui-field-control w-full ${urlInvalid ? "!border-app-danger" : ""}`}
                        disabled={saving}
                        onChange={(event) =>
                          dispatch({
                            id: link.id,
                            patch: { url: event.target.value },
                            type: "updateExternalLink",
                          })
                        }
                        placeholder={t(vm.externalLinkUrlPlaceholder)}
                        value={link.url}
                      />
                      <input
                        aria-label={t(vm.externalLinkRef)}
                        className="ui-field-control w-full"
                        disabled={saving}
                        onChange={(event) =>
                          dispatch({
                            id: link.id,
                            patch: { ref: event.target.value },
                            type: "updateExternalLink",
                          })
                        }
                        placeholder={t(vm.externalLinkRefPlaceholder)}
                        value={link.ref}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t(vm.noExternalLinks)}
            </p>
          )}
          {externalLinkMissingLabel ? (
            <p className="text-xs text-(--app-status-danger-text)" role="alert">
              {t(vm.externalLinkLabelRequired)}
            </p>
          ) : null}
          {externalLinkInvalidUrl ? (
            <p className="text-xs text-(--app-status-danger-text)" role="alert">
              {t(vm.externalLinkUrlInvalid)}
            </p>
          ) : null}
        </div>

        {saveError ? (
          <p
            className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
            role="alert"
          >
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
      {closeGuard.block ? (
        <AgentTaskCloseGuardBanner
          error={closeGuard.block.error}
          isSubmitting={transition.isPending}
          onDismiss={() => closeGuard.setBlock(null)}
          onForceClose={(reason) => void closeGuard.forceClose(reason)}
          onOpenItem={onOpenItem}
        />
      ) : null}
    </div>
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
      className="shrink-0 space-y-2 border-t border-app-border bg-app-surface px-5 py-3"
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
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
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
    default:
      return String(resolution);
  }
}

function formatExecutionStatus(
  status: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
  reasonCode: string | undefined,
  t: Translate,
) {
  switch (status) {
    case "running":
      return t(
        reasonCode === "budget_exhausted"
          ? budgetMessages.paused
          : m.executionRunning,
      );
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
    default:
      return String(status);
  }
}
