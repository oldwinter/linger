import { lazy, Suspense } from "react";

import { RoutineProvisioningNoticeBoundary } from "./task-sidebar/routine-provisioning-boundary";

const DeepLinkShellBridge = lazy(async () => ({
  default: (await import("@/features/local-vaults/deep-link-bridge"))
    .DeepLinkShellBridge,
}));

export function RoomShellBridges({
  accountId,
  tenantId,
}: {
  readonly accountId: string;
  readonly tenantId: string;
}) {
  return (
    <>
      <Suspense fallback={null}>
        <DeepLinkShellBridge tenantId={tenantId} />
      </Suspense>
      <RoutineProvisioningNoticeBoundary
        accountId={accountId}
        tenantId={tenantId}
      />
    </>
  );
}
