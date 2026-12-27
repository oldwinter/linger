import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import AgentTowerView from "../agent-tower-view";
import { plan, type Signal } from "../plan";
import { readStowed } from "../preferences";
import * as tower from "../use-tower";
import { openVenue } from "./theatre/venue";

const stage = vi.hoisted(() => ({
  update: vi.fn(),
  events: undefined as
    | { pocket: (target: "desk" | "cabinet" | "album" | "theatre") => void }
    | undefined,
}));
vi.mock("../stage-controller", () => ({
  AgentTowerStageController: class {
    constructor(_host: HTMLElement, events: typeof stage.events) {
      stage.events = events;
    }
    bind(_key: string, el: HTMLElement | null) {
      if (el) el.hidden = false;
    }
    updateScene = stage.update;
    interact() {}
    preview() {}
    dispose() {}
  },
}));
vi.mock("./theatre/venue", () => ({
  cast: ["band_01", "beat_12", "note_01"],
  openVenue: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  stage.update.mockClear();
  localStorage.removeItem("lingerx:tower:stowed:north");
});

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const scene = () => stage.update.mock.calls.at(-1)![0];
const task: Signal = {
  actor: "a",
  room: "launch",
  state: "working",
  task: "A",
};

function mount() {
  const refreshDesks = vi.fn().mockResolvedValue(true);
  const state = { signals: [task], pending: false, canReview: true };
  vi.spyOn(tower, "useTower").mockImplementation(
    (_tenant, layout) =>
      ({
        building: plan(
          {
            people: [
              {
                name: "Nova",
                id: "a",
                outfit: "codex",
                avatarKey: "figure:beat_12:C5AFDC",
                figure: "beat_12",
              },
            ],
            rooms: ["launch", "design"].map((id) => ({
              id,
              title: id,
              members: ["a"],
              state: "idle",
            })),
            signals: state.signals,
            home: "Home",
          },
          layout,
        ),
        inbox: {
          decisions: state.pending
            ? [
                {
                  decision_id: "d",
                  room_id: "design",
                  card: {
                    status: "pending",
                    requester: { id: "a" },
                    title: "Private decision",
                  },
                },
              ]
            : [],
        },
        canReview: state.canReview,
        refreshDesks,
        online: true,
        routines: 0,
        quota: false,
      }) as unknown as ReturnType<typeof tower.useTower>,
  );
  const view = () => (
    <MemoryRouter initialEntries={["/t/north/studio"]}>
      <Routes>
        <Route
          path="/t/:tenantId/studio"
          element={
            <AgentTowerView
              StudioApprovalDrawer={({ agent }) => (
                <div role="dialog">{agent.room_id}</div>
              )}
            />
          }
        />
      </Routes>
    </MemoryRouter>
  );
  const app = render(view());
  click("Nova'1");
  return {
    state,
    refresh: () => app.rerender(view()),
    refreshDesks,
    unmount: app.unmount,
  };
}

it("uses live raycast callbacks, suspends the tower, and returns to the original task after renumbering", async () => {
  const release = vi.fn();
  vi.mocked(openVenue).mockImplementation(
    (_canvas, _film, _guest, _current, ready) => {
      ready("live", { act: vi.fn(), dispose: vi.fn(), configure: vi.fn() });
      return release;
    },
  );
  const { state, refresh, refreshDesks, unmount } = mount();
  try {
    const first = stage.events!;
    act(() => first.pocket("desk"));
    expect(scene().pocket).toEqual({
      closeup: "desk",
      figure: "beat_12",
      suspended: false,
    });
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
    click("Put away");
    expect(scene().pocket.figure).toBeUndefined();
    expect(readStowed("north")).toEqual(new Set(["a"]));
    click("Back to card");
    click("Nova'2 · design");
    click("See the desk");
    click("Show figure");
    click("Back to card");
    click("Nova'1 · launch");
    click("Visit 1F");
    expect(scene().focus.floor).toBe(1);
    act(() => first.pocket("cabinet"));
    expect(scene().pocket.closeup).toBe("cabinet");
    act(() => first.pocket("album"));
    expect(scene().pocket.suspended).toBe(true);
    const photo = await screen.findByRole("slider", { name: "Group portrait" });
    expect(photo).toHaveAttribute("aria-valuenow", "80");
    click("Acoustic Guitar");
    click("Play with Acoustic Guitar");
    await screen.findByRole("button", { name: "Leave the theatre" });
    expect(vi.mocked(openVenue).mock.calls.at(-1)?.[2]).toBe("band_01");
    state.signals = [
      task,
      { ...task, room: "design", state: "needs_you", task: "B", decision: "d" },
    ];
    state.pending = true;
    refresh();
    expect(screen.getByRole("dialog")).toHaveTextContent("New review waiting");
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "Private decision",
    );
    click("Back to desk");
    const card = await screen.findByTestId("tower-card");
    expect(refreshDesks).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(scene().pocket).toMatchObject({
      figure: "beat_12",
      suspended: false,
    });
    expect(within(card).getByRole("heading")).toHaveTextContent("Nova'2");
    expect(within(card).getByRole("link")).toHaveAttribute(
      "href",
      "/t/north/rooms/launch/chat",
    );
    expect(button("Visit 1F")).toHaveFocus();
    expect(screen.queryByRole("dialog")).toBeNull();
    click("Nova'1 · design");
    click("Handle now");
    expect(screen.getByRole("dialog")).toHaveTextContent("design");
    state.canReview = false;
    refresh();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Handle now" })).toBeNull();
  } finally {
    unmount();
  }
});

it("leaves a failed refresh at the overview without reopening the previous desk", async () => {
  const { refreshDesks, unmount } = mount();
  try {
    refreshDesks.mockRejectedValueOnce(new Error("offline"));
    click("Visit 1F");
    click("See the cabinet");
    click("Back to desk");
    await waitFor(() =>
      expect(button("All")).toHaveAttribute("aria-pressed", "true"),
    );
    expect(scene().selected).toBeNull();
    expect(screen.queryByTestId("tower-card")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    unmount();
  }
});

it("does not pull the visitor back after they cancel a slow return", async () => {
  const { refreshDesks, unmount } = mount();
  try {
    let finish!: (value: boolean) => void;
    refreshDesks.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    click("Visit 1F");
    click("Back to desk");
    click("Back to tower");
    click("Nova'2");
    await act(async () => finish(true));
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveTextContent("Nova'2");
  } finally {
    unmount();
  }
});
