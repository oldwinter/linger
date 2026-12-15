import { lazy, Suspense } from "react";

const LazyAirgapCapsule = lazy(
  () => import("@/features/airgap/airgap-capsule"),
);
const LazyResourceHealthCapsule = lazy(
  () => import("./resource-health-capsule"),
);
const LazyMemoryPressureBanner = lazy(() => import("./memory-pressure-banner"));

export function ShellMemoryPressureBanner({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  return (
    <Suspense fallback={null}>
      <LazyMemoryPressureBanner tenantId={tenantId} />
    </Suspense>
  );
}

export function RoomResourceCapsule({
  compact = false,
  tenantId,
}: {
  readonly compact?: boolean;
  readonly tenantId: string;
}) {
  return (
    <Suspense fallback={null}>
      <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
    </Suspense>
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
        <LazyResourceHealthCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
      <Suspense fallback={null}>
        <LazyAirgapCapsule compact={compact} tenantId={tenantId} />
      </Suspense>
    </div>
  );
}
