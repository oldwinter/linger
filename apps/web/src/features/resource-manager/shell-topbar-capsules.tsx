import { lazy, Suspense } from "react";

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
  return (
    <div
      className="inline-flex shrink-0 items-center gap-1.5"
      data-desktop-no-drag=""
    >
      <Suspense fallback={null}>
        <LazyPowerAwakeCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={null}>
        <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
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
  return (
    <div
      className="inline-flex shrink-0 items-center gap-1.5"
      data-desktop-no-drag=""
    >
      <Suspense fallback={null}>
        <LazyPowerAwakeCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={null}>
        <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={null}>
        <LazyAirgapCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
    </div>
  );
}
