import { lazy, Suspense } from "react";

import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";

const LazyAirgapCapsule = lazy(
  () => import("@/features/airgap/airgap-capsule"),
);
const LazyPowerAwakeCapsule = lazy(
  () => import("@/features/local-computer/desktop-power-awake-indicator"),
);
const LazyResourceHealthCapsule = lazy(
  () => import("./resource-health-capsule"),
);

export function RoomResourceCapsule({
  compact = false,
  tenantId,
}: {
  readonly compact?: boolean;
  readonly tenantId: string;
}) {
  const showTopbarResourceCapsule =
    resolveLayoutPolicyFromContext(
      useInterfaceMode(),
    ).showTopbarResourceCapsule;
  return (
    <div
      className="inline-flex shrink-0 items-center gap-1.5"
      data-desktop-no-drag=""
    >
      <Suspense fallback={null}>
        <LazyPowerAwakeCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      {showTopbarResourceCapsule ? (
        <Suspense fallback={null}>
          <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
        </Suspense>
      ) : null}
    </div>
  );
}

export function ShellTopbarCapsules({
  compact = false,
  tenantId,
}: {
  readonly compact?: boolean;
  readonly tenantId: string;
}) {
  const showTopbarResourceCapsule =
    resolveLayoutPolicyFromContext(
      useInterfaceMode(),
    ).showTopbarResourceCapsule;
  return (
    <div
      className="inline-flex shrink-0 items-center gap-1.5"
      data-desktop-no-drag=""
    >
      <Suspense fallback={null}>
        <LazyPowerAwakeCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      {showTopbarResourceCapsule ? (
        <Suspense fallback={null}>
          <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
        </Suspense>
      ) : null}
      <Suspense fallback={null}>
        <LazyAirgapCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
    </div>
  );
}
