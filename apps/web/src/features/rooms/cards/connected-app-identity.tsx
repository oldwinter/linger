import type { ComponentProps, ComponentType } from "react";

import type { AppLogo } from "@/features/apps/app-logo";

import {
  createDeferredComponentLoader,
  RoomLazyErrorBoundary,
  useDeferredComponent,
} from "../room-lazy-boundary";
import { connectedAppDisplayName } from "./connected-app-names";

type AppLogoProps = ComponentProps<typeof AppLogo>;

const appLogoLoader = createDeferredComponentLoader<AppLogoProps>(
  async () => (await import("@/features/apps/app-logo")).AppLogo,
);

export function setConnectedAppLogoLoaderForTest(
  loader: (() => Promise<ComponentType<AppLogoProps>>) | null,
): void {
  appLogoLoader.setLoaderForTest(loader);
}

/**
 * Renders the single canonical brand logo (and shared offline fallback) for
 * any connected app or provider inside Room cards and 40px receipts, keeping
 * icons 1:1 identical with Connectors and Settings while deferring the brand
 * SVG and connector icon registry out of the Room Chat static closure.
 */
export function ConnectedAppIcon({
  appKey,
  className,
  logoUrl,
  size = 14,
}: {
  appKey?: string | null;
  className?: string;
  logoUrl?: string;
  size?: number;
}) {
  const { Component: LoadedAppLogo } = useDeferredComponent(appLogoLoader, {
    retryOnOnline: true,
  });
  const placeholder = (
    <span
      aria-hidden="true"
      className={className}
      style={{ display: "inline-block", height: size, width: size }}
    />
  );

  if (!LoadedAppLogo) return placeholder;

  const logoSize = size >= 20 ? "card" : size >= 16 ? "receipt" : "sm";
  const name =
    appKey === "composio" ? "Composio" : connectedAppDisplayName(appKey);
  return (
    <RoomLazyErrorBoundary fallback={placeholder}>
      <LoadedAppLogo
        appKey={appKey}
        className={className}
        name={name}
        size={logoSize}
        url={logoUrl}
      />
    </RoomLazyErrorBoundary>
  );
}
