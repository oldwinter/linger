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
vi.mock("../stage-controller", async (original) => {
  const actual = await original<typeof import("../stage-controller")>();
  return {
    ...actual,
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
      reset() {}
      dispose() {}
    },
  };
});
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
  const resolved: (() => void)[] = [];
  const state = {
    signals: [task],
    pending: false,
    related: false,
    canReview: true,
    visible: true,
    inboxReady: true,
  };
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
          decisions: [
            ...(state.pending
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
              : []),
            ...(state.related
              ? [
                  {
                    decision_id: "r",
                    room_id: "work-room",
                    alter_ego_task_id: "A",
                    card: { status: "pending", title: "Private decision" },
                  },
                ]
              : []),
          ],
        },
        visible: state.visible,
        inboxReady: state.inboxReady,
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
              StudioApprovalDrawer={({
                agent,
                onDecisionResolved,
                onClose,
              }) => (
                <div role="dialog">
                  {agent.room_id}
                  <button
                    type="button"
                    onClick={() => {
                      resolved.push(() =>
                        onDecisionResolved(agent.display_name),
                      );
                      onClose();
                    }}
                  >
                    Save and leave
                  </button>
                </div>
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
    resolved,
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
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "New review waiting",
    );
    state.related = true;
    state.signals.push({ ...task, state: "needs_you", decision: "r" });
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
    expect(within(card).getByRole("heading")).toHaveAccessibleName("Nova'2");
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

it("uses the first successful inbox as a baseline even if the global album was opened first", async () => {
  const { state, refresh, unmount } = mount();
  try {
    state.inboxReady = false;
    refresh();
    fireEvent.keyDown(window, { key: "Escape" });
    click("Pocket Ensemble");
    click("See the cabinet");
    click("Group portrait");
    await screen.findByRole("slider");
    state.inboxReady = true;
    state.pending = true;
    refresh();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "New review waiting",
    );
    state.related = true;
    refresh();
    expect(screen.getByRole("dialog")).toHaveTextContent("New review waiting");
  } finally {
    unmount();
  }
});

it("ignores a resolved callback from an earlier drawer instance during another review, selection or visit", async () => {
  const { state, resolved, refresh, unmount } = mount();
  try {
    state.related = true;
    state.signals = [{ ...task, state: "needs_you", decision: "r" }];
    refresh();
    click("Handle now");
    click("Save and leave");
    click("Handle now");
    act(() => resolved[0]!());
    expect(screen.getByRole("dialog")).toHaveTextContent("work-room");
    click("Save and leave");
    click("Nova'2 · design");
    act(() => resolved[1]!());
    expect(
      within(screen.getByTestId("tower-card")).getByRole("heading"),
    ).toHaveAccessibleName("Nova'2");
    click("Nova'1 · launch");
    click("Handle now");
    click("Save and leave");
    click("Nova'2 · design");
    click("Visit 1F");
    click("See the cabinet");
    click("Group portrait");
    await screen.findByRole("slider");
    act(() => resolved[2]!());
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(scene().pocket.suspended).toBe(true);
  } finally {
    unmount();
  }
});

it.each([true, false])(
  "rechecks a close-up after hidden activity polling stops (authorized: %s)",
  async (ok) => {
    const { state, refreshDesks, refresh, unmount } = mount();
    try {
      let finish!: (value: boolean) => void;
      refreshDesks.mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
      );
      click("See the desk");
      state.signals = [];
      state.visible = false;
      refresh();
      expect(refreshDesks).not.toHaveBeenCalled();
      state.visible = true;
      refresh();
      expect(refreshDesks).toHaveBeenCalledOnce();
      expect(screen.getByRole("status")).toHaveTextContent(
        "Checking your desk",
      );
      expect(screen.queryByRole("button", { name: "Handle now" })).toBeNull();
      state.signals = [task];
      refresh();
      await act(async () => finish(ok));
      if (ok) {
        expect(scene().pocket).toMatchObject({
          closeup: "desk",
          figure: "beat_12",
          suspended: false,
        });
        expect(button("Back to card")).toHaveFocus();
      } else {
        expect(button("All")).toHaveAttribute("aria-pressed", "true");
        expect(scene().selected).toBeNull();
      }
    } finally {
      unmount();
    }
  },
);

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
    ).toHaveAccessibleName("Nova'2");
  } finally {
    unmount();
  }
});

it("keeps a second Room's pending return and review when the first refresh fails late", async () => {
  const { state, refresh, refreshDesks, unmount } = mount();
  const finish: ((ok: boolean) => void)[] = [];
  refreshDesks.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finish.push(resolve);
      }),
  );
  try {
    click("Visit 1F");
    click("Back to desk");
    click("Back to tower");
    state.pending = true;
    state.signals = [
      task,
      { ...task, room: "design", task: "B", state: "needs_you", decision: "d" },
    ];
    refresh();
    click("Nova'1");
    expect(button("Nova'1 · design")).toHaveAttribute("aria-pressed", "true");
    click("See the desk");
    click("Visit 1F");
    click("Back to desk");
    expect(refreshDesks).toHaveBeenCalledTimes(2);
    await act(async () => finish[0]!(false));
    expect(button("Back to tower")).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => finish[1]!(true));
    expect(scene().focus.room).toBe("design");
    expect(button("Nova'1 · design")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("dialog")).toBeNull();
    click("Handle now");
    expect(screen.getByRole("dialog")).toHaveTextContent("design");
  } finally {
    unmount();
  }
});
