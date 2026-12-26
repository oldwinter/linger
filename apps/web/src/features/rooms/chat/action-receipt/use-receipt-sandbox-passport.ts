import {
  hashKey,
  QueryClientContext,
  type QueryKey,
} from "@tanstack/react-query";
import { useCallback, useContext, useSyncExternalStore } from "react";

import {
  currentSandboxPlacement,
  extractSandboxPassportFromComputers,
} from "@/features/helpers/guardrails-lingerx/sandbox-passport-model";
import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { tenantAgentsQueryKey } from "@/features/rooms/bootstrap-queries";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgentPage,
} from "@/features/teamhub/teamhub-types";

import type { MessageActionReceipt } from "./action-receipt-store";

// Read only while expanded. Observe cache removal too, without fetching or
// keeping either query alive on behalf of a historical message.
function useCachedPage<T>(key: QueryKey | undefined) {
  const client = useContext(QueryClientContext);
  const hash = key && hashKey(key);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!client || !hash) return () => {};
      return client.getQueryCache().subscribe(({ query }) => {
        if (query.queryHash === hash) notify();
      });
    },
    [client, hash],
  );
  return useSyncExternalStore(
    subscribe,
    () => key && client?.getQueryData<T>(key),
  );
}

export function useReceiptSandboxPassport(
  tenantId: string | undefined,
  actor: MessageActionReceipt["runtimeActor"],
) {
  const tenant =
    tenantId && actor?.tenantId === tenantId ? tenantId : undefined;
  const agents = useCachedPage<TeamHubTenantAgentPage>(
    tenant ? tenantAgentsQueryKey(tenant) : undefined,
  );
  const agent = agents?.items.find(
    ({ actor: current }) =>
      current.tenant_id === tenant && current.id === actor?.id,
  );
  const placement = currentSandboxPlacement(tenant, agent);
  const computers = useCachedPage<TeamHubLocalComputerPage>(
    tenant && placement ? localComputersQueryKey(tenant) : undefined,
  );
  return extractSandboxPassportFromComputers(computers?.items, placement);
}
