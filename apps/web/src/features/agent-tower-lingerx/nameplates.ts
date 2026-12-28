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

interface FaceEntry {
  seat: ProjectedSeat;
  radius: number;
}

export interface NameplateScratch {
  occupied: Bounds[];
  placements: Map<string, Bounds>;
  faces: FaceEntry[];
  facePool: FaceEntry[];
  pool: Bounds[];
}

export function createNameplateScratch(): NameplateScratch {
  return {
    occupied: [],
    placements: new Map(),
    faces: [],
    facePool: [],
    pool: [],
  };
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
  scratch?: NameplateScratch,
) {
  const occupied = scratch ? scratch.occupied : [];
  const placements = scratch ? scratch.placements : new Map<string, Bounds>();
  const faces = scratch ? scratch.faces : [];
  const facePool = scratch ? scratch.facePool : [];
  const pool = scratch ? scratch.pool : [];
  occupied.length = 0;
  placements.clear();
  faces.length = 0;
  let poolIndex = 0;

  const allocBounds = (
    left: number,
    top: number,
    w: number,
    h: number,
  ): Bounds => {
    let b = pool[poolIndex++];
    if (!b) {
      b = { left, top, width: w, height: h };
      if (scratch) pool.push(b);
    } else {
      b.left = left;
      b.top = top;
      b.width = w;
      b.height = h;
    }
    return b;
  };

  for (let i = 0; i < controls.length; i++) occupied.push(controls[i]!);
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i]!;
    const radius = Math.max(7, Math.abs(seat.feet - seat.head) * 0.47);
    occupied.push(
      allocBounds(seat.x - radius, seat.head - radius, radius * 2, radius * 2),
    );
    let face = facePool[i];
    if (!face) {
      face = { seat, radius };
      if (scratch) facePool.push(face);
    } else {
      face.seat = seat;
      face.radius = radius;
    }
    faces.push(face);
  }
  // Sorting is stable so that equal priorities follow the seating plan.
  faces.sort(
    (a, b) =>
      Number(b.seat.focused === true) - Number(a.seat.focused === true) ||
      b.seat.priority - a.seat.priority,
  );
  for (let i = 0; i < faces.length; i++) {
    const { seat, radius } = faces[i]!;
    if (seat.priority < 0 && !seat.focused) break;
    const { x, head, feet, key } = seat;
    const center = x - seat.width / 2;
    const side = head - seat.height / 2;
    // At overview scale the next floor's Room sign is just below the feet.
    const lift = Math.max(0, Math.min(10, 40 - (feet - head)));
    const place = (left: number, top: number) => {
      const rLeft = Math.round(left);
      const rTop = Math.round(top);
      if (
        rLeft < 6 ||
        rLeft + seat.width > width - 6 ||
        rTop < 6 ||
        rTop + seat.height > height - 6
      )
        return false;
      const box = allocBounds(rLeft, rTop, seat.width, seat.height);
      for (let j = 0; j < occupied.length; j++) {
        if (overlaps(box, occupied[j]!)) {
          poolIndex--;
          return false;
        }
      }
      placements.set(key, box);
      occupied.push(box);
      return true;
    };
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
