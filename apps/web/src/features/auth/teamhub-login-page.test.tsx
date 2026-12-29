import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import zhCN from "@/i18n/locales/zh-CN.json";
import siteDataZhCN from "@/i18n/locales/lingerx/auth-site-data.zh-CN.json";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import {
  enterpriseQueryKeys,
  resolveSafeEnterpriseSsoRedirectUrl,
} from "@/features/enterprise/enterprise-discovery";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { clearDesktopLocalAccountSignedOut } from "./desktop-local-account";
import {
  clearInterruptedPage,
  rememberInterruptedPage,
} from "./interrupted-page";
import { TeamHubLoginPage } from "./teamhub-login-page";

afterEach(() => {
  clearInterruptedPage();
  vi.useRealTimers();
});

function mockStorageAccess(access: () => Promise<boolean>, secure = true) {
  defineGlobalProperty(window, "isSecureContext", { value: secure });
  defineGlobalProperty(document, "hasStorageAccess", { value: access });
}

describe("TeamHubLoginPage", () => {
  it("offers a manual retry when the browser blocks site data and allows login once restored", async () => {
    const access = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const reload = vi.fn();
    const login = vi.fn(() => ({ id: "after-retry" }));
    const queryClient = new QueryClient();
    const onAuthenticated = vi.fn();
    mockStorageAccess(access);
    defineGlobalProperty(window, "location", {
      value: { ...window.location, reload },
    });
    const blocked = renderAuthenticationPage({ login }, { queryClient });
    expect(
      await screen.findByRole("heading", { name: "Site data is blocked" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /allow cookies and site data/i,
    );
    const retry = screen.getByRole("button", { name: "Try again" });
    await waitFor(() => expect(retry).toHaveFocus());
    expect(retry).toHaveAccessibleDescription(/allow cookies and site data/i);
    expect(
      queryClient.getQueryState(enterpriseQueryKeys.publicSSOProviders()),
    ).toBeUndefined();
    await act(async () => setLanguage("zh-CN"));
    expect(
      screen.getByRole("heading", { name: siteDataZhCN.authSiteData.blocked }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      siteDataZhCN.authSiteData.help,
    );
    expect(retry).toHaveAccessibleName(zhCN.common.tryAgain);
    expect(retry).toHaveAccessibleDescription(siteDataZhCN.authSiteData.help);
    expect(retry).toHaveFocus();
    await act(async () => setLanguage("en"));
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalledOnce();
    expect(login).not.toHaveBeenCalled();

    blocked.unmount();
    renderAuthenticationPage({ login }, { queryClient, onAuthenticated });
    expect(await screen.findByLabelText("Password")).toBeVisible();
    expect(access).toHaveBeenCalledTimes(2);
    expect(login).not.toHaveBeenCalled();
    fillSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    await waitFor(() =>
      expect(onAuthenticated).toHaveBeenCalledWith({
        kind: "login",
        session: { id: "after-retry", identity: { actors: [] } },
      }),
    );
    expect(login).toHaveBeenCalledOnce();
  });

  it("keeps keyboard focus on the language switcher when a pending check denies access", async () => {
    let deny!: (value: boolean) => void;
    mockStorageAccess(
      () =>
        new Promise<boolean>((resolve) => {
          deny = resolve;
        }),
    );
    renderAuthenticationPage({});
    const language = screen.getByRole("button", { name: "English" });
    language.focus();
    await act(async () => deny(false));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(language).toHaveFocus();
  });

  it.each(["http", "iframe"])(
    "ignores misleading storage denials in %s",
    async (context) => {
      const access = vi.fn(async () => false);
      mockStorageAccess(access, context !== "http");
      if (context === "iframe")
        defineGlobalProperty(window, "top", { value: {} });
      const queryClient = new QueryClient();
      queryClient.setQueryData(["auth", "storage-access"], false);
      queryClient.setQueryData(enterpriseQueryKeys.publicSSOProviders(), {
        enterprise_mode: true,
        providers: [{ id: "test", slug: "test", display_name: "Example" }],
      });
      const onAuthenticated = vi.fn();
      renderAuthenticationPage(
        { login: () => ({ id: "verified" }) },
        { queryClient, onAuthenticated },
      );
      expect(
        screen.getByRole("button", { name: "Sign in with Example" }),
      ).toBeVisible();
      fillSignIn();
      fireEvent.click(screen.getByRole("button", { name: "Log in" }));
      await waitFor(() => expect(onAuthenticated).toHaveBeenCalledOnce());
      expect(access).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "getter", "throw", "reject"])(
    "keeps login available when the check cannot run (%s)",
    async (mode) => {
      defineGlobalProperty(window, "isSecureContext", { value: true });
      if (mode === "getter") {
        defineGlobalProperty(document, "hasStorageAccess", {
          get() {
            throw new DOMException("Access denied", "SecurityError");
          },
        });
      } else if (mode !== "missing") {
        mockStorageAccess(() => {
          if (mode === "throw") throw new Error("unavailable");
          return Promise.reject(new Error("unavailable"));
        });
      }
      const onAuthenticated = vi.fn();
      renderAuthenticationPage(
        { login: () => ({ id: "verified" }) },
        { onAuthenticated },
      );
      expect(await screen.findByLabelText("Password")).toBeVisible();
      fillSignIn();
      fireEvent.click(screen.getByRole("button", { name: "Log in" }));
      await waitFor(() => expect(onAuthenticated).toHaveBeenCalledOnce());
    },
  );

  it.each(["editing", "submitting"])(
    "ignores a late denial while %s after the deadline",
    async (stage) => {
      vi.useFakeTimers();
      let deny!: (value: boolean) => void;
      mockStorageAccess(
        () =>
          new Promise<boolean>((resolve) => {
            deny = resolve;
          }),
      );
      let complete!: (value: unknown) => void;
      const login = vi.fn(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const onAuthenticated = vi.fn();
      renderAuthenticationPage({ login }, { onAuthenticated });
      expect(screen.getByRole("status")).toBeVisible();
      expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
      expect(login).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      fillSignIn();
      const email = screen.getByLabelText("Email");
      email.focus();
      if (stage === "editing") {
        await act(async () => deny(false));
        expect(email).toHaveFocus();
      }
      expect(screen.getByLabelText("Password")).toHaveValue("secret-password");
      fireEvent.click(screen.getByRole("button", { name: "Log in" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      if (stage === "submitting") await act(async () => deny(false));
      expect(screen.getByRole("button", { name: "Log in" })).toBeDisabled();
      expect(login).toHaveBeenCalledOnce();
      await act(async () => {
        complete({ id: "verified" });
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(onAuthenticated).toHaveBeenCalledOnce();
    },
  );

  it.each(["login", "getSession"] as const)(
    "recovers a pending %s after ten seconds and ignores its late result",
    async (stage) => {
      vi.useFakeTimers();
      let release!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const onAuthenticated = vi.fn();
      const queryClient = new QueryClient();
      queryClient.setQueryData(["teamhub", "identity"], {
        account: { id: "old" },
      });
      const operation = vi.fn<TestRouteHandler>().mockReturnValue(pending);
      renderAuthenticationPage(
        {
          login: vi.fn(() => ({ id: "login-result" })),
          [stage]: operation,
        },
        { onAuthenticated, queryClient },
      );
      fillSignIn();
      fireEvent.submit(
        screen.getByRole("button", { name: "Log in" }).closest("form")!,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9_999);
      });
      expect(screen.getByRole("button", { name: "Log in" })).toBeDisabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByRole("alert")).toHaveTextContent(/timed out/i);
      expect(screen.getByRole("button", { name: "Log in" })).toBeEnabled();
      expect(operation.mock.calls[0]![0].request.signal.aborted).toBe(true);
      await act(async () => {
        release({ id: "late-session", identity: { actors: [] } });
      });
      expect(onAuthenticated).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(["teamhub", "identity"])).toEqual({
        account: { id: "old" },
      });
      expect(queryClient.getQueryData(["teamhub", "session"])).toBeUndefined();
    },
  );

  it("seeds only the Cookie-verified Session and identity after clearing old data", async () => {
    const verified = {
      id: "verified-session",
      account_id: "new-account",
      identity: { account: { id: "new-account" }, actors: [] },
    };
    const queryClient = new QueryClient();
    queryClient.setQueryData(["teamhub", "old-private-data"], "secret");
    const onAuthenticated = vi.fn();
    renderAuthenticationPage(
      {
        login: () => ({ id: "unverified" }),
        getSession: () => verified,
      },
      { queryClient, onAuthenticated },
    );
    fillSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    await waitFor(() =>
      expect(onAuthenticated).toHaveBeenCalledWith({
        kind: "login",
        session: verified,
      }),
    );
    expect(
      queryClient.getQueryData(["teamhub", "old-private-data"]),
    ).toBeUndefined();
    expect(queryClient.getQueryData(["teamhub", "session"])).toEqual(verified);
    expect(queryClient.getQueryData(["teamhub", "identity"])).toEqual(
      verified.identity,
    );
  });
  it("does not publish or cache a session after unmount", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const queryClient = new QueryClient();
    const onAuthenticated = vi.fn();
    const view = renderAuthenticationPage(
      { login: () => pending },
      { queryClient, onAuthenticated },
    );
    fillSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    view.unmount();
    await act(async () => release({ id: "late", identity: { actors: [] } }));
    expect(onAuthenticated).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(["teamhub", "session"])).toBeUndefined();
  });
  it("keeps a retry locked when the timed-out login resolves late", async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const login = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      )
      .mockReturnValue(new Promise(() => {}));
    const onAuthenticated = vi.fn();
    renderAuthenticationPage({ login }, { onAuthenticated });
    fillSignIn();
    const form = screen
      .getByRole("button", { name: "Log in" })
      .closest("form")!;
    fireEvent.submit(form);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    fireEvent.submit(form);
    await act(async () => {
      release({ id: "late", identity: { actors: [] } });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("button", { name: "Log in" })).toBeDisabled();
    fireEvent.submit(form);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(login).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Log in" })).toBeDisabled();
    expect(onAuthenticated).not.toHaveBeenCalled();
  });
  it("leaves the password length to TeamHub, which counts bytes", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const login = vi
      .fn<TestRouteHandler>()
      .mockReturnValue(new Promise(() => {}));
    renderAuthenticationPage({ login });
    expect(screen.getByLabelText("Password")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    // Four euro signs are 12 UTF-8 bytes, inside TeamHub's 8-byte minimum.
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "€€€€" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    await waitFor(() =>
      expect(login).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { identifier: "jenny@example.com", password: "€€€€" },
        }),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRestore();
  });

  it("synchronously rejects duplicate form submissions", async () => {
    const login = vi
      .fn<TestRouteHandler>()
      .mockReturnValue(new Promise(() => {}));
    renderAuthenticationPage({ login });
    fillSignIn();
    const form = screen
      .getByRole("button", { name: "Log in" })
      .closest("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await waitFor(() => expect(login).toHaveBeenCalled());
    expect(login).toHaveBeenCalledTimes(1);
  });

  it("does not put fixture credentials into the shared login form", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
          <MemoryRouter>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("Email")).toHaveValue("");
    expect(
      screen.getByLabelText("Password", { selector: "input" }),
    ).toHaveValue("");
    const showPasswordButton = screen.getByRole("button", {
      name: "Show password",
    });
    expect(showPasswordButton).toHaveAttribute("type", "button");
    expect(showPasswordButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(showPasswordButton);
    expect(
      screen.getByRole("button", { name: "Hide password" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Log in" })).toHaveClass(
      "bg-primary",
    );
    expect(
      screen.queryByText("Product fixture environment"),
    ).not.toBeInTheDocument();
  });

  it("submits TeamHub credentials and completes authentication", async () => {
    const login = vi.fn(() => ({ id: "session-1" }));
    const queryClient = new QueryClient();
    queryClient.setQueryData(["teamhub", "identity"], {
      account: { id: "previous-account" },
    });
    queryClient.setQueryData(
      ["teamhub", "account-profile", "tenant-northstar"],
      { name: "Previous Owner" },
    );
    queryClient.setQueryData(
      ["teamhub", "personal-profile", "tenant-northstar"],
      {
        current: { id: "previous-owner-profile" },
      },
    );
    const onAuthenticated = vi.fn(() => {
      expect(
        queryClient.getQueryData([
          "teamhub",
          "account-profile",
          "tenant-northstar",
        ]),
      ).toBeUndefined();
      expect(
        queryClient.getQueryData([
          "teamhub",
          "personal-profile",
          "tenant-northstar",
        ]),
      ).toBeUndefined();
      expect(queryClient.getQueryData(["teamhub", "identity"])).toBeUndefined();
    });

    renderAuthenticationPage({ login }, { onAuthenticated, queryClient });

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() => {
      expect(login).toHaveBeenCalledWith(
        expect.objectContaining({
          body: {
            identifier: "jenny@example.com",
            password: "secret-password",
          },
        }),
      );
      expect(onAuthenticated).toHaveBeenCalledOnce();
    });
  });

  it("returns a switched account to the pending Local Computer setup", async () => {
    const returnTo =
      "/connect-computer?code_challenge=challenge&redirect_uri=callback&state=state";
    const login = () => ({ id: "session-1" });

    renderAuthenticationPage(
      { login },
      {
        initialEntry: `/login?return_to=${encodeURIComponent(returnTo)}`,
        showLocation: true,
      },
    );

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "second@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(returnTo),
    );
  });

  it("does not follow an external return target after authentication", async () => {
    const login = () => ({
      id: "session-1",
      identity: { actors: [] },
    });

    renderAuthenticationPage(
      { login },
      {
        initialEntry:
          "/login?return_to=https%3A%2F%2Fevil.example%2Fconnect-computer",
        showLocation: true,
      },
    );

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/"),
    );
  });

  it("explains when login succeeds but the browser Session is unavailable", async () => {
    const onAuthenticated = vi.fn();

    renderAuthenticationPage(
      {
        getSession: () =>
          teamHubErrorResponse(
            401,
            "UNAUTHENTICATED",
            "authentication required",
          ),
        login: () => ({ id: "session-without-cookie" }),
      },
      { onAuthenticated },
    );

    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "LingerX could not establish a browser session. Use the secure workspace address or contact your workspace administrator.",
    );
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("opens the page the expired session interrupted", async () => {
    rememberInterruptedPage("/t/tenant-northstar/settings/security");
    renderAuthenticationPage(
      {
        login: () => ({
          id: "session-login",
          identity: { actors: [{ tenant_id: "tenant-existing" }] },
        }),
      },
      { showLocation: true },
    );
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/settings/security",
      ),
    );
  });

  it("sends a signed-in Human to Rooms", async () => {
    renderAuthenticationPage(
      {
        login: () => ({
          id: "session-login",
          identity: { actors: [{ tenant_id: "tenant-existing" }] },
        }),
      },
      { showLocation: true },
    );
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "jenny@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-existing/rooms",
      ),
    );
  });

  it("explains when the current Session expired", () => {
    renderAuthenticationPage(
      {},
      { initialEntry: "/login?reason=session-expired" },
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your session has expired. Sign in again to continue.",
    );
  });

  it("sets field validation errors on Email and clears errors when editing a field", async () => {
    const login = vi
      .fn<TestRouteHandler>()
      .mockReturnValueOnce(
        teamHubErrorResponse(
          401,
          "INVALID_CREDENTIALS",
          "Email or password is incorrect.",
        ),
      );
    renderAuthenticationPage({ login });

    const submit = screen.getByRole("button", { name: "Log in" });
    expect(submit).not.toHaveAttribute("aria-label");

    fireEvent.click(submit);

    const emailInput = screen.getByLabelText("Email");
    expect(emailInput).toHaveAttribute("aria-invalid", "true");
    expect(emailInput).toHaveAccessibleDescription(
      "Enter a valid email address.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(login).not.toHaveBeenCalled();

    fireEvent.change(emailInput, { target: { value: "jenny@example.com" } });
    expect(emailInput).not.toHaveAttribute("aria-invalid");
    expect(
      screen.queryByText("Enter a valid email address."),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), {
      target: { value: "wrong-password" },
    });
    fireEvent.click(submit);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Email or password is incorrect.",
    );

    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), {
      target: { value: "better-password" },
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("spins only the credentials button and disables inputs while logging in", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const login = vi.fn<TestRouteHandler>().mockReturnValue(pending);
    renderAuthenticationPage({ login });

    fillSignIn();
    const submit = screen.getByRole("button", { name: "Log in" });
    fireEvent.click(submit);

    await waitFor(() => expect(submit).toHaveAttribute("aria-busy", "true"));
    expect(submit).toHaveTextContent("Log in");
    expect(submit).toBeDisabled();
    expect(screen.getByLabelText("Email")).toBeDisabled();
    expect(
      screen.getByLabelText("Password", { selector: "input" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Show password" }),
    ).toBeDisabled();

    await act(async () => {
      release({ id: "session-1", identity: { actors: [] } });
    });
  });
});

describe("TeamHubLoginPage in the desktop app", () => {
  const desktop = (options: {
    owned?: () => Promise<boolean>;
    localAccount?: {
      available: () => Promise<boolean>;
      signIn: () => Promise<unknown>;
    };
    diagnostics?: { save: () => Promise<void> };
  }) => {
    Object.assign(window, {
      lingerDesktop: {
        ...(options.owned ? { localServer: { owned: options.owned } } : {}),
        ...(options.localAccount ? { localAccount: options.localAccount } : {}),
        ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
      },
    });
    return options;
  };

  afterEach(() => {
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    clearDesktopLocalAccountSignedOut();
  });

  it.each([true, false])(
    "only checks site data for remote workspaces (owned %s)",
    async (owned) => {
      const access = vi.fn(async () => false);
      mockStorageAccess(access);
      desktop({ owned: async () => owned });
      renderAuthenticationPage({});
      if (owned) {
        await screen.findByRole("button", { name: "Retry connection" });
        expect(access).not.toHaveBeenCalled();
      } else {
        expect(await screen.findByRole("alert")).toHaveTextContent(/cookies/i);
        expect(access).toHaveBeenCalledOnce();
      }
    },
  );

  it("shows the normal email/password login form in a browser", () => {
    renderAuthenticationPage({});
    expect(screen.getByLabelText("Email")).toBeVisible();
    expect(screen.getByLabelText("Password")).toBeVisible();
  });

  it("shows the normal email/password login form for a remote server this computer did not install", async () => {
    const owned = vi.fn(async () => false);
    desktop({
      owned,
      localAccount: {
        available: vi.fn(async () => false),
        signIn: vi.fn(),
      },
    });
    renderAuthenticationPage({});
    await waitFor(() => expect(owned).toHaveBeenCalled());
    expect(await screen.findByLabelText("Email")).toBeVisible();
    expect(screen.getByLabelText("Password")).toBeVisible();
    expect(
      screen.queryByText("Opening your workspace…"),
    ).not.toBeInTheDocument();
  });

  it("silently signs into the local workspace without showing an email/password form", async () => {
    const verified = {
      id: "local-session",
      identity: { account: { id: "owner" }, actors: [] },
    };
    const login = vi.fn();
    const signIn = vi.fn(async () => ({ ok: true }));
    desktop({
      owned: async () => true,
      localAccount: {
        available: async () => true,
        signIn,
      },
    });
    const onAuthenticated = vi.fn();
    renderAuthenticationPage(
      { login, getSession: () => verified },
      { onAuthenticated },
    );
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(onAuthenticated).toHaveBeenCalledWith({
        kind: "login",
        session: verified,
      }),
    );
    expect(signIn).toHaveBeenCalledOnce();
    expect(login).not.toHaveBeenCalled();
  });

  it("shows the local recovery card when the local service is not ready and retries cleanly", async () => {
    const verified = {
      id: "local-session",
      identity: { account: { id: "owner" }, actors: [] },
    };
    const available = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const signIn = vi.fn(async () => ({ ok: true }));
    const save = vi.fn(async () => undefined);
    desktop({
      owned: async () => true,
      localAccount: { available, signIn },
      diagnostics: { save },
    });
    const onAuthenticated = vi.fn();
    renderAuthenticationPage(
      { getSession: () => verified },
      { onAuthenticated },
    );

    expect(
      await screen.findByRole("heading", { name: "Waiting for local service" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save diagnostics" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() =>
      expect(onAuthenticated).toHaveBeenCalledWith({
        kind: "login",
        session: verified,
      }),
    );
    expect(available).toHaveBeenCalledTimes(2);
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("shows the local recovery card without password fields when silent sign-in fails or rejects", async () => {
    const signIn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        message: "The account file of Linger on this computer is missing.",
      })
      .mockRejectedValueOnce(new Error("Not allowed"));
    desktop({
      owned: async () => true,
      localAccount: {
        available: async () => true,
        signIn,
      },
    });
    const onAuthenticated = vi.fn();
    renderAuthenticationPage({}, { onAuthenticated });

    expect(
      await screen.findByRole("heading", { name: "Waiting for local service" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(onAuthenticated).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    expect(
      await screen.findByRole("heading", { name: "Waiting for local service" }),
    ).toBeVisible();
    expect(signIn).toHaveBeenCalledTimes(2);
  });

  it("clears a prior session-expired notice when credentials fail so alerts never stack", async () => {
    renderAuthenticationPage(
      {
        login: () =>
          teamHubErrorResponse(
            401,
            "INVALID_CREDENTIALS",
            "invalid credentials",
          ),
      },
      {
        initialEntry:
          "/login?reason=session-expired&return_to=%2Ft%2Ftenant-a%2Frooms",
        showLocation: true,
      },
    );

    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your session has expired. Sign in again to continue.",
    );

    fillSignIn();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toHaveTextContent("Email or password is incorrect.");
    });
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/login?return_to=%2Ft%2Ftenant-a%2Frooms",
    );
  });

  it("lets visitors switch interface language on the login screen before signing in", async () => {
    renderAuthenticationPage({});
    const switcher = screen.getByRole("group", { name: "Interface language" });
    expect(switcher).toHaveClass("rounded-lg", "bg-muted");
    expect(switcher).not.toHaveClass("rounded-full");
    expect(screen.getByPlaceholderText("you@example.com")).toBeVisible();

    const chineseButton = switcher.querySelectorAll("button")[1]!;
    fireEvent.click(chineseButton);

    await waitFor(() =>
      expect(chineseButton).toHaveAttribute("aria-pressed", "true"),
    );
    expect(chineseButton).toHaveClass("rounded-md", "bg-card", "shadow-sm");
    expect(
      screen.getByPlaceholderText(zhCN.auth.emailPlaceholder),
    ).toBeVisible();

    const englishButton = switcher.querySelectorAll("button")[0]!;
    fireEvent.click(englishButton);
    await waitFor(() =>
      expect(englishButton).toHaveAttribute("aria-pressed", "true"),
    );
    expect(screen.getByPlaceholderText("you@example.com")).toBeVisible();
  });

  it("renders the inline LingerX wordmark with X glyph, currentColor letterforms, and an uninverted brand dot", () => {
    renderAuthenticationPage({});
    const wordmark = screen.getByRole("img", { name: "LingerX" });
    expect(wordmark.tagName.toLowerCase()).toBe("svg");
    expect(wordmark).toHaveClass("auth-brand-wordmark");
    expect(wordmark).toHaveAttribute("viewBox", "-3 -3 1480 386");

    const paths = [...wordmark.querySelectorAll("path")];
    const dotPaths = paths.filter(
      (path) => path.getAttribute("data-wordmark-dot") === "true",
    );
    const xPaths = paths.filter(
      (path) => path.getAttribute("data-wordmark-x") === "true",
    );
    const letterPaths = paths.filter(
      (path) => path.getAttribute("data-wordmark-dot") !== "true",
    );
    expect(dotPaths).toHaveLength(1);
    expect(dotPaths[0]).toHaveClass("auth-brand-wordmark-dot");
    expect(xPaths).toHaveLength(1);
    expect(xPaths[0]).toHaveAttribute("fill", "currentColor");
    expect(letterPaths.length).toBeGreaterThan(0);
    for (const path of letterPaths) {
      expect(path).toHaveAttribute("fill", "currentColor");
    }
  });

  it("re-translates an active auth error immediately when switching language on /login", async () => {
    await setLanguage("zh-CN");
    try {
      renderAuthenticationPage({
        login: () =>
          teamHubErrorResponse(401, "INVALID_CREDENTIALS", "Invalid login"),
      });

      fireEvent.change(
        screen.getByPlaceholderText(zhCN.auth.emailPlaceholder),
        {
          target: { value: "jenny@example.com" },
        },
      );
      fireEvent.change(
        screen.getByLabelText(zhCN.auth.password, { selector: "input" }),
        { target: { value: "wrong-password" } },
      );
      fireEvent.click(screen.getByRole("button", { name: zhCN.auth.logIn }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(zhCN.auth.invalidCredentials);

      const switcher = screen.getByRole("group", {
        name: zhCN.auth.language,
      });
      const englishButton = switcher.querySelectorAll("button")[0]!;
      fireEvent.click(englishButton);

      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Email or password is incorrect.",
        ),
      );
    } finally {
      resetLanguageForTest();
    }
  });
});

describe("TeamHubLoginPage enterprise SSO hardening (#1097)", () => {
  it("allows only http: and https: SSO redirect URLs and rejects javascript:/data:/relative URLs", () => {
    expect(
      resolveSafeEnterpriseSsoRedirectUrl(
        "https://idp.internal.corp/oauth2/authorize?state=abc",
      ),
    ).toBe("https://idp.internal.corp/oauth2/authorize?state=abc");
    expect(
      resolveSafeEnterpriseSsoRedirectUrl("http://10.0.10.25:8080/realms/sec"),
    ).toBe("http://10.0.10.25:8080/realms/sec");
    expect(
      resolveSafeEnterpriseSsoRedirectUrl(
        "javascript:window.__XSS_SSO_FIRED=true",
      ),
    ).toBeNull();
    expect(
      resolveSafeEnterpriseSsoRedirectUrl("JAVASCRIPT:alert(1)"),
    ).toBeNull();
    expect(
      resolveSafeEnterpriseSsoRedirectUrl(
        "data:text/html,<script>alert(1)</script>",
      ),
    ).toBeNull();
    expect(
      resolveSafeEnterpriseSsoRedirectUrl("//evil.example/sso"),
    ).toBeNull();
    expect(resolveSafeEnterpriseSsoRedirectUrl("")).toBeNull();
    expect(resolveSafeEnterpriseSsoRedirectUrl(null)).toBeNull();
  });

  it("blocks javascript: XSS redirect returned from enterprise SSO start and shows an alert", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/enterprise/sso/providers", () => ({
        enterprise_mode: true,
        providers: [
          {
            id: "sso-kc",
            slug: "keycloak-intranet",
            display_name: "Keycloak Intranet",
            protocol: "oidc",
            enforce_sso_only: false,
          },
        ],
      }))
      .on("POST", "/v0/enterprise/sso/{providerSlug}/start", () => ({
        authorization_url: "javascript:window.__XSS_SSO_FIRED=true",
        state: "st-1",
        expires_at: "2026-12-31T00:00:00Z",
      }));

    const assignMock = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, assign: assignMock },
    });

    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/login"]}>
              <TeamHubLoginPage />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const ssoButton = await screen.findByRole("button", {
        name: "Sign in with Keycloak Intranet",
      });
      fireEvent.click(ssoButton);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "The SSO provider returned an invalid sign-in URL. Contact your administrator.",
      );
      expect(assignMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("enforces SSO-only login when any configured provider sets enforce_sso_only: true", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/enterprise/sso/providers", () => ({
      enterprise_mode: true,
      providers: [
        {
          id: "sso-okta",
          slug: "okta-enterprise",
          display_name: "Okta Enterprise",
          protocol: "oidc",
          enforce_sso_only: true,
        },
        {
          id: "sso-kc",
          slug: "keycloak-intranet",
          display_name: "Keycloak Intranet",
          protocol: "oidc",
          enforce_sso_only: false,
        },
      ],
    }));

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/login"]}>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("button", {
        name: "Sign in with Okta Enterprise",
      }),
    ).toBeVisible();
    expect(
      screen.getByText("Your organization requires enterprise SSO sign-in."),
    ).toBeVisible();
    expect(screen.queryByLabelText("Email")).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Password", { selector: "input" }),
    ).not.toBeInTheDocument();
  });

  it("survives Go null providers slice on /login without crashing", async () => {
    const runtime = createTestTeamHubRuntime();
    let providersRequested = false;
    runtime.server.on("GET", "/v0/enterprise/sso/providers", () => {
      providersRequested = true;
      return {
        enterprise_mode: true,
        providers: null,
      };
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/login"]}>
            <TeamHubLoginPage />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        queryClient.getQueryData(enterpriseQueryKeys.publicSSOProviders()),
      ).toEqual({
        enterprise_mode: true,
        providers: [],
      }),
    );
    expect(providersRequested).toBe(true);
    expect(screen.getByLabelText("Email")).toBeVisible();
    expect(
      screen.getByLabelText("Password", { selector: "input" }),
    ).toBeVisible();
  });

  it("filters null entries in SSO providers and synchronously locks rapid double-clicks on SSO start (#1304)", async () => {
    const runtime = createTestTeamHubRuntime();
    let releaseStart!: (value: unknown) => void;
    const startSpy = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseStart = resolve;
        }),
    );
    runtime.server
      .on("GET", "/v0/enterprise/sso/providers", () => ({
        enterprise_mode: true,
        providers: [
          null,
          {
            id: "sso-okta-corp",
            slug: "okta-corp",
            display_name: "Okta Corp",
            protocol: "oidc",
            enforce_sso_only: false,
          },
        ],
      }))
      .on("POST", "/v0/enterprise/sso/{providerSlug}/start", startSpy);

    const assignMock = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, assign: assignMock },
    });

    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({ defaultOptions: { queries: { retry: false } } })
          }
        >
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/login"]}>
              <TeamHubLoginPage />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const ssoButton = await screen.findByRole("button", {
        name: "Sign in with Okta Corp",
      });
      expect(screen.getByLabelText("Email")).toBeVisible();

      fireEvent.click(ssoButton);
      fireEvent.click(ssoButton);

      await waitFor(() => expect(startSpy).toHaveBeenCalledTimes(1));

      await act(async () => {
        releaseStart({
          authorization_url: "https://okta.corp/oauth2/authorize?state=ok",
          state: "ok",
          expires_at: "2026-12-31T00:00:00Z",
        });
      });

      await waitFor(() =>
        expect(assignMock).toHaveBeenCalledWith(
          "https://okta.corp/oauth2/authorize?state=ok",
        ),
      );
      expect(startSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});

/**
 * Answers login and the Session check from the given handlers. Without a
 * Session handler, the Session echoes the latest login result.
 */
function renderAuthenticationPage(
  routes: { getSession?: TestRouteHandler; login?: TestRouteHandler },
  options: {
    initialEntry?: string;
    onAuthenticated?: Parameters<typeof TeamHubLoginPage>[0]["onAuthenticated"];
    queryClient?: QueryClient;
    showLocation?: boolean;
  } = {},
) {
  const runtime = createTestTeamHubRuntime();
  let loginResult: Promise<{ identity?: unknown } | undefined> | undefined;
  const { login } = routes;
  if (login)
    runtime.server.on("POST", "/v0/auth/login", (request) => {
      loginResult = Promise.resolve(
        login(request) as { identity?: unknown } | undefined,
      );
      return loginResult;
    });
  runtime.server.on(
    "GET",
    "/v0/session",
    routes.getSession ??
      (async () => {
        if (!loginResult)
          return { id: "session-confirmed", identity: { actors: [] } };
        const session = await loginResult;
        return { ...session, identity: session?.identity ?? { actors: [] } };
      }),
  );
  return render(
    <QueryClientProvider client={options.queryClient ?? new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[options.initialEntry ?? "/login"]}>
          <TeamHubLoginPage onAuthenticated={options.onAuthenticated} />
          {options.showLocation ? <LocationProbe /> : null}
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function fillSignIn() {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "jenny@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), {
    target: { value: "secret-password" },
  });
}
