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

interface SessionVerificationRecord {
  activeFetchPending: boolean;
  completedFetchGen: number;
  fetchTargetSessionKey: string | null;
  lastNetworkVerifiedKey: string | null;
  quarantinedKeys: Set<string>;
  startedFetchGen: number;
}

const sessionVerificationByClient = new WeakMap<
  QueryClient,
  SessionVerificationRecord
>();

function getSessionVerificationRecord(
  queryClient: QueryClient,
): SessionVerificationRecord {
  let record = sessionVerificationByClient.get(queryClient);
  if (!record) {
    record = {
      activeFetchPending: false,
      completedFetchGen: 0,
      fetchTargetSessionKey: null,
      lastNetworkVerifiedKey: null,
      quarantinedKeys: new Set<string>(),
      startedFetchGen: 0,
    };
    sessionVerificationByClient.set(queryClient, record);
  }
  return record;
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
  const verificationRecord = getSessionVerificationRecord(queryClient);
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

  const extractedSession =
    !sessionRemoved && session.status === "success"
      ? extractVerifiedSession(session.data)
      : null;
  const sessionNeedsReverification =
    extractedSession !== null &&
    verificationRecord.quarantinedKeys.has(
      sessionIdentityKey(extractedSession),
    );
  const verifiedSession = sessionNeedsReverification ? null : extractedSession;
  const sessionStalledWithoutData =
    session.status === "pending" && session.fetchStatus === "idle";
  const sessionUnavailable =
    sessionRemoved ||
    sessionNeedsReverification ||
    session.isError ||
    sessionStalledWithoutData ||
    (session.status === "success" && verifiedSession === null);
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
      attemptSeqRef.current += 1;
      activeActionRef.current = null;
      activeEnrollAttemptRef.current = null;
    };
  }, []);

  useEffect(() => {
    const targetKey = sessionQueryOptions.queryKey;
    const record = getSessionVerificationRecord(queryClient);

    // Initialize tracking from any pre-existing fetch that started before this
    // component mounted (or settled/cancelled while unmounted).
    const initialQuery = queryClient
      .getQueryCache()
      .find({ queryKey: targetKey, exact: true });
    if (initialQuery) {
      const initialState = initialQuery.state;
      const initialSession = extractVerifiedSession(initialState.data);
      if (initialState.fetchStatus === "fetching") {
        if (!record.activeFetchPending) {
          record.activeFetchPending = true;
          record.startedFetchGen = Math.max(record.startedFetchGen, 1);
          record.fetchTargetSessionKey = initialSession
            ? sessionIdentityKey(initialSession)
            : record.fetchTargetSessionKey;
        }
      } else if (record.activeFetchPending) {
        // A tracked fetch ended while no subscriber was mounted; fail closed
        // by quarantining the unconfirmed target/cached identity.
        record.activeFetchPending = false;
        if (record.fetchTargetSessionKey) {
          record.quarantinedKeys.add(record.fetchTargetSessionKey);
        }
        if (initialSession) {
          record.quarantinedKeys.add(sessionIdentityKey(initialSession));
        }
        record.lastNetworkVerifiedKey = null;
        if (mountedRef.current) {
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
      }
    }

    return queryClient.getQueryCache().subscribe((event) => {
      const eventKey = event.query.queryKey;
      if (
        eventKey.length !== targetKey.length ||
        !eventKey.every(
          (part: unknown, index: number) => part === targetKey[index],
        )
      ) {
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
        sessionRemovedRef.current = true;
        if (record.activeFetchPending) {
          record.activeFetchPending = false;
          if (record.fetchTargetSessionKey) {
            record.quarantinedKeys.add(record.fetchTargetSessionKey);
          }
          record.lastNetworkVerifiedKey = null;
        }
        if (activeEnrollAttemptRef.current) {
          record.quarantinedKeys.add(
            sessionIdentityKey(activeEnrollAttemptRef.current),
          );
          record.lastNetworkVerifiedKey = null;
          attemptSeqRef.current += 1;
          activeEnrollAttemptRef.current = null;
        }
        if (mountedRef.current) {
          setSessionRemoved(true);
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
        return;
      }

      if (liveQuery && liveQuery !== event.query) {
        return;
      }

      if (event.type === "added") {
        const addedState = event.query.state;
        if (sessionRemovedRef.current) {
          if (
            addedState.status === "success" ||
            addedState.status === "error"
          ) {
            sessionRemovedRef.current = false;
            if (mountedRef.current) {
              setSessionRemoved(false);
              setSessionCacheEpoch((epoch) => epoch + 1);
            }
          } else if (
            addedState.fetchStatus === "fetching" &&
            mountedRef.current
          ) {
            // Rebind observer to the replacement fetching query without
            // clearing sessionRemoved until a definitive settled result arrives.
            setSessionCacheEpoch((epoch) => epoch + 1);
          }
        }
        return;
      }

      if (event.type !== "updated") {
        return;
      }

      const state = event.query.state;
      const action = event.action;
      if (action.type === "fetch") {
        const current = extractVerifiedSession(state.data);
        record.startedFetchGen += 1;
        record.activeFetchPending = true;
        record.fetchTargetSessionKey = current
          ? sessionIdentityKey(current)
          : activeEnrollAttemptRef.current
            ? sessionIdentityKey(activeEnrollAttemptRef.current)
            : null;
        if (sessionRemovedRef.current && mountedRef.current) {
          // Keep sessionRemoved true until a definitive settled result arrives
          // so cancelling a recovery fetch never wedges the UI without retry.
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
        return;
      }

      if (action.type === "success") {
        const returned = extractVerifiedSession(action.data);
        if (!action.manual) {
          record.activeFetchPending = false;
          if (returned === null) {
            // Malformed real fetch response quarantines displaced identities
            // and permanently invalidates any active attempt.
            if (record.fetchTargetSessionKey) {
              record.quarantinedKeys.add(record.fetchTargetSessionKey);
            }
            if (record.lastNetworkVerifiedKey) {
              record.quarantinedKeys.add(record.lastNetworkVerifiedKey);
            }
            if (activeEnrollAttemptRef.current) {
              record.quarantinedKeys.add(
                sessionIdentityKey(activeEnrollAttemptRef.current),
              );
              attemptSeqRef.current += 1;
              activeEnrollAttemptRef.current = null;
            }
            record.lastNetworkVerifiedKey = null;
          } else {
            const returnedKey = sessionIdentityKey(returned);
            // Quarantine every displaced identity so manual setQueryData
            // cannot restore an unverified old session for subsequent clicks.
            if (
              record.fetchTargetSessionKey &&
              record.fetchTargetSessionKey !== returnedKey
            ) {
              record.quarantinedKeys.add(record.fetchTargetSessionKey);
            }
            if (
              record.lastNetworkVerifiedKey &&
              record.lastNetworkVerifiedKey !== returnedKey
            ) {
              record.quarantinedKeys.add(record.lastNetworkVerifiedKey);
            }
            if (
              activeEnrollAttemptRef.current &&
              sessionIdentityKey(activeEnrollAttemptRef.current) !== returnedKey
            ) {
              record.quarantinedKeys.add(
                sessionIdentityKey(activeEnrollAttemptRef.current),
              );
              attemptSeqRef.current += 1;
              activeEnrollAttemptRef.current = null;
            }
            record.quarantinedKeys.delete(returnedKey);
            record.lastNetworkVerifiedKey = returnedKey;
            record.completedFetchGen = Math.max(
              record.completedFetchGen + 1,
              record.startedFetchGen,
            );
          }
          sessionRemovedRef.current = false;
          if (mountedRef.current) {
            setSessionRemoved(false);
            setSessionCacheEpoch((epoch) => epoch + 1);
          }
          return;
        }
        // Manual setQueryData: never clears quarantinedKeys or advances
        // completedFetchGen, and permanently invalidates an active attempt if it
        // writes a mismatched/malformed session.
        if (
          activeEnrollAttemptRef.current &&
          (!returned ||
            sessionIdentityKey(returned) !==
              sessionIdentityKey(activeEnrollAttemptRef.current))
        ) {
          attemptSeqRef.current += 1;
          activeEnrollAttemptRef.current = null;
        }
        if (sessionRemovedRef.current) {
          sessionRemovedRef.current = false;
          if (mountedRef.current) {
            setSessionRemoved(false);
            setSessionCacheEpoch((epoch) => epoch + 1);
          }
        } else if (
          mountedRef.current &&
          returned !== null &&
          record.quarantinedKeys.has(sessionIdentityKey(returned))
        ) {
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
        return;
      }

      if (
        action.type === "error" ||
        (state.fetchStatus === "idle" && record.activeFetchPending)
      ) {
        record.activeFetchPending = false;
        if (record.fetchTargetSessionKey) {
          record.quarantinedKeys.add(record.fetchTargetSessionKey);
        }
        const current = extractVerifiedSession(state.data);
        if (current) {
          record.quarantinedKeys.add(sessionIdentityKey(current));
        }
        if (activeEnrollAttemptRef.current) {
          record.quarantinedKeys.add(
            sessionIdentityKey(activeEnrollAttemptRef.current),
          );
        }
        record.lastNetworkVerifiedKey = null;
        if (action.type === "error" && sessionRemovedRef.current) {
          sessionRemovedRef.current = false;
          if (mountedRef.current) {
            setSessionRemoved(false);
          }
        }
        if (mountedRef.current) {
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
      }
    });
  }, [queryClient, sessionQueryOptions.queryKey]);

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
    const liveState = queryClient.getQueryState(sessionQueryOptions.queryKey);
    if (
      !liveState ||
      liveState.status !== "success" ||
      liveState.fetchStatus !== "idle"
    ) {
      return null;
    }
    const extracted = extractVerifiedSession(liveState.data);
    if (
      !extracted ||
      getSessionVerificationRecord(queryClient).quarantinedKeys.has(
        sessionIdentityKey(extracted),
      )
    ) {
      return null;
    }
    return extracted;
  }

  function isAttemptLiveSessionValidSync(attempt: EnrollmentAttempt): boolean {
    if (
      !mountedRef.current ||
      attemptSeqRef.current !== attempt.attemptId ||
      latestContextRef.current.contextKey !== attempt.contextKey ||
      getSessionVerificationRecord(queryClient).quarantinedKeys.has(
        sessionIdentityKey(attempt),
      )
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
    const record = getSessionVerificationRecord(queryClient);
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
      const completedBefore = record.completedFetchGen;
      try {
        await query.promise;
        const afterState = queryClient.getQueryState(
          sessionQueryOptions.queryKey,
        );
        // Require a real non-manual fetch success matching a valid session
        // (not merely a manual setQueryData write followed by cancellation).
        const fetchActuallySucceeded =
          record.completedFetchGen > completedBefore &&
          afterState?.status === "success";
        verificationInconclusive = !fetchActuallySucceeded;
        if (verificationInconclusive) {
          record.quarantinedKeys.add(sessionIdentityKey(attempt));
          record.lastNetworkVerifiedKey = null;
          if (mountedRef.current) {
            setSessionCacheEpoch((epoch) => epoch + 1);
          }
        }
      } catch {
        // Cancelled or failed verification; never trust reverted cached success
        // unless a subsequent matching real fetch succeeds.
        verificationInconclusive = true;
        record.quarantinedKeys.add(sessionIdentityKey(attempt));
        record.lastNetworkVerifiedKey = null;
        if (mountedRef.current) {
          setSessionCacheEpoch((epoch) => epoch + 1);
        }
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
    // Preserve inconclusive verification state across attempts; never reset
    // unverifiedSessionKeysRef or sessionRefetchTrackerRef here.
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
