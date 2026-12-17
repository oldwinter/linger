import { Suspense, lazy } from "react";
import { useLocation, useParams } from "react-router";

import { useInterfaceMode } from "../rooms/interface-mode/workspace-context";
import { isWrappedBannerSeason } from "./wrapped-storage";

const LazyWrappedGiftBanner = lazy(async () => ({
  default: (await import("./wrapped-gift-banner")).WrappedGiftBanner,
}));

export function WrappedBanner({ now }: { readonly now?: Date }) {
  const location = useLocation();
  const { tenantId } = useParams();
  const mode = useInterfaceMode();
  if (
    !tenantId ||
    mode?.busy ||
    location.pathname !== `/t/${tenantId}/library` ||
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
