import {
  Alert02Icon,
  LaptopIcon,
  Logout01Icon,
  SecurityCheckIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Select, SelectItem } from "@/components/ui/select";
import { authMessages } from "@/features/auth/auth.messages";
import { useLogout } from "@/features/auth/use-logout";
import {
  teamHubSessionQueryOptions,
  teamHubTenantsQueryOptions,
} from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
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

interface ActiveAction {
  readonly attemptId: number;
  readonly kind: "enroll" | "switch";
}

interface EnrollmentAttempt {
  readonly accountId: string | null;
  readonly attemptId: number;
  readonly codeChallenge: string;
  readonly contextKey: string;
  readonly displayName: string;
  readonly existingComputerId?: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly tenantId: string;
}

interface ReplacementState {
  readonly contextKey: string;
  readonly reason: "removed" | "wrong-account";
}

interface LatestConnectContext {
  readonly accountId: string | null;
  readonly contextKey: string | null;
  readonly sessionFailed: boolean;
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
  const session = useQuery(sessionQueryOptions);
  const tenants = useQuery(teamHubTenantsQueryOptions(client));
  const [requestedTenantId, setRequestedTenantId] = useState("");
  const [replacement, setReplacement] = useState<ReplacementState | null>(null);
  const [switchEpoch, setSwitchEpoch] = useState(0);
  const selectedTenant =
    tenants.data?.items.find(({ id }) => id === requestedTenantId) ??
    tenants.data?.items[0];

  const contextKey =
    request && selectedTenant
      ? JSON.stringify([
          request.codeChallenge,
          request.redirectUri.toString(),
          request.state,
          request.displayName,
          request.existingComputerId ?? "",
          selectedTenant.id,
        ])
      : null;
  const sessionAccountId = session.data?.identity.account.id ?? null;
  const replacementReason =
    replacement && replacement.contextKey === contextKey
      ? replacement.reason
      : null;

  const mountedRef = useRef(false);
  const attemptSeqRef = useRef(0);
  const activeActionRef = useRef<ActiveAction | null>(null);
  const latestContextRef = useRef<LatestConnectContext>({
    accountId: null,
    contextKey: null,
    sessionFailed: false,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptSeqRef.current += 1;
      activeActionRef.current = null;
    };
  }, []);

  useEffect(() => {
    const prev = latestContextRef.current;
    const contextChanged = prev.contextKey !== contextKey;
    const accountChanged =
      prev.accountId !== null && prev.accountId !== sessionAccountId;
    const sessionNewlyFailed = !prev.sessionFailed && session.isError;
    latestContextRef.current = {
      accountId: sessionAccountId,
      contextKey,
      sessionFailed: session.isError,
    };
    if (contextChanged || accountChanged || sessionNewlyFailed) {
      // Invalidate any in-flight enrollment tied to prior PKCE params, tenant, or session.
      attemptSeqRef.current += 1;
      activeActionRef.current = null;
    }
  }, [contextKey, sessionAccountId, session.isError]);

  const enrollment = useMutation({
    mutationFn: async (attempt: EnrollmentAttempt) => {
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
    onSuccess: (authorization, attempt) => {
      const current = latestContextRef.current;
      const cachedSession = queryClient.getQueryData(
        sessionQueryOptions.queryKey,
      );
      const cachedAccountId = cachedSession?.identity?.account?.id ?? null;
      if (
        !mountedRef.current ||
        attemptSeqRef.current !== attempt.attemptId ||
        current.contextKey !== attempt.contextKey ||
        current.sessionFailed ||
        (attempt.accountId !== null &&
          (current.accountId !== attempt.accountId ||
            (cachedAccountId !== null &&
              cachedAccountId !== attempt.accountId)))
      ) {
        return;
      }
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
    onError: (error, attempt) => {
      if (
        !mountedRef.current ||
        attemptSeqRef.current !== attempt.attemptId ||
        latestContextRef.current.contextKey !== attempt.contextKey ||
        !attempt.existingComputerId ||
        !requiresLocalIdentityReplacement(error)
      ) {
        return;
      }
      setReplacement({
        contextKey: attempt.contextKey,
        reason:
          error instanceof TeamHubError && error.status === 410
            ? "removed"
            : "wrong-account",
      });
    },
    onSettled: (_data, _error, attempt) => {
      if (activeActionRef.current?.attemptId === attempt.attemptId) {
        activeActionRef.current = null;
      }
    },
  });
  const switchAccount = useLogout({
    returnTo: `${location.pathname}${location.search}`,
  });

  useEffect(() => {
    if (
      !switchAccount.isPending &&
      activeActionRef.current?.kind === "switch"
    ) {
      activeActionRef.current = null;
    }
  }, [switchAccount.isPending, switchEpoch]);

  function handleEnroll() {
    if (
      activeActionRef.current !== null ||
      !request ||
      !selectedTenant ||
      !contextKey ||
      enrollment.isPending ||
      switchAccount.isPending ||
      replacementReason !== null
    ) {
      return;
    }
    const attemptId = ++attemptSeqRef.current;
    activeActionRef.current = { attemptId, kind: "enroll" };
    try {
      enrollment.mutate({
        accountId: sessionAccountId,
        attemptId,
        codeChallenge: request.codeChallenge,
        contextKey,
        displayName: request.displayName,
        existingComputerId: request.existingComputerId,
        redirectUri: request.redirectUri.toString(),
        state: request.state,
        tenantId: selectedTenant.id,
      });
    } catch (error) {
      if (activeActionRef.current?.attemptId === attemptId) {
        activeActionRef.current = null;
      }
      throw error;
    }
  }

  function handleSwitchAccount() {
    if (
      activeActionRef.current !== null ||
      !session.data ||
      switchAccount.isPending ||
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

  const confirmReplacement = () => {
    if (!request) return;
    const callback = safeLoopbackCallback(request.redirectUri.toString());
    if (!callback) return;
    callback.searchParams.set("state", request.state);
    callback.searchParams.set("error", "local_computer_replacement_required");
    navigateToCallback(callback.toString());
  };

  const cancelReplacement = () => {
    if (!request) return;
    const callback = safeLoopbackCallback(request.redirectUri.toString());
    if (!callback) return;
    callback.searchParams.set("state", request.state);
    callback.searchParams.set("error", "local_computer_replacement_cancelled");
    navigateToCallback(callback.toString());
  };

  if (!request) {
    const computersSettingsTo =
      session.data && selectedTenant
        ? `/t/${encodeURIComponent(selectedTenant.id)}/settings/computers`
        : undefined;
    return (
      <InvalidConnectionRequest computersSettingsTo={computersSettingsTo} />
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

          {session.data ? (
            <p className="text-sm text-muted-foreground">
              <RichMessage
                message={computersMessages.signedInAs}
                tags={{
                  email: (text) => (
                    <span className="font-medium text-foreground">{text}</span>
                  ),
                }}
                values={{ email: session.data.identity.account.email }}
              />
            </p>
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
                <Button onClick={cancelReplacement}>
                  {t(computersMessages.keepCurrentSetup)}
                </Button>
                <Button onClick={confirmReplacement} tone="danger">
                  {t(computersMessages.replaceLocalIdentity)}
                </Button>
              </div>
            </div>
          ) : enrollment.error ? (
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
              !session.data || switchAccount.isPending || enrollment.isPending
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
              switchAccount.isPending ||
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
