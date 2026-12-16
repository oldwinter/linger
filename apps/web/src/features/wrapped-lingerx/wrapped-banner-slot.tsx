import { Suspense, lazy } from "react";
import { useLocation, useParams } from "react-router";

import { isWrappedBannerSeason } from "./wrapped-storage";

const LazyWrappedGiftBanner = lazy(async () => ({
  default: (await import("./wrapped-gift-banner")).WrappedGiftBanner,
}));

export function WrappedBanner({ now }: { readonly now?: Date }) {
  const location = useLocation();
  const { tenantId } = useParams();
  if (
    !tenantId ||
    location.pathname.endsWith("/wrapped") ||
    !isWrappedBannerSeason(now)
  ) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <LazyWrappedGiftBanner now={now} tenantId={tenantId} />
    </Suspense>
  );
}
