import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ComputerBrowserConnection } from "./computer-browser-connection";

const BROWSER_CONNECTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/browser-connection";

function renderConnection(
  runtime: ReturnType<typeof createTestTeamHubRuntime>,
  variant: "chip" | "row",
  online = true,
) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <ComputerBrowserConnection
          computerId="computer-mac"
          online={online}
          tenantId="tenant-northstar"
          variant={variant}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("ComputerBrowserConnection", () => {
  it("does not flash or render the Connect Chrome chip when browser-connection is pending or returns 409 unsupported", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveStatus: ((response: Response) => void) | undefined;
    runtime.server.on(
      "GET",
      BROWSER_CONNECTION_PATH,
      () =>
        new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        }),
    );

    renderConnection(runtime, "chip");

    await waitFor(() => expect(resolveStatus).toBeDefined());
    expect(
      screen.queryByRole("button", { name: /Connect Chrome/i }),
    ).not.toBeInTheDocument();

    await act(async () => {
      resolveStatus!(
        teamHubErrorResponse(
          409,
          "BROWSER_CONNECTION_UNSUPPORTED",
          "Upgrade the Local Computer before connecting your browser",
        ),
      );
    });

    await waitFor(() =>
      expect(
        runtime.server.requestsTo("GET", BROWSER_CONNECTION_PATH),
      ).toHaveLength(1),
    );
    expect(
      screen.queryByRole("button", { name: /Connect Chrome/i }),
    ).not.toBeInTheDocument();
  });

  it("shows upgrade guidance without a Connect button on the row when 409 unsupported is returned", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", BROWSER_CONNECTION_PATH, () =>
      teamHubErrorResponse(
        409,
        "BROWSER_CONNECTION_UNSUPPORTED",
        "Upgrade the Local Computer before connecting your browser",
      ),
    );

    renderConnection(runtime, "row");

    expect(
      await screen.findByText(
        /LingerX Computer on this Computer is out of date/,
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Connect" }),
    ).not.toBeInTheDocument();
  });

  it("renders Connect Chrome chip once supported capability is confirmed", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", BROWSER_CONNECTION_PATH, () => ({
      state: "not_connected",
    }));

    renderConnection(runtime, "chip");

    expect(
      await screen.findByRole("button", { name: /Connect Chrome/i }),
    ).toBeVisible();
  });
});
