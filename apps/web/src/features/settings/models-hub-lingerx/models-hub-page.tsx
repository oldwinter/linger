import "@/app/library-surface.css";
import { LayoutTwoColumnIcon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect } from "react";
import { useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import { interfaceLayoutMessages as lm } from "@/features/rooms/interface-mode/interface-layout.messages";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { settingsMessages } from "@/features/settings/settings.messages";
import { unifiedGatewayMessages } from "@/features/unified-gateway/unified-gateway.messages";
import { commonMessages } from "@/i18n/common.messages";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import { modelsHubMessages as hm } from "./models-hub.messages";
import {
  isKnownModelsTabParam,
  parseModelsHubTab,
  type ModelsHubTab,
} from "./models-hub-tab";

export { parseModelsHubTab, type ModelsHubTab };

const LazyLocalModelsPage = lazy(() =>
  import("@/features/local-models/local-models-page").then((mod) => ({
    default: mod.ModelsPage,
  })),
);

const LazySystemModelsPage = lazy(() =>
  import("@/features/settings/system-models-page").then((mod) => ({
    default: mod.SystemModelsPage,
  })),
);

const LazyUnifiedGatewayPage = lazy(() =>
  import("@/features/unified-gateway/unified-gateway-page").then((mod) => ({
    default: mod.UnifiedGatewayPage,
  })),
);

function ModelsHubFallback({ label }: { readonly label: string }) {
  return (
    <main
      aria-busy="true"
      aria-label={label}
      className="settings-page-wide mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-4 pb-10"
      role="status"
    >
      <span className="sr-only">{label}</span>
      <Skeleton className="h-7 w-40" />
      <Skeleton className="h-44 w-full rounded-2xl" />
    </main>
  );
}

/**
 * Single tabbed Settings › Models & Routing hub (`?tab=models|routing|gateway`).
 *
 * - Everyday Mode: renders `<LocalModelsPage />` directly with zero engineering tab bar clutter;
 *   when deep-linked to `?tab=routing` or `?tab=gateway`, renders a restrained Everyday notice
 *   banner with a one-click switch into Engineering Mode.
 * - Engineering Mode: exposes `Models`, `Background models`, and `Unified Gateway` under one
 *   `SegmentedTabs` control while pushing browser history on user tab switches and strictly
 *   preserving a single `<main>` landmark across all tabs.
 */
export function ModelsHubPage() {
  const t = useT();
  const mode = useWorkspaceMode();
  const isEverydaySettings =
    resolveLayoutPolicyFromContext(mode).settingsLayout === "everyday";
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get("tab");
  const activeTab = parseModelsHubTab(rawTab);

  // Canonicalize invalid `?tab=` values in place without breaking browser Back
  // history or wiping valid `LocalModelsPage` deep links (`local|byok|subscription`).
  useEffect(() => {
    if (isKnownModelsTabParam(rawTab)) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("tab");
        return next;
      },
      { replace: true },
    );
  }, [rawTab, setSearchParams]);

  const fallback = <ModelsHubFallback label={t(commonMessages.loading)} />;

  if (isEverydaySettings) {
    const requestedEngineeringTab =
      activeTab === "routing" || activeTab === "gateway" ? activeTab : null;
    return (
      <div data-models-hub-mode="everyday" data-testid="models-hub-page">
        {requestedEngineeringTab ? (
          <div
            className="settings-page-wide mx-auto mb-5 flex w-full max-w-(--app-settings-width) flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-app-surface-soft px-4 py-2.5 text-xs text-foreground"
            data-testid="models-hub-everyday-engineering-banner"
            role="status"
          >
            <div className="flex min-w-0 items-center gap-2 text-app-muted">
              <Icon className="shrink-0" icon={LayoutTwoColumnIcon} size={14} />
              <span className="font-medium text-foreground">
                {t(
                  requestedEngineeringTab === "routing"
                    ? dm.modelsHubEngineeringRoutingNotice
                    : dm.modelsHubEngineeringGatewayNotice,
                )}
              </span>
            </div>
            {mode ? (
              <Button
                data-testid="models-hub-everyday-switch-engineering"
                onClick={() => mode.choose("expert")}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(lm.engineeringRouteCta)}
              </Button>
            ) : null}
          </div>
        ) : null}
        <Suspense fallback={fallback}>
          <LazyLocalModelsPage />
        </Suspense>
      </div>
    );
  }

  const tabs: readonly SegmentedTab<ModelsHubTab>[] = [
    { id: "models", label: t(settingsMessages.models) },
    { id: "routing", label: t(settingsMessages.systemModels) },
    { id: "gateway", label: t(unifiedGatewayMessages.navLabel) },
  ];

  function handleSelectTab(nextTab: ModelsHubTab) {
    if (nextTab === activeTab) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set("tab", nextTab);
      if (nextTab !== "models") {
        next.delete("section");
      }
      return next;
    });
  }

  return (
    <div data-models-hub-mode="engineering" data-testid="models-hub-page">
      <div
        className="settings-page-wide mx-auto mb-5 flex w-full max-w-(--app-settings-width) items-center"
        data-testid="models-hub-tabs"
      >
        <SegmentedTabs
          items={tabs}
          label={t(hm.tabsLabel)}
          onChange={handleSelectTab}
          value={activeTab}
        />
      </div>

      <Suspense fallback={fallback}>
        {activeTab === "routing" ? (
          <main className="w-full">
            <LazySystemModelsPage />
          </main>
        ) : activeTab === "gateway" ? (
          <LazyUnifiedGatewayPage />
        ) : (
          <LazyLocalModelsPage />
        )}
      </Suspense>
    </div>
  );
}
