import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { relayNodesQueryKey } from "./phone-queries";
import { AwayFromWifiSection } from "./relay-nodes-section";
import {
  parseManualVirtualNetHostsInput,
  validateManualVirtualNetHost,
} from "./virtual-lan-manual-hosts";

function renderRelays(
  airGapped: boolean,
  extraData?: Record<string, unknown>,
  patchHandler?: (
    body: unknown,
  ) => Promise<{ data?: unknown; error?: unknown }>,
) {
  const runtime = createTestTeamHubRuntime();
  let currentData: Record<string, unknown> = {
    enabled: true,
    links_off: false,
    items: [
      { enabled: true, connected: false },
      { enabled: true, connected: true },
      { enabled: false, connected: true },
    ],
    ...extraData,
  };
  if (patchHandler) {
    vi.spyOn(runtime.client.api, "GET").mockImplementation((async () => ({
      data: currentData,
      response: new Response(null, { status: 200 }),
    })) as typeof runtime.client.api.GET);
    vi.spyOn(runtime.client.api, "PATCH").mockImplementation((async (
      _url: unknown,
      init?: { body?: unknown },
    ) => {
      const res = await patchHandler(init?.body);
      if (res.data && typeof res.data === "object") {
        currentData = res.data as Record<string, unknown>;
      }
      return {
        ...res,
        response: new Response(null, { status: 200 }),
      };
    }) as typeof runtime.client.api.PATCH);
  }
  const client = new QueryClient();
  const update = (connected: boolean) => {
    currentData = {
      enabled: true,
      links_off: false,
      items: [
        { enabled: true, connected: false },
        { enabled: true, connected },
        { enabled: false, connected: true },
      ],
      ...extraData,
    };
    client.setQueryData(relayNodesQueryKey(), currentData);
  };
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

it("displays discovered virtual LAN addresses, validates manual entries with accessible alerts, and saves via PATCH /v0/mobile/relays", async () => {
  const submittedBodies: unknown[] = [];
  renderRelays(
    false,
    {
      tailscale_addresses: ["100.88.1.2:39081"],
      vpn_addresses: ["10.126.126.2:39081", "10.200.0.2:39081"],
      manual_virtual_net_hosts: [],
    },
    async (body) => {
      submittedBodies.push(body);
      const hosts =
        (body as { manual_virtual_net_hosts?: string[] })
          ?.manual_virtual_net_hosts ?? [];
      return {
        data: {
          enabled: true,
          links_off: false,
          items: [{ enabled: true, connected: true }],
          tailscale_addresses: ["100.88.1.2:39081"],
          vpn_addresses: [
            ...hosts.map((host) => `${host}:39081`),
            "10.126.126.2:39081",
          ],
          manual_virtual_net_hosts: hosts,
        },
      };
    },
  );

  expect(screen.getByTestId("phones-virtual-lan-row")).toBeVisible();
  expect(screen.getByText("10.126.126.2:39081")).toBeVisible();
  expect(screen.getByText("10.200.0.2:39081")).toBeVisible();

  const input = screen.getByLabelText("Manual virtual LAN addresses");
  const saveButton = screen.getByRole("button", { name: "Save addresses" });

  // Invalid port syntax triggers accessible alert and aria-invalid without calling server.
  fireEvent.change(input, { target: { value: "10.126.126.9:39081" } });
  fireEvent.click(saveButton);
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /Invalid address/i,
  );
  expect(submittedBodies).toHaveLength(0);

  // Valid comma + Chinese-comma + space list saves cleanly.
  fireEvent.change(input, {
    target: { value: "10.126.126.9\uff0cstudio.easytier.local, 10.200.0.8" },
  });
  fireEvent.click(saveButton);

  await waitFor(() => {
    expect(submittedBodies).toEqual([
      {
        manual_virtual_net_hosts: [
          "10.126.126.9",
          "studio.easytier.local",
          "10.200.0.8",
        ],
      },
    ]);
  });
  expect(await screen.findByTestId("phones-virtual-lan-saved")).toBeVisible();
});

it("maps 403 RELAY_PRIVATE_FROM_PHONE cleanly when a remote phone attempts to edit manual virtual LAN hosts", async () => {
  renderRelays(
    false,
    {
      tailscale_addresses: [],
      vpn_addresses: [],
      manual_virtual_net_hosts: [],
    },
    async () => {
      throw new TeamHubError({
        status: 403,
        code: "RELAY_PRIVATE_FROM_PHONE",
        message:
          "Manual virtual LAN hosts can only be configured from the host computer.",
      });
    },
  );

  const input = screen.getByLabelText("Manual virtual LAN addresses");
  fireEvent.change(input, { target: { value: "10.126.126.9" } });
  fireEvent.click(screen.getByRole("button", { name: "Save addresses" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Manual virtual LAN addresses can only be changed on this computer.",
  );
});

it("matches every shared manual virtual LAN host golden vector identically to TeamHub Go and Desktop TS", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.resolve(
    testDir,
    "../../../../../contracts/fixtures/direct-addrs-virtual-lan-vectors.json",
  );
  const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    readonly manual_host_cases: readonly {
      readonly name: string;
      readonly raw_input?: string;
      readonly expected_valid?: boolean;
      readonly expected_parsed?: readonly string[];
      readonly invalid_inputs?: readonly string[];
      readonly invalid_single_hosts?: readonly string[];
    }[];
  };

  expect(fixtures.manual_host_cases.length).toBeGreaterThan(0);
  for (const tc of fixtures.manual_host_cases) {
    if (tc.expected_valid) {
      const parsed = parseManualVirtualNetHostsInput(tc.raw_input ?? "");
      expect(parsed.ok, tc.name).toBe(true);
      if (parsed.ok) {
        expect(parsed.hosts, tc.name).toEqual(tc.expected_parsed);
      }
    }
    for (const bad of tc.invalid_inputs ?? []) {
      expect(
        parseManualVirtualNetHostsInput(bad).ok,
        `${tc.name}: ${bad}`,
      ).toBe(false);
    }
    for (const badSingle of tc.invalid_single_hosts ?? []) {
      expect(
        validateManualVirtualNetHost(badSingle),
        `${tc.name} single: ${JSON.stringify(badSingle)}`,
      ).toBeNull();
    }
  }
});
