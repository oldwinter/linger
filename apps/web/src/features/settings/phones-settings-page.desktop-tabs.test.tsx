import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import type { DesktopPlatform } from "@/app/desktop-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { PhonesSettingsPage } from "./phones-settings-page";

const local = "Local Companion";
const remote = "Remote Relay (Away from Wi-Fi)";

function renderDesktopPhones(
  platform: DesktopPlatform | undefined,
  options: { relayItems?: unknown[]; companionDevices?: unknown[] } = {},
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/me/phones", () => ({
    items: options.relayItems ?? [],
  }));
  runtime.server.on("GET", "/v0/mobile/relays", () => ({
    enabled: false,
    items: [],
    links_off: false,
  }));
  const run = vi.fn();
  defineGlobalProperty(window, "lingerDesktop", {
    value: {
      platform,
      mobileCompanion: {
        getState: async () => ({
          running: false,
          hostName: "Demo Mac",
          addresses: { lan: [], tailscale: [] },
          config: {
            enabled: false,
            port: 48210,
            tls: true,
            advertiseMdns: false,
          },
          devices: options.companionDevices ?? [],
        }),
        onState: () => () => undefined,
        run,
      },
    },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <PhonesSettingsPage />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, run };
}

it("keeps one current Phones button across focus and repeated activation on macOS Desktop", async () => {
  const { runtime, run } = renderDesktopPhones("darwin");
  const group = within(screen.getByRole("group", { name: "Phones" }));
  const companion = group.getByRole("button", { name: local, current: "page" });
  const relay = group.getByRole("button", { name: remote, current: false });
  expect(screen.queryByRole("tab")).toBeNull();
  for (const button of [companion, relay]) {
    expect(button).not.toHaveAttribute("aria-selected");
    expect(button).not.toHaveAttribute("aria-pressed");
  }

  for (const [next, previous, content] of [
    [relay, companion, "No phones yet."],
    [companion, relay, "Demo Mac"],
  ] as const) {
    next.focus();
    expect(previous).toHaveAttribute("aria-current", "page");
    fireEvent.click(next);
    const view = await screen.findByText(content);
    fireEvent.click(next);
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute("aria-current", "page");
    expect(previous).not.toHaveAttribute("aria-current");
    expect(view).toBeVisible();
  }
  expect(run).not.toHaveBeenCalled();
  expect(runtime.server.requests.every(({ method }) => method === "GET")).toBe(
    true,
  );
});

it.each(["linux", "win32", undefined] as const)(
  "retains the Phones tab list on Desktop with platform %s",
  async (platform) => {
    renderDesktopPhones(platform);
    const tabs = within(screen.getByRole("tablist", { name: "Phones" }));
    const companion = tabs.getByRole("tab", { name: local, selected: true });
    const relay = tabs.getByRole("tab", { name: remote, selected: false });
    fireEvent.click(relay);
    expect(await screen.findByText("No phones yet.")).toBeVisible();
    expect(relay).toHaveAttribute("aria-selected", "true");
    expect(companion).toHaveAttribute("aria-selected", "false");
    expect(relay).not.toHaveAttribute("aria-current");
  },
);

it("shows channel counts and links an empty local companion state to relay devices", async () => {
  const { run } = renderDesktopPhones("darwin", {
    relayItems: [{ id: "relay-1" }, { id: "relay-2" }],
  });
  const group = within(await screen.findByRole("group", { name: "Phones" }));
  const relayCount = await screen.findByTestId("desktop-tab-count-relay");
  expect(relayCount).toHaveTextContent("2");
  expect(relayCount).toHaveAttribute("data-tab-count", "relay");
  expect(
    await screen.findByText("2 device(s) are paired through Remote Relay."),
  ).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "View Remote Relay →" }));
  const relay = group.getByRole("button", {
    name: /Remote Relay \(Away from Wi-Fi\)/u,
  });
  expect(relay).toHaveAttribute("aria-current", "page");
  expect(run).not.toHaveBeenCalled();
});
