import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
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
import {
  deleteRoomDocumentLocalCopies,
  registerOpenDocumentSession,
} from "@/features/rooms/documents/room-document-local-copies";
import {
  teamHubSessionQueryKey,
  teamHubSessionQueryOptions,
} from "@/features/rooms/room-queries";
import {
  getLogoutConfirmationSnapshot,
  useLogout,
} from "@/features/auth/use-logout";
import * as enrollmentEvents from "./local-computer-enrollment-events";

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

  it("suppresses late enrollment redirect after unmount, OAuth param change, same-account session swap, session cache removal, immediate account-switch race, or failed session refetch under StrictMode", async () => {
    const flushPending = async (queryClient: QueryClient) => {
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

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
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { unmount } = renderStrictPage(
        runtime,
        navigateToCallback,
        validConnectPath(),
        false,
        queryClient,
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
      await flushPending(queryClient);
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
      await flushPending(queryClient);
      expect(navigateToCallback).not.toHaveBeenCalled();
      cleanup();
    }

    // Case 3: immediate cache-update account-switch race (without waiting for re-render)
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      // Swap cached session immediately before resolving enrollment without awaiting render.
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
      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await flushPending(queryClient);
      expect(navigateToCallback).not.toHaveBeenCalled();
      cleanup();
    }

    // Case 4: same-account session swap (same account.id, different session.id)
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: "session-rotated-same-account",
        identity: structuredClone(runtime.seed.identity),
      });
      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await flushPending(queryClient);
      expect(navigateToCallback).not.toHaveBeenCalled();
      cleanup();
    }

    // Case 5: session cache entry removed mid-flight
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      await flushPending(queryClient);
      expect(navigateToCallback).not.toHaveBeenCalled();
      cleanup();
    }

    // Case 6: in-flight session refetch fails with 401 before redirect decision
    {
      const runtime = createTestTeamHubRuntime();
      let holdNextSessionRefetch = false;
      let resolveSessionRefetch!: (value: unknown) => void;
      runtime.server.on("GET", "/v0/session", () => {
        if (!holdNextSessionRefetch) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "session-initial",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveSessionRefetch = resolve;
        });
      });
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      // Start an in-flight session refetch, resolve enrollment, then fail the session refetch.
      holdNextSessionRefetch = true;
      void queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
      await waitFor(() => expect(resolveSessionRefetch).toBeDefined());
      resolveEnrollment({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      });
      resolveSessionRefetch(
        teamHubErrorResponse(401, "UNAUTHENTICATED", "Session expired"),
      );
      await flushPending(queryClient);
      expect(navigateToCallback).not.toHaveBeenCalled();
    }
  });

  it("blocks enrollment when session is failed and clears stale replacement confirmation and error across account/session switches", async () => {
    // Failed session disables Connect computer and fires 0 POSTs.
    {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/session", () =>
        teamHubErrorResponse(401, "UNAUTHENTICATED", "Sign in required"),
      );
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-1",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      renderStrictPage(runtime, vi.fn(), validConnectPath());
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() =>
        expect(
          runtime.server.requestsTo("GET", "/v0/session").length,
        ).toBeGreaterThanOrEqual(1),
      );
      expect(connectButton).toBeDisabled();
      fireEvent.click(connectButton);
      expect(createEnrollment).not.toHaveBeenCalled();
      cleanup();
    }

    // Account A hits INVALID_ENROLLMENT; switching to Account B clears confirmation and allows enrollment.
    {
      const runtime = createTestTeamHubRuntime();
      let currentSessionAccount: "a" | "b" = "a";
      runtime.server.on("GET", "/v0/session", () =>
        currentSessionAccount === "a"
          ? {
              account_id: runtime.seed.identity.account.id,
              created_at: "2026-10-15T00:00:00Z",
              expires_at: "2026-10-16T00:00:00Z",
              id: "session-a",
              identity: runtime.seed.identity,
            }
          : {
              account_id: "account-b",
              created_at: "2026-10-15T00:00:00Z",
              expires_at: "2026-10-16T00:00:00Z",
              id: "session-b",
              identity: {
                ...structuredClone(runtime.seed.identity),
                account: {
                  ...structuredClone(runtime.seed.identity.account),
                  email: "account-b@example.com",
                  id: "account-b",
                },
              },
            },
      );
      let failFirst = true;
      const createEnrollment = serveEnrollment(runtime, () => {
        if (failFirst) {
          failFirst = false;
          return teamHubErrorResponse(
            404,
            "INVALID_ENROLLMENT",
            "Enrollment belongs to another account",
          );
        }
        return {
          authorization_code: "e".repeat(43),
          computer_id: "computer-existing",
          enrollment_id: "enrollment-account-b",
          expires_at: "2026-07-30T12:00:00Z",
        };
      });
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      renderStrictPage(
        runtime,
        navigateToCallback,
        `${validConnectPath()}&computer_id=computer-existing`,
        false,
        queryClient,
      );

      const reconnectButton = await screen.findByRole("button", {
        name: "Reconnect computer",
      });
      await waitFor(() => expect(reconnectButton).toBeEnabled());
      fireEvent.click(reconnectButton);

      expect(
        await screen.findByText("Confirm Local Computer replacement"),
      ).toBeVisible();
      expect(reconnectButton).toBeDisabled();

      currentSessionAccount = "b";
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
      });

      expect(await screen.findByText("account-b@example.com")).toBeVisible();
      expect(
        screen.queryByText("Confirm Local Computer replacement"),
      ).toBeNull();
      await waitFor(() => expect(reconnectButton).toBeEnabled());

      fireEvent.click(reconnectButton);
      await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
    }
  });

  it("holds mutual exclusion across unsaved-documents logout confirmation and resolves updated returnTo when navigating from request A to B mid-logout", async () => {
    // Part 1: Unsaved-documents confirmation blocks Connect computer until user clicks Stay.
    {
      const runtime = createTestTeamHubRuntime();
      const unregister = registerOpenDocumentSession({
        actorId: runtime.seed.identity.actors[0]!.id,
        close: async () => undefined,
        documentId: "unsaved-doc",
        hasUnsavedChanges: () => true,
      }).unregister;
      try {
        const createEnrollment = serveEnrollment(runtime, () => ({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: "enrollment-after-stay",
          expires_at: "2026-07-30T12:00:00Z",
        }));
        const logout = vi.fn(() => undefined);
        runtime.server.on("POST", "/v0/auth/logout", logout);
        const navigateToCallback = vi.fn();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });

        // Exercise the REAL production ConnectComputerPage composition (no external LogoutConfirmationDialog).
        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MemoryRouter initialEntries={[validConnectPath()]}>
                  <ConnectComputerPage
                    navigateToCallback={navigateToCallback}
                  />
                </MemoryRouter>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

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
        expect(
          await screen.findByRole("dialog", { name: "Unsaved Document edits" }),
        ).toBeVisible();
        expect(connectButton).toBeDisabled();
        fireEvent.click(connectButton);
        expect(createEnrollment).not.toHaveBeenCalled();

        // Canceling logout ("Stay") releases mutual exclusion so enrollment succeeds.
        fireEvent.click(screen.getByRole("button", { name: "Stay" }));
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
        expect(logout).not.toHaveBeenCalled();
      } finally {
        unregister();
        await deleteRoomDocumentLocalCopies({
          actorIds: [runtime.seed.identity.actors[0]!.id],
          documentId: "unsaved-doc",
        });
        cleanup();
      }
    }

    // Part 2: Navigating from request A to request B during in-flight logout redirects with B's return_to.
    {
      const runtime = createTestTeamHubRuntime();
      let resolveLogout!: (value: unknown) => void;
      runtime.server.on(
        "POST",
        "/v0/auth/logout",
        () =>
          new Promise((resolve) => {
            resolveLogout = resolve;
          }),
      );
      vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
      const routeA = validConnectPath("http://127.0.0.1:45123/callback");
      const routeB = `/connect-computer?${new URLSearchParams({
        code_challenge: "b".repeat(43),
        display_name: "Second Mac",
        redirect_uri: "http://127.0.0.1:45199/callback",
        state: "z".repeat(43),
      }).toString()}`;
      let navigateRoute!: (to: string) => void;
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[routeA]}>
                <ConnectComputerPage navigateToCallback={vi.fn()} />
                <LocationProbe />
                <RouteNavigator onReady={(fn) => (navigateRoute = fn)} />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const switchButton = await screen.findByRole("button", {
        name: "Use another account",
      });
      await waitFor(() => expect(switchButton).toBeEnabled());
      fireEvent.click(switchButton);
      await waitFor(() => expect(resolveLogout).toBeDefined());

      // Navigate to request B before logout completes.
      act(() => {
        navigateRoute(routeB);
      });
      expect(await screen.findByText("Connect Second Mac")).toBeVisible();

      resolveLogout(undefined);
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent("/login"),
      );
      const loc = new URL(
        screen.getByTestId("location").textContent ?? "",
        "http://localhost",
      );
      expect(loc.pathname).toBe("/login");
      expect(loc.searchParams.get("return_to")).toBe(routeB);
    }
  });

  it("releases locks cleanly when mutation dispatch throws synchronously so retry succeeds", async () => {
    const runtime = createTestTeamHubRuntime();
    const createEnrollment = serveEnrollment(runtime, () => ({
      authorization_code: "f".repeat(43),
      computer_id: "computer-1",
      enrollment_id: "enrollment-after-throw",
      expires_at: "2026-07-30T12:00:00Z",
    }));
    const navigateToCallback = vi.fn();
    renderStrictPage(runtime, navigateToCallback, validConnectPath());

    const connectButton = await screen.findByRole("button", {
      name: "Connect computer",
    });
    await waitFor(() => expect(connectButton).toBeEnabled());

    const originalBuild = MutationCache.prototype.build;
    let threwOnce = false;
    vi.spyOn(MutationCache.prototype, "build").mockImplementation(function (
      this: MutationCache,
      ...args
    ) {
      if (!threwOnce) {
        threwOnce = true;
        throw new Error("Simulated synchronous dispatch failure");
      }
      return originalBuild.apply(this, args);
    });

    const onWindowError = (event: ErrorEvent) => event.preventDefault();
    window.addEventListener("error", onWindowError);
    try {
      fireEvent.click(connectButton);
    } catch {
      // Expected synchronous throw on first click.
    } finally {
      window.removeEventListener("error", onWindowError);
    }
    expect(threwOnce).toBe(true);
    expect(createEnrollment).not.toHaveBeenCalled();

    // Lock must have been released so the retry succeeds immediately.
    fireEvent.click(connectButton);
    await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
  });

  it("blocks microtask session swap/removal/cancellation after in-flight refetch (P1-1) and pre-click stale cache removal (P2-1)", async () => {
    const flushPending = async (queryClient: QueryClient) => {
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // P1-1 Variant A: queue session replacement (s9) right after in-flight session refetch settles.
    {
      const runtime = createTestTeamHubRuntime();
      let holdNextRefetch = false;
      let resolveRefetch!: (value: unknown) => void;
      runtime.server.on("GET", "/v0/session", () => {
        if (!holdNextRefetch) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveRefetch = resolve;
        });
      });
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      holdNextRefetch = true;
      const refetchPromise = queryClient.refetchQueries({
        queryKey: teamHubSessionQueryKey,
      });
      await waitFor(() => expect(resolveRefetch).toBeDefined());

      const sessionQuery = queryClient
        .getQueryCache()
        .find({ queryKey: teamHubSessionQueryKey, exact: true });
      expect(sessionQuery?.promise).toBeDefined();
      const sessionPromise = sessionQuery!.promise!;
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        sessionQuery,
        "promise",
      );
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );

      // Native-promise continuation barrier (P3-1): return the native
      // sessionPromise directly (no custom thenable microtask shift) and notify
      // via queueMicrotask once awaitPendingSessionRefetches reads it.
      let resolveContinuationAttached!: () => void;
      const continuationAttached = new Promise<void>((resolve) => {
        resolveContinuationAttached = resolve;
      });
      let notified = false;
      Object.defineProperty(sessionQuery, "promise", {
        configurable: true,
        get() {
          if (!notified) {
            notified = true;
            queueMicrotask(resolveContinuationAttached);
          }
          return sessionPromise;
        },
      });

      try {
        resolveEnrollment({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: "enrollment-microtask",
          expires_at: "2026-07-30T12:00:00Z",
        });
        await continuationAttached;
        if (originalDescriptor) {
          Object.defineProperty(sessionQuery, "promise", originalDescriptor);
        } else {
          delete (sessionQuery as { promise?: unknown }).promise;
        }
        void sessionPromise.then(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s9",
            identity: runtime.seed.identity,
          });
        });
        resolveRefetch({
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: runtime.seed.identity,
        });
        await refetchPromise;
        await flushPending(queryClient);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(sessionQuery, "promise", originalDescriptor);
        } else {
          delete (sessionQuery as { promise?: unknown }).promise;
        }
        expect(
          Object.prototype.hasOwnProperty.call(sessionQuery, "promise"),
        ).toBe(Boolean(originalDescriptor));
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // P1-1 Variant B: cancelled session verification reverts cached success -> MUST reject publish and redirect.
    {
      const runtime = createTestTeamHubRuntime();
      let holdNextRefetch = false;
      let resolveRefetch!: (value: unknown) => void;
      runtime.server.on("GET", "/v0/session", () => {
        if (!holdNextRefetch) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveRefetch = resolve;
        });
      });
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(resolveEnrollment).toBeDefined());

      holdNextRefetch = true;
      void queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
      await waitFor(() => expect(resolveRefetch).toBeDefined());

      const sessionQuery = queryClient
        .getQueryCache()
        .find({ queryKey: teamHubSessionQueryKey, exact: true });
      const sessionPromise = sessionQuery!.promise!;
      const originalDescriptor = Object.getOwnPropertyDescriptor(
        sessionQuery,
        "promise",
      );
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      let resolveContinuationAttached!: () => void;
      const continuationAttached = new Promise<void>((resolve) => {
        resolveContinuationAttached = resolve;
      });
      let notified = false;
      Object.defineProperty(sessionQuery, "promise", {
        configurable: true,
        get() {
          if (!notified) {
            notified = true;
            queueMicrotask(resolveContinuationAttached);
          }
          return sessionPromise;
        },
      });

      try {
        resolveEnrollment({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: "enrollment-cancelled-refetch",
          expires_at: "2026-07-30T12:00:00Z",
        });
        await continuationAttached;
        if (originalDescriptor) {
          Object.defineProperty(sessionQuery, "promise", originalDescriptor);
        } else {
          delete (sessionQuery as { promise?: unknown }).promise;
        }
        await act(async () => {
          await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
        });
        await flushPending(queryClient);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();
      } finally {
        if (originalDescriptor) {
          Object.defineProperty(sessionQuery, "promise", originalDescriptor);
        } else {
          delete (sessionQuery as { promise?: unknown }).promise;
        }
        expect(
          Object.prototype.hasOwnProperty.call(sessionQuery, "promise"),
        ).toBe(Boolean(originalDescriptor));
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // P2-1: removing session cache right before click (before React re-renders) fires 0 POSTs.
    {
      const runtime = createTestTeamHubRuntime();
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "c".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-stale-click",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());

      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
        fireEvent.click(connectButton);
      });
      await flushPending(queryClient);
      expect(createEnrollment).not.toHaveBeenCalled();
    }
  });

  it("rejects cancelled session refetch even after manual setQueryData bump (P1-1), aborts stale mutate->mutationFn attempts with 0 POSTs (P2-1), and reactively recovers from idle session cache removal (P2-2)", async () => {
    const flushPending = async (queryClient: QueryClient) => {
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // P1-1 + P3-2: manual setQueryData + cancelled refetch MUST persist across attempts (0 publishes, 0 redirects, 0 second POST) until a real matching fetch succeeds, using independent per-attempt resolvers.
    {
      const runtime = createTestTeamHubRuntime();
      let holdNextRefetch = false;
      let resolveRefetch: ((value: unknown) => void) | undefined;
      runtime.server.on("GET", "/v0/session", () => {
        if (!holdNextRefetch) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveRefetch = resolve;
        });
      });
      const enrollmentResolvers: ((value: unknown) => void)[] = [];
      const createEnrollment = serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            enrollmentResolvers.push(resolve);
          }),
      );
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      try {
        renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );

        const connectButton = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(enrollmentResolvers).toHaveLength(1));

        holdNextRefetch = true;
        void queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
        await waitFor(() => expect(resolveRefetch).toBeDefined());

        // Manual cache write bumps dataUpdateCount before cancellation.
        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, (prev) => prev);
        });
        await act(async () => {
          await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
        });

        enrollmentResolvers[0]!({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: "enrollment-manual-set-then-cancel",
          expires_at: "2026-07-30T12:00:00Z",
        });
        await flushPending(queryClient);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // P1-1: inconclusive verification MUST persist across subsequent Connect clicks
        // (and after another manual setQueryData) with explicit Try again control visible.
        expect(connectButton).toBeDisabled();
        expect(screen.getByRole("alert")).toBeVisible();
        const retryButton = screen.getByRole("button", { name: "Try again" });
        expect(retryButton).toBeVisible();

        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, (prev) => prev);
        });
        fireEvent.click(connectButton);
        await flushPending(queryClient);
        expect(createEnrollment).toHaveBeenCalledTimes(1);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // Clicking Try again triggers a real matching fetch -> re-enables Connect -> 2nd independent enrollment succeeds.
        holdNextRefetch = false;
        fireEvent.click(retryButton);
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(enrollmentResolvers).toHaveLength(2));
        enrollmentResolvers[1]!({
          authorization_code: "d".repeat(43),
          computer_id: "computer-1",
          enrollment_id: "enrollment-after-real-refetch",
          expires_at: "2026-07-30T12:00:00Z",
        });
        await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
        expect(publishSpy).toHaveBeenCalledTimes(1);
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // P1-2: mismatched (s9) or malformed ({}) real fetch permanently invalidates the old s1 attempt even if same-batch setQueryData restores s1.
    for (const replacementPayload of [
      "mismatched-s9",
      "malformed-empty",
    ] as const) {
      const runtime = createTestTeamHubRuntime();
      let fetchMode: "s1" | "hold" | "s9" | "empty" = "s1";
      let resolveRefetch: ((value: unknown) => void) | undefined;
      runtime.server.on("GET", "/v0/session", () => {
        if (fetchMode === "s1") {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        if (fetchMode === "s9") {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s9",
            identity: runtime.seed.identity,
          };
        }
        if (fetchMode === "empty") {
          return {};
        }
        return new Promise((resolve) => {
          resolveRefetch = resolve;
        });
      });
      const enrollmentResolvers: ((value: unknown) => void)[] = [];
      serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            enrollmentResolvers.push(resolve);
          }),
      );
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      try {
        renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connectButton = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(enrollmentResolvers).toHaveLength(1));

        fetchMode = "hold";
        void queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
        await waitFor(() => expect(resolveRefetch).toBeDefined());
        const savedS1 = queryClient.getQueryData(teamHubSessionQueryKey);
        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, savedS1);
        });
        await act(async () => {
          await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
        });

        // Replacement real fetch returns s9 or {}, then same-batch setQueryData restores s1 before commit.
        fetchMode = replacementPayload === "mismatched-s9" ? "s9" : "empty";
        await act(async () => {
          await queryClient.refetchQueries({
            queryKey: teamHubSessionQueryKey,
          });
          queryClient.setQueryData(teamHubSessionQueryKey, savedS1);
        });

        enrollmentResolvers[0]!({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: `enrollment-${replacementPayload}`,
          expires_at: "2026-07-30T12:00:00Z",
        });
        await flushPending(queryClient);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // R6 P1-1: Unmount/remount on the SAME fresh QueryClient preserves quarantine after cancelled refetch,
    // AND cold pre-mount fetchStatus="fetching" is tracked immediately on mount.
    {
      const runtime = createTestTeamHubRuntime();
      let holdNextRefetch = false;
      let resolveRefetch: ((value: unknown) => void) | undefined;
      let sessionGets = 0;
      runtime.server.on("GET", "/v0/session", () => {
        sessionGets += 1;
        if (!holdNextRefetch) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveRefetch = resolve;
        });
      });
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "z".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-remount",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      try {
        const firstMount = renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const firstConnect = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(firstConnect).toBeEnabled());
        const getsAfterFirstLoad = sessionGets;

        holdNextRefetch = true;
        void queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
        await waitFor(() => expect(resolveRefetch).toBeDefined());
        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, (prev) => prev);
        });
        await act(async () => {
          await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
        });

        // Unmount and remount against the SAME fresh QueryClient (0 automatic new GETs).
        firstMount.unmount();
        const secondMount = renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        expect(sessionGets).toBe(getsAfterFirstLoad + 1);
        const remountedConnect = await screen.findByRole("button", {
          name: "Connect computer",
        });
        expect(remountedConnect).toBeDisabled();
        expect(screen.getByRole("alert")).toBeVisible();
        const retryBtn = screen.getByRole("button", { name: "Try again" });
        fireEvent.click(remountedConnect);
        await flushPending(queryClient);
        expect(createEnrollment).not.toHaveBeenCalled();
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // Clicking Try again performs a real matching fetch and restores enrollment.
        holdNextRefetch = false;
        fireEvent.click(retryBtn);
        await waitFor(() => expect(remountedConnect).toBeEnabled());
        fireEvent.click(remountedConnect);
        await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
        expect(publishSpy).toHaveBeenCalledTimes(1);
        secondMount.unmount();
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();

      // Cold pre-mount fetching (P3-1): start a deferred fetchQuery BEFORE calling render()
      // and assert fetchStatus === "fetching" pre-mount so the tracker's initialQuery
      // pre-mount fetching path is genuinely exercised (with zero restart on normal mount).
      const coldRuntime = createTestTeamHubRuntime();
      let preMountGets = 0;
      let resolvePreMountRefetch: ((value: unknown) => void) | undefined;
      coldRuntime.server.on("GET", "/v0/session", () => {
        preMountGets += 1;
        return new Promise((resolve) => {
          resolvePreMountRefetch = resolve;
        });
      });
      const coldClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      void coldClient
        .fetchQuery(teamHubSessionQueryOptions(coldRuntime.client))
        .catch(() => undefined);
      await waitFor(() => expect(resolvePreMountRefetch).toBeDefined());
      expect(
        coldClient.getQueryState(teamHubSessionQueryKey)?.fetchStatus,
      ).toBe("fetching");

      renderPage(coldRuntime, vi.fn(), validConnectPath(), false, coldClient);
      expect(preMountGets).toBe(1);
      act(() => {
        coldClient.setQueryData(teamHubSessionQueryKey, {
          account_id: coldRuntime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: coldRuntime.seed.identity,
        });
      });
      await act(async () => {
        await coldClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
      });
      expect(preMountGets).toBe(1);
      expect(
        screen.getByRole("button", { name: "Connect computer" }),
      ).toBeDisabled();
      expect(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
      cleanup();
    }

    // R6 P1-2 + P3-1: Pure mismatch (s1 -> real fetch s9) AND pure malformed (s1 -> real fetch {})
    // with NO prior cancellation quarantine s1 against both the in-flight attempt AND 2 consecutive
    // Connect clicks after manual setQueryData(s1) restoration until a fresh real fetch returns s1.
    for (const pureCase of ["pure-s9", "pure-empty"] as const) {
      const runtime = createTestTeamHubRuntime();
      let fetchMode: "s1" | "s9" | "empty" = "s1";
      runtime.server.on("GET", "/v0/session", () => {
        if (fetchMode === "s1") {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s1",
            identity: runtime.seed.identity,
          };
        }
        if (fetchMode === "s9") {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s9",
            identity: runtime.seed.identity,
          };
        }
        return {};
      });
      const enrollmentResolvers: ((value: unknown) => void)[] = [];
      const createEnrollment = serveEnrollment(
        runtime,
        () =>
          new Promise((resolve) => {
            enrollmentResolvers.push(resolve);
          }),
      );
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      try {
        renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connectButton = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connectButton).toBeEnabled());
        const savedS1 = queryClient.getQueryData(teamHubSessionQueryKey);

        // Start 1st enrollment under verified s1 (NO prior cancellation).
        fireEvent.click(connectButton);
        await waitFor(() => expect(enrollmentResolvers).toHaveLength(1));

        // Real fetch returns s9 or {}, then same-batch manual setQueryData restores s1.
        fetchMode = pureCase === "pure-s9" ? "s9" : "empty";
        await act(async () => {
          await queryClient.refetchQueries({
            queryKey: teamHubSessionQueryKey,
          });
          queryClient.setQueryData(teamHubSessionQueryKey, savedS1);
        });

        enrollmentResolvers[0]!({
          authorization_code: "c".repeat(43),
          computer_id: "computer-1",
          enrollment_id: `enrollment-${pureCase}-1`,
          expires_at: "2026-07-30T12:00:00Z",
        });
        await flushPending(queryClient);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // Two consecutive Connect clicks after manual restoration MUST stay blocked (0 new POSTs).
        expect(connectButton).toBeDisabled();
        expect(screen.getByRole("alert")).toBeVisible();
        fireEvent.click(connectButton);
        fireEvent.click(connectButton);
        await flushPending(queryClient);
        expect(createEnrollment).toHaveBeenCalledTimes(1);
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // Fresh matching real fetch returns s1 -> Try again restores enrollment cleanly.
        fetchMode = "s1";
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(enrollmentResolvers).toHaveLength(2));
        enrollmentResolvers[1]!({
          authorization_code: "d".repeat(43),
          computer_id: "computer-1",
          enrollment_id: `enrollment-${pureCase}-2`,
          expires_at: "2026-07-30T12:00:00Z",
        });
        await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
        expect(publishSpy).toHaveBeenCalledTimes(1);
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // R7 P1-1: Confirmed s1 -> manual setQueryData(s9) -> refetch fails -> manual setQueryData(s1) -> click Connect:
    // MUST stay blocked (0 POST, 0 publish, 0 redirect) because positive verification is required.
    {
      const runtime = createTestTeamHubRuntime();
      let sessionMode: "s1" | "fail" = "s1";
      runtime.server.on("GET", "/v0/session", () =>
        sessionMode === "fail"
          ? teamHubErrorResponse(503, "UNAVAILABLE", "Session check failed")
          : {
              account_id: runtime.seed.identity.account.id,
              created_at: "2026-10-15T00:00:00Z",
              expires_at: "2026-10-16T00:00:00Z",
              id: "s1",
              identity: runtime.seed.identity,
            },
      );
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "q".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-r7-p1-1",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      try {
        renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connectButton = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connectButton).toBeEnabled());
        const savedS1 = queryClient.getQueryData(teamHubSessionQueryKey);

        // Manually write s9, fail a refetch, then manually restore s1.
        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s9",
            identity: runtime.seed.identity,
          });
        });
        sessionMode = "fail";
        await act(async () => {
          await queryClient.refetchQueries({
            queryKey: teamHubSessionQueryKey,
          });
        });
        act(() => {
          queryClient.setQueryData(teamHubSessionQueryKey, savedS1);
        });

        expect(connectButton).toBeDisabled();
        expect(screen.getByRole("alert")).toBeVisible();
        fireEvent.click(connectButton);
        await flushPending(queryClient);
        expect(createEnrollment).not.toHaveBeenCalled();
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // Clicking Try again with a real s1 response restores positive verification.
        sessionMode = "s1";
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(connectButton).toBeEnabled());
        fireEvent.click(connectButton);
        await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
        expect(publishSpy).toHaveBeenCalledTimes(1);
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // R7 P1-2: Unmounted QueryClient-lifetime tracking:
    // (a) Unmount -> real network returns s9 while unmounted -> manual setQueryData(s1) -> remount: MUST block s1 (0 POST/publish/redirect).
    // (b) Unmount while unverified -> real network returns s1 while unmounted -> remount: automatically unblocked and usable!
    {
      const runtime = createTestTeamHubRuntime();
      let serverSessionId: "s1" | "s9" = "s1";
      runtime.server.on("GET", "/v0/session", () => ({
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: serverSessionId,
        identity: runtime.seed.identity,
      }));
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "r".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-r7-p1-2",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const publishSpy = vi.spyOn(
        enrollmentEvents,
        "publishLocalComputerEnrollment",
      );
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      try {
        const mount1 = renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connect1 = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connect1).toBeEnabled());
        const savedS1 = queryClient.getQueryData(teamHubSessionQueryKey);

        // (a) Unmount -> real s9 fetch while unmounted -> manual setQueryData(s1) -> remount against fresh cache.
        mount1.unmount();
        serverSessionId = "s9";
        await queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
        queryClient.setQueryData(teamHubSessionQueryKey, savedS1);

        const mount2 = renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connect2 = await screen.findByRole("button", {
          name: "Connect computer",
        });
        expect(connect2).toBeDisabled();
        expect(screen.getByRole("alert")).toBeVisible();
        fireEvent.click(connect2);
        await flushPending(queryClient);
        expect(createEnrollment).not.toHaveBeenCalled();
        expect(publishSpy).not.toHaveBeenCalled();
        expect(navigateToCallback).not.toHaveBeenCalled();

        // (b) Unmount while unverified -> real s1 recovery fetch completes while unmounted -> remount is automatically unblocked!
        mount2.unmount();
        serverSessionId = "s1";
        await queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });

        const mount3 = renderStrictPage(
          runtime,
          navigateToCallback,
          validConnectPath(),
          false,
          queryClient,
        );
        const connect3 = await screen.findByRole("button", {
          name: "Connect computer",
        });
        await waitFor(() => expect(connect3).toBeEnabled());
        expect(screen.queryByRole("alert")).toBeNull();
        fireEvent.click(connect3);
        await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
        expect(publishSpy).toHaveBeenCalledTimes(1);
        mount3.unmount();
      } finally {
        publishSpy.mockRestore();
      }
      cleanup();
    }

    // P2-1: swapping session synchronously right after clicking Connect (before mutationFn runs) sends 0 POSTs.
    {
      const runtime = createTestTeamHubRuntime();
      let serverSessionId: "s1" | "s9" = "s1";
      runtime.server.on("GET", "/v0/session", () => ({
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: serverSessionId,
        identity: runtime.seed.identity,
      }));
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "e".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-should-not-fire",
        expires_at: "2026-07-30T12:00:00Z",
      }));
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

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());

      // Click Connect and synchronously replace session with s9 before mutationFn enters.
      act(() => {
        fireEvent.click(connectButton);
        queryClient.setQueryData(teamHubSessionQueryKey, {
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s9",
          identity: runtime.seed.identity,
        });
      });
      await flushPending(queryClient);
      expect(createEnrollment).not.toHaveBeenCalled();
      expect(navigateToCallback).not.toHaveBeenCalled();

      // Lock was released cleanly -> after real network verification of s9, next click succeeds.
      serverSessionId = "s9";
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      fireEvent.click(connectButton);
      await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
      cleanup();
    }

    // P2-2: idle removeQueries clears stale email, disables Connect, shows alert + Try again, rebinds s9 with live observer, and leaves 0 observers on unmount.
    {
      const runtime = createTestTeamHubRuntime();
      let serverEmail = runtime.seed.identity.account.email;
      let serverSessionId = "s1";
      runtime.server.on("GET", "/v0/session", () => ({
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: serverSessionId,
        identity: {
          ...runtime.seed.identity,
          account: {
            ...runtime.seed.identity.account,
            email: serverEmail,
          },
        },
      }));
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "f".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-after-rebind",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const mounted = renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );

      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      expect(await screen.findByText(/Signed in as/)).toHaveTextContent(
        "jenny",
      );

      // Remove session query while idle: stale email must disappear, Connect disabled, alert + Try again visible.
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      });
      await waitFor(() => expect(connectButton).toBeDisabled());
      expect(screen.queryByText(/Signed in as/)).toBeNull();
      expect(screen.getByRole("alert")).toBeVisible();
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();

      fireEvent.click(connectButton);
      fireEvent.click(connectButton);
      fireEvent.click(connectButton);
      expect(createEnrollment).not.toHaveBeenCalled();

      // Re-fetching real replacement s9 rebinds live observer and surfaces verified s9 identity.
      serverSessionId = "s9";
      serverEmail = "rebound-s9@example.com";
      await act(async () => {
        await queryClient.fetchQuery(
          teamHubSessionQueryOptions(runtime.client),
        );
      });
      expect(await screen.findByText(/Signed in as/)).toHaveTextContent(
        "rebound-s9@example.com",
      );
      await waitFor(() => expect(connectButton).toBeEnabled());
      const reboundQuery = queryClient
        .getQueryCache()
        .find({ queryKey: teamHubSessionQueryKey, exact: true });
      expect(reboundQuery?.getObserversCount()).toBe(1);

      // Unmount leaves 0 lingering observers.
      mounted.unmount();
      expect(reboundQuery?.getObserversCount()).toBe(0);
    }

    // P2-1 (R4): delayed 300s GC of evicted s1 query MUST NOT disrupt healthy replacement s9.
    {
      const runtime = createTestTeamHubRuntime();
      let serverSessionId = "s1";
      let serverEmail = runtime.seed.identity.account.email;
      runtime.server.on("GET", "/v0/session", () => ({
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: serverSessionId,
        identity: {
          ...runtime.seed.identity,
          account: {
            ...runtime.seed.identity.account,
            email: serverEmail,
          },
        },
      }));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 300_000, retry: false } },
      });
      const mounted = renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());

      vi.useFakeTimers();
      try {
        serverSessionId = "s9";
        serverEmail = "healthy-s9@example.com";
        await act(async () => {
          queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
          await queryClient.fetchQuery(
            teamHubSessionQueryOptions(runtime.client),
          );
        });
        expect(screen.getByText(/Signed in as/)).toHaveTextContent(
          "healthy-s9@example.com",
        );
        expect(connectButton).toBeEnabled();

        // Advance timers past TanStack Query's 300s default GC window.
        act(() => {
          vi.advanceTimersByTime(300_000);
        });
        expect(screen.getByText(/Signed in as/)).toHaveTextContent(
          "healthy-s9@example.com",
        );
        expect(connectButton).toBeEnabled();
        expect(screen.queryByRole("alert")).toBeNull();
        const liveS9 = queryClient
          .getQueryCache()
          .find({ queryKey: teamHubSessionQueryKey, exact: true });
        expect(liveS9?.getObserversCount()).toBe(1);

        mounted.unmount();
        expect(liveS9?.getObserversCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      cleanup();
    }

    // P2-2 (R4): cancelling a recovery fetch after idle removal MUST keep alert + enabled Try again visible and allow recovery.
    {
      const runtime = createTestTeamHubRuntime();
      let holdRecovery = false;
      let resolveRecovery: ((value: unknown) => void) | undefined;
      runtime.server.on("GET", "/v0/session", () => {
        if (!holdRecovery) {
          return {
            account_id: runtime.seed.identity.account.id,
            created_at: "2026-10-15T00:00:00Z",
            expires_at: "2026-10-16T00:00:00Z",
            id: "s-recovered",
            identity: runtime.seed.identity,
          };
        }
        return new Promise((resolve) => {
          resolveRecovery = resolve;
        });
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());

      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      });
      const retryButton = await screen.findByRole("button", {
        name: "Try again",
      });
      expect(connectButton).toBeDisabled();

      holdRecovery = true;
      fireEvent.click(retryButton);
      await waitFor(() => expect(resolveRecovery).toBeDefined());
      await act(async () => {
        await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
      });

      // After cancelling recovery fetch (status=pending, fetchStatus=idle), alert + enabled Try again MUST remain actionable.
      expect(screen.getByRole("alert")).toBeVisible();
      const retryAfterCancel = screen.getByRole("button", {
        name: "Try again",
      });
      expect(retryAfterCancel).toBeEnabled();
      expect(connectButton).toBeDisabled();

      // Next Try again click succeeds and restores the session.
      holdRecovery = false;
      fireEvent.click(retryAfterCancel);
      await waitFor(() => expect(connectButton).toBeEnabled());
      expect(await screen.findByText(/Signed in as/)).toHaveTextContent(
        "jenny",
      );
    }
  });

  it("recovers automatic verification across StrictMode simulated unmount, early unmount/remount, and authoritative eviction to a fresh query instance", async () => {
    // R8 P2-1a: Fresh seeded cache under React 19 StrictMode aborts Mount 1's
    // auto-verification fetch during simulated unmount, then restarts a real
    // verification GET on remount (keeping Connect disabled until resolved).
    {
      const runtime = createTestTeamHubRuntime();
      const pendingResolvers: ((value: unknown) => void)[] = [];
      let abortedCount = 0;
      runtime.server.on("GET", "/v0/session", ({ request }) => {
        if (request.signal.aborted) {
          abortedCount += 1;
        } else {
          request.signal.addEventListener("abort", () => {
            abortedCount += 1;
          });
        }
        return new Promise((resolve) => {
          pendingResolvers.push(resolve);
        });
      });
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "m".repeat(43),
        computer_id: "computer-1",
        enrollment_id: "enrollment-strict-fresh-seed",
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: "s1",
        identity: runtime.seed.identity,
      });

      renderStrictPage(
        runtime,
        navigateToCallback,
        validConnectPath(),
        false,
        queryClient,
      );

      // StrictMode simulated unmount aborted Mount 1's auto-verify fetch, and
      // Remount 2 restarted a second real verification GET.
      await waitFor(() => expect(pendingResolvers).toHaveLength(2));
      expect(abortedCount).toBe(1);

      // Connect MUST stay strictly disabled until the real verification GET resolves (0 false allows).
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      expect(connectButton).toBeDisabled();
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(connectButton);
      expect(createEnrollment).not.toHaveBeenCalled();

      // Resolve Remount 2's real verification GET -> Connect enables automatically with 0 manual retries.
      act(() => {
        pendingResolvers[1]!({
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: runtime.seed.identity,
        });
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(connectButton);
      await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
      cleanup();
    }

    // R8 P2-1b: Fresh prefetched cache (prefetchQuery before mount) under StrictMode
    // automatically verifies and enables Connect without manual Retry.
    {
      const runtime = createTestTeamHubRuntime();
      let sessionGets = 0;
      runtime.server.on("GET", "/v0/session", () => {
        sessionGets += 1;
        return {
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: runtime.seed.identity,
        };
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      await queryClient.prefetchQuery(
        teamHubSessionQueryOptions(runtime.client),
      );
      expect(sessionGets).toBe(1);

      renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      expect(screen.queryByRole("alert")).toBeNull();
      expect(sessionGets).toBeGreaterThanOrEqual(2);
      cleanup();
    }

    // R8 P2-1c: Real early unmount while auto-verification is in-flight restarts
    // cleanly on remount, whereas mounted explicit cancelQueries() still quarantines.
    {
      const runtime = createTestTeamHubRuntime();
      const pendingResolvers: ((value: unknown) => void)[] = [];
      runtime.server.on(
        "GET",
        "/v0/session",
        () =>
          new Promise((resolve) => {
            pendingResolvers.push(resolve);
          }),
      );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(teamHubSessionQueryKey, {
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: "s1",
        identity: runtime.seed.identity,
      });

      const mount1 = renderPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      await waitFor(() => expect(pendingResolvers).toHaveLength(1));

      // Real early unmount aborts GET #1 via observer teardown.
      mount1.unmount();

      // Remount restarts auto-verification GET #2 cleanly.
      const mount2 = renderPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );
      await waitFor(() => expect(pendingResolvers).toHaveLength(2));
      const connectButton = await screen.findByRole("button", {
        name: "Connect computer",
      });
      expect(connectButton).toBeDisabled();

      // Explicit cancelQueries while mounted MUST quarantine with Try again and 0 auto-retry loops.
      await act(async () => {
        await queryClient.cancelQueries({ queryKey: teamHubSessionQueryKey });
      });
      expect(connectButton).toBeDisabled();
      expect(screen.getByRole("alert")).toBeVisible();
      const retryButton = screen.getByRole("button", { name: "Try again" });
      expect(retryButton).toBeEnabled();
      expect(pendingResolvers).toHaveLength(2);

      // Clicking Try again starts GET #3 and enables Connect once resolved.
      fireEvent.click(retryButton);
      await waitFor(() => expect(pendingResolvers).toHaveLength(3));
      act(() => {
        pendingResolvers[2]!({
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: runtime.seed.identity,
        });
      });
      await waitFor(() => expect(connectButton).toBeEnabled());
      mount2.unmount();
      cleanup();
    }

    // R8 P2-2: Confirmed s1 (Q1) -> unmount -> removeQueries -> seed fresh s1 (new Q2) -> remount:
    // brand-new Q2 gets clean per-query verification eligibility, fires real verification GET, and enables Connect.
    for (const mode of ["normal", "strict"] as const) {
      const runtime = createTestTeamHubRuntime();
      let sessionGets = 0;
      runtime.server.on("GET", "/v0/session", () => {
        sessionGets += 1;
        return {
          account_id: runtime.seed.identity.account.id,
          created_at: "2026-10-15T00:00:00Z",
          expires_at: "2026-10-16T00:00:00Z",
          id: "s1",
          identity: runtime.seed.identity,
        };
      });
      const createEnrollment = serveEnrollment(runtime, () => ({
        authorization_code: "n".repeat(43),
        computer_id: "computer-1",
        enrollment_id: `enrollment-evicted-reseed-${mode}`,
        expires_at: "2026-07-30T12:00:00Z",
      }));
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });

      const mount1 =
        mode === "strict"
          ? renderStrictPage(
              runtime,
              navigateToCallback,
              validConnectPath(),
              false,
              queryClient,
            )
          : renderPage(
              runtime,
              navigateToCallback,
              validConnectPath(),
              false,
              queryClient,
            );
      const connect1 = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connect1).toBeEnabled());
      const savedS1 = queryClient.getQueryData(teamHubSessionQueryKey);
      const getsAfterFirstConfirm = sessionGets;

      // Unmount -> authoritative removeQueries -> seed fresh s1 on brand-new Query Q2.
      mount1.unmount();
      queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      queryClient.setQueryData(teamHubSessionQueryKey, savedS1);

      const mount2 =
        mode === "strict"
          ? renderStrictPage(
              runtime,
              navigateToCallback,
              validConnectPath(),
              false,
              queryClient,
            )
          : renderPage(
              runtime,
              navigateToCallback,
              validConnectPath(),
              false,
              queryClient,
            );
      const connect2 = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connect2).toBeEnabled());
      expect(screen.queryByRole("alert")).toBeNull();
      if (mode === "normal") {
        expect(sessionGets).toBe(getsAfterFirstConfirm + 1);
      } else {
        expect(sessionGets).toBeGreaterThanOrEqual(getsAfterFirstConfirm + 1);
      }
      fireEvent.click(connect2);
      await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
      mount2.unmount();
      cleanup();
    }
  });

  it("clears replacement state on A -> B -> A return (P2-2), guards replacement callbacks, and recovers from malformed or failed session (P2-5)", async () => {
    // P2-2: A (INVALID_ENROLLMENT) -> B -> A must NOT resurrect replacement prompt; replacement callback blocks if session removed.
    {
      const runtime = createTestTeamHubRuntime();
      let failCount = 0;
      const createEnrollment = serveEnrollment(runtime, () => {
        failCount += 1;
        if (failCount === 1) {
          return teamHubErrorResponse(
            404,
            "INVALID_ENROLLMENT",
            "Enrollment mismatch",
          );
        }
        return {
          authorization_code: "g".repeat(43),
          computer_id: "computer-existing",
          enrollment_id: "enrollment-after-return",
          expires_at: "2026-07-30T12:00:00Z",
        };
      });
      const routeA = `${validConnectPath()}&computer_id=computer-existing`;
      const routeB = `/connect-computer?${new URLSearchParams({
        code_challenge: "b".repeat(43),
        display_name: "Other Mac",
        redirect_uri: "http://127.0.0.1:45198/callback",
        state: "q".repeat(43),
      }).toString()}`;
      let navigateRoute!: (to: string) => void;
      const navigateToCallback = vi.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter initialEntries={[routeA]}>
                <ConnectComputerPage navigateToCallback={navigateToCallback} />
                <RouteNavigator onReady={(fn) => (navigateRoute = fn)} />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const reconnectBtn = await screen.findByRole("button", {
        name: "Reconnect computer",
      });
      await waitFor(() => expect(reconnectBtn).toBeEnabled());
      fireEvent.click(reconnectBtn);
      expect(
        await screen.findByText("Confirm Local Computer replacement"),
      ).toBeVisible();

      // P2-2: if live session cache is removed right before clicking Replace, callback is blocked synchronously.
      act(() => {
        queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
        fireEvent.click(
          screen.getByRole("button", { name: "Replace local identity" }),
        );
      });
      expect(navigateToCallback).not.toHaveBeenCalled();
      await act(async () => {
        await queryClient.fetchQuery(
          teamHubSessionQueryOptions(runtime.client),
        );
      });

      // Navigate A -> B -> A: stale replacement prompt MUST be cleared and reconnect re-enabled.
      act(() => {
        navigateRoute(routeB);
      });
      expect(await screen.findByText("Connect Other Mac")).toBeVisible();
      act(() => {
        navigateRoute(routeA);
      });
      expect(await screen.findByText("Reconnect Alice's Mac")).toBeVisible();
      expect(
        screen.queryByText("Confirm Local Computer replacement"),
      ).toBeNull();
      const restoredReconnectBtn = screen.getByRole("button", {
        name: "Reconnect computer",
      });
      await waitFor(() => expect(restoredReconnectBtn).toBeEnabled());
      fireEvent.click(restoredReconnectBtn);
      await waitFor(() => expect(createEnrollment).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(navigateToCallback).toHaveBeenCalledOnce());
      cleanup();
    }

    // P2-5a: malformed `{}` session response does not throw and offers Try again recovery.
    {
      const runtime = createTestTeamHubRuntime();
      let returnValidSession = false;
      runtime.server.on("GET", "/v0/session", () =>
        returnValidSession
          ? {
              account_id: runtime.seed.identity.account.id,
              created_at: "2026-10-15T00:00:00Z",
              expires_at: "2026-10-16T00:00:00Z",
              id: "session-recovered",
              identity: runtime.seed.identity,
            }
          : {},
      );
      renderStrictPage(runtime, vi.fn(), validConnectPath());

      const retryBtn = await screen.findByRole("button", { name: "Try again" });
      expect(retryBtn).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Connect computer" }),
      ).toBeDisabled();

      returnValidSession = true;
      fireEvent.click(retryBtn);
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Connect computer" }),
        ).toBeEnabled(),
      );
      expect(await screen.findByText(/Signed in as/)).toHaveTextContent(
        "jenny",
      );
      cleanup();
    }

    // P2-5b: background session refetch 401 failure shows alert + Try again recovery.
    {
      const runtime = createTestTeamHubRuntime();
      let sessionMode: "ok" | "fail" = "ok";
      runtime.server.on("GET", "/v0/session", () =>
        sessionMode === "fail"
          ? teamHubErrorResponse(401, "UNAUTHORIZED", "Session expired")
          : {
              account_id: runtime.seed.identity.account.id,
              created_at: "2026-10-15T00:00:00Z",
              expires_at: "2026-10-16T00:00:00Z",
              id: "session-live",
              identity: runtime.seed.identity,
            },
      );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      renderStrictPage(
        runtime,
        vi.fn(),
        validConnectPath(),
        false,
        queryClient,
      );

      const connectBtn = await screen.findByRole("button", {
        name: "Connect computer",
      });
      await waitFor(() => expect(connectBtn).toBeEnabled());

      sessionMode = "fail";
      await queryClient.refetchQueries({ queryKey: teamHubSessionQueryKey });
      expect(await screen.findByRole("alert")).toBeVisible();
      const retryBtn = screen.getByRole("button", { name: "Try again" });
      expect(connectBtn).toBeDisabled();

      sessionMode = "ok";
      fireEvent.click(retryBtn);
      await waitFor(() => expect(connectBtn).toBeEnabled());
    }
  });

  it("prevents an unmounted useLogout instance's late async document check from overwriting a live instance's confirmation (P2-4)", async () => {
    const runtime = createTestTeamHubRuntime();
    let rejectDatabases!: (reason?: unknown) => void;
    let firstDatabasesCall = true;
    vi.stubGlobal("indexedDB", {
      databases: () => {
        if (firstDatabasesCall) {
          firstDatabasesCall = false;
          return new Promise((_resolve, reject) => {
            rejectDatabases = reject;
          });
        }
        return Promise.resolve([]);
      },
    });
    const unregisterUnsaved = registerOpenDocumentSession({
      actorId: runtime.seed.identity.actors[0]!.id,
      close: async () => undefined,
      documentId: "live-b-doc",
      hasUnsavedChanges: () => false,
    }).unregister;

    function Probe({ label }: { readonly label: string }) {
      const logout = useLogout();
      return (
        <button onClick={() => logout.mutate()} type="button">
          {label}
        </button>
      );
    }

    try {
      const queryClientA = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const mountedA = render(
        <StrictMode>
          <QueryClientProvider client={queryClientA}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <MemoryRouter>
                <Probe label="Logout A" />
              </MemoryRouter>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Logout A" }));
      await waitFor(() => expect(rejectDatabases).toBeDefined());

      // Unmount A while its async document check is still pending.
      mountedA.unmount();

      // Open a live confirmation on standalone ConnectComputerPage (instance B).
      const unregisterB = registerOpenDocumentSession({
        actorId: runtime.seed.identity.actors[0]!.id,
        close: async () => undefined,
        documentId: "unsaved-b-doc",
        hasUnsavedChanges: () => true,
      }).unregister;
      try {
        renderStrictPage(runtime, vi.fn(), validConnectPath());
        const switchBtnB = await screen.findByRole("button", {
          name: "Use another account",
        });
        await waitFor(() => expect(switchBtnB).toBeEnabled());
        fireEvent.click(switchBtnB);
        expect(
          await screen.findByRole("dialog", { name: "Unsaved Document edits" }),
        ).toBeVisible();
        const liveSnapshot = getLogoutConfirmationSnapshot();
        expect(liveSnapshot).not.toBeNull();

        // Late rejection from unmounted A must NOT overwrite B's confirmation.
        rejectDatabases(new Error("late failure from unmounted A"));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getLogoutConfirmationSnapshot()).toBe(liveSnapshot);

        // Cancelling B's confirmation cleanly re-enables Connect computer.
        fireEvent.click(screen.getByRole("button", { name: "Stay" }));
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Connect computer" }),
          ).toBeEnabled(),
        );
      } finally {
        unregisterB();
        await deleteRoomDocumentLocalCopies({
          actorIds: [runtime.seed.identity.actors[0]!.id],
          documentId: "unsaved-b-doc",
        });
      }
    } finally {
      unregisterUnsaved();
      vi.unstubAllGlobals();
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
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) =>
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
