import "@/app/library-surface.css";
import {
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Plug01Icon,
} from "@hugeicons/core-free-icons";
import Layers01Icon from "@hugeicons/core-free-icons/Layers01Icon";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { Link, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { activeExternalConnections } from "@/features/apps/connection-state";
import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { GoogleDirectOAuthSection } from "@/features/apps/google-direct-oauth-section";
import { useCoreModules } from "@/features/core-modules";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { ApiKeysSettings } from "@/features/settings/api-keys-settings";
import {
  SettingRow,
  SettingsCard,
  SettingsSection,
  SettingsStatusBadge,
} from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

const LazyWebhooksManagementSection = lazy(() =>
  import("@/features/webhooks/webhooks-management-section").then((module) => ({
    default: module.WebhooksManagementSection,
  })),
);

function ToolConnectorsPanelContent({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();

  const connectionsQuery = useQuery(externalConnectionsQueryOptions(client));
  const visibleConnections = Array.isArray(connectionsQuery.data?.connections)
    ? connectionsQuery.data.connections.filter(Boolean)
    : [];
  const connectedCount = activeExternalConnections(visibleConnections).length;
  const appsHref = `/t/${encodeURIComponent(tenantId)}/apps`;
  const cliToolsHref = `/t/${encodeURIComponent(tenantId)}/settings/tools/cli-tools`;

  return (
    <ToolPanelShell
      description={t(tm.toolConnectorsDescription)}
      testId="tool-panel-connectors"
      title={t(tm.toolConnectors)}
    >
      <SettingsSection title={t(tm.connectorsSummaryTitle)}>
        <SettingsCard>
          <SettingRow
            description={t(tm.connectorsSummaryDescription)}
            label={
              <span className="flex flex-wrap items-center gap-2">
                <span>{t(tm.connectorsSummaryTitle)}</span>
                {connectedCount > 0 ? (
                  <SettingsStatusBadge>
                    {t(tm.connectorsConnectedCount, { count: connectedCount })}
                  </SettingsStatusBadge>
                ) : null}
              </span>
            }
            leading={
              <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
                <Icon icon={Plug01Icon} size={16} />
              </span>
            }
          >
            <Link
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="tool-connectors-open-catalog"
              to={appsHref}
            >
              <span>{t(tm.connectorsOpenCatalog)}</span>
              <Icon icon={ArrowRight01Icon} size={13} />
            </Link>
          </SettingRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t(tm.connectorsDirectGoogleTitle)}>
        <GoogleDirectOAuthSection tenantId={tenantId} />
      </SettingsSection>

      <SettingsSection title={t(tm.connectorsProviderKeyTitle)}>
        <ApiKeysSettings embedded />
      </SettingsSection>

      <Suspense fallback={<Skeleton className="h-36 w-full rounded-2xl" />}>
        <LazyWebhooksManagementSection tenantId={tenantId} />
      </Suspense>

      <SettingsCard divided={false}>
        <SettingRow
          data-testid="tool-connectors-cli-tools-crosslink"
          description={t(tm.connectorsCliToolsCrossLinkDescription)}
          label={t(tm.connectorsCliToolsCrossLinkTitle)}
          leading={
            <span className="flex size-8 items-center justify-center rounded-lg bg-muted/65 text-foreground/80">
              <Icon icon={ComputerTerminal01Icon} size={16} />
            </span>
          }
        >
          <Link
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={cliToolsHref}
          >
            <span>{t(tm.connectorsCliToolsCrossLinkAction)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Link>
        </SettingRow>
      </SettingsCard>
    </ToolPanelShell>
  );
}

export function ToolConnectorsPanel() {
  const t = useT();
  const navigate = useNavigate();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const coreModules = useCoreModules();

  if (!coreModules.isEnabled("external-connectors")) {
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
        </div>
      </section>
    );
  }

  return <ToolConnectorsPanelContent tenantId={tenantId} />;
}
