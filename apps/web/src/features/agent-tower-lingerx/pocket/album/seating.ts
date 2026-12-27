import type { players } from "./album.messages";
import seats from "./seats.json";

export const width = 7680;
export const height = 4800;
export type Player = keyof typeof players;
export const leads: readonly Player[] = ["band_01", "beat_12", "note_01"];

// The photo has its own order. Coordinates and silhouettes use the full
// print's pixel space, even while the lighter cover is on screen.
export const cast = seats as ((typeof seats)[number] & { id: Player })[];
export type Seat = (typeof cast)[number];

export function step(index: number, key: string) {
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return cast.length - 1;
    case "ArrowLeft":
      return (index + cast.length - 1) % cast.length;
    case "ArrowRight":
      return (index + 1) % cast.length;
    case "ArrowUp":
    case "ArrowDown": {
      const current = cast[index]!;
      const row = current.row + (key === "ArrowUp" ? -1 : 1);
      let nearest = index;
      let distance = Infinity;
      cast.forEach((seat, i) => {
        const dx = Math.abs(seat.x - current.x);
        if (seat.row === row && dx < distance) {
          nearest = i;
          distance = dx;
        }
      });
      return nearest;
    }
  }
}

export const maxZoom = 8;
export const fit = { x: 0.5, y: 0.5, zoom: 1 };
export type View = typeof fit;

export function frame(x: number, y: number, zoom: number): View {
  const margin = 0.5 / zoom;
  const limit = (center: number) =>
    Math.max(margin, Math.min(1 - margin, center));
  return { x: limit(x), y: limit(y), zoom };
}

// Hold the paper under the pointer or pinch midpoint as scale changes.
// Offsets are fractions of the visible frame, relative to its center.
export function magnify(view: View, factor: number, x: number, y: number) {
  const zoom = Math.min(maxZoom, Math.max(1, view.zoom * factor));
  const offset = 1 / view.zoom - 1 / zoom;
  return frame(view.x + x * offset, view.y + y * offset, zoom);
}
