import {
  ArrowRight01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  CheckListIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  CpuIcon,
  GitBranchIcon,
  SentIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type {
  HerdrCoreConversationAgentV2,
  HerdrCoreConversationItem,
  HerdrCoreConversationPendingSubagent,
  HerdrCoreConversationQueuedMessage,
  HerdrCoreConversationSettings,
  HerdrCoreConversationTodo,
} from "../types";
import {
  ConversationV2Timeline,
  type LightboxImageState,
} from "./conversation-v2-items";
import {
  CONVERSATION_V2_PAGE_LIMIT,
  formatContextTokensCompact,
  mergeConversationItemsPrepend,
} from "./conversation-v2-state";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";

function isTodoCompleted(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "completed" || s === "done";
}

function isTodoInProgress(status: string): boolean {
  const s = status.trim().toLowerCase();
  return s === "in_progress" || s === "running" || s === "active";
}

export interface TodosProgressCapsuleProps {
  readonly todos: readonly HerdrCoreConversationTodo[];
}

/**
 * Compact collapsible plan / checklist capsule rendered above the composer.
 * Read-only toggle omits `data-voice-risk`.
 */
export const TodosProgressCapsule = memo(function TodosProgressCapsule({
  todos,
}: TodosProgressCapsuleProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  const summary = useMemo(() => {
    let done = 0;
    let activeStep: HerdrCoreConversationTodo | undefined;
    for (const item of todos) {
      if (isTodoCompleted(item.status)) {
        done += 1;
      } else if (!activeStep && isTodoInProgress(item.status)) {
        activeStep = item;
      }
    }
    const activeLabel = activeStep
      ? activeStep.active_form?.trim() || activeStep.content
      : undefined;
    return { done, total: todos.length, activeLabel };
  }, [todos]);

  if (todos.length === 0) return null;

  return (
    <div
      className="shrink-0 rounded-xl border border-border bg-card text-xs"
      data-testid="herdr-v2-todos-capsule"
    >
      <button
        aria-expanded={expanded}
        aria-label={t(ux.convV2TodosToggleAria, {
          done: summary.done,
          total: summary.total,
        })}
        className="flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="herdr-v2-todos-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        type="button"
      >
        <Icon
          className="shrink-0 text-muted-foreground"
          icon={CheckListIcon}
          size={13}
        />
        <span className="shrink-0 font-medium text-foreground">
          {t(ux.convV2TodosTitle)}
        </span>
        <span
          className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground tabular-nums"
          data-testid="herdr-v2-todos-progress"
        >
          {t(ux.convV2TodosProgress, {
            done: summary.done,
            total: summary.total,
          })}
        </span>
        {summary.activeLabel ? (
          <span
            className="min-w-0 flex-1 truncate text-muted-foreground"
            data-testid="herdr-v2-todos-active-step"
          >
            {summary.activeLabel}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-90",
          )}
          icon={ArrowRight01Icon}
          size={12}
        />
      </button>

      {expanded ? (
        <ul
          className="workspace-scrollbar flex max-h-40 flex-col gap-1 overflow-auto border-t border-border px-3 py-2"
          data-testid="herdr-v2-todos-list"
        >
          {todos.map((item, idx) => {
            const done = isTodoCompleted(item.status);
            const active = isTodoInProgress(item.status);
            const label =
              active && item.active_form?.trim()
                ? item.active_form.trim()
                : item.content;
            return (
              <li
                className="flex items-start gap-2 text-xs leading-snug"
                key={`${idx}-${item.content.slice(0, 32)}`}
              >
                <Icon
                  className={cn(
                    "mt-0.5 shrink-0",
                    done
                      ? "text-[var(--app-status-success-text)]"
                      : active
                        ? "text-[var(--app-status-warning-text)]"
                        : "text-muted-foreground",
                  )}
                  icon={done ? CheckmarkCircle02Icon : Clock01Icon}
                  size={12}
                />
                <span
                  className={cn(
                    "min-w-0 flex-1 break-words",
                    done
                      ? "text-muted-foreground line-through"
                      : "text-foreground",
                  )}
                >
                  {label}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
});

export interface SubagentsCapsuleProps {
  readonly subagents: readonly HerdrCoreConversationPendingSubagent[];
  readonly simple: boolean;
  readonly activeToolId: string | null;
  readonly onSelectSubagent: (toolId: string, role?: string) => void;
}

/**
 * Compact strip of active / completed background subagent pills with static
 * status icons (never pulsing dots). Read-only inspection pills omit
 * `data-voice-risk`.
 */
export const SubagentsCapsule = memo(function SubagentsCapsule({
  subagents,
  simple,
  activeToolId,
  onSelectSubagent,
}: SubagentsCapsuleProps) {
  const t = useT();
  if (subagents.length === 0) return null;

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs"
      data-testid="herdr-v2-subagents-capsule"
    >
      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted-foreground">
        <Icon icon={UserGroupIcon} size={12} />
        <span>
          {t(
            simple
              ? ux.convV2SubagentsTitleSimple
              : ux.convV2SubagentsTitleExpert,
          )}
        </span>
      </span>
      {subagents.map((sub) => {
        const label =
          sub.role?.trim() ||
          t(
            simple
              ? ux.convV2SubagentDefaultRoleSimple
              : ux.convV2SubagentDefaultRoleExpert,
          );
        const isSelected = activeToolId === sub.tool_id;
        return (
          <button
            aria-pressed={isSelected}
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              isSelected
                ? "border-foreground/50 bg-muted text-foreground"
                : "border-border bg-muted/40 text-foreground hover:bg-muted",
            )}
            data-testid={`herdr-v2-subagent-pill-${sub.tool_id}`}
            key={sub.tool_id}
            onClick={() => onSelectSubagent(sub.tool_id, label)}
            type="button"
          >
            <Icon
              className={cn(
                "shrink-0",
                sub.running
                  ? "text-[var(--app-status-warning-text)]"
                  : "text-[var(--app-status-success-text)]",
              )}
              icon={sub.running ? Clock01Icon : CheckmarkCircle02Icon}
              size={11}
            />
            <span className="truncate">{label}</span>
            <span className="shrink-0 text-[10px] text-muted-foreground">
              {t(
                sub.running ? ux.convV2SubagentRunning : ux.convV2SubagentDone,
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
});

export interface SubagentDrillDownDrawerProps {
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly createdMs: number;
  readonly toolId: string;
  readonly roleLabel?: string;
  readonly simple: boolean;
  readonly lightboxOpen: boolean;
  readonly onOpenLightbox: (payload: LightboxImageState) => void;
  readonly onClose: () => void;
}

/**
 * Lightweight inline drill-down drawer for a child subagent transcript with
 * byte-offset upward pagination, `requestEpochRef` isolation, and Escape
 * closing ONLY this drawer (never dismissing the outer terminal dialog).
 */
export function SubagentDrillDownDrawer({
  client,
  address,
  createdMs,
  toolId,
  roleLabel,
  simple,
  lightboxOpen,
  onOpenLightbox,
  onClose,
}: SubagentDrillDownDrawerProps) {
  const t = useT();
  const [items, setItems] = useState<readonly HerdrCoreConversationItem[]>([]);
  const [agent, setAgent] = useState<HerdrCoreConversationAgentV2 | undefined>(
    undefined,
  );
  const [start, setStart] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const epochRef = useRef(0);
  const startRef = useRef(0);
  const itemsRef = useRef<readonly HerdrCoreConversationItem[]>([]);
  const loadingEarlierLockRef = useRef(false);
  const sessionRef = useRef<string | undefined>(undefined);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollRestoreRef = useRef<{
    readonly prevHeight: number;
    readonly prevTop: number;
  } | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, [toolId]);

  // Guarded Escape: closes ONLY this drawer when no inner image lightbox,
  // IME composition, open popover/menu, or sibling split pane owns Escape.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape" || lightboxOpen) return;

      const asideEl = asideRef.current;
      const activeEl = document.activeElement;

      // Do not steal Escape from an open external menu/popover/listbox.
      const openOverlay = document.querySelector(
        '[role="menu"], [role="listbox"]',
      );
      if (openOverlay && (!asideEl || !asideEl.contains(openOverlay))) {
        return;
      }

      if (
        activeEl &&
        activeEl !== document.body &&
        activeEl !== document.documentElement
      ) {
        const ownerLightView = asideEl?.closest(
          '[data-testid="herdr-light-view"]',
        );
        const insideDrawer = Boolean(asideEl?.contains(activeEl));
        const insideOwnerView = Boolean(ownerLightView?.contains(activeEl));
        if (!insideDrawer && !insideOwnerView) {
          return;
        }
        if (
          !insideDrawer &&
          (activeEl instanceof HTMLInputElement ||
            activeEl instanceof HTMLTextAreaElement ||
            (activeEl instanceof HTMLElement && activeEl.isContentEditable))
        ) {
          return;
        }
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [lightboxOpen, onClose]);

  useEffect(() => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    loadingEarlierLockRef.current = false;
    earlierAbortRef.current?.abort();
    earlierAbortRef.current = null;
    startRef.current = 0;
    itemsRef.current = [];

    sessionRef.current = undefined;
    setLoadingEarlier(false);
    setItems([]);
    setAgent(undefined);
    setStart(0);
    setHasMore(false);
    setError(null);

    if (typeof client.getSubagentConversation !== "function") {
      setLoading(false);
      setError(t(ux.convV2SubagentDrawerLoadError));
      return;
    }

    setLoading(true);
    const controller = new AbortController();

    void client
      .getSubagentConversation(
        {
          address,
          tool_id: toolId,
          limit: CONVERSATION_V2_PAGE_LIMIT,
        },
        controller.signal,
      )
      .then((page) => {
        if (epochRef.current !== epoch || controller.signal.aborted) return;
        sessionRef.current = page.session_id;
        startRef.current = page.start;
        itemsRef.current = page.items ?? [];
        setAgent(page.agent);
        setStart(page.start);
        setHasMore(page.has_more);
        setItems(page.items ?? []);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (
          epochRef.current !== epoch ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        setLoading(false);
        setError(t(ux.convV2SubagentDrawerLoadError));
      });

    return () => {
      epochRef.current += 1;
      controller.abort();
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      loadingEarlierLockRef.current = false;
    };
  }, [
    address,
    client,
    client.computerId,
    client.transportMode,
    createdMs,
    t,
    toolId,
  ]);

  useLayoutEffect(() => {
    const restore = pendingScrollRestoreRef.current;
    const el = scrollContainerRef.current;
    if (!restore || !el) return;
    pendingScrollRestoreRef.current = null;
    const delta = el.scrollHeight - restore.prevHeight;
    if (delta > 0) {
      el.scrollTop = restore.prevTop + delta;
    }
  }, [items]);

  const handleLoadEarlier = useCallback(async () => {
    if (
      loadingEarlierLockRef.current ||
      !hasMore ||
      typeof client.getSubagentConversation !== "function"
    ) {
      return;
    }
    const epoch = epochRef.current;
    const prevStart = startRef.current;
    loadingEarlierLockRef.current = true;
    earlierAbortRef.current?.abort();
    const controller = new AbortController();
    earlierAbortRef.current = controller;
    setLoadingEarlier(true);

    try {
      const page = await client.getSubagentConversation(
        {
          address,
          tool_id: toolId,
          before: prevStart,
          limit: CONVERSATION_V2_PAGE_LIMIT,
        },
        controller.signal,
      );
      if (epochRef.current !== epoch || controller.signal.aborted) return;
      if (
        sessionRef.current &&
        page.session_id &&
        sessionRef.current !== page.session_id
      ) {
        setHasMore(false);
        return;
      }
      const merged = mergeConversationItemsPrepend(
        page.items ?? [],
        itemsRef.current,
      );
      if (merged.addedCount > 0) {
        const el = scrollContainerRef.current;
        if (el) {
          pendingScrollRestoreRef.current = {
            prevHeight: el.scrollHeight,
            prevTop: el.scrollTop,
          };
        }
      }
      const nextStart = Math.min(prevStart, page.start);
      startRef.current = nextStart;
      itemsRef.current = merged.items;
      setStart(nextStart);
      setHasMore(
        page.has_more && (page.start < prevStart || merged.addedCount > 0),
      );
      setItems(merged.items);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
      // Preserve current items on transient pagination error.
    } finally {
      if (earlierAbortRef.current === controller) {
        earlierAbortRef.current = null;
      }
      if (epochRef.current === epoch) {
        loadingEarlierLockRef.current = false;
        setLoadingEarlier(false);
      }
    }
  }, [address, client, hasMore, toolId]);

  const title =
    roleLabel?.trim() ||
    t(
      simple
        ? ux.convV2SubagentDefaultRoleSimple
        : ux.convV2SubagentDefaultRoleExpert,
    );

  return (
    <aside
      aria-label={title}
      className="absolute inset-0 z-20 flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-md"
      data-start-offset={start}
      data-testid="herdr-subagent-drawer"
      ref={asideRef}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={UserGroupIcon}
            size={14}
          />
          <span className="truncate font-medium text-foreground">{title}</span>
          {!simple ? (
            <span
              className="truncate font-mono text-[10px] text-muted-foreground"
              data-testid="herdr-subagent-drawer-tool-id"
            >
              {toolId}
            </span>
          ) : null}
        </div>
        <button
          aria-label={t(ux.convV2SubagentDrawerClose)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="herdr-subagent-drawer-close"
          data-voice-close=""
          onClick={onClose}
          ref={closeButtonRef}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      <div
        className="workspace-scrollbar min-h-0 flex-1 overflow-auto p-3"
        data-testid="herdr-subagent-drawer-body"
        ref={scrollContainerRef}
      >
        {loading ? (
          <div className="flex h-full min-h-24 items-center justify-center gap-2 text-xs text-muted-foreground">
            <Spinner size={13} />
          </div>
        ) : error ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            {error}
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {hasMore ? (
              <div className="flex justify-center">
                <button
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  data-testid="herdr-subagent-load-earlier"
                  disabled={loadingEarlier}
                  onClick={() => void handleLoadEarlier()}
                  type="button"
                >
                  <Icon icon={ArrowUp01Icon} size={12} />
                  <span>
                    {loadingEarlier
                      ? t(ux.convV2LoadingEarlier)
                      : t(ux.convV2LoadEarlier)}
                  </span>
                </button>
              </div>
            ) : null}
            {items.length > 0 ? (
              <ConversationV2Timeline
                agent={agent}
                client={client}
                items={items}
                onOpenLightbox={onOpenLightbox}
                simple={simple}
              />
            ) : (
              <p className="py-6 text-center text-xs text-muted-foreground">
                {t(ux.convV2SubagentDrawerEmpty)}
              </p>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

export interface QueuedMessagesStripProps {
  readonly queued: readonly HerdrCoreConversationQueuedMessage[];
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly simple: boolean;
  readonly canWrite: boolean;
  readonly isLive: boolean;
  readonly client: HerdrCoreClient;
  readonly address: string;
  readonly onSentNow?: () => void;
  readonly onError?: (message: string) => void;
}

/**
 * Compact strip displaying queued messages behind an active turn.
 * For Claude Code in writable takeover mode, exposes a double-click-guarded
 * "Send now" control (`data-voice-risk="never"`) dispatching `["ctrl+x", "ctrl+s"]`.
 */
export const QueuedMessagesStrip = memo(function QueuedMessagesStrip({
  queued,
  agent,
  simple,
  canWrite,
  isLive,
  client,
  address,
  onSentNow,
  onError,
}: QueuedMessagesStripProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const busyRef = useRef(false);

  if (queued.length === 0) return null;

  const isClaude = agent === "claude";
  const canSendNow = isClaude && canWrite && isLive;

  async function handleSendNow() {
    if (!canSendNow || busyRef.current) return;
    busyRef.current = true;
    setSending(true);
    try {
      await client.sendKeys({
        address,
        keys: ["ctrl+x", "ctrl+s"],
      });
      onSentNow?.();
    } catch (error) {
      onError?.(
        simple
          ? t(ux.convV2QueuedSendNowErrorSimple)
          : error instanceof Error
            ? error.message
            : String(error),
      );
    } finally {
      busyRef.current = false;
      setSending(false);
    }
  }

  return (
    <div
      className="shrink-0 rounded-xl border border-border bg-card text-xs"
      data-testid="herdr-v2-queued-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <button
          aria-expanded={expanded}
          aria-label={t(ux.convV2QueuedToggleAria, { count: queued.length })}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="herdr-v2-queued-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          type="button"
        >
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Clock01Icon}
            size={13}
          />
          <span className="tabular-nums">
            {t(ux.convV2QueuedStripCount, { count: queued.length })}
          </span>
          <Icon
            className={cn(
              "shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
            icon={ArrowRight01Icon}
            size={12}
          />
        </button>

        {canSendNow ? (
          <Button
            data-testid="herdr-v2-queued-send-now"
            data-voice-risk="never"
            disabled={sending}
            loading={sending}
            onClick={() => void handleSendNow()}
            size="compact"
            tone="primary"
            type="button"
          >
            <Icon icon={SentIcon} size={12} />
            <span>
              {sending
                ? t(ux.convV2QueuedSendingNow)
                : t(ux.convV2QueuedSendNow)}
            </span>
          </Button>
        ) : isClaude && isLive && !canWrite ? (
          <span
            className="text-[11px] text-muted-foreground"
            data-testid="herdr-v2-queued-readonly-hint"
          >
            {t(ux.convV2QueuedReadOnlyHint)}
          </span>
        ) : null}
      </div>

      {expanded ? (
        <ul
          className="workspace-scrollbar flex max-h-32 flex-col gap-1 overflow-auto border-t border-border px-3 py-2 text-muted-foreground"
          data-testid="herdr-v2-queued-list"
        >
          {queued.map((msg) => (
            <li
              className="truncate whitespace-pre-wrap break-words text-foreground"
              key={msg.id}
            >
              {msg.text}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
});

export interface ConversationContextPillProps {
  readonly settings?: HerdrCoreConversationSettings;
  readonly simple: boolean;
  readonly hideModel?: boolean;
  readonly hidePermission?: boolean;
}

/**
 * Compact metadata pill displaying model and context usage (`tabular-nums`).
 * Everyday Mode (`simple === true`) shows ONLY approachable model + context
 * usage with zero developer jargon; Engineering Mode adds effort, git branch,
 * and permission mode.
 */
export const ConversationContextPill = memo(function ConversationContextPill({
  settings,
  simple,
  hideModel = false,
  hidePermission = false,
}: ConversationContextPillProps) {
  const t = useT();
  if (!settings) return null;

  const model = hideModel ? "" : settings.model?.trim() || "";
  const hasTokens =
    typeof settings.context_tokens === "number" &&
    Number.isFinite(settings.context_tokens) &&
    settings.context_tokens > 0;
  const formattedTokens = hasTokens
    ? formatContextTokensCompact(settings.context_tokens!)
    : "";

  const effort = !simple ? settings.effort?.trim() || "" : "";
  const gitBranch = !simple ? settings.git_branch?.trim() || "" : "";
  const permissionMode =
    !simple && !hidePermission ? settings.permission_mode?.trim() || "" : "";

  if (!model && !formattedTokens && !effort && !gitBranch && !permissionMode) {
    return null;
  }

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"
      data-testid="herdr-v2-context-pill"
    >
      {model ? (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 font-medium text-foreground"
          data-testid="herdr-v2-context-model"
        >
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={CpuIcon}
            size={11}
          />
          <span className="max-w-36 truncate">{model}</span>
        </span>
      ) : null}

      {formattedTokens ? (
        <span
          className="inline-flex items-center rounded-md border border-border bg-card px-1.5 py-0.5 font-mono tabular-nums text-muted-foreground"
          data-testid="herdr-v2-context-tokens"
        >
          {t(
            simple ? ux.convV2ContextUsageSimple : ux.convV2ContextUsageExpert,
            { tokens: formattedTokens },
          )}
        </span>
      ) : null}

      {effort ? (
        <span
          className="inline-flex items-center rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-muted-foreground"
          data-testid="herdr-v2-context-effort"
        >
          {t(ux.convV2EffortLabel, { effort })}
        </span>
      ) : null}

      {gitBranch ? (
        <span
          className="inline-flex max-w-32 items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-muted-foreground"
          data-testid="herdr-v2-context-branch"
        >
          <Icon className="shrink-0" icon={GitBranchIcon} size={10} />
          <span className="truncate">{gitBranch}</span>
        </span>
      ) : null}

      {permissionMode ? (
        <span
          className="inline-flex items-center rounded-md border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-muted-foreground"
          data-testid="herdr-v2-context-permission"
        >
          {permissionMode}
        </span>
      ) : null}
    </div>
  );
});
