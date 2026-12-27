import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import type { CoreModuleId } from "./core-modules";
import { useCoreModules } from "./core-modules-context";
import { coreModulesMessages as m } from "./core-modules.messages";

const MODULE_TITLE_BY_ID: Readonly<Record<CoreModuleId, Message<string>>> = {
  "hud-island": m.modHudIslandTitle,
  "quick-capture": m.modQuickCaptureTitle,
  "terminal-workspace": m.modTerminalWorkspaceTitle,
  "voice-transcription": m.modVoiceTranscriptionTitle,
  "computer-automation": m.modComputerAutomationTitle,
  "routines-proactive": m.modRoutinesProactiveTitle,
  "room-deck": m.modRoomDeckTitle,
  "personal-knowledge": m.modPersonalKnowledgeTitle,
  "personal-pulse": m.modPersonalPulseTitle,
  "work-dashboard": m.modWorkDashboardTitle,
  "external-connectors": m.modExternalConnectorsTitle,
  "companion-mesh": m.modCompanionMeshTitle,
};

/**
 * Guards routes owned by a Core Module so direct URL navigation when turned
 * off renders a clean re-enable screen without deleting any user data.
 */
export function CoreModuleRouteGate({
  children,
  moduleId,
}: {
  readonly children: ReactNode;
  readonly moduleId: CoreModuleId;
}) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const { tenantId } = useParams();
  const modules = useCoreModules();

  if (modules.isEnabled(moduleId)) {
    return <>{children}</>;
  }

  // Web Search stays independently accessible when External Connectors is off:
  // redirect `/apps?tab=web-search` (or `?category=web-search`) back to the
  // fallback Tools panel instead of stranding the user behind the disabled gate.
  if (moduleId === "external-connectors" && tenantId) {
    const searchParams = new URLSearchParams(location.search);
    const requestedTab =
      searchParams.get("tab") ?? searchParams.get("category");
    if (requestedTab === "web-search") {
      searchParams.delete("tab");
      searchParams.delete("category");
      const nextSearch = searchParams.toString();
      return (
        <Navigate
          replace
          to={{
            pathname: `/t/${encodeURIComponent(tenantId)}/settings/tools/web-search`,
            search: nextSearch ? `?${nextSearch}` : "",
            hash: location.hash,
          }}
        />
      );
    }
  }

  const moduleName = t(MODULE_TITLE_BY_ID[moduleId]);

  return (
    <main
      className="mx-auto flex max-w-md flex-1 flex-col items-center justify-center px-6 py-16 text-center"
      data-testid={`core-module-gate-${moduleId}`}
    >
      <span className="flex size-12 items-center justify-center rounded-2xl border border-border bg-muted/60 text-foreground/80">
        <Icon icon={Layers01Icon} size={22} />
      </span>
      <h1 className="mt-4 text-lg font-semibold text-foreground">
        {t(m.gateTitle, { module: moduleName })}
      </h1>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">
        {t(m.gateDescription)}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        <Button
          onClick={() => void modules.setEnabled(moduleId, true)}
          tone="primary"
        >
          {t(m.gateEnableAction, { module: moduleName })}
        </Button>
        {tenantId ? (
          <Button
            onClick={() =>
              void navigate(
                `/t/${encodeURIComponent(tenantId)}/settings/modules`,
              )
            }
            tone="secondary"
          >
            {t(m.gateManageAction)}
          </Button>
        ) : null}
      </div>
    </main>
  );
}

/**
 * Lazy route wrapper for Core Module pages: when the module is turned off,
 * the underlying chunk is not even loaded until the user re-enables it.
 */
export function createCoreModuleRouteComponent(
  moduleId: CoreModuleId,
  load: () => Promise<{ Component: ComponentType }>,
): ComponentType {
  const LazyTarget = lazy(async () => ({
    default: (await load()).Component,
  }));
  return function CoreModuleLazyRoute() {
    return (
      <CoreModuleRouteGate moduleId={moduleId}>
        <Suspense fallback={null}>
          <LazyTarget />
        </Suspense>
      </CoreModuleRouteGate>
    );
  };
}
