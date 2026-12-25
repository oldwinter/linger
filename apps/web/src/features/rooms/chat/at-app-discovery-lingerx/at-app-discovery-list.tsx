import { memo, useLayoutEffect, useRef } from "react";
import {
  type NavigateFunction,
  useInRouterContext,
  useNavigate,
} from "react-router";

import { AppLogo } from "@/features/apps/app-logo";
import { useT } from "@/i18n/use-translation";

import { atAppDiscoveryMessages as m } from "./at-app-discovery.messages";
import {
  summaryMessageForApp,
  type UnconnectedAppDiscoveryItem,
} from "./match-unconnected-apps";
import type { AtAppDiscoveryMenuState } from "./use-at-app-discovery";

function AtAppRouterBridge({
  onRegister,
}: {
  readonly onRegister: (navigate: NavigateFunction | null) => void;
}) {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    onRegister(navigate);
    return () => onRegister(null);
  }, [navigate, onRegister]);
  return null;
}

const UnconnectedAppOption = memo(function UnconnectedAppOption({
  active,
  app,
  id,
  index,
  onSelect,
  onSelectionChange,
}: {
  readonly active: boolean;
  readonly app: UnconnectedAppDiscoveryItem;
  readonly id: string;
  readonly index: number;
  readonly onSelect: (app: UnconnectedAppDiscoveryItem) => void;
  readonly onSelectionChange: (index: number) => void;
}) {
  const t = useT();
  const summaryMessage = summaryMessageForApp(app.key);
  const description = summaryMessage ? t(summaryMessage) : app.description;

  return (
    <button
      aria-label={t(m.optionAriaLabel, { name: app.displayName })}
      aria-selected={active}
      className={`flex h-[44px] w-full min-w-0 items-center gap-2 rounded-md px-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        active ? "bg-app-selected" : "hover:bg-app-hover"
      }`}
      data-testid={`at-app-discovery-option-${app.key}`}
      id={id}
      onClick={() => onSelect(app)}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={() => onSelectionChange(index)}
      role="option"
      tabIndex={-1}
      type="button"
    >
      <span
        aria-hidden="true"
        className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft text-app-ink"
      >
        <AppLogo
          appKey={app.key}
          name={app.displayName}
          size="profile"
          url={app.logoUrl}
        />
      </span>
      <span className="min-w-0 flex-1 overflow-hidden">
        <span className="block truncate text-sm font-medium text-app-ink">
          {app.displayName}
        </span>
        {description ? (
          <span className="block truncate text-[12px] text-app-subtle">
            {description}
          </span>
        ) : null}
      </span>
      <span
        className={`max-w-[46%] shrink-0 truncate rounded-[5px] px-1.5 py-0.5 text-[10px] leading-[14px] font-medium ${
          active
            ? "bg-popover/85 text-app-ink"
            : "bg-app-surface-soft text-app-muted"
        }`}
        data-testid={`at-app-discovery-badge-${app.key}`}
      >
        {t(m.connectBadge)}
      </span>
    </button>
  );
});

/**
 * Renders unconnected external app discovery rows inside the `@` picker
 * listbox (at the bottom of the `All` tab and as the primary list in `Apps`).
 */
export function AtAppDiscoveryList({
  state,
}: {
  readonly state: AtAppDiscoveryMenuState;
}) {
  const t = useT();
  const inRouter = useInRouterContext();
  const containerRef = useRef<HTMLDivElement>(null);

  const {
    activeIndex,
    isError,
    isLoading,
    isOffline,
    listId,
    offset,
    onSelectionChange,
    query,
    registerNavigate,
    selectApp,
    showOfflineNoticeInAll,
    tab,
    visibleApps,
  } = state;

  useLayoutEffect(() => {
    if (activeIndex < offset || visibleApps.length === 0) return;
    const container = containerRef.current;
    if (!container) return;
    const listbox = container.closest('[role="listbox"]');
    if (!(listbox instanceof HTMLElement)) return;
    const activeButton = container.querySelector<HTMLElement>(
      `#${CSS.escape(`${listId}-${activeIndex}`)}`,
    );
    if (!activeButton) return;
    const bounds = listbox.getBoundingClientRect();
    const selected = activeButton.getBoundingClientRect();
    if (selected.top < bounds.top) {
      listbox.scrollTop += selected.top - bounds.top;
    } else if (selected.bottom > bounds.bottom) {
      listbox.scrollTop += selected.bottom - bounds.bottom;
    }
  }, [activeIndex, listId, offset, visibleApps.length]);

  const routerBridge = inRouter ? (
    <AtAppRouterBridge onRegister={registerNavigate} />
  ) : null;

  if (tab === "people" || tab === "docs") {
    return routerBridge;
  }

  if (tab === "apps") {
    if (isOffline) {
      return (
        <>
          {routerBridge}
          <div
            className="mx-1 my-2 rounded-lg bg-app-surface-soft px-3 py-3 text-left"
            data-testid="at-app-discovery-offline-notice"
            role="status"
          >
            <p className="text-xs font-medium text-app-ink">
              {t(m.offlineNotice)}
            </p>
            <p className="mt-1 text-[11px] leading-4 text-app-muted">
              {t(m.offlineNoticeHint)}
            </p>
          </div>
        </>
      );
    }

    if (isLoading && visibleApps.length === 0) {
      return (
        <>
          {routerBridge}
          <p
            className="px-3 py-5 text-center text-xs text-app-muted"
            role="status"
          >
            {t(m.loadingApps)}
          </p>
        </>
      );
    }

    if (isError && visibleApps.length === 0) {
      return (
        <>
          {routerBridge}
          <p
            className="px-3 py-5 text-center text-xs text-app-muted"
            role="status"
          >
            {t(m.appsUnavailable)}
          </p>
        </>
      );
    }

    if (visibleApps.length === 0) {
      return (
        <>
          {routerBridge}
          <p className="px-3 py-5 text-center text-xs text-app-muted">
            {t(query.trim() ? m.noMatchingApps : m.allAppsConnected)}
          </p>
        </>
      );
    }

    return (
      <div className="min-w-0" ref={containerRef}>
        {routerBridge}
        {visibleApps.map((app, index) => (
          <UnconnectedAppOption
            active={offset + index === activeIndex}
            app={app}
            id={`${listId}-${offset + index}`}
            index={offset + index}
            key={`unconnected-app-${app.key}`}
            onSelect={selectApp}
            onSelectionChange={onSelectionChange}
          />
        ))}
      </div>
    );
  }

  // `tab === "all"`: surface matching unconnected apps (or compact offline
  // notice) below existing people/doc options without disrupting their order.
  if (isOffline) {
    if (!showOfflineNoticeInAll && offset === 0) {
      return routerBridge;
    }
    return (
      <div
        className={
          offset > 0
            ? "mt-1.5 min-w-0 border-t border-app-border/60 pt-1.5"
            : "min-w-0"
        }
      >
        {routerBridge}
        <div
          className="rounded-md bg-app-surface-soft/75 px-2.5 py-2 text-[11px] leading-4 text-app-muted"
          data-testid="at-app-discovery-offline-notice"
          role="status"
        >
          <span className="block truncate font-medium text-app-ink">
            {t(m.offlineNotice)}
          </span>
        </div>
      </div>
    );
  }

  if (visibleApps.length === 0) {
    return routerBridge;
  }

  return (
    <div
      className={
        offset > 0
          ? "mt-1.5 min-w-0 border-t border-app-border/60 pt-1.5"
          : "min-w-0"
      }
      ref={containerRef}
    >
      {routerBridge}
      <div
        aria-hidden="true"
        className="flex items-center justify-between px-2 pb-1 pt-0.5 text-[11px] font-medium text-app-muted"
        data-testid="at-app-discovery-section-heading"
      >
        <span className="truncate">{t(m.sectionHeading)}</span>
      </div>
      {visibleApps.map((app, index) => (
        <UnconnectedAppOption
          active={offset + index === activeIndex}
          app={app}
          id={`${listId}-${offset + index}`}
          index={offset + index}
          key={`unconnected-app-${app.key}`}
          onSelect={selectApp}
          onSelectionChange={onSelectionChange}
        />
      ))}
    </div>
  );
}
