import { lazy, Suspense } from "react";
import { Navigate, useLocation, useParams } from "react-router";

import { Skeleton } from "@/components/ui/skeleton";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { DEFAULT_SETTINGS_TOOL_ID, isSettingsToolId } from "./tools-registry";

const LazyComputerUsePanel = lazy(() =>
  import("./panels/tool-computer-use-panel").then((mod) => ({
    default: mod.ToolComputerUsePanel,
  })),
);
const LazyBrowserPanel = lazy(() =>
  import("./panels/tool-browser-panel").then((mod) => ({
    default: mod.ToolBrowserPanel,
  })),
);
const LazyWebSearchPanel = lazy(() =>
  import("./panels/tool-web-search-panel").then((mod) => ({
    default: mod.ToolWebSearchPanel,
  })),
);
const LazyKnowledgeVaultsPanel = lazy(() =>
  import("./panels/tool-knowledge-vaults-panel").then((mod) => ({
    default: mod.ToolKnowledgeVaultsPanel,
  })),
);
const LazyUiWidgetsPanel = lazy(() =>
  import("./panels/tool-ui-widgets-panel").then((mod) => ({
    default: mod.ToolUiWidgetsPanel,
  })),
);
const LazyConnectorsPanel = lazy(() =>
  import("./panels/tool-connectors-panel").then((mod) => ({
    default: mod.ToolConnectorsPanel,
  })),
);
const LazyCredentialVaultPanel = lazy(() =>
  import("./panels/tool-credential-vault-panel").then((mod) => ({
    default: mod.ToolCredentialVaultPanel,
  })),
);

function ToolDetailFallback({ label }: { readonly label: string }) {
  return (
    <div
      aria-label={label}
      className="mx-auto w-full max-w-(--app-settings-width) space-y-4"
      role="status"
    >
      <Skeleton className="h-7 w-40" />
      <Skeleton className="h-44 w-full rounded-2xl" />
    </div>
  );
}

/**
 * Resolves `/t/:tenantId/settings/tools/:toolId` into the corresponding
 * lazy-loaded Tool configuration panel. Unknown tool IDs redirect safely to the
 * default tool (`computer-use`) instead of hitting a dead end.
 */
export function SettingsToolDetailPage() {
  const t = useT();
  const { tenantId, toolId } = useParams();
  const location = useLocation();

  if (!isSettingsToolId(toolId)) {
    const encodedTenant = tenantId ? encodeURIComponent(tenantId) : "";
    const target = encodedTenant
      ? `/t/${encodedTenant}/settings/tools/${DEFAULT_SETTINGS_TOOL_ID}`
      : `../${DEFAULT_SETTINGS_TOOL_ID}`;
    return (
      <Navigate
        replace
        to={{ pathname: target, search: location.search, hash: location.hash }}
      />
    );
  }

  return (
    <Suspense
      fallback={<ToolDetailFallback label={t(commonMessages.loading)} />}
    >
      {(() => {
        switch (toolId) {
          case "computer-use":
            return <LazyComputerUsePanel />;
          case "browser":
            return <LazyBrowserPanel />;
          case "web-search":
            return <LazyWebSearchPanel />;
          case "knowledge-vaults":
            return <LazyKnowledgeVaultsPanel />;
          case "ui-widgets":
            return <LazyUiWidgetsPanel />;
          case "connectors":
            return <LazyConnectorsPanel />;
          case "credential-vault":
            return <LazyCredentialVaultPanel />;
          default: {
            const _exhaustive: never = toolId;
            return _exhaustive;
          }
        }
      })()}
    </Suspense>
  );
}
