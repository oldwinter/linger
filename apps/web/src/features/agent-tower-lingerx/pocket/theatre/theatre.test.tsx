import {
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
