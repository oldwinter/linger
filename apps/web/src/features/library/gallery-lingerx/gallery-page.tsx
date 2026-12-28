// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import {
  Cancel01Icon,
  Delete02Icon,
  EyeOffIcon,
  Image02Icon,
  RefreshIcon,
  RotateLeft01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import { Select, SelectItem } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { dismissToast, showToast } from "@/components/ui/toast-store";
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
import {
  subscribeTeamHubSignOut,
  teamHubAuthenticationSignals,
} from "@/features/teamhub/teamhub-authentication";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLibraryGalleryItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { GalleryLightbox } from "./gallery-lightbox";
import { galleryLingerxMessages as m } from "./gallery-lingerx.messages";
import { GalleryMasonryGrid } from "./gallery-masonry-grid";
import {
  buildGallerySearchParams,
  type GalleryUrlState,
  parseGalleryUrlState,
} from "./gallery-url-state";
import { useLibraryGallery } from "./use-library-gallery";

const ALL_ROOMS_VALUE = "__all__";
const UNDO_TOAST_DURATION_MS = 5_000;
const SEARCH_DEBOUNCE_MS = 200;

export function LibraryGalleryView({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { client } = useTeamHubRuntime();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account.id;

  // URL search params are the single source of truth for origin, room, q, and hidden.
  const urlState = useMemo(
    () => parseGalleryUrlState(searchParams),
    [searchParams],
  );
  const { hiddenOnly, origin, query: urlQuery, roomId } = urlState;

  // Draft search input stays in sync with external URL changes (e.g. Back/Reset)
  // without triggering cascading setState inside useEffect.
  const [searchDraftState, setSearchDraftState] = useState<{
    readonly syncedQuery: string;
    readonly tenantId: string;
    readonly value: string;
  }>(() => ({ syncedQuery: urlQuery, tenantId, value: urlQuery }));
  const searchDraft =
    searchDraftState.tenantId === tenantId &&
    searchDraftState.syncedQuery === urlQuery
      ? searchDraftState.value
      : urlQuery;

  // Tenant-scoped transient UI states automatically reset on tenantId change.
  const [lightboxState, setLightboxState] = useState<{
    readonly tenantId: string;
    readonly versionId: string | null;
  }>({ tenantId, versionId: null });
  const lightboxVersionId =
    lightboxState.tenantId === tenantId ? lightboxState.versionId : null;

  const [clearDialogSession, setClearDialogSession] = useState<{
    readonly open: boolean;
    readonly tenantId: string;
  }>(() => ({ open: false, tenantId }));
  if (clearDialogSession.tenantId !== tenantId) {
    setClearDialogSession({ open: false, tenantId });
  }
  const clearDialogOpen =
    clearDialogSession.tenantId === tenantId && clearDialogSession.open;

  const [pendingClearTenants, setPendingClearTenants] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const isCurrentTenantClearing = pendingClearTenants.has(tenantId);

  const [restoreErrorState, setRestoreErrorState] = useState<{
    readonly message: string | null;
    readonly tenantId: string;
  }>({ message: null, tenantId });
  const restoreError =
    restoreErrorState.tenantId === tenantId ? restoreErrorState.message : null;

  const [restoringVersionsState, setRestoringVersionsState] = useState<{
    readonly ids: ReadonlySet<string>;
    readonly tenantId: string;
  }>(() => ({ ids: new Set<string>(), tenantId }));
  const restoringVersionIds = useMemo(
    () =>
      restoringVersionsState.tenantId === tenantId
        ? restoringVersionsState.ids
        : new Set<string>(),
    [restoringVersionsState, tenantId],
  );

  // Refs guarding cross-tenant & logout Undo isolation, debounce timers, and bulk restore locks.
  const activeTenantIdRef = useRef(tenantId);
  const activeAccountIdRef = useRef(accountId);
  const activeClientRef = useRef(client);
  const scopeEpochRef = useRef(0);
  const authEpochRef = useRef(0);
  const activeUndoToastIdsRef = useRef<Set<string>>(new Set());
  const hideInFlightKeysRef = useRef<Set<string>>(new Set());
  const clearInFlightTenantsRef = useRef<Map<string, symbol>>(new Map());
  const clearEpochByTenantRef = useRef<Map<string, number>>(new Map());
  const restoreInFlightVersionIdsRef = useRef<Set<string>>(new Set());
  const restoreAllInFlightRef = useRef(false);
  const searchDebounceTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const dismissAllGalleryUndoToasts = useCallback(() => {
    const ids = [...activeUndoToastIdsRef.current];
    activeUndoToastIdsRef.current.clear();
    for (const id of ids) {
      dismissToast(id);
    }
  }, []);

  const clearPendingSearchTimer = useCallback(() => {
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
  }, []);

  // Synchronize live scope refs and invalidate prior Undo actions whenever
  // tenantId, accountId, or client changes without dropping other tenants'
  // in-flight mutation locks.
  useLayoutEffect(() => {
    activeTenantIdRef.current = tenantId;
    activeAccountIdRef.current = accountId;
    activeClientRef.current = client;
    return () => {
      scopeEpochRef.current += 1;
      dismissAllGalleryUndoToasts();
      clearPendingSearchTimer();
    };
  }, [
    accountId,
    clearPendingSearchTimer,
    client,
    dismissAllGalleryUndoToasts,
    tenantId,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    const hideInFlightKeys = hideInFlightKeysRef.current;
    const clearInFlightTenants = clearInFlightTenantsRef.current;
    const restoreInFlightVersionIds = restoreInFlightVersionIdsRef.current;
    return () => {
      mountedRef.current = false;
      hideInFlightKeys.clear();
      clearInFlightTenants.clear();
      restoreInFlightVersionIds.clear();
      restoreAllInFlightRef.current = false;
    };
  }, []);

  // Invalidate pending Undo actions immediately on explicit sign-out or session expiry.
  useEffect(() => {
    const handleAuthBoundary = () => {
      authEpochRef.current += 1;
      dismissAllGalleryUndoToasts();
    };
    const unsubscribeSignOut = subscribeTeamHubSignOut(handleAuthBoundary);
    const unsubscribeAuthSignals =
      teamHubAuthenticationSignals.subscribe(handleAuthBoundary);
    return () => {
      unsubscribeSignOut();
      unsubscribeAuthSignals();
    };
  }, [dismissAllGalleryUndoToasts]);

  const setLightboxVersionId = useCallback(
    (versionId: string | null) => {
      setLightboxState({ tenantId, versionId });
    },
    [tenantId],
  );

  const setClearDialogOpen = useCallback(
    (open: boolean) => {
      setClearDialogSession({ open, tenantId });
    },
    [tenantId],
  );

  const setRestoreError = useCallback(
    (message: string | null) => {
      setRestoreErrorState({ message, tenantId });
    },
    [tenantId],
  );

  const updateUrlState = useCallback(
    (patch: Partial<GalleryUrlState>) => {
      setSearchParams(
        (previous) => {
          const current = parseGalleryUrlState(previous);
          const next: GalleryUrlState = { ...current, ...patch };
          const updated = buildGallerySearchParams(previous, next);
          return updated.toString() === previous.toString()
            ? previous
            : updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleSearchChange = useCallback(
    (nextValue: string) => {
      setSearchDraftState({
        syncedQuery: urlQuery,
        tenantId,
        value: nextValue,
      });
      clearPendingSearchTimer();
      const trimmed = nextValue.trim();
      if (trimmed === urlQuery) {
        return;
      }
      const scheduledScopeEpoch = scopeEpochRef.current;
      searchDebounceTimerRef.current = window.setTimeout(() => {
        searchDebounceTimerRef.current = null;
        if (scopeEpochRef.current !== scheduledScopeEpoch) return;
        setSearchDraftState((current) =>
          current.tenantId === tenantId
            ? { ...current, syncedQuery: trimmed }
            : current,
        );
        updateUrlState({ query: trimmed });
      }, SEARCH_DEBOUNCE_MS);
    },
    [clearPendingSearchTimer, tenantId, updateUrlState, urlQuery],
  );

  const handleClearSearch = useCallback(() => {
    clearPendingSearchTimer();
    setSearchDraftState({ syncedQuery: "", tenantId, value: "" });
    updateUrlState({ query: "" });
  }, [clearPendingSearchTimer, tenantId, updateUrlState]);

  const filters = useMemo(
    () => ({
      hiddenOnly,
      origin,
      query: urlQuery,
      roomId,
    }),
    [hiddenOnly, origin, roomId, urlQuery],
  );

  const {
    clearMutation,
    hiddenCount,
    hideMutation,
    items,
    query,
    restoreAllMutation,
    restoreMutation,
    rooms,
    totalCount,
  } = useLibraryGallery(tenantId, filters);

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
    [navigate, setLightboxVersionId, tenantId],
  );

  const handleRestoreItem = useCallback(
    (item: TeamHubLibraryGalleryItem) => {
      const versionId = item.document_version_id;
      if (restoreInFlightVersionIdsRef.current.has(versionId)) return;

      const originTenantId = tenantId;
      const originAuthEpoch = authEpochRef.current;
      const originScopeEpoch = scopeEpochRef.current;
      const wasLastHiddenItem =
        hiddenOnly &&
        items.length <= 1 &&
        !query.hasNextPage &&
        hiddenCount <= 1;

      if (lightboxVersionId === versionId) {
        const currentIdx = items.findIndex(
          (candidate) => candidate.document_version_id === versionId,
        );
        const nextItem = items[currentIdx + 1] ?? items[currentIdx - 1] ?? null;
        setLightboxVersionId(nextItem?.document_version_id ?? null);
      }

      setRestoreError(null);
      restoreInFlightVersionIdsRef.current.add(versionId);
      setRestoringVersionsState((current) => {
        const next = new Set(
          current.tenantId === originTenantId ? current.ids : [],
        );
        next.add(versionId);
        return { ids: next, tenantId: originTenantId };
      });

      const isStillActiveScope = () =>
        mountedRef.current &&
        activeTenantIdRef.current === originTenantId &&
        authEpochRef.current === originAuthEpoch &&
        scopeEpochRef.current === originScopeEpoch;

      void restoreMutation
        .mutateAsync({
          documentVersionId: versionId,
          item,
          targetTenantId: originTenantId,
        })
        .then(
          () => {
            if (!isStillActiveScope()) return;
            showToast({ message: t(m.restoredToast), tone: "success" });
            if (wasLastHiddenItem) {
              setLightboxVersionId(null);
              updateUrlState({ hiddenOnly: false });
            }
          },
          () => {
            if (!isStillActiveScope()) return;
            const errorText = t(m.restoreFailedToast);
            setRestoreError(errorText);
            showToast({ message: errorText, tone: "danger" });
          },
        )
        .finally(() => {
          restoreInFlightVersionIdsRef.current.delete(versionId);
          if (mountedRef.current) {
            setRestoringVersionsState((current) => {
              if (
                current.tenantId !== originTenantId ||
                !current.ids.has(versionId)
              ) {
                return current;
              }
              const next = new Set(current.ids);
              next.delete(versionId);
              return { ids: next, tenantId: originTenantId };
            });
          }
        });
    },
    [
      hiddenCount,
      hiddenOnly,
      items,
      lightboxVersionId,
      query.hasNextPage,
      restoreMutation,
      setLightboxVersionId,
      setRestoreError,
      t,
      tenantId,
      updateUrlState,
    ],
  );

  const handleRestoreAll = useCallback(() => {
    if (restoreAllInFlightRef.current) return;

    const originTenantId = tenantId;
    const originAuthEpoch = authEpochRef.current;
    const originScopeEpoch = scopeEpochRef.current;
    restoreAllInFlightRef.current = true;
    setRestoreError(null);

    const isStillActiveScope = () =>
      mountedRef.current &&
      activeTenantIdRef.current === originTenantId &&
      authEpochRef.current === originAuthEpoch &&
      scopeEpochRef.current === originScopeEpoch;

    void restoreAllMutation
      .mutateAsync({ targetTenantId: originTenantId })
      .then(
        (result) => {
          if (!isStillActiveScope()) return;
          setLightboxVersionId(null);
          showToast({
            message:
              result.restored_count > 0
                ? t(m.restoreAllDoneToast, { count: result.restored_count })
                : t(m.restoreAllEmptyToast),
            tone: "success",
          });
          updateUrlState({ hiddenOnly: false });
        },
        () => {
          if (!isStillActiveScope()) return;
          const errorText = t(m.restoreAllFailedToast);
          setRestoreError(errorText);
          showToast({ message: errorText, tone: "danger" });
        },
      )
      .finally(() => {
        restoreAllInFlightRef.current = false;
      });
  }, [
    restoreAllMutation,
    setLightboxVersionId,
    setRestoreError,
    t,
    tenantId,
    updateUrlState,
  ]);

  const handleHideItem = useCallback(
    async (item: TeamHubLibraryGalleryItem): Promise<void> => {
      const originTenantId = tenantId;
      const versionId = item.document_version_id;
      const hideKey = `${originTenantId}::${versionId}`;
      if (
        clearInFlightTenantsRef.current.has(originTenantId) ||
        hideInFlightKeysRef.current.has(hideKey)
      ) {
        return;
      }
      hideInFlightKeysRef.current.add(hideKey);

      const originAccountId = activeAccountIdRef.current;
      const originClient = activeClientRef.current;
      const originAuthEpoch = authEpochRef.current;
      const originScopeEpoch = scopeEpochRef.current;
      const originClearEpoch =
        clearEpochByTenantRef.current.get(originTenantId) ?? 0;

      const isStillOriginScope = () =>
        mountedRef.current &&
        activeTenantIdRef.current === originTenantId &&
        activeAccountIdRef.current === originAccountId &&
        activeClientRef.current === originClient &&
        authEpochRef.current === originAuthEpoch &&
        scopeEpochRef.current === originScopeEpoch &&
        (clearEpochByTenantRef.current.get(originTenantId) ?? 0) ===
          originClearEpoch;

      const currentIdx = items.findIndex(
        (candidate) => candidate.document_version_id === versionId,
      );
      if (lightboxVersionId === versionId) {
        const nextItem = items[currentIdx + 1] ?? items[currentIdx - 1] ?? null;
        setLightboxVersionId(nextItem?.document_version_id ?? null);
      }
      setRestoreError(null);

      try {
        await hideMutation.mutateAsync({
          documentVersionId: versionId,
          targetTenantId: originTenantId,
        });
        if (!isStillOriginScope()) return;
        let toastId = "";
        toastId = showToast({
          action: {
            label: t(m.undoAction),
            onClick: () => {
              // Cross-tenant & logout isolation: never issue Tenant A's restore
              // after switching tenants, accounts, signing out, or clearing.
              if (!isStillOriginScope()) return;
              if (restoreInFlightVersionIdsRef.current.has(versionId)) return;
              restoreInFlightVersionIdsRef.current.add(versionId);
              void restoreMutation
                .mutateAsync({
                  documentVersionId: versionId,
                  targetTenantId: originTenantId,
                })
                .then(
                  () => {
                    if (!isStillOriginScope()) return;
                    showToast({
                      message: t(m.restoredToast),
                      tone: "success",
                    });
                  },
                  () => {
                    if (!isStillOriginScope()) return;
                    const errorText = t(m.restoreFailedToast);
                    setRestoreError(errorText);
                    showToast({ message: errorText, tone: "danger" });
                  },
                )
                .finally(() => {
                  restoreInFlightVersionIdsRef.current.delete(versionId);
                });
            },
          },
          durationMs: UNDO_TOAST_DURATION_MS,
          message: t(m.removedToast),
          onDismiss: () => {
            activeUndoToastIdsRef.current.delete(toastId);
          },
          tone: "success",
        });
        activeUndoToastIdsRef.current.add(toastId);
      } catch {
        if (!isStillOriginScope()) return;
        showToast({ message: t(m.removeFailedToast), tone: "danger" });
      } finally {
        hideInFlightKeysRef.current.delete(hideKey);
      }
    },
    [
      hideMutation,
      items,
      lightboxVersionId,
      restoreMutation,
      setLightboxVersionId,
      setRestoreError,
      t,
      tenantId,
    ],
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
    [accountId, client, navigate, setLightboxVersionId, t, tenantId],
  );

  const { fetchNextPage, hasNextPage, isFetching } = query;
  const handleLoadMore = useCallback(() => {
    if (hasNextPage && !isFetching)
      void fetchNextPage({ cancelRefetch: false });
  }, [fetchNextPage, hasNextPage, isFetching]);

  const handleConfirmClear = useCallback(async () => {
    const originTenantId = tenantId;
    if (clearInFlightTenantsRef.current.has(originTenantId)) {
      return;
    }
    const token = Symbol("gallery-clear");
    clearInFlightTenantsRef.current.set(originTenantId, token);
    setPendingClearTenants((current) => {
      const next = new Set(current);
      next.add(originTenantId);
      return next;
    });

    const originAccountId = activeAccountIdRef.current;
    const originClient = activeClientRef.current;
    const originAuthEpoch = authEpochRef.current;
    const originScopeEpoch = scopeEpochRef.current;

    const isStillOriginScope = () =>
      mountedRef.current &&
      activeTenantIdRef.current === originTenantId &&
      activeAccountIdRef.current === originAccountId &&
      activeClientRef.current === originClient &&
      authEpochRef.current === originAuthEpoch &&
      scopeEpochRef.current === originScopeEpoch;

    try {
      const result = await clearMutation.mutateAsync({
        origin,
        ...(roomId ? { roomId } : {}),
        targetTenantId: originTenantId,
      });
      // Advance this tenant's Clear epoch ONLY on success so a failed Clear
      // never swallows Undo feedback for concurrent or subsequent Hide actions.
      clearEpochByTenantRef.current.set(
        originTenantId,
        (clearEpochByTenantRef.current.get(originTenantId) ?? 0) + 1,
      );
      if (!isStillOriginScope()) return;
      dismissAllGalleryUndoToasts();
      setClearDialogSession((current) =>
        current.tenantId === originTenantId
          ? { open: false, tenantId: originTenantId }
          : current,
      );
      setLightboxVersionId(null);
      showToast({
        message:
          result.hidden_count > 0
            ? t(m.clearGalleryDoneToast, { count: result.hidden_count })
            : t(m.clearGalleryEmptyToast),
        tone: "success",
      });
    } catch {
      if (!isStillOriginScope()) return;
      showToast({
        message: t(m.clearGalleryFailedToast),
        tone: "danger",
      });
    } finally {
      if (clearInFlightTenantsRef.current.get(originTenantId) === token) {
        clearInFlightTenantsRef.current.delete(originTenantId);
        setPendingClearTenants((current) => {
          if (!current.has(originTenantId)) return current;
          const next = new Set(current);
          next.delete(originTenantId);
          return next;
        });
      }
    }
  }, [
    clearMutation,
    dismissAllGalleryUndoToasts,
    origin,
    roomId,
    setLightboxVersionId,
    t,
    tenantId,
  ]);

  const handleToggleHiddenView = useCallback(() => {
    setLightboxVersionId(null);
    setRestoreError(null);
    updateUrlState({ hiddenOnly: !hiddenOnly });
  }, [hiddenOnly, setLightboxVersionId, setRestoreError, updateUrlState]);

  const handleResetFilters = useCallback(() => {
    clearPendingSearchTimer();
    setSearchDraftState({ syncedQuery: "", tenantId, value: "" });
    updateUrlState({ query: "", roomId: "" });
  }, [clearPendingSearchTimer, tenantId, updateUrlState]);

  const hasActiveFilters = Boolean(roomId || urlQuery);
  const showHiddenToggle = hiddenCount > 0 || hiddenOnly;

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
              setLightboxVersionId(null);
              updateUrlState({ origin: nextOrigin });
            }}
            value={origin}
          />

          <Select
            aria-label={t(m.filterByConversation)}
            className="max-w-[220px]"
            onValueChange={(nextValue) => {
              setLightboxVersionId(null);
              updateUrlState({
                roomId: nextValue === ALL_ROOMS_VALUE ? "" : nextValue,
              });
            }}
            placeholder={t(m.allConversations)}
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
              onChange={(event) => handleSearchChange(event.target.value)}
              placeholder={t(m.searchPlaceholder)}
              role="searchbox"
              type="text"
              value={searchDraft}
            />
            {searchDraft ? (
              <button
                aria-label={t(m.clearSearch)}
                className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                onClick={handleClearSearch}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={12} />
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showHiddenToggle ? (
            <Button
              aria-pressed={hiddenOnly}
              data-testid="gallery-hidden-toggle"
              onClick={handleToggleHiddenView}
              size="compact"
              tone={hiddenOnly ? "secondary" : "subtle"}
              type="button"
            >
              <Icon icon={EyeOffIcon} size={13} />
              <span className="tabular-nums">
                {hiddenCount > 0
                  ? t(m.hiddenToggleWithCount, { count: hiddenCount })
                  : t(m.hiddenToggle)}
              </span>
            </Button>
          ) : null}

          {hiddenOnly ? (
            query.isSuccess && (totalCount > 0 || hiddenCount > 0) ? (
              <>
                <span
                  className="text-xs text-muted-foreground tabular-nums"
                  data-testid="gallery-total-count"
                >
                  {t(m.imageCount, { count: totalCount })}
                </span>
                <Button
                  data-testid="gallery-restore-all-button"
                  disabled={restoreAllMutation.isPending}
                  loading={restoreAllMutation.isPending}
                  onClick={handleRestoreAll}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RotateLeft01Icon} size={13} />
                  <span>{t(m.restoreAll)}</span>
                </Button>
              </>
            ) : null
          ) : query.isSuccess && totalCount > 0 ? (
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

      {hiddenOnly ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground"
          data-testid="gallery-hidden-banner"
        >
          <span>{t(m.hiddenViewBanner)}</span>
          <Button
            data-testid="gallery-back-to-visible"
            onClick={() => {
              setLightboxVersionId(null);
              setRestoreError(null);
              updateUrlState({ hiddenOnly: false });
            }}
            size="compact"
            tone="subtle"
            type="button"
          >
            {t(m.backToGallery)}
          </Button>
        </div>
      ) : null}

      {restoreError ? (
        <div
          className="flex items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-card px-3.5 py-2.5 text-xs text-app-danger"
          data-testid="gallery-restore-error"
          role="alert"
        >
          <span>{restoreError}</span>
          <button
            aria-label={t(commonMessages.close)}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-voice-close=""
            onClick={() => setRestoreError(null)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={13} />
          </button>
        </div>
      ) : null}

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
            <Icon icon={hiddenOnly ? EyeOffIcon : Image02Icon} size={20} />
          </div>
          <div className="max-w-sm space-y-1">
            <h2 className="text-sm font-medium text-foreground">
              {hasActiveFilters
                ? t(m.emptyFilteredTitle)
                : hiddenOnly
                  ? t(m.emptyHiddenTitle)
                  : origin === "generated"
                    ? t(m.emptyGeneratedTitle)
                    : t(m.emptyAllTitle)}
            </h2>
            <p className="text-xs leading-5 text-muted-foreground">
              {hasActiveFilters
                ? t(m.emptyFilteredBody)
                : hiddenOnly
                  ? t(m.emptyHiddenBody)
                  : origin === "generated"
                    ? t(m.emptyGeneratedBody)
                    : t(m.emptyAllBody)}
            </p>
          </div>
          {hasActiveFilters ? (
            <Button
              data-voice-risk="confirm"
              onClick={handleResetFilters}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.resetFilters)}
            </Button>
          ) : hiddenOnly ? (
            <Button
              onClick={() => updateUrlState({ hiddenOnly: false })}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.backToGallery)}
            </Button>
          ) : origin === "generated" ? (
            <Button
              onClick={() => updateUrlState({ origin: "all" })}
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
          mode={hiddenOnly ? "hidden" : "visible"}
          onHideItem={(item) => {
            void handleHideItem(item);
          }}
          onJumpToConversation={handleJumpToConversation}
          onLoadMore={handleLoadMore}
          onOpenLightbox={(idx) => {
            const target = items[idx];
            if (target) setLightboxVersionId(target.document_version_id);
          }}
          onRestoreItem={handleRestoreItem}
          restoringVersionIds={restoringVersionIds}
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
          mode={hiddenOnly ? "hidden" : "visible"}
          onAnnotateSubmit={handleAnnotateSubmit}
          onClose={() => setLightboxVersionId(null)}
          onHideItem={handleHideItem}
          onJumpToConversation={handleJumpToConversation}
          onLoadMore={handleLoadMore}
          onRestoreItem={handleRestoreItem}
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
          onConfirm={() => {
            void handleConfirmClear();
          }}
          pending={isCurrentTenantClearing}
          title={t(m.clearGalleryConfirmTitle)}
        />
      ) : null}
    </section>
  );
}
