import { Navigate, useLocation, useParams } from "react-router";

import { requireRoomRouteParam } from "@/features/rooms/room-route-params";

function buildRedirectSearch(currentSearch: string, tab: string): string {
  const next = new URLSearchParams(currentSearch);
  next.set("tab", tab);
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
        search: buildRedirectSearch(location.search, "team-bots"),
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
        search: buildRedirectSearch(location.search, "routing"),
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
        search: buildRedirectSearch(location.search, "gateway"),
        hash: location.hash,
      }}
    />
  );
}
