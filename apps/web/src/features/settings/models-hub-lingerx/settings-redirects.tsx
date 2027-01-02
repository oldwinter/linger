import { Navigate, useLocation, useParams } from "react-router";

import { useCoreModules } from "@/features/core-modules";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";

function buildRedirectSearch(
  currentSearch: string,
  key: string,
  value: string,
): string {
  const next = new URLSearchParams(currentSearch);
  next.set(key, value);
  return `?${next.toString()}`;
}

/** Redirects legacy `/settings/team-bots` bookmarks into Enterprise Console. */
export function TeamBotsEnterpriseRedirect() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const location = useLocation();
  return (
    <Navigate
      replace
      to={{
        pathname: `/t/${encodeURIComponent(tenantId)}/settings/enterprise`,
        search: buildRedirectSearch(location.search, "tab", "team-bots"),
        hash: location.hash,
      }}
    />
  );
}

/** Redirects legacy `/settings/system-models` bookmarks into the Models & Routing hub. */
export function SystemModelsHubRedirect() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const location = useLocation();
  return (
    <Navigate
      replace
      to={{
        pathname: `/t/${encodeURIComponent(tenantId)}/settings/models`,
        search: buildRedirectSearch(location.search, "tab", "routing"),
        hash: location.hash,
      }}
    />
  );
}

/** Redirects legacy `/settings/gateway` bookmarks into the Models & Routing hub. */
export function GatewayHubRedirect() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const location = useLocation();
  return (
    <Navigate
      replace
      to={{
        pathname: `/t/${encodeURIComponent(tenantId)}/settings/models`,
        search: buildRedirectSearch(location.search, "tab", "gateway"),
        hash: location.hash,
      }}
    />
  );
}

/**
 * Redirects legacy `/settings/connected-apps` bookmarks into the unified
 * Extensions Hub (`?section=connected-apps`) while preserving inbound `?tab=`
 * category filters, query params, and hash. Respects the `external-connectors`
 * core-module gate by falling back to the default `Enabled` section when
 * disabled.
 */
export function ConnectedAppsExtensionsRedirect() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const location = useLocation();
  const externalConnectorsEnabled = useCoreModules().isEnabled(
    "external-connectors",
  );
  const search = externalConnectorsEnabled
    ? buildRedirectSearch(location.search, "section", "connected-apps")
    : location.search;

  return (
    <Navigate
      replace
      to={{
        pathname: `/t/${encodeURIComponent(tenantId)}/settings/extensions`,
        search,
        hash: location.hash,
      }}
    />
  );
}
