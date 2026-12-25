import type { QueryClient } from "@tanstack/react-query";
import { clearToasts } from "@/components/ui/toast-store";
import { subscribeTeamHubSignOut } from "@/features/teamhub/teamhub-authentication";
import type {
  TeamHubCurrentIdentity,
  TeamHubSession,
} from "@/features/teamhub/teamhub-types";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "../bootstrap-queries";
import { registerTeamHubCacheCleaner } from "../teamhub-cache-cleanup";

// The dialog unmounts before Undo is clicked. Bind its actions to the
// authenticated shell, including switches away from and back to a Tenant.
interface CleanupScope {
  accountId?: string;
  tenantId: string;
}
let scopes = new WeakMap<QueryClient, CleanupScope>();

function invalidateScopes() {
  scopes = new WeakMap();
}
subscribeTeamHubSignOut(invalidateScopes);
registerTeamHubCacheCleaner(() => {
  invalidateScopes();
  clearToasts();
});

export function setCleanupScope(
  client: QueryClient,
  tenantId: string,
  accountId: string,
) {
  const previous = scopes.get(client);
  if (previous?.tenantId === tenantId && previous.accountId === accountId)
    return;
  if (previous) clearToasts();
  scopes.set(client, { tenantId, accountId });
}

export function captureCleanupSession(client: QueryClient, tenantId: string) {
  const identity = () =>
    client.getQueryData<TeamHubCurrentIdentity>(teamHubIdentityQueryKey)
      ?.account.id;
  const session = () =>
    client.getQueryData<TeamHubSession>(teamHubSessionQueryKey)?.id;
  const sessionId = session();
  const scope = scopes.get(client) ?? { tenantId, accountId: identity() };
  scopes.set(client, scope);
  return () =>
    scopes.get(client) === scope &&
    scope.tenantId === tenantId &&
    (!scope.accountId || scope.accountId === identity()) &&
    (!sessionId || sessionId === session());
}
