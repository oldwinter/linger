import type { QueryClient } from "@tanstack/react-query";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import { safeAuthenticationReturnTo } from "@/features/auth/authentication-return-to";
import { rememberInterruptedPage } from "@/features/auth/interrupted-page";
import { clearTeamHubQueries } from "@/features/rooms/bootstrap-queries";
import {
  subscribeTeamHubSignOut,
  teamHubAuthenticationSignals,
  type TeamHubAuthenticationReason,
  type TeamHubAuthenticationSignals,
} from "@/features/teamhub/teamhub-authentication";

export function startTeamHubAuthenticationRuntime({
  currentLocation,
  navigate,
  probeSession,
  queryClient,
  recoverSession,
  signals = teamHubAuthenticationSignals,
}: {
  currentLocation?: () => { pathname: string; search: string };
  navigate: (to: string, options: { replace: boolean }) => Promise<void> | void;
  probeSession?: () => Promise<void>;
  queryClient: QueryClient;
  recoverSession?: () => Promise<boolean>;
  signals?: TeamHubAuthenticationSignals;
}) {
  let probe: Promise<void> | null = null;
  let generation = 0;

  const clearAuthenticatedState = () => {
    clearTeamHubQueries(queryClient);
    // Feature-owned storage clearers live off the initial bundle until sign-out
    // or session invalidation actually occurs.
    void import("@/features/auth/local-authenticated-state").then((module) => {
      module.clearLocalAuthenticatedStorage();
    });
  };

  const invalidate = (reason: TeamHubAuthenticationReason) => {
    clearAuthenticatedState();
    const location = currentLocation?.();
    if (location && location.pathname !== "/login") {
      rememberInterruptedPage(`${location.pathname}${location.search}`);
    }
    const returnTo = location
      ? safeAuthenticationReturnTo(
          location.pathname === "/login"
            ? new URLSearchParams(location.search).get("return_to")
            : `${location.pathname}${location.search}`,
        )
      : null;
    const params = new URLSearchParams({ reason });
    if (returnTo) params.set("return_to", returnTo);
    void navigate(`/login?${params.toString()}`, { replace: true });
  };

  const unsubscribeSignOut = subscribeTeamHubSignOut(() => {
    generation += 1;
  });

  const unsubscribe = signals.subscribe((kind) => {
    if (kind === "authenticated") {
      generation += 1;
      clearAuthenticatedState();
      void navigate("/", { replace: true });
      return;
    }

    if (!probeSession) {
      invalidate("session-expired");
      return;
    }
    if (probe) {
      return;
    }

    const probeGeneration = generation;
    probe = (async () => {
      try {
        await probeSession();
      } catch (error) {
        if (
          probeGeneration === generation &&
          error instanceof TeamHubError &&
          error.status === 401
        ) {
          if (recoverSession && currentLocation?.().pathname !== "/login") {
            const recovered = await recoverSession().catch(() => false);
            if (currentLocation?.().pathname === "/login") {
              return;
            }
            if (recovered && probeGeneration === generation) {
              try {
                await probeSession();
                if (
                  probeGeneration === generation &&
                  currentLocation?.().pathname !== "/login"
                ) {
                  void queryClient.invalidateQueries();
                }
                return;
              } catch {
                // Recovery sign-in did not yield a valid session; fall through to /login.
              }
            }
          }
          if (probeGeneration === generation) {
            invalidate("session-expired");
          }
        }
      } finally {
        probe = null;
      }
    })();
  });

  return () => {
    generation += 1;
    unsubscribeSignOut();
    unsubscribe();
  };
}
