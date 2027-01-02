import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  BrowserRouter,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { LiveStudioPage } from "../live-studio/live-studio-page";
import { liveStudioSnapshotQueryKey } from "../live-studio/queries";
import {
  clearStudioSelectionHistory,
  createStudioSelectionStore,
} from "../live-studio/studio-hash";
import { needsYouInboxQueryKey } from "../rooms/action-center/use-needs-you-inbox";
import {
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "../rooms/bootstrap-queries";
import { tenantRoomActivityQueryKey } from "../rooms/room-queries";
import { TeamHubRuntimeProvider } from "../teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "../rooms/members/agent-avatar";
import AgentTowerView from "./agent-tower-view";
import { plan } from "./plan";
import { readCharacterMode, readFigureOverrides } from "./preferences";
import { adapt } from "./tower-data-adapter";
import * as tower from "./use-tower";
import { clearLocalAuthenticatedStorage } from "../auth/local-authenticated-state";
import type { StudioApprovalDrawer } from "../live-studio/studio-approval-drawer";
import { StrictMode, useLayoutEffect, type ComponentProps } from "react";

const stage = vi.hoisted(() => ({
  fail: false,
  updateScene: vi.fn(),
  bind: vi.fn(),
  treat: vi.fn(),
  events: undefined as
    | {
        loading?: (p: { loaded: number; total: number }) => void;
        overflow?: (count: number) => void;
      }
    | undefined,
}));
afterEach(() => {
  stage.fail = false;
  stage.updateScene.mockClear();
  stage.bind.mockClear();
  stage.treat.mockClear();
  stage.events = undefined;
  clearStudioSelectionHistory();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.removeItem("lingerx:tower:outfits:north");
  localStorage.removeItem("lingerx:tower:outfits:mode:north");
  localStorage.removeItem("lingerx:tower:outfits:figures:north");
  localStorage.removeItem("linger.agent-avatar-keys");
});
vi.mock("./stage-controller", async (original) => {
  const actual = await original<typeof import("./stage-controller")>();
  return {
    ...actual,
    AgentTowerStageController: class {
      constructor(_host: HTMLElement, events: typeof stage.events) {
        if (stage.fail) throw new Error("WebGL2 graphics context unavailable");
        stage.events = events;
      }
      bind(key: string, el: HTMLElement | null) {
        stage.bind(key, el);
        if (el) el.hidden = false;
      }
      updateScene = stage.updateScene;
      treat = stage.treat;
      interact() {}
      preview() {}
      reset() {}
      dispose() {}
    },
  };
});

it("keeps a failed 3D mount private and can return directly to the original Studio", async () => {
  stage.fail = true;
  const runtime = createTestTeamHubRuntime();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[`/t/${runtime.seed.tenant.id}/studio#tower`]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<LiveStudioPage />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    const fallback = await screen.findByTestId("agent-tower-webgl-fallback");
    expect(fallback.textContent).not.toMatch(/WebGL|graphics context|GPU/i);
    fireEvent.click(within(fallback).getByRole("link"));
    expect(await screen.findByTestId("live-studio-page")).toBeInTheDocument();
    expect(screen.queryByTestId("agent-tower-webgl-fallback")).toBeNull();
  } finally {
    unmount();
    client.clear();
  }
});

function Drawer({ agent }: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div role="dialog">
      {agent.room_id} · {agent.decision_id}
    </div>
  );
}
function mountTower() {
  const decision = {
    decision_id: "d",
    room_id: "work",
    card: {
      status: "pending",
      requester: undefined as { id: string } | undefined,
    },
  };
  const state = { decision, present: true };
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: state.present
          ? [{ name: "Nova", id: "a", outfit: clothes.a ?? "codex" }]
          : [],
        rooms: ["Design", "Launch"].map((title) => ({
          id: title,
          title,
          state: "idle",
          members: state.present ? ["a"] : [],
        })),
        signals: [
          {
            actor: "a",
            room: "Design",
            state: "needs_you",
            decision: "d",
            work: "w",
          },
        ],
        home: "Home",
      },
      layout,
    );
    return {
      building,
      inbox: { decisions: [state.decision] },
      online: false,
      quota: false,
      routines: 0,
    } as unknown as ReturnType<typeof tower.useTower>;
  });
  const view = () => (
    <MemoryRouter initialEntries={["/t/north/studio"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
        />
      </Routes>
    </MemoryRouter>
  );
  const app = render(view());
  return { state, refresh: () => app.rerender(view()), unmount: app.unmount };
}
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
it("binds a requester-less decision in a work room to the origin clone and recovers on external resolution", () => {
  const { state, refresh, unmount } = mountTower();
  try {
    click("Nova'2");
    click("Nova'1 · Design");
    expect(button("Nova'1 · Design")).toHaveAttribute("aria-pressed", "true");
    click("Handle now");
    expect(screen.getByRole("dialog")).toHaveTextContent("work · d");
    expect(
      screen.queryByRole("navigation", { name: "Floors and rooms" }),
    ).toBeNull();
    state.decision.card.status = "resolved";
    refresh();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Floors and rooms" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Handle now" })).toBeNull();
    state.decision.card.status = "pending";
    state.decision.card.requester = { id: "other" };
    refresh();
    expect(screen.queryByRole("button", { name: "Handle now" })).toBeNull();
    state.decision.card.requester = { id: "a" };
    refresh();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Change outfit" })).toBeNull();
    click("Nova'1");
    click("Handle now");
    state.present = false;
    refresh();
    expect(
      screen.getByRole("navigation", { name: "Floors and rooms" }),
    ).toBeVisible();
    state.present = true;
    refresh();
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    unmount();
  }
});
it("keeps each popover clear of the directory and shares wardrobe changes across clones", () => {
  const { unmount } = mountTower();
  try {
    for (const name of ["Perks", "Theme", "Building"]) {
      click(name);
      expect(button(name)).toHaveAttribute("aria-expanded", "true");
      expect(
        screen.queryByRole("navigation", { name: "Floors and rooms" }),
      ).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(button(name)).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.getByRole("navigation", { name: "Floors and rooms" }),
      ).toBeVisible();
    }
    click("Loft");
    expect(button("Loft")).toHaveAttribute("aria-pressed", "true");
    click("Nova'2");
    click("Change outfit");
    fireEvent.click(screen.getByTitle("Ginger cat"));
    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots).toMatchObject([
      { outfit: "orange-cat" },
      { outfit: "orange-cat" },
    ]);
    expect(localStorage.getItem("lingerx:tower:outfits:north")).toContain(
      "orange-cat",
    );
  } finally {
    unmount();
  }
});
it("renders unknown and null agent states under StrictMode without crashing by falling back to idle labels", () => {
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: [
          {
            name: "Future Bot",
            id: "actor-future-bot",
            outfit: clothes["actor-future-bot"] ?? "codex",
          },
          {
            name: "Null Bot",
            id: "actor-null-bot",
            outfit: clothes["actor-null-bot"] ?? "claude",
          },
        ],
        rooms: [],
        signals: [
          {
            actor: "actor-future-bot",
            room: "room-unlisted-future",
            state: "paused_rate_limit" as never,
          },
          {
            actor: "actor-null-bot",
            room: "room-unlisted-future",
            state: null as never,
          },
        ],
        home: "Home",
      },
      layout,
    );
    return {
      building,
      inbox: { decisions: [] },
      online: true,
      quota: false,
      routines: 0,
    } as unknown as ReturnType<typeof tower.useTower>;
  });

  const { unmount } = render(
    <StrictMode>
      <MemoryRouter initialEntries={["/t/north/studio#tower"]}>
        <Routes>
          <Route
            path="/t/:tenantId/studio"
            element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
          />
        </Routes>
      </MemoryRouter>
    </StrictMode>,
  );
  try {
    const futurePin = button("Future Bot");
    expect(futurePin).toHaveAttribute("title", "Future Bot · On a break");
    const nullPin = button("Null Bot");
    expect(nullPin).toHaveAttribute("title", "Null Bot · On a break");

    fireEvent.click(futurePin);
    const card = screen.getByTestId("tower-card");
    expect(within(card).getByText("On a break")).toBeVisible();

    fireEvent.click(within(card).getByRole("button", { name: "See the desk" }));
    expect(screen.getByText("On a break")).toBeVisible();
  } finally {
    unmount();
  }
});

it("shows per-floor approval badges strictly for validated approvals, excludes waiting_for_input without decisions, jumps via N, and inspects 1F without hijacking to cafe", () => {
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: [
          { name: "Nova", id: "a", outfit: clothes.a ?? "codex" },
          { name: "Lyra", id: "b", outfit: clothes.b ?? "claude" },
          { name: "Orion", id: "c", outfit: clothes.c ?? "gemini" },
        ],
        rooms: ["Design", "Launch", "Research", "Ops"].map((title, idx) => ({
          id: title,
          title,
          state: "idle",
          members: [idx < 2 ? "a" : idx === 2 ? "b" : "c"],
        })),
        signals: [
          {
            actor: "a",
            room: "Design",
            state: "needs_you",
            decision: "d1",
            work: "w1",
          },
          {
            actor: "b",
            room: "Research",
            state: "needs_you",
            decision: "d2",
            work: "w2",
          },
          {
            // Non-approval waiting_for_input (no matching pending decision)
            actor: "c",
            room: "Ops",
            state: "needs_you",
            work: "w3",
          },
        ],
        home: "Home",
      },
      layout,
    );
    return {
      building,
      inbox: {
        decisions: [
          {
            decision_id: "d1",
            room_id: "Design",
            card: { status: "pending", requester: { id: "a" } },
          },
          {
            decision_id: "d2",
            room_id: "Research",
            card: { status: "pending", requester: { id: "b" } },
          },
        ],
      },
      online: true,
      quota: false,
      routines: 0,
      ready: true,
    } as unknown as ReturnType<typeof tower.useTower>;
  });

  const { unmount } = render(
    <MemoryRouter initialEntries={["/t/north/studio#tower"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
        />
      </Routes>
    </MemoryRouter>,
  );
  try {
    // Per-floor approval badges appear on 2F (Design) and 3F (Research) ONLY,
    // excluding Orion's non-approval waiting_for_input station.
    expect(screen.getByTestId("floor-approval-badge-2")).toHaveTextContent("1");
    expect(screen.getByTestId("floor-approval-badge-3")).toHaveTextContent("1");
    expect(screen.getByTestId("tower-next-approval")).toHaveTextContent("2");

    // Next approval button selects first approval, then N cycles strictly over the 2 validated approvals
    fireEvent.click(screen.getByTestId("tower-next-approval"));
    const firstCard = within(screen.getByTestId("tower-card")).getByRole(
      "heading",
    ).textContent;
    expect(firstCard).toBeTruthy();

    fireEvent.keyDown(window, { key: "n" });
    const secondCard = within(screen.getByTestId("tower-card")).getByRole(
      "heading",
    ).textContent;
    expect(secondCard).not.toBe(firstCard);

    fireEvent.keyDown(window, { key: "n" });
    const thirdCard = within(screen.getByTestId("tower-card")).getByRole(
      "heading",
    ).textContent;
    expect(thirdCard).toBe(firstCard);

    // Unified top-left spatial switcher inside a <nav> landmark: [ 3D | Canvas | 2D ]
    const towerSwitcher = screen.getByTestId("tower-view-switcher");
    expect(towerSwitcher.tagName).toBe("NAV");
    expect(
      Array.from(towerSwitcher.children).map((el) => el.textContent?.trim()),
    ).toEqual(["3D", "Canvas", "2D"]);
    expect(towerSwitcher.children[0]).toHaveAttribute("aria-current", "page");

    // Canvas link remains plain #canvas (no unused actor/room query params)
    const canvasLink = screen.getByRole("link", { name: "Canvas" });
    expect(canvasLink.getAttribute("href")).toBe("/t/north/studio#canvas");

    // Clicking 1F inspects 1F normally without entering the cafe visit modal/controls
    fireEvent.click(button("Café & lounge"));
    expect(stage.updateScene.mock.calls.at(-1)?.[0].focus).toEqual({
      floor: 1,
      room: null,
    });
    expect(
      screen.queryByRole("button", { name: "See the cabinet" }),
    ).toBeNull();

    // Nameplates use theme-aware tokens rather than hardcoded black pills
    const pin = button("Lyra");
    expect(pin.className).not.toContain("bg-black/70");
    expect(pin.className).toContain("bg-app-surface");
  } finally {
    unmount();
  }
});

it("preserves cold-load #tower?actor&room handoff past @studio placeholder, reacts to mounted hash updates, and clears parent selection when a selected actor is removed", () => {
  const state = {
    ready: false,
    people: [] as { name: string; id: string; outfit: "codex" | "claude" }[],
    rooms: [] as {
      id: string;
      title: string;
      state: "idle";
      members: string[];
    }[],
  };
  const onSelectionChange = vi.fn();
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: state.people.map((p) => ({
          ...p,
          outfit: clothes[p.id] ?? p.outfit,
        })),
        rooms: state.rooms,
        signals: [],
        home: "Home",
      },
      layout,
    );
    return {
      building,
      inbox: { decisions: [] },
      online: true,
      quota: false,
      routines: 0,
      ready: state.ready,
    } as unknown as ReturnType<typeof tower.useTower>;
  });

  const renderAt = (selection: {
    actorId?: string | null;
    roomId?: string | null;
  }) => (
    <MemoryRouter
      initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
    >
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={
            <AgentTowerView
              StudioApprovalDrawer={Drawer}
              initialSelection={selection}
              onSelectionChange={onSelectionChange}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );

  const app = render(renderAt({ actorId: "a", roomId: "Design" }));
  try {
    // Placeholder phase: no card yet and handoff not prematurely consumed.
    expect(screen.queryByTestId("tower-card")).toBeNull();

    // Real snapshot resolves: cold-load handoff selects Nova (actor a).
    state.ready = true;
    state.people = [
      { name: "Nova", id: "a", outfit: "codex" },
      { name: "Lyra", id: "b", outfit: "claude" },
    ];
    state.rooms = [
      { id: "Design", title: "Design", state: "idle", members: ["a"] },
      { id: "Research", title: "Research", state: "idle", members: ["b"] },
    ];
    app.rerender(renderAt({ actorId: "a", roomId: "Design" }));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Hash/selection update while mounted switches selection to Lyra (actor b).
    app.rerender(renderAt({ actorId: "b", roomId: "Research" }));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");

    // Manual click on Nova while URL selection prop still points to b does NOT snap back.
    fireEvent.click(button("Nova"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Removing the currently selected actor closes the card and returning to 2D clears parent selection.
    onSelectionChange.mockClear();
    state.people = [{ name: "Lyra", id: "b", outfit: "claude" }];
    state.rooms = [
      { id: "Research", title: "Research", state: "idle", members: ["b"] },
    ];
    app.rerender(renderAt({ actorId: "b", roomId: "Research" }));
    expect(screen.queryByTestId("tower-card")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(onSelectionChange).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: null }),
    );
  } finally {
    app.unmount();
  }
});

it("gates useTime 60s interval when both day and season are fixed", () => {
  vi.useFakeTimers();
  const setIntervalSpy = vi.spyOn(window, "setInterval");
  const clearIntervalSpy = vi.spyOn(window, "clearInterval");
  const { unmount } = mountTower();
  try {
    // Initially day === "auto" && season === "auto" -> 60s timer active
    expect(setIntervalSpy.mock.calls.some(([, ms]) => ms === 60000)).toBe(true);
    const clearsBefore = clearIntervalSpy.mock.calls.length;

    click("Theme");
    click("Morning");
    // Season is still auto, so interval stays active
    expect(clearIntervalSpy.mock.calls.length).toBe(clearsBefore);

    click("Spring");
    // Both day and season are fixed -> 60s interval cleared!
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBefore);
  } finally {
    unmount();
  }
});

it.each(["rooms-first", "roster-first"] as const)(
  "defers #tower?actor=a&room=Design handoff across staggered %s hydration until exact match arrives",
  (order) => {
    const state = {
      ready: false,
      people:
        order === "roster-first"
          ? [{ name: "Nova", id: "a", outfit: "codex" as const }]
          : ([] as { name: string; id: string; outfit: "codex" }[]),
      rooms:
        order === "rooms-first"
          ? [
              {
                id: "Design",
                title: "Design",
                state: "idle" as const,
                members: [] as string[],
              },
            ]
          : ([] as {
              id: string;
              title: string;
              state: "idle";
              members: string[];
            }[]),
    };
    vi.spyOn(tower, "useTower").mockImplementation(
      (_tenant, layout) =>
        ({
          building: plan(
            {
              people: state.people,
              rooms: state.rooms,
              signals: [],
              home: "Home",
            },
            layout,
          ),
          inbox: { decisions: [] },
          online: true,
          quota: false,
          routines: 0,
          ready: state.ready,
        }) as unknown as ReturnType<typeof tower.useTower>,
    );

    const view = () => (
      <MemoryRouter
        initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
      >
        <Routes>
          <Route
            path="/t/:tenantId/studio"
            element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
          />
        </Routes>
      </MemoryRouter>
    );
    const app = render(view());
    try {
      // Intermediate staggered frame must NOT consume handoff prematurely.
      expect(screen.queryByTestId("tower-card")).toBeNull();

      // Remaining queries settle: exact (a, Design) match selects Nova.
      state.ready = true;
      state.people = [{ name: "Nova", id: "a", outfit: "codex" }];
      state.rooms = [
        { id: "Design", title: "Design", state: "idle", members: ["a"] },
      ];
      app.rerender(view());
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
    } finally {
      app.unmount();
    }
  },
);

it("clears shared selection store immediately when a selected desk resolves or authoritative snapshot drops the actor, and keeps pin refs stable across overflow updates", () => {
  const store = createStudioSelectionStore({ actorId: "a", roomId: "Design" });
  const state = {
    workActive: true,
    snapshotActorIds: new Set(["a", "b"]),
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: ["a"] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["b"],
              },
            ],
            signals: state.workActive
              ? [{ actor: "a", room: "Design", state: "working", work: "wa" }]
              : [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        ready: true,
        snapshotActorIds: state.snapshotActorIds,
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  const view = () => (
    <MemoryRouter
      initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
    >
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={
            <AgentTowerView
              StudioApprovalDrawer={Drawer}
              initialSelection={store.get()}
              selectionStore={store}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );
  const app = render(view());
  try {
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Overflow state update must NOT cause React to transiently detach/reattach pins.
    stage.bind.mockClear();
    act(() => {
      stage.events?.overflow?.(6);
    });
    expect(screen.getByTestId("tower-pin-overflow")).toBeVisible();
    expect(stage.bind).not.toHaveBeenCalled();

    // Resolving Nova's working desk closes the card and immediately clears shared store!
    state.workActive = false;
    app.rerender(view());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });

    // Select Lyra, then drop Lyra from authoritative snapshot even while roster keeps her:
    // Tower card closes immediately and clears shared store.
    fireEvent.click(button("Lyra"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });
    state.snapshotActorIds = new Set(["a"]);
    app.rerender(view());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
  } finally {
    app.unmount();
  }
});

it("defers provisional member_preview handoff until authoritative ready, consumes invalidations once, guards history Back, normalizes canonical URLs, and ignores modified Canvas clicks", () => {
  const store = createStudioSelectionStore({ actorId: "a", roomId: "Design" });
  const state = {
    ready: false,
    workActive: false,
    snapshotActorIds: new Set(["a", "b"]),
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: ["a"] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["b"],
              },
            ],
            signals: state.workActive
              ? [{ actor: "a", room: "Design", state: "working", work: "wa" }]
              : [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        ready: state.ready,
        snapshotActorIds: state.snapshotActorIds,
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let nav!: (to: string) => void;
  let currentHash = "";
  function Harness() {
    const navigate = useNavigate();
    const loc = useLocation();
    nav = (to) => {
      void navigate(to);
    };
    currentHash = loc.hash;
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }

  const app = render(
    <MemoryRouter
      initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
    >
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>,
  );
  try {
    // 1. P2-R3-01: Provisional member_preview while ready=false MUST NOT lock a workless desk.
    expect(screen.queryByTestId("tower-card")).toBeNull();

    // 2. Authoritative ready arrives with active work `wa`: selects Nova/wa.
    state.ready = true;
    state.workActive = true;
    app.rerender(
      <MemoryRouter
        initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
      >
        <Routes>
          <Route path="/t/:tenantId/studio" element={<Harness />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });

    // 3. `wa` finishes leaving Nova idle: card closes, store clears, URL strips to #tower,
    //    and clicking 2D tab does NOT republish retained camera focus (`Design`).
    state.workActive = false;
    app.rerender(
      <MemoryRouter
        initialEntries={["/t/north/studio#tower?actor=a&room=Design"]}
      >
        <Routes>
          <Route path="/t/:tenantId/studio" element={<Harness />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(currentHash).toBe("#tower");

    // 4. P2-R3-03: Navigating while mounted to a valid #tower?actor=b&room=Research
    //    after a prior invalidation MUST NOT be stripped by sticky invalidation state!
    act(() => nav("/t/north/studio#tower?actor=b&room=Research"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    expect(currentHash).toBe("#tower?actor=b&room=Research");
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });

    // 5. P3-R3-02: Modified Cmd+click on Canvas link must NOT clear selectionStore.
    fireEvent.click(screen.getByRole("link", { name: "Canvas" }), {
      metaKey: true,
    });
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });

    // 6. P2-R3-05: Navigating to mismatched room (#tower?actor=b&room=Design)
    //    resolves canonically to Research and normalizes the URL + store.
    act(() => nav("/t/north/studio#tower?actor=b&room=Design"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });
    expect(currentHash).toBe("#tower?actor=b&room=Research");

    // 7. P2-R3-05: Navigating to absent actor (#tower?actor=gone&room=Research)
    //    closes Lyra's card, clears store, and strips stale URL params together.
    act(() => nav("/t/north/studio#tower?actor=gone&room=Research"));
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(currentHash).toBe("#tower");

    // 8. P2-R5-06: Fresh untagged PUSH to #tower?actor=a&room=Design after prior
    //    invalidation represents brand-new user intent and opens idle Nova cleanly.
    act(() => nav("/t/north/studio#tower?actor=a&room=Design"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    expect(currentHash).toBe("#tower?actor=a&room=Design");
  } finally {
    app.unmount();
  }
});

it("handles real POP history traversal (unrelated sibling preserved, invalidated entry blocked after reselection, cleared Forward entry), pre-ready manual preview rebind, warm-cache refetch deferral, pending B protection, Theme/failed-return canonicalization, and preserves location.search", async () => {
  const store = createStudioSelectionStore();
  const state = {
    ready: false,
    fresh: false,
    workActive: false,
    roomBWork: false,
    designRoomPresent: true,
    snapshotActorIds: new Set(["a", "b"]),
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              ...(state.designRoomPresent
                ? [
                    {
                      id: "Design",
                      title: "Design",
                      state: "idle" as const,
                      members: ["a"],
                    },
                  ]
                : []),
              {
                id: "Research",
                title: "Research",
                state: "idle" as const,
                members: ["a", "b"],
              },
            ],
            signals: [
              ...(state.workActive
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "wa",
                    },
                  ]
                : []),
              ...(state.roomBWork
                ? [
                    {
                      actor: "a",
                      room: "Research",
                      state: "working" as const,
                      work: "wb",
                    },
                  ]
                : []),
            ],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: state.snapshotActorIds,
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let nav!: ReturnType<typeof useNavigate>;
  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    nav = useNavigate();
    loc = useLocation();
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  const tree = () => (
    <MemoryRouter initialEntries={["/t/north/studio?filter=today#tower"]}>
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // P2-R4-01 + P3-R4-01: Pre-ready manual click on member_preview stays provisional
    // and preserves `?filter=today` in replaced URL.
    fireEvent.click(button("Nova'1"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'1");
    expect(loc.search).toBe("?filter=today");
    expect(loc.hash).toBe("#tower?actor=a&room=Design");

    // Authoritative ready + fresh arrives with active work `wa` -> rebinds desk identity!
    state.ready = true;
    state.fresh = true;
    state.workActive = true;
    app.rerender(tree());

    // P2-R4-08: Opening and closing Theme keeps desk identity intact so `wa` resolution still invalidates!
    click("Theme");
    expect(screen.queryByTestId("tower-card")).toBeNull();
    click("Theme");
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'1");

    // `wa` finishes -> card closes, store clears, URL strips to #tower while preserving `?filter=today`!
    state.workActive = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.search).toBe("?filter=today");
    expect(loc.hash).toBe("#tower");

    // P2-R4-02: Warm-cache refetch (`ready=true, fresh=false`) on `#tower?actor=a&room=Research`
    // when Research station `wb` has not arrived yet does NOT prematurely fall back to Design!
    state.fresh = false;
    state.designRoomPresent = true;
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Research");
    });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    // Background refetch resolves with `wb` in Research -> selects Research!
    state.roomBWork = true;
    state.fresh = true;
    app.rerender(tree());
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");

    // P2-R4-04 Repro 1 (real POP navigate(-1)): valid idle A/Research -> push A/Design (wa) -> resolve wa -> Back to A/Research MUST stay valid!
    state.roomBWork = false;
    state.workActive = true;
    app.rerender(tree());
    // Establish a clean, valid idle A/Research history entry first:
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Research", {
        state: { studioGen: store.currentGen() },
      });
    });
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    state.workActive = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    act(() => {
      void nav(-1);
    });
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'2");

    // P2-R4-04 Repro 2 (real POP): A/Design(wa) -> B/Research -> A/Design(wa) -> resolve wa -> manually select idle A/Design -> Back twice -> older invalidated A/Design MUST NOT reopen!
    state.workActive = true;
    app.rerender(tree());
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    state.workActive = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    // Fresh manual reselection of idle Nova in Design succeeds cleanly:
    fireEvent.click(button("Nova'1"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'1");
    // POP back to Lyra:
    act(() => {
      void nav(-1);
    });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    // POP back again to the older invalidated A/Design entry -> MUST NOT reopen!
    act(() => {
      void nav(-1);
    });
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });

    // P2-R4-05 Repro 2 (real POP Forward to cleared #tower entry):
    // Valid Lyra -> push absent actor (rejected & replaced with cleared #tower) -> Back to Lyra -> Forward to cleared #tower MUST clear Lyra!
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=gone&room=Research");
    });
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(loc.hash).toBe("#tower");
    act(() => {
      void nav(-1);
    });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    act(() => {
      void nav(1);
    });
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });

    // P2-R4-03: Invalidating A while inbox is not ready + pending B/Research navigation MUST NOT strip B's URL!
    state.workActive = true;
    app.rerender(tree());
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    state.ready = false;
    app.rerender(tree());
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    // Drop A from snapshot while B/Research is pending -> A closes, B's URL remains intact!
    state.snapshotActorIds = new Set(["b"]);
    app.rerender(tree());
    expect(loc.hash).toBe("#tower?actor=b&room=Research");
    state.ready = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });

    // P2-R4-06: Room-only `#tower?room=Design` normalizes to `#tower` when Design is removed.
    act(() => {
      void nav("/t/north/studio?filter=today#tower?room=Design");
    });
    expect(store.get()).toEqual({ actorId: null, roomId: "Design" });
    state.designRoomPresent = false;
    app.rerender(tree());
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");
    expect(loc.search).toBe("?filter=today");
  } finally {
    app.unmount();
  }
});

it("integrates real LiveStudioPage POP navigation across 3D <-> 2D without leaking unverified pending params", async () => {
  const runtime = createTestTeamHubRuntime();
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "idle",
          updated_at: "2026-12-05T10:00:00Z",
        },
        {
          actor_id: "b",
          avatar_key: "figure:band_04:698470",
          compacting: false,
          display_name: "Lyra",
          error_streak: 0,
          role: "Implementer",
          room_id: "Research",
          state: "working",
          updated_at: "2026-12-05T10:01:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
      events: [],
      generated_at: "2026-12-05T10:10:00Z",
      redacted: true,
      summary: {
        active_duration_sec: 0,
        approvals_pending: 0,
        completed_count: 0,
        errors_count: 0,
        waiting_quota_count: 0,
      },
      window_hours: 12,
    }));

  const state = { ready: true, fresh: true };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: ["a"] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["a", "b"],
              },
            ],
            signals: [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: new Set(["a", "b"]),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let nav!: ReturnType<typeof useNavigate>;
  function PageHarness() {
    nav = useNavigate();
    return <LiveStudioPage />;
  }
  const tenantId = runtime.seed.tenant.id;
  const app = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[`/t/${tenantId}/studio#tower?actor=a&room=Research`]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<PageHarness />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    // Tower resolves and commits Nova in sibling room Research.
    const card = await screen.findByTestId("tower-card");
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova'2");

    // Switch 3D -> 2D via link preserves sibling room Research in 3D return link!
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(
      await screen.findByTestId("live-studio-approval-drawer"),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: /^3D/ }).getAttribute("href"),
    ).toContain("#tower?actor=a&room=Research");

    // Real POP back to 3D restores Nova'2 cleanly; POP forward to 2D stays consistent.
    act(() => {
      void nav(-1);
    });
    expect(
      within(await screen.findByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'2");
  } finally {
    app.unmount();
    client.clear();
  }
});

it("preserves provisional provenance across close-up, keeps explicit active desk w2 during refresh, commits cross-room rebind atomically, and preserves pending B on failed visibility refresh", async () => {
  const store = createStudioSelectionStore();
  let resolveRefresh!: (ok: boolean) => void;
  const state = {
    ready: false,
    fresh: false,
    visible: true,
    designRoomPresent: true,
    workA: false,
    workA2: false,
    roomBWork: false,
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              ...(state.designRoomPresent
                ? [
                    {
                      id: "Design",
                      title: "Design",
                      state: "idle" as const,
                      members: ["a"],
                    },
                  ]
                : []),
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["b"],
              },
            ],
            signals: [
              ...(state.workA
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "w1",
                    },
                  ]
                : []),
              ...(state.workA2
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "w2",
                    },
                  ]
                : []),
              ...(state.roomBWork
                ? [
                    {
                      actor: "a",
                      room: "Research",
                      state: "working" as const,
                      work: "wb",
                    },
                  ]
                : []),
            ],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        visible: state.visible,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: new Set(["a", "b"]),
        refreshDesks: () =>
          new Promise<boolean>((resolve) => {
            resolveRefresh = resolve;
          }),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let nav!: ReturnType<typeof useNavigate>;
  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    nav = useNavigate();
    loc = useLocation();
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  const tree = () => (
    <MemoryRouter initialEntries={["/t/north/studio?filter=today#tower"]}>
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // P2-R5-02: Click preview Nova before ready -> enter desk close-up -> hydrate w1 -> Back to card -> resolve w1 -> invalidates cleanly!
    fireEvent.click(button("Nova"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    fireEvent.click(screen.getByRole("button", { name: "See the desk" }));
    expect(screen.queryByTestId("tower-card")).toBeNull();
    state.ready = true;
    state.fresh = true;
    state.workA = true;
    app.rerender(tree());
    fireEvent.click(screen.getByRole("button", { name: "Back to card" }));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    state.workA = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");

    // P2-R5-03: Two active tasks w1 & w2 in Design; during `!fresh` background refresh,
    // explicitly selecting w2 from Lyra must NOT silently switch to w1 when refresh settles.
    state.workA = true;
    state.workA2 = true;
    state.fresh = false;
    app.rerender(tree());
    fireEvent.click(button("Lyra"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    fireEvent.click(button("Nova'2"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'2");
    state.fresh = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'2");

    // P2-R5-04: Cross-room provisional rebinding commits desk, store, and canonical URL atomically.
    state.workA = false;
    state.workA2 = false;
    state.ready = false;
    state.fresh = false;
    app.rerender(tree());
    fireEvent.click(button("Nova"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    state.designRoomPresent = false;
    store.set({ actorId: "a", roomId: null, roomCleared: true });
    state.roomBWork = true;
    state.ready = true;
    state.fresh = true;
    app.rerender(tree());
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    // Resolving wb now matches and strips `#tower?actor=a&room=Research` cleanly!
    state.roomBWork = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");

    // P2-R5-05: Failed visibility-restore refresh MUST NOT erase a newer pending B/Research navigation!
    state.designRoomPresent = true;
    state.workA = true;
    app.rerender(tree());
    fireEvent.click(button("Nova"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    // Inbox fails (`ready=false`), document hides then restores, triggering refreshDesks.
    state.ready = false;
    state.visible = false;
    app.rerender(tree());
    state.visible = true;
    app.rerender(tree());
    // Navigate to B/Research while refresh is still in flight.
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    expect(loc.hash).toBe("#tower?actor=b&room=Research");
    // Refresh fails -> A's failed refresh must NOT replace B/Research with `#tower`!
    await act(async () => {
      resolveRefresh(false);
    });
    expect(loc.hash).toBe("#tower?actor=b&room=Research");
    // Recover inbox readiness -> B/Research opens cleanly!
    state.ready = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });
  } finally {
    app.unmount();
  }
});

it("defers warm-cache stale room-activity fallback on render 1 until mount refetch settles (P2-R5-01)", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  let resolveActivity!: () => void;
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    }))
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      () =>
        new Promise((resolve) => {
          resolveActivity = () =>
            resolve({
              failed_room_ids: [],
              failed_rooms: [],
              running_room_ids: ["Research"],
              running_tasks: [
                {
                  assignee_agent_id: "a",
                  assignee_name: "Nova",
                  assignee_room_id: "Research",
                  origin_room_id: "Research",
                  status: "running",
                  task_id: "tb",
                  work_item_id: "wb",
                },
              ],
            });
        }),
    );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const now = Date.now();
  client.setQueryData(
    tenantAgentsQueryKey(tenantId),
    {
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    tenantRoomsQueryKey(tenantId),
    {
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    liveStudioSnapshotQueryKey(tenantId),
    {
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    },
    { updatedAt: now },
  );
  client.setQueryData(
    needsYouInboxQueryKey(tenantId),
    {
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    },
    { updatedAt: now },
  );
  // Seed a 20s-old stale empty room-activity cache before mount.
  client.setQueryData(
    tenantRoomActivityQueryKey(tenantId),
    {
      failed_room_ids: [],
      failed_rooms: [],
      running_room_ids: [],
      running_tasks: [],
    },
    { updatedAt: now - 20_000 },
  );

  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    loc = useLocation();
    return <LiveStudioPage />;
  }
  const app = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[
            `/t/${tenantId}/studio?filter=today#tower?actor=a&room=Research`,
          ]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<Harness />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    await screen.findByTestId("agent-tower");
    // Render 1 must NOT rewrite Research to Design while stale room-activity refetch is pending!
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    await act(async () => {
      resolveActivity();
    });
    const card = await screen.findByTestId("tower-card");
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova");
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    expect(loc.search).toBe("?filter=today");
  } finally {
    app.unmount();
    client.clear();
  }
});

it("handles BrowserRouter remount Back/Forward, fresh untagged PUSH, same-key older-gen POP, and search preservation (P2-R5-06, P3-R5-02, P3-R5-03)", async () => {
  const prevUrl = window.location.href;
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "idle",
          updated_at: "2026-12-05T10:00:00Z",
        },
        {
          actor_id: "b",
          avatar_key: "figure:band_04:698470",
          compacting: false,
          display_name: "Lyra",
          error_streak: 0,
          role: "Implementer",
          room_id: "Research",
          state: "idle",
          updated_at: "2026-12-05T10:01:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
      events: [],
      generated_at: "2026-12-05T10:10:00Z",
      redacted: true,
      summary: {
        active_duration_sec: 0,
        approvals_pending: 0,
        completed_count: 0,
        errors_count: 0,
        waiting_quota_count: 0,
      },
      window_hours: 12,
    }));

  const state = { workActive: true };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: ["a"] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["b"],
              },
            ],
            signals: state.workActive
              ? [{ actor: "a", room: "Design", state: "working", work: "wa" }]
              : [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        ready: true,
        fresh: true,
        snapshotActorIds: new Set(["a", "b"]),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let nav!: ReturnType<typeof useNavigate>;
  function Harness() {
    nav = useNavigate();
    return <LiveStudioPage />;
  }
  const renderBrowser = () =>
    render(
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <BrowserRouter>
            <Routes>
              <Route path="/t/:tenantId/studio" element={<Harness />} />
            </Routes>
          </BrowserRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

  window.history.replaceState(
    null,
    "",
    `/t/${tenantId}/studio?filter=today#tower?actor=a&room=Design`,
  );
  let app = renderBrowser();
  try {
    // Entry 0: A/Design (wa)
    expect(
      within(await screen.findByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    // Entry 1: B/Research
    act(() => {
      void nav(
        `/t/${tenantId}/studio?filter=today#tower?actor=b&room=Research`,
      );
    });
    expect(
      within(await screen.findByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    // Entry 2: A/Design (wa), then resolve wa -> invalidation generation = 1
    act(() => {
      void nav(`/t/${tenantId}/studio?filter=today#tower?actor=a&room=Design`);
    });
    expect(
      within(await screen.findByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    state.workActive = false;
    app.rerender(
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <BrowserRouter>
            <Routes>
              <Route path="/t/:tenantId/studio" element={<Harness />} />
            </Routes>
          </BrowserRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("tower-card")).toBeNull();
    // Manually reselect idle Nova (stamps studioGen=1 on Entry 2)
    fireEvent.click(button("Nova"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Repro 1: Unmount & remount with preserved BrowserRouter history, then Back twice -> older invalidated Entry 0 MUST NOT reopen!
    const waitPopState = (trigger: () => void) =>
      new Promise<void>((resolve) => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        trigger();
      });

    app.unmount();
    app = renderBrowser();
    expect(
      within(await screen.findByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Back 1 -> Entry 1 (Lyra)
    await act(async () => {
      await waitPopState(() => window.history.back());
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Lyra");
    });

    // Back 2 -> Entry 0 (older invalidated A/Design) -> MUST reject!
    await act(async () => {
      await waitPopState(() => window.history.back());
    });
    await waitFor(() => {
      expect(screen.queryByTestId("tower-card")).toBeNull();
      expect(window.location.hash).toBe("#tower");
    });

    // Forward -> Entry 1 (Lyra), Forward -> Entry 2 (valid reselected idle Nova, gen=1)
    await act(async () => {
      await waitPopState(() => window.history.forward());
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Lyra");
    });
    await act(async () => {
      await waitPopState(() => window.history.forward());
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
    });

    // Repro 2: Navigate to Lyra, then fresh untagged PUSH to `#tower?actor=a&room=Design` -> valid idle Nova OPENS!
    act(() => {
      void nav(
        `/t/${tenantId}/studio?filter=today#tower?actor=b&room=Research`,
      );
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Lyra");
    });
    act(() => {
      void nav(`/t/${tenantId}/studio?filter=today#tower?actor=a&room=Design`);
    });
    await waitFor(() => {
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
    });

    // Repro 3: Same-key/same-hash older-gen POP must re-evaluate and reject idle Nova!
    const currentState = (window.history.state ?? {}) as Record<
      string,
      unknown
    >;
    await act(async () => {
      window.history.replaceState(
        { ...currentState, usr: { studioGen: 0 } },
        "",
        window.location.href,
      );
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: window.history.state }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("tower-card")).toBeNull();
      expect(window.location.hash).toBe("#tower");
    });

    // P3-R5-02: Verify `?filter=today` is preserved on 3D -> 2D -> 3D and Canvas links.
    expect(window.location.search).toBe("?filter=today");
    expect(
      screen.getByRole("link", { name: "Canvas" }).getAttribute("href"),
    ).toBe(`/t/${tenantId}/studio?filter=today#canvas`);
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    await screen.findByTestId("live-studio-page");
    expect(screen.getByRole("link", { name: /^3D/ }).getAttribute("href")).toBe(
      `/t/${tenantId}/studio?filter=today#tower`,
    );
    expect(
      screen.getByRole("link", { name: /Canvas/i }).getAttribute("href"),
    ).toBe(`/t/${tenantId}/studio?filter=today#canvas`);

    // P3-R5-02: WebGL fallback Back link preserves `?filter=today`.
    app.unmount();
    stage.fail = true;
    window.history.replaceState(
      null,
      "",
      `/t/${tenantId}/studio?filter=today#tower`,
    );
    app = renderBrowser();
    await screen.findByTestId("agent-tower-webgl-fallback");
    expect(
      screen.getByRole("link", { name: "Open 2D Studio" }).getAttribute("href"),
    ).toBe(`/t/${tenantId}/studio?filter=today`);
  } finally {
    app.unmount();
    client.clear();
    window.history.replaceState(null, "", prevUrl);
  }
});

it("handles R6 selection edge cases: provisional ownership vs newer PUSH, warm-cache room removal deferral, URL handoff work replacement, same-station refresh entry ownership, deleted original room POP invalidation, and in-place tenant history reset (P2-R6-02..06, P3-R6-04)", async () => {
  // P3-R6-04: clearStudioSelectionHistory resets shared tenant state in place
  // so existing store references stay synchronized with newly created stores.
  const storeA = createStudioSelectionStore({}, "tenant-sync");
  storeA.markInvalidated("a", "Design");
  expect(storeA.currentGen()).toBe(1);
  clearStudioSelectionHistory("tenant-sync");
  expect(storeA.currentGen()).toBe(0);
  const storeB = createStudioSelectionStore({}, "tenant-sync");
  storeA.markInvalidated("a", "Design");
  expect(storeB.currentGen()).toBe(1);
  clearStudioSelectionHistory("tenant-sync");

  const store = createStudioSelectionStore({}, "north");
  let resolveRefresh!: (ok: boolean) => void;
  const state = {
    ready: false,
    fresh: false,
    visible: true,
    designRoomPresent: true,
    workA1: false,
    workA2: false,
    workBInResearch: false,
    aMemberInResearch: true,
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              ...(state.designRoomPresent
                ? [
                    {
                      id: "Design",
                      title: "Design",
                      state: "idle" as const,
                      members: ["a"],
                    },
                  ]
                : []),
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: state.aMemberInResearch ? ["a", "b"] : ["b"],
              },
            ],
            signals: [
              ...(state.workA1
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "w1",
                    },
                  ]
                : []),
              ...(state.workA2
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "w2",
                    },
                  ]
                : []),
              ...(state.workBInResearch
                ? [
                    {
                      actor: "a",
                      room: "Research",
                      state: "working" as const,
                      work: "wb",
                    },
                  ]
                : []),
            ],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        visible: state.visible,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: new Set(["a", "b"]),
        refreshDesks: () =>
          new Promise<boolean>((resolve) => {
            resolveRefresh = resolve;
          }),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let nav!: ReturnType<typeof useNavigate>;
  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    nav = useNavigate();
    loc = useLocation();
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  const tree = () => (
    <MemoryRouter initialEntries={["/t/north/studio?filter=today#tower"]}>
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // P2-R6-02 (case 1): Click preview Nova/Design while cold, then PUSH Nova/Research -> hydrating wa + wb preserves Nova/Research!
    fireEvent.click(button("Nova'1"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Research");
    });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    state.ready = true;
    state.fresh = true;
    state.workA1 = true;
    state.workBInResearch = true;
    app.rerender(tree());
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });

    // P2-R6-02 (case 2): Click preview Nova/Design while cold, then PUSH room-only #tower?room=Research -> preserves Research!
    state.ready = false;
    state.fresh = false;
    state.workA1 = false;
    state.workBInResearch = false;
    app.rerender(tree());
    fireEvent.click(button("Nova'1"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    act(() => {
      void nav("/t/north/studio?filter=today#tower?room=Research");
    });
    state.ready = true;
    state.fresh = true;
    state.workA1 = true;
    state.workBInResearch = true;
    app.rerender(tree());
    expect(loc.hash).toBe("#tower?room=Research");
    expect(store.get()).toEqual({ actorId: null, roomId: "Research" });
    expect(screen.queryByTestId("tower-card")).toBeNull();

    // P2-R6-03: Warm-cache (ready=true, fresh=false) room removal of Design before activity settles does NOT destroy provisional selection!
    state.workA1 = false;
    state.workBInResearch = false;
    state.aMemberInResearch = false;
    state.ready = true;
    state.fresh = false;
    app.rerender(tree());
    fireEvent.click(button("Nova"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    // Remove Design while still `!fresh`
    state.designRoomPresent = false;
    app.rerender(tree());
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    // Activity settles with wb in Research -> atomically rebinds desk, store, and URL!
    state.workBInResearch = true;
    state.fresh = true;
    app.rerender(tree());
    expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // P2-R6-04: URL handoff during `!fresh` holding stale w1 binds fresh replacement w2 in Design instead of clearing to #tower!
    state.designRoomPresent = true;
    state.workBInResearch = false;
    state.workA1 = true;
    state.workA2 = false;
    state.fresh = true;
    app.rerender(tree());
    fireEvent.click(button("Lyra"));
    expect(store.get()).toEqual({ actorId: "b", roomId: "Research" });
    state.fresh = false;
    app.rerender(tree());
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    // Refetch replaces stale w1 with fresh w2 in Design!
    state.workA1 = false;
    state.workA2 = true;
    state.fresh = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    expect(loc.hash).toBe("#tower?actor=a&room=Design");

    // P2-R6-05: A -> B -> A -> hide/restore -> Back twice during refresh -> recover readiness -> fail original refresh:
    // newer A's card, store, AND URL all survive!
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    state.ready = false;
    state.visible = false;
    app.rerender(tree());
    state.visible = true;
    app.rerender(tree());
    // Back twice during pending refresh -> returns to earlier A/Design entry!
    act(() => {
      void nav(-1);
    });
    act(() => {
      void nav(-1);
    });
    state.ready = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    // Fail the original refresh from the later entry -> MUST NOT clear current entry's card, store, or URL!
    await act(async () => {
      resolveRefresh(false);
    });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    expect(loc.hash).toBe("#tower?actor=a&room=Design");

    // P2-R6-06: Popping an older invalidated A/Design entry after Design was deleted MUST reject immediately
    // instead of falling back to idle A in Research or @studio!
    state.aMemberInResearch = true;
    state.workA2 = true;
    app.rerender(tree());
    // Establish Entry X: A/Design (gen 0) -> Entry Y: B/Research -> Entry Z: A/Design -> invalidate w2
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design", {
        state: { studioGen: 0 },
      });
    });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=b&room=Research");
    });
    act(() => {
      void nav("/t/north/studio?filter=today#tower?actor=a&room=Design");
    });
    state.workA2 = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    // Delete Design completely, then POP back twice to Entry X (#tower?actor=a&room=Design, gen 0):
    state.designRoomPresent = false;
    app.rerender(tree());
    act(() => {
      void nav(-1);
    });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");
    act(() => {
      void nav(-1);
    });
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");
  } finally {
    app.unmount();
  }
});

it("keeps warm-cache stale activity fresh=false on offline mount until connectivity returns and wb/Research settles (P2-R6-01)", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  let resolveActivity!: () => void;
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    }))
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      () =>
        new Promise((resolve) => {
          resolveActivity = () =>
            resolve({
              failed_room_ids: [],
              failed_rooms: [],
              running_room_ids: ["Research"],
              running_tasks: [
                {
                  assignee_agent_id: "a",
                  assignee_name: "Nova",
                  assignee_room_id: "Research",
                  origin_room_id: "Research",
                  status: "running",
                  task_id: "tb",
                  work_item_id: "wb",
                },
              ],
            });
        }),
    );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const now = Date.now();
  client.setQueryData(
    tenantAgentsQueryKey(tenantId),
    {
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    tenantRoomsQueryKey(tenantId),
    {
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    liveStudioSnapshotQueryKey(tenantId),
    {
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    },
    { updatedAt: now },
  );
  client.setQueryData(
    needsYouInboxQueryKey(tenantId),
    {
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    },
    { updatedAt: now },
  );
  client.setQueryData(
    tenantRoomActivityQueryKey(tenantId),
    {
      failed_room_ids: [],
      failed_rooms: [],
      running_room_ids: [],
      running_tasks: [],
    },
    { updatedAt: now - 20_000 },
  );

  // Simulate hidden + offline mount so TanStack Query defers/pauses stale mount refetch.
  let visibilityStateValue: DocumentVisibilityState = "hidden";
  const visibilitySpy = vi
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => visibilityStateValue);
  onlineManager.setOnline(false);
  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    loc = useLocation();
    return <LiveStudioPage />;
  }
  const app = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[
            `/t/${tenantId}/studio?filter=today#tower?actor=a&room=Research`,
          ]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<Harness />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    await screen.findByTestId("agent-tower");
    // While hidden & offline with stale cache, URL MUST NOT rewrite Research to Design!
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    // Restore visibility while still offline -> still MUST NOT rewrite Research to Design!
    act(() => {
      visibilityStateValue = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    // Restore connectivity -> paused mount refetch runs and resolves wb/Research!
    act(() => {
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(resolveActivity).toBeTypeOf("function"));
    await act(async () => {
      resolveActivity();
    });
    const card = await screen.findByTestId("tower-card");
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova");
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
  } finally {
    visibilitySpy.mockRestore();
    onlineManager.setOnline(true);
    app.unmount();
    client.clear();
  }
});

it("reports fresh=false on first render for a visible tab when navigator.onLine is false (P3-R7-02)", async () => {
  const runtime = createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  let resolveActivity!: () => void;
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    }))
    .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    }))
    .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    }))
    .on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      () =>
        new Promise((resolve) => {
          resolveActivity = () =>
            resolve({
              failed_room_ids: [],
              failed_rooms: [],
              running_room_ids: ["Research"],
              running_tasks: [
                {
                  assignee_agent_id: "a",
                  assignee_name: "Nova",
                  assignee_room_id: "Research",
                  origin_room_id: "Research",
                  status: "running",
                  task_id: "tb",
                  work_item_id: "wb",
                },
              ],
            });
        }),
    );

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const now = Date.now();
  client.setQueryData(
    tenantAgentsQueryKey(tenantId),
    {
      items: [
        {
          actor_id: "a",
          display_name: "Nova",
          role: "Researcher",
          runtime: { placement: {} },
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    tenantRoomsQueryKey(tenantId),
    {
      items: [
        {
          id: "Design",
          tenant_id: tenantId,
          title: "Design",
          member_preview: [{ actor_id: "a", display_name: "Nova" }],
        },
        {
          id: "Research",
          tenant_id: tenantId,
          title: "Research",
          member_preview: [],
        },
      ],
      next_cursor: null,
    },
    { updatedAt: now },
  );
  client.setQueryData(
    liveStudioSnapshotQueryKey(tenantId),
    {
      agents: [
        {
          actor_id: "a",
          avatar_key: "figure:polar_bear:BA4734",
          compacting: false,
          display_name: "Nova",
          error_streak: 0,
          role: "Researcher",
          room_id: "Design",
          state: "working",
          updated_at: "2026-12-05T10:00:00Z",
        },
      ],
      handoff_edges: [],
      studio_lighting: "day",
    },
    { updatedAt: now },
  );
  client.setQueryData(
    needsYouInboxQueryKey(tenantId),
    {
      counts: { needs_you: 0, snoozed: 0, waiting: 0 },
      decisions: [],
      waiting: [],
    },
    { updatedAt: now },
  );
  client.setQueryData(
    tenantRoomActivityQueryKey(tenantId),
    {
      failed_room_ids: [],
      failed_rooms: [],
      running_room_ids: [],
      running_tasks: [],
    },
    { updatedAt: now - 20_000 },
  );

  // Visible tab with navigator.onLine = false while onlineManager stays online
  // (P3-R8-03: faithfully reproduces the R6 defect where useRoomActivity stayed
  // ready on render 1 while navigator.onLine was false).
  let isOnline = false;
  const onLineSpy = vi
    .spyOn(window.navigator, "onLine", "get")
    .mockImplementation(() => isOnline);
  onlineManager.setOnline(true);

  const observedFresh: boolean[] = [];
  function Probe() {
    const res = tower.useTower(tenantId, "auto", {}, true);
    observedFresh.push(res.fresh);
    return null;
  }
  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    loc = useLocation();
    return (
      <>
        <Probe />
        <LiveStudioPage />
      </>
    );
  }
  const app = render(
    <QueryClientProvider client={client}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[
            `/t/${tenantId}/studio?filter=today#tower?actor=a&room=Research`,
          ]}
        >
          <Routes>
            <Route path="/t/:tenantId/studio" element={<Harness />} />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    await screen.findByTestId("agent-tower");
    expect(observedFresh[0]).toBe(false);
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
    act(() => {
      isOnline = true;
    });
    await waitFor(() => expect(resolveActivity).toBeTypeOf("function"));
    await act(async () => {
      resolveActivity();
    });
    const card = await screen.findByTestId("tower-card");
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova");
    expect(loc.hash).toBe("#tower?actor=a&room=Research");
  } finally {
    onLineSpy.mockRestore();
    onlineManager.setOnline(true);
    app.unmount();
    client.clear();
  }
});

it("handles R7 closure cases: authoritative actor removal beats provisional recovery, failed refresh does not resurrect A under B/rb, temporary activity failure preserves validated card and 2D handoff, and historical POP invalidation blocks active cross-room fallback (P2-R7-01..04, P3-R7-01)", async () => {
  const store = createStudioSelectionStore({}, "north-r7");
  let resolveRefresh!: (ok: boolean) => void;
  const state = {
    ready: true,
    fresh: false,
    visible: true,
    designRoomPresent: true,
    workA: false,
    workBInResearch: false,
    snapshotActorIds: new Set(["a", "b"]),
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              { name: "Nova", id: "a", outfit: "codex" },
              { name: "Lyra", id: "b", outfit: "claude" },
            ],
            rooms: [
              ...(state.designRoomPresent
                ? [
                    {
                      id: "Design",
                      title: "Design",
                      state: "idle" as const,
                      members: ["a"],
                    },
                  ]
                : []),
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["b"],
              },
            ],
            signals: [
              ...(state.workA
                ? [
                    {
                      actor: "a",
                      room: "Design",
                      state: "working" as const,
                      work: "w1",
                    },
                  ]
                : []),
              ...(state.workBInResearch
                ? [
                    {
                      actor: "a",
                      room: "Research",
                      state: "working" as const,
                      work: "wb",
                    },
                  ]
                : []),
            ],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        visible: state.visible,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: state.snapshotActorIds,
        refreshDesks: () =>
          new Promise<boolean>((resolve) => {
            resolveRefresh = resolve;
          }),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let nav!: ReturnType<typeof useNavigate>;
  let loc!: ReturnType<typeof useLocation>;
  const splitCommits: Array<{ storeRoom: string | null; hash: string }> = [];
  const layoutInconsistencies: Array<{
    hash: string;
    storeRoom: string | null;
    hasCard: boolean;
    selected: string | null;
  }> = [];
  let recordLayoutMismatch = false;
  function Harness() {
    nav = useNavigate();
    loc = useLocation();
    const cur = store.get();
    if (cur.roomId === "Research" && loc.hash.includes("room=Design")) {
      splitCommits.push({ storeRoom: cur.roomId ?? null, hash: loc.hash });
    }
    useLayoutEffect(() => {
      if (!recordLayoutMismatch) return;
      const liveStore = store.get();
      const lastScene = stage.updateScene.mock.calls.at(-1)?.[0] as
        | { selected?: string | null }
        | undefined;
      const hasCard = Boolean(screen.queryByTestId("tower-card"));
      const selectedKey = lastScene?.selected ?? null;
      if (
        loc.hash.includes("room=Research") &&
        liveStore.roomId === "Research" &&
        (!hasCard || !selectedKey)
      ) {
        layoutInconsistencies.push({
          hash: loc.hash,
          storeRoom: liveStore.roomId ?? null,
          hasCard,
          selected: selectedKey,
        });
      }
    });
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  const tree = () => (
    <MemoryRouter initialEntries={["/t/north-r7/studio?filter=today#tower"]}>
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // P2-R7-01: Authoritative actor removal takes precedence over provisional recovery!
    fireEvent.click(button("Nova"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    // Snapshot settles WITHOUT A while roster still supplies Nova's slot:
    state.snapshotActorIds = new Set(["b"]);
    state.fresh = true;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");

    // P3-R7-01 & P3-R8-02: Cold AND warm cross-room provisional rebind never expose
    // store=Research while hash still shows Design, nor URL=Research + store=Research
    // without mounted card & 3D scene selection in parent useLayoutEffect commits!
    for (const warm of [false, true]) {
      state.snapshotActorIds = new Set(["a", "b"]);
      state.designRoomPresent = true;
      state.workBInResearch = false;
      state.ready = warm;
      state.fresh = false;
      app.rerender(tree());
      fireEvent.click(button("Nova"));
      expect(loc.hash).toBe("#tower?actor=a&room=Design");
      recordLayoutMismatch = true;
      state.designRoomPresent = false;
      state.workBInResearch = true;
      state.ready = true;
      state.fresh = true;
      app.rerender(tree());
      recordLayoutMismatch = false;
      expect(store.get()).toEqual({ actorId: "a", roomId: "Research" });
      expect(loc.hash).toBe("#tower?actor=a&room=Research");
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
    }
    expect(splitCommits).toHaveLength(0);
    expect(layoutInconsistencies).toHaveLength(0);

    // P2-R7-02: Failed visibility-restore refresh MUST clear obsolete A desk & store without
    // resurrecting Nova under a newer pending B/Research or room-only URL!
    state.designRoomPresent = true;
    state.workBInResearch = false;
    state.workA = true;
    app.rerender(tree());
    fireEvent.click(button("Nova"));
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    // Block readiness (inbox error), hide/restore, then navigate to B/Research while refresh pending:
    state.ready = false;
    state.visible = false;
    app.rerender(tree());
    state.visible = true;
    app.rerender(tree());
    act(() => {
      void nav("/t/north-r7/studio?filter=today#tower?actor=b&room=Research");
    });
    expect(loc.hash).toBe("#tower?actor=b&room=Research");
    await act(async () => {
      resolveRefresh(false);
    });
    // Obsolete Nova MUST NOT resurrect under B's URL, and store MUST NOT retain A!
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower?actor=b&room=Research");
    // Recover readiness -> Lyra opens cleanly:
    state.ready = true;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Lyra");

    // P2-R7-03: Real activity failure (`ready=false`, `runningTasks=[]`) after validated selection
    // preserves Nova's card AND preserves `{ actorId: "a", roomId: "Design" }` on 2D click!
    fireEvent.click(button("Nova"));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    // Simulate room-activity HTTP failure (`ready=false`, `workA=false` since runningTasks=[]):
    state.ready = false;
    state.workA = false;
    app.rerender(tree());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    // Clicking 2D while activity is errored preserves `{ actorId: "a", roomId: "Design" }`!
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });

    // P2-R7-04: Historical POP invalidation blocks active cross-room fallback (`wb/Research`) during warm-cache hydration!
    state.ready = true;
    state.fresh = true;
    state.workA = true;
    app.rerender(tree());
    act(() => {
      void nav("/t/north-r7/studio?filter=today#tower?actor=a&room=Design", {
        state: { studioGen: 0 },
      });
    });
    act(() => {
      void nav("/t/north-r7/studio?filter=today#tower?actor=b&room=Research");
    });
    act(() => {
      void nav("/t/north-r7/studio?filter=today#tower?actor=a&room=Design");
    });
    // Resolve w1 -> invalidates (a, Design) at gen 1:
    state.workA = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    // Back to Lyra, then start warm-cache refetch with stale cached w1 in Design:
    act(() => {
      void nav(-1);
    });
    state.workA = true;
    state.fresh = false;
    app.rerender(tree());
    // Back to invalidated Entry (a, Design, gen 0) while !fresh has stale w1:
    act(() => {
      void nav(-1);
    });
    // Delete Design and settle activity with active wb in Research (`fresh=true`):
    state.designRoomPresent = false;
    state.workA = false;
    state.workBInResearch = true;
    state.fresh = true;
    app.rerender(tree());
    // MUST reject invalidated historical (a, Design, gen 0) instead of falling back to wb/Research!
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");
  } finally {
    app.unmount();
  }
});

it("never falls back across rooms when suspended and disables See the desk until recovery (P2-R8-01, P3-R8-01)", () => {
  const store = createStudioSelectionStore({}, "north-r8-01");
  const state = {
    ready: true,
    fresh: true,
    workA: true,
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [{ name: "Nova", id: "a", outfit: "codex" }],
            // Nova is NOT a member_preview of Design, ONLY a member of Research (`rb`)!
            // Her Design presence comes strictly from running task `w1`.
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: [] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["a"],
              },
            ],
            signals: state.workA
              ? [{ actor: "a", room: "Design", state: "working", work: "w1" }]
              : [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        visible: true,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: new Set(["a"]),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    loc = useLocation();
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  const tree = () => (
    <MemoryRouter
      initialEntries={["/t/north-r8-01/studio#tower?actor=a&room=Design"]}
    >
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // Validated selection `a/Design/w1` opens with Open room -> Design and See the desk enabled.
    const card = screen.getByTestId("tower-card");
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova");
    expect(
      within(card)
        .getByRole("link", { name: "Open room" })
        .getAttribute("href"),
    ).toBe("/t/north-r8-01/rooms/Design/chat");
    const zoomBtnBefore = within(card).getByRole("button", {
      name: "See the desk",
    });
    expect(zoomBtnBefore).not.toBeDisabled();

    // Activity rejects (`ready=false`, `workA=false`): Design slot vanishes while Research slot remains!
    state.ready = false;
    state.workA = false;
    app.rerender(tree());

    const suspendedCard = screen.getByTestId("tower-card");
    expect(within(suspendedCard).getByRole("heading")).toHaveTextContent(
      "Nova",
    );
    // MUST NOT select `a/Research` in 3D scene or render Open room pointing to Research!
    const lastScene = stage.updateScene.mock.calls.at(-1)?.[0] as
      | { selected?: string | null }
      | undefined;
    expect(lastScene?.selected).toBeNull();
    expect(
      within(suspendedCard).queryByRole("link", { name: "Open room" }),
    ).toBeNull();
    // P3-R8-01: See the desk MUST be disabled with aria-disabled="true" while suspended.
    const zoomBtnSuspended = within(suspendedCard).getByRole("button", {
      name: "See the desk",
    });
    expect(zoomBtnSuspended).toBeDisabled();
    expect(zoomBtnSuspended).toHaveAttribute("aria-disabled", "true");
    // Store, URL, and 2D handoff stay aligned on `a/Design`.
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });
    expect(loc.hash).toBe("#tower?actor=a&room=Design");
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });

    // Recovery: `w1` returns -> Open room -> Design and See the desk re-enables!
    state.ready = true;
    state.workA = true;
    app.rerender(tree());
    const recoveredCard = screen.getByTestId("tower-card");
    expect(
      within(recoveredCard)
        .getByRole("link", { name: "Open room" })
        .getAttribute("href"),
    ).toBe("/t/north-r8-01/rooms/Design/chat");
    const zoomBtnRecovered = within(recoveredCard).getByRole("button", {
      name: "See the desk",
    });
    expect(zoomBtnRecovered).not.toBeDisabled();
    expect(zoomBtnRecovered).not.toHaveAttribute("aria-disabled", "true");
  } finally {
    app.unmount();
  }
});

it("unconditionally disowns suspended desks on ordinary POP and PUSH navigation across all 8 failure-order and target combinations (P2-R8-02)", () => {
  const navModes = ["POP", "PUSH"] as const;
  const targets = [
    { name: "B", hash: "#tower?actor=b&room=Research" },
    { name: "room-only rb", hash: "#tower?room=Research" },
  ] as const;
  const failureOrders = ["before-nav", "after-nav"] as const;

  for (const mode of navModes) {
    for (const target of targets) {
      for (const order of failureOrders) {
        const tenantKey = `north-r8-02-${mode}-${target.name}-${order}`;
        const store = createStudioSelectionStore({}, tenantKey);
        const state = {
          ready: true,
          fresh: true,
          workA: true,
        };
        const spy = vi.spyOn(tower, "useTower").mockImplementation(
          (_tenant, layout) =>
            ({
              building: plan(
                {
                  people: [
                    { name: "Nova", id: "a", outfit: "codex" },
                    { name: "Lyra", id: "b", outfit: "claude" },
                  ],
                  rooms: [
                    {
                      id: "Design",
                      title: "Design",
                      state: "idle",
                      members: ["a"],
                    },
                    {
                      id: "Research",
                      title: "Research",
                      state: "idle",
                      members: ["b"],
                    },
                  ],
                  signals: state.workA
                    ? [
                        {
                          actor: "a",
                          room: "Design",
                          state: "working",
                          work: "w1",
                        },
                      ]
                    : [],
                  home: "Home",
                },
                layout,
              ),
              inbox: { decisions: [] },
              online: true,
              quota: false,
              routines: 0,
              visible: true,
              ready: state.ready,
              fresh: state.fresh,
              snapshotActorIds: new Set(["a", "b"]),
            }) as unknown as ReturnType<typeof tower.useTower>,
        );

        let nav!: ReturnType<typeof useNavigate>;
        let loc!: ReturnType<typeof useLocation>;
        function Harness() {
          nav = useNavigate();
          loc = useLocation();
          return (
            <AgentTowerView
              StudioApprovalDrawer={Drawer}
              selectionStore={store}
            />
          );
        }
        const initialEntries =
          mode === "POP"
            ? [
                `/t/${tenantKey}/studio${target.hash}`,
                `/t/${tenantKey}/studio#tower?actor=a&room=Design`,
              ]
            : [`/t/${tenantKey}/studio#tower?actor=a&room=Design`];
        const tree = () => (
          <MemoryRouter
            initialEntries={initialEntries}
            initialIndex={initialEntries.length - 1}
          >
            <Routes>
              <Route path="/t/:tenantId/studio" element={<Harness />} />
            </Routes>
          </MemoryRouter>
        );
        const app = render(tree());
        try {
          // Confirm validated Nova (`a/Design/w1`) is active initially.
          expect(
            within(screen.getByTestId("tower-card")).getByRole("heading"),
          ).toHaveTextContent("Nova");
          expect(store.get()).toEqual({ actorId: "a", roomId: "Design" });

          const triggerNav = () => {
            act(() => {
              if (mode === "POP") {
                void nav(-1);
              } else {
                void nav(`/t/${tenantKey}/studio${target.hash}`);
              }
            });
          };

          if (order === "before-nav") {
            // Activity rejects BEFORE ordinary navigation (no visibility transition).
            state.ready = false;
            state.workA = false;
            app.rerender(tree());
            expect(
              within(screen.getByTestId("tower-card")).getByRole("heading"),
            ).toHaveTextContent("Nova");
            triggerNav();
          } else {
            // P3-R9-04: Block readiness (`ready=false`) across the navigation
            // transition while cached `workA` is still present, then reject
            // activity (`workA=false`) AFTER navigation.
            state.ready = false;
            app.rerender(tree());
            triggerNav();
            state.workA = false;
            app.rerender(tree());
          }

          expect(loc.hash).toBe(target.hash);
          // Obsolete Nova MUST NOT be rendered under the newer URL!
          const cardHeading =
            (screen.queryByTestId("tower-card")
              ? within(screen.getByTestId("tower-card")).getByRole("heading")
                  .textContent
              : "") ?? "";
          expect(cardHeading).not.toContain("Nova");
          // Clicking 2D MUST NEVER publish stale `a/Design`!
          fireEvent.click(screen.getByRole("link", { name: "2D" }));
          expect(store.get().actorId).not.toBe("a");
          expect(store.get().roomId).not.toBe("Design");
        } finally {
          app.unmount();
          spy.mockRestore();
        }
      }
    }
  }
});

it("finalizes same-room canonical replacement (w1 -> w2) on untagged generation-0 entries under both warm mount and PUSH with real Query refetches (P2-R9-01)", async () => {
  for (const mode of ["warm-mount", "push"] as const) {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveRefetch!: () => void;
    let fetchCount = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [
          {
            actor_id: "a",
            display_name: "Nova",
            role: "Researcher",
            runtime: { placement: {} },
          },
          {
            actor_id: "b",
            display_name: "Lyra",
            role: "Implementer",
            runtime: { placement: {} },
          },
        ],
        next_cursor: null,
      }))
      .on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [
          {
            id: "Design",
            tenant_id: tenantId,
            title: "Design",
            member_preview: [],
          },
          {
            id: "Research",
            tenant_id: tenantId,
            title: "Research",
            member_preview: [
              { actor_id: "a", display_name: "Nova" },
              { actor_id: "b", display_name: "Lyra" },
            ],
          },
        ],
        next_cursor: null,
      }))
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
        agents: [
          {
            actor_id: "a",
            avatar_key: "figure:polar_bear:BA4734",
            compacting: false,
            display_name: "Nova",
            error_streak: 0,
            role: "Researcher",
            room_id: "Design",
            state: "working",
            updated_at: "2026-12-05T10:00:00Z",
          },
          {
            actor_id: "b",
            avatar_key: "figure:band_04:698470",
            compacting: false,
            display_name: "Lyra",
            error_streak: 0,
            role: "Implementer",
            room_id: "Research",
            state: "idle",
            updated_at: "2026-12-05T10:01:00Z",
          },
        ],
        handoff_edges: [],
        studio_lighting: "day",
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        waiting: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => {
        fetchCount++;
        if (fetchCount === 1) {
          return new Promise((resolve) => {
            resolveRefetch = () =>
              resolve({
                failed_room_ids: [],
                failed_rooms: [],
                running_room_ids: ["Design"],
                running_tasks: [
                  {
                    assignee_agent_id: "a",
                    assignee_name: "Nova",
                    assignee_room_id: "Design",
                    origin_room_id: "Design",
                    status: "running",
                    task_id: "t2",
                    work_item_id: "w2",
                  },
                ],
              });
          });
        }
        return {
          failed_room_ids: [],
          failed_rooms: [],
          running_room_ids: ["Design"],
          running_tasks: [
            {
              assignee_agent_id: "a",
              assignee_name: "Nova",
              assignee_room_id: "Design",
              origin_room_id: "Design",
              status: "running",
              task_id: "t2",
              work_item_id: "w2",
            },
          ],
        };
      });

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const now = Date.now();
    client.setQueryData(
      tenantAgentsQueryKey(tenantId),
      {
        items: [
          {
            actor_id: "a",
            display_name: "Nova",
            role: "Researcher",
            runtime: { placement: {} },
          },
          {
            actor_id: "b",
            display_name: "Lyra",
            role: "Implementer",
            runtime: { placement: {} },
          },
        ],
        next_cursor: null,
      },
      { updatedAt: now },
    );
    client.setQueryData(
      tenantRoomsQueryKey(tenantId),
      {
        items: [
          {
            id: "Design",
            tenant_id: tenantId,
            title: "Design",
            member_preview: [],
          },
          {
            id: "Research",
            tenant_id: tenantId,
            title: "Research",
            member_preview: [
              { actor_id: "a", display_name: "Nova" },
              { actor_id: "b", display_name: "Lyra" },
            ],
          },
        ],
        next_cursor: null,
      },
      { updatedAt: now },
    );
    client.setQueryData(
      liveStudioSnapshotQueryKey(tenantId),
      {
        agents: [
          {
            actor_id: "a",
            avatar_key: "figure:polar_bear:BA4734",
            compacting: false,
            display_name: "Nova",
            error_streak: 0,
            role: "Researcher",
            room_id: "Design",
            state: "working",
            updated_at: "2026-12-05T10:00:00Z",
          },
          {
            actor_id: "b",
            avatar_key: "figure:band_04:698470",
            compacting: false,
            display_name: "Lyra",
            error_streak: 0,
            role: "Implementer",
            room_id: "Research",
            state: "idle",
            updated_at: "2026-12-05T10:01:00Z",
          },
        ],
        handoff_edges: [],
        studio_lighting: "day",
      },
      { updatedAt: now },
    );
    client.setQueryData(
      needsYouInboxQueryKey(tenantId),
      {
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        waiting: [],
      },
      { updatedAt: now },
    );
    // Seed cached `w1` in Design (stale on warm-mount, fresh on push before manual refetch).
    client.setQueryData(
      tenantRoomActivityQueryKey(tenantId),
      {
        failed_room_ids: [],
        failed_rooms: [],
        running_room_ids: ["Design"],
        running_tasks: [
          {
            assignee_agent_id: "a",
            assignee_name: "Nova",
            assignee_room_id: "Design",
            origin_room_id: "Design",
            status: "running",
            task_id: "t1",
            work_item_id: "w1",
          },
        ],
      },
      { updatedAt: mode === "warm-mount" ? now - 20_000 : now },
    );

    let nav!: ReturnType<typeof useNavigate>;
    let loc!: ReturnType<typeof useLocation>;
    function Harness() {
      nav = useNavigate();
      loc = useLocation();
      return <LiveStudioPage />;
    }
    const initialUrl =
      mode === "warm-mount"
        ? `/t/${tenantId}/studio#tower?actor=a&room=Design`
        : `/t/${tenantId}/studio#tower?actor=b&room=Research`;
    const app = render(
      <QueryClientProvider client={client}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[initialUrl]}>
            <Routes>
              <Route path="/t/:tenantId/studio" element={<Harness />} />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    try {
      await screen.findByTestId("agent-tower");
      if (mode === "push") {
        // Start an in-flight refetch holding cached w1, then perform an untagged PUSH (studioGen=0) to a/Design.
        void client.refetchQueries({
          queryKey: tenantRoomActivityQueryKey(tenantId),
        });
        await waitFor(() => expect(resolveRefetch).toBeTypeOf("function"));
        act(() => {
          void nav(`/t/${tenantId}/studio#tower?actor=a&room=Design`);
        });
      } else {
        await waitFor(() => expect(resolveRefetch).toBeTypeOf("function"));
      }
      // Resolve refetch replacing w1 with w2 in Design on this untagged (studioGen=0) entry!
      await act(async () => {
        resolveRefetch();
      });
      await waitFor(() => {
        const card = screen.getByTestId("tower-card");
        expect(within(card).getByRole("heading")).toHaveTextContent("Nova");
        const lastScene = stage.updateScene.mock.calls.at(-1)?.[0] as
          | { selected?: string | null }
          | undefined;
        expect(lastScene?.selected).toBeTruthy();
      });
      expect(loc.hash).toBe("#tower?actor=a&room=Design");
      // Repeating an identical refetch keeps w2 card & scene selected!
      await act(async () => {
        await client.refetchQueries({
          queryKey: tenantRoomActivityQueryKey(tenantId),
        });
      });
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
      const lastSceneAfter = stage.updateScene.mock.calls.at(-1)?.[0] as
        | { selected?: string | null }
        | undefined;
      expect(lastSceneAfter?.selected).toBeTruthy();
    } finally {
      app.unmount();
      client.clear();
    }
  }
});

it("clears cleanly when w1 completes after untagged same-station recovery instead of rebinding to a/Research, preserves lastSlot on Escape close-up exit, closes suspended overview on Escape, withholds Visit room, and disables Buy coffee/Nudge while suspended (P2-R9-01, P3-R9-01..03)", () => {
  const store = createStudioSelectionStore({}, "north-r9-all");
  const state = {
    ready: true,
    fresh: false,
    workA: true,
  };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [{ name: "Nova", id: "a", outfit: "codex" }],
            // Nova is NOT a member_preview of Design, ONLY in Research (`rb`).
            rooms: [
              { id: "Design", title: "Design", state: "idle", members: [] },
              {
                id: "Research",
                title: "Research",
                state: "idle",
                members: ["a"],
              },
            ],
            signals: state.workA
              ? [{ actor: "a", room: "Design", state: "working", work: "w1" }]
              : [],
            home: "Home",
          },
          layout,
        ),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
        visible: true,
        ready: state.ready,
        fresh: state.fresh,
        snapshotActorIds: new Set(["a"]),
      }) as unknown as ReturnType<typeof tower.useTower>,
  );

  let loc!: ReturnType<typeof useLocation>;
  function Harness() {
    loc = useLocation();
    return (
      <AgentTowerView StudioApprovalDrawer={Drawer} selectionStore={store} />
    );
  }
  // Untagged (studioGen=undefined / 0) entry!
  const tree = () => (
    <MemoryRouter
      initialEntries={["/t/north-r9-all/studio#tower?actor=a&room=Design"]}
    >
      <Routes>
        <Route path="/t/:tenantId/studio" element={<Harness />} />
      </Routes>
    </MemoryRouter>
  );
  const app = render(tree());
  try {
    // 1. Mount untagged entry with !fresh -> provisional w1 in Design; settle fresh=true -> finalizes & clears provisional!
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");
    state.fresh = true;
    app.rerender(tree());

    // 2. P3-R9-01: Enter desk close-up, exit via Escape, then fail activity -> lastSlot preserved (card stays mounted)!
    fireEvent.click(screen.getByRole("button", { name: "See the desk" }));
    expect(screen.queryByTestId("tower-card")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova");

    // Suspend via activity failure (`ready=false`, `workA=false`):
    state.ready = false;
    state.workA = false;
    app.rerender(tree());
    const suspendedCard = screen.getByTestId("tower-card");
    expect(within(suspendedCard).getByRole("heading")).toHaveTextContent(
      "Nova",
    );

    // 3. P3-R9-02: Separate Visit room link MUST be withheld while suspended!
    expect(screen.queryByRole("link", { name: /Chats|Visit/i })).toBeNull();

    // 4. P3-R9-03: Buy coffee and Nudge MUST be disabled with aria-disabled="true" and emit 0 scene FX dispatches!
    stage.treat.mockClear();
    const coffeeBtn = within(suspendedCard).getByRole("button", {
      name: "Buy coffee",
    });
    const nudgeBtn = within(suspendedCard).getByRole("button", {
      name: "Nudge",
    });
    expect(coffeeBtn).toBeDisabled();
    expect(coffeeBtn).toHaveAttribute("aria-disabled", "true");
    expect(nudgeBtn).toBeDisabled();
    expect(nudgeBtn).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(coffeeBtn);
    fireEvent.click(nudgeBtn);
    expect(stage.treat).not.toHaveBeenCalled();

    // Recover w1 (`ready=true, fresh=true`): Buy coffee and Nudge re-enable cleanly!
    state.ready = true;
    state.workA = true;
    app.rerender(tree());
    const recoveredCard = screen.getByTestId("tower-card");
    const coffeeRecovered = within(recoveredCard).getByRole("button", {
      name: "Buy coffee",
    });
    const nudgeRecovered = within(recoveredCard).getByRole("button", {
      name: "Nudge",
    });
    expect(coffeeRecovered).not.toBeDisabled();
    expect(nudgeRecovered).not.toBeDisabled();
    fireEvent.click(coffeeRecovered);
    expect(stage.treat).toHaveBeenCalledTimes(1);

    // 5. P2-R9-01 (second repro): After untagged same-station recovery, completing w1 in Design
    //    MUST clear cleanly instead of rebinding to `a/Research`!
    state.workA = false;
    app.rerender(tree());
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(store.get()).toEqual({ actorId: null, roomId: null });
    expect(loc.hash).toBe("#tower");
    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(store.get()).toEqual({ actorId: null, roomId: null });

    // 6. P3-R9-02: Suspended overview selection MUST dismiss cleanly on Escape!
    app.unmount();
    state.ready = true;
    state.fresh = true;
    state.workA = true;
    const overviewApp = render(
      <MemoryRouter initialEntries={["/t/north-r9-all/studio#tower"]}>
        <Routes>
          <Route path="/t/:tenantId/studio" element={<Harness />} />
        </Routes>
      </MemoryRouter>,
    );
    try {
      fireEvent.click(button("Nova'1"));
      expect(
        within(screen.getByTestId("tower-card")).getByRole("heading"),
      ).toHaveTextContent("Nova");
      state.ready = false;
      state.workA = false;
      overviewApp.rerender(
        <MemoryRouter initialEntries={["/t/north-r9-all/studio#tower"]}>
          <Routes>
            <Route path="/t/:tenantId/studio" element={<Harness />} />
          </Routes>
        </MemoryRouter>,
      );
      expect(screen.getByTestId("tower-card")).toBeVisible();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("tower-card")).toBeNull();
      expect(store.get()).toEqual({ actorId: null, roomId: null });
      expect(loc.hash).toBe("#tower");
    } finally {
      overviewApp.unmount();
    }
  } finally {
    app.unmount();
  }
});

it("persists global Office Bots <-> Music Minis (81) mode, supports live 81 picker swaps, and clears cleanly on sign-out", () => {
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout, clothes, _simple, figures = {}) => {
      const figure = figures.a ?? "beat_12";
      const building = plan(
        {
          people: [
            {
              name: "Nova",
              id: "a",
              outfit: clothes.a ?? "codex",
              avatarKey: `figure:${figure}:C5AFDC`,
              figure,
            },
          ],
          rooms: [
            { id: "Design", title: "Design", state: "working", members: ["a"] },
          ],
          signals: [
            { actor: "a", room: "Design", state: "working", task: "t1" },
          ],
          home: "Home",
        },
        layout,
      );
      return {
        building,
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
      } as unknown as ReturnType<typeof tower.useTower>;
    },
  );

  const view = () => (
    <MemoryRouter initialEntries={["/t/north/studio#tower"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
        />
      </Routes>
    </MemoryRouter>
  );
  const { unmount } = render(view());
  try {
    // 1. Toggle global mode Bots -> Music Minis (81) and verify persistence + scene prop.
    expect(screen.getByTestId("agent-tower")).toHaveAttribute(
      "data-character-mode",
      "bots",
    );
    fireEvent.click(screen.getByTestId("tower-mode-minis"));
    expect(screen.getByTestId("agent-tower")).toHaveAttribute(
      "data-character-mode",
      "minis",
    );
    expect(readCharacterMode("north")).toBe("minis");
    expect(stage.updateScene.mock.calls.at(-1)?.[0].characterMode).toBe(
      "minis",
    );

    // 2. Open agent card and inspect 81 Music Minis sprite picker tab (default open in minis mode).
    click("Nova");
    click("Change outfit");
    const grid = screen.getByTestId("tower-figure-grid");
    expect(within(grid).getAllByRole("button")).toHaveLength(81);

    // 2b. Preview badge number matches the highlighted grid tile label 1:1 (#39 === #39).
    const previewNum = screen.getByTestId(
      "tower-figure-preview-number",
    ).textContent;
    const selectedTile = within(grid).getByRole("button", { pressed: true });
    expect(previewNum).toBe("#39");
    expect(selectedTile).toHaveAttribute("data-figure-id", "beat_12");
    expect(selectedTile).toHaveTextContent("#39");

    // 2c. Search matches #39, 39, beat_12, 12, and Sunshine cleanly.
    const search = screen.getByTestId("tower-figure-search");
    for (const term of ["#39", "39", "beat_12", "12", "Sunshine"]) {
      fireEvent.change(search, { target: { value: term } });
      const matchingIds = within(screen.getByTestId("tower-figure-grid"))
        .getAllByRole("button")
        .map((el) => el.getAttribute("data-figure-id"));
      expect(matchingIds).toContain("beat_12");
    }
    fireEvent.change(search, { target: { value: "" } });

    // 3. Family filter pills narrow to 27 each.
    fireEvent.click(screen.getByTestId("tower-figure-family-band"));
    expect(
      within(screen.getByTestId("tower-figure-grid")).getAllByRole("button"),
    ).toHaveLength(27);
    fireEvent.click(screen.getByTestId("tower-figure-family-beat"));
    expect(
      within(screen.getByTestId("tower-figure-grid")).getAllByRole("button"),
    ).toHaveLength(27);
    fireEvent.click(screen.getByTestId("tower-figure-family-note"));
    expect(
      within(screen.getByTestId("tower-figure-grid")).getAllByRole("button"),
    ).toHaveLength(27);
    fireEvent.click(screen.getByTestId("tower-figure-family-all"));
    expect(
      within(screen.getByTestId("tower-figure-grid")).getAllByRole("button"),
    ).toHaveLength(81);

    // 4. Instant search by ID & name and click a new figure -> live scene slot updates immediately.
    fireEvent.change(search, { target: { value: "Acoustic Guitar" } });
    const matchBtn = within(screen.getByTestId("tower-figure-grid")).getByRole(
      "button",
    );
    expect(matchBtn).toHaveAttribute("data-figure-id", "band_01");
    fireEvent.click(matchBtn);

    expect(readFigureOverrides("north")).toEqual({ a: "band_01" });
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();
    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots[0]?.figure).toBe(
      "band_01",
    );

    // 5. Switch to Office Bots mode -> picker shows quick 1-click switch CTA back to Minis.
    fireEvent.click(screen.getByTestId("tower-mode-bots"));
    expect(screen.getByTestId("tower-picker-switch-minis")).toBeVisible();
    fireEvent.click(screen.getByTestId("tower-picker-switch-minis"));
    expect(readCharacterMode("north")).toBe("minis");

    // 6. Sign-out clears both global characterMode and figure overrides cleanly.
    clearLocalAuthenticatedStorage();
    expect(readCharacterMode("north")).toBe("bots");
    expect(readFigureOverrides("north")).toEqual({});
  } finally {
    unmount();
  }
});

it("launches 1-click 81 Gallery from Tower HUD, suspends the stage without jumping floors, and returns cleanly on Escape", async () => {
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: [
          {
            name: "Nova",
            id: "a",
            outfit: clothes.a ?? "codex",
            avatarKey: "figure:beat_12:C5AFDC",
            figure: "beat_12",
          },
        ],
        rooms: [
          { id: "Design", title: "Design", state: "working", members: ["a"] },
        ],
        signals: [{ actor: "a", room: "Design", state: "working", task: "t1" }],
        home: "Home",
      },
      layout,
    );
    return {
      building,
      inbox: { decisions: [] },
      online: true,
      quota: false,
      routines: 0,
      visible: true,
      ready: true,
      fresh: true,
      inboxReady: true,
      refreshDesks: vi.fn().mockResolvedValue(true),
    } as unknown as ReturnType<typeof tower.useTower>;
  });

  const { unmount } = render(
    <MemoryRouter initialEntries={["/t/north/studio#tower"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
        />
      </Routes>
    </MemoryRouter>,
  );
  try {
    // Launch 1-click 81 Gallery directly from overview (0 floor jumps!).
    fireEvent.click(screen.getByTestId("tower-81-gallery-button"));
    expect(stage.updateScene.mock.calls.at(-1)?.[0].pocket.suspended).toBe(
      true,
    );
    expect(stage.updateScene.mock.calls.at(-1)?.[0].focus.floor).toBeNull();
    expect(
      await screen.findByRole("slider", { name: "Group portrait" }),
    ).toBeVisible();

    // Close returns cleanly to Tower overview and unsuspends stage.
    fireEvent.click(screen.getByRole("button", { name: "Close album" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("slider", { name: "Group portrait" }),
      ).toBeNull(),
    );
    expect(stage.updateScene.mock.calls.at(-1)?.[0].pocket.suspended).toBe(
      false,
    );
    expect(stage.updateScene.mock.calls.at(-1)?.[0].focus.floor).toBeNull();
  } finally {
    unmount();
  }
});

it("resets 81 Figure Picker back to derived default for agents without server avatarKey and never leaks into linger.agent-avatar-keys", () => {
  const actorId = "agent-no-server-key";
  const derivedAppearance = agentAvatarAppearance(
    resolveAgentAvatarKey({ actorId, name: "Echo" }),
  );
  expect(derivedAppearance.kind).toBe("figure");
  const defaultFigure =
    derivedAppearance.kind === "figure" ? derivedAppearance.figure : "band_01";
  const customFigure = defaultFigure === "band_01" ? "beat_02" : "band_01";

  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout, clothes, simple, figures = {}) => {
      const input = adapt({
        agents: [
          {
            agent_management_id: "mgmt-echo",
            actor: { id: actorId, display_name: "Echo" },
            direct_room_id: "direct-echo",
          },
        ] as unknown as Parameters<typeof adapt>[0]["agents"],
        rooms: [
          {
            id: "Design",
            name: "Design",
            kind: "room",
            member_preview: [
              { id: actorId, kind: "agent", display_name: "Echo" },
            ],
          },
        ] as unknown as Parameters<typeof adapt>[0]["rooms"],
        activity: {
          runningRoomIds: ["Design"],
          runningTasks: [
            {
              assignee_agent_id: "mgmt-echo",
              room_id: "Design",
              title: "Sculpting",
            },
          ] as unknown as Parameters<
            typeof adapt
          >[0]["activity"]["runningTasks"],
          failedRooms: [],
          failedRoomIds: [],
        },
        inbox: {
          decisions: [],
          waiting_work_items: [],
          herdr_terminals: [],
          due_tracking_items: [],
          counts: { needs_you: 0, snoozed: 0 },
        } as unknown as Parameters<typeof adapt>[0]["inbox"],
        clothes,
        figures,
        simple,
        home: "Home",
        fallback: "Assistant",
        untitled: "Room",
      });
      return {
        building: plan(input, layout),
        inbox: { decisions: [] },
        online: true,
        quota: false,
        routines: 0,
      } as unknown as ReturnType<typeof tower.useTower>;
    },
  );

  const view = () => (
    <MemoryRouter initialEntries={["/t/north/studio#tower"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={<AgentTowerView StudioApprovalDrawer={Drawer} />}
        />
      </Routes>
    </MemoryRouter>
  );

  const first = render(view());
  try {
    // 1. Initial derived default figure (no roster/server avatarKey).
    fireEvent.click(screen.getByTestId("tower-mode-minis"));
    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots[0]?.figure).toBe(
      defaultFigure,
    );

    click("Echo'1");
    click("Change outfit");
    const grid = screen.getByTestId("tower-figure-grid");
    expect(within(grid).getByRole("button", { pressed: true })).toHaveAttribute(
      "data-figure-id",
      defaultFigure,
    );
    expect(screen.queryByRole("button", { name: "Default" })).toBeNull();

    // 2. Select custom Music Mini -> updates stage, preview, and tenant-scoped preference only.
    const customBtn = grid.querySelector<HTMLButtonElement>(
      `button[data-figure-id="${customFigure}"]`,
    );
    expect(customBtn).not.toBeNull();
    fireEvent.click(customBtn!);

    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots[0]?.figure).toBe(
      customFigure,
    );
    expect(
      within(screen.getByTestId("tower-figure-grid")).getByRole("button", {
        pressed: true,
      }),
    ).toHaveAttribute("data-figure-id", customFigure);
    expect(readFigureOverrides("north")).toEqual({ [actorId]: customFigure });
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();

    // 3. Click Default -> clears override, reverts both stage and picker to exact derived default, hides Default.
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    expect(readFigureOverrides("north")).toEqual({});
    expect(
      localStorage.getItem("lingerx:tower:outfits:figures:north"),
    ).toBeNull();
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();
    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots[0]?.figure).toBe(
      defaultFigure,
    );
    expect(
      within(screen.getByTestId("tower-figure-grid")).getByRole("button", {
        pressed: true,
      }),
    ).toHaveAttribute("data-figure-id", defaultFigure);
    expect(screen.queryByRole("button", { name: "Default" })).toBeNull();

    // 4. Re-select custom figure, then sign out -> zero override survives and remount restores derived default.
    const customBtnAgain = screen
      .getByTestId("tower-figure-grid")
      .querySelector<HTMLButtonElement>(
        `button[data-figure-id="${customFigure}"]`,
      );
    expect(customBtnAgain).not.toBeNull();
    fireEvent.click(customBtnAgain!);
    expect(readFigureOverrides("north")).toEqual({ [actorId]: customFigure });
    expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();
  } finally {
    first.unmount();
  }

  clearLocalAuthenticatedStorage();
  expect(
    localStorage.getItem("lingerx:tower:outfits:figures:north"),
  ).toBeNull();
  expect(localStorage.getItem("linger.agent-avatar-keys")).toBeNull();
  expect(readFigureOverrides("north")).toEqual({});

  const second = render(view());
  try {
    expect(stage.updateScene.mock.calls.at(-1)?.[0].plan.slots[0]?.figure).toBe(
      defaultFigure,
    );
  } finally {
    second.unmount();
  }
});
