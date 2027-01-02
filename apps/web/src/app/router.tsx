/* oxlint-disable react-doctor/only-export-components -- Route factories and route surfaces share one app-owned interface. */
import { Compass01Icon } from "@hugeicons/core-free-icons";
import type { QueryClient } from "@tanstack/react-query";
import { Suspense, useEffect } from "react";
import {
  Navigate,
  redirect,
  type RouteObject,
  type LoaderFunction,
  useLocation,
  useNavigate,
  useParams,
  useRouteError,
} from "react-router";

import { authenticationOperation } from "@/features/auth/authentication-operation";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { authenticatedLoginDestination } from "@/features/auth/authentication-return-to";
import { trySilentDesktopLocalSignIn } from "@/features/auth/desktop-local-account";
import {
  anotherMeQueryOptions,
  clearTeamHubQueries,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryKey,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  teamHubSessionQueryKey,
  teamHubSessionQueryOptions,
  teamHubTenantQueryOptions,
  teamHubTenantsQueryOptions,
  tenantRoomsQueryOptions,
  tenantAgentsQueryOptions,
} from "@/features/rooms/bootstrap-queries";
import { pickLandingRoom, readLastRoom } from "@/features/rooms/last-room";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import {
  loadRoomShellRoute,
  preloadRoomShell,
  waitForPendingRoomShellPreloads,
} from "@/features/rooms/room-shell-loader";
import {
  LazyRoomChat,
  preloadRoomChat,
  waitForPendingRoomChatPreloads,
} from "@/features/rooms/room-chat-loader";
import {
  loadRoomSurfaceRoute,
  waitForPendingRoomSurfacePreloads,
} from "@/features/rooms/room-surface-loader";
import { routeLayoutKey } from "@/features/rooms/route-layout-key";
import { RoomChatLoading } from "@/features/rooms/room-chat-loading";
import { shellExtrasMessages } from "@/features/rooms/shell-extras.messages";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import type { LibraryRouteKey } from "./routes/library-route-loaders";
import type { SecondaryRouteKey } from "./routes/secondary-route-loaders";
import type { SettingsRouteKey } from "./routes/settings-route-loaders";
import {
  FullPageRouteErrorSurface,
  PanelRouteErrorSurface,
} from "./route-error-surfaces";
import { routePagesMessages } from "./route-pages.messages";

const OAUTH_COMPLETE_PATH = "/oauth/composio-complete";

function lazySettingsRoute(key: SettingsRouteKey) {
  return async () =>
    (await import("./routes/settings-route-loaders")).loadSettingsRoute(key);
}

function lazyLibraryRoute(key: LibraryRouteKey) {
  return async () =>
    (await import("./routes/library-route-loaders")).loadLibraryRoute(key);
}

function lazySecondaryRoute(key: SecondaryRouteKey) {
  return async () =>
    (await import("./routes/secondary-route-loaders")).loadSecondaryRoute(key);
}

/** Waits for fire-and-forget Room chunk preloads started by route loaders to settle. */
export async function waitForPendingRoomPreloads(): Promise<void> {
  await Promise.all([
    waitForPendingRoomShellPreloads(),
    waitForPendingRoomSurfacePreloads(),
    waitForPendingRoomChatPreloads(),
  ]);
}

export function createAppRoutes(
  queryClient: QueryClient,
  runtime: TeamHubRuntime,
): RouteObject[] {
  const { client } = runtime;
  const loadRoomBootstrap = createRoomBootstrapLoader(queryClient, client);

  return [
    {
      element: <InitialAppLoading />,
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      loader: withAuthenticationDeadline(async ({ request }) => {
        const loadRoot = async () => {
          const silentAuth =
            queryClient.getQueryData(teamHubSessionQueryKey) === undefined;
          const [sessionResult, tenantsResult] = await Promise.allSettled([
            queryClient.fetchQuery(teamHubSessionQueryOptions(client)),
            queryClient.fetchQuery(
              teamHubTenantsQueryOptions(client, { silentAuth }),
            ),
          ]);

          // Inspect session before tenants so a 401 always redirects to /login
          // even when a parallel tenants request failed first with a 5xx/network error.
          if (sessionResult.status === "rejected") throw sessionResult.reason;
          if (tenantsResult.status === "rejected") throw tenantsResult.reason;

          return {
            session: sessionResult.value,
            tenants: tenantsResult.value,
          };
        };

        try {
          let loaded: Awaited<ReturnType<typeof loadRoot>>;
          try {
            loaded = await loadRoot();
          } catch (error) {
            loaded = await recoverDesktopSessionOnAuthError(
              error,
              request.signal,
              queryClient,
              loadRoot,
            );
          }

          const { session, tenants } = loaded;
          const targetTenant = tenants.items[0];

          if (!targetTenant) {
            throw new Error(translate(shellExtrasMessages.noSpace));
          }

          if (!request.signal.aborted) {
            queryClient.setQueryData(
              teamHubIdentityQueryOptions(client).queryKey,
              session.identity,
            );
            queryClient.setQueryData(
              teamHubTenantQueryOptions(client, targetTenant.id).queryKey,
              targetTenant,
            );
          }

          void preloadRoomShell();
          void preloadRoomChat();
          const roomId = await landingRoomId(
            queryClient,
            client,
            targetTenant.id,
          );

          throw redirect(
            roomId
              ? `/t/${targetTenant.id}/rooms/${roomId}/chat`
              : `/t/${targetTenant.id}/rooms`,
          );
        } catch (error) {
          request.signal.throwIfAborted();
          redirectAuthenticationError(error, queryClient);
          throw error;
        }
      }),
      path: "/",
    },
    {
      lazy: () =>
        authenticationOperation(new AbortController().signal, async () => ({
          Component: (await import("@/features/auth/teamhub-login-page"))
            .TeamHubLoginPage,
        })),
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      loader: withAuthenticationDeadline(async ({ request }) => {
        // Signed-in users visiting the login page go straight to the product entry; the session check always asks the server,
        // so a cache left over after sign-out cannot send the user back to a protected page.
        try {
          await queryClient.fetchQuery({
            ...teamHubSessionQueryOptions(client),
            staleTime: 0,
          });
        } catch {
          // When signed out or the session is unavailable, keep the login page and let the login flow handle it.
          return null;
        }
        throw redirect(
          authenticatedLoginDestination(new URL(request.url).searchParams),
        );
      }),
      path: "/login",
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      path: "/shared-room-history",
      lazy: lazySecondaryRoute("shared-room-history"),
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      path: "/s/garden/:token",
      lazy: lazySecondaryRoute("shared-wiki-garden"),
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      path: "/s/panel/:token",
      lazy: lazySecondaryRoute("shared-live-panel"),
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      path: "/remote",
      lazy: lazySecondaryRoute("remote-relay"),
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      lazy: lazySecondaryRoute("oauth-complete"),
      path: OAUTH_COMPLETE_PATH,
    },
    {
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      lazy: () =>
        authenticationOperation(
          new AbortController().signal,
          lazySecondaryRoute("connect-computer"),
        ),
      loader: withAuthenticationDeadline(async ({ request }) => {
        const loadConnectComputer = () => {
          const silentAuth =
            queryClient.getQueryData(teamHubSessionQueryKey) === undefined;
          return Promise.all([
            queryClient.ensureQueryData(teamHubSessionQueryOptions(client)),
            queryClient.ensureQueryData(
              teamHubTenantsQueryOptions(client, { silentAuth }),
            ),
          ]);
        };
        try {
          try {
            await loadConnectComputer();
          } catch (error) {
            await recoverDesktopSessionOnAuthError(
              error,
              request.signal,
              queryClient,
              loadConnectComputer,
            );
          }
          return null;
        } catch (error) {
          request.signal.throwIfAborted();
          const current = new URL(request.url);
          const returnTo = `${current.pathname}${current.search}`;
          redirectAuthenticationError(
            error,
            queryClient,
            `/login?return_to=${encodeURIComponent(returnTo)}`,
          );
          throw error;
        }
      }),
      path: "/connect-computer",
    },
    {
      children: [
        {
          lazy: () =>
            authenticationOperation(new AbortController().signal, async () => ({
              Component: (await import("@/features/rooms/room-empty-page"))
                .RoomEmptyPage,
            })),
          ErrorBoundary: PanelRouteErrorSurface,
          loader: withAuthenticationDeadline(async ({ params, request }) => {
            const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
            void preloadRoomShell();
            void preloadRoomChat();
            const roomId = await landingRoomId(queryClient, client, tenantId);

            if (roomId) {
              // Carries an opened Settings section into the Room behind it.
              throw redirect(
                `/t/${tenantId}/rooms/${roomId}/chat${new URL(request.url).search}`,
              );
            }

            return null;
          }),
          path: "rooms",
        },
        {
          lazy: () =>
            authenticationOperation(
              new AbortController().signal,
              lazySecondaryRoute("catch-up"),
            ),
          ErrorBoundary: PanelRouteErrorSurface,
          path: "rooms/catch-up",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("step-out"),
          path: "rooms/:roomId/step-out",
        },
        {
          lazy: loadRoomSurfaceRoute,
          errorElement: <RoomRouteErrorSurface queryClient={queryClient} />,
          loader: ({ params }) => {
            const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
            const roomId = requireRoomRouteParam(params.roomId, "Room");
            void preloadRoomShell();
            void preloadRoomChat();
            // Direct-room composers need this directory. Start it alongside
            // the authoritative Room requests without making it a route gate.
            void queryClient.prefetchQuery(
              tenantAgentsQueryOptions(client, tenantId),
            );
            // Capture only a complete, successful destination cache. The
            // authoritative bootstrap still runs before Room event catch-up.
            const cachedMessages = queryClient.getQueryData(
              roomMessagesInfiniteQueryOptions(client, tenantId, roomId)
                .queryKey,
            );
            const cachedProjection = [
              roomMessagesInfiniteQueryOptions(client, tenantId, roomId)
                .queryKey,
              roomQueryOptions(client, tenantId, roomId).queryKey,
              roomMembersQueryOptions(client, tenantId, roomId).queryKey,
            ].every((queryKey) => {
              const state = queryClient.getQueryState(queryKey);
              return state?.status === "success" && !state.isInvalidated;
            });
            return {
              initialRoomSeq: cachedProjection
                ? cachedMessages?.pages[0]?.snapshot_room_seq
                : undefined,
              ...loadRoomBootstrap(tenantId, roomId),
            };
          },
          path: "rooms/:roomId",
          shouldRevalidate: ({
            currentUrl,
            defaultShouldRevalidate,
            nextUrl,
          }) =>
            routeLayoutKey(currentUrl.pathname) ===
            routeLayoutKey(nextUrl.pathname)
              ? false
              : defaultShouldRevalidate,
          children: [
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("hand-off"),
              path: "hand-off",
            },
            {
              loader: ({ params }) => {
                const tenantId = requireRoomRouteParam(
                  params.tenantId,
                  "Tenant",
                );
                const roomId = requireRoomRouteParam(params.roomId, "Room");
                throw redirect(`/t/${tenantId}/rooms/${roomId}/chat`);
              },
              index: true,
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              element: (
                <Suspense fallback={<RoomChatLoading />}>
                  <LazyRoomChat />
                </Suspense>
              ),
              path: "chat",
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("room-work"),
              path: "working",
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("room-add-document"),
              path: "add-document",
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("work-moves"),
              path: "how-work-moves",
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("who-manages"),
              path: "who-manages",
            },
            {
              ErrorBoundary: PanelRouteErrorSurface,
              lazy: lazySecondaryRoute("steer-run"),
              path: "steer",
            },
          ],
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          loader: ({ params, request }) => {
            const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
            throw redirect(
              `/t/${tenantId}/settings/general${new URL(request.url).search}`,
            );
          },
          path: "profile",
        },
        createWorkItemDashboardRoute(queryClient, client, "dashboard"),
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("work-item-pair"),
          path: "dashboard/side-by-side",
        },
        createWorkItemDashboardRoute(
          queryClient,
          client,
          "dashboard/:workItemId",
        ),
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("work-item-story"),
          path: "work-items/:workItemId",
        },
        createWorkspaceRoute(),
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("jump"),
          path: "jump",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("who-is-speaking"),
          path: "voices",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("hearing"),
          path: "hearing",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("who-is-awake"),
          path: "awake",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("surprise-room"),
          path: "surprise",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("agent-can-do"),
          path: "agents/:agentId/can-do",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("connected-apps"),
          path: "apps",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("routines"),
          path: "automations",
        },
        {
          element: <LegacyRoutinesRedirect />,
          path: "routines",
        },
        {
          element: <LegacyRoutinesRedirect />,
          path: "routines/*",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("briefing"),
          path: "briefing",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("world-radio"),
          path: "radio",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("studio"),
          path: "studio",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("moments"),
          path: "moments",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("ideas"),
          path: "ideas",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("goals"),
          path: "goals",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("evolution-atlas"),
          path: "evolution",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: () =>
            import("@/features/rooms/ephemeral-chat-lingerx/ephemeral-chat-view"),
          path: "temporary-chat",
        },
        {
          ErrorBoundary: PanelRouteErrorSurface,
          lazy: lazySecondaryRoute("wrapped"),
          path: "wrapped",
        },
        {
          path: "apps/webhooks",
          loader: ({ params }) =>
            redirect(`/t/${params.tenantId}/apps?tab=webhooks`),
        },
        {
          path: "computers",
          loader: ({ params, request }) =>
            redirect(
              `/t/${params.tenantId}/settings/computers${new URL(request.url).search}`,
            ),
        },
        createSettingsRoute(),
        {
          // Unknown Space paths keep the rail, so the reader can still navigate.
          element: <NotFoundRoute inShell />,
          path: "*",
        },
      ],
      lazy: loadRoomShellRoute,
      ErrorBoundary: FullPageRouteErrorSurface,
      HydrateFallback: InitialAppLoading,
      loader: withAuthenticationDeadline(async ({ params, request }) => {
        const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
        const silentAuth =
          queryClient.getQueryData(teamHubSessionQueryKey) === undefined;

        // Sidebar data starts alongside authorization but cannot gate the Room.
        void queryClient.prefetchQuery(
          tenantRoomsQueryOptions(client, tenantId, { silentAuth }),
        );

        const loadShell = () =>
          Promise.all([
            queryClient.ensureQueryData(teamHubSessionQueryOptions(client)),
            queryClient.ensureQueryData(
              teamHubIdentityQueryOptions(client, { silentAuth }),
            ),
            queryClient.ensureQueryData(
              teamHubTenantQueryOptions(client, tenantId, { silentAuth }),
            ),
          ]);

        try {
          try {
            await loadShell();
          } catch (error) {
            await recoverDesktopSessionOnAuthError(
              error,
              request.signal,
              queryClient,
              async () => {
                void queryClient.prefetchQuery(
                  tenantRoomsQueryOptions(client, tenantId),
                );
                return await loadShell();
              },
            );
          }
        } catch (error) {
          request.signal.throwIfAborted();
          redirectAuthenticationError(error, queryClient);
          throw error;
        }

        return null;
      }),
      path: "/t/:tenantId",
      shouldRevalidate: ({
        currentParams,
        defaultShouldRevalidate,
        formMethod,
        nextParams,
      }) => {
        if (
          formMethod === undefined &&
          currentParams.tenantId !== undefined &&
          currentParams.tenantId === nextParams.tenantId &&
          queryClient.getQueryData(teamHubSessionQueryKey) !== undefined &&
          queryClient.getQueryData(
            teamHubIdentityQueryOptions(client).queryKey,
          ) !== undefined &&
          queryClient.getQueryData(
            teamHubTenantQueryOptions(client, currentParams.tenantId).queryKey,
          ) !== undefined
        ) {
          return false;
        }
        return defaultShouldRevalidate;
      },
    },
    {
      element: <NotFoundRoute />,
      path: "*",
    },
  ];
}

function createWorkItemDashboardRoute(
  queryClient: QueryClient,
  client: TeamHubClient,
  path: "dashboard" | "dashboard/:workItemId",
): RouteObject {
  return {
    ErrorBoundary: PanelRouteErrorSurface,
    lazy: lazySecondaryRoute("work-items"),
    loader: async ({ params, request }) => {
      const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
      const { prefetchWorkItemDashboardRoute } =
        await import("./routes/secondary-route-loaders");
      return await prefetchWorkItemDashboardRoute({
        client,
        queryClient,
        requestUrl: request.url,
        tenantId,
        workItemId: params.workItemId,
      });
    },
    path,
  };
}

async function loadLibraryGuidePage() {
  const { LibraryGuidePage } =
    await import("@/features/library/guides/library-guide-page");
  return { Component: LibraryGuidePage };
}

interface RoomBootstrapData {
  initialRoomSeq: number;
}
type RoomBootstrapLoader = (
  tenantId: string,
  roomId: string,
) => RoomBootstrapTask;
interface RoomBootstrapTask {
  presentation: Promise<RoomBootstrapData>;
  bootstrap: Promise<RoomBootstrapData>;
}

// Surface authorization failures immediately, then purge once more after all
// parallel reads settle: a late sibling must never refill a denied Room cache.
function clearDeniedRoomCache(
  error: unknown,
  queryClient: QueryClient,
  tenantId: string | undefined,
  roomId: string | undefined,
) {
  if (!(error instanceof TeamHubError)) return;
  if (error.status === 401) {
    clearTeamHubQueries(queryClient);
  } else if (
    tenantId &&
    roomId &&
    (error.status === 403 || error.status === 404)
  ) {
    queryClient.removeQueries({ queryKey: roomQueryKey(tenantId, roomId) });
  }
}

function clearDenialAfterSettlement(
  tasks: readonly Promise<unknown>[],
  queryClient: QueryClient,
  tenantId: string,
  roomId: string,
) {
  void Promise.allSettled(tasks).then((results) => {
    for (const result of results) {
      if (result.status === "rejected") {
        clearDeniedRoomCache(result.reason, queryClient, tenantId, roomId);
      }
    }
  });
}

// The cached Room subtree can still have active query observers when the
// bootstrap rejects. Purge again after its error boundary has replaced it,
// otherwise a pending observer may refill the denied Room cache in the gap.
function RoomRouteErrorSurface({ queryClient }: { queryClient: QueryClient }) {
  const { tenantId, roomId } = useParams();
  const error = useRouteError();
  useEffect(() => {
    clearDeniedRoomCache(error, queryClient, tenantId, roomId);
  }, [error, queryClient, roomId, tenantId]);
  return <PanelRouteErrorSurface />;
}

function createRoomBootstrapLoader(
  queryClient: QueryClient,
  client: TeamHubClient,
): RoomBootstrapLoader {
  const pending = new Map<string, RoomBootstrapTask>();

  return (tenantId, roomId) => {
    const key = JSON.stringify([tenantId, roomId]);
    const existing = pending.get(key);
    if (existing) {
      return existing;
    }

    const task = loadRoomBootstrapProjection(
      queryClient,
      client,
      tenantId,
      roomId,
    );
    const handleError = (error: unknown) => {
      clearDeniedRoomCache(error, queryClient, tenantId, roomId);
      throw error;
    };
    const result = {
      presentation: task.presentation.catch(handleError),
      bootstrap: task.bootstrap.catch(handleError),
    };
    pending.set(key, result);
    const clear = () => {
      if (pending.get(key) === result) {
        pending.delete(key);
      }
    };
    // Either stage may outlive its route (cached or abandoned navigation).
    // Keep the rejection observable to Await without leaking an unhandled promise.
    void result.presentation.then(
      () => {},
      () => {},
    );
    void result.bootstrap.then(clear, clear);
    return result;
  };
}

function loadRoomBootstrapProjection(
  queryClient: QueryClient,
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
): RoomBootstrapTask {
  const room = roomQueryOptions(client, tenantId, roomId);
  const members = roomMembersQueryOptions(client, tenantId, roomId);
  const messages = queryClient.ensureInfiniteQueryData(
    roomMessagesInfiniteQueryOptions(client, tenantId, roomId),
  );
  const authorization = Promise.all([
    queryClient.cancelQueries({ exact: true, queryKey: room.queryKey }),
    queryClient.cancelQueries({ exact: true, queryKey: members.queryKey }),
  ]).then(() => {
    const roomRefresh = queryClient.fetchQuery({ ...room, staleTime: 0 });
    const membersRefresh = queryClient.fetchQuery({ ...members, staleTime: 0 });
    clearDenialAfterSettlement(
      [messages, roomRefresh, membersRefresh],
      queryClient,
      tenantId,
      roomId,
    );
    return Promise.all([roomRefresh, membersRefresh]);
  });
  const firstPass = Promise.all([messages, authorization]).then(
    ([history, [roomSnapshot, membersSnapshot]]) => {
      const initialRoomSeq = history.pages[0]?.snapshot_room_seq ?? 0;
      return {
        initialRoomSeq,
        refreshRoom:
          roomSnapshot.snapshot_room_seq === undefined ||
          roomSnapshot.snapshot_room_seq < initialRoomSeq,
        refreshMembers:
          membersSnapshot.snapshot_room_seq === undefined ||
          membersSnapshot.snapshot_room_seq < initialRoomSeq,
      };
    },
  );
  const presentation = firstPass;
  // Refresh Room projections older than the Message watermark before realtime starts.
  const bootstrap = presentation.then(async (ready) => {
    // These are individually typed query options; the heterogeneous array
    // cannot retain each query key's data tag in TypeScript.
    const reads = [
      ...(ready.refreshRoom ? [room] : []),
      ...(ready.refreshMembers ? [members] : []),
    ].map((options) =>
      queryClient.fetchQuery({ ...options, staleTime: 0 } as Parameters<
        typeof queryClient.fetchQuery
      >[0]),
    );
    clearDenialAfterSettlement(reads, queryClient, tenantId, roomId);
    await Promise.all(reads);
    return ready;
  });
  return {
    presentation,
    bootstrap,
  };
}

/**
 * The Room a Space opens on. After the person has been in a Room, that is the
 * one they left, when it still exists. Otherwise it is the Human's Another Me
 * Chat, where onboarding starts, else the first Room. The starter Rooms share
 * the Chat's creation time, so list order alone would pick one of them by ID.
 * The Room shell reads the Another Me and the identity too, so this adds no
 * request; a failed read only drops that preference.
 */
async function landingRoomId(
  queryClient: QueryClient,
  client: TeamHubClient,
  tenantId: string,
): Promise<string | undefined> {
  const [rooms, anotherMe, identity] = await Promise.all([
    queryClient.ensureQueryData(tenantRoomsQueryOptions(client, tenantId)),
    queryClient
      .ensureQueryData(anotherMeQueryOptions(client, tenantId))
      .catch(() => undefined),
    queryClient
      .ensureQueryData(teamHubIdentityQueryOptions(client))
      .catch(() => undefined),
  ]);
  return pickLandingRoom(
    rooms.items.map((room) => room.id),
    anotherMe?.room_id,
    readLastRoom(identity?.account.id, tenantId),
  );
}

/**
 * Library pages and opened Documents share one Workspace layout, so its
 * sidebar stays mounted while only the content beside it changes.
 */
function createWorkspaceRoute(): RouteObject {
  return {
    children: [
      createLibraryRoute(),
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("mark-moment"),
        path: "documents/:documentId/mark",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("unified-document"),
        path: "documents/:documentId",
      },
      {
        // A Wiki page the running refresh has written but not published.
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("wiki-preview"),
        path: "wiki-preview",
      },
    ],
    lazy: lazyLibraryRoute("layout"),
  };
}

function createLibraryRoute(): RouteObject {
  const redirectToLibrary = ({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never => {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(`/t/${tenantId}/library${new URL(request.url).search}`);
  };

  const redirectToGallery = ({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never => {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    const nextParams = new URLSearchParams(new URL(request.url).search);
    nextParams.set("tab", "gallery");
    throw redirect(`/t/${tenantId}/library?${nextParams.toString()}`);
  };

  const requireMeetingEntry = ({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }) => {
    if (new URL(request.url).searchParams.get("entry")) return null;
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(`/t/${tenantId}/library?tab=meetings`);
  };

  return {
    children: [
      {
        index: true,
        lazy: lazyLibraryRoute("documents-index"),
      },
      { loader: redirectToLibrary, path: "my-documents" },
      { loader: redirectToLibrary, path: "shared-with-me" },
      { loader: redirectToLibrary, path: "documents" },
      { loader: redirectToGallery, path: "gallery" },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("wiki-collection"),
        path: "wiki/:collection?",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("day"),
        path: "day",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("remembered"),
        path: "remembered",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("introduction"),
        path: "introduction",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("life"),
        path: "life",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("life-alchemy"),
        path: "life-alchemy",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("changed"),
        path: "changed",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("carry-decision"),
        loader: requireMeetingEntry,
        path: "carry-decision",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("up-next"),
        path: "up-next",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("meetings-ask"),
        loader: requireMeetingEntry,
        path: "meetings/ask",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("meetings-keep"),
        loader: requireMeetingEntry,
        path: "meetings/keep",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: loadLibraryGuidePage,
        path: "guides/:guideId",
      },
      {
        // One meeting opens by `entry`; the list is the Workspace Meetings tab.
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("meetings"),
        loader: requireMeetingEntry,
        path: "meetings",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("meeting-reminders"),
        loader: requireMeetingEntry,
        path: "meeting-reminders",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("day-shape"),
        path: "day-shape",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("meeting-story"),
        loader: requireMeetingEntry,
        path: "meeting-story",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("pinned-cards"),
        path: "pinned-cards",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("review-cards"),
        path: "review-cards",
      },
      {
        ErrorBoundary: PanelRouteErrorSurface,
        lazy: lazyLibraryRoute("week"),
        path: "week",
      },
    ],
    path: "library",
  };
}

/** Settings is a page in the Space shell; each section owns its address. */
function createSettingsRoute(): RouteObject {
  function openGeneral({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(
      `/t/${tenantId}/settings/general${new URL(request.url).search}`,
    );
  }

  function RedirectToGeneral() {
    const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
    const location = useLocation();
    return (
      <Navigate
        replace
        to={{
          pathname: `/t/${encodeURIComponent(tenantId)}/settings/general`,
          search: location.search,
          hash: location.hash,
        }}
      />
    );
  }

  function openBriefing({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(`/t/${tenantId}/briefing${new URL(request.url).search}`);
  }

  function openModels({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(
      `/t/${tenantId}/settings/models${new URL(request.url).search}`,
    );
  }

  function openConnectors({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): never {
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(`/t/${tenantId}/apps${new URL(request.url).search}`);
  }

  function openServicesForKeysTab({
    params,
    request,
  }: {
    params: { tenantId?: string };
    request: Request;
  }): null {
    if (new URL(request.url).searchParams.get("tab") !== "keys") return null;
    const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
    throw redirect(`/t/${tenantId}/apps`);
  }

  function RedirectToDefaultTool() {
    const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
    const location = useLocation();
    return (
      <Navigate
        replace
        to={{
          pathname: `/t/${encodeURIComponent(tenantId)}/settings/tools/computer-use`,
          search: location.search,
          hash: location.hash,
        }}
      />
    );
  }

  function RedirectLegacyKnowledgeVaults() {
    const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
    const location = useLocation();
    return (
      <Navigate
        replace
        to={{
          pathname: `/t/${encodeURIComponent(tenantId)}/settings/tools/knowledge-vaults`,
          search: location.search,
          hash: location.hash,
        }}
      />
    );
  }

  return {
    children: [
      { Component: RedirectToGeneral, index: true },
      { lazy: lazySettingsRoute("general"), path: "general" },
      { lazy: lazySettingsRoute("data"), path: "data" },
      { lazy: lazySettingsRoute("companion"), path: "companion" },
      { lazy: lazySettingsRoute("trust-network"), path: "trust-network" },
      { lazy: lazySettingsRoute("team-bots"), path: "team-bots" },
      { lazy: lazySettingsRoute("my-rules-review"), path: "my-rules/review" },
      { lazy: lazySettingsRoute("my-rules"), path: "my-rules" },
      { lazy: lazySettingsRoute("skills"), path: "skills" },
      { lazy: lazySettingsRoute("shortcuts"), path: "shortcuts" },
      { lazy: lazySettingsRoute("point-chat"), path: "point-chat" },
      { lazy: lazySettingsRoute("recovery"), path: "recovery" },
      { lazy: lazySettingsRoute("rule-changes"), path: "rule-changes/:ruleId" },
      {
        lazy: lazySettingsRoute("computer-can-do"),
        path: "computers/:computerId/can-do",
      },
      { lazy: lazySettingsRoute("computers"), path: "computers" },
      {
        lazy: async () => ({
          Component: (
            await import("@/features/settings/channels-settings-page")
          ).ChannelsSettingsPage,
        }),
        path: "channels",
      },
      {
        lazy: lazySettingsRoute("models"),
        // Connector provider keys live on Connectors; a `?tab=keys` link lands there.
        loader: openServicesForKeysTab,
        path: "models",
      },
      { lazy: lazySettingsRoute("gateway"), path: "gateway" },
      { lazy: lazySettingsRoute("system-models"), path: "system-models" },
      { lazy: lazySettingsRoute("phones"), path: "phones" },
      { lazy: lazySettingsRoute("voice"), path: "voice" },
      // Services folded into Connectors; old bookmarks land on Connectors.
      { loader: openConnectors, path: "services" },
      { lazy: lazySettingsRoute("system"), path: "system" },
      { lazy: lazySettingsRoute("resources"), path: "resources" },
      { lazy: lazySettingsRoute("privacy-router"), path: "privacy-router" },
      { lazy: lazySettingsRoute("enterprise"), path: "enterprise" },
      { lazy: lazySettingsRoute("extensions"), path: "extensions" },
      { lazy: lazySettingsRoute("connected-apps"), path: "connected-apps" },
      { lazy: lazySettingsRoute("mcp"), path: "mcp" },
      { lazy: lazySettingsRoute("plugins"), path: "plugins" },
      {
        children: [
          { Component: RedirectToDefaultTool, index: true },
          { lazy: lazySettingsRoute("tools-detail"), path: ":toolId" },
        ],
        lazy: lazySettingsRoute("tools-layout"),
        path: "tools",
      },
      // Knowledge Vaults moved under Extensions -> Tools; preserve old bookmarks, query, and hash via replace.
      { Component: RedirectLegacyKnowledgeVaults, path: "knowledge-vaults" },
      // Retired Local AI Lab routes redirect to active Settings destinations.
      { loader: openModels, path: "local-arena" },
      { loader: openModels, path: "model-arena" },
      { loader: openGeneral, path: "ambient-recall" },
      // Legacy settings URL redirects to the top-level Briefing workspace.
      { loader: openBriefing, path: "voice-companion" },
      { lazy: lazySettingsRoute("modules"), path: "modules" },
      { lazy: lazySettingsRoute("labs"), path: "labs" },
      { lazy: lazySettingsRoute("about"), path: "about" },
      { loader: openGeneral, path: "account" },
      { loader: openGeneral, path: "language" },
      { loader: openModels, path: "local-models" },
      { loader: openGeneral, path: "administration" },
      // Security merged into General; old links land on General.
      { loader: openGeneral, path: "security" },
    ],
    ErrorBoundary: PanelRouteErrorSurface,
    // Settings is reachable from every surface, so it stays out of the shell
    // bundle until opened.
    lazy: lazySettingsRoute("layout"),
    path: "settings",
  };
}

export function InitialAppLoading() {
  const t = useT();
  return (
    <main
      aria-busy="true"
      aria-label={t(commonMessages.loadingApp)}
      className="flex min-h-dvh items-center justify-center gap-2 bg-app-canvas text-sm text-app-muted"
    >
      <Spinner />
      {t(commonMessages.loadingAppStatus)}
    </main>
  );
}

async function recoverDesktopSessionOnAuthError<T>(
  error: unknown,
  signal: AbortSignal,
  queryClient: QueryClient,
  retry: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if (!(error instanceof TeamHubError && error.status === 401)) {
    throw error;
  }
  const recovered = await trySilentDesktopLocalSignIn();
  signal.throwIfAborted();
  if (!recovered) {
    throw error;
  }
  clearTeamHubQueries(queryClient);
  return await retry();
}

function redirectAuthenticationError(
  error: unknown,
  queryClient: QueryClient,
  loginPath = "/login",
): never | void {
  if (error instanceof TeamHubError && error.status === 401) {
    clearTeamHubQueries(queryClient);
    throw redirect(loginPath);
  }
}

function LegacyRoutinesRedirect() {
  const { tenantId } = useParams();
  const location = useLocation();
  const resolvedTenantId = requireRoomRouteParam(tenantId, "Tenant");
  return (
    <Navigate
      replace
      to={{
        pathname: `/t/${encodeURIComponent(resolvedTenantId)}/automations`,
        search: location.search,
        hash: location.hash,
      }}
    />
  );
}

function NotFoundRoute({ inShell = false }: { inShell?: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const { tenantId } = useParams();

  return (
    <main
      className={`flex flex-col items-center justify-center bg-app-canvas px-6 py-12 text-center text-app-ink ${inShell ? "h-full min-h-0 flex-1" : "min-h-dvh"}`}
    >
      <div className="flex max-w-sm flex-col items-center gap-4">
        <div
          aria-hidden="true"
          className="flex size-11 items-center justify-center rounded-xl border border-border/70 bg-card text-muted-foreground shadow-xs"
        >
          <Icon icon={Compass01Icon} size={20} />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {t(routePagesMessages.notFoundTitle)}
          </h1>
          <p className="text-sm leading-6 text-muted-foreground">
            {t(routePagesMessages.notFoundSubtitle)}
          </p>
        </div>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
          <Button
            onClick={() => {
              void navigate(tenantId ? `/t/${tenantId}/rooms` : "/");
            }}
            tone="primary"
          >
            {t(routePagesMessages.openMessages)}
          </Button>
          <Button
            onClick={() => {
              void navigate(-1);
            }}
            tone="secondary"
          >
            {t(routePagesMessages.goBack)}
          </Button>
        </div>
      </div>
    </main>
  );
}

// Route failures commit the destination's retry surface instead of retaining
// an indefinitely pending login navigation. Late loader results are discarded.
function withAuthenticationDeadline(loader: LoaderFunction): LoaderFunction {
  return (args) =>
    authenticationOperation(args.request.signal, async (signal) =>
      loader({
        ...args,
        request: new Request(args.request, { signal }),
      }),
    );
}
