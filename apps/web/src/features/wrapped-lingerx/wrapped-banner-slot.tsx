import { Suspense, lazy } from "react";
import { useLocation, useParams } from "react-router";

const LazyWrappedGiftBanner = lazy(async () => ({
  default: (await import("./wrapped-gift-banner")).WrappedGiftBanner,
}));

export function WrappedBanner({ rooms }: { readonly rooms: number }) {
  const location = useLocation();
  const { tenantId } = useParams();
  if (!tenantId || location.pathname.endsWith("/wrapped")) return null;
  return (
    <Suspense fallback={null}>
      <LazyWrappedGiftBanner milestoneActive={rooms >= 3} tenantId={tenantId} />
    </Suspense>
  );
}
