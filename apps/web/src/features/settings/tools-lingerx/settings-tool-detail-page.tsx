import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import { lazy, Suspense } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useCoreModules } from "@/features/core-modules";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "./settings-tools.messages";
import {
  DEFAULT_SETTINGS_TOOL_ID,
  getSettingsToolDefinition,
  isRetiredSettingsToolId,
  isSettingsToolId,
  resolveRetiredToolRedirect,
} from "./tools-registry";

const LazyKnowledgeVaultsPanel = lazy(() =>
  import("./panels/tool-knowledge-vaults-panel").then((mod) => ({
    default: mod.ToolKnowledgeVaultsPanel,
  })),
);
const LazyCliToolsPanel = lazy(() =>
  import("./panels/tool-cli-tools-panel").then((mod) => ({
    default: mod.ToolCliToolsPanel,
  })),
);
const LazyCredentialVaultPanel = lazy(() =>
  import("./panels/tool-credential-vault-panel").then((mod) => ({
    default: mod.ToolCredentialVaultPanel,
  })),
);
const LazyDshExtensionsPanel = lazy(() =>
  import("./panels/tool-dsh-extensions-panel").then((mod) => ({
    default: mod.ToolDshExtensionsPanel,
  })),
);
const LazyWebSearchPanel = lazy(() =>
  import("./panels/tool-web-search-panel").then((mod) => ({
    default: mod.ToolWebSearchPanel,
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
 * Resolves `/t/:tenantId/settings/tools/:toolId` into one of the 4 unique
 * extension Tool panels. Retired duplicate tool IDs redirect to their
 * canonical Settings/Apps homes, and unknown IDs fall back to the default tool.
 */
export function SettingsToolDetailPage() {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId, toolId } = useParams();
  const location = useLocation();
  const coreModules = useCoreModules();

  const externalConnectorsEnabled = coreModules.isEnabled(
    "external-connectors",
  );

  // Wait for cold Desktop core-modules hydration before deciding whether
  // `web-search` or `connectors` redirects into the gated `/apps` route.
  if (
    (toolId === "web-search" || toolId === "connectors") &&
    !coreModules.hydrated
  ) {
    return <ToolDetailFallback label={t(commonMessages.loading)} />;
  }

  // When External Connectors is turned off, Web Search stays directly
  // reachable inside Tools instead of redirecting to the gated `/apps` page.
  if (toolId === "web-search" && !externalConnectorsEnabled) {
    return (
      <Suspense
        fallback={<ToolDetailFallback label={t(commonMessages.loading)} />}
      >
        <LazyWebSearchPanel />
      </Suspense>
    );
  }

  // When External Connectors is turned off, legacy `/settings/tools/connectors`
  // renders the inline disabled gate without firing connector queries.
  if (toolId === "connectors" && !externalConnectorsEnabled) {
    return (
      <section
        className="mx-auto flex max-w-md flex-col items-center justify-center px-4 py-16 text-center"
        data-testid="tool-module-disabled-gate-external-connectors"
      >
        <span className="flex size-12 items-center justify-center rounded-2xl border border-border bg-muted/60 text-foreground/80">
          <Icon icon={Layers01Icon} size={22} />
        </span>
        <h1 className="mt-4 text-lg font-semibold text-foreground">
          {t(tm.connectorsModuleDisabledTitle)}
        </h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {t(tm.connectorsModuleDisabledDescription)}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          <Button
            data-testid="tool-module-enable-external-connectors"
            onClick={() =>
              void coreModules.setEnabled("external-connectors", true)
            }
            tone="primary"
            type="button"
          >
            {t(tm.connectorsModuleEnableAction)}
          </Button>
          {tenantId ? (
            <Button
              onClick={() =>
                void navigate(
                  `/t/${encodeURIComponent(tenantId)}/settings/modules`,
                )
              }
              tone="secondary"
              type="button"
            >
              {t(tm.connectorsModuleManageAction)}
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  if (isRetiredSettingsToolId(toolId) && tenantId) {
    return (
      <Navigate
        replace
        to={resolveRetiredToolRedirect(
          toolId,
          tenantId,
          location.search,
          location.hash,
        )}
      />
    );
  }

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

  const toolDef = getSettingsToolDefinition(toolId);
  if (
    toolDef.requiredCoreModule &&
    !coreModules.isEnabled(toolDef.requiredCoreModule)
  ) {
    const moduleId = toolDef.requiredCoreModule;
    return (
      <section
        className="mx-auto flex max-w-md flex-col items-center justify-center px-4 py-16 text-center"
        data-testid={`tool-module-disabled-gate-${moduleId}`}
      >
        <span className="flex size-12 items-center justify-center rounded-2xl border border-border bg-muted/60 text-foreground/80">
          <Icon icon={Layers01Icon} size={22} />
        </span>
        <h1 className="mt-4 text-lg font-semibold text-foreground">
          {t(tm.connectorsModuleDisabledTitle)}
        </h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {t(tm.connectorsModuleDisabledDescription)}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          <Button
            data-testid={`tool-module-enable-${moduleId}`}
            onClick={() => void coreModules.setEnabled(moduleId, true)}
            tone="primary"
            type="button"
          >
            {t(tm.connectorsModuleEnableAction)}
          </Button>
          {tenantId ? (
            <Button
              onClick={() =>
                void navigate(
                  `/t/${encodeURIComponent(tenantId)}/settings/modules`,
                )
              }
              tone="secondary"
              type="button"
            >
              {t(tm.connectorsModuleManageAction)}
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <Suspense
      fallback={<ToolDetailFallback label={t(commonMessages.loading)} />}
    >
      {(() => {
        switch (toolId) {
          case "knowledge-vaults":
            return <LazyKnowledgeVaultsPanel />;
          case "cli-tools":
            return <LazyCliToolsPanel />;
          case "credential-vault":
            return <LazyCredentialVaultPanel />;
          case "deepseek-extensions":
            return <LazyDshExtensionsPanel />;
          default: {
            const _exhaustive: never = toolId;
            return _exhaustive;
          }
        }
      })()}
    </Suspense>
  );
}
