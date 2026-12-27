import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  cleanup,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { openVenue } from "./venue";
import PocketTheatre from "./theatre";

vi.mock("./venue", () => ({
  cast: ["band_01", "beat_12", "note_01"],
  openVenue: vi.fn(),
}));

function mount() {
  const controller = { act: vi.fn(), dispose: vi.fn(), configure: vi.fn() };
  const release = vi.fn();
  vi.mocked(openVenue).mockImplementation(
    (_canvas, _film, _guest, _current, ready) => {
      ready("live", controller);
      return release;
    },
  );
  const close = vi.fn();
  const props = {
    guest: "beat_12",
    season: "spring",
    onClose: close,
    reduce: false,
  } as const;
  const view = render(<PocketTheatre {...props} />);
  return { controller, release, close, props, ...view };
}
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each(["live", "film"] as const)(
  "keeps a focused notification or theatre control when %s becomes ready",
  (mode) => {
    const ready = vi.mocked(openVenue).mockImplementationOnce(() => vi.fn());
    render(
      <div role="dialog">
        <button type="button">Back to desk</button>
        <PocketTheatre
          guest="beat_12"
          season="spring"
          reduce
          onClose={vi.fn()}
        />
      </div>,
    );
    const back = screen.getByRole("button", { name: "Back to desk" });
    const controller = { act: vi.fn(), dispose: vi.fn(), configure: vi.fn() };
    const publish = ready.mock.calls[0]![4];
    back.focus();
    act(() => publish(mode, controller));
    expect(back).toHaveFocus();
    const exit = screen.getByRole("button", { name: "Leave the theatre" });
    exit.focus();
    act(() => publish(mode === "live" ? "film" : "live", controller));
    expect(exit).toHaveFocus();
  },
);

it.each(["live", "film"] as const)(
  "hands keyboard control from the native dialog to the ready %s surface",
  (mode) => {
    const venue = vi.mocked(openVenue).mockImplementationOnce(() => vi.fn());
    render(
      <dialog open tabIndex={-1}>
        <PocketTheatre
          guest="beat_12"
          season="spring"
          reduce
          onClose={vi.fn()}
        />
      </dialog>,
    );
    const dialog = screen.getByRole("dialog");
    dialog.focus();
    expect(dialog).toHaveFocus();
    const controller = { act: vi.fn(), dispose: vi.fn(), configure: vi.fn() };
    act(() => venue.mock.calls[0]![4](mode, controller));
    const surface = screen.getByRole("button", {
      name: mode === "live" ? "Pocket Ensemble" : /3D is unavailable/,
    });
    expect(surface).toHaveFocus();
    if (mode === "live") {
      fireEvent.keyDown(surface, { code: "Space" });
      expect(controller.act).toHaveBeenCalledWith("toggle", expect.any(Number));
    } else {
      fireEvent.click(surface);
      expect(controller.act).toHaveBeenCalledWith("toggle", undefined);
    }
  },
);

it("passes focus from a discarded live surface to the film control", () => {
  const { controller } = mount();
  const publish = vi.mocked(openVenue).mock.calls[0]![4];
  act(() => publish("film", controller));
  expect(
    screen.getByRole("button", { name: /3D is unavailable/ }),
  ).toHaveFocus();
});

it("does not take focus from another dialog when a live stage becomes a film", () => {
  const { controller } = mount();
  render(<dialog open tabIndex={-1} aria-label="Another dialog" />);
  const other = screen.getByRole("dialog", { name: "Another dialog" });
  other.focus();
  act(() => vi.mocked(openVenue).mock.calls[0]![4]("film", controller));
  expect(other).toHaveFocus();
});
it("offers just the theatre exit to voice control without moving stage focus", () => {
  const { container, close } = mount();
  const exit = screen.getByRole("button", { name: "Leave the theatre" });
  expect(screen.getByRole("button", { name: "Pocket Ensemble" })).toHaveFocus();
  const targets = container.querySelectorAll("[data-voice-close]");
  expect(targets).toHaveLength(1);
  expect(targets[0]).toBe(exit);
  fireEvent.click(exit);
  expect(close).toHaveBeenCalledOnce();
});
it("keeps the player across season, motion, and callback changes while updating controls", async () => {
  const { controller, release, close, props, rerender, unmount } = mount();
  const changed = vi.fn();
  await waitFor(() =>
    expect(screen.getByText(/Leading tonight/)).toHaveTextContent("Sunshine"),
  );
  expect(screen.getByRole("button", { name: "Original" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(controller.act).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Lantern Festival" }));
  expect(controller.configure).toHaveBeenLastCalledWith({
    season: "spring",
    muted: false,
    reduced: false,
  });
  rerender(
    <PocketTheatre {...props} season="winter" reduce onClose={changed} />,
  );
  expect(openVenue).toHaveBeenCalledTimes(1);
  expect(release).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Winter Jubilee" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Less motion" })).toBeDisabled();
  expect(controller.configure).toHaveBeenLastCalledWith({
    season: "winter",
    muted: false,
    reduced: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Original" }));
  expect(controller.configure).toHaveBeenLastCalledWith({
    season: undefined,
    muted: false,
    reduced: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Leave the theatre" }));
  expect(controller.dispose).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  unmount();
  expect(release).toHaveBeenCalledOnce();
});
it("scopes shortcuts to the theatre, leaving Escape and native button activation to their owners", () => {
  const { controller, unmount } = mount();
  const surface = screen.getByRole("button", { name: "Pocket Ensemble" });
  expect(surface).toHaveFocus();
  expect(surface).toHaveAccessibleDescription(
    /Acoustic Guitar.*Sunshine.*Headphone Note/,
  );
  for (const code of [
    "Digit1",
    "Numpad2",
    "Digit3",
    "ArrowLeft",
    "ArrowRight",
    "KeyT",
    "Space",
  ])
    fireEvent.keyDown(surface, { code });
  expect(controller.act.mock.calls.map(([action]) => action)).toEqual([
    0,
    1,
    2,
    "back",
    "forward",
    "listen",
    "toggle",
  ]);
  controller.act.mockClear();
  expect(fireEvent.keyDown(surface, { code: "Escape" })).toBe(true);
  fireEvent.keyDown(surface, { code: "KeyR", ctrlKey: true });
  fireEvent.keyDown(surface, { code: "Digit1", repeat: true });
  fireEvent.keyDown(window, { code: "Space" });
  fireEvent.keyDown(screen.getByRole("button", { name: "Reset" }), {
    code: "Enter",
  });
  expect(controller.act).not.toHaveBeenCalled();
  unmount();
  fireEvent.keyDown(surface, { code: "KeyR" });
  expect(controller.act).not.toHaveBeenCalled();
});

it("offers touch instructions without disabling a connected keyboard", () => {
  const media = window.matchMedia("(pointer: coarse), (hover: none)");
  const changes = new EventTarget();
  media.addEventListener = changes.addEventListener.bind(changes);
  media.removeEventListener = changes.removeEventListener.bind(changes);
  let touch = true;
  Object.defineProperty(media, "matches", { get: () => touch });
  const query = vi.spyOn(window, "matchMedia").mockReturnValue(media);
  const { controller } = mount();
  expect(query).toHaveBeenCalledWith("(pointer: coarse), (hover: none)");
  const surface = screen.getByRole("button", { name: "Pocket Ensemble" });
  expect(surface).toHaveAccessibleDescription(
    /Drag the red handle.*tap Acoustic Guitar/,
  );
  expect(surface).not.toHaveAttribute("aria-keyshortcuts");
  expect(
    screen.getByRole("region", { name: "Pocket Ensemble" }),
  ).toHaveTextContent("Drag the red handle. Tap a face for a solo.");
  expect(screen.getByRole("button", { name: "Guitar" })).not.toHaveAttribute(
    "aria-keyshortcuts",
  );
  for (const code of ["Digit1", "ArrowRight", "KeyT"])
    fireEvent.keyDown(surface, { code });
  expect(controller.act.mock.calls.map(([action]) => action)).toEqual([
    0,
    "forward",
    "listen",
  ]);
  touch = false;
  act(() => {
    changes.dispatchEvent(new Event("change"));
  });
  expect(screen.getByRole("button", { name: /^1\s*Guitar$/ })).toHaveAttribute(
    "aria-keyshortcuts",
    "1",
  );
  expect(surface).toHaveAccessibleDescription(/left and right arrow keys/);
  expect(openVenue).toHaveBeenCalledOnce();
});

it("keeps the sound repair action distinct from mute and reduced motion", () => {
  const { controller } = mount();
  const button = (name: string) => screen.getByRole("button", { name });
  expect(button("Test sound")).toBeVisible();
  const publish = vi.mocked(openVenue).mock.calls[0]![5];
  act(() => publish({ playing: true, started: true, direct: false }));
  const restore = button("Restore sound");
  expect(restore).toHaveAttribute("aria-keyshortcuts", "T");
  fireEvent.click(restore);
  expect(controller.act).toHaveBeenCalledWith("listen", undefined);
  fireEvent.click(button("Mute"));
  expect(button("Unmute")).toBeVisible();
  fireEvent.click(button("Unmute"));
  fireEvent.click(button("Less motion"));
  expect(button("Less motion")).toHaveAttribute("aria-pressed", "true");
  expect(controller.configure).toHaveBeenLastCalledWith(
    expect.objectContaining({ reduced: true, muted: false }),
  );
  fireEvent.click(button("Less motion"));
  expect(button("Less motion")).toHaveAttribute("aria-pressed", "false");
});

it.each([
  ["Restore sound", true],
  ["Test sound", false],
] as const)("replaces %s with Muted on the live stage", (label, playing) => {
  const { controller } = mount();
  const publish = vi.mocked(openVenue).mock.calls[0]![5];
  act(() => publish({ playing, started: true, direct: false }));
  const button = (name: string) => screen.getByRole("button", { name });
  const helper = button(label);
  fireEvent.click(button("Mute"));
  try {
    expect(button("Muted")).toBe(helper);
    expect(helper).toHaveAttribute("title", "Muted");
    expect(helper).toHaveAttribute("aria-keyshortcuts", "T");
    expect(button("Unmute")).toHaveAttribute("aria-keyshortcuts", "M");
    fireEvent.click(helper);
    fireEvent.keyDown(helper, { code: "KeyT" });
    expect(controller.act.mock.calls.map(([action]) => action)).toEqual([
      "listen",
      "listen",
    ]);
    expect(controller.configure).toHaveBeenLastCalledWith(
      expect.objectContaining({ muted: true }),
    );
  } finally {
    fireEvent.click(button("Unmute"));
  }
  expect(button(label)).toBe(helper);
  expect(controller.configure).toHaveBeenLastCalledWith(
    expect.objectContaining({ muted: false }),
  );
});
