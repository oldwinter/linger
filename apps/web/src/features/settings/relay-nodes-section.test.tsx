import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { relayNodesQueryKey } from "./phone-queries";
import { AwayFromWifiSection } from "./relay-nodes-section";

function renderRelays(airGapped: boolean) {
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient();
  const update = (connected: boolean) =>
    client.setQueryData(relayNodesQueryKey(), {
      enabled: true,
      links_off: false,
      items: [
        { enabled: true, connected: false },
        { enabled: true, connected },
        { enabled: false, connected: true },
      ],
    });
  update(true);
  render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider initialState={{ enabled: airGapped }}>
          <AwayFromWifiSection />
        </AirgapProvider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return update;
}

it("shows recovery guidance only while no enabled Relay is connected", async () => {
  const update = renderRelays(false);
  expect(screen.getByText("Connected")).toBeVisible();
  update(false);
  expect(
    await screen.findByText(/Not connected.*network and DNS/),
  ).toBeVisible();
  expect(screen.getByRole("switch", { name: "Use Relay" })).toBeChecked();
  update(true);
  expect(await screen.findByText("Connected")).toBeVisible();
  expect(screen.queryByText(/Not connected/)).toBeNull();
});

it("shows an air gap pause even when the last Relay response was connected", () => {
  renderRelays(true);
  expect(screen.getByText("Paused by Air-Gapped Mode")).toBeVisible();
  expect(screen.queryByText("Connected")).toBeNull();
  expect(screen.getByRole("switch", { name: "Use Relay" })).toBeChecked();
});
