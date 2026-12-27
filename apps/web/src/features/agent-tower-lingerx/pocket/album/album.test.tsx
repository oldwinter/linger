import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { AGENT_FIGURE_NAMES } from "@/features/rooms/members/agent-avatar";
import { figureUrl } from "../figures";
import PocketAlbum from "./album";
import { players } from "./album.messages";
import PocketMini from "./mini";
import { tile } from "./mini-atlas";
import {
  cast,
  fit,
  frame,
  height,
  leads,
  magnify,
  maxZoom,
  step,
  width,
} from "./seating";

it("matches all 81 distinct photo seats, localized players, models and calibrated atlas tiles by ID", () => {
  expect(cast).toHaveLength(81);
  expect(cast.map((s) => s.id).sort()).toEqual([...AGENT_FIGURE_NAMES].sort());
  expect(new Set(cast.map((s) => tile(s.id))).size).toBe(81);
  expect(new Set(cast.map((s) => s.row + "-" + s.seat)).size).toBe(81);
  for (const seat of cast) {
    expect(players[seat.id]).toBeDefined();
    expect(tile(seat.id)).toBeDefined();
    expect(figureUrl(seat.id)).toBeTruthy();
    expect(seat.path).toMatch(/^M.+Z$/);
    expect(seat.x).toBeGreaterThan(0);
    expect(seat.x).toBeLessThan(width);
    expect(seat.y).toBeGreaterThan(0);
    expect(seat.y).toBeLessThan(height);
  }
  expect(cast.slice(78).map((s) => s.id)).toEqual(leads);
  expect(AGENT_FIGURE_NAMES[34]).toBe("beat_12");
  expect(tile("beat_12")).toBe("25% 50%");
  expect(tile("band_27")).toBe("100% 100%");
});

it("uses one density-selected transparent sheet over a validated avatar color", () => {
  const { container, rerender } = render(
    <PocketMini figure="beat_12" color="99aabb" />,
  );
  const mini = container.firstElementChild as HTMLElement;
  expect(mini.style.backgroundColor).toBe("rgb(153, 170, 187)");
  expect(mini.style.backgroundPosition).toBe("25% 50%");
  expect(mini.style.width).toBe("32px");
  rerender(<PocketMini figure="note_01" color="invalid" size={24} />);
  expect(mini.style.backgroundColor).toBe("");
  expect(mini.style.width).toBe("24px");
  rerender(<PocketMini figure="note_28" />);
  expect(container.firstChild).toBeNull();
  expect(tile("../band_01")).toBeUndefined();
});

function openAlbum(figure?: string, guest = "note_01") {
  const onPlay = vi.fn(),
    onClose = vi.fn();
  const { unmount } = render(
    <PocketAlbum
      figure={figure}
      guest={guest}
      onPlay={onPlay}
      onClose={onClose}
    />,
  );
  const photo = screen.getByRole("slider", { name: "Group portrait" });
  const roster = screen.getByRole("button", { name: "Roster" });
  return { photo, roster, onPlay, onClose, unmount };
}

it("locates the owner at seat 80 while keeping the one-show lead independent of browsing", () => {
  const { photo, roster, onPlay, onClose, unmount } = openAlbum("beat_12");
  expect(photo).toHaveAttribute("aria-valuenow", "80");
  expect(screen.getByText("Still portrait")).toBeInTheDocument();
  fireEvent.click(roster);
  const options = within(screen.getByRole("listbox")).getAllByRole("option");
  expect(options).toHaveLength(81);
  fireEvent.click(options[0]!);
  expect(
    screen.getByRole("heading", { name: "Double Flag" }),
  ).toBeInTheDocument();
  expect(photo).toHaveAttribute("aria-valuenow", "1");
  fireEvent.click(screen.getByRole("button", { name: "Acoustic Guitar" }));
  expect(photo).toHaveAttribute("aria-valuenow", "79");
  fireEvent.click(screen.getByRole("button", { name: "Find me" }));
  expect(photo).toHaveAttribute("aria-valuenow", "80");
  expect(screen.getByText("280%")).toBeInTheDocument();
  expect(onPlay).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Play with Acoustic Guitar" }),
  );
  expect(onPlay).toHaveBeenCalledExactlyOnceWith("band_01");
  fireEvent.click(screen.getByRole("button", { name: "Close album" }));
  expect(onClose).toHaveBeenCalledOnce();
  unmount();
  openAlbum("beat_12");
  expect(
    screen.getByRole("button", { name: "Headphone Note" }),
  ).toHaveAttribute("aria-pressed", "true");
});

it("filters names, padded photo numbers and hidden figure IDs without playing or replacing the current lead", async () => {
  const { roster, photo, onPlay } = openAlbum("note_02");
  for (const term of [
    "80",
    "\u6696\u9633",
    "Sunshine",
    "BEAT_12",
    "\uff18\uff10",
  ]) {
    fireEvent.click(roster);
    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: term } });
    const choice = await screen.findByRole("option", { name: /Sunshine/ });
    expect(choice).toHaveAttribute("aria-selected", "true");
    expect(choice.textContent).not.toContain("beat_12");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(roster).toHaveFocus();
    expect(photo).toHaveAttribute("aria-valuenow", "80");
  }
  expect(
    screen.getByRole("button", { name: "Headphone Note" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(onPlay).not.toHaveBeenCalled();
});

it("highlights each of the 81 printed seats before any other result", () => {
  const { roster } = openAlbum();
  fireEvent.click(roster);
  const input = screen.getByRole("combobox");
  for (const [index, seat] of cast.entries()) {
    const number = String(index + 1);
    fireEvent.change(input, { target: { value: number } });
    const active = screen.getByRole("option", { selected: true });
    expect(input).toHaveAttribute("aria-activedescendant", active.id);
    expect(active).toHaveTextContent(players[seat.id].source);
    expect(active.textContent?.startsWith(number.padStart(2, "0"))).toBe(true);
  }
});

it.each([2, 3, 10, 11, 16, 19, 22])(
  "selects printed seat %i despite an earlier figure with the same suffix",
  (seat) => {
    const { roster, photo } = openAlbum();
    const padded = String(seat).padStart(2, "0");
    const fullWidth = padded.replace(/\d/g, (digit) =>
      String.fromCharCode(0xff10 + Number(digit)),
    );
    for (const term of [padded, fullWidth]) {
      fireEvent.click(roster);
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: term } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(photo).toHaveAttribute("aria-valuenow", String(seat));
    }
  },
);

it("respects a deliberate prefix selection and keeps full figure ID search", () => {
  const { roster, photo } = openAlbum();
  fireEvent.click(roster);
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "2" } });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(photo).toHaveAttribute("aria-valuenow", "20");
  fireEvent.click(roster);
  const search = screen.getByRole("combobox");
  fireEvent.change(search, { target: { value: "note_16" } });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(photo).toHaveAttribute("aria-valuenow", "10");
  expect(photo).toHaveAttribute("aria-valuetext", players.note_16.source);
});

it("keeps IME confirmation local, supports empty search recovery and consumes only the roster Escape", () => {
  const { roster, onClose } = openAlbum("beat_12");
  fireEvent.click(roster);
  const input = screen.getByRole("combobox");
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Guitar" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(input).toHaveFocus();
  expect(screen.getByRole("option")).toHaveTextContent("Acoustic Guitar");
  fireEvent.change(input, { target: { value: "no such musician" } });
  expect(screen.getByText("No players found")).toBeVisible();
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(input).toHaveFocus();
  expect(input).toHaveValue("");
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(screen.getByRole("option", { selected: true })).toHaveTextContent(
    "Crescent Wave",
  );
  expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
  expect(roster).toHaveFocus();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(fireEvent.keyDown(roster, { key: "Escape" })).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});

it.each([false, true])(
  "wraps both ends of the roster in the modal focus trap (notification: %s)",
  (notify) => {
    const close = vi.fn();
    const play = vi.fn();
    render(
      <ModalDialog ariaLabel="Group portrait" trapFocus onClose={close}>
        {notify && (
          <button type="button" onClick={close}>
            Back to desk
          </button>
        )}
        <PocketAlbum guest="beat_12" onClose={close} onPlay={play} />
      </ModalDialog>,
    );

    const button = (name: string) => screen.getByRole("button", { name });
    const roster = button("Roster");
    fireEvent.click(roster);
    const search = screen.getByRole("combobox");
    expect(search).toHaveFocus();
    const first = notify ? button("Back to desk") : roster;

    // jsdom has no native Tab traversal. Exercise the two transitions
    // intercepted by the real dialog, leaving interior stops to the browser.
    function expectLoop(last: HTMLElement) {
      first.focus();
      expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(
        false,
      );
      expect(last).toHaveFocus();
      expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
      expect(first).toHaveFocus();
    }

    expectLoop(search);
    for (const query of ["Guitar", "no results"]) {
      search.focus();
      fireEvent.change(search, { target: { value: query } });
      expect(fireEvent.keyDown(search, { key: "Tab" })).toBe(true);
      expectLoop(button("Clear search"));
    }
    fireEvent.click(button("Clear search"));
    expect(search).toHaveFocus();
    expectLoop(search);
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const choice = screen.getByRole("option", { selected: true });
    expect(search).toHaveAttribute("aria-activedescendant", choice.id);
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(roster).toHaveFocus();
    fireEvent.click(roster);
    const option = screen.getByRole("option", { name: /Sunshine/ });
    option.focus();
    expect(option).toHaveFocus();
    fireEvent.keyDown(option, { key: " " });
    expect(roster).toHaveFocus();
    expect(
      screen.getByRole("slider", { name: "Group portrait" }),
    ).toHaveAttribute("aria-valuenow", "80");
    expectLoop(button("Play with Sunshine"));
    expect(close).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  },
);

it("keeps the selected seat while inspecting a larger still without WebGL", () => {
  const { photo } = openAlbum("band_01");
  fireEvent.click(screen.getByRole("button", { name: "Enlarge figure" }));
  fireEvent.click(screen.getByRole("button", { name: "Next player" }));
  expect(screen.getByText("Still portrait")).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Sunshine" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show group portrait" }));
  expect(photo).toHaveAttribute("aria-valuenow", "80");
});

it("does not impersonate an unknown owner or let an arbitrary ID reach the theatre", () => {
  const { onPlay } = openAlbum("image:ABCDEF", "band_27");
  expect(screen.queryByRole("button", { name: "Find me" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Play with Sunshine" }));
  expect(onPlay).toHaveBeenCalledExactlyOnceWith("beat_12");
});

it("labels only the matching desk figure, independently of the guest and the current view", () => {
  const album = (figure?: string) => (
    <PocketAlbum
      figure={figure}
      guest="beat_12"
      onPlay={vi.fn()}
      onClose={vi.fn()}
    />
  );
  const { rerender } = render(album("beat_12"));
  const mine = () => screen.queryByText("My figure");
  const button = (name: string) => screen.getByRole("button", { name });
  expect(mine()).toBeVisible();
  fireEvent.click(button("Enlarge figure"));
  expect(mine()).toBeVisible();
  fireEvent.click(button("Previous player"));
  expect(mine()).toBeNull();
  fireEvent.click(button("Show group portrait"));
  fireEvent.click(button("Find me"));
  expect(mine()).toBeVisible();
  rerender(album("note_01"));
  expect(mine()).toBeNull();
  expect(button("Find me")).toBeVisible();
  for (const figure of ["image:upload", undefined]) {
    rerender(album(figure));
    expect(mine()).toBeNull();
    expect(screen.queryByRole("button", { name: "Find me" })).toBeNull();
  }
  rerender(album("beat_12"));
  expect(mine()).toBeVisible();
});

it("offers every portrait from one keyboard stop, leaving Escape to the parent dialog", () => {
  const { photo, onClose } = openAlbum("note_02");
  photo.focus();
  for (const [i, seat] of cast.entries()) {
    expect(photo).toHaveAttribute("aria-valuenow", String(i + 1));
    expect(photo).toHaveAttribute("aria-valuetext", players[seat.id].source);
    fireEvent.keyDown(photo, { key: "ArrowRight" });
  }
  expect(photo).toHaveFocus();
  expect(photo).toHaveAttribute("aria-valuenow", "1");
  fireEvent.keyDown(photo, { key: "ArrowUp" });
  expect(photo).toHaveAttribute("aria-valuenow", "1");
  fireEvent.keyDown(photo, { key: "End" });
  expect(photo).toHaveAttribute("aria-valuenow", "81");
  fireEvent.keyDown(photo, { key: "ArrowUp" });
  expect(cast[Number(photo.getAttribute("aria-valuenow")) - 1]?.row).toBe(6);
  fireEvent.keyDown(photo, { key: "+" });
  expect(screen.getByText("160%")).toBeInTheDocument();
  fireEvent.keyDown(photo, { key: "0" });
  expect(screen.getByText("100%")).toBeInTheDocument();
  expect(fireEvent.keyDown(photo, { key: "Escape" })).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
  expect(step(0, "ArrowLeft")).toBe(80);
});

it("keeps the pointer on the same print detail and clamps panning inside the frame", () => {
  const zoomed = magnify(fit, 2, 0.3, -0.4);
  expect(zoomed.x + 0.3 / zoomed.zoom).toBeCloseTo(0.8);
  expect(zoomed.y - 0.4 / zoomed.zoom).toBeCloseTo(0.1);
  expect(magnify(zoomed, 0.1, 1, 1)).toEqual(fit);
  expect(magnify(fit, 100, 0, 0).zoom).toBe(maxZoom);
  expect(frame(-100, 100, 2)).toEqual({ x: 0.25, y: 0.75, zoom: 2 });
});
