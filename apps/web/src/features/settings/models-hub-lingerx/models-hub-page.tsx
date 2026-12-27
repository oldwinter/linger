import { lazy, Suspense } from "react";
import { useSearchParams } from "react-router";

import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useWorkspaceMode } from "@/features/onboarding-lx/context";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { settingsMessages } from "@/features/settings/settings.messages";
import { unifiedGatewayMessages } from "@/features/unified-gateway/unified-gateway.messages";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { modelsHubMessages as hm } from "./models-hub.messages";

export type ModelsHubTab = "models" | "routing" | "gateway";

export function parseModelsHubTab(raw: string | null): ModelsHubTab {
  if (raw === "routing" || raw === "gateway") {
    return raw;
  }
  return "models";
}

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
      className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-4 pb-10"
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
 * - Everyday Mode: renders `<LocalModelsPage />` directly with zero engineering tab bar clutter.
 * - Engineering Mode: exposes `Models`, `Background models`, and `Unified Gateway` under one
 *   `SegmentedTabs` control while strictly preserving a single `<main>` landmark across all tabs.
 */
export function ModelsHubPage() {
  const t = useT();
  const mode = useWorkspaceMode();
  const isEverydaySettings =
    resolveLayoutPolicyFromContext(mode).settingsLayout === "everyday";
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseModelsHubTab(searchParams.get("tab"));

  const fallback = <ModelsHubFallback label={t(commonMessages.loading)} />;

  if (isEverydaySettings) {
    return (
      <div data-models-hub-mode="everyday" data-testid="models-hub-page">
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
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set("tab", nextTab);
        if (nextTab !== "models") {
          next.delete("section");
        }
        return next;
      },
      { replace: true },
    );
  }

  return (
    <div data-models-hub-mode="engineering" data-testid="models-hub-page">
      <div
        className="mx-auto mb-5 flex w-full max-w-(--app-settings-width) items-center"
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
