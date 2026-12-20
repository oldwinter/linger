import { File01Icon, Globe02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";

import { Icon } from "@/components/ui/icon";
import {
  fetchCitationFavicon,
  getCachedCitationFavicon,
  normalizePublicFaviconHost,
} from "@/features/teamhub/citation-favicons-client";
import { cn } from "@/lib/cn";

import {
  CitationBrandIcon,
  resolveBuiltInBrandId,
} from "./citation-brand-icons";
import type { ReferenceCitation } from "./citation-extractor";
import {
  readCitationFaviconAutoLoad,
  useCitationFaviconAutoLoad,
} from "./citation-favicon-preference";

/**
 * Calibrated Town nature monogram palettes (WCAG AA contrast verified in both
 * Town Light and Town Dark by design-system-guard.test.ts).
 */
const MONOGRAM_PALETTES = [
  "border-sun-500/25 bg-sun-500/15 text-sun-700",
  "border-lichen-500/25 bg-lichen-500/15 text-lichen-700",
  "border-rain-500/25 bg-rain-500/15 text-rain-700",
  "border-butter-500/25 bg-butter-500/15 text-butter-700",
  "border-lake-500/25 bg-lake-500/15 text-lake-700",
  "border-bubblegum-500/25 bg-bubblegum-500/15 text-bubblegum-700",
  "border-grass-500/25 bg-grass-500/15 text-grass-700",
  "border-lavender-500/25 bg-lavender-500/15 text-lavender-700",
  "border-acorn-500/25 bg-acorn-500/15 text-acorn-700",
  "border-bluebell-500/25 bg-bluebell-500/15 text-bluebell-700",
  "border-fawn-500/25 bg-fawn-500/15 text-fawn-700",
] as const;

function hashDomainToPaletteIndex(host: string): number {
  let hash = 2166136261;
  for (let i = 0; i < host.length; i += 1) {
    hash ^= host.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % MONOGRAM_PALETTES.length;
}

export function deriveDomainInitial(host: string | undefined): string | null {
  if (!host) return null;
  const cleaned = host
    .trim()
    .toLowerCase()
    .replace(/^www\./u, "");
  const match = /[a-z0-9]/i.exec(cleaned);
  return match ? match[0].toUpperCase() : null;
}

export function selectMonogramPalette(host: string | undefined): string {
  const normalized = (host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^www\./u, "");
  if (!normalized) {
    return "border-app-border/60 bg-muted text-app-muted";
  }
  return MONOGRAM_PALETTES[hashDomainToPaletteIndex(normalized)]!;
}

/**
 * Three-tier, zero-CLS citation source badge:
 * - Tier 1: Built-in local brand SVG (0 network, works offline & when auto-load is off).
 * - Tier 2: Domain-only raster favicon fetched & persistently cached by local-daemon.
 * - Tier 3: Soft deterministic Town-palette letter monogram fallback.
 */
export function CitationSourceBadge({
  airgapEnabled = false,
  citation,
  compact = false,
}: {
  readonly airgapEnabled?: boolean;
  readonly citation: ReferenceCitation;
  readonly compact?: boolean;
}) {
  const autoLoadEnabled = useCitationFaviconAutoLoad();

  const brandId =
    citation.kind === "web" ? resolveBuiltInBrandId(citation.host) : null;
  const normalizedHost =
    citation.kind === "web" && !brandId
      ? normalizePublicFaviconHost(citation.host)
      : null;

  const [proxyState, setProxyState] = useState<{
    readonly host: string;
    readonly objectUrl: string;
    readonly loaded: boolean;
    readonly failed: boolean;
  } | null>(() => {
    if (!normalizedHost || !autoLoadEnabled) return null;
    const hit = getCachedCitationFavicon(normalizedHost);
    if (hit?.kind === "ok") {
      return {
        host: normalizedHost,
        objectUrl: hit.objectUrl,
        loaded: false,
        failed: false,
      };
    }
    return null;
  });

  useEffect(() => {
    if (!normalizedHost || !autoLoadEnabled) {
      return;
    }

    const cached = getCachedCitationFavicon(normalizedHost);
    if (cached?.kind === "ok") {
      setProxyState((prev) =>
        prev &&
        prev.host === normalizedHost &&
        prev.objectUrl === cached.objectUrl
          ? prev
          : {
              host: normalizedHost,
              objectUrl: cached.objectUrl,
              loaded: false,
              failed: false,
            },
      );
      return;
    }
    if (cached?.kind === "miss") {
      return;
    }

    let cancelled = false;
    void fetchCitationFavicon(normalizedHost, {
      shouldFetch: readCitationFaviconAutoLoad,
    }).then((result) => {
      if (cancelled) return;
      if (result.kind === "ok") {
        setProxyState({
          host: normalizedHost,
          objectUrl: result.objectUrl,
          loaded: false,
          failed: false,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [airgapEnabled, autoLoadEnabled, normalizedHost]);

  if (citation.kind === "document") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded border border-app-border/60 bg-muted text-app-muted",
          compact ? "size-3.5" : "mt-0.5 size-5 rounded-md",
        )}
        data-favicon-tier="document"
      >
        <Icon icon={File01Icon} size={compact ? 10 : 12} />
      </span>
    );
  }

  // Tier 1: Built-in local brand SVG (0 outbound requests, theme-adaptive).
  if (brandId) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden rounded",
          compact
            ? "size-3.5"
            : "mt-0.5 size-5 rounded-md border border-app-border/50 bg-app-surface-soft/55",
        )}
        data-favicon-brand={brandId}
        data-favicon-tier="builtin"
      >
        <CitationBrandIcon brandId={brandId} size={compact ? 13 : 14} />
      </span>
    );
  }

  const activeProxy =
    autoLoadEnabled &&
    normalizedHost &&
    proxyState &&
    proxyState.host === normalizedHost &&
    !proxyState.failed
      ? proxyState
      : null;

  const initial = deriveDomainInitial(citation.host);
  const monogramClasses = selectMonogramPalette(citation.host);

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded border font-semibold uppercase",
        activeProxy?.loaded
          ? "border-app-border/45 bg-app-surface-soft/35"
          : monogramClasses,
        compact
          ? "size-3.5 text-[9px] leading-none"
          : "mt-0.5 size-5 rounded-md text-[10px] leading-none",
      )}
      data-favicon-tier={activeProxy ? "proxy" : "monogram"}
    >
      <span
        className={cn(
          "inline-flex items-center justify-center transition-opacity duration-150 motion-reduce:transition-none",
          activeProxy?.loaded ? "opacity-0" : "opacity-100",
        )}
      >
        {initial ?? <Icon icon={Globe02Icon} size={compact ? 10 : 12} />}
      </span>
      {activeProxy ? (
        <img
          alt=""
          className={cn(
            "absolute inset-0 size-full object-contain p-[1px] transition-opacity duration-150 motion-reduce:transition-none",
            activeProxy.loaded ? "opacity-100" : "opacity-0",
          )}
          decoding="async"
          draggable={false}
          onError={() => {
            setProxyState((prev) =>
              prev && prev.host === activeProxy.host
                ? { ...prev, failed: true, loaded: false }
                : prev,
            );
          }}
          onLoad={() => {
            setProxyState((prev) =>
              prev && prev.host === activeProxy.host
                ? { ...prev, loaded: true }
                : prev,
            );
          }}
          src={activeProxy.objectUrl}
        />
      ) : null}
    </span>
  );
}
