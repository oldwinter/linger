import "@/app/library-surface.css";
import {
  Alert02Icon,
  ArrowRight01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, type ReactNode, Suspense, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { useCoreModules } from "@/features/core-modules";
import { avatarKeyFromSeed } from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useT } from "@/i18n/use-translation";

import { settingsIaMessages as ia } from "../settings-ia-lingerx.messages";
import { SettingRow, SettingsCard, SettingsPage } from "../settings-ui";
import {
  type EnabledCategoryRow,
  EXTENSIONS_HUB_TABS,
  EXTENSIONS_TAB_SET,
  ExtensionsTabErrorBoundary,
  type ExtensionsHubTab,
  parseExtensionsHubTab,
  resolveExtensionsHubSection,
  useExtensionsHubSearchParams,
  useExtensionsHubSummary,
} from "./extensions-hub-tabs";
import { getVisibleSettingsTools } from "./tools-registry";

export {
  EXTENSIONS_HUB_TABS,
  parseExtensionsHubTab,
  resolveExtensionsHubSection,
  type ExtensionsHubTab,
};

const HUB_HERO_AVATAR_KEY = avatarKeyFromSeed("extensions-hub");

const LazyDiscoverTab = lazy(() =>
  import("./extensions-hub-discover-tab").then((m) => ({
    default: m.ExtensionsHubDiscoverTab,
  })),
);
const LazySettingsMcpPage = lazy(() =>
  import("./settings-mcp-page").then((m) => ({ default: m.SettingsMcpPage })),
);
const LazySkillsSettingsPage = lazy(() =>
  import("@/features/skills/skills-settings-page").then((m) => ({
    default: m.SkillsSettingsPage,
  })),
);
const LazyPluginsPage = lazy(() =>
  import("@/features/plugins/plugins-page").then((m) => ({
    default: m.PluginsPage,
  })),
);
const LazyConnectedAppsPage = lazy(() =>
  import("@/features/apps/connected-apps-page").then((m) => ({
    default: m.ConnectedAppsPage,
  })),
);

function ExtensionsHubEmptyState({
  isFiltered,
  onAction,
}: {
  readonly isFiltered: boolean;
  readonly onAction: () => void;
}) {
  const t = useT();
  return (
    <div className="rounded-xl bg-card px-6 py-10 text-center shadow-outline">
      <p className="text-sm font-medium text-foreground">
        {t(
          isFiltered
            ? ia.extensionsFilterEmptyTitle
            : ia.extensionsEnabledEmptyTitle,
        )}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        {t(
          isFiltered
            ? ia.extensionsFilterEmptyBody
            : ia.extensionsEnabledEmptyBody,
        )}
      </p>
      <Button
        className="mt-4"
        onClick={onAction}
        size="compact"
        tone="secondary"
        type="button"
      >
        {t(
          isFiltered
            ? ia.extensionsFilterClear
            : ia.extensionsEnabledBrowseDiscover,
        )}
      </Button>
    </div>
  );
}

function ExtensionsHubHero({
  totalConfigured,
}: {
  readonly totalConfigured: number;
}) {
  const t = useT();
  return (
    <section
      aria-label={t(ia.extensionsHubHeroTitle)}
      className="settings-extensions-hero"
      data-testid="extensions-hub-hero"
    >
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <div className="size-12 shrink-0">
          <AgentAvatarPortrait avatarKey={HUB_HERO_AVATAR_KEY} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-medium text-foreground">
            {t(ia.extensionsHubHeroTitle)}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {t(ia.extensionsHubHeroSubtitle)}
          </p>
        </div>
      </div>
      <span className="town-badge town-badge-neutral shrink-0 tabular-nums">
        {t(ia.extensionsHubHeroSummary, { count: totalConfigured })}
      </span>
    </section>
  );
}

function ExtensionsLazySection({
  children,
  sectionKey,
}: {
  readonly children: ReactNode;
  readonly sectionKey: ExtensionsHubTab;
}) {
  const t = useT();
  const label = t(ia.extensionsLoadingTab);
  return (
    <ExtensionsTabErrorBoundary
      body={t(ia.extensionsTabErrorBody)}
      key={sectionKey}
      retryLabel={t(ia.extensionsRetryAction)}
      title={t(ia.extensionsTabErrorTitle)}
    >
      <Suspense
        fallback={
          <div
            aria-busy="true"
            aria-label={label}
            className="space-y-3"
            role="status"
          >
            <span className="sr-only">{label}</span>
            <Skeleton className="h-24 w-full rounded-xl" />
            <Skeleton className="h-24 w-full rounded-xl" />
          </div>
        }
      >
        {children}
      </Suspense>
    </ExtensionsTabErrorBoundary>
  );
}

function ExtensionsHubEnabledPanel({
  categories,
  hasCountErrors,
  onRetryCounts,
  onSelectTab,
}: {
  readonly categories: readonly EnabledCategoryRow[];
  readonly hasCountErrors: boolean;
  readonly onRetryCounts: () => void;
  readonly onSelectTab: (tab: ExtensionsHubTab) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = normalizedQuery
    ? categories.filter(
        (item) =>
          item.label.toLocaleLowerCase().includes(normalizedQuery) ||
          item.description.toLocaleLowerCase().includes(normalizedQuery),
      )
    : categories;

  return (
    <div className="space-y-4" data-testid="extensions-hub-enabled-panel">
      <label className="flex h-9 max-w-sm cursor-text items-center gap-2 rounded-lg border border-border bg-card px-3 text-muted-foreground transition-colors hover:border-border-hover focus-within:ring-2 focus-within:ring-ring">
        <Icon icon={Search01Icon} size={14} />
        <input
          aria-label={t(ia.extensionsSearchLabel)}
          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t(ia.extensionsSearchPlaceholder)}
          type="search"
          value={query}
        />
      </label>

      {hasCountErrors ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-2.5 text-xs text-(--app-status-warning-text)"
          data-testid="extensions-hub-count-warning"
          role="status"
        >
          <span className="inline-flex items-center gap-2">
            <Icon icon={Alert02Icon} size={14} />
            <span>{t(ia.extensionsStatusLoadError)}</span>
          </span>
          <Button
            onClick={onRetryCounts}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(ia.extensionsRetryAction)}
          </Button>
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <ExtensionsHubEmptyState
          isFiltered={Boolean(normalizedQuery)}
          onAction={() =>
            normalizedQuery ? setQuery("") : onSelectTab("discover")
          }
        />
      ) : (
        <SettingsCard>
          {filtered.map((c) => (
            <SettingRow
              description={c.description}
              key={c.id}
              label={c.label}
              leading={<Icon icon={c.icon} size={16} />}
            >
              <span
                className={
                  c.unavailable
                    ? "town-badge town-badge-warning tabular-nums"
                    : "town-badge town-badge-neutral tabular-nums"
                }
              >
                {c.badgeText}
              </span>
              <Button
                data-extensions-manage={c.id}
                onClick={() => onSelectTab(c.id)}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(ia.extensionsManageAction)}
              </Button>
            </SettingRow>
          ))}
        </SettingsCard>
      )}
    </div>
  );
}

function ExtensionsHubToolsPanel({
  tools,
}: {
  readonly tools: ReturnType<typeof getVisibleSettingsTools>;
}) {
  const t = useT();
  return (
    <SettingsCard data-testid="extensions-hub-tools-panel">
      {tools.map((tool) => (
        <SettingRow
          description={t(tool.description)}
          key={tool.id}
          label={t(tool.label)}
          leading={<Icon icon={tool.icon} size={16} />}
        >
          <Link
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-muted/40 px-3 text-xs font-medium text-foreground transition-colors duration-150 hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            to={`../tools/${tool.id}`}
          >
            <span>{t(ia.extensionsOpenAction)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        </SettingRow>
      ))}
    </SettingsCard>
  );
}

/**
 * Unified Settings > Extensions Hub (R09 Front + R10 Perplexity benchmarks).
 * Uses `?section=` so embedded MCP, Skills, and Connected Apps keep `?tab=`.
 */
export function ExtensionsHubPage() {
  const t = useT();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const coreModules = useCoreModules();
  const externalConnectorsEnabled = coreModules.isEnabled(
    "external-connectors",
  );
  const [searchParams, setSearchParams] = useExtensionsHubSearchParams({
    externalConnectorsEnabled,
    hydrated: coreModules.hydrated,
  });
  const activeTab = resolveExtensionsHubSection(searchParams, {
    externalConnectorsEnabled,
  });
  const visibleTools = getVisibleSettingsTools(coreModules.isEnabled);
  const summary = useExtensionsHubSummary(
    tenantId,
    externalConnectorsEnabled,
    visibleTools.length,
  );

  const tabs: readonly {
    readonly id: ExtensionsHubTab;
    readonly label: string;
  }[] = [
    { id: "enabled", label: t(ia.extensionsTabEnabled) },
    { id: "discover", label: t(ia.extensionsTabDiscover) },
    { id: "mcp", label: t(ia.extensionsTabMcp) },
    { id: "skills", label: t(ia.extensionsTabSkills) },
    { id: "plugins", label: t(ia.extensionsTabPlugins) },
    { id: "tools", label: t(ia.extensionsTabTools) },
    ...(externalConnectorsEnabled
      ? [
          {
            id: "connected-apps" as const,
            label: t(ia.extensionsTabConnectedApps),
          },
        ]
      : []),
  ];

  function selectTab(nextTab: ExtensionsHubTab) {
    const resolved = parseExtensionsHubTab(nextTab, {
      externalConnectorsEnabled,
    });
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (resolved === "enabled") next.delete("section");
      else next.set("section", resolved);
      if (
        resolved !== activeTab ||
        EXTENSIONS_TAB_SET.has(next.get("tab") ?? "")
      ) {
        next.delete("tab");
      }
      return next;
    });
  }

  return (
    <SettingsPage
      data-testid="extensions-hub-page"
      title={t(ia.extensionsHubTitle)}
      width="wide"
    >
      <ExtensionsHubHero totalConfigured={summary.totalConfigured} />

      <div className="border-b border-border" data-testid="extensions-hub-tabs">
        <UnderlineTabs
          items={tabs}
          label={t(ia.extensionsHubTabsLabel)}
          onChange={selectTab}
          value={activeTab}
        />
      </div>

      {activeTab === "enabled" ? (
        <ExtensionsHubEnabledPanel
          categories={summary.categories}
          hasCountErrors={summary.hasCountErrors}
          onRetryCounts={summary.retryFailedCounts}
          onSelectTab={selectTab}
        />
      ) : activeTab === "discover" ? (
        <ExtensionsLazySection sectionKey="discover">
          <LazyDiscoverTab
            externalConnectorsEnabled={externalConnectorsEnabled}
            onSelectTab={selectTab}
          />
        </ExtensionsLazySection>
      ) : activeTab === "mcp" ? (
        <ExtensionsLazySection sectionKey="mcp">
          <LazySettingsMcpPage embedded />
        </ExtensionsLazySection>
      ) : activeTab === "skills" ? (
        <ExtensionsLazySection sectionKey="skills">
          <LazySkillsSettingsPage embedded />
        </ExtensionsLazySection>
      ) : activeTab === "plugins" ? (
        <ExtensionsLazySection sectionKey="plugins">
          <LazyPluginsPage embedded />
        </ExtensionsLazySection>
      ) : activeTab === "connected-apps" && externalConnectorsEnabled ? (
        <ExtensionsLazySection sectionKey="connected-apps">
          <LazyConnectedAppsPage embedded />
        </ExtensionsLazySection>
      ) : (
        <ExtensionsHubToolsPanel tools={visibleTools} />
      )}
    </SettingsPage>
  );
}
