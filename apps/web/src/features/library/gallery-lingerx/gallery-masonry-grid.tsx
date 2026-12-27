// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  ArrowUpRight01Icon,
  EyeOffIcon,
  Image02Icon,
  RefreshIcon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLibraryGalleryItem } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { galleryLingerxMessages as m } from "./gallery-lingerx.messages";
import {
  computeGalleryColumnCount,
  distributeRowMajorMasonry,
  GALLERY_COLUMN_GAP,
} from "./gallery-masonry-layout";
import { useGalleryImageBlob } from "./use-library-gallery";

interface GalleryMasonryGridProps {
  readonly hasMore: boolean;
  readonly isFetchingNextPage: boolean;
  readonly isFetchNextPageError: boolean;
  readonly items: readonly TeamHubLibraryGalleryItem[];
  readonly mode?: "visible" | "hidden";
  readonly onHideItem: (item: TeamHubLibraryGalleryItem) => void;
  readonly onJumpToConversation: (item: TeamHubLibraryGalleryItem) => void;
  readonly onLoadMore: () => void;
  readonly onOpenLightbox: (index: number) => void;
  readonly onRestoreItem?: (item: TeamHubLibraryGalleryItem) => void;
  readonly restoringVersionIds?: ReadonlySet<string>;
  readonly revocationEpoch: number;
}

function formatGalleryDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(formatLocale(), {
      day: "numeric",
      month: "short",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function GalleryMasonryGrid({
  hasMore,
  isFetchingNextPage,
  isFetchNextPageError,
  items,
  mode = "visible",
  onHideItem,
  onJumpToConversation,
  onLoadMore,
  onOpenLightbox,
  onRestoreItem,
  restoringVersionIds,
  revocationEpoch,
}: GalleryMasonryGridProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  // PM-020 guard: never auto-trigger fetchNextPage on the initial mount frame.
  const paginationArmedRef = useRef(false);
  const [columnCount, setColumnCount] = useState(() =>
    computeGalleryColumnCount(
      typeof window === "undefined" ? 960 : Math.min(window.innerWidth, 976),
    ),
  );
  const [measuredDims, setMeasuredDims] = useState<
    ReadonlyMap<string, { readonly width: number; readonly height: number }>
  >(() => new Map());

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.getBoundingClientRect().width || node.clientWidth;
      if (width > 0) {
        setColumnCount(computeGalleryColumnCount(width));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Arm infinite-scroll observation only after the first paint with items so
  // initial mount never fires duplicate page 2 requests before layout settles.
  useEffect(() => {
    paginationArmedRef.current = false;
    if (items.length === 0) return;
    let cancelled = false;
    const frame = window.requestAnimationFrame(() => {
      if (!cancelled) {
        paginationArmedRef.current = true;
      }
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frame);
    };
  }, [items.length]);

  // Attach IntersectionObserver to the real internal Library scroll container.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (
      !sentinel ||
      !hasMore ||
      isFetchingNextPage ||
      isFetchNextPageError ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const scrollRoot =
      sentinel.closest<HTMLElement>(
        '[data-testid="library-document-scroll"]',
      ) ?? null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!paginationArmedRef.current) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      {
        root: scrollRoot,
        rootMargin: "320px 0px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    hasMore,
    isFetchNextPageError,
    isFetchingNextPage,
    items.length,
    onLoadMore,
  ]);

  const handleNaturalDimensions = useCallback(
    (versionId: string, width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      setMeasuredDims((current) => {
        const existing = current.get(versionId);
        if (existing && existing.width === width && existing.height === height)
          return current;
        const next = new Map(current);
        next.set(versionId, { height, width });
        return next;
      });
    },
    [],
  );

  const columns = useMemo(
    () => distributeRowMajorMasonry(items, columnCount, measuredDims),
    [columnCount, items, measuredDims],
  );

  return (
    <div ref={containerRef}>
      <div
        className="flex items-start"
        data-columns={columnCount}
        data-testid="gallery-masonry-grid"
        style={{ gap: `${GALLERY_COLUMN_GAP}px` }}
      >
        {columns.map((column, colIndex) => (
          <div
            className="flex min-w-0 flex-1 flex-col"
            data-column-index={colIndex}
            key={colIndex}
            style={{ gap: `${GALLERY_COLUMN_GAP}px` }}
          >
            {column.map((entry) => (
              <GalleryMasonryCard
                aspectRatio={entry.aspectRatio}
                index={entry.index}
                isRestoring={Boolean(
                  restoringVersionIds?.has(entry.item.document_version_id),
                )}
                item={entry.item}
                key={entry.item.document_version_id}
                mode={mode}
                onHide={onHideItem}
                onJumpToConversation={onJumpToConversation}
                onNaturalDimensions={handleNaturalDimensions}
                onOpen={onOpenLightbox}
                onRestore={onRestoreItem}
                revocationEpoch={revocationEpoch}
              />
            ))}
          </div>
        ))}
      </div>

      {/* Pagination footer & offline-resilient retry strip */}
      <div
        className="mt-6 flex flex-col items-center justify-center gap-2 py-2"
        ref={sentinelRef}
      >
        {isFetchingNextPage ? (
          <div
            className="inline-flex items-center gap-2 text-xs text-muted-foreground"
            role="status"
          >
            <Spinner size={14} />
            <span>{t(m.loadingMore)}</span>
          </div>
        ) : isFetchNextPageError ? (
          <div
            className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground shadow-xs"
            data-testid="gallery-load-more-error"
            role="status"
          >
            <span>{t(m.loadMoreFailed)}</span>
            <Button
              onClick={onLoadMore}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={RefreshIcon} size={13} />
              <span>{t(m.retry)}</span>
            </Button>
          </div>
        ) : hasMore ? (
          <Button
            data-testid="gallery-load-more-button"
            onClick={onLoadMore}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(m.loadMore)}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const GalleryMasonryCard = memo(function GalleryMasonryCard({
  aspectRatio,
  index,
  isRestoring,
  item,
  mode,
  onHide,
  onJumpToConversation,
  onNaturalDimensions,
  onOpen,
  onRestore,
  revocationEpoch,
}: {
  readonly aspectRatio: number;
  readonly index: number;
  readonly isRestoring: boolean;
  readonly item: TeamHubLibraryGalleryItem;
  readonly mode: "visible" | "hidden";
  readonly onHide: (item: TeamHubLibraryGalleryItem) => void;
  readonly onJumpToConversation: (item: TeamHubLibraryGalleryItem) => void;
  readonly onNaturalDimensions: (
    versionId: string,
    width: number,
    height: number,
  ) => void;
  readonly onOpen: (index: number) => void;
  readonly onRestore?: (item: TeamHubLibraryGalleryItem) => void;
  readonly revocationEpoch: number;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const cardRef = useRef<HTMLElement>(null);
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (inView || typeof IntersectionObserver === "undefined") return;
    const el = cardRef.current;
    if (!el) return;
    const scrollRoot =
      el.closest<HTMLElement>('[data-testid="library-document-scroll"]') ??
      null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "320px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const image = useGalleryImageBlob({
    client,
    enabled: inView,
    item,
    revocationEpoch,
  });

  const dateText = useMemo(
    () => formatGalleryDate(item.created_at),
    [item.created_at],
  );
  const aspectStyle =
    item.image_width && item.image_height
      ? `${item.image_width} / ${item.image_height}`
      : String(aspectRatio);

  return (
    <article
      className="group relative w-full overflow-hidden rounded-xl bg-muted/50 transition-shadow duration-150 hover:shadow-md focus-within:ring-2 focus-within:ring-ring motion-reduce:transition-none"
      data-gallery-index={index}
      data-gallery-version-id={item.document_version_id}
      data-testid="gallery-card"
      ref={cardRef}
    >
      <button
        aria-label={t(m.openLightbox, { filename: item.filename })}
        className="block w-full cursor-pointer overflow-hidden text-left focus-visible:outline-none"
        onClick={() => onOpen(index)}
        style={{ aspectRatio: aspectStyle }}
        type="button"
      >
        {image.src ? (
          <img
            alt={item.filename}
            className="block h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.015] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
            decoding="async"
            loading="lazy"
            onLoad={(event) => {
              if (!item.image_width || !item.image_height) {
                const img = event.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  onNaturalDimensions(
                    item.document_version_id,
                    img.naturalWidth,
                    img.naturalHeight,
                  );
                }
              }
            }}
            src={image.src}
          />
        ) : image.failed ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-muted/70 px-3 text-center text-xs text-muted-foreground">
            <Icon icon={Image02Icon} size={20} />
            <span className="line-clamp-2">{t(m.imageUnavailable)}</span>
          </div>
        ) : (
          <div
            aria-label={t(m.loadingImage)}
            className="h-full w-full bg-muted/70"
            role="status"
          />
        )}
      </button>

      {/* Pure image at rest; hover / keyboard focus reveals source metadata and quick actions */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end justify-between gap-2 bg-gradient-to-t from-black/75 via-black/40 to-transparent px-2.5 pt-8 pb-2 text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium leading-4">
            {item.room_name}
          </p>
          <p className="truncate text-[11px] leading-4 text-white/75">
            {dateText}
          </p>
        </div>
        <div className="pointer-events-auto flex shrink-0 items-center gap-1">
          <button
            aria-label={t(m.backToConversationAria, { room: item.room_name })}
            className="inline-flex size-7 items-center justify-center rounded-lg bg-black/50 text-white backdrop-blur-xs transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            data-testid="gallery-card-jump"
            onClick={(event) => {
              event.stopPropagation();
              onJumpToConversation(item);
            }}
            title={t(m.backToConversation)}
            type="button"
          >
            <Icon icon={ArrowUpRight01Icon} size={14} />
          </button>
          {mode === "hidden" ? (
            <button
              aria-label={t(m.restoreImageToGalleryAria, {
                filename: item.filename,
              })}
              className="inline-flex h-7 items-center gap-1 rounded-lg bg-black/60 px-2 text-[11px] font-medium text-white backdrop-blur-xs transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-50"
              data-testid="gallery-card-restore"
              disabled={isRestoring}
              onClick={(event) => {
                event.stopPropagation();
                onRestore?.(item);
              }}
              title={t(m.restoreToGallery)}
              type="button"
            >
              <Icon icon={RotateLeft01Icon} size={13} />
              <span>{t(m.restoreToGallery)}</span>
            </button>
          ) : (
            <button
              aria-label={t(m.removeImageFromGalleryAria, {
                filename: item.filename,
              })}
              className="inline-flex size-7 items-center justify-center rounded-lg bg-black/50 text-white backdrop-blur-xs transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              data-testid="gallery-card-hide"
              data-voice-risk="never"
              onClick={(event) => {
                event.stopPropagation();
                onHide(item);
              }}
              title={t(m.removeFromGalleryHint)}
              type="button"
            >
              <Icon icon={EyeOffIcon} size={14} />
            </button>
          )}
        </div>
      </div>
    </article>
  );
});
