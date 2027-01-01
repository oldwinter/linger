import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  browserRecords,
  observeBrowser,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhTunnel from "@/i18n/locales/lingerx/intranet-tunnel.zh-CN.json";
import { useT } from "@/i18n/use-translation";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { activityWindow, byteLabel, requests } from "./network-activity";
import NetworkActivityPanel from "./network-activity-panel";
import { label } from "./network-activity-shared";

const base: ActivityEvent = {
  id: "one",
  at: 10_000,
  source: "model",
  target: "127.0.0.1",
  kind: "prompt",
  state: "complete",
  boundary: "local",
  sent: 120,
  received: 64,
  estimated: false,
  room: "room",
  turn: "turn",
};
const background: ActivityEvent = {
  ...base,
  id: "two",
  source: "update",
  boundary: "internet",
  room: undefined,
  turn: undefined,
  sent: 428,
};
afterEach(() => {
  cleanup();
  browserRecords(true);
});
it("keeps background bytes in global totals while filtering by room and turn", () => {
  const events = [
    base,
    background,
    { ...base, room: "another", id: "three" },
    { ...base, turn: "earlier", id: "four" },
  ];
  const scope = { room: "room", turn: "turn" };
  const result = activityWindow(events, 10_010, scope, true, false);
  expect(result.global.up).toBe(428);
  expect(result.rate.up).toBe(0);
  expect(result.filtered).toEqual([base]);
  expect(activityWindow(events, 10_010, scope, true, true).filtered).toEqual(
    [],
  );
  expect(activityWindow(events, 9_000, scope, false, false).all).toEqual([]);
  expect(byteLabel(0)).not.toContain("0 B");
});
it("groups stream fragments by request, keeping retries and uncertain hops separate", () => {
  const rows = requests([
    base,
    { ...base, sent: 0, received: 100 },
    { ...background, boundary: "unknown" },
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0]?.received).toBe(164);
  expect(activityWindow(rows, 10_200, {}, false, true).global.up).toBe(0);
});
it("never retains a request URL or search term and excludes observation requests", async () => {
  const fetchRequest = vi.fn(async () =>
    Response.json({ events: [], pending: [], confirm: false }),
  );
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest,
  });
  await client.api.GET("/v0/local/network-activity");
  expect(browserRecords()).toEqual([]);
  const record = observeBrowser(
    new URL("https://private.example/file?key=secret"),
    "attachment",
  );
  record("sent", 17);
  expect(JSON.stringify(browserRecords())).not.toMatch(/private|file|secret/);
  browserRecords(true);
  record("complete");
  expect(browserRecords()).toEqual([]);
});
it("pauses and seeks without reissuing any observed request", async () => {
  const at = Date.now();
  const fetchRequest = vi.fn(async () =>
    Response.json({
      events: [
        { ...base, at },
        { ...background, at },
      ],
      pending: [],
      confirm: false,
    }),
  );
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest,
  });
  const cache = new QueryClient();
  const tree = (
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <NetworkActivityPanel tenantId="t" client={client} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(tree);
  await waitFor(() =>
    expect(screen.getAllByText(/428 B/).length).toBeGreaterThan(0),
  );
  rerender(tree);
  fireEvent.click(screen.getByRole("button", { name: "Pause view" }));
  fireEvent.change(screen.getByRole("slider"), { target: { value: "-30" } });
  expect(screen.queryByText(/428 B/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to live" }));
  expect(screen.getAllByText(/428 B/).length).toBeGreaterThan(0);
  for (const call of fetchRequest.mock.calls as unknown as [Request][]) {
    expect(call[0].method).toBe("GET");
    expect(new URL(call[0].url).pathname).toBe("/v0/local/network-activity");
  }
});
it("marks an interruption, keeps recent bytes and drops them after a session rejection", async () => {
  const fetchRequest = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        events: [{ ...background, at: Date.now() }],
        pending: [],
        confirm: false,
      }),
    )
    .mockRejectedValueOnce(new TypeError())
    .mockImplementation(async () =>
      Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }),
    );
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest,
  });
  const cache = new QueryClient();
  render(
    <QueryClientProvider client={cache}>
      <MemoryRouter>
        <NetworkActivityPanel tenantId="t" client={client} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getAllByText(/428 B/).length).toBeGreaterThan(0),
  );
  await cache.invalidateQueries();
  await screen.findByText(/Collection interrupted/);
  expect(screen.getAllByText(/428 B/).length).toBeGreaterThan(0);
  await cache.invalidateQueries();
  await waitFor(() => expect(screen.queryByText(/428 B/)).toBeNull());
});
it("does not send observation or clear requests to a remote TeamHub", async () => {
  const fetchRequest = vi.fn<typeof fetch>();
  const client = createHttpTeamHubClient({
    baseUrl: "https://remote.example",
    fetchRequest,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <NetworkActivityPanel tenantId="t" client={client} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText(/This browser only/);
  fireEvent.click(screen.getByRole("button", { name: "Clear records" }));
  expect(fetchRequest).not.toHaveBeenCalled();
});

function showPanel(events: ActivityEvent[]) {
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest: async () =>
      Response.json({ events, pending: [], confirm: false }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter
        initialEntries={[
          { pathname: "/", state: { room: "room", turn: "turn" } },
        ]}
      >
        <NetworkActivityPanel tenantId="t" client={client} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.findByRole("region", { name: "Observed data flows" });
}

it("separates activities, turns and peers, folds the long tail and clears a selected path on scope change", async () => {
  const at = Date.now();
  const graph = await showPanel([
    ...Array.from({ length: 30 }, (_, i) => ({
      ...background,
      at,
      source: "sync",
      id: "sync-" + String(i),
      target: "localhost",
      boundary: "local",
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      ...background,
      at,
      id: "peer-" + String(i),
      target: "192.168.1." + String(i),
      boundary: "lan",
      source: "media",
    })),
    { ...background, at },
    { ...base, at, id: "previous", turn: "earlier" },
    { ...base, at },
    { ...base, at, source: "search", id: "query" },
  ]);
  const flows = within(graph);
  expect(
    flows.getByRole("button", { name: /Check for updates.*Background/ }),
  ).toBeTruthy();
  const search = flows.getByRole("button", {
    name: /Built-in web search.*This turn/,
  });
  fireEvent.click(search);
  expect(search.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Request details · 1")).toBeTruthy();
  fireEvent.click(flows.getByRole("button", { name: /More paths/ }));
  expect(
    flows.getAllByRole("button", { name: /Model inference/ }),
  ).toHaveLength(2);
  expect(flows.getByText(/30 requests/)).toBeTruthy();
  expect(
    flows.getAllByRole("button", { name: /Media processing/ }),
  ).toHaveLength(5);
  fireEvent.click(screen.getByRole("button", { name: "This turn" }));
  expect(flows.getAllByRole("button")).toHaveLength(2);
  expect(flows.queryByText("Internet")).toBeNull();
  expect(flows.queryByText("No observed bytes")).toBeNull();
  expect(screen.getByText("Request details · 2")).toBeTruthy();
  expect(screen.getByText("↑ 2.5 KiB")).toBeTruthy();
  expect(graph.querySelector("[aria-pressed=true]")).toBeNull();
  expect(graph.querySelector("[data-crossing=true]")).toBeNull();
});

it("stops a proxy inside the device and counts confirmed crossings even when content is unknown", async () => {
  const at = Date.now();
  const graph = await showPanel([
    { ...base, at, boundary: "proxy" },
    { ...background, at, kind: "unknown", target: "203.0.113.7" },
    { ...background, at, id: "other", boundary: "unknown" },
    {
      ...base,
      at,
      id: "rejected",
      source: "search",
      state: "blocked",
      boundary: "blocked",
      sent: 0,
      received: 0,
    },
  ]);
  const flows = within(graph);
  expect(flows.getByText("Next hop unknown")).toBeTruthy();
  expect(flows.getByText("Content unknown")).toBeTruthy();
  expect(graph.querySelectorAll("[data-crossing=true]")).toHaveLength(1);
  expect(
    graph.querySelector("[data-boundary=unknown] .network-pulse"),
  ).toBeNull();
  expect(
    graph.querySelector("[data-boundary=proxy] [data-crossing=false]"),
  ).toBeTruthy();
  expect(screen.getByText("↑ 428 B/s")).toBeTruthy();
  expect(screen.getByText("↓ 64 B/s")).toBeTruthy();
  expect(flows.queryByText(/1 requests/)).toBeNull();
  fireEvent.click(flows.getByText("Stopped before sending · 0 B"));
  expect(screen.getByText("Request details · 1")).toBeTruthy();
  expect(screen.getAllByText("Stopped before sending · 0 B")).toHaveLength(3);
  expect(
    graph.querySelector("[data-boundary=blocked] [data-direction]"),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Off device & unknown" }),
  );
  expect(flows.queryByText("Blocked")).toBeNull();
  expect(flows.getAllByRole("button")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "This turn" }));
  expect(flows.getAllByRole("button")).toHaveLength(1);
  expect(screen.getByText("↑ 428 B")).toBeTruthy();
  expect(screen.queryByText(/B\/s/)).toBeNull();
});

it("uses only the displayed second for direction and never animates while paused", async () => {
  const at = Date.now() - 50;
  const graph = await showPanel([
    { ...base, at: at - 1500, received: 0 },
    { ...base, at, sent: 0 },
  ]);
  expect(graph.querySelector("[data-direction=up]")).toBeNull();
  expect(
    graph.querySelector("[data-direction=down] .network-pulse"),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Pause view" }));
  expect(graph.querySelector(".network-pulse")).toBeNull();
  fireEvent.change(screen.getByRole("slider"), { target: { value: "-1" } });
  expect(graph.querySelector("[data-direction=up]")).toBeTruthy();
  expect(graph.querySelector("[data-direction=down]")).toBeNull();
  expect(graph.querySelector(".network-pulse")).toBeNull();
});

it("keeps approval and destructive controls out of voice automation", async () => {
  const client = createHttpTeamHubClient({
    baseUrl: "http://127.0.0.1",
    fetchRequest: async () =>
      Response.json({
        events: [],
        pending: [{ ...base, source: "search", kind: "query" }],
        confirm: true,
      }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <NetworkActivityPanel tenantId="t" client={client} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Allow once" });
  for (const name of ["Allow once", "Stay on device", "Clear records"]) {
    expect(
      screen.getByRole("button", { name }).getAttribute("data-voice-risk"),
    ).toBe("never");
  }
  expect(
    screen
      .getByRole("checkbox", { name: /Ask before each/ })
      .getAttribute("data-voice-risk"),
  ).toBe("never");
});

it("labels Companion E2EE Relay and Public Garden outbound flows transparently", async () => {
  const at = Date.now();
  const graph = await showPanel([
    {
      ...background,
      at,
      id: "relay-1",
      source: "relay",
      kind: "control",
      boundary: "internet",
      target: "203.0.113.10",
      sent: 512,
      received: 1024,
    },
    {
      ...background,
      at,
      id: "garden-1",
      source: "garden",
      kind: "publish",
      boundary: "internet",
      target: "203.0.113.20",
      sent: 2048,
      received: 256,
    },
  ]);
  const flows = within(graph);
  expect(flows.getByRole("button", { name: /E2EE Relay/ })).toBeTruthy();
  expect(flows.getByRole("button", { name: /Public Garden/ })).toBeTruthy();
});

it("keeps idle arrows for evidenced directions and links a focused path to individual observations", async () => {
  const at = Date.now() - 7000;
  const graph = await showPanel([
    { ...base, at, received: 0 },
    { ...background, at, sent: 0 },
  ]);
  const model = within(graph).getByRole("button", { name: /Model inference/ });
  const update = within(graph).getByRole("button", {
    name: /Check for updates/,
  });
  expect(graph.querySelector(".network-pulse")).toBeNull();
  expect(model.querySelector("[data-arrow=up]")).toBeTruthy();
  expect(model.querySelector("[data-arrow=down]")).toBeNull();
  expect(update.querySelector("[data-arrow=up]")).toBeNull();
  expect(update.querySelector("[data-arrow=down]")).toBeTruthy();
  expect(update.dataset.raised).toBe("true");
  fireEvent.focus(model);
  const detail = document.querySelector("details[data-highlighted=true]")!;
  expect(detail.textContent).toContain("Model inference");
  fireEvent.blur(model);
  fireEvent.pointerEnter(detail);
  expect(model.dataset.highlighted).toBe("true");
  fireEvent.pointerLeave(detail);
  expect(model.dataset.highlighted).toBe("false");
  fireEvent.click(model);
  const open = document.querySelector("details[open]")!;
  expect(open.textContent).toContain("Prompt");
  expect(open.textContent).toContain("Application read or write");
  expect(open.textContent).toContain("120 B");
});

it("keeps sent bytes on failure, counts LAN and Internet, and stops a pre-dial refusal on device", async () => {
  const at = Date.now() - 2000;
  const lan = {
    ...base,
    at,
    boundary: "lan",
    target: "192.168.0.2",
    state: "sent",
    received: 0,
  };
  const graph = await showPanel([
    lan,
    { ...lan, at: at + 100, state: "failed", sent: 0 },
    { ...background, at, sent: 32 },
    {
      ...base,
      id: "refused",
      source: "search",
      at,
      boundary: "internet",
      sent: 0,
      received: 0,
      state: "blocked",
    },
  ]);
  expect(screen.getByText("↑ 152 B")).toBeTruthy();
  expect(graph.querySelectorAll("[data-crossing=true]")).toHaveLength(2);
  expect(
    graph.querySelector("[data-boundary=blocked] [data-arrow]"),
  ).toBeNull();
  fireEvent.click(within(graph).getByRole("button", { name: /Local network/ }));
  const detail = document.querySelector("details[open]")!;
  expect(detail.textContent).toContain("Failed");
  expect(detail.textContent).toContain("120 B");
  expect(detail.textContent).not.toContain("Stopped before");
});

it("distinguishes an incomplete transfer from partial monitoring coverage", async () => {
  const graph = await showPanel([
    { ...background, at: Date.now(), state: "partial" },
  ]);
  fireEvent.click(
    within(graph).getByRole("button", { name: /Check for updates/ }),
  );
  const detail = document.querySelector("details[open]")!;
  expect(detail.textContent).toContain("Transfer incomplete");
  expect(detail.textContent).toContain("428 B");
  expect(within(graph).getByText("Partially visible")).toBeTruthy();
});

it("does not infer zero uploads from an empty window", async () => {
  const graph = await showPanel([]);
  expect(
    within(graph).getByText("No observations in this window"),
  ).toBeTruthy();
  expect(screen.getByTestId("network-activity").textContent).not.toContain(
    "0 B",
  );
});

it("keeps a turn's local model and web search distinct from concurrent background updates during review", async () => {
  const at = Date.now() - 12_000;
  const graph = await showPanel([
    { ...base, at },
    {
      ...background,
      at,
      id: "search",
      source: "search",
      kind: "query",
      room: "room",
      turn: "turn",
      sent: 27,
    },
    { ...background, at },
  ]);
  const flows = within(graph);
  expect(flows.getByText(/Known uploads this turn totaled 27 B/)).toBeTruthy();
  expect(flows.getByText(/Background update checks sent 428 B/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "This turn" }));
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Off device & unknown" }),
  );
  expect(flows.getAllByRole("button")).toHaveLength(1);
  expect(
    flows.getByRole("button", { name: /Built-in web search/ }),
  ).toBeTruthy();
  expect(screen.getByText("↑ 455 B")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Pause view" }));
  fireEvent.change(screen.getByRole("slider"), { target: { value: "-30" } });
  expect(flows.queryByRole("button")).toBeNull();
  expect(screen.queryByText("↑ 455 B")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to live" }));
  expect(screen.getByText("↑ 455 B")).toBeTruthy();
  expect(flows.getAllByRole("button")).toHaveLength(1);
});

it("marks estimated cloud model traffic without turning reception into a send", async () => {
  const graph = await showPanel([
    {
      ...base,
      at: Date.now(),
      boundary: "internet",
      sent: 0,
      estimated: true,
      target: "…",
    },
  ]);
  expect(within(graph).getByText(/Off-device model traffic/)).toBeTruthy();
  expect(graph.querySelector("[data-arrow=up]")).toBeNull();
  expect(graph.querySelector("[data-arrow=down]")).toBeTruthy();
  expect(within(graph).getByRole("button", { name: /≈/ })).toBeTruthy();
});

it("bounds concurrent paths and paginates without losing distinct turns or same-peer requests", async () => {
  const at = Date.now();
  const graph = await showPanel(
    Array.from({ length: 50 }, (_, i) => ({
      ...base,
      at,
      id: String(i),
      turn: "other-" + i,
      boundary: "internet",
    })),
  );
  const flows = within(graph);
  expect(graph.querySelectorAll("[data-boundary]")).toHaveLength(7);
  fireEvent.click(flows.getByRole("button", { name: /More paths/ }));
  expect(graph.querySelectorAll("[data-boundary]")).toHaveLength(12);
  fireEvent.click(flows.getByRole("button", { name: "Next paths" }));
  expect(flows.getByRole("button", { name: /Turn other-12/ })).toBeTruthy();
  expect(document.querySelectorAll(".network-detail")).toHaveLength(40);
  fireEvent.click(screen.getByRole("button", { name: /More requests/ }));
  expect(document.querySelectorAll(".network-detail")).toHaveLength(50);
});

it("renders the tunnel name and combines active and terminal updates once", async () => {
  function Kind() {
    const t = useT();
    return <span>{t(label("intranet_tunnel"))}</span>;
  }
  await setLanguage("zh-CN");
  try {
    render(<Kind />);
    expect(screen.getByText(zhTunnel.intranetTunnel.title)).toBeVisible();
    const active = {
      ...base,
      source: "relay",
      kind: "intranet_tunnel",
      state: "active",
      sent: 0,
      received: 0,
    };
    for (const state of ["complete", "cancelled"]) {
      const ended = {
        ...active,
        state,
        at: active.at + 1,
        sent: 18,
        received: 42,
      };
      expect(requests([active, ended])).toEqual([ended]);
    }
  } finally {
    resetLanguageForTest();
  }
});
