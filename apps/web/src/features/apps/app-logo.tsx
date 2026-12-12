import { PlugSocketIcon } from "@hugeicons/core-free-icons";
import { useCallback, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  BuiltinConnectorIcon,
  resolveBuiltinConnectorKey,
} from "./builtin-connector-icons";
import { connectorMessages as m } from "./connectors.messages";

const SIZES = {
  md: { icon: 20, image: "size-6", text: "text-xs" },
  profile: { icon: 15, image: "size-4", text: "text-[10px]" },
  sm: { icon: 12, image: "size-3", text: "text-[9px]" },
} as const;

const MONOCHROME_DARK_BRAND_KEYS = new Set([
  "apple",
  "github",
  "openai",
  "tavily",
  "vercel",
  "x",
]);

function logoSlugFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const pathname = new URL(url, "https://app.invalid").pathname;
    const segment = pathname.split("/").filter(Boolean).pop();
    if (!segment) return undefined;
    return segment.replace(/\.[a-z0-9]+$/iu, "").toLowerCase();
  } catch {
    return undefined;
  }
}

function isMonochromeDarkBrandLogo(
  appKey: string | undefined,
  url: string | undefined,
): boolean {
  const normalizedKey = appKey?.trim().toLowerCase();
  if (normalizedKey && MONOCHROME_DARK_BRAND_KEYS.has(normalizedKey)) {
    return true;
  }
  const slug = logoSlugFromUrl(url);
  return Boolean(slug && MONOCHROME_DARK_BRAND_KEYS.has(slug));
}

function appMonogram(name: string) {
  const trimmed = name.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase();
}

export function AppLogo({
  appKey,
  name,
  size = "md",
  url,
}: {
  appKey?: string;
  name: string;
  size?: keyof typeof SIZES;
  url?: string;
}) {
  const [loadedUrl, setLoadedUrl] = useState<string>();
  const [failedUrl, setFailedUrl] = useState<string>();
  const t = useT();
  const builtinKey = resolveBuiltinConnectorKey({
    appKey,
    name,
    urlSlug: logoSlugFromUrl(url),
  });
  const isLoaded = Boolean(url && loadedUrl === url);
  const showImage = Boolean(url && failedUrl !== url);
  const monochrome = isMonochromeDarkBrandLogo(appKey, url);
  const monogram = size === "sm" ? "" : appMonogram(name);

  // A cached image may already be complete before React attaches onLoad.
  const handleImageRef = useCallback(
    (node: HTMLImageElement | null) => {
      if (!node || !url || !node.complete) return;
      if (node.naturalWidth > 0) setLoadedUrl(url);
      else setFailedUrl(url);
    },
    [url],
  );

  if (builtinKey) {
    return (
      <span
        aria-label={t(m.appIcon, { name })}
        className={cn(
          "relative inline-flex shrink-0 items-center justify-center text-foreground",
          SIZES[size].image,
        )}
        data-builtin-logo={builtinKey}
        role="img"
      >
        <BuiltinConnectorIcon className="size-full" connector={builtinKey} />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        SIZES[size].image,
      )}
    >
      {!isLoaded ? (
        <span
          aria-label={t(m.appIcon, { name })}
          className={cn(
            "inline-flex size-full items-center justify-center text-muted-foreground",
            monogram && "rounded-md bg-muted font-semibold leading-none",
          )}
          data-logo-fallback={showImage ? "loading" : undefined}
          role="img"
        >
          {monogram ? (
            <span aria-hidden="true" className={SIZES[size].text}>
              {monogram}
            </span>
          ) : (
            <Icon icon={PlugSocketIcon} size={SIZES[size].icon} />
          )}
        </span>
      ) : null}
      {showImage ? (
        <img
          alt=""
          className={cn(
            SIZES[size].image,
            "object-contain",
            isLoaded
              ? "opacity-100"
              : "pointer-events-none absolute inset-0 opacity-0",
          )}
          data-brand-monochrome={monochrome ? "true" : undefined}
          decoding="async"
          onError={() => setFailedUrl(url)}
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth > 0) {
              setLoadedUrl(url);
            } else {
              setFailedUrl(url);
            }
          }}
          ref={handleImageRef}
          referrerPolicy="no-referrer"
          src={url}
        />
      ) : null}
    </span>
  );
}

/**
 * A logo at the size Connectors draws app logos; `small` fits it beside a
 * dialog title. The name always sits beside it, so the logo is decorative.
 */
export function AppLogoTile({
  appKey,
  name,
  small = false,
  url,
}: {
  appKey?: string;
  name: string;
  small?: boolean;
  url?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center text-foreground ${small ? "size-7" : "size-10"}`}
    >
      <AppLogo
        appKey={appKey}
        name={name}
        size={small ? "profile" : "md"}
        url={url}
      />
    </span>
  );
}
