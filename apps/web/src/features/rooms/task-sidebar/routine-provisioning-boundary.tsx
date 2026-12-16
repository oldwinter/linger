import { lazy, Suspense, useLayoutEffect } from "react";

import { setRoutineProvisioningScope } from "./routine-provisioning-store";

const LazyRoutineProvisioningNoticeHost = lazy(async () => ({
  default: (await import("./routine-provisioning-notice"))
    .RoutineProvisioningNoticeHost,
}));

/**
 * Authenticated shell boundary for persistent webhook provisioning notices.
 * Synchronizes the active `(accountId, tenantId)` scope immediately on mount,
 * clears it on identity loss/switch/unmount, and lazy-loads the notice host
 * only while an authenticated session is mounted.
 */
export function RoutineProvisioningNoticeBoundary({
  accountId,
  tenantId,
}: {
  readonly accountId?: string | null;
  readonly tenantId?: string | null;
}) {
  const cleanAccountId = accountId?.trim() ?? "";
  const cleanTenantId = tenantId?.trim() ?? "";

  useLayoutEffect(() => {
    if (cleanAccountId && cleanTenantId) {
      setRoutineProvisioningScope({
        accountId: cleanAccountId,
        tenantId: cleanTenantId,
      });
    } else {
      setRoutineProvisioningScope(null);
    }
    return () => {
      setRoutineProvisioningScope(null);
    };
  }, [cleanAccountId, cleanTenantId]);

  if (!cleanAccountId || !cleanTenantId) return null;

  return (
    <Suspense fallback={null}>
      <LazyRoutineProvisioningNoticeHost
        accountId={cleanAccountId}
        syncScope={false}
        tenantId={cleanTenantId}
      />
    </Suspense>
  );
}
