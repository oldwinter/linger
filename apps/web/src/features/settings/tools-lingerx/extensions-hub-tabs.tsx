import {
  Globe02Icon,
  Plug01Icon,
  PlugSocketIcon,
  PuzzleIcon,
  RefreshIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useEffect,
  useMemo,
} from "react";
import { useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { externalConnectionsQueryOptions } from "@/features/apps/connected-apps-queries";
import { activeExternalConnections } from "@/features/apps/connection-state";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { normalizeLocalPlugins } from "@/features/local-computer/local-plugin";
import { skillManifestsQueryOptions } from "@/features/skills/skills-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { settingsIaMessages as ia } from "../settings-ia-lingerx.messages";
import { tenantSharedMcpServersQueryKey } from "./settings-mcp-page";

export const EXTENSIONS_HUB_TABS = [
  "enabled",
  "discover",
  "mcp",
  "skills",
  "plugins",
  "tools",
  "connected-apps",
] as const;

export type ExtensionsHubTab = (typeof EXTENSIONS_HUB_TABS)[number];

export const EXTENSIONS_TAB_SET: ReadonlySet<string> = new Set(
  EXTENSIONS_HUB_TABS,
);

export interface EnabledCategoryRow {
  readonly badgeText: string;
  readonly description: string;
  readonly icon: IconSvgElement;
  readonly id: ExtensionsHubTab;
  readonly label: string;
  readonly unavailable: boolean;
}

export function parseExtensionsHubTab(
  raw: string | null,
  options?: { readonly externalConnectorsEnabled?: boolean },
): ExtensionsHubTab {
  if (!raw || !EXTENSIONS_TAB_SET.has(raw)) return "enabled";
  const candidate = raw as ExtensionsHubTab;
  if (
    candidate === "connected-apps" &&
    options?.externalConnectorsEnabled === false
  ) {
    return "enabled";
  }
  return candidate;
}

/**
 * Resolves the Extensions Hub section from `?section=`, leaving `?tab=` owned
 * by embedded MCP, Skills, and Connected Apps pages. Falls back read-only to
 * `?tab=` only when `?section=` is absent and `?tab=` matches a hub section.
 */
export function resolveExtensionsHubSection(
  searchParams: URLSearchParams,
  options?: { readonly externalConnectorsEnabled?: boolean },
): ExtensionsHubTab {
  const sectionParam = searchParams.get("section");
  if (sectionParam !== null) {
    return parseExtensionsHubTab(sectionParam, options);
  }
  const legacyTab = searchParams.get("tab");
  if (legacyTab && EXTENSIONS_TAB_SET.has(legacyTab)) {
    return parseExtensionsHubTab(legacyTab, options);
  }
  return "enabled";
}

/**
 * Reads Extensions Hub search params and canonicalizes legacy
 * `/settings/extensions?tab=<section>` links into `?section=<section>` on
 * mount (via replace) so subsequent inner `?tab=` interactions inside MCP,
 * Skills, or Connected Apps never collide.
 */
export function useExtensionsHubSearchParams(options: {
  readonly externalConnectorsEnabled: boolean;
  readonly hydrated: boolean;
}) {
  const { externalConnectorsEnabled, hydrated } = options;
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    if (searchParams.get("section") !== null) return;
    const legacyTab = searchParams.get("tab");
    if (!legacyTab || !EXTENSIONS_TAB_SET.has(legacyTab)) return;
    if (legacyTab === "connected-apps" && !hydrated) return;
    const resolved = parseExtensionsHubTab(legacyTab, {
      externalConnectorsEnabled,
    });
    setSearchParams(
      (prev) => {
        if (prev.get("section") !== null) return prev;
        const currentLegacy = prev.get("tab");
        if (!currentLegacy || !EXTENSIONS_TAB_SET.has(currentLegacy)) {
          return prev;
        }
        const next = new URLSearchParams(prev);
        next.delete("tab");
        if (resolved !== "enabled") {
          next.set("section", resolved);
        }
        return next;
      },
      { replace: true },
    );
  }, [externalConnectorsEnabled, hydrated, searchParams, setSearchParams]);
  return [searchParams, setSearchParams] as const;
}

function buildEnabledCategories(
  t: ReturnType<typeof useT>,
  counts: {
    readonly apps: number;
    readonly appsError: boolean;
    readonly externalConnectorsEnabled: boolean;
    readonly mcp: number;
    readonly mcpError: boolean;
    readonly plugins: number;
    readonly pluginsError: boolean;
    readonly skills: number;
    readonly skillsError: boolean;
    readonly tools: number;
  },
): readonly EnabledCategoryRow[] {
  return [
    {
      badgeText: counts.mcpError
        ? t(ia.extensionsStatusUnavailable)
        : t(ia.extensionsCountConfigured, { count: counts.mcp }),
      description: t(ia.extensionsCategoryMcpBody),
      icon: PlugSocketIcon,
      id: "mcp",
      label: t(ia.extensionsCategoryMcpTitle),
      unavailable: counts.mcpError,
    },
    {
      badgeText: counts.skillsError
        ? t(ia.extensionsStatusUnavailable)
        : t(ia.extensionsCountInstalled, { count: counts.skills }),
      description: t(ia.extensionsCategorySkillsBody),
      icon: PuzzleIcon,
      id: "skills",
      label: t(ia.extensionsCategorySkillsTitle),
      unavailable: counts.skillsError,
    },
    {
      badgeText: counts.pluginsError
        ? t(ia.extensionsStatusUnavailable)
        : t(ia.extensionsCountInstalled, { count: counts.plugins }),
      description: t(ia.extensionsCategoryPluginsBody),
      icon: Plug01Icon,
      id: "plugins",
      label: t(ia.extensionsCategoryPluginsTitle),
      unavailable: counts.pluginsError,
    },
    {
      badgeText: t(ia.extensionsCountAvailable, { count: counts.tools }),
      description: t(ia.extensionsCategoryToolsBody),
      icon: Wrench01Icon,
      id: "tools",
      label: t(ia.extensionsCategoryToolsTitle),
      unavailable: false,
    },
    ...(counts.externalConnectorsEnabled
      ? [
          {
            badgeText: counts.appsError
              ? t(ia.extensionsStatusUnavailable)
              : t(ia.extensionsCountConnected, { count: counts.apps }),
            description: t(ia.extensionsCategoryAppsBody),
            icon: Globe02Icon,
            id: "connected-apps" as const,
            label: t(ia.extensionsCategoryAppsTitle),
            unavailable: counts.appsError,
          },
        ]
      : []),
  ];
}

export function useExtensionsHubSummary(
  tenantId: string,
  externalConnectorsEnabled: boolean,
  visibleToolCount: number,
) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const sharedMcpQuery = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/mcp-servers", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: tenantSharedMcpServersQueryKey(tenantId),
    retry: false,
  });
  const skillsQuery = useQuery({
    ...skillManifestsQueryOptions(client, tenantId),
    retry: false,
  });
  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    retry: false,
  });
  const connectionsQuery = useQuery({
    ...externalConnectionsQueryOptions(client),
    enabled: externalConnectorsEnabled,
    retry: false,
  });

  const mcp = Array.isArray(sharedMcpQuery.data?.servers)
    ? sharedMcpQuery.data.servers.filter(Boolean).length
    : 0;
  const skills = Array.isArray(skillsQuery.data)
    ? skillsQuery.data.filter(Boolean).length
    : 0;
  const plugins = useMemo(() => {
    const items = Array.isArray(computersQuery.data?.items)
      ? computersQuery.data.items
      : [];
    return items.reduce(
      (sum, c) => sum + (normalizeLocalPlugins(c.local_plugins)?.length ?? 0),
      0,
    );
  }, [computersQuery.data?.items]);
  const apps = useMemo(() => {
    if (!externalConnectorsEnabled) return 0;
    const raw = Array.isArray(connectionsQuery.data?.connections)
      ? connectionsQuery.data.connections.filter(Boolean)
      : [];
    return activeExternalConnections(raw).length;
  }, [connectionsQuery.data?.connections, externalConnectorsEnabled]);

  const hasCountErrors =
    sharedMcpQuery.isError ||
    skillsQuery.isError ||
    computersQuery.isError ||
    (externalConnectorsEnabled && connectionsQuery.isError);
  const totalConfigured = mcp + skills + plugins + visibleToolCount + apps;
  const retryFailedCounts = () => {
    if (sharedMcpQuery.isError) void sharedMcpQuery.refetch();
    if (skillsQuery.isError) void skillsQuery.refetch();
    if (computersQuery.isError) void computersQuery.refetch();
    if (externalConnectorsEnabled && connectionsQuery.isError) {
      void connectionsQuery.refetch();
    }
  };
  const categories = buildEnabledCategories(t, {
    apps,
    appsError: connectionsQuery.isError,
    externalConnectorsEnabled,
    mcp,
    mcpError: sharedMcpQuery.isError,
    plugins,
    pluginsError: computersQuery.isError,
    skills,
    skillsError: skillsQuery.isError,
    tools: visibleToolCount,
  });

  return { categories, hasCountErrors, retryFailedCounts, totalConfigured };
}

export class ExtensionsTabErrorBoundary extends Component<
  {
    readonly body: string;
    readonly children: ReactNode;
    readonly retryLabel: string;
    readonly title: string;
  },
  { readonly failed: boolean; readonly retryEpoch: number }
> {
  override state = { failed: false, retryEpoch: 0 };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Keep section load failures contained inside Extensions Hub.
  }

  override render() {
    if (!this.state.failed) {
      return <div key={this.state.retryEpoch}>{this.props.children}</div>;
    }
    return (
      <div
        className="rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-5 py-6 text-center"
        data-testid="extensions-hub-tab-error"
        role="alert"
      >
        <p className="text-sm font-medium text-foreground">
          {this.props.title}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">{this.props.body}</p>
        <Button
          className="mt-4"
          onClick={() =>
            this.setState((prev) => ({
              failed: false,
              retryEpoch: prev.retryEpoch + 1,
            }))
          }
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={RefreshIcon} size={13} />
          <span>{this.props.retryLabel}</span>
        </Button>
      </div>
    );
  }
}
