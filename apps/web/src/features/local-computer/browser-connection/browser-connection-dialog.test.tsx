import { sleep } from "@linger/service-kit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import {
  fetchDouble,
  type SentRequestInit,
} from "@/features/teamhub/teamhub-client-test-support";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";

import { browserConnectionQueryKey } from "./browser-connection-api";
import { BrowserConnectionDialog } from "./browser-connection-dialog";

const tenantId = "tenant-northstar";
const isolatedPairingReady: TeamHubBrowserConnectionStatus = {
  extension_installed: true,
  mode: "isolated",
  pairing_supported: true,
  platform: "darwin",
  state: "isolated",
};
const connected: TeamHubBrowserConnectionStatus = {
  browser: "chrome",
  extension: "linger",
  message: "Chrome 147 connected",
  mode: "user_chrome",
  pairing_supported: true,
  platform: "darwin",
  state: "connected",
};

type BrowserRoute = (
  method: string,
  body: unknown,
  pathSuffix?: string,
) => Promise<TeamHubBrowserConnectionStatus>;

const mac = {
  computer_id: "computer-mac",
  display_name: "Alice's Mac",
  status: "online",
};

function setup(
  browser: BrowserRoute,
  computersOrOptions:
    | {
        computer_id: string;
        display_name: string;
        status: string;
      }[]
    | {
        computers?: {
          computer_id: string;
          display_name: string;
          status: string;
        }[];
        withRouter?: boolean;
        listTenantLocalComputers?: () => Promise<{
          items: {
            computer_id: string;
            display_name: string;
            status: string;
          }[];
        }>;
        queryClient?: QueryClient;
      } = [mac],
  extraOptions?: {
    listTenantLocalComputers?: () => Promise<{
      items: {
        computer_id: string;
        display_name: string;
        status: string;
      }[];
    }>;
    queryClient?: QueryClient;
    withRouter?: boolean;
  },
) {
  const computers = Array.isArray(computersOrOptions)
    ? computersOrOptions
    : (computersOrOptions.computers ?? [mac]);
  const options = Array.isArray(computersOrOptions)
    ? (extraOptions ?? {})
    : computersOrOptions;
  const route = vi.fn(browser);
  const request = vi.fn(async (path: string, init: SentRequestInit) => {
    const match =
      /^\/v0\/tenants\/[^/]+\/local-computers\/([^/]+)\/browser-connection(\/pairing)?$/.exec(
        path,
      );
    if (!computers.some(({ computer_id }) => computer_id === match?.[1]))
      throw new Error(path);
    return route(
      init.method ?? "GET",
      init.body ? JSON.parse(init.body as string) : undefined,
      match?.[2] ?? "",
    );
  });
  const api = createTeamHubApi({
    baseUrl: new URL("https://teamhub.test/"),
    fetchRequest: fetchDouble(async (url, init) => {
      try {
        return Response.json(await request(new URL(url).pathname, init));
      } catch (error) {
        if (!(error instanceof TeamHubError)) throw error;
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: error.status },
        );
      }
    }),
    onAuthenticationRequired: vi.fn(),
  });
  const listTenantLocalComputers = vi.fn(
    options?.listTenantLocalComputers ?? (async () => ({ items: computers })),
  );
  const client = {
    listTenantLocalComputers,
    api,
  };
  const queryClient =
    options?.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  const onClose = vi.fn();
  const dialog = (
    <BrowserConnectionDialog onClose={onClose} tenantId={tenantId} />
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={{ client } as never}>
        {options.withRouter ? <MemoryRouter>{dialog}</MemoryRouter> : dialog}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { listTenantLocalComputers, onClose, queryClient, request, route };
}

describe("BrowserConnectionDialog", () => {
  it("starts and cancels Linger Chrome Extension pairing without Playwright Extension controls", async () => {
    const pairingPending: TeamHubBrowserConnectionStatus = {
      ...isolatedPairingReady,
      pairing: {
        code: "4821",
        expires_at: "2026-10-22T10:05:00.000Z",
        request_id: "pair-1",
        state: "pending",
      },
    };
    const { route } = setup(async (method, _body, suffix) => {
      if (suffix === "/pairing" && method === "POST") return pairingPending;
      if (suffix === "/pairing" && method === "DELETE")
        return isolatedPairingReady;
      return isolatedPairingReady;
    });

    // The subtitle names the only Computer, so there is nothing to pick.
    expect(await screen.findByText("Alice's Mac")).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(/Playwright/i)).toBeNull();
    expect(screen.queryByLabelText("Extension token")).toBeNull();

    fireEvent.click(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    );
    expect(await screen.findByText("4821")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Confirm this code in Chrome.",
    );
    expect(route).toHaveBeenCalledWith("POST", {}, "/pairing");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();
    expect(route).toHaveBeenCalledWith("DELETE", undefined, "/pairing");
  });

  it("offers a picker when there are several Computers and reads the chosen one", async () => {
    const { request } = setup(async () => isolatedPairingReady, {
      computers: [
        mac,
        {
          computer_id: "computer-pc",
          display_name: "Alice's PC",
          status: "online",
        },
      ],
    });

    const picker = await screen.findByRole("combobox", { name: "Computer" });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "Alice's PC" }));

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("/local-computers/computer-pc/"),
        expect.anything(),
      ),
    );
    expect(picker).toHaveAttribute("value", "computer-pc");
  });

  it("asks for inline confirmation before disconnecting a connected Chrome and shows loading", async () => {
    let resolveDisconnect!: (status: TeamHubBrowserConnectionStatus) => void;
    const { route } = setup(async (method) => {
      if (method === "DELETE") {
        return new Promise<TeamHubBrowserConnectionStatus>((resolve) => {
          resolveDisconnect = resolve;
        });
      }
      return connected;
    });

    const dialog = screen.getByRole("dialog", { name: "Connect Chrome" });
    expect(dialog).toHaveAttribute("data-size", "sm");
    expect(dialog).toHaveClass("app-dialog-standard");
    expect(dialog.className).not.toContain("fixed inset-0");

    const disconnect = await screen.findByRole("button", {
      name: "Disconnect",
    });
    expect(screen.getByRole("status")).toHaveTextContent("Connected");
    // A healthy connection needs no detail.
    expect(screen.queryByText("Chrome 147 connected")).toBeNull();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    fireEvent.click(disconnect);

    const confirmation = screen.getByRole("group", {
      name: "Confirm browser disconnection",
    });
    expect(within(confirmation).getByText("Disconnect Chrome?")).toBeVisible();
    expect(route).not.toHaveBeenCalledWith("DELETE", undefined, "");

    fireEvent.click(
      within(confirmation).getByRole("button", { name: "Cancel" }),
    );
    expect(
      screen.queryByRole("group", { name: "Confirm browser disconnection" }),
    ).toBeNull();
    expect(route).not.toHaveBeenCalledWith("DELETE", undefined, "");

    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const confirmDisconnect = within(
      screen.getByRole("group", { name: "Confirm browser disconnection" }),
    ).getByRole("button", { name: "Disconnect" });
    fireEvent.click(confirmDisconnect);

    await waitFor(() =>
      expect(confirmDisconnect).toHaveAttribute("aria-busy", "true"),
    );

    await act(async () => {
      resolveDisconnect(isolatedPairingReady);
    });

    expect(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();
    expect(route).toHaveBeenCalledWith("DELETE", undefined, "");
  });

  it("links to Settings › Computers when the user has no Local Computer yet", async () => {
    const { onClose } = setup(async () => isolatedPairingReady, {
      computers: [],
      withRouter: true,
    });

    const link = await screen.findByRole("link", {
      name: "Settings › Computers",
    });
    expect(link).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/computers",
    );
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("lets pairing replace a damaged saved connection", async () => {
    const pairingPending: TeamHubBrowserConnectionStatus = {
      ...isolatedPairingReady,
      pairing: {
        code: "7391",
        expires_at: "2026-10-22T10:05:00.000Z",
        request_id: "pair-replace-damaged",
        state: "pending",
      },
    };
    const { route } = setup(async (method, _body, suffix) => {
      if (suffix === "/pairing" && method === "POST") return pairingPending;
      throw new TeamHubError({
        code: "BROWSER_CONNECTION_INVALID",
        message:
          "The saved browser connection is invalid; connect the browser again",
        status: 502,
      });
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    );
    expect(await screen.findByText("7391")).toBeVisible();
    expect(route).toHaveBeenCalledWith("POST", {}, "/pairing");
  });

  it("asks to update Linger Computer when pairing is unsupported instead of showing a Playwright token form", async () => {
    setup(async () => ({
      mode: "isolated",
      pairing_supported: false,
      platform: "darwin",
      state: "isolated",
    }));

    expect(
      await screen.findByText(
        /LingerX Computer on this Computer is out of date/,
      ),
    ).toBeVisible();
    expect(screen.queryByLabelText("Extension token")).toBeNull();
    expect(screen.queryByText(/Playwright/i)).toBeNull();
  });

  it("lets a linked user cancel out of the outdated-daemon notice back to Disconnect", async () => {
    setup(async () => ({
      ...connected,
      pairing_supported: false,
    }));

    fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
    expect(
      await screen.findByText(
        /LingerX Computer on this Computer is out of date/,
      ),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await screen.findByRole("button", { name: "Disconnect" }),
    ).toBeVisible();
  });

  it("offers no actions when the Computer cannot reuse Chrome", async () => {
    setup(async () => ({ ...isolatedPairingReady, state: "unsupported" }));

    expect(
      await screen.findByText(
        "This Computer can't use your browser. Agents use a separate browser without your sign-ins.",
      ),
    ).toBeVisible();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Connect Chrome" }),
      ).toBeNull(),
    );
  });

  it("shows a concise file-access hint for Linger connections without file URL access", async () => {
    setup(async () => ({
      ...connected,
      extension: "linger",
      file_access_allowed: false,
    }));

    expect(await screen.findByText(/Allow access to file URLs/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
  });

  it("prompts to install, polls every 2s after clicking Install, and stops polling once installed", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    let installed = false;
    let statusGets = 0;
    const pairingPending: TeamHubBrowserConnectionStatus = {
      ...isolatedPairingReady,
      pairing: {
        code: "4821",
        expires_at: "2026-10-22T10:05:00.000Z",
        request_id: "pair-after-install",
        state: "pending",
      },
    };
    const { route } = setup(async (method, _body, suffix) => {
      if (suffix === "/pairing" && method === "POST") return pairingPending;
      statusGets += 1;
      return {
        ...isolatedPairingReady,
        extension_installed: installed,
      };
    });

    try {
      await vi.waitFor(() => {
        expect(
          screen.getByText("Install LingerX Extension first"),
        ).toBeVisible();
      });
      expect(statusGets).toBe(1);
      expect(
        screen.queryByRole("button", { name: "Connect Chrome" }),
      ).toBeNull();
      expect(
        screen.queryByRole("link", { name: /Install Linger Chrome Extension/ }),
      ).toBeNull();
      expect(screen.queryByText(/Linger Browser Bridge/i)).toBeNull();
      expect(screen.queryByText(/Playwright/i)).toBeNull();

      // Does not poll before the user clicks Install.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(statusGets).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: "Install" }));
      expect(openSpy).toHaveBeenCalledWith(
        "https://chromewebstore.google.com/detail/linger/iimfdanpgnpccnaobfpiiofkegjeckjh",
        "_blank",
        "noopener,noreferrer",
      );
      expect(route).not.toHaveBeenCalledWith(
        "POST",
        expect.anything(),
        "/pairing",
      );
      expect(screen.queryByText("Confirmation code")).toBeNull();

      // Polls every 2s while awaiting install and transitions once installed.
      installed = true;
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Connect Chrome" }),
        ).toBeVisible();
      });
      expect(statusGets).toBe(2);

      // Polling stops once extension_installed becomes true.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(statusGets).toBe(2);

      fireEvent.click(screen.getByRole("button", { name: "Connect Chrome" }));
      await vi.waitFor(() => {
        expect(screen.getByText("4821")).toBeVisible();
      });
      expect(route).toHaveBeenCalledWith("POST", {}, "/pairing");
    } finally {
      openSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refreshes extension_installed on window focus without clicking Install and ignores focus once installed", async () => {
    let installed = false;
    let statusGets = 0;
    setup(async () => {
      statusGets += 1;
      return {
        ...isolatedPairingReady,
        extension_installed: installed,
      };
    });

    expect(
      await screen.findByText("Install LingerX Extension first"),
    ).toBeVisible();
    expect(statusGets).toBe(1);

    installed = true;
    window.dispatchEvent(new Event("focus"));

    expect(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();
    expect(statusGets).toBe(2);

    // No extra refetch on window focus once the extension is installed.
    window.dispatchEvent(new Event("focus"));
    await sleep(0);
    expect(statusGets).toBe(2);
  });

  it("shows error feedback when refreshing browser status fails over cached data", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      browserConnectionQueryKey(tenantId, mac.computer_id),
      isolatedPairingReady,
    );
    setup(
      async () => {
        throw new TeamHubError({
          code: "BROWSER_CONNECTION_TIMEOUT",
          message: "timed out",
          status: 504,
        });
      },
      [mac],
      { queryClient },
    );

    expect(
      await screen.findByText(
        "Connection timed out. Make sure Chrome is open and the extension is enabled, then try again.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connect Chrome" })).toBeNull();
  });

  it("refetches extension_installed on mount even when a fresh false entry is cached", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(
      browserConnectionQueryKey(tenantId, mac.computer_id),
      {
        ...isolatedPairingReady,
        extension_installed: false,
      },
    );
    const { route } = setup(async () => isolatedPairingReady, [mac], {
      queryClient,
    });

    expect(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();
    expect(route).toHaveBeenCalledWith("GET", undefined, "");
  });

  it("hides footer actions when refreshing the Computers inventory fails while cached data exists", async () => {
    let failInventory = false;
    const { queryClient } = setup(async () => isolatedPairingReady, [mac], {
      listTenantLocalComputers: async () => {
        if (failInventory) {
          throw new Error("inventory failed");
        }
        return { items: [mac] };
      },
    });

    expect(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    ).toBeVisible();

    failInventory = true;
    await queryClient.refetchQueries({
      queryKey: ["teamhub", tenantId, "local-computers"],
    });

    expect(
      await screen.findByText("Can't load your Computers right now."),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connect Chrome" })).toBeNull();
  });

  it("keeps Disconnect visible when a replacement pairing failed on an active connection", async () => {
    setup(async () => ({
      ...connected,
      pairing: {
        error_code: "BROWSER_CONNECTION_TIMEOUT",
        message: "Chrome did not answer in time.",
        request_id: "pair-replace-1",
        state: "failed",
      },
    }));

    expect(
      await screen.findByRole("button", { name: "Disconnect" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
  });

  it("shows extension rejection copy when pairing fails with BROWSER_TOKEN_REJECTED", async () => {
    setup(async () => ({
      ...isolatedPairingReady,
      pairing: {
        error_code: "BROWSER_TOKEN_REJECTED",
        request_id: "pair-rejected",
        state: "failed",
      },
    }));

    expect(
      await screen.findByText(
        "The Chrome extension rejected this connection. Try connecting Chrome again.",
      ),
    ).toBeVisible();
  });

  it("synchronously locks same-frame double-clicks on Connect Chrome and unlocks on settle", async () => {
    let pairingCalls = 0;
    let rejectPairing!: (err: unknown) => void;
    setup(async (method, _body, suffix) => {
      if (method === "POST" && suffix === "/pairing") {
        pairingCalls += 1;
        if (pairingCalls === 1) {
          return new Promise<TeamHubBrowserConnectionStatus>(
            (_resolve, reject) => {
              rejectPairing = reject;
            },
          );
        }
        return {
          ...isolatedPairingReady,
          pairing: {
            code: "4829",
            request_id: "pair-2",
            state: "pending",
          },
        };
      }
      return isolatedPairingReady;
    });

    const connectBtn = await screen.findByRole("button", {
      name: "Connect Chrome",
    });
    fireEvent.click(connectBtn);
    fireEvent.click(connectBtn);
    await waitFor(() => expect(pairingCalls).toBe(1));

    await act(async () => {
      rejectPairing(
        new TeamHubError({
          code: "BROWSER_CONNECTION_FAILED",
          message: "failed",
          status: 502,
        }),
      );
      await Promise.resolve();
    });
    expect(
      await screen.findByText(
        "This Computer couldn't connect to your browser. Try again later.",
      ),
    ).toBeVisible();

    // Unlocks cleanly so the user can retry after failure.
    fireEvent.click(screen.getByRole("button", { name: "Connect Chrome" }));
    expect(await screen.findByText("4829")).toBeVisible();
    expect(pairingCalls).toBe(2);
  });
});
