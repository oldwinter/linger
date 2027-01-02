import type { ComponentProps, ComponentType } from "react";

import { appLogoMessages } from "@/features/apps/app-logo.messages";
import type { AppLogo } from "@/features/apps/app-logo";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { firstUnicodeChar } from "@/lib/unicode-slice";

import {
  createDeferredComponentLoader,
  RoomLazyErrorBoundary,
  useDeferredComponent,
} from "../room-lazy-boundary";
import { connectedAppDisplayName } from "./connected-app-names";

type AppLogoProps = ComponentProps<typeof AppLogo>;

const LOGO_SIZES = {
  card: { image: "size-[22px]", text: "text-[11px]" },
  receipt: { image: "size-4", text: "text-[10px]" },
  sm: { image: "size-3", text: "text-[9px]" },
} as const;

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
  const t = useT();
  const { Component: LoadedAppLogo, failed } = useDeferredComponent(
    appLogoLoader,
    { retryOnOnline: true },
  );
  const logoSize = size >= 20 ? "card" : size >= 16 ? "receipt" : "sm";
  const sizeSpec = LOGO_SIZES[logoSize];
  const name =
    appKey === "composio" ? "Composio" : connectedAppDisplayName(appKey);
  const trimmedName = name.trim();
  const monogram = trimmedName
    ? firstUnicodeChar(trimmedName).toUpperCase()
    : "?";

  const failedFallback = (
    <span
      aria-label={t(appLogoMessages.appIcon, { name })}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-md bg-muted font-semibold leading-none text-muted-foreground",
        sizeSpec.image,
        className,
      )}
      data-logo-fallback="fallback"
      role="img"
    >
      <span aria-hidden="true" className={sizeSpec.text}>
        {monogram}
      </span>
    </span>
  );

  if (failed) return failedFallback;

  if (!LoadedAppLogo) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center",
          sizeSpec.image,
          className,
        )}
        data-logo-fallback="loading"
      />
    );
  }

  return (
    <RoomLazyErrorBoundary
      fallback={failedFallback}
      key={`${appKey ?? ""}:${logoUrl ?? ""}`}
    >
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
