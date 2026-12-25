import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BrowserConnectionDecision } from "@/features/rooms/cards/decision-browser-connection-view";
import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import { fetchDouble } from "@/features/teamhub/teamhub-client-test-support";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ComputerBrowserConnection } from "../computer-browser-connection";

const waiting: TeamHubBrowserConnectionStatus = {
  mode: "isolated",
  state: "not_connected",
  platform: "darwin",
  extension_installed: false,
  pairing_supported: true,
};
const connected: TeamHubBrowserConnectionStatus = {
  ...waiting,
  mode: "user_chrome",
  state: "connected",
  extension: "linger",
  extension_installed: true,
};
const switchName = "Use the built-in isolated browser";

function setup(
  initial = waiting,
  result: TeamHubBrowserConnectionStatus | "error" = {
    ...waiting,
    state: "isolated",
  },
  card = false,
) {
  let status = initial;
  const requests: string[] = [];
  const onDecision = vi.fn().mockResolvedValue(undefined);
  const runtime = createTestTeamHubRuntime();
  const api = createTeamHubApi({
    baseUrl: new URL("https://teamhub.test/"),
    fetchRequest: fetchDouble((url, init) => {
      if (init.method === "DELETE") {
        requests.push(url);
        if (result === "error")
          return Response.json(
            {
              error: {
                code: "BROWSER_CONNECTION_FAILED",
                message: "Could not save preference",
              },
            },
            { status: 502 },
          );
        status = result;
      }
      return Response.json(status);
    }),
    onAuthenticationRequired: vi.fn(),
  });
  const client = {
    ...runtime.client,
    api,
    listTenantLocalComputers: vi.fn().mockResolvedValue({
      items: [
        { computer_id: "mac", display_name: "Studio Mac", status: "online" },
      ],
    }),
  };
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={{ ...runtime, client }}>
        {card ? (
          <BrowserConnectionDecision
            card={{
              card_type: "personal_notice",
              intent: "decision_requested",
              version: 1,
              decision_id: "browser",
              kind: "browser_connection",
              status: "pending",
              title: "Connect Chrome",
              browser_connection: { computer_id: "mac" },
              decision_owner: {
                id: "owner",
                display_name: "Owner",
                kind: "human",
              },
              requester: {
                id: "agent",
                display_name: "Assistant",
                kind: "agent",
              },
            }}
            currentActorId="owner"
            messageId="request"
            onDecision={onDecision}
            tenantId="tenant"
          />
        ) : (
          <ComputerBrowserConnection
            tenantId="tenant"
            computerId="mac"
            online
          />
        )}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { requests, onDecision };
}

describe("Browser extension guide", () => {
  it("waits for a user action, explains both steps, then switches only the selected computer", async () => {
    const { requests } = setup();
    const open = await screen.findByRole("button", { name: "Connect" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/site permissions/)).toBeNull();
    fireEvent.click(open);
    const steps = await screen.findByRole("list", {
      name: "Connect Chrome in two steps",
    });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(2);
    expect(
      screen.getByText(/sign-ins, cookies and site permissions/),
    ).toBeVisible();
    expect(requests).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: switchName }));
    expect(
      await screen.findByText("Using the built-in isolated browser"),
    ).toBeVisible();
    expect(screen.getByText(/does not group tabs/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Assistant tabs stay together")).toBeNull();
    expect(requests).toEqual([
      "https://teamhub.test/v0/tenants/tenant/local-computers/mac/browser-connection?mode=isolated",
    ]);
  });
  it.each([waiting, connected] as const)(
    "uses the returned $state state if switching did not take effect",
    async (result) => {
      const { requests } = setup(connected, result);
      fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
      expect(
        await screen.findByText("Assistant tabs stay together"),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: switchName }));
      await waitFor(() => expect(requests).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: switchName })).toBeEnabled(),
      );
      expect(
        screen.queryByText("Using the built-in isolated browser"),
      ).toBeNull();
      expect(
        screen.getByText(
          result.state === "connected"
            ? /Assistant tabs stay together/
            : /Chrome is not connected/,
        ),
      ).toBeVisible();
    },
  );
  it("reports a failed switch and allows another attempt", async () => {
    setup(connected, "error");
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    fireEvent.click(await screen.findByRole("button", { name: switchName }));
    expect(
      await screen.findByText(/couldn't connect to your browser/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: switchName })).toBeEnabled();
    expect(
      screen.queryByText("Using the built-in isolated browser"),
    ).toBeNull();
  });
  it("does not imply grouping for a Chrome connection with no Linger extension", async () => {
    setup({ ...connected, extension: undefined });
    fireEvent.click(await screen.findByRole("button", { name: "Manage" }));
    expect(
      await screen.findByText(/does not group assistant tabs/),
    ).toBeVisible();
    expect(screen.queryByText("Assistant tabs stay together")).toBeNull();
  });
  it("resolves a browser request through its owner decision, without disconnecting Chrome", async () => {
    const { onDecision, requests } = setup(waiting, undefined, true);
    fireEvent.click(
      await screen.findByRole("button", { name: "Connect Chrome" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: switchName }));
    await waitFor(() =>
      expect(onDecision).toHaveBeenCalledWith({
        decision: "skipped",
        expectedVersion: 1,
        messageId: "request",
        requestId: "browser",
      }),
    );
    expect(requests).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
