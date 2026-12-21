import "@/app/library-surface.css";
import { ArrowRight01Icon, Plug01Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { Link, useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { activeExternalConnections } from "@/features/apps/connection-state";
import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { GoogleDirectOAuthSection } from "@/features/apps/google-direct-oauth-section";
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

export function ToolConnectorsPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");

  const connectionsQuery = useQuery(externalConnectionsQueryOptions(client));
  const visibleConnections = Array.isArray(connectionsQuery.data?.connections)
    ? connectionsQuery.data.connections.filter(Boolean)
    : [];
  const connectedCount = activeExternalConnections(visibleConnections).length;
  const appsHref = `/t/${encodeURIComponent(tenantId)}/apps`;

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

      <SettingsSection
        description={t(tm.connectorsWebhooksDescription)}
        title={t(tm.connectorsWebhooksTitle)}
      >
        <Suspense fallback={<Skeleton className="h-36 w-full rounded-2xl" />}>
          <LazyWebhooksManagementSection tenantId={tenantId} />
        </Suspense>
      </SettingsSection>
    </ToolPanelShell>
  );
}
