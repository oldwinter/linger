// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  Cancel01Icon,
  Delete02Icon,
  Image02Icon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { showToast } from "@/components/ui/toast-store";
import { teamHubIdentityQueryOptions } from "@/features/rooms/bootstrap-queries";
import { composerAttachmentStore } from "@/features/rooms/chat/composer-attachment-drafts";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { decodeLocalImage } from "@/features/rooms/files/local-message-images";
import type {
  AnnotationSubmitPayload,
  AnnotationSubmitResult,
} from "@/features/rooms/media-annotation-lingerx/media-annotation-types";
import { messageLink } from "@/features/rooms/message-link";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import { roomChatPath } from "@/features/rooms/room-routes";
import { createSourceJumpState } from "@/features/rooms/source-jump";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLibraryGalleryItem,
  TeamHubLibraryGalleryOriginFilter,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { GalleryLightbox } from "./gallery-lightbox";
import { galleryLingerxMessages as m } from "./gallery-lingerx.messages";
import { GalleryMasonryGrid } from "./gallery-masonry-grid";
import { useLibraryGallery } from "./use-library-gallery";

const ALL_ROOMS_VALUE = "__all__";

export function LibraryGalleryView({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account.id;

  // Default to AI-generated images to match the image-generation gallery focus.
  const [origin, setOrigin] =
    useState<TeamHubLibraryGalleryOriginFilter>("generated");
  const [roomId, setRoomId] = useState<string>("");
  const [searchDraft, setSearchDraft] = useState<string>("");
  const [debouncedSearch, setDebouncedSearch] = useState<string>("");
  const [lightboxVersionId, setLightboxVersionId] = useState<string | null>(
    null,
  );
  const [clearDialogOpen, setClearDialogOpen] = useState(false);

  useEffect(() => {
    const trimmed = searchDraft.trim();
    if (trimmed === debouncedSearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [debouncedSearch, searchDraft]);

  const filters = useMemo(
    () => ({
      origin,
      query: debouncedSearch,
      roomId,
    }),
    [debouncedSearch, origin, roomId],
  );

  const { clearMutation, hideMutation, items, query, rooms, totalCount } =
    useLibraryGallery(tenantId, filters);

  // If the selected room no longer has visible images in this origin, reset cleanly.
  useEffect(() => {
    if (
      roomId &&
      query.isSuccess &&
      rooms.length > 0 &&
      !rooms.some((room) => room.id === roomId)
    ) {
      setRoomId("");
    }
  }, [query.isSuccess, roomId, rooms]);

  const lightboxIndex = useMemo(() => {
    if (!lightboxVersionId) return -1;
    return items.findIndex(
      (candidate) => candidate.document_version_id === lightboxVersionId,
    );
  }, [items, lightboxVersionId]);

  const handleJumpToConversation = useCallback(
    (item: TeamHubLibraryGalleryItem) => {
      setLightboxVersionId(null);
      const href = messageLink(
        roomChatPath(tenantId, item.room_id),
        item.message_id,
      );
      void navigate(href, { state: createSourceJumpState() });
    },
    [navigate, tenantId],
  );

  const handleHideItem = useCallback(
    (item: TeamHubLibraryGalleryItem) => {
      const currentIdx = items.findIndex(
        (candidate) =>
          candidate.document_version_id === item.document_version_id,
      );
      if (lightboxVersionId === item.document_version_id) {
        const nextItem = items[currentIdx + 1] ?? items[currentIdx - 1] ?? null;
        setLightboxVersionId(nextItem?.document_version_id ?? null);
      }
      hideMutation.mutate(item.document_version_id, {
        onError: () => {
          showToast({ message: t(m.removeFailedToast), tone: "danger" });
        },
        onSuccess: () => {
          showToast({ message: t(m.removedToast), tone: "success" });
        },
      });
    },
    [hideMutation, items, lightboxVersionId, t],
  );

  const handleAnnotateSubmit = useCallback(
    (
      item: TeamHubLibraryGalleryItem,
      payload: AnnotationSubmitPayload,
    ): AnnotationSubmitResult => {
      if (!accountId) {
        return { error: "composer_unavailable", ok: false };
      }
      const targetRoomId = item.room_id;
      const draftScope = { accountId, roomId: targetRoomId, tenantId };
      const attachmentDraftKey = `${accountId}:${tenantId}:${targetRoomId}`;
      const store = composerAttachmentStore(attachmentDraftKey);

      if (payload.files.length > 0) {
        if (store.attachments.current.length + payload.files.length > 5) {
          return { error: "attachment_limit", ok: false };
        }
        const idempotencyKey =
          store.idempotencyKey.current ?? createTeamHubIdempotencyKey();
        store.idempotencyKey.current = idempotencyKey;
        const sender = roomMessageSender(client);
        const added = payload.files.map((file) => ({
          clientId: createTeamHubIdempotencyKey(),
          file,
          progress: 0,
          status: "uploading" as const,
        }));
        store.set([...store.attachments.current, ...added]);
        for (const attachment of added) {
          if (attachment.file.type.startsWith("image/")) {
            void decodeLocalImage(attachment.file);
          }
          const controller = new AbortController();
          store.controllers.current.set(attachment.clientId, controller);
          void sender
            .stageAttachment({
              attachment: {
                clientId: attachment.clientId,
                file: attachment.file,
              },
              idempotencyKey,
              onProgress: (progress) => {
                store.set(
                  store.attachments.current.map((entry) =>
                    entry.clientId === attachment.clientId
                      ? { ...entry, progress }
                      : entry,
                  ),
                );
              },
              roomId: targetRoomId,
              signal: controller.signal,
            })
            .then(
              () => {
                store.controllers.current.delete(attachment.clientId);
                store.set(
                  store.attachments.current.map((entry) =>
                    entry.clientId === attachment.clientId
                      ? { ...entry, progress: 1, status: "ready" }
                      : entry,
                  ),
                );
              },
              () => {
                store.controllers.current.delete(attachment.clientId);
                store.set(
                  store.attachments.current.map((entry) =>
                    entry.clientId === attachment.clientId
                      ? { ...entry, status: "failed" }
                      : entry,
                  ),
                );
              },
            );
        }
      }

      if (payload.text.trim().length > 0) {
        const existing = readRoomComposerDraft(draftScope);
        const nextBody = existing.body.trim()
          ? `${existing.body.trimEnd()}\n\n${payload.text.trim()}`
          : payload.text.trim();
        writeRoomComposerDraft(draftScope, {
          ...existing,
          body: nextBody,
        });
      }

      showToast({
        message: t(m.annotateStagedToast, { room: item.room_name }),
        tone: "success",
      });
      setLightboxVersionId(null);
      const href = messageLink(
        roomChatPath(tenantId, targetRoomId),
        item.message_id,
      );
      void navigate(href, { state: createSourceJumpState() });
      return { ok: true };
    },
    [accountId, client, navigate, t, tenantId],
  );

  const { fetchNextPage, hasNextPage, isFetching } = query;
  const handleLoadMore = useCallback(() => {
    if (hasNextPage && !isFetching)
      void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, hasNextPage, isFetching]);

  const handleConfirmClear = useCallback(() => {
    clearMutation.mutate(
      {
        origin,
        ...(roomId ? { roomId } : {}),
      },
      {
        onError: () => {
          showToast({ message: t(m.clearGalleryFailedToast), tone: "danger" });
        },
        onSuccess: (result) => {
          setClearDialogOpen(false);
          setLightboxVersionId(null);
          showToast({
            message:
              result.hidden_count > 0
                ? t(m.clearGalleryDoneToast, { count: result.hidden_count })
                : t(m.clearGalleryEmptyToast),
            tone: "success",
          });
        },
      },
    );
  }, [clearMutation, origin, roomId, t]);

  const hasActiveFilters = Boolean(roomId || debouncedSearch);

  return (
    <section
      aria-label={t(m.sidebarLabel)}
      className="flex flex-col gap-5"
      data-testid="library-gallery-view"
    >
      {/* Filter bar */}
      <div
        aria-label={t(m.filterLabel)}
        className="flex flex-wrap items-center justify-between gap-2.5"
        role="region"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <SegmentedTabs<"generated" | "all">
            items={[
              { id: "generated", label: t(m.originGenerated) },
              { id: "all", label: t(m.originAll) },
            ]}
            label={t(m.originFilterLabel)}
            onChange={(nextOrigin) => {
              setOrigin(nextOrigin);
              setLightboxVersionId(null);
            }}
            value={origin === "uploaded" ? "all" : origin}
          />

          <Select
            aria-label={t(m.filterByConversation)}
            className="max-w-[220px]"
            onValueChange={(nextValue) => {
              setRoomId(nextValue === ALL_ROOMS_VALUE ? "" : nextValue);
              setLightboxVersionId(null);
            }}
            value={roomId || ALL_ROOMS_VALUE}
            variant="pill"
          >
            <SelectItem value={ALL_ROOMS_VALUE}>
              {t(m.allConversations)}
            </SelectItem>
            {rooms.map((room) => (
              <SelectItem key={room.id} value={room.id}>
                {`${room.name} (${room.image_count})`}
              </SelectItem>
            ))}
          </Select>

          <div className="relative flex min-w-[180px] flex-1 items-center sm:w-56 sm:flex-initial">
            <Icon
              className="pointer-events-none absolute left-2.5 text-muted-foreground"
              icon={Search01Icon}
              size={14}
            />
            <input
              aria-label={t(m.searchLabel)}
              className="h-8 w-full rounded-lg border border-border bg-card pr-7 pl-8 text-xs text-foreground placeholder:text-app-placeholder focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
              data-testid="gallery-search-input"
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder={t(m.searchPlaceholder)}
              role="searchbox"
              type="text"
              value={searchDraft}
            />
            {searchDraft ? (
              <button
                aria-label={t(m.clearSearch)}
                className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={() => {
                  setSearchDraft("");
                  setDebouncedSearch("");
                }}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {query.isSuccess && totalCount > 0 ? (
            <>
              <span
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="gallery-total-count"
              >
                {t(m.imageCount, { count: totalCount })}
              </span>
              <Button
                data-testid="gallery-clear-button"
                onClick={() => setClearDialogOpen(true)}
                size="compact"
                tone="subtle"
                type="button"
              >
                <Icon icon={Delete02Icon} size={13} />
                <span>{t(m.clearGallery)}</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {/* Main state: Loading / Initial Error / Empty / Masonry Grid */}
      {query.isPending ? (
        <div
          className="flex min-h-56 items-center justify-center gap-2 text-sm text-muted-foreground"
          role="status"
        >
          <Spinner size={16} />
          <span>{t(m.loadingGallery)}</span>
        </div>
      ) : query.isError && items.length === 0 && !query.isFetchNextPageError ? (
        <div
          className="flex min-h-56 flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card px-6 py-10 text-center"
          data-testid="gallery-error-state"
          role="alert"
        >
          <p className="text-sm font-medium text-foreground">
            {t(m.loadFailed)}
          </p>
          <Button
            onClick={() => void query.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>{t(m.retry)}</span>
          </Button>
        </div>
      ) : items.length === 0 && !query.hasNextPage ? (
        <div
          className="flex min-h-64 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-12 text-center"
          data-testid="gallery-empty-state"
        >
          <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground shadow-xs">
            <Icon icon={Image02Icon} size={20} />
          </div>
          <div className="max-w-sm space-y-1">
            <h2 className="text-sm font-medium text-foreground">
              {hasActiveFilters
                ? t(m.emptyFilteredTitle)
                : origin === "generated"
                  ? t(m.emptyGeneratedTitle)
                  : t(m.emptyAllTitle)}
            </h2>
            <p className="text-xs leading-5 text-muted-foreground">
              {hasActiveFilters
                ? t(m.emptyFilteredBody)
                : origin === "generated"
                  ? t(m.emptyGeneratedBody)
                  : t(m.emptyAllBody)}
            </p>
          </div>
          {hasActiveFilters ? (
            <Button
              data-voice-risk="confirm"
              onClick={() => {
                setRoomId("");
                setSearchDraft("");
                setDebouncedSearch("");
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.resetFilters)}
            </Button>
          ) : origin === "generated" ? (
            <Button
              onClick={() => setOrigin("all")}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.viewAllImages)}
            </Button>
          ) : null}
        </div>
      ) : (
        <GalleryMasonryGrid
          hasMore={Boolean(query.hasNextPage)}
          isFetchNextPageError={query.isFetchNextPageError}
          isFetchingNextPage={query.isFetchingNextPage}
          items={items}
          onHideItem={handleHideItem}
          onJumpToConversation={handleJumpToConversation}
          onLoadMore={handleLoadMore}
          onOpenLightbox={(idx) => {
            const target = items[idx];
            if (target) setLightboxVersionId(target.document_version_id);
          }}
          revocationEpoch={query.dataUpdatedAt}
        />
      )}

      {lightboxIndex >= 0 ? (
        <GalleryLightbox
          activeIndex={lightboxIndex}
          isFetchNextPageError={query.isFetchNextPageError}
          canAnnotate={Boolean(accountId)}
          hasMore={Boolean(query.hasNextPage)}
          items={items}
          onAnnotateSubmit={handleAnnotateSubmit}
          onClose={() => setLightboxVersionId(null)}
          onHideItem={handleHideItem}
          onJumpToConversation={handleJumpToConversation}
          onLoadMore={handleLoadMore}
          onSelectIndex={(idx) => {
            const target = items[idx];
            if (target) setLightboxVersionId(target.document_version_id);
          }}
          revocationEpoch={query.dataUpdatedAt}
          totalCount={totalCount}
        />
      ) : null}

      {clearDialogOpen ? (
        <ConfirmDialog
          confirmLabel={t(m.clearGalleryConfirmAction)}
          confirmTone="danger"
          description={t(m.clearGalleryConfirmBody)}
          onCancel={() => setClearDialogOpen(false)}
          onConfirm={handleConfirmClear}
          pending={clearMutation.isPending}
          title={t(m.clearGalleryConfirmTitle)}
        />
      ) : null}
    </section>
  );
}
