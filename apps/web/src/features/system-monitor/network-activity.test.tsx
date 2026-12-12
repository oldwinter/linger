import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  browserRecords,
  observeBrowser,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import { activityWindow, byteLabel, requests } from "./network-activity";
import NetworkActivityPanel from "./network-activity-panel";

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
