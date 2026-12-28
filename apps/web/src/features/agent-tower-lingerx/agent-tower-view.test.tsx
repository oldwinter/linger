import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { LiveStudioPage } from "../live-studio/live-studio-page";
import { TeamHubRuntimeProvider } from "../teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import AgentTowerView from "./agent-tower-view";
import { plan } from "./plan";
import * as tower from "./use-tower";
import type { StudioApprovalDrawer } from "../live-studio/studio-approval-drawer";
import { StrictMode, type ComponentProps } from "react";

const stage = vi.hoisted(() => ({
  fail: false,
  updateScene: vi.fn(),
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
  stage.events = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.removeItem("lingerx:tower:outfits:north");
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
      bind(_key: string, el: HTMLElement | null) {
        if (el) el.hidden = false;
      }
      updateScene = stage.updateScene;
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
    expect(screen.queryByRole("navigation")).toBeNull();
    state.decision.card.status = "resolved";
    refresh();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("navigation")).toBeVisible();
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
    expect(screen.getByRole("navigation")).toBeVisible();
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
      expect(screen.queryByRole("navigation")).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(button(name)).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByRole("navigation")).toBeVisible();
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

it("shows per-floor approval badges, jumps approvals via Next Approval button and N key, and inspects 1F without hijacking to cafe", () => {
  vi.spyOn(tower, "useTower").mockImplementation((_tenant, layout, clothes) => {
    const building = plan(
      {
        people: [
          { name: "Nova", id: "a", outfit: clothes.a ?? "codex" },
          { name: "Lyra", id: "b", outfit: clothes.b ?? "claude" },
        ],
        rooms: ["Design", "Launch", "Research"].map((title, idx) => ({
          id: title,
          title,
          state: "idle",
          members: [idx < 2 ? "a" : "b"],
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
    // Per-floor approval badges appear on 2F (Design) and 3F (Research)
    expect(screen.getByTestId("floor-approval-badge-2")).toHaveTextContent("1");
    expect(screen.getByTestId("floor-approval-badge-3")).toHaveTextContent("1");

    // Next approval button selects first approval, then N cycles to the second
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
