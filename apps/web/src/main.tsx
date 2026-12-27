import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { bootstrapBrowserApp } from "@/app/browser-bootstrap";
import { createAppRoutes } from "@/app/router";
import { startTeamHubSessionActivity } from "@/app/teamhub-session-activity";
import { startTeamHubAuthenticationRuntime } from "@/app/teamhub-authentication-runtime";
import { createAppQueryClient } from "@/app/query-client";
import { markDesktopShell } from "@/app/desktop-shell";
import { preloadFullPageRouteErrorView } from "@/app/route-error-content";
// Fonts load from JS so Vite fingerprints their files; a CSS @import is inlined
// by Tailwind without rewriting the relative font URLs.
import "@fontsource-variable/geist";
import "@fontsource-variable/roboto-slab";
import "@/app/globals.css";
import { loadHanFont } from "@/app/han-font";
import { installVitePreloadRecovery } from "@/app/vite-preload-recovery";
import { DesktopConnectorReturn } from "@/features/apps/desktop-connector-return";
import { trySilentDesktopLocalSignIn } from "@/features/auth/desktop-local-account";
import { createBrowserTeamHubRuntime } from "@/features/teamhub/browser-teamhub-runtime";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { reportLanguageToDesktop } from "@/i18n/desktop-language";
import { restoreLanguage } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

installVitePreloadRecovery({ buildId: import.meta.url });
// index.html applies the stored theme synchronously before first paint; attach
// media/storage/hotkey listeners asynchronously to keep the initial JS graph lean.
void import("@/app/theme").then((module) => {
  module.initTheme();
});
void import("@/app/live-atmosphere").then((module) => {
  module.initLiveAtmosphere();
});
void import("@/app/power-saving").then((module) => {
  module.initPowerSavingMode();
});
markDesktopShell();
loadHanFont(navigator.languages);

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Web app root element was not found.");
}

const root = createRoot(rootElement);
// Restore the remembered language in parallel with router/session bootstrap so
// `/v0/session` and route loaders start immediately, while holding the first
// render until translations are ready (preventing English-to-localized FOUC).
void bootstrapBrowserApp({
  onError: () => {
    root.render(
      <StrictMode>
        <AppUnavailable />
      </StrictMode>,
    );
  },
  onLanguageReady: () => {
    reportLanguageToDesktop();
  },
  prepareApp: prepareBrowserApp,
  renderApp: renderBrowserApp,
  restoreLanguage,
});

function AppUnavailable() {
  const t = useT();
  return (
    <main
      className="flex min-h-dvh items-center justify-center bg-app-canvas px-6 text-center text-app-ink"
      role="alert"
    >
      <div>
        <h1 className="text-lg">{t(commonMessages.unavailableTitle)}</h1>
        <p className="mt-2 text-sm text-app-muted">
          {t(commonMessages.unavailableBody)}
        </p>
        <button
          className="mt-5 min-h-10 bg-app-action px-3 text-[14px] font-medium text-app-action-foreground hover:bg-app-action-hover [border-radius:var(--app-button-radius-large)]"
          onClick={() => globalThis.location.reload()}
          type="button"
        >
          {t(commonMessages.tryAgain)}
        </button>
      </div>
    </main>
  );
}

const LazyToastViewport = lazy(async () => ({
  default: (await import("@/components/ui/toast")).ToastViewport,
}));

function AppToastHost() {
  return (
    <Suspense fallback={null}>
      <LazyToastViewport />
    </Suspense>
  );
}

interface PreparedBrowserApp {
  readonly queryClient: ReturnType<typeof createAppQueryClient>;
  readonly router: ReturnType<typeof createBrowserRouter>;
  readonly runtime: ReturnType<typeof createBrowserTeamHubRuntime>;
}

function prepareBrowserApp(): PreparedBrowserApp {
  const queryClient = createAppQueryClient();
  const runtime = createBrowserTeamHubRuntime();
  const router = createBrowserRouter(createAppRoutes(queryClient, runtime));

  startTeamHubAuthenticationRuntime({
    currentLocation: () => router.state.location,
    navigate: async (to, options) => await router.navigate(to, options),
    probeSession: async () => {
      await teamHubData(runtime.client.api.GET("/v0/session"));
    },
    queryClient,
    recoverSession: trySilentDesktopLocalSignIn,
  });

  startTeamHubSessionActivity({
    queryClient,
    renewSession: () => teamHubData(runtime.client.api.POST("/v0/session")),
    seedGenerationLanguage: (language) =>
      teamHubDone(
        runtime.client.api.PUT("/v0/account/generation-language", {
          body: { language, only_if_unset: true },
        }),
      ),
  });

  return { queryClient, router, runtime };
}

function renderBrowserApp({
  queryClient,
  router,
  runtime,
}: PreparedBrowserApp) {
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DesktopConnectorReturn />
          <RouterProvider router={router} />
          <AppToastHost />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );

  // Warm the full-page route error surface off the critical path so it stays
  // ready if the session later goes offline or the web host restarts.
  const warmRouteErrorSurface = () => {
    if (navigator.onLine !== false) {
      preloadFullPageRouteErrorView();
    }
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(warmRouteErrorSurface);
  } else {
    window.setTimeout(warmRouteErrorSurface, 1_500);
  }
}
