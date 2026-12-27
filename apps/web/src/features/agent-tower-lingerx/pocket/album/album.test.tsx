import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AGENT_FIGURE_NAMES } from "@/features/rooms/members/agent-avatar";
import { figureUrl } from "../figures";
import PocketAlbum from "./album";
import { players } from "./album.messages";
import PocketMini, { tile } from "./mini";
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
  const roster = screen.getByRole("combobox");
  return { photo, roster, onPlay, onClose, unmount };
}

it("locates the owner at seat 80 while keeping the one-show lead independent of browsing", () => {
  const { photo, roster, onPlay, onClose, unmount } = openAlbum("beat_12");
  expect(photo).toHaveAttribute("aria-valuenow", "80");
  expect(within(roster).getAllByRole("option")).toHaveLength(81);
  expect(screen.getByText("Still portrait")).toBeInTheDocument();
  fireEvent.change(roster, { target: { value: "0" } });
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

it("does not impersonate an unknown owner or let an arbitrary ID reach the theatre", () => {
  const { onPlay } = openAlbum("image:ABCDEF", "band_27");
  expect(screen.queryByRole("button", { name: "Find me" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Play with Sunshine" }));
  expect(onPlay).toHaveBeenCalledExactlyOnceWith("beat_12");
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
