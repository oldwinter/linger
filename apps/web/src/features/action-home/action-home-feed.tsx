import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  BellOffIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  Settings02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useId, useState, useSyncExternalStore } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { SourceJumpLink } from "@/features/rooms/source-jump-link";
import { workItemsMessages } from "@/features/work-items/work-items.messages";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { cn } from "@/lib/cn";

import { actionHomeMessages as m } from "./action-home.messages";
import { ActionHomeCard } from "./action-home-card";
import type { ActionHomeController } from "./action-home-queries";
import type { ActionHomeVariant } from "./types";

const NARROW_VIEWPORT_QUERY = "(max-width: 639.98px)";

function readIsNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia(NARROW_VIEWPORT_QUERY).matches
  ) {
    return true;
  }
  return (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth < 640
  );
}

function subscribeNarrowViewport(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const mediaQuery =
    typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_VIEWPORT_QUERY)
      : undefined;
  mediaQuery?.addEventListener?.("change", onChange);
  window.addEventListener("resize", onChange);
  return () => {
    mediaQuery?.removeEventListener?.("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

function useIsNarrowViewport(): boolean {
  return useSyncExternalStore(
    subscribeNarrowViewport,
    readIsNarrowViewport,
    () => false,
  );
}

const DEFAULT_VISIBLE_LIMIT: Record<ActionHomeVariant, number> = {
  briefing: 4,
  "chat-strip": 2,
  home: 4,
  "live-center": 3,
};

const ACTION_HOME_RECEIPT_DANGER = [
  "border-(--app-status-danger-border)",
  "bg-(--app-status-danger-surface)",
  "text-(--app-status-danger-text)",
].join(" ");

const ACTION_HOME_EXPAND_BTN = [
  "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium",
  "text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
].join(" ");

export interface ActionHomeFeedProps {
  readonly className?: string;
  readonly controller: ActionHomeController;
  readonly onNavigate?: () => void;
  readonly tenantId: string;
  readonly variant: ActionHomeVariant;
}

export function ActionHomeFeed({
  className,
  controller,
  onNavigate,
  tenantId,
  variant,
}: ActionHomeFeedProps) {
  const t = useT();
  const headingId = useId();
  const inRouter = useInRouterContext();
  const [expanded, setExpanded] = useState(false);
  const [stripCollapsedPreference, setStripCollapsed] = useState<boolean>();
  const isNarrowViewport = useIsNarrowViewport();
  const collapseOnNarrowScreen = variant === "chat-strip" && isNarrowViewport;

  const isCompact = variant === "live-center" || variant === "chat-strip";
  const visibleLimit = DEFAULT_VISIBLE_LIMIT[variant];
  const totalItems = controller.items.length;
  // Conversation surfaces reserve the first view for decisions and alerts,
  // falling back to all items when only non-urgent items exist so a non-zero
  // badge never sits above an empty card grid.
  const urgent =
    variant === "home" || variant === "chat-strip"
      ? controller.items.filter(
          (item) =>
            item.source === "needs_you" ||
            item.source === "connector_alert" ||
            item.priority === "high" ||
            item.priority === "urgent",
        )
      : controller.items;
  const stripCollapsed =
    stripCollapsedPreference ?? (collapseOnNarrowScreen && !controller.error);
  const previewSource = urgent.length > 0 ? urgent : controller.items;
  const preview = previewSource.slice(0, visibleLimit);
  const visibleItems = expanded ? controller.items : preview;
  const hiddenCount = Math.max(0, totalItems - visibleItems.length);
  const mutedCount = controller.mutedRules.length;
  const settingsMutesPath = `/t/${encodeURIComponent(tenantId)}/settings/general#action-home-mutes`;

  // In live-center, active chat-strip, or simple home desk, stay quiet when
  // loading with zero items or when empty and no receipt/error is active so we
  // never add noise, contradict active Live Center attention items, or stack
  // duplicate empty states.
  if (
    (variant === "live-center" ||
      variant === "chat-strip" ||
      variant === "home") &&
    totalItems === 0 &&
    !controller.receipt &&
    !controller.error
  ) {
    if (
      variant === "live-center" &&
      !controller.isLoading &&
      mutedCount > 0 &&
      inRouter
    ) {
      return (
        <div
          className={cn("flex items-center justify-end", className)}
          data-action-home-state="muted"
          data-action-home-variant={variant}
        >
          <Link
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="action-home-manage-mutes"
            onClick={onNavigate}
            title={t(m.calmMutedHint, { count: mutedCount })}
            to={settingsMutesPath}
          >
            <Icon icon={BellOffIcon} size={11} />
            <span>{t(m.calmMutedHint, { count: mutedCount })}</span>
          </Link>
        </div>
      );
    }
    return null;
  }

  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        "flex min-w-0 flex-col gap-2.5",
        variant === "chat-strip"
          ? "max-h-[38dvh] shrink-0 overflow-hidden border-b border-border/75 bg-app-surface/75 px-4 py-2.5 sm:max-h-[42dvh]"
          : variant === "live-center"
            ? "rounded-xl border border-border/80 bg-app-surface-soft/40 p-2.5"
            : "w-full rounded-2xl border border-border/80 bg-app-surface-soft/45 p-3.5 sm:p-4",
        className,
      )}
      data-action-home-state={
        totalItems > 0
          ? "active"
          : variant === "live-center"
            ? controller.error
              ? "error"
              : "receipt"
            : "calm"
      }
      data-action-home-variant={variant}
      data-testid="action-home-section"
    >
      {/* Header hairline */}
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2
            className={cn(
              "truncate font-semibold tracking-tight text-foreground",
              isCompact ? "text-xs" : "text-[13px]",
            )}
            id={headingId}
          >
            {t(m.sectionTitle)}
          </h2>
          {totalItems > 0 ? (
            <>
              <span
                aria-hidden="true"
                className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full border border-border bg-card px-1.5 text-[11px] font-medium tabular-nums text-foreground"
                data-testid="action-home-count"
              >
                {totalItems}
              </span>
              <span className="sr-only">
                {t(workItemsMessages.itemCount, { count: totalItems })}
              </span>
            </>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {mutedCount > 0 && inRouter ? (
            <Link
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="action-home-manage-mutes"
              onClick={onNavigate}
              title={t(m.calmMutedHint, { count: mutedCount })}
              to={settingsMutesPath}
            >
              <Icon icon={Settings02Icon} size={12} />
              <span className="hidden sm:inline">
                {t(m.calmMutedHint, { count: mutedCount })}
              </span>
              <span className="tabular-nums sm:hidden">{mutedCount}</span>
            </Link>
          ) : null}

          <button
            aria-label={t(m.refreshLabel)}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
            data-testid="action-home-refresh"
            disabled={controller.isRefreshing}
            onClick={() => void controller.refresh()}
            title={t(m.refreshLabel)}
            type="button"
          >
            <Icon
              className={cn(
                controller.isRefreshing &&
                  "animate-spin motion-reduce:animate-none",
              )}
              icon={RefreshIcon}
              size={13}
            />
          </button>

          {variant === "chat-strip" ? (
            <button
              aria-expanded={!stripCollapsed}
              aria-label={t(stripCollapsed ? m.expandStrip : m.collapseStrip)}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="action-home-strip-toggle"
              onClick={() => setStripCollapsed(!stripCollapsed)}
              type="button"
            >
              <Icon
                icon={stripCollapsed ? ArrowDown01Icon : ArrowUp01Icon}
                size={14}
              />
            </button>
          ) : null}
        </div>
      </div>

      {/* Inline micro-feedback receipt with 1-click Undo */}
      {controller.receipt ? (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs",
            variant === "chat-strip" && "min-h-0 overflow-y-auto",
            controller.receipt.tone === "danger"
              ? ACTION_HOME_RECEIPT_DANGER
              : "border-border bg-card text-foreground",
          )}
          data-testid="action-home-receipt"
          role={controller.receipt.tone === "danger" ? "alert" : "status"}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {controller.receipt.tone === "success" ? (
              <Icon
                className="shrink-0 text-app-success"
                icon={Tick02Icon}
                size={13}
              />
            ) : null}
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {controller.receipt.message}
            </span>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {controller.receipt.undo ? (
              <Button
                data-testid="action-home-undo"
                disabled={controller.undoing}
                loading={controller.undoing}
                onClick={() => void controller.runUndo()}
                size="compact"
                tone="secondary"
              >
                {controller.receipt.undo.label}
              </Button>
            ) : null}
            {controller.receipt.detailLink && inRouter ? (
              <SourceJumpLink
                className="inline-flex h-7 items-center rounded-md border border-border bg-app-surface-soft px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
                data-testid="action-home-receipt-link"
                onNavigate={onNavigate}
                to={controller.receipt.detailLink.to}
              >
                {controller.receipt.detailLink.label}
              </SourceJumpLink>
            ) : null}
            <button
              aria-label={t(a11y.dismissReceipt)}
              className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close=""
              onClick={controller.dismissReceipt}
              title={t(a11y.dismissReceipt)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        </div>
      ) : null}

      {stripCollapsed ? null : controller.error && totalItems === 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-xs text-muted-foreground"
          role="alert"
        >
          <span>{t(m.loadError)}</span>
          <Button
            onClick={() => void controller.refresh()}
            size="compact"
            tone="secondary"
          >
            {t(m.retry)}
          </Button>
        </div>
      ) : controller.isLoading && totalItems === 0 ? (
        <div
          aria-busy="true"
          aria-label={t(m.loadingLabel)}
          className={cn(
            "grid gap-2",
            variant === "home" || variant === "briefing"
              ? "grid-cols-1 sm:grid-cols-2"
              : "grid-cols-1",
          )}
          role="status"
        >
          <Skeleton className="h-24 w-full rounded-xl" />
          {variant === "home" || variant === "briefing" ? (
            <Skeleton className="h-24 w-full rounded-xl" />
          ) : null}
        </div>
      ) : totalItems === 0 ? (
        variant === "live-center" ? null : (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/85 px-3.5 py-3"
            data-testid="action-home-calm-empty"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/75 bg-app-surface-soft text-app-success">
                <Icon icon={CheckmarkCircle02Icon} size={15} />
              </span>
              <div className="min-w-0">
                <p className="text-[13px] leading-snug font-medium text-foreground">
                  {t(m.calmTitle)}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(m.calmDescription)}
                </p>
              </div>
            </div>
            {mutedCount > 0 && inRouter ? (
              <Link
                className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                onClick={onNavigate}
                to={settingsMutesPath}
              >
                <Icon icon={BellOffIcon} size={12} />
                <span>{t(m.manageMutesLink)}</span>
              </Link>
            ) : null}
          </div>
        )
      ) : (
        <>
          <div
            className={
              variant === "chat-strip"
                ? "min-h-0 flex-1 overflow-y-auto overscroll-contain"
                : "contents"
            }
          >
            <div
              className={cn(
                "grid min-w-0 gap-2",
                variant === "home" || variant === "briefing"
                  ? "grid-cols-1 sm:grid-cols-2"
                  : "grid-cols-1",
              )}
              data-testid="action-home-card-list"
            >
              {visibleItems.map((item) => (
                <ActionHomeCard
                  busy={controller.busyItemIds.has(item.id)}
                  compact={isCompact}
                  item={item}
                  key={item.id}
                  onExecuteVerb={(target, verb) =>
                    void controller.executeVerb(target, verb)
                  }
                  onIgnoreOnce={(target) => void controller.ignoreOnce(target)}
                  onMuteSimilar={(target) =>
                    void controller.muteSimilar(target)
                  }
                />
              ))}
            </div>
          </div>

          {hiddenCount > 0 || (expanded && totalItems > preview.length) ? (
            <div className="flex shrink-0 justify-start">
              <button
                aria-expanded={expanded}
                className={ACTION_HOME_EXPAND_BTN}
                data-testid="action-home-expand-toggle"
                onClick={() => setExpanded((current) => !current)}
                type="button"
              >
                <Icon
                  icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
                  size={13}
                />
                <span>
                  {expanded
                    ? t(m.showLess)
                    : t(m.showMore, { count: hiddenCount })}
                </span>
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
