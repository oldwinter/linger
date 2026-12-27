import "@/app/library-surface.css";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useParams } from "react-router";

import { WebSearchSection } from "@/features/apps/web-search-connectors";
import { SettingsCard, SettingsSection } from "@/features/settings/settings-ui";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  shownWebSearchBackends,
  webSearchBackendsQueryOptions,
} from "@/features/web-search/web-search-backends";
import { WebSearchPreferencesSections } from "@/features/web-search/web-search-preferences-sections";
import { useT } from "@/i18n/use-translation";

import { settingsToolsMessages as tm } from "../settings-tools.messages";
import { ToolPanelShell } from "./tool-panel-shell";

export function ToolWebSearchPanel() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const tenantId = useParams().tenantId;

  const webSearch = useQuery(webSearchBackendsQueryOptions(client, tenantId));

  const rawBackends = webSearch.data?.backends;
  const shownBackends = useMemo(() => {
    const allBackends = Array.isArray(rawBackends)
      ? rawBackends.filter(Boolean)
      : [];
    return shownWebSearchBackends(allBackends);
  }, [rawBackends]);

  return (
    <ToolPanelShell
      description={t(tm.toolWebSearchDescription)}
      testId="tool-panel-web-search"
      title={t(tm.toolWebSearch)}
    >
      <SettingsSection
        description={t(tm.webSearchProvidersDescription)}
        title={t(tm.webSearchProvidersTitle)}
      >
        <SettingsCard className="p-2" divided={false}>
          <WebSearchSection
            backends={shownBackends}
            heading={false}
            list={webSearch}
          />
        </SettingsCard>
      </SettingsSection>

      <WebSearchPreferencesSections tenantId={tenantId} webSearch={webSearch} />
    </ToolPanelShell>
  );
}
