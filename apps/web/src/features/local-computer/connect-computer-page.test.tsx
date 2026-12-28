import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";

import { browserRoomMessageOutbox } from "@/features/rooms/chat/room-message-outbox";
import { teamHubSessionQueryKey } from "@/features/rooms/room-queries";

import { ConnectComputerPage } from "./connect-computer-page";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConnectComputerPage", () => {
  it("creates a Tenant-scoped enrollment and returns only the short-lived code to loopback", async () => {
    const runtime = createTestTeamHubRuntime();

    const createEnrollment = serveEnrollment(runtime, () => ({
      authorization_code: "c".repeat(43),
      computer_id: "computer-1",
      enrollment_id: "enrollment-1",
      expires_at: "2026-07-30T12:00:00Z",
    }));
    const navigateToCallback = vi.fn();

    renderPage(runtime, navigateToCallback, validConnectPath());

    expect(
      await screen.findByRole("heading", { name: "Connect Alice's Mac" }),
    ).toBeVisible();
    expect(await screen.findByText(/Signed in as/)).toHaveTextContent("jenny");
    const connectButton = screen.getByRole("button", {
      name: "Connect computer",
    });
    await waitFor(() => expect(connectButton).toBeEnabled());
    fireEvent.click(connectButton);

    await waitFor(() => expect(createEnrollment).toHaveBeenCalledOnce());
    expect(createEnrollment).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { tenantId: "tenant-northstar" },
        body: {
          code_challenge: "a".repeat(43),
          display_name: "Alice's Mac",
          redirect_uri: "http://127.0.0.1:45123/callback",
        },
      }),
    );
    await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
    const callback = new URL(navigateToCallback.mock.calls[0]?.[0] as string);
    expect(callback.origin + callback.pathname).toBe(
      "http://127.0.0.1:45123/callback",
    );
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      code: "c".repeat(43),
      enrollment_id: "enrollment-1",
      state: "s".repeat(43),
    });
    expect(callback.href).not.toContain("gateway");
  });

  it("fails closed before TeamHub when the callback is not exact loopback", async () => {
    const runtime = createTestTeamHubRuntime();

    const createEnrollment = serveEnrollment(runtime, () => undefined);

    renderPage(
      runtime,
      vi.fn(),
      validConnectPath("http://localhost:45123/callback"),
    );

    expect(
      await screen.findByRole("heading", {
        name: "Connection request is invalid",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to LingerX" }),
    ).toHaveAttribute("href", "/");
    expect(
      await screen.findByRole("link", { name: "Open Computers settings" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/settings/computers");
    expect(createEnrollment).not.toHaveBeenCalled();
  });

  it("offers Back to LingerX without Computers settings when the request is missing and unauthenticated", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () =>
      teamHubErrorResponse(401, "UNAUTHENTICATED", "Sign in required"),
    );
    runtime.server.on("GET", "/v0/tenants", () =>
      teamHubErrorResponse(401, "UNAUTHENTICATED", "Sign in required"),
    );

    renderPage(runtime, vi.fn(), "/connect-computer");

    expect(
      await screen.findByRole("heading", {
        name: "Connection request is invalid",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Back to LingerX" }),
    ).toHaveAttribute("href", "/");
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Open Computers settings" }),
      ).toBeNull(),
    );
  });

  it("forwards an existing Computer identity for owner-authorized renewal", async () => {
    const runtime = createTestTeamHubRuntime();

    const createEnrollment = serveEnrollment(runtime, () => ({
      authorization_code: "c".repeat(43),
      computer_id: "computer-existing",
      enrollment_id: "enrollment-renewal",
      expires_at: "2026-08-30T12:00:00Z",
    }));

    renderPage(
      runtime,
      vi.fn(),
      `${validConnectPath()}&computer_id=computer-existing`,
    );
    const button = await screen.findByRole("button", {
      name: "Reconnect computer",
    });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);

    await waitFor(() =>
      expect(createEnrollment).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { tenantId: "tenant-northstar" },
          body: {
            code_challenge: "a".repeat(43),
            computer_id: "computer-existing",
            display_name: "Alice's Mac",
            redirect_uri: "http://127.0.0.1:45123/callback",
          },
        }),
      ),
    );
  });

  it.each([
    {
      code: "LOCAL_COMPUTER_REMOVED",
      message: "Local Computer was removed",
      status: 410,
    },
    {
      code: "INVALID_ENROLLMENT",
      message: "Local Computer enrollment is invalid or expired",
      status: 404,
    },
  ])(
    "returns a replacement result to the loopback CLI for $status $code",
    async ({ code, message, status }) => {
      const runtime = createTestTeamHubRuntime();

      serveEnrollment(runtime, () =>
        teamHubErrorResponse(status, code, message),
      );
      const navigateToCallback = vi.fn();

      renderPage(
        runtime,
        navigateToCallback,
        `${validConnectPath()}&computer_id=computer-existing`,
      );
      const button = await screen.findByRole("button", {
        name: "Reconnect computer",
      });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);

      const replacementHeading = await screen.findByText(
        "Confirm Local Computer replacement",
      );
      expect(replacementHeading.closest('[role="alert"]')).toBeInTheDocument();
      expect(navigateToCallback).not.toHaveBeenCalled();

      fireEvent.click(
        screen.getByRole("button", { name: "Replace local identity" }),
      );

      expect(navigateToCallback).toHaveBeenCalledOnce();
      const callback = new URL(navigateToCallback.mock.calls[0]?.[0] as string);
      expect(callback.origin + callback.pathname).toBe(
        "http://127.0.0.1:45123/callback",
      );
      expect(Object.fromEntries(callback.searchParams)).toEqual({
        error: "local_computer_replacement_required",
        state: "s".repeat(43),
      });
    },
  );

  it("returns a cancellation result when the user keeps the current setup", async () => {
    const runtime = createTestTeamHubRuntime();

    serveEnrollment(runtime, () =>
      teamHubErrorResponse(
        404,
        "INVALID_ENROLLMENT",
        "Local Computer enrollment is invalid or expired",
      ),
    );
    const navigateToCallback = vi.fn();

    renderPage(
      runtime,
      navigateToCallback,
      `${validConnectPath()}&computer_id=computer-existing`,
    );
    const button = await screen.findByRole("button", {
      name: "Reconnect computer",
    });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    fireEvent.click(
      await screen.findByRole("button", { name: "Keep current setup" }),
    );

    expect(navigateToCallback).toHaveBeenCalledOnce();
    const callback = new URL(navigateToCallback.mock.calls[0]?.[0] as string);
    expect(callback.origin + callback.pathname).toBe(
      "http://127.0.0.1:45123/callback",
    );
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      error: "local_computer_replacement_cancelled",
      state: "s".repeat(43),
    });
  });

  it("retains setup and blocks revocation if Account outbox cleanup fails", async () => {
    const runtime = createTestTeamHubRuntime();

    const logout = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", logout);
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockRejectedValue(
      new Error("Storage unavailable"),
    );
    const route = validConnectPath();
    renderPage(runtime, vi.fn(), route, true);
    const switchButton = await screen.findByRole("button", {
      name: "Use another account",
    });
    await waitFor(() => expect(switchButton).toBeEnabled());
    fireEvent.click(switchButton);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm logout. Please retry.",
    );
    expect(logout).not.toHaveBeenCalled();
    expect(screen.getByTestId("location")).toHaveTextContent(route);
    expect(switchButton).toBeEnabled();
  });

  it("signs out the current browser account and preserves the setup request", async () => {
    const runtime = createTestTeamHubRuntime();

    const identity = runtime.seed.identity;
    const logout = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", logout);
    const clearOutbox = vi
      .spyOn(browserRoomMessageOutbox, "clearAccount")
      .mockResolvedValue();
    const route = `${validConnectPath()}&computer_id=computer-existing`;

    renderPage(runtime, vi.fn(), route, true);
    const switchButton = await screen.findByRole("button", {
      name: "Use another account",
    });
    await waitFor(() => expect(switchButton).toBeEnabled());
    fireEvent.click(switchButton);

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/login"),
    );
    expect(logout).toHaveBeenCalledOnce();
    expect(clearOutbox).toHaveBeenCalledWith(identity.account.id);
    expect(clearOutbox.mock.invocationCallOrder[0]).toBeLessThan(
      logout.mock.invocationCallOrder[0]!,
    );
    const location = new URL(
      screen.getByTestId("location").textContent ?? "",
      "http://localhost",
    );
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("return_to")).toBe(route);
  });

  it("blocks duplicate enrollment POSTs and cross-action switchAccount clicks synchronously under StrictMode, and unlocks on error", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveFirst!: (value: unknown) => void;
    let attempt = 0;
    const createEnrollment = serveEnrollment(runtime, () => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return {
        authorization_code: "d".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-2",
        expires_at: "2026-07-30T12:00:00Z",
      };
    });
    const logout = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", logout);
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    const navigateToCallback = vi.fn();

    renderStrictPage(runtime, navigateToCallback, validConnectPath());

    const connectButton = await screen.findByRole("button", {
      name: "Connect computer",
    });
    const switchButton = screen.getByRole("button", {
      name: "Use another account",
    });
    await waitFor(() => {
      expect(connectButton).toBeEnabled();
      expect(switchButton).toBeEnabled();
    });

    // Rapid double-click on Connect computer + cross-click on Use another account.
    fireEvent.click(connectButton);
    fireEvent.click(connectButton);
    fireEvent.click(switchButton);

    await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
    expect(logout).not.toHaveBeenCalled();

    // Error releases the lock so a subsequent retry succeeds.
    resolveFirst(teamHubErrorResponse(503, "UNAVAILABLE", "Temporary failure"));
    expect(await screen.findByRole("alert")).toBeVisible();
    await waitFor(() => expect(connectButton).toBeEnabled());

    fireEvent.click(connectButton);
    await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
  });

  it("blocks duplicate switchAccount mutations and cross-action enrollment clicks synchronously under StrictMode", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveLogout!: (value: unknown) => void;
    const logout = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLogout = resolve;
        }),
    );
    runtime.server.on("POST", "/v0/auth/logout", logout);
    const createEnrollment = serveEnrollment(runtime, () => ({
      authorization_code: "c".repeat(43),
      computer_id: "computer-1",
      enrollment_id: "enrollment-1",
      expires_at: "2026-07-30T12:00:00Z",
    }));
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();

    renderStrictPage(runtime, vi.fn(), validConnectPath(), true);

    const switchButton = await screen.findByRole("button", {
      name: "Use another account",
    });
    const connectButton = screen.getByRole("button", {
      name: "Connect computer",
    });
    await waitFor(() => {
      expect(switchButton).toBeEnabled();
      expect(connectButton).toBeEnabled();
    });

    fireEvent.click(switchButton);
    fireEvent.click(switchButton);
    fireEvent.click(connectButton);

    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
    expect(createEnrollment).not.toHaveBeenCalled();

    // Failing logout releases the mutually-exclusive lock so enrollment works next.
    resolveLogout(teamHubErrorResponse(503, "UNAVAILABLE", "Logout failed"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm logout. Please retry.",
    );
    await waitFor(() => expect(connectButton).toBeEnabled());
    fireEvent.click(connectButton);
    await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
  });

  it("suppresses late enrollment redirect after unmount, OAuth param change, or session account change under StrictMode", async () => {
    // Case 1: unmount mid-flight
    {
      const runtime = createTestTeamHubRuntime();
      let resolveEnrollment!: (value: unknown) => void;
      serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            resolveEnrollment = resolve;
          }),
      );
      const navigateToCallback = vi.fn();
      const { unmount } = renderStrictPage(
        runtime,
        navigateToCallback,
        validConnectPath(),
      );
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      unmount();
      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(navigateToCallback).not.toHaveBeenCalled();
    }

    // Case 2: OAuth/PKCE URL params change mid-flight
    {
      const runtime = createTestTeamHubRuntime();
      let resolveEnrollment!: (value: unknown) => void;
      serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            resolveEnrollment = resolve;
          }),
      );
      const navigateToCallback = vi.fn();
      let navigateRoute!: (to: string) => void;
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[validConnectPath()]}>
                <ConnectComputerPage navigateToCallback={navigateToCallback} />
                <RouteNavigator onReady={(fn) => (navigateRoute = fn)} />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      const nextQuery = new URLSearchParams({
        code_challenge: "b".repeat(43),
        display_name: "Bob's Mac",
        redirect_uri: "http://127.0.0.1:45124/callback",
        state: "t".repeat(43),
      });
      act(() => {
        navigateRoute(`/connect-computer?${nextQuery.toString()}`);
      });

      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(navigateToCallback).not.toHaveBeenCalled();
      cleanup();
    }

    // Case 3: account/session changes mid-flight
    {
      const runtime = createTestTeamHubRuntime();
      let resolveEnrollment!: (value: unknown) => void;
      serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            resolveEnrollment = resolve;
          }),
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      renderStrictPage(
        runtime,
        navigateToCallback,
        validConnectPath(),
        false,
        queryClient,
      );

      expect(await screen.findByText(/Signed in as/)).toBeVisible();
      const connectButton = screen.getByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      act(() => {
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: "account-other",
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "session-other",
          identity: {
            ...structuredClone(runtime.seed.identity),
            account: {
              ...structuredClone(runtime.seed.identity.account),
              email: "other@example.com",
              id: "account-other",
            },
          },
        });
      });
      expect(await screen.findByText("other@example.com")).toBeVisible();

      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(navigateToCallback).not.toHaveBeenCalled();
    }
  });
});

function RouteNavigator({
  onReady,
}: {
  readonly onReady: (navigate: (to: string) => void) => void;
}) {
  const navigate = useNavigate();
  useEffect(() => {
    onReady((to) => {
      void navigate(to);
    });
  }, [navigate, onReady]);
  return null;
}

const renderStrictPage = (
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  navigateToCallback: (url: string) => void,
  route: string,
  showLocation = false,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) =>
  render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[route]}>
            <ConnectComputerPage navigateToCallback={navigateToCallback} />
            {showLocation ? <LocationProbe /> : null}
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );

const renderPage = (
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  navigateToCallback: (url: string) => void,
  route: string,
  showLocation = false,
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[route]}>
          <ConnectComputerPage navigateToCallback={navigateToCallback} />
          {showLocation ? <LocationProbe /> : null}
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
};

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

const validConnectPath = (redirectUri = "http://127.0.0.1:45123/callback") => {
  const query = new URLSearchParams({
    code_challenge: "a".repeat(43),
    display_name: "Alice's Mac",
    redirect_uri: redirectUri,
    state: "s".repeat(43),
  });
  return `/connect-computer?${query.toString()}`;
};

function serveEnrollment(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  handler: TestRouteHandler,
) {
  const enrollment = vi.fn(handler);
  runtime.server.on(
    "POST",
    "/v0/tenants/{tenantId}/local-computer-enrollments",
    enrollment,
  );
  return enrollment;
}
