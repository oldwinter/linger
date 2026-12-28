import {
  Alert02Icon,
  LaptopIcon,
  Logout01Icon,
  SecurityCheckIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { LogoutConfirmationDialog } from "@/features/auth/account-menu";
import { authMessages } from "@/features/auth/auth.messages";
import { useLogout } from "@/features/auth/use-logout";
import {
  teamHubSessionQueryOptions,
  teamHubTenantsQueryOptions,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { computerSetupMessages } from "./computer-setup.messages";
import { computersMessages } from "./computers.messages";
import { publishLocalComputerEnrollment } from "./local-computer-enrollment-events";

const PKCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface ConnectRequest {
  readonly codeChallenge: string;
  readonly displayName: string;
  readonly existingComputerId?: string;
  readonly redirectUri: URL;
  readonly state: string;
}

interface VerifiedSession {
  readonly accountId: string;
  readonly email: string | null;
  readonly sessionId: string;
}

interface ActiveAction {
  readonly attemptId: number;
  readonly kind: "enroll" | "switch";
}

interface EnrollmentAttempt {
  readonly accountId: string;
  readonly attemptId: number;
  readonly codeChallenge: string;
  readonly contextKey: string;
  readonly displayName: string;
  readonly existingComputerId?: string;
  readonly redirectUri: string;
  readonly sessionId: string;
  readonly state: string;
  readonly tenantId: string;
}

interface ActiveEnrollAttempt {
  readonly accountId: string;
  readonly attemptId: number;
  readonly sessionId: string;
}

interface ReplacementState {
  readonly contextKey: string;
  readonly reason: "removed" | "wrong-account";
}

interface LatestConnectContext {
  readonly contextKey: string | null;
}

interface PositiveSessionVerification {
  readonly dataUpdatedAt: number;
  readonly identityKey: string;
  readonly query: WeakRef<object>;
}

interface SessionQueryState {
  activeFetchPending: boolean;
  autoVerifyInFlight: boolean;
  completedFetchGen: number;
  hadObserver: boolean;
  lastVerificationFailedOrCancelled: boolean;
  startedFetchGen: number;
}

interface SessionVerificationTracker {
  readonly listeners: Set<() => void>;
  readonly queryRemovedListeners: Set<() => void>;
  readonly querySettledListeners: Set<() => void>;
  readonly queryStates: WeakMap<object, SessionQueryState>;
  readonly sessionInvalidatedListeners: Set<(nextKey: string | null) => void>;
  verified: PositiveSessionVerification | null;
}

const sessionVerificationByClient = new WeakMap<
  QueryClient,
  SessionVerificationTracker
>();

function matchesQueryKey(
  eventKey: readonly unknown[],
  targetKey: readonly unknown[],
): boolean {
  return (
    eventKey.length === targetKey.length &&
    eventKey.every((part: unknown, index: number) => part === targetKey[index])
  );
}

function getSessionQueryState(
  tracker: SessionVerificationTracker,
  query: {
    readonly getObserversCount: () => number;
    readonly state: { readonly fetchStatus: string };
  },
): SessionQueryState {
  let queryState = tracker.queryStates.get(query);
  if (!queryState) {
    const fetching = query.state.fetchStatus === "fetching";
    queryState = {
      activeFetchPending: fetching,
      autoVerifyInFlight: false,
      completedFetchGen: 0,
      hadObserver: query.getObserversCount() > 0,
      lastVerificationFailedOrCancelled: false,
      startedFetchGen: fetching ? 1 : 0,
    };
    tracker.queryStates.set(query, queryState);
  }
  return queryState;
}

function getSessionVerificationTracker(
  queryClient: QueryClient,
  targetKey: readonly unknown[],
): SessionVerificationTracker {
  let tracker = sessionVerificationByClient.get(queryClient);
  if (tracker) {
    return tracker;
  }
  tracker = {
    listeners: new Set(),
    queryRemovedListeners: new Set(),
    querySettledListeners: new Set(),
    queryStates: new WeakMap(),
    sessionInvalidatedListeners: new Set(),
    verified: null,
  };
  const initialQuery = queryClient
    .getQueryCache()
    .find({ queryKey: targetKey, exact: true });
  if (initialQuery) {
    getSessionQueryState(tracker, initialQuery);
  }
  sessionVerificationByClient.set(queryClient, tracker);

  // Single QueryClient-lifetime QueryCache subscriber: tracks every real
  // network settlement, manual overwrite, failure, cancellation, and removal
  // continuously (even while ConnectComputerPage is unmounted), holding only
  // WeakRef/WeakMap references to Query instances so evicted queries and
  // QueryClient GC cleanly.
  const activeTracker = tracker;
  const notifyRender = () => {
    for (const listener of activeTracker.listeners) listener();
  };
  const notifyInvalidated = (nextKey: string | null) => {
    for (const listener of activeTracker.sessionInvalidatedListeners) {
      listener(nextKey);
    }
  };

  queryClient.getQueryCache().subscribe((event) => {
    if (!matchesQueryKey(event.query.queryKey, targetKey)) {
      return;
    }
    const liveQuery = queryClient
      .getQueryCache()
      .find({ queryKey: targetKey, exact: true });

    if (event.type === "removed") {
      // Ignore delayed GC of an evicted obsolete query instance when a
      // different live replacement query already occupies this key.
      if (liveQuery && liveQuery !== event.query) {
        return;
      }
      activeTracker.verified = null;
      const removedState = activeTracker.queryStates.get(event.query);
      if (removedState) {
        removedState.activeFetchPending = false;
        removedState.autoVerifyInFlight = false;
      }
      notifyInvalidated(null);
      for (const listener of activeTracker.queryRemovedListeners) listener();
      notifyRender();
      return;
    }

    if (liveQuery && liveQuery !== event.query) {
      return;
    }

    const queryState = getSessionQueryState(activeTracker, event.query);

    if (event.type === "observerAdded") {
      queryState.hadObserver = true;
      return;
    }

    if (event.type === "observerRemoved") {
      if (event.query.getObserversCount() === 0) {
        queryState.hadObserver = false;
      }
      return;
    }

    if (event.type === "added") {
      const addedState = event.query.state;
      if (addedState.fetchStatus === "fetching") {
        queryState.activeFetchPending = true;
        queryState.startedFetchGen = Math.max(queryState.startedFetchGen, 1);
      }
      if (addedState.status === "success" || addedState.status === "error") {
        for (const listener of activeTracker.querySettledListeners) listener();
      }
      notifyRender();
      return;
    }

    if (event.type !== "updated") {
      return;
    }

    const state = event.query.state;
    const action = event.action;

    if (action.type === "fetch") {
      queryState.startedFetchGen += 1;
      queryState.activeFetchPending = true;
      notifyRender();
      return;
    }

    if (action.type === "success") {
      if (!action.manual) {
        queryState.activeFetchPending = false;
        queryState.autoVerifyInFlight = false;
        const returned = extractVerifiedSession(action.data);
        if (returned === null) {
          activeTracker.verified = null;
          queryState.lastVerificationFailedOrCancelled = true;
          notifyInvalidated(null);
        } else {
          const nextKey = sessionIdentityKey(returned);
          activeTracker.verified = {
            dataUpdatedAt: state.dataUpdatedAt,
            identityKey: nextKey,
            query: new WeakRef(event.query),
          };
          queryState.completedFetchGen = Math.max(
            queryState.completedFetchGen + 1,
            queryState.startedFetchGen,
          );
          queryState.lastVerificationFailedOrCancelled = false;
          notifyInvalidated(nextKey);
        }
        for (const listener of activeTracker.querySettledListeners) listener();
        notifyRender();
        return;
      }
      // Manual setQueryData: strictly clear positive network verification so
      // no manual write can ever impersonate or revive a network-verified session.
      activeTracker.verified = null;
      notifyInvalidated(null);
      for (const listener of activeTracker.querySettledListeners) listener();
      notifyRender();
      return;
    }

    if (
      action.type === "error" ||
      (state.fetchStatus === "idle" && queryState.activeFetchPending)
    ) {
      // Distinguish observer-teardown cancellation (React StrictMode simulated
      // unmount or real early unmount detaching the last observer during an
      // auto-verification fetch) from explicit cancellation or network error.
      const isObserverTeardownCancel =
        action.type !== "error" &&
        queryState.autoVerifyInFlight &&
        queryState.hadObserver &&
        event.query.getObserversCount() === 0;
      queryState.activeFetchPending = false;
      queryState.autoVerifyInFlight = false;
      activeTracker.verified = null;
      if (!isObserverTeardownCancel) {
        queryState.lastVerificationFailedOrCancelled = true;
      }
      notifyInvalidated(null);
      if (action.type === "error") {
        for (const listener of activeTracker.querySettledListeners) listener();
      }
      notifyRender();
    }
  });

  return tracker;
}

function readPositivelyVerifiedSession(
  queryClient: QueryClient,
  targetKey: readonly unknown[],
  allowInFlightRefetch = false,
): VerifiedSession | null {
  const tracker = getSessionVerificationTracker(queryClient, targetKey);
  const positive = tracker.verified;
  if (!positive) {
    return null;
  }
  const liveQuery = queryClient
    .getQueryCache()
    .find({ queryKey: targetKey, exact: true });
  if (
    !liveQuery ||
    liveQuery !== positive.query.deref() ||
    liveQuery.state.status !== "success" ||
    (!allowInFlightRefetch &&
      (liveQuery.state.fetchStatus !== "idle" ||
        getSessionQueryState(tracker, liveQuery).activeFetchPending)) ||
    liveQuery.state.dataUpdatedAt !== positive.dataUpdatedAt
  ) {
    return null;
  }
  const extracted = extractVerifiedSession(liveQuery.state.data);
  if (!extracted || sessionIdentityKey(extracted) !== positive.identityKey) {
    return null;
  }
  return extracted;
}

function sessionIdentityKey(session: {
  readonly accountId: string;
  readonly sessionId: string;
}): string {
  return `${session.accountId}:${session.sessionId}`;
}

class SupersededEnrollmentAttemptError extends Error {
  constructor() {
    super("Superseded enrollment attempt");
    this.name = "SupersededEnrollmentAttemptError";
  }
}

function extractVerifiedSession(data: unknown): VerifiedSession | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as {
    readonly id?: unknown;
    readonly identity?: {
      readonly account?: {
        readonly email?: unknown;
        readonly id?: unknown;
      };
    };
  };
  const sessionId =
    typeof record.id === "string" && record.id.trim().length > 0
      ? record.id
      : null;
  const accountId =
    typeof record.identity?.account?.id === "string" &&
    record.identity.account.id.trim().length > 0
      ? record.identity.account.id
      : null;
  const email =
    typeof record.identity?.account?.email === "string" &&
    record.identity.account.email.trim().length > 0
      ? record.identity.account.email
      : null;
  return sessionId && accountId ? { accountId, email, sessionId } : null;
}

export function ConnectComputerPage({
  navigateToCallback = (url) => window.location.assign(url),
}: {
  navigateToCallback?: (url: string) => void;
}) {
  const t = useT();
  const [searchParams] = useSearchParams();
  const request = useMemo(
    () => parseConnectRequest(searchParams),
    [searchParams],
  );
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const location = useLocation();
  const sessionQueryOptions = teamHubSessionQueryOptions(client);
  const [sessionRemoved, setSessionRemoved] = useState(false);
  const [, setSessionCacheEpoch] = useState(0);
  const sessionRemovedRef = useRef(false);
  const autoVerifyAttemptRef = useRef<{
    readonly dataUpdatedAt: number;
    readonly query: WeakRef<object>;
  } | null>(null);
  const verificationTracker = getSessionVerificationTracker(
    queryClient,
    sessionQueryOptions.queryKey,
  );
  const session = useQuery({
    ...sessionQueryOptions,
    enabled: !sessionRemoved,
  });
  const tenants = useQuery(teamHubTenantsQueryOptions(client));
  const [requestedTenantId, setRequestedTenantId] = useState("");
  const [replacement, setReplacement] = useState<ReplacementState | null>(null);
  const [enrollmentErrorContext, setEnrollmentErrorContext] = useState<
    string | null
  >(null);
  const [switchEpoch, setSwitchEpoch] = useState(0);
  const selectedTenant =
    tenants.data?.items.find(({ id }) => id === requestedTenantId) ??
    tenants.data?.items[0];

  const liveSessionQuery = !sessionRemoved
    ? queryClient
        .getQueryCache()
        .find({ queryKey: sessionQueryOptions.queryKey, exact: true })
    : undefined;
  const liveQueryState = liveSessionQuery
    ? getSessionQueryState(verificationTracker, liveSessionQuery)
    : null;
  const livePositiveSession = !sessionRemoved
    ? readPositivelyVerifiedSession(
        queryClient,
        sessionQueryOptions.queryKey,
        true,
      )
    : null;
  const extractedSession =
    !sessionRemoved && session.status === "success"
      ? extractVerifiedSession(session.data)
      : null;
  const verifiedSession =
    livePositiveSession !== null &&
    extractedSession !== null &&
    sessionIdentityKey(livePositiveSession) ===
      sessionIdentityKey(extractedSession)
      ? livePositiveSession
      : null;
  const shouldAutoVerifySeededCache =
    !sessionRemoved &&
    liveQueryState !== null &&
    !liveQueryState.lastVerificationFailedOrCancelled &&
    liveQueryState.completedFetchGen === 0 &&
    !liveQueryState.activeFetchPending &&
    session.status === "success" &&
    session.fetchStatus === "idle" &&
    extractedSession !== null &&
    verifiedSession === null;
  const sessionNeedsReverification =
    extractedSession !== null &&
    verifiedSession === null &&
    session.fetchStatus === "idle" &&
    !shouldAutoVerifySeededCache;
  const sessionStalledWithoutData =
    session.status === "pending" && session.fetchStatus === "idle";
  const sessionUnavailable =
    sessionRemoved ||
    sessionNeedsReverification ||
    session.isError ||
    sessionStalledWithoutData ||
    (session.status === "success" && extractedSession === null);
  const contextKey =
    request && selectedTenant && verifiedSession
      ? JSON.stringify([
          request.codeChallenge,
          request.redirectUri.toString(),
          request.state,
          request.displayName,
          request.existingComputerId ?? "",
          selectedTenant.id,
          verifiedSession.sessionId,
          verifiedSession.accountId,
        ])
      : null;

  // Explicitly clear stale replacement/error state on context transitions so
  // navigating A -> B -> A never resurrects an earlier attempt's outcome.
  const [prevContextKey, setPrevContextKey] = useState<string | null>(
    contextKey,
  );
  if (prevContextKey !== contextKey) {
    setPrevContextKey(contextKey);
    if (replacement !== null) setReplacement(null);
    if (enrollmentErrorContext !== null) setEnrollmentErrorContext(null);
  }

  const replacementReason =
    replacement && replacement.contextKey === contextKey
      ? replacement.reason
      : null;
  const hasScopedEnrollmentError =
    enrollmentErrorContext !== null &&
    enrollmentErrorContext === contextKey &&
    replacementReason === null;

  const mountedRef = useRef(false);
  const attemptSeqRef = useRef(0);
  const activeActionRef = useRef<ActiveAction | null>(null);
  const activeEnrollAttemptRef = useRef<ActiveEnrollAttempt | null>(null);
  const latestContextRef = useRef<LatestConnectContext>({
    contextKey: null,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      autoVerifyAttemptRef.current = null;
      attemptSeqRef.current += 1;
      activeActionRef.current = null;
      activeEnrollAttemptRef.current = null;
    };
  }, []);

  useEffect(() => {
    const tracker = getSessionVerificationTracker(
      queryClient,
      sessionQueryOptions.queryKey,
    );
    const onRender = () => {
      if (mountedRef.current) {
        setSessionCacheEpoch((epoch) => epoch + 1);
      }
    };
    const onRemoved = () => {
      sessionRemovedRef.current = true;
      if (mountedRef.current) {
        setSessionRemoved(true);
      }
    };
    const onSettled = () => {
      if (sessionRemovedRef.current) {
        sessionRemovedRef.current = false;
        if (mountedRef.current) {
          setSessionRemoved(false);
        }
      }
    };
    const onSessionInvalidated = (nextKey: string | null) => {
      const activeEnroll = activeEnrollAttemptRef.current;
      if (
        activeEnroll &&
        (nextKey === null || sessionIdentityKey(activeEnroll) !== nextKey)
      ) {
        attemptSeqRef.current += 1;
        activeEnrollAttemptRef.current = null;
      }
    };
    tracker.listeners.add(onRender);
    tracker.queryRemovedListeners.add(onRemoved);
    tracker.querySettledListeners.add(onSettled);
    tracker.sessionInvalidatedListeners.add(onSessionInvalidated);
    return () => {
      tracker.listeners.delete(onRender);
      tracker.queryRemovedListeners.delete(onRemoved);
      tracker.querySettledListeners.delete(onSettled);
      tracker.sessionInvalidatedListeners.delete(onSessionInvalidated);
    };
  }, [queryClient, sessionQueryOptions.queryKey]);

  const sessionRefetch = session.refetch;
  useEffect(() => {
    if (!shouldAutoVerifySeededCache) {
      return;
    }
    const liveQuery = queryClient
      .getQueryCache()
      .find({ queryKey: sessionQueryOptions.queryKey, exact: true });
    if (!liveQuery) {
      return;
    }
    if (
      autoVerifyAttemptRef.current?.query.deref() === liveQuery &&
      autoVerifyAttemptRef.current.dataUpdatedAt === session.dataUpdatedAt
    ) {
      return;
    }
    const queryState = getSessionQueryState(verificationTracker, liveQuery);
    if (
      queryState.activeFetchPending ||
      queryState.completedFetchGen > 0 ||
      queryState.lastVerificationFailedOrCancelled
    ) {
      return;
    }
    autoVerifyAttemptRef.current = {
      dataUpdatedAt: session.dataUpdatedAt,
      query: new WeakRef(liveQuery),
    };
    queryState.autoVerifyInFlight = true;
    void sessionRefetch();
    if (liveQuery.state.fetchStatus !== "fetching") {
      queryState.autoVerifyInFlight = false;
    }
  }, [
    queryClient,
    session.dataUpdatedAt,
    sessionQueryOptions.queryKey,
    sessionRefetch,
    shouldAutoVerifySeededCache,
    verificationTracker,
  ]);

  useLayoutEffect(() => {
    const prev = latestContextRef.current;
    const contextChanged = prev.contextKey !== contextKey;
    latestContextRef.current = { contextKey };
    if (contextChanged) {
      // Invalidate any in-flight enrollment tied to prior PKCE params, tenant, or session.
      attemptSeqRef.current += 1;
      activeEnrollAttemptRef.current = null;
      if (activeActionRef.current?.kind === "enroll") {
        activeActionRef.current = null;
      }
    }
  }, [contextKey]);

  function readLiveSettledSession(): VerifiedSession | null {
    return readPositivelyVerifiedSession(
      queryClient,
      sessionQueryOptions.queryKey,
    );
  }

  function isAttemptLiveSessionValidSync(attempt: EnrollmentAttempt): boolean {
    if (
      !mountedRef.current ||
      attemptSeqRef.current !== attempt.attemptId ||
      latestContextRef.current.contextKey !== attempt.contextKey
    ) {
      return false;
    }
    const liveSession = readLiveSettledSession();
    return (
      liveSession !== null &&
      liveSession.sessionId === attempt.sessionId &&
      liveSession.accountId === attempt.accountId
    );
  }

  async function awaitPendingSessionRefetches(
    attempt: EnrollmentAttempt,
  ): Promise<boolean> {
    let verificationInconclusive = false;
    const tracker = getSessionVerificationTracker(
      queryClient,
      sessionQueryOptions.queryKey,
    );
    while (true) {
      if (
        !mountedRef.current ||
        attemptSeqRef.current !== attempt.attemptId ||
        latestContextRef.current.contextKey !== attempt.contextKey
      ) {
        return false;
      }
      const query = queryClient
        .getQueryCache()
        .find({ queryKey: sessionQueryOptions.queryKey, exact: true });
      const liveState = query?.state;
      if (!liveState) return false;
      if (liveState.fetchStatus !== "fetching") {
        return (
          !verificationInconclusive && isAttemptLiveSessionValidSync(attempt)
        );
      }
      if (!query.promise) return false;
      const queryState = getSessionQueryState(tracker, query);
      const completedBefore = queryState.completedFetchGen;
      try {
        await query.promise;
        // Require a real non-manual fetch success that positively verified the
        // live query instance (never manual setQueryData + cancellation).
        verificationInconclusive =
          queryState.completedFetchGen <= completedBefore ||
          readLiveSettledSession() === null;
      } catch {
        verificationInconclusive = true;
      }
    }
  }

  const enrollment = useMutation({
    retry: false,
    mutationFn: async (attempt: EnrollmentAttempt) => {
      // Synchronously revalidate live session right before network dispatch to
      // close TanStack Query's async mutate() -> mutationFn gap.
      if (!isAttemptLiveSessionValidSync(attempt)) {
        throw new SupersededEnrollmentAttemptError();
      }
      return await teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/local-computer-enrollments", {
          params: { path: { tenantId: attempt.tenantId } },
          body: {
            code_challenge: attempt.codeChallenge,
            ...(attempt.existingComputerId
              ? { computer_id: attempt.existingComputerId }
              : {}),
            display_name: attempt.displayName,
            redirect_uri: attempt.redirectUri,
          },
        }),
      );
    },
    onSuccess: async (authorization, attempt) => {
      while (
        queryClient.getQueryState(sessionQueryOptions.queryKey)?.fetchStatus ===
        "fetching"
      ) {
        if (!(await awaitPendingSessionRefetches(attempt))) {
          return;
        }
      }
      // Synchronous final check in the exact continuation that runs side effects
      // (zero awaits between this guard and publish/redirect).
      if (!isAttemptLiveSessionValidSync(attempt)) {
        return;
      }
      setEnrollmentErrorContext(null);
      publishLocalComputerEnrollment({
        computerId: authorization.computer_id,
        tenantId: attempt.tenantId,
      });
      const callback = safeLoopbackCallback(attempt.redirectUri);
      if (!callback) return;
      callback.searchParams.set("state", attempt.state);
      callback.searchParams.set("enrollment_id", authorization.enrollment_id);
      callback.searchParams.set("code", authorization.authorization_code);
      navigateToCallback(callback.toString());
    },
    onError: async (error, attempt) => {
      if (error instanceof SupersededEnrollmentAttemptError) {
        return;
      }
      while (
        queryClient.getQueryState(sessionQueryOptions.queryKey)?.fetchStatus ===
        "fetching"
      ) {
        if (!(await awaitPendingSessionRefetches(attempt))) {
          return;
        }
      }
      if (!isAttemptLiveSessionValidSync(attempt)) {
        return;
      }
      if (
        attempt.existingComputerId &&
        requiresLocalIdentityReplacement(error)
      ) {
        setEnrollmentErrorContext(null);
        setReplacement({
          contextKey: attempt.contextKey,
          reason:
            error instanceof TeamHubError && error.status === 410
              ? "removed"
              : "wrong-account",
        });
        return;
      }
      setEnrollmentErrorContext(attempt.contextKey);
    },
    onSettled: (_data, _error, attempt) => {
      if (activeActionRef.current?.attemptId === attempt.attemptId) {
        activeActionRef.current = null;
      }
      if (activeEnrollAttemptRef.current?.attemptId === attempt.attemptId) {
        activeEnrollAttemptRef.current = null;
      }
    },
  });
  const switchAccount = useLogout({
    returnTo: request ? `${location.pathname}${location.search}` : undefined,
  });
  const switchInProgress =
    switchAccount.isPending || switchAccount.confirmingUnsavedDocuments;

  useEffect(() => {
    if (!switchInProgress && activeActionRef.current?.kind === "switch") {
      activeActionRef.current = null;
    }
  }, [switchInProgress, switchEpoch]);

  function handleEnroll() {
    if (
      activeActionRef.current !== null ||
      !request ||
      !selectedTenant ||
      !verifiedSession ||
      !contextKey ||
      enrollment.isPending ||
      switchInProgress ||
      replacementReason !== null
    ) {
      return;
    }
    // Synchronously verify live settled QueryCache session right before dispatch.
    const liveSession = readLiveSettledSession();
    if (
      !liveSession ||
      liveSession.sessionId !== verifiedSession.sessionId ||
      liveSession.accountId !== verifiedSession.accountId
    ) {
      return;
    }
    setEnrollmentErrorContext(null);
    const attemptId = ++attemptSeqRef.current;
    // Preserve positive verification state across attempts; never reset
    // verificationTracker state here.
    activeEnrollAttemptRef.current = {
      accountId: liveSession.accountId,
      attemptId,
      sessionId: liveSession.sessionId,
    };
    activeActionRef.current = { attemptId, kind: "enroll" };
    try {
      enrollment.mutate({
        accountId: liveSession.accountId,
        attemptId,
        codeChallenge: request.codeChallenge,
        contextKey,
        displayName: request.displayName,
        existingComputerId: request.existingComputerId,
        redirectUri: request.redirectUri.toString(),
        sessionId: liveSession.sessionId,
        state: request.state,
        tenantId: selectedTenant.id,
      });
    } catch (error) {
      if (activeActionRef.current?.attemptId === attemptId) {
        activeActionRef.current = null;
      }
      if (activeEnrollAttemptRef.current?.attemptId === attemptId) {
        activeEnrollAttemptRef.current = null;
      }
      throw error;
    }
  }

  function handleSwitchAccount() {
    if (
      activeActionRef.current !== null ||
      !verifiedSession ||
      switchInProgress ||
      enrollment.isPending
    ) {
      return;
    }
    const attemptId = ++attemptSeqRef.current;
    activeActionRef.current = { attemptId, kind: "switch" };
    setSwitchEpoch((count) => count + 1);
    try {
      switchAccount.mutate();
    } catch (error) {
      if (activeActionRef.current?.attemptId === attemptId) {
        activeActionRef.current = null;
      }
      throw error;
    }
  }

  function canCompleteReplacementDecision(): boolean {
    if (
      !request ||
      !verifiedSession ||
      replacementReason === null ||
      switchInProgress ||
      enrollment.isPending ||
      activeActionRef.current !== null
    ) {
      return false;
    }
    const liveSession = readLiveSettledSession();
    return (
      liveSession !== null &&
      liveSession.sessionId === verifiedSession.sessionId &&
      liveSession.accountId === verifiedSession.accountId
    );
  }

  const confirmReplacement = () => {
    if (!canCompleteReplacementDecision() || !request) return;
    const callback = safeLoopbackCallback(request.redirectUri.toString());
    if (!callback) return;
    callback.searchParams.set("state", request.state);
    callback.searchParams.set("error", "local_computer_replacement_required");
    navigateToCallback(callback.toString());
  };

  const cancelReplacement = () => {
    if (!canCompleteReplacementDecision() || !request) return;
    const callback = safeLoopbackCallback(request.redirectUri.toString());
    if (!callback) return;
    callback.searchParams.set("state", request.state);
    callback.searchParams.set("error", "local_computer_replacement_cancelled");
    navigateToCallback(callback.toString());
  };

  if (!request) {
    const computersSettingsTo =
      verifiedSession && selectedTenant
        ? `/t/${encodeURIComponent(selectedTenant.id)}/settings/computers`
        : undefined;
    return (
      <>
        <InvalidConnectionRequest computersSettingsTo={computersSettingsTo} />
        <LogoutConfirmationDialog />
      </>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-5 py-10 text-foreground">
      <section className="w-full max-w-[480px] overflow-hidden rounded-2xl border border-border bg-card shadow-md">
        <header className="flex items-center gap-3 px-6 py-5">
          <span className="flex size-10 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <Icon icon={LaptopIcon} size={20} />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted-foreground">
              LingerX Computer
            </p>
            <h1 className="truncate text-lg">
              {t(
                request.existingComputerId
                  ? computersMessages.reconnectName
                  : computersMessages.connectName,
                { computer: request.displayName },
              )}
            </h1>
          </div>
        </header>

        <div className="space-y-5 px-6 py-6">
          <div className="flex items-start gap-3 rounded-xl border border-border bg-muted/40 px-4 py-3.5">
            <Icon
              icon={SecurityCheckIcon}
              className="mt-0.5 shrink-0 text-foreground"
              size={20}
            />
            <div>
              <p className="text-sm font-medium">
                {t(computersMessages.localRuntimeAccess)}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(computersMessages.localRuntimeAccessBody)}
              </p>
            </div>
          </div>

          {tenants.isPending ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t(computersMessages.loadingSpaces)}
            </p>
          ) : tenants.error ? (
            <p className="text-sm text-app-danger" role="alert">
              {t(computersMessages.spacesUnavailable)}
            </p>
          ) : tenants.data.items.length === 0 ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t(computersMessages.noSpace)}
            </p>
          ) : (
            <div>
              <span className="mb-1.5 block text-sm font-medium">
                {t(computersMessages.space)}
              </span>
              <Select
                aria-label={t(computersMessages.space)}
                className="ui-field-control w-full text-sm"
                onValueChange={setRequestedTenantId}
                value={selectedTenant?.id ?? ""}
              >
                {tenants.data.items.map((tenant) => (
                  <SelectItem key={tenant.id} value={tenant.id}>
                    {tenant.name}
                  </SelectItem>
                ))}
              </Select>
            </div>
          )}

          {verifiedSession?.email ? (
            <p className="text-sm text-muted-foreground">
              <RichMessage
                message={computersMessages.signedInAs}
                tags={{
                  email: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                }}
                values={{ email: verifiedSession.email }}
              />
            </p>
          ) : null}

          {sessionUnavailable ? (
            <div
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2.5 text-sm text-app-danger"
              role="alert"
            >
              <span>
                {t(
                  session.isError ||
                    sessionRemoved ||
                    sessionNeedsReverification ||
                    sessionStalledWithoutData
                    ? authMessages.sessionExpired
                    : authMessages.sessionNotEstablished,
                )}
              </span>
              <Button
                disabled={session.isFetching}
                onClick={() => {
                  // Do not clear sessionRemoved until a definitive settled
                  // result arrives so a cancelled recovery fetch retains retry.
                  void session.refetch();
                }}
                size="compact"
                tone="secondary"
                type="button"
              >
                {t(commonMessages.tryAgain)}
              </Button>
            </div>
          ) : null}

          {replacementReason ? (
            <div
              className="space-y-3 border-l-2 border-app-danger pl-3"
              role="alert"
            >
              <div className="flex items-start gap-2">
                <Icon
                  icon={Alert02Icon}
                  className="mt-0.5 shrink-0 text-app-danger"
                  size={16}
                />
                <div>
                  <p className="text-sm font-medium text-foreground">
                    {t(computersMessages.confirmReplacement)}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t(
                      replacementReason === "removed"
                        ? computersMessages.replacementRemoved
                        : computersMessages.replacementWrongAccount,
                    )}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  disabled={
                    !verifiedSession || switchInProgress || enrollment.isPending
                  }
                  onClick={cancelReplacement}
                >
                  {t(computersMessages.keepCurrentSetup)}
                </Button>
                <Button
                  disabled={
                    !verifiedSession || switchInProgress || enrollment.isPending
                  }
                  onClick={confirmReplacement}
                  tone="danger"
                >
                  {t(computersMessages.replaceLocalIdentity)}
                </Button>
              </div>
            </div>
          ) : hasScopedEnrollmentError ? (
            <p
              className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2.5 text-sm text-app-danger"
              role="alert"
            >
              {t(computersMessages.connectFailed)}
            </p>
          ) : null}

          {switchAccount.error ? (
            <p className="text-sm text-app-danger" role="alert">
              {t(authMessages.logoutUnconfirmed)}
            </p>
          ) : null}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 bg-muted/40 px-6 py-4">
          <Button
            disabled={
              !verifiedSession || switchInProgress || enrollment.isPending
            }
            onClick={handleSwitchAccount}
            tone="ghost"
          >
            <Icon icon={Logout01Icon} size={16} />
            {switchAccount.isPending
              ? t(computersMessages.signingOut)
              : t(computersMessages.useAnotherAccount)}
          </Button>
          <Button
            disabled={
              !selectedTenant ||
              !verifiedSession ||
              switchInProgress ||
              enrollment.isPending ||
              replacementReason !== null
            }
            onClick={handleEnroll}
            tone="primary"
          >
            {enrollment.isPending
              ? t(computersMessages.connectingRequest)
              : request.existingComputerId
                ? t(computersMessages.reconnectComputer)
                : t(computerSetupMessages.connectComputer)}
          </Button>
        </footer>
      </section>
      <LogoutConfirmationDialog />
    </main>
  );
}

const requiresLocalIdentityReplacement = (error: unknown): boolean =>
  error instanceof TeamHubError &&
  ((error.status === 410 && error.code === "LOCAL_COMPUTER_REMOVED") ||
    (error.status === 404 && error.code === "INVALID_ENROLLMENT"));

function InvalidConnectionRequest({
  computersSettingsTo,
}: {
  computersSettingsTo?: string;
}) {
  const t = useT();
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-5 py-10 text-foreground">
      <section className="w-full max-w-[440px] rounded-2xl border border-border bg-card p-6 text-center shadow-md">
        <span className="mx-auto mb-4 flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon icon={Alert02Icon} size={20} />
        </span>
        <h1 className="text-lg font-semibold tracking-tight text-app-ink">
          {t(computersMessages.invalidRequestTitle)}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {t(computersMessages.invalidRequestBody)}
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          {computersSettingsTo ? (
            <Link
              className={buttonClassName({ tone: "primary" })}
              to={computersSettingsTo}
            >
              {t(computersMessages.openComputersSettings)}
            </Link>
          ) : null}
          <Link
            className={buttonClassName({
              tone: computersSettingsTo ? "secondary" : "primary",
            })}
            to="/"
          >
            {t(computersMessages.backToLingerX)}
          </Link>
        </div>
      </section>
    </main>
  );
}

const parseConnectRequest = (
  searchParams: URLSearchParams,
): ConnectRequest | null => {
  const expectedKeys = [
    "code_challenge",
    "display_name",
    "redirect_uri",
    "state",
  ];
  const keys = [...searchParams.keys()].sort();
  if (
    (keys.join(",") !== [...expectedKeys].sort().join(",") &&
      keys.join(",") !== [...expectedKeys, "computer_id"].sort().join(",")) ||
    keys.some((key) => searchParams.getAll(key).length !== 1)
  ) {
    return null;
  }
  const codeChallenge = searchParams.get("code_challenge") ?? "";
  const displayName = searchParams.get("display_name") ?? "";
  const existingComputerId = searchParams.get("computer_id") ?? undefined;
  const redirectUri = safeLoopbackCallback(
    searchParams.get("redirect_uri") ?? "",
  );
  const state = searchParams.get("state") ?? "";
  if (
    !PKCE_PATTERN.test(codeChallenge) ||
    !PKCE_PATTERN.test(state) ||
    displayName.trim().length === 0 ||
    displayName.length > 120 ||
    (existingComputerId !== undefined &&
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(existingComputerId)) ||
    !redirectUri
  ) {
    return null;
  }
  return {
    codeChallenge,
    displayName,
    ...(existingComputerId ? { existingComputerId } : {}),
    redirectUri,
    state,
  };
};

const safeLoopbackCallback = (value: string): URL | null => {
  let callback: URL;
  try {
    callback = new URL(value);
  } catch {
    return null;
  }
  const port = Number(callback.port);
  return callback.protocol === "http:" &&
    callback.hostname === "127.0.0.1" &&
    callback.host === `127.0.0.1:${callback.port}` &&
    callback.pathname === "/callback" &&
    callback.username === "" &&
    callback.password === "" &&
    callback.search === "" &&
    callback.hash === "" &&
    Number.isSafeInteger(port) &&
    port > 0 &&
    port <= 65535
    ? callback
    : null;
};
