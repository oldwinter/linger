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
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  UNSAFE_DataRouterContext,
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
  useNavigationType,
  useSearchParams,
} from "react-router";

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
import {
  getBridgedUnresolvedOriginScopeKey,
  getCurrentGalleryScopeKey,
  getQueryClientInstanceId,
  invalidateGalleryUndoTokensForScope,
  isDirectUnresolvedToFirstResolvedScope,
  libraryGalleryTenantQueryKey,
  registerGalleryUndoToken,
  releaseGalleryClearLock,
  subscribeGalleryClearNotification,
  tryAcquireGalleryClearLock,
  useGalleryAuthScope,
  useGalleryClearPending,
  useLibraryGallery,
} from "./use-library-gallery";

const objectIdentityMap = new WeakMap<object, number>();
let nextObjectIdentity = 1;

function getObjectIdentity(value: object): number {
  let id = objectIdentityMap.get(value);
  if (id === undefined) {
    id = nextObjectIdentity;
    nextObjectIdentity += 1;
    objectIdentityMap.set(value, id);
  }
  return id;
}

const ALL_ROOMS_VALUE = "__all__";
const UNDO_TOAST_DURATION_MS = 5_000;
const SEARCH_DEBOUNCE_MS = 200;
const GALLERY_SEARCH_OWNER_STATE_KEY = "gallerySearchOwner";
const GALLERY_SEARCH_OWNER_STAMP_NONCE_KEY = "gallerySearchOwnerStampNonce";
const GALLERY_SEARCH_SYNC_TOKEN_KEY = "gallerySearchSyncToken";
const MAX_CLAIMED_URL_SEARCH_OWNERS = 200;
const CLAIMED_URL_SEARCH_OWNERS_MAX_TEST_OVERRIDE_SYMBOL = Symbol.for(
  "linger.gallery.claimedUrlSearchOwnersMaxForTest",
);

function getMaxClaimedUrlSearchOwners(): number {
  if (import.meta.env.MODE === "test") {
    const override = (globalThis as Record<PropertyKey, unknown>)[
      CLAIMED_URL_SEARCH_OWNERS_MAX_TEST_OVERRIDE_SYMBOL
    ];
    if (
      typeof override === "number" &&
      Number.isInteger(override) &&
      override >= 1
    ) {
      return override;
    }
  }
  return MAX_CLAIMED_URL_SEARCH_OWNERS;
}

interface GallerySearchOwner {
  readonly authScopeKey: string;
  readonly clientInstanceId: string;
  readonly query: string;
  readonly tenantId: string;
}

interface PendingSelfOwnerStamp {
  readonly nonce: string;
  readonly pathSearchHash: string;
  readonly sourceFallbackMap: Map<string, string>;
  readonly sourceNavigationIdentity: string;
  readonly sourceOwnershipEntryKey: string;
}

interface PendingForeignSearchClear {
  readonly entryKey: string;
  readonly fallbackMap: Map<string, string>;
  readonly pathname: string;
}

interface DispatchedOwnerStamp {
  readonly entryKey: string;
  readonly ownerSignature: string;
}

type PendingSearchSync =
  | {
      readonly expectedTargetUrl: string;
      readonly nonQueryLocationKey: string;
      readonly phase: "pending";
      readonly sourceNavigationIdentity: string;
      readonly targetQuery: string;
      readonly token: string;
    }
  | {
      readonly committedKey: string;
      readonly expectedTargetUrl: string;
      readonly nonQueryLocationKey: string;
      readonly phase: "committed";
      readonly sawNavigationAfterCommit: boolean;
      readonly sourceNavigationIdentity: string;
      readonly token: string;
    };

const OWNER_STAMP_RUNTIME_PREFIX =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let nextOwnerStampNonceSeq = 1;

function createOwnerStampNonce(): string {
  const seq = nextOwnerStampNonceSeq;
  nextOwnerStampNonceSeq += 1;
  return `${OWNER_STAMP_RUNTIME_PREFIX}:${seq}`;
}

// Per-component-instance WeakMaps tracking (1) the single in-flight self-triggered
// owner-stamp `replace: true` nonce + source fallback key so genuine Back between
// identical consecutive URLs is never misclassified and completed stamps release
// their fallback slot immediately, (2) in-flight foreign `?q=` clears so completed
// clears release their fallback slot while interrupted clears stay protected, and
// (3) the dispatched stamp key so StrictMode emits strictly 1 replace.
const pendingSelfOwnerStamps = new WeakMap<object, PendingSelfOwnerStamp>();
const pendingForeignSearchClears = new WeakMap<
  object,
  PendingForeignSearchClear
>();
const dispatchedOwnerStamps = new WeakMap<object, DispatchedOwnerStamp>();
const pendingSearchSyncs = new WeakMap<object, PendingSearchSync>();

// Fixed-point idempotent normalization: handles trailing whitespace after
// 200-char truncation and lone trailing UTF-16 high surrogates across
// URLSearchParams round-trips so canonical(canonical(s)) === canonical(s).
function canonicalizeGallerySearchOwnerQuery(rawQuery: string): string {
  let curr = rawQuery;
  for (let i = 0; i < 3; i += 1) {
    const canonicalParams = buildGallerySearchParams(new URLSearchParams(), {
      hiddenOnly: false,
      origin: "generated",
      query: curr,
      roomId: "",
    });
    const parsed = parseGalleryUrlState(canonicalParams).query;
    const withoutLoneSurrogate = parsed.replace(/[\uD800-\uDBFF]$/, "");
    const roundTripped = (
      new URLSearchParams({ q: withoutLoneSurrogate }).get("q") ?? ""
    ).trim();
    if (roundTripped === curr) {
      return curr;
    }
    curr = roundTripped;
  }
  return curr;
}

// Two-tier zero-leak fallback ownership maps for stateless entries whose
// owner-stamp `replace: true` has not yet committed (or was interrupted):
// - Both tiers store strictly primitive `string` keys and JSON-serialized
//   primitive `string` values (zero object/QueryClient/router/DOM references).
// - Tier 1 (non-"default" unique history keys): runtime bounded 200-entry LRU
//   for genuinely unstamped/interrupted entries (completed stamps and in-place
//   replaces immediately delete their source key so normal navigation uses 0 slots).
// - Tier 2 (initial "default" history key): WeakMap keyed by `window.history`
//   for browser-history-backed routers (surviving router recreation over the same
//   `window.history`) or by the active Router/Navigator instance for memory routers
//   (keeping separate memory routers/tests strictly isolated and GC-clean).
interface RouterCommittedLocationSnapshot {
  readonly hash: string;
  readonly key: string;
  readonly pathname: string;
  readonly search: string;
}

interface DataRouterLocationLike {
  readonly state: {
    readonly historyAction: string;
    readonly location: {
      readonly hash: string;
      readonly key: string;
      readonly pathname: string;
      readonly search: string;
      readonly state: unknown;
    };
    readonly navigation: {
      readonly historyAction?: string;
      readonly location?: {
        readonly hash: string;
        readonly pathname: string;
        readonly search: string;
        readonly state?: unknown;
      };
      readonly state: string;
    };
  };
  readonly subscribe: (
    fn: (state: DataRouterLocationLike["state"]) => void,
  ) => () => void;
}

function buildNonQuerySearchSignature(search: string): string {
  const rawParams = new URLSearchParams(search);
  const parsed = parseGalleryUrlState(rawParams);
  const canonical = buildGallerySearchParams(rawParams, {
    ...parsed,
    query: "",
  });
  canonical.sort();
  return canonical.toString();
}

function getActivePendingOwnSearchSync(
  liveRouter: DataRouterLocationLike | null | undefined,
  renderedLocation: {
    readonly hash: string;
    readonly pathname: string;
    readonly search: string;
  },
  instanceToken: object,
): Extract<PendingSearchSync, { readonly phase: "pending" }> | null {
  if (!liveRouter) return null;
  const pending = pendingSearchSyncs.get(instanceToken);
  if (!pending || pending.phase !== "pending") return null;
  const nav = liveRouter.state.navigation;
  if (nav.state === "idle" || !nav.location) return null;
  if (nav.historyAction !== "REPLACE") {
    return null;
  }
  const navTargetUrl = `${nav.location.pathname}${nav.location.search}${nav.location.hash}`;
  const renderedNonQueryKey = `${renderedLocation.pathname}|${buildNonQuerySearchSignature(renderedLocation.search)}|${renderedLocation.hash}`;
  const navNonQueryKey = `${nav.location.pathname}|${buildNonQuerySearchSignature(nav.location.search)}|${nav.location.hash}`;
  if (
    readLocationSearchSyncToken(nav.location.state) !== pending.token ||
    navTargetUrl !== pending.expectedTargetUrl ||
    navNonQueryKey !== pending.nonQueryLocationKey ||
    renderedNonQueryKey !== pending.nonQueryLocationKey
  ) {
    return null;
  }
  return pending;
}

function hasUnrelatedPendingNavigation(
  liveRouter: DataRouterLocationLike | null | undefined,
  renderedLocation: {
    readonly hash: string;
    readonly pathname: string;
    readonly search: string;
  },
  pendingSelfStampNonce: string | null,
  allowSearchSyncInstanceToken?: object,
): boolean {
  if (!liveRouter) return false;
  const nav = liveRouter.state.navigation;
  if (nav.state === "idle") return false;
  const navLoc = nav.location;
  if (
    navLoc !== undefined &&
    pendingSelfStampNonce !== null &&
    navLoc.pathname === renderedLocation.pathname &&
    navLoc.search === renderedLocation.search &&
    navLoc.hash === renderedLocation.hash &&
    readLocationSearchOwnerStampNonce(navLoc.state) === pendingSelfStampNonce
  ) {
    return false;
  }
  if (
    allowSearchSyncInstanceToken !== undefined &&
    getActivePendingOwnSearchSync(
      liveRouter,
      renderedLocation,
      allowSearchSyncInstanceToken,
    ) !== null
  ) {
    return false;
  }
  return true;
}

function isLiveRouterLeavingGallery(
  liveRouter: DataRouterLocationLike | null | undefined,
  renderedLocation: {
    readonly pathname: string;
    readonly search: string;
  },
): boolean {
  if (!liveRouter) return false;
  const live = liveRouter.state.location;
  if (live.pathname !== renderedLocation.pathname) {
    return true;
  }
  const liveTab = new URLSearchParams(live.search).get("tab");
  const renderedTab = new URLSearchParams(renderedLocation.search).get("tab");
  return liveTab !== renderedTab;
}

function isLiveSelfStampOfCurrentLocation(
  liveRouter: DataRouterLocationLike | null | undefined,
  renderedLocation: {
    readonly hash: string;
    readonly key: string;
    readonly pathname: string;
    readonly search: string;
  },
  instanceToken: object,
): boolean {
  if (!liveRouter || liveRouter.state.historyAction !== "REPLACE") {
    return false;
  }
  const pendingStamp = pendingSelfOwnerStamps.get(instanceToken);
  if (!pendingStamp) return false;
  const live = liveRouter.state.location;
  return (
    live.pathname === renderedLocation.pathname &&
    live.search === renderedLocation.search &&
    live.hash === renderedLocation.hash &&
    readLocationSearchOwnerStampNonce(live.state) === pendingStamp.nonce
  );
}

function isLiveRouterLocationSuperseded(
  liveRouter: DataRouterLocationLike | null | undefined,
  renderedLocation: {
    readonly hash: string;
    readonly key: string;
    readonly pathname: string;
    readonly search: string;
  },
  instanceToken?: object,
): boolean {
  if (!liveRouter) return false;
  const live = liveRouter.state.location;
  const differs =
    live.key !== renderedLocation.key ||
    live.pathname !== renderedLocation.pathname ||
    live.search !== renderedLocation.search ||
    live.hash !== renderedLocation.hash;
  if (!differs) return false;
  if (
    instanceToken !== undefined &&
    isLiveSelfStampOfCurrentLocation(
      liveRouter,
      renderedLocation,
      instanceToken,
    )
  ) {
    return false;
  }
  return true;
}

const claimedKeyedUrlSearchOwners = new Map<string, string>();
const claimedDefaultUrlSearchOwners = new WeakMap<
  object,
  Map<string, string>
>();
const browserHistoryBackedRouters = new WeakMap<object, boolean>();
const routerFallbackCleanupSubscriptions = new WeakSet<object>();

function serializeGallerySearchOwner(owner: GallerySearchOwner): string {
  return JSON.stringify([
    owner.authScopeKey,
    owner.clientInstanceId,
    owner.query,
    owner.tenantId,
  ]);
}

function deserializeGallerySearchOwner(
  serialized: string,
): GallerySearchOwner | null {
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 4 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string" ||
      typeof parsed[2] !== "string" ||
      typeof parsed[3] !== "string"
    ) {
      return null;
    }
    return {
      authScopeKey: parsed[0],
      clientInstanceId: parsed[1],
      query: parsed[2],
      tenantId: parsed[3],
    };
  } catch {
    return null;
  }
}

function buildFallbackOwnershipEntryKey(
  locationKey: string,
  pathname: string,
  search: string,
): string | null {
  const rawQuery = parseGalleryUrlState(new URLSearchParams(search)).query;
  const canonicalQuery = rawQuery
    ? canonicalizeGallerySearchOwnerQuery(rawQuery)
    : "";
  if (!canonicalQuery) return null;
  return `${locationKey}|${pathname}|${canonicalQuery}`;
}

function isBrowserHistoryBackedRouter(router: {
  readonly encodeLocation?: (to: string) => { readonly pathname: string };
}): boolean {
  // Memory history exposes an `index` getter and does not URL-encode spaces via
  // browser URL resolution (`encodeLocation("/a b").pathname === "/a b"`),
  // whereas browser-backed history encodes `"/a b"` to `"/a%20b"` without
  // inspecting ambient `window.location`.
  if ("index" in router) {
    return false;
  }
  if (typeof router.encodeLocation !== "function") {
    return false;
  }
  try {
    return router.encodeLocation("/a b").pathname === "/a%20b";
  } catch {
    return false;
  }
}

function resolveDefaultOwnerFallbackScopeKey(
  routerScopeKey: object,
  targetWindow: Window | undefined,
): object {
  if (!targetWindow) return routerScopeKey;
  let isBrowserBacked = browserHistoryBackedRouters.get(routerScopeKey);
  if (isBrowserBacked === undefined) {
    isBrowserBacked = isBrowserHistoryBackedRouter(routerScopeKey);
    browserHistoryBackedRouters.set(routerScopeKey, isBrowserBacked);
  }
  return isBrowserBacked ? targetWindow.history : routerScopeKey;
}

function ensureRouterFallbackCleanupSubscription(
  router: {
    readonly state: {
      readonly historyAction: string;
      readonly location: {
        readonly hash: string;
        readonly key: string;
        readonly pathname: string;
        readonly search: string;
      };
      readonly navigation: {
        readonly historyAction?: string;
        readonly location?: {
          readonly hash: string;
          readonly pathname: string;
          readonly search: string;
        };
        readonly state: string;
      };
    };
    readonly subscribe: (
      fn: (state: {
        readonly historyAction: string;
        readonly location: {
          readonly hash: string;
          readonly key: string;
          readonly pathname: string;
          readonly search: string;
        };
        readonly navigation: {
          readonly historyAction?: string;
          readonly location?: {
            readonly hash: string;
            readonly pathname: string;
            readonly search: string;
          };
          readonly state: string;
        };
      }) => void,
    ) => () => void;
  },
  defaultScopeKey: object,
): void {
  if (routerFallbackCleanupSubscriptions.has(router)) {
    return;
  }
  routerFallbackCleanupSubscriptions.add(router);
  let lastCommitted: RouterCommittedLocationSnapshot = {
    hash: router.state.location.hash,
    key: router.state.location.key,
    pathname: router.state.location.pathname,
    search: router.state.location.search,
  };
  const isPopOrAmbiguousShift = (
    nav: {
      readonly historyAction?: string;
      readonly location?: {
        readonly hash: string;
        readonly pathname: string;
        readonly search: string;
      };
      readonly state: string;
    },
    committed: RouterCommittedLocationSnapshot,
  ): boolean =>
    nav.state !== "idle" &&
    (nav.historyAction === "POP" ||
      (nav.historyAction === undefined &&
        nav.location !== undefined &&
        (nav.location.pathname !== committed.pathname ||
          nav.location.search !== committed.search ||
          nav.location.hash !== committed.hash)));
  let historyPositionDiverged = isPopOrAmbiguousShift(
    router.state.navigation,
    lastCommitted,
  );
  router.subscribe((nextState) => {
    const nextLoc = nextState.location;
    const prev = lastCommitted;
    const locationChanged =
      nextLoc.key !== prev.key ||
      nextLoc.pathname !== prev.pathname ||
      nextLoc.search !== prev.search ||
      nextLoc.hash !== prev.hash;
    if (!locationChanged) {
      if (nextState.navigation.state === "idle") {
        historyPositionDiverged = false;
      } else if (isPopOrAmbiguousShift(nextState.navigation, prev)) {
        historyPositionDiverged = true;
      }
      return;
    }
    if (nextState.historyAction === "REPLACE" && !historyPositionDiverged) {
      const prevEntryKey = buildFallbackOwnershipEntryKey(
        prev.key,
        prev.pathname,
        prev.search,
      );
      if (prevEntryKey !== null) {
        const map =
          prev.key && prev.key !== "default"
            ? claimedKeyedUrlSearchOwners
            : claimedDefaultUrlSearchOwners.get(defaultScopeKey);
        map?.delete(prevEntryKey);
      }
    }
    historyPositionDiverged = false;
    lastCommitted = {
      hash: nextLoc.hash,
      key: nextLoc.key,
      pathname: nextLoc.pathname,
      search: nextLoc.search,
    };
  });
}

function getClaimedUrlSearchOwnerMap(
  defaultScopeKey: object,
  locationKey: string,
): Map<string, string> {
  if (locationKey && locationKey !== "default") {
    return claimedKeyedUrlSearchOwners;
  }
  let map = claimedDefaultUrlSearchOwners.get(defaultScopeKey);
  if (!map) {
    map = new Map<string, string>();
    claimedDefaultUrlSearchOwners.set(defaultScopeKey, map);
  }
  return map;
}

function readClaimedUrlSearchOwner(
  map: Map<string, string>,
  entryKey: string,
): GallerySearchOwner | null {
  const serialized = map.get(entryKey);
  if (serialized === undefined) return null;
  const parsed = deserializeGallerySearchOwner(serialized);
  if (parsed === null) {
    map.delete(entryKey);
    return null;
  }
  map.delete(entryKey);
  map.set(entryKey, serialized);
  return parsed;
}

function writeClaimedUrlSearchOwner(
  map: Map<string, string>,
  entryKey: string,
  owner: GallerySearchOwner,
): void {
  const maxEntries = getMaxClaimedUrlSearchOwners();
  if (map.has(entryKey)) {
    map.delete(entryKey);
  } else {
    while (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }
  map.set(entryKey, serializeGallerySearchOwner(owner));
}

function readLocationSearchOwner(state: unknown): GallerySearchOwner | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as Record<string, unknown>)[
    GALLERY_SEARCH_OWNER_STATE_KEY
  ];
  if (!candidate || typeof candidate !== "object") return null;
  const { authScopeKey, clientInstanceId, query, tenantId } = candidate as {
    readonly authScopeKey?: unknown;
    readonly clientInstanceId?: unknown;
    readonly query?: unknown;
    readonly tenantId?: unknown;
  };
  const normalizedClientInstanceId =
    typeof clientInstanceId === "string" && clientInstanceId.length > 0
      ? clientInstanceId
      : typeof clientInstanceId === "number" &&
          Number.isFinite(clientInstanceId)
        ? `legacy:${clientInstanceId}`
        : null;
  if (
    typeof authScopeKey !== "string" ||
    normalizedClientInstanceId === null ||
    typeof query !== "string" ||
    typeof tenantId !== "string"
  ) {
    return null;
  }
  return {
    authScopeKey,
    clientInstanceId: normalizedClientInstanceId,
    query: canonicalizeGallerySearchOwnerQuery(query),
    tenantId,
  };
}

function readLocationSearchOwnerStampNonce(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as Record<string, unknown>)[
    GALLERY_SEARCH_OWNER_STAMP_NONCE_KEY
  ];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : null;
}

function readLocationSearchSyncToken(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const candidate = (state as Record<string, unknown>)[
    GALLERY_SEARCH_SYNC_TOKEN_KEY
  ];
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : null;
}

function withLocationSearchOwner(
  currentState: unknown,
  owner: GallerySearchOwner | null,
  stampNonce?: string,
  searchSyncToken?: string,
): Record<string, unknown> | undefined {
  const base =
    currentState && typeof currentState === "object"
      ? { ...(currentState as Record<string, unknown>) }
      : {};
  if (owner) {
    base[GALLERY_SEARCH_OWNER_STATE_KEY] = owner;
    if (stampNonce !== undefined) {
      base[GALLERY_SEARCH_OWNER_STAMP_NONCE_KEY] = stampNonce;
    } else {
      delete base[GALLERY_SEARCH_OWNER_STAMP_NONCE_KEY];
    }
  } else {
    delete base[GALLERY_SEARCH_OWNER_STATE_KEY];
    delete base[GALLERY_SEARCH_OWNER_STAMP_NONCE_KEY];
  }
  if (searchSyncToken !== undefined) {
    base[GALLERY_SEARCH_SYNC_TOKEN_KEY] = searchSyncToken;
  } else {
    delete base[GALLERY_SEARCH_SYNC_TOKEN_KEY];
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

interface LibraryGalleryDerivedState {
  readonly accountId: string | undefined;
  readonly activeWindow: Window | undefined;
  readonly authScopeKey: string;
  readonly canonicalUrlQuery: string;
  readonly defaultOwnerFallbackScopeKey: object;
  readonly effectiveUrlQuery: string;
  readonly fallbackOwnerMap: Map<string, string> | null;
  readonly filters: {
    readonly hiddenOnly: boolean;
    readonly origin: GalleryUrlState["origin"];
    readonly query: string;
    readonly roomId: string;
  };
  readonly hiddenOnly: boolean;
  readonly instanceToken: object;
  readonly isForeignUrlQuery: boolean;
  readonly liveRouter: DataRouterLocationLike | null;
  readonly navigationIdentity: string;
  readonly origin: GalleryUrlState["origin"];
  readonly ownerToStamp: GallerySearchOwner | null;
  readonly pathSearchHash: string;
  readonly queryClientId: string;
  readonly roomId: string;
  readonly searchOwnershipEntryKey: string;
  readonly searchParams: URLSearchParams;
  readonly setSearchParams: ReturnType<typeof useSearchParams>[1];
  readonly sourceOwnerStampEntryKey: string;
  readonly stateOwner: GallerySearchOwner | null;
  readonly tenantId: string;
}

export function LibraryGalleryView({
  tenantId,
}: {
  readonly tenantId: string;
}) {
  const [instanceToken] = useState(() => ({}));
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const identityQuery = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identityQuery.data?.account.id;
  const authScopeKey = useGalleryAuthScope(queryClient, tenantId);
  const liveRouter = dataRouterContext?.router ?? null;
  const routerScopeKey: object =
    dataRouterContext?.router ?? navigationContext.navigator;
  const activeWindow =
    dataRouterContext?.router.window ??
    (typeof window !== "undefined" ? window : undefined);
  const queryClientId = getQueryClientInstanceId(queryClient);

  // URL search params are the single source of truth for origin, room, q, and hidden.
  const urlState = useMemo(
    () => parseGalleryUrlState(searchParams),
    [searchParams],
  );
  const { hiddenOnly, origin, query: urlQuery, roomId } = urlState;
  const canonicalUrlQuery = urlQuery
    ? canonicalizeGallerySearchOwnerQuery(urlQuery)
    : "";
  const pathSearchHash = `${location.pathname}${location.search}${location.hash}`;
  const navigationIdentity = `${location.key}|${location.pathname}|${location.search}`;
  const sourceOwnerStampEntryKey = `${location.key}|${location.pathname}|${location.search}|${location.hash}`;
  const searchOwnershipEntryKey = `${location.key}|${location.pathname}|${canonicalUrlQuery}`;

  // Persistent cross-mount URL search ownership (location.state primary +
  // two-tier leak-free fallback map) synchronously masks any `q` owned by
  // another account, tenant, or QueryClient/runtime lifetime BEFORE building
  // gallery filters — zero cross-scope `GET ?q=` even across interrupted stamps,
  // Back-after-switch, reloads, fresh QueryClients, >200 deep links, or remounts.
  const rawStateOwner = readLocationSearchOwner(location.state);
  const stateOwner =
    canonicalUrlQuery &&
    rawStateOwner !== null &&
    rawStateOwner.query === canonicalUrlQuery
      ? rawStateOwner
      : null;
  const isLiveSelfStampMatch = isLiveSelfStampOfCurrentLocation(
    liveRouter,
    location,
    instanceToken,
  );
  const isSupersededLocation = isLiveRouterLocationSuperseded(
    liveRouter,
    location,
    instanceToken,
  );
  const liveSelfStampOwner =
    canonicalUrlQuery && isLiveSelfStampMatch && liveRouter !== null
      ? readLocationSearchOwner(liveRouter.state.location.state)
      : null;
  const effectiveStateOwner =
    stateOwner ??
    (liveSelfStampOwner !== null &&
    liveSelfStampOwner.query === canonicalUrlQuery
      ? liveSelfStampOwner
      : null);
  const defaultOwnerFallbackScopeKey = resolveDefaultOwnerFallbackScopeKey(
    routerScopeKey,
    activeWindow,
  );
  const fallbackOwnerMap =
    canonicalUrlQuery && !isSupersededLocation
      ? getClaimedUrlSearchOwnerMap(defaultOwnerFallbackScopeKey, location.key)
      : null;
  let isForeignUrlQuery = false;
  let ownerToStamp: GallerySearchOwner | null = null;
  if (canonicalUrlQuery && !isSupersededLocation && fallbackOwnerMap !== null) {
    let owner: GallerySearchOwner | null = effectiveStateOwner;
    if (owner !== null) {
      fallbackOwnerMap.delete(searchOwnershipEntryKey);
    } else {
      owner = readClaimedUrlSearchOwner(
        fallbackOwnerMap,
        searchOwnershipEntryKey,
      );
      if (owner === null) {
        owner = {
          authScopeKey,
          clientInstanceId: queryClientId,
          query: canonicalUrlQuery,
          tenantId,
        };
        writeClaimedUrlSearchOwner(
          fallbackOwnerMap,
          searchOwnershipEntryKey,
          owner,
        );
      }
    }
    const isAllowedOwner =
      owner.clientInstanceId === queryClientId &&
      owner.tenantId === tenantId &&
      (owner.authScopeKey === authScopeKey ||
        isDirectUnresolvedToFirstResolvedScope(
          queryClient,
          tenantId,
          owner.authScopeKey,
        ));
    isForeignUrlQuery = !isAllowedOwner;
    if (isAllowedOwner && effectiveStateOwner === null) {
      ownerToStamp = owner;
    }
  }
  const effectiveUrlQuery =
    isForeignUrlQuery || isSupersededLocation ? "" : canonicalUrlQuery;

  const filters = useMemo(
    () => ({
      hiddenOnly,
      origin,
      query: effectiveUrlQuery,
      roomId,
    }),
    [effectiveUrlQuery, hiddenOnly, origin, roomId],
  );

  // Live supersession gate on EVERY render (including initial mount and keyed
  // remount) so superseded trees never claim fallback ownership or fire gallery GETs.
  if (isSupersededLocation) {
    return null;
  }

  return (
    <LibraryGalleryQueryHost
      accountId={accountId}
      activeWindow={activeWindow}
      authScopeKey={authScopeKey}
      canonicalUrlQuery={canonicalUrlQuery}
      defaultOwnerFallbackScopeKey={defaultOwnerFallbackScopeKey}
      effectiveUrlQuery={effectiveUrlQuery}
      fallbackOwnerMap={fallbackOwnerMap}
      filters={filters}
      hiddenOnly={hiddenOnly}
      instanceToken={instanceToken}
      isForeignUrlQuery={isForeignUrlQuery}
      liveRouter={liveRouter}
      navigationIdentity={navigationIdentity}
      origin={origin}
      ownerToStamp={ownerToStamp}
      pathSearchHash={pathSearchHash}
      queryClientId={queryClientId}
      roomId={roomId}
      searchOwnershipEntryKey={searchOwnershipEntryKey}
      searchParams={searchParams}
      setSearchParams={setSearchParams}
      sourceOwnerStampEntryKey={sourceOwnerStampEntryKey}
      stateOwner={stateOwner}
      tenantId={tenantId}
    />
  );
}

// Stateless supersession gate strictly ABOVE useLibraryGallery so leaving the
// gallery subscribes directly to liveRouter via useSyncExternalStore and
// unmounts LibraryGalleryQueryRunner (and its InfiniteQueryObserver) even
// before React Router's LocationContext re-renders the stale route tree.
function LibraryGalleryQueryHost(props: LibraryGalleryDerivedState) {
  const { instanceToken, liveRouter } = props;
  const location = useLocation();
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!liveRouter) return () => {};
      return liveRouter.subscribe(onStoreChange);
    },
    [liveRouter],
  );
  const getLeavingSnapshot = useCallback(
    () => isLiveRouterLeavingGallery(liveRouter, location),
    [liveRouter, location],
  );
  const isLeavingGallery = useSyncExternalStore(
    subscribe,
    getLeavingSnapshot,
    getLeavingSnapshot,
  );
  if (
    isLeavingGallery ||
    isLiveRouterLocationSuperseded(liveRouter, location, instanceToken)
  ) {
    return null;
  }
  return <LibraryGalleryQueryRunner {...props} />;
}

function LibraryGalleryQueryRunner(props: LibraryGalleryDerivedState) {
  const gallery = useLibraryGallery(props.tenantId, props.filters);
  return <LibraryGalleryViewContent {...props} gallery={gallery} />;
}

function useLibraryGalleryController({
  accountId,
  activeWindow,
  authScopeKey,
  canonicalUrlQuery,
  defaultOwnerFallbackScopeKey,
  effectiveUrlQuery,
  fallbackOwnerMap,
  gallery,
  hiddenOnly,
  instanceToken,
  isForeignUrlQuery,
  liveRouter,
  navigationIdentity,
  origin,
  ownerToStamp,
  pathSearchHash,
  queryClientId,
  roomId,
  searchOwnershipEntryKey,
  searchParams,
  setSearchParams,
  sourceOwnerStampEntryKey,
  stateOwner,
  tenantId,
}: LibraryGalleryDerivedState & {
  readonly gallery: ReturnType<typeof useLibraryGallery>;
}) {
  const t = useT();
  const dataRouterContext = useContext(UNSAFE_DataRouterContext);
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const clientId = getObjectIdentity(client);
  const sessionKey = `${authScopeKey}::c${clientId}::q${queryClientId}`;
  const bridgedOriginScopeKey = getBridgedUnresolvedOriginScopeKey(
    queryClient,
    tenantId,
    authScopeKey,
  );
  const bridgedOriginSessionKey =
    bridgedOriginScopeKey !== null
      ? `${bridgedOriginScopeKey}::c${clientId}::q${queryClientId}`
      : null;
  const isCurrentSessionClearing = useGalleryClearPending(
    queryClient,
    authScopeKey,
  );
  const isSupersededLocation = isLiveRouterLocationSuperseded(
    liveRouter,
    location,
    instanceToken,
  );
  const nonQueryLocationKey = `${location.pathname}|${buildNonQuerySearchSignature(location.search)}|${location.hash}`;
  const pendingSelfStamp = pendingSelfOwnerStamps.get(instanceToken) ?? null;
  const pendingSearchSync = pendingSearchSyncs.get(instanceToken) ?? null;
  const activePendingOwnSearch = getActivePendingOwnSearchSync(
    liveRouter,
    location,
    instanceToken,
  );
  const effectiveSearchTargetQuery =
    activePendingOwnSearch !== null
      ? activePendingOwnSearch.targetQuery
      : effectiveUrlQuery;
  const isPendingUnrelatedNavigation = hasUnrelatedPendingNavigation(
    liveRouter,
    location,
    pendingSelfStamp?.nonce ?? null,
  );
  const isPendingUnrelatedNavigationForSearch = hasUnrelatedPendingNavigation(
    liveRouter,
    location,
    pendingSelfStamp?.nonce ?? null,
    instanceToken,
  );

  // Draft search input preserves typed text across cold unresolved -> first
  // resolved hydration, nonce-matched self-triggered owner stamps, and this
  // instance's single-use token- and target-URL-matched debounced search
  // replacements (canonical non-q params), while synchronously resetting on ANY
  // external navigation identity change (including Back/Forward, tab/room/origin
  // switches, state-cloning external REPLACEs, or Clear).
  const incomingStampNonce = readLocationSearchOwnerStampNonce(location.state);
  const isSelfOwnerStampTransition =
    pendingSelfStamp !== null &&
    incomingStampNonce !== null &&
    pendingSelfStamp.nonce === incomingStampNonce &&
    pendingSelfStamp.pathSearchHash === pathSearchHash &&
    !isForeignUrlQuery;
  const [searchDraftState, setSearchDraftState] = useState<{
    readonly authScopeKey: string;
    readonly clientId: number;
    readonly queryClientId: string;
    readonly syncedNavigationIdentity: string;
    readonly syncedNonQueryLocationKey: string;
    readonly tenantId: string;
    readonly value: string;
  }>(() => ({
    authScopeKey,
    clientId,
    queryClientId,
    syncedNavigationIdentity: navigationIdentity,
    syncedNonQueryLocationKey: nonQueryLocationKey,
    tenantId,
    value: effectiveUrlQuery,
  }));
  const isSelfSearchSyncTransition =
    navigationType === "REPLACE" &&
    !isForeignUrlQuery &&
    pendingSearchSync !== null &&
    (liveRouter !== null
      ? pendingSearchSync.phase === "committed" &&
        location.key === pendingSearchSync.committedKey
      : pendingSearchSync.phase === "pending") &&
    readLocationSearchSyncToken(location.state) === pendingSearchSync.token &&
    pathSearchHash === pendingSearchSync.expectedTargetUrl &&
    pendingSearchSync.nonQueryLocationKey === nonQueryLocationKey &&
    searchDraftState.syncedNonQueryLocationKey === nonQueryLocationKey;
  const isSameDraftScope =
    searchDraftState.tenantId === tenantId &&
    searchDraftState.clientId === clientId &&
    searchDraftState.queryClientId === queryClientId &&
    (searchDraftState.authScopeKey === authScopeKey ||
      isDirectUnresolvedToFirstResolvedScope(
        queryClient,
        tenantId,
        searchDraftState.authScopeKey,
      ));
  const isDraftStale =
    !isSameDraftScope ||
    (!isSelfOwnerStampTransition &&
      !isSelfSearchSyncTransition &&
      searchDraftState.syncedNavigationIdentity !== navigationIdentity);
  if (isDraftStale) {
    setSearchDraftState({
      authScopeKey,
      clientId,
      queryClientId,
      syncedNavigationIdentity: navigationIdentity,
      syncedNonQueryLocationKey: nonQueryLocationKey,
      tenantId,
      value: effectiveUrlQuery,
    });
  } else if (
    searchDraftState.authScopeKey !== authScopeKey ||
    searchDraftState.syncedNavigationIdentity !== navigationIdentity ||
    searchDraftState.syncedNonQueryLocationKey !== nonQueryLocationKey
  ) {
    setSearchDraftState({
      ...searchDraftState,
      authScopeKey,
      syncedNavigationIdentity: navigationIdentity,
      syncedNonQueryLocationKey: nonQueryLocationKey,
    });
  }
  const searchDraft = isDraftStale ? effectiveUrlQuery : searchDraftState.value;

  // Session-scoped transient UI states automatically reset on tenant, account,
  // session ID, client, queryClient, or auth-generation change.
  const [lightboxState, setLightboxState] = useState<{
    readonly sessionKey: string;
    readonly versionId: string | null;
  }>(() => ({ sessionKey, versionId: null }));
  const lightboxVersionId =
    lightboxState.sessionKey === sessionKey ? lightboxState.versionId : null;

  const [clearDialogSession, setClearDialogSession] = useState<{
    readonly open: boolean;
    readonly sessionKey: string;
  }>(() => ({ open: false, sessionKey }));
  if (clearDialogSession.sessionKey !== sessionKey) {
    setClearDialogSession({ open: false, sessionKey });
  }
  const clearDialogOpen =
    clearDialogSession.sessionKey === sessionKey && clearDialogSession.open;

  const [restoreErrorState, setRestoreErrorState] = useState<{
    readonly message: string | null;
    readonly sessionKey: string;
  }>(() => ({ message: null, sessionKey }));
  const restoreError =
    restoreErrorState.sessionKey === sessionKey
      ? restoreErrorState.message
      : null;

  const [restoringVersionsState, setRestoringVersionsState] = useState<{
    readonly ids: ReadonlySet<string>;
    readonly sessionKey: string;
  }>(() => ({ ids: new Set<string>(), sessionKey }));
  const restoringVersionIds = useMemo(
    () =>
      restoringVersionsState.sessionKey === sessionKey ||
      (bridgedOriginSessionKey !== null &&
        restoringVersionsState.sessionKey === bridgedOriginSessionKey)
        ? restoringVersionsState.ids
        : new Set<string>(),
    [bridgedOriginSessionKey, restoringVersionsState, sessionKey],
  );

  // Refs guarding cross-session & logout Undo isolation, debounce timers, and bulk restore locks.
  const activeTenantIdRef = useRef(tenantId);
  const activeAccountIdRef = useRef(accountId);
  const activeClientRef = useRef(client);
  const activeAuthScopeKeyRef = useRef(authScopeKey);
  const activeSessionKeyRef = useRef(sessionKey);
  const activeHiddenOnlyRef = useRef(hiddenOnly);
  const scopeEpochRef = useRef(0);
  const authEpochRef = useRef(0);
  const activeUndoToastIdsRef = useRef<Set<string>>(new Set());
  const hideInFlightKeysRef = useRef<Set<string>>(new Set());
  const restoreInFlightKeysRef = useRef<Set<string>>(new Set());
  const restoreAllInFlightKeysRef = useRef<Set<string>>(new Set());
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
  // tenantId, sessionKey, client, queryClient, or auth generation changes
  // (initial identity hydration keeps the same authScopeKey and sessionKey).
  useLayoutEffect(() => {
    activeTenantIdRef.current = tenantId;
    activeClientRef.current = client;
    activeAuthScopeKeyRef.current = authScopeKey;
    activeSessionKeyRef.current = sessionKey;
    return () => {
      scopeEpochRef.current += 1;
      dismissAllGalleryUndoToasts();
      clearPendingSearchTimer();
    };
  }, [
    authScopeKey,
    clearPendingSearchTimer,
    client,
    dismissAllGalleryUndoToasts,
    sessionKey,
    tenantId,
  ]);

  useLayoutEffect(() => {
    activeAccountIdRef.current = accountId;
  }, [accountId]);

  // Dismiss any visible Undo toasts immediately when a Clear POST succeeds for
  // this authenticated (queryClient, authScopeKey), even before refresh completes.
  useEffect(
    () =>
      subscribeGalleryClearNotification(queryClient, authScopeKey, () => {
        dismissAllGalleryUndoToasts();
      }),
    [authScopeKey, dismissAllGalleryUndoToasts, queryClient],
  );

  useEffect(() => {
    mountedRef.current = true;
    const hideInFlightKeys = hideInFlightKeysRef.current;
    const restoreInFlightKeys = restoreInFlightKeysRef.current;
    const restoreAllInFlightKeys = restoreAllInFlightKeysRef.current;
    return () => {
      mountedRef.current = false;
      hideInFlightKeys.clear();
      restoreInFlightKeys.clear();
      restoreAllInFlightKeys.clear();
    };
  }, []);

  // Invalidate pending Undo actions immediately on explicit sign-out or session expiry.
  useEffect(() => {
    const handleAuthBoundary = () => {
      authEpochRef.current += 1;
      invalidateGalleryUndoTokensForScope(
        queryClient,
        activeAuthScopeKeyRef.current,
      );
      dismissAllGalleryUndoToasts();
    };
    const unsubscribeSignOut = subscribeTeamHubSignOut(handleAuthBoundary);
    const unsubscribeAuthSignals =
      teamHubAuthenticationSignals.subscribe(handleAuthBoundary);
    return () => {
      unsubscribeSignOut();
      unsubscribeAuthSignals();
    };
  }, [dismissAllGalleryUndoToasts, queryClient]);

  const setLightboxVersionId = useCallback(
    (versionId: string | null) => {
      setLightboxState({ sessionKey, versionId });
    },
    [sessionKey],
  );

  const setClearDialogOpen = useCallback(
    (open: boolean) => {
      setClearDialogSession({ open, sessionKey });
    },
    [sessionKey],
  );

  const setRestoreError = useCallback(
    (message: string | null) => {
      setRestoreErrorState({ message, sessionKey });
    },
    [sessionKey],
  );

  const updateUrlState = useCallback(
    (
      patch: Partial<GalleryUrlState>,
      options?: { readonly isSearchSync?: boolean },
    ) => {
      if (isLiveRouterLocationSuperseded(liveRouter, location, instanceToken)) {
        return;
      }
      const effectivePatch: Partial<GalleryUrlState> =
        isForeignUrlQuery && patch.query === undefined
          ? { ...patch, query: "" }
          : patch;
      const currentUrl = parseGalleryUrlState(searchParams);
      const nextUrl: GalleryUrlState = { ...currentUrl, ...effectivePatch };
      const canonicalParams = buildGallerySearchParams(searchParams, nextUrl);
      const canonicalQuery = canonicalizeGallerySearchOwnerQuery(
        parseGalleryUrlState(canonicalParams).query,
      );
      const nextOwner: GallerySearchOwner | null = canonicalQuery
        ? {
            authScopeKey,
            clientInstanceId: queryClientId,
            query: canonicalQuery,
            tenantId,
          }
        : null;
      const serializedSearch = canonicalParams.toString();
      const targetSearch = serializedSearch ? `?${serializedSearch}` : "";
      const hadPendingSearchSync = pendingSearchSyncs.has(instanceToken);
      let searchSyncToken: string | undefined;
      if (options?.isSearchSync) {
        searchSyncToken = createOwnerStampNonce();
        pendingSearchSyncs.set(instanceToken, {
          expectedTargetUrl: `${location.pathname}${targetSearch}${location.hash}`,
          nonQueryLocationKey: `${location.pathname}|${buildNonQuerySearchSignature(targetSearch)}|${location.hash}`,
          phase: "pending",
          sourceNavigationIdentity: navigationIdentity,
          targetQuery: canonicalQuery,
          token: searchSyncToken,
        });
      } else {
        pendingSearchSyncs.delete(instanceToken);
      }
      const nextState = withLocationSearchOwner(
        location.state,
        nextOwner,
        undefined,
        searchSyncToken,
      );
      if (options?.isSearchSync || hadPendingSearchSync) {
        void navigate(
          {
            hash: location.hash,
            pathname: location.pathname,
            search: targetSearch,
          },
          { replace: true, state: nextState },
        );
        return;
      }
      setSearchParams(
        (previous) => {
          const current = parseGalleryUrlState(previous);
          const next: GalleryUrlState = { ...current, ...effectivePatch };
          const updated = buildGallerySearchParams(previous, next);
          return updated.toString() === previous.toString()
            ? previous
            : updated;
        },
        { replace: true, state: nextState },
      );
    },
    [
      authScopeKey,
      instanceToken,
      isForeignUrlQuery,
      liveRouter,
      location,
      navigate,
      navigationIdentity,
      queryClientId,
      searchParams,
      setSearchParams,
      tenantId,
    ],
  );

  const latestUpdateUrlStateRef = useRef(updateUrlState);
  const latestNavigationIdentityRef = useRef(navigationIdentity);
  useLayoutEffect(() => {
    activeHiddenOnlyRef.current = hiddenOnly;
    latestUpdateUrlStateRef.current = updateUrlState;
    if (latestNavigationIdentityRef.current !== navigationIdentity) {
      latestNavigationIdentityRef.current = navigationIdentity;
      clearPendingSearchTimer();
    }
  }, [clearPendingSearchTimer, hiddenOnly, navigationIdentity, updateUrlState]);

  // Register an idempotent router-lifecycle subscriber (WeakMap-tracked per
  // DataRouter, holding only primitive strings + defaultScopeKey) BEFORE any
  // stamp/clear replaces run so overwritten REPLACE entries are reclaimed even
  // when a replacement unmounts LibraryGalleryView (e.g. replacing to /chat),
  // while PUSH and POP never delete reachable fallback ownership.
  useLayoutEffect(() => {
    if (dataRouterContext?.router) {
      ensureRouterFallbackCleanupSubscription(
        dataRouterContext.router,
        defaultOwnerFallbackScopeKey,
      );
    }
  }, [dataRouterContext, defaultOwnerFallbackScopeKey]);

  // Synchronously bind each pending search-sync token to its exact committed
  // router location.key (K1) inside liveRouter.subscribe and invalidate it on
  // ANY subsequent router transition (even a batched same-URL cloned-state
  // REPLACE K1 -> K2 occurring before React commits K1).
  useLayoutEffect(() => {
    if (!liveRouter) return;
    return liveRouter.subscribe((nextState) => {
      const current = pendingSearchSyncs.get(instanceToken);
      if (!current) return;
      if (nextState.navigation.state !== "idle") {
        if (
          current.phase === "committed" &&
          !current.sawNavigationAfterCommit
        ) {
          pendingSearchSyncs.set(instanceToken, {
            ...current,
            sawNavigationAfterCommit: true,
          });
        }
        return;
      }
      const liveLoc = nextState.location;
      const liveUrl = `${liveLoc.pathname}${liveLoc.search}${liveLoc.hash}`;
      if (current.phase === "pending") {
        if (
          nextState.historyAction === "REPLACE" &&
          readLocationSearchSyncToken(liveLoc.state) === current.token &&
          liveUrl === current.expectedTargetUrl
        ) {
          pendingSearchSyncs.set(instanceToken, {
            committedKey: liveLoc.key,
            expectedTargetUrl: current.expectedTargetUrl,
            nonQueryLocationKey: current.nonQueryLocationKey,
            phase: "committed",
            sawNavigationAfterCommit: false,
            sourceNavigationIdentity: current.sourceNavigationIdentity,
            token: current.token,
          });
        } else {
          pendingSearchSyncs.delete(instanceToken);
        }
        return;
      }
      if (
        current.sawNavigationAfterCommit ||
        liveLoc.key !== current.committedKey ||
        liveUrl !== current.expectedTargetUrl ||
        nextState.historyAction !== "REPLACE"
      ) {
        pendingSearchSyncs.delete(instanceToken);
      }
    });
  }, [instanceToken, liveRouter]);

  // Consume any pending self-stamp nonce, foreign-clear record, and dispatched-stamp
  // dedup record once the target location commits (or if a different navigation
  // supersedes them). For DataRouters, the router-lifecycle subscriber handles
  // exact per-transition REPLACE reclamation so batched PUSH + REPLACE never
  // deletes a still-reachable PUSH source; here we only delete on nonce-confirmed
  // self-stamps (or non-DataRouter REPLACE).
  const hasStateOwner = stateOwner !== null;
  useLayoutEffect(() => {
    const pending = pendingSelfOwnerStamps.get(instanceToken);
    if (
      pending &&
      (isSelfOwnerStampTransition ||
        pending.pathSearchHash !== pathSearchHash ||
        pending.sourceNavigationIdentity !== navigationIdentity)
    ) {
      if (
        isSelfOwnerStampTransition ||
        (liveRouter === null &&
          navigationType === "REPLACE" &&
          pending.sourceNavigationIdentity !== navigationIdentity)
      ) {
        pending.sourceFallbackMap.delete(pending.sourceOwnershipEntryKey);
      }
      pendingSelfOwnerStamps.delete(instanceToken);
    }
    const pendingClear = pendingForeignSearchClears.get(instanceToken);
    if (pendingClear && !isForeignUrlQuery) {
      if (
        liveRouter === null &&
        canonicalUrlQuery === "" &&
        navigationType === "REPLACE" &&
        location.pathname === pendingClear.pathname
      ) {
        pendingClear.fallbackMap.delete(pendingClear.entryKey);
      }
      pendingForeignSearchClears.delete(instanceToken);
    }
    const dispatched = dispatchedOwnerStamps.get(instanceToken);
    if (
      dispatched &&
      (hasStateOwner || dispatched.entryKey !== sourceOwnerStampEntryKey)
    ) {
      dispatchedOwnerStamps.delete(instanceToken);
    }
    const pendingSearch = pendingSearchSyncs.get(instanceToken);
    if (
      pendingSearch &&
      (isSelfSearchSyncTransition ||
        pendingSearch.sourceNavigationIdentity !== navigationIdentity ||
        (liveRouter !== null &&
          liveRouter.state.navigation.state === "idle" &&
          pendingSearch.phase === "pending"))
    ) {
      pendingSearchSyncs.delete(instanceToken);
    }
  }, [
    canonicalUrlQuery,
    hasStateOwner,
    instanceToken,
    isForeignUrlQuery,
    isSelfOwnerStampTransition,
    isSelfSearchSyncTransition,
    liveRouter,
    location.pathname,
    navigationIdentity,
    navigationType,
    pathSearchHash,
    sourceOwnerStampEntryKey,
  ]);

  // Persist legitimately claimed stateless deep-link ownership into
  // location.state (keyed by location.key so consecutive identical PUSHes each
  // get stamped) with an explicit stampNonce correlating ONLY self-triggered
  // replaces and per-instance dedup so StrictMode emits strictly 1 replace.
  const stampOwnerAuthScopeKey = ownerToStamp?.authScopeKey ?? null;
  const stampOwnerClientInstanceId = ownerToStamp?.clientInstanceId ?? null;
  const stampOwnerQuery = ownerToStamp?.query ?? null;
  const stampOwnerTenantId = ownerToStamp?.tenantId ?? null;
  useLayoutEffect(() => {
    if (
      isLiveRouterLocationSuperseded(liveRouter, location) ||
      isPendingUnrelatedNavigation ||
      hasUnrelatedPendingNavigation(
        liveRouter,
        location,
        pendingSelfOwnerStamps.get(instanceToken)?.nonce ?? null,
      ) ||
      fallbackOwnerMap === null ||
      stampOwnerAuthScopeKey === null ||
      stampOwnerClientInstanceId === null ||
      stampOwnerQuery === null ||
      stampOwnerTenantId === null
    ) {
      return;
    }
    const ownerSignature = `${stampOwnerClientInstanceId}|${stampOwnerTenantId}|${stampOwnerAuthScopeKey}|${stampOwnerQuery}`;
    const alreadyDispatched = dispatchedOwnerStamps.get(instanceToken);
    if (
      alreadyDispatched &&
      alreadyDispatched.entryKey === sourceOwnerStampEntryKey &&
      alreadyDispatched.ownerSignature === ownerSignature
    ) {
      return;
    }
    dispatchedOwnerStamps.set(instanceToken, {
      entryKey: sourceOwnerStampEntryKey,
      ownerSignature,
    });
    const stampNonce = createOwnerStampNonce();
    pendingSelfOwnerStamps.set(instanceToken, {
      nonce: stampNonce,
      pathSearchHash,
      sourceFallbackMap: fallbackOwnerMap,
      sourceNavigationIdentity: navigationIdentity,
      sourceOwnershipEntryKey: searchOwnershipEntryKey,
    });
    const navResult = navigate(
      {
        hash: location.hash,
        pathname: location.pathname,
        search: location.search,
      },
      {
        replace: true,
        state: withLocationSearchOwner(
          location.state,
          {
            authScopeKey: stampOwnerAuthScopeKey,
            clientInstanceId: stampOwnerClientInstanceId,
            query: stampOwnerQuery,
            tenantId: stampOwnerTenantId,
          },
          stampNonce,
        ),
      },
    );
    const releaseIfStampCommitted = () => {
      const committedState =
        liveRouter?.state.location.state ??
        (activeWindow
          ? (
              activeWindow.history.state as {
                readonly usr?: unknown;
              } | null
            )?.usr
          : undefined);
      if (readLocationSearchOwnerStampNonce(committedState) === stampNonce) {
        fallbackOwnerMap.delete(searchOwnershipEntryKey);
      }
    };
    releaseIfStampCommitted();
    void Promise.resolve(navResult).then(releaseIfStampCommitted);
  }, [
    activeWindow,
    fallbackOwnerMap,
    instanceToken,
    isPendingUnrelatedNavigation,
    liveRouter,
    location,
    navigate,
    navigationIdentity,
    pathSearchHash,
    searchOwnershipEntryKey,
    sourceOwnerStampEntryKey,
    stampOwnerAuthScopeKey,
    stampOwnerClientInstanceId,
    stampOwnerQuery,
    stampOwnerTenantId,
  ]);

  // Clear any foreign cross-scope `q` param from the URL once the replacement
  // scope commits (filters already suppressed it synchronously during render).
  useLayoutEffect(() => {
    if (
      isForeignUrlQuery &&
      !isLiveRouterLocationSuperseded(liveRouter, location, instanceToken) &&
      !isPendingUnrelatedNavigation &&
      !hasUnrelatedPendingNavigation(
        liveRouter,
        location,
        pendingSelfOwnerStamps.get(instanceToken)?.nonce ?? null,
      )
    ) {
      if (fallbackOwnerMap !== null) {
        pendingForeignSearchClears.set(instanceToken, {
          entryKey: searchOwnershipEntryKey,
          fallbackMap: fallbackOwnerMap,
          pathname: location.pathname,
        });
      }
      latestUpdateUrlStateRef.current({ query: "" });
      if (fallbackOwnerMap !== null) {
        const liveState = liveRouter?.state;
        const liveLocation = liveState?.location;
        if (
          liveState?.historyAction === "REPLACE" &&
          liveLocation &&
          liveLocation.pathname === location.pathname &&
          parseGalleryUrlState(new URLSearchParams(liveLocation.search))
            .query === ""
        ) {
          fallbackOwnerMap.delete(searchOwnershipEntryKey);
        }
      }
    }
  }, [
    fallbackOwnerMap,
    instanceToken,
    isForeignUrlQuery,
    isPendingUnrelatedNavigation,
    liveRouter,
    location,
    navigationIdentity,
    searchOwnershipEntryKey,
    sessionKey,
  ]);

  // Schedule debounced search updates declaratively so a pending draft typed
  // before cold /v0/me hydration cleanly reschedules after first hydration,
  // and newer search edits (including reverting back to the committed query)
  // can supersede this instance's own pending search REPLACE.
  useEffect(() => {
    if (isSupersededLocation || isPendingUnrelatedNavigationForSearch) {
      return;
    }
    const canonicalDraftQuery =
      canonicalizeGallerySearchOwnerQuery(searchDraft);
    if (canonicalDraftQuery === effectiveSearchTargetQuery) {
      return;
    }
    clearPendingSearchTimer();
    const scheduledScopeEpoch = scopeEpochRef.current;
    const scheduledNavigationIdentity = navigationIdentity;
    const scheduledLocation = {
      hash: location.hash,
      pathname: location.pathname,
      search: location.search,
    };
    searchDebounceTimerRef.current = window.setTimeout(() => {
      searchDebounceTimerRef.current = null;
      if (
        scopeEpochRef.current !== scheduledScopeEpoch ||
        latestNavigationIdentityRef.current !== scheduledNavigationIdentity
      ) {
        return;
      }
      if (
        hasUnrelatedPendingNavigation(
          liveRouter,
          scheduledLocation,
          pendingSelfOwnerStamps.get(instanceToken)?.nonce ?? null,
          instanceToken,
        )
      ) {
        return;
      }
      latestUpdateUrlStateRef.current(
        { query: canonicalDraftQuery },
        { isSearchSync: true },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearPendingSearchTimer();
    };
  }, [
    authScopeKey,
    clearPendingSearchTimer,
    effectiveSearchTargetQuery,
    instanceToken,
    isPendingUnrelatedNavigationForSearch,
    isSupersededLocation,
    liveRouter,
    location.hash,
    location.pathname,
    location.search,
    navigationIdentity,
    searchDraft,
    sessionKey,
  ]);

  const handleSearchChange = useCallback(
    (nextValue: string) => {
      if (isLiveRouterLocationSuperseded(liveRouter, location, instanceToken)) {
        return;
      }
      setSearchDraftState({
        authScopeKey,
        clientId,
        queryClientId,
        syncedNavigationIdentity: navigationIdentity,
        syncedNonQueryLocationKey: nonQueryLocationKey,
        tenantId,
        value: nextValue,
      });
    },
    [
      authScopeKey,
      clientId,
      instanceToken,
      liveRouter,
      location,
      navigationIdentity,
      nonQueryLocationKey,
      queryClientId,
      tenantId,
    ],
  );

  const handleClearSearch = useCallback(() => {
    clearPendingSearchTimer();
    setSearchDraftState({
      authScopeKey,
      clientId,
      queryClientId,
      syncedNavigationIdentity: navigationIdentity,
      syncedNonQueryLocationKey: nonQueryLocationKey,
      tenantId,
      value: "",
    });
    updateUrlState({ query: "" });
  }, [
    authScopeKey,
    clearPendingSearchTimer,
    clientId,
    navigationIdentity,
    nonQueryLocationKey,
    queryClientId,
    tenantId,
    updateUrlState,
  ]);

  const {
    clearMutation,
    hiddenCount,
    hideMutation,
    isHiddenCountStale,
    isRestoringAll,
    items,
    query,
    restoreAllMutation,
    restoreMutation,
    rooms,
    totalCount,
  } = gallery;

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
    async (item: TeamHubLibraryGalleryItem): Promise<void> => {
      const originTenantId = tenantId;
      const originAuthScopeKey = getCurrentGalleryScopeKey(
        queryClient,
        originTenantId,
      );
      const originSessionKey = sessionKey;
      const versionId = item.document_version_id;
      const restoreLockKey = `${originSessionKey}::${versionId}`;
      const bridgedRestoreLockKey =
        bridgedOriginSessionKey !== null
          ? `${bridgedOriginSessionKey}::${versionId}`
          : null;
      if (
        restoreInFlightKeysRef.current.has(restoreLockKey) ||
        (bridgedRestoreLockKey !== null &&
          restoreInFlightKeysRef.current.has(bridgedRestoreLockKey))
      ) {
        return;
      }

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
      restoreInFlightKeysRef.current.add(restoreLockKey);
      setRestoringVersionsState((current) => {
        const next = new Set(
          current.sessionKey === originSessionKey ? current.ids : [],
        );
        next.add(versionId);
        return { ids: next, sessionKey: originSessionKey };
      });

      const isStillActiveScope = () =>
        mountedRef.current &&
        getCurrentGalleryScopeKey(queryClient, originTenantId) ===
          originAuthScopeKey &&
        activeSessionKeyRef.current === originSessionKey &&
        activeTenantIdRef.current === originTenantId &&
        authEpochRef.current === originAuthEpoch &&
        scopeEpochRef.current === originScopeEpoch;

      try {
        await restoreMutation.mutateAsync({
          documentVersionId: versionId,
          item,
          originScopeKey: originAuthScopeKey,
          targetTenantId: originTenantId,
        });
        if (!isStillActiveScope()) return;
        showToast({ message: t(m.restoredToast), tone: "success" });
        if (
          wasLastHiddenItem &&
          activeHiddenOnlyRef.current &&
          !hasUnrelatedPendingNavigation(
            liveRouter,
            {
              hash: location.hash,
              pathname: location.pathname,
              search: location.search,
            },
            pendingSelfOwnerStamps.get(instanceToken)?.nonce ?? null,
          )
        ) {
          setLightboxVersionId(null);
          latestUpdateUrlStateRef.current({ hiddenOnly: false });
        }
      } catch {
        if (!isStillActiveScope()) return;
        const errorText = t(m.restoreFailedToast);
        setRestoreError(errorText);
        showToast({ message: errorText, tone: "danger" });
      } finally {
        restoreInFlightKeysRef.current.delete(restoreLockKey);
        if (mountedRef.current) {
          setRestoringVersionsState((current) => {
            if (
              current.sessionKey !== originSessionKey ||
              !current.ids.has(versionId)
            ) {
              return current;
            }
            const next = new Set(current.ids);
            next.delete(versionId);
            return { ids: next, sessionKey: originSessionKey };
          });
        }
      }
    },
    [
      bridgedOriginSessionKey,
      hiddenCount,
      hiddenOnly,
      instanceToken,
      items,
      lightboxVersionId,
      liveRouter,
      location.hash,
      location.pathname,
      location.search,
      query.hasNextPage,
      queryClient,
      restoreMutation,
      sessionKey,
      setLightboxVersionId,
      setRestoreError,
      t,
      tenantId,
    ],
  );

  const handleRestoreAll = useCallback(() => {
    const originTenantId = tenantId;
    const originAuthScopeKey = getCurrentGalleryScopeKey(
      queryClient,
      originTenantId,
    );
    const originSessionKey = sessionKey;
    if (
      restoreAllInFlightKeysRef.current.has(originSessionKey) ||
      (bridgedOriginSessionKey !== null &&
        restoreAllInFlightKeysRef.current.has(bridgedOriginSessionKey))
    ) {
      return;
    }

    const originAuthEpoch = authEpochRef.current;
    const originScopeEpoch = scopeEpochRef.current;
    restoreAllInFlightKeysRef.current.add(originSessionKey);
    setRestoreError(null);

    const isStillActiveScope = () =>
      mountedRef.current &&
      getCurrentGalleryScopeKey(queryClient, originTenantId) ===
        originAuthScopeKey &&
      activeSessionKeyRef.current === originSessionKey &&
      activeTenantIdRef.current === originTenantId &&
      authEpochRef.current === originAuthEpoch &&
      scopeEpochRef.current === originScopeEpoch;

    void restoreAllMutation
      .mutateAsync({
        originScopeKey: originAuthScopeKey,
        targetTenantId: originTenantId,
      })
      .then(
        (result) => {
          if (!isStillActiveScope()) return;
          showToast({
            message:
              result.restored_count > 0
                ? t(m.restoreAllDoneToast, { count: result.restored_count })
                : t(m.restoreAllEmptyToast),
            tone: "success",
          });
          if (
            activeHiddenOnlyRef.current &&
            !hasUnrelatedPendingNavigation(
              liveRouter,
              {
                hash: location.hash,
                pathname: location.pathname,
                search: location.search,
              },
              pendingSelfOwnerStamps.get(instanceToken)?.nonce ?? null,
            )
          ) {
            setLightboxVersionId(null);
            latestUpdateUrlStateRef.current({ hiddenOnly: false });
          }
        },
        () => {
          if (!isStillActiveScope()) return;
          const errorText = t(m.restoreAllFailedToast);
          setRestoreError(errorText);
          showToast({ message: errorText, tone: "danger" });
        },
      )
      .finally(() => {
        restoreAllInFlightKeysRef.current.delete(originSessionKey);
      });
  }, [
    bridgedOriginSessionKey,
    instanceToken,
    liveRouter,
    location.hash,
    location.pathname,
    location.search,
    queryClient,
    restoreAllMutation,
    sessionKey,
    setLightboxVersionId,
    setRestoreError,
    t,
    tenantId,
  ]);

  const handleHideItem = useCallback(
    async (item: TeamHubLibraryGalleryItem): Promise<void> => {
      const originTenantId = tenantId;
      const originAuthScopeKey = getCurrentGalleryScopeKey(
        queryClient,
        originTenantId,
      );
      const originSessionKey = sessionKey;
      const versionId = item.document_version_id;
      const hideKey = `${originSessionKey}::${versionId}`;
      const bridgedHideKey =
        bridgedOriginSessionKey !== null
          ? `${bridgedOriginSessionKey}::${versionId}`
          : null;
      if (
        hideInFlightKeysRef.current.has(hideKey) ||
        (bridgedHideKey !== null &&
          hideInFlightKeysRef.current.has(bridgedHideKey))
      ) {
        return;
      }
      hideInFlightKeysRef.current.add(hideKey);

      const originClient = activeClientRef.current;
      const originAuthEpoch = authEpochRef.current;
      const originScopeEpoch = scopeEpochRef.current;
      const undoRegistration = registerGalleryUndoToken(
        queryClient,
        originAuthScopeKey,
      );
      let undoToastShown = false;

      const isStillBaseScope = () =>
        mountedRef.current &&
        getCurrentGalleryScopeKey(queryClient, originTenantId) ===
          originAuthScopeKey &&
        activeSessionKeyRef.current === originSessionKey &&
        activeTenantIdRef.current === originTenantId &&
        activeClientRef.current === originClient &&
        authEpochRef.current === originAuthEpoch &&
        scopeEpochRef.current === originScopeEpoch;

      const isStillOriginScope = () =>
        !undoRegistration.token.invalidated && isStillBaseScope();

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
          originScopeKey: originAuthScopeKey,
          targetTenantId: originTenantId,
        });
        if (!isStillOriginScope()) return;
        undoToastShown = true;
        let toastId = "";
        toastId = showToast({
          action: {
            label: t(m.undoAction),
            onClick: () => {
              // Cross-tenant, session-replacement, dismissal & Clear isolation:
              // never issue restore after dismissal, switching tenants/accounts/sessions,
              // signing out, or clearing.
              if (!isStillOriginScope()) return;
              const undoRestoreKey = `${originSessionKey}::${versionId}`;
              if (restoreInFlightKeysRef.current.has(undoRestoreKey)) return;
              restoreInFlightKeysRef.current.add(undoRestoreKey);
              // Dedicated in-flight Undo token tracks this restore operation
              // independently of toast dismissal, while still invalidating
              // immediately if Clear POST succeeds before restore settles.
              const inFlightUndoOp = registerGalleryUndoToken(
                queryClient,
                originAuthScopeKey,
              );
              const isStillValidUndoFeedback = () =>
                !inFlightUndoOp.token.invalidated && isStillBaseScope();
              void restoreMutation
                .mutateAsync({
                  documentVersionId: versionId,
                  originScopeKey: originAuthScopeKey,
                  targetTenantId: originTenantId,
                })
                .then(
                  () => {
                    if (!isStillValidUndoFeedback()) return;
                    showToast({
                      message: t(m.restoredToast),
                      tone: "success",
                    });
                  },
                  () => {
                    if (!isStillValidUndoFeedback()) return;
                    const errorText = t(m.restoreFailedToast);
                    setRestoreError(errorText);
                    showToast({ message: errorText, tone: "danger" });
                  },
                )
                .finally(() => {
                  restoreInFlightKeysRef.current.delete(undoRestoreKey);
                  inFlightUndoOp.release();
                });
            },
          },
          durationMs: UNDO_TOAST_DURATION_MS,
          message: t(m.removedToast),
          onDismiss: () => {
            activeUndoToastIdsRef.current.delete(toastId);
            undoRegistration.release();
          },
          tone: "success",
        });
        activeUndoToastIdsRef.current.add(toastId);
      } catch {
        if (!isStillOriginScope()) return;
        showToast({ message: t(m.removeFailedToast), tone: "danger" });
      } finally {
        hideInFlightKeysRef.current.delete(hideKey);
        if (!undoToastShown) {
          undoRegistration.release();
        }
      }
    },
    [
      bridgedOriginSessionKey,
      hideMutation,
      items,
      lightboxVersionId,
      queryClient,
      restoreMutation,
      sessionKey,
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

  const isRefreshError = query.isError && !query.isFetchNextPageError;
  const { fetchNextPage, hasNextPage, isFetching, refetch } = query;
  const handleLoadMore = useCallback(
    (trigger?: unknown) => {
      if (!hasNextPage || isFetching) return;
      if (isRefreshError) {
        // Pause automatic IntersectionObserver / Lightbox prefetch calls
        // (invoked without a user event/trigger) while a page-1 refresh error
        // is active, while letting explicit user clicks recover cleanly.
        if (trigger === undefined) return;
        void refetch();
        return;
      }
      void fetchNextPage({ cancelRefetch: false });
    },
    [fetchNextPage, hasNextPage, isFetching, isRefreshError, refetch],
  );

  const handleConfirmClear = useCallback(async () => {
    const originTenantId = tenantId;
    const originAuthScopeKey = getCurrentGalleryScopeKey(
      queryClient,
      originTenantId,
    );
    const originSessionKey = sessionKey;
    if (!tryAcquireGalleryClearLock(queryClient, originAuthScopeKey)) {
      return;
    }

    const originClient = activeClientRef.current;
    const originAuthEpoch = authEpochRef.current;
    const originScopeEpoch = scopeEpochRef.current;

    const isStillOriginScope = () =>
      mountedRef.current &&
      getCurrentGalleryScopeKey(queryClient, originTenantId) ===
        originAuthScopeKey &&
      activeSessionKeyRef.current === originSessionKey &&
      activeTenantIdRef.current === originTenantId &&
      activeClientRef.current === originClient &&
      authEpochRef.current === originAuthEpoch &&
      scopeEpochRef.current === originScopeEpoch;

    try {
      const result = await clearMutation.mutateAsync({
        origin,
        originScopeKey: originAuthScopeKey,
        ...(roomId ? { roomId } : {}),
        targetTenantId: originTenantId,
      });
      if (!isStillOriginScope()) return;
      setClearDialogSession((current) =>
        current.sessionKey === originSessionKey
          ? { open: false, sessionKey: originSessionKey }
          : current,
      );
      setLightboxVersionId(null);

      const refreshFailed = queryClient
        .getQueryCache()
        .findAll({
          queryKey: libraryGalleryTenantQueryKey(
            originTenantId,
            originAuthScopeKey,
          ),
          type: "active",
        })
        .some((entry) => entry.state.status === "error");

      if (refreshFailed) {
        showToast({
          message: t(m.loadFailed),
          tone: "danger",
        });
      } else {
        showToast({
          message:
            result.hidden_count > 0
              ? t(m.clearGalleryDoneToast, { count: result.hidden_count })
              : t(m.clearGalleryEmptyToast),
          tone: "success",
        });
      }
    } catch {
      if (!isStillOriginScope()) return;
      showToast({
        message: t(m.clearGalleryFailedToast),
        tone: "danger",
      });
    } finally {
      releaseGalleryClearLock(queryClient, originAuthScopeKey);
    }
  }, [
    clearMutation,
    origin,
    queryClient,
    roomId,
    sessionKey,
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
    setSearchDraftState({
      authScopeKey,
      clientId,
      queryClientId,
      syncedNavigationIdentity: navigationIdentity,
      syncedNonQueryLocationKey: nonQueryLocationKey,
      tenantId,
      value: "",
    });
    updateUrlState({ query: "", roomId: "" });
  }, [
    authScopeKey,
    clearPendingSearchTimer,
    clientId,
    navigationIdentity,
    nonQueryLocationKey,
    queryClientId,
    tenantId,
    updateUrlState,
  ]);

  const hasActiveFilters = Boolean(roomId || effectiveUrlQuery);
  const showHiddenToggle = hiddenCount > 0 || hiddenOnly || isHiddenCountStale;

  return {
    clearDialogOpen,
    handleAnnotateSubmit,
    handleClearSearch,
    handleConfirmClear,
    handleHideItem,
    handleJumpToConversation,
    handleLoadMore,
    handleResetFilters,
    handleRestoreAll,
    handleRestoreItem,
    handleSearchChange,
    handleToggleHiddenView,
    hasActiveFilters,
    hiddenCount,
    hiddenOnly,
    isCurrentSessionClearing,
    isHiddenCountStale,
    isRefreshError,
    isRestoringAll,
    items,
    lightboxIndex,
    origin,
    query,
    restoreError,
    restoringVersionIds,
    roomId,
    rooms,
    searchDraft,
    setClearDialogOpen,
    setLightboxVersionId,
    setRestoreError,
    showHiddenToggle,
    t,
    totalCount,
    updateUrlState,
  };
}

type LibraryGalleryController = ReturnType<typeof useLibraryGalleryController>;

function LibraryGalleryDialogs({
  accountId,
  controller,
}: {
  readonly accountId: string | undefined;
  readonly controller: LibraryGalleryController;
}) {
  const {
    clearDialogOpen,
    handleAnnotateSubmit,
    handleConfirmClear,
    handleHideItem,
    handleJumpToConversation,
    handleLoadMore,
    handleRestoreItem,
    hiddenOnly,
    isCurrentSessionClearing,
    isRefreshError,
    items,
    lightboxIndex,
    query,
    setClearDialogOpen,
    setLightboxVersionId,
    t,
    totalCount,
  } = controller;

  return (
    <>
      {lightboxIndex >= 0 ? (
        <GalleryLightbox
          activeIndex={lightboxIndex}
          canAnnotate={Boolean(accountId)}
          hasMore={Boolean(query.hasNextPage)}
          isFetchNextPageError={query.isFetchNextPageError || isRefreshError}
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
          pending={isCurrentSessionClearing}
          title={t(m.clearGalleryConfirmTitle)}
        />
      ) : null}
    </>
  );
}

function LibraryGalleryFilterBar({
  controller,
}: {
  readonly controller: LibraryGalleryController;
}) {
  const {
    handleClearSearch,
    handleRestoreAll,
    handleSearchChange,
    handleToggleHiddenView,
    hiddenCount,
    hiddenOnly,
    isCurrentSessionClearing,
    isHiddenCountStale,
    isRestoringAll,
    origin,
    query,
    roomId,
    rooms,
    searchDraft,
    setClearDialogOpen,
    setLightboxVersionId,
    showHiddenToggle,
    t,
    totalCount,
    updateUrlState,
  } = controller;

  return (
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
              {hiddenCount > 0 && !isHiddenCountStale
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
                disabled={isRestoringAll}
                loading={isRestoringAll}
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
              disabled={isCurrentSessionClearing}
              loading={isCurrentSessionClearing}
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
  );
}

function LibraryGalleryViewContent(
  props: Parameters<typeof useLibraryGalleryController>[0],
) {
  const controller = useLibraryGalleryController(props);
  const {
    handleHideItem,
    handleJumpToConversation,
    handleLoadMore,
    handleResetFilters,
    handleRestoreItem,
    hasActiveFilters,
    hiddenOnly,
    items,
    origin,
    query,
    restoreError,
    restoringVersionIds,
    setLightboxVersionId,
    setRestoreError,
    t,
    updateUrlState,
  } = controller;

  return (
    <section
      aria-label={t(m.sidebarLabel)}
      className="flex flex-col gap-5"
      data-testid="library-gallery-view"
    >
      <LibraryGalleryFilterBar controller={controller} />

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

      {query.isError && items.length > 0 && !query.isFetchNextPageError ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-danger-border) bg-card px-3.5 py-2.5 text-xs text-app-danger"
          data-testid="gallery-refresh-error"
          role="alert"
        >
          <span>{t(m.loadFailed)}</span>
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
          onRestoreItem={(item) => {
            void handleRestoreItem(item);
          }}
          restoringVersionIds={restoringVersionIds}
          revocationEpoch={query.dataUpdatedAt}
        />
      )}

      <LibraryGalleryDialogs
        accountId={props.accountId}
        controller={controller}
      />
    </section>
  );
}
