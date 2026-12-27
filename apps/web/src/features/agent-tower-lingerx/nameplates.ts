export interface Bounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ProjectedSeat {
  key: string;
  x: number;
  head: number;
  feet: number;
  width: number;
  height: number;
  priority: number;
  focused?: boolean;
}

function overlaps(a: Bounds, b: Bounds) {
  return (
    a.left < b.left + b.width + 4 &&
    b.left < a.left + a.width + 4 &&
    a.top < b.top + b.height + 4 &&
    b.top < a.top + a.height + 4
  );
}

// Anchor to the desk edge first. Try the space above or beside a head
// before retiring a crowded label to keyboard access only.
export function placeNameplates(
  seats: ProjectedSeat[],
  controls: Bounds[],
  width: number,
  height: number,
) {
  const occupied = [...controls];
  const placements = new Map<string, Bounds>();
  const faces = seats.map((seat) => {
    const radius = Math.max(7, Math.abs(seat.feet - seat.head) * 0.47);
    occupied.push({
      left: seat.x - radius,
      top: seat.head - radius,
      width: radius * 2,
      height: radius * 2,
    });
    return { ...seat, radius };
  });
  // Sorting is stable so that equal priorities follow the seating plan.
  faces.sort(
    (a, b) =>
      Number(b.focused === true) - Number(a.focused === true) ||
      b.priority - a.priority,
  );
  for (const seat of faces) {
    if (seat.priority < 0 && !seat.focused) break;
    const { x, head, feet, radius, key } = seat;
    const center = x - seat.width / 2;
    const side = head - seat.height / 2;
    // At overview scale the next floor's Room sign is just below the feet.
    const lift = Math.max(0, Math.min(10, 40 - (feet - head)));
    function place(left: number, top: number) {
      const box = {
        left: Math.round(left),
        top: Math.round(top),
        width: seat.width,
        height: seat.height,
      };
      if (
        box.left < 6 ||
        box.left + box.width > width - 6 ||
        box.top < 6 ||
        box.top + box.height > height - 6 ||
        occupied.some((obstacle) => overlaps(box, obstacle))
      )
        return false;
      placements.set(key, box);
      occupied.push(box);
      return true;
    }
    if (
      place(center, Math.max(feet - lift, head + radius + 5)) ||
      place(center, head - radius * 1.5 - 8 - seat.height) ||
      place(x + radius + 5, side) ||
      place(x - radius - 5 - seat.width, side)
    )
      continue;
    if (seat.focused) {
      for (let top = 12; top < height - seat.height; top += seat.height + 8) {
        if (place(12, top)) break;
      }
    }
  }
  return placements;
}
