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

const compareFaces = (a: FaceEntry, b: FaceEntry) =>
  Number(b.seat.focused === true) - Number(a.seat.focused === true) ||
  b.seat.priority - a.seat.priority;

function overlaps(a: Bounds, b: Bounds) {
  return (
    a.left < b.left + b.width + 4 &&
    b.left < a.left + a.width + 4 &&
    a.top < b.top + b.height + 4 &&
    b.top < a.top + a.height + 4
  );
}

function allocBounds(
  pool: Bounds[],
  index: number,
  retain: boolean,
  left: number,
  top: number,
  width: number,
  height: number,
): Bounds {
  let b = pool[index];
  if (!b) {
    b = { left, top, width, height };
    if (retain) pool.push(b);
  } else {
    b.left = left;
    b.top = top;
    b.width = width;
    b.height = height;
  }
  return b;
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
  const retain = Boolean(scratch);
  const occupied = scratch ? scratch.occupied : [];
  const placements = scratch ? scratch.placements : new Map<string, Bounds>();
  const faces = scratch ? scratch.faces : [];
  const facePool = scratch ? scratch.facePool : [];
  const pool = scratch ? scratch.pool : [];
  occupied.length = 0;
  placements.clear();
  faces.length = 0;
  let poolIndex = 0;

  for (let i = 0; i < controls.length; i++) occupied.push(controls[i]!);
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i]!;
    const radius = Math.max(7, Math.abs(seat.feet - seat.head) * 0.47);
    occupied.push(
      allocBounds(
        pool,
        poolIndex++,
        retain,
        seat.x - radius,
        seat.head - radius,
        radius * 2,
        radius * 2,
      ),
    );
    let face = facePool[i];
    if (!face) {
      face = { seat, radius };
      if (retain) facePool.push(face);
    } else {
      face.seat = seat;
      face.radius = radius;
    }
    faces.push(face);
  }
  // Sorting is stable so that equal priorities follow the seating plan.
  faces.sort(compareFaces);
  for (let i = 0; i < faces.length; i++) {
    const { seat, radius } = faces[i]!;
    if (seat.priority < 0 && !seat.focused) break;
    const { x, head, feet, key } = seat;
    const center = x - seat.width / 2;
    const side = head - seat.height / 2;
    // At overview scale the next floor's Room sign is just below the feet.
    const lift = Math.max(0, Math.min(10, 40 - (feet - head)));

    let placed = false;
    for (let attempt = 0; attempt < 7; attempt++) {
      let left: number;
      let top: number;
      if (attempt === 0) {
        left = center;
        top = Math.max(feet - lift, head + radius + 5);
      } else if (attempt === 1) {
        left = center;
        top = head - radius * 1.5 - 8 - seat.height;
      } else if (attempt === 2) {
        left = x + radius + 5;
        top = side;
      } else if (attempt === 3) {
        left = x - radius - 5 - seat.width;
        top = side;
      } else if (attempt === 4) {
        // Desk apron tuck: clears lower-floor room plaques when feet overlap them.
        left = center;
        top = head + radius + 3;
      } else if (attempt === 5) {
        left = center - 26;
        top = Math.max(feet - lift - 4, head + radius + 4);
      } else {
        left = center + 26;
        top = Math.max(feet - lift - 4, head + radius + 4);
      }
      const rLeft = Math.round(left);
      const rTop = Math.round(top);
      if (
        rLeft < 6 ||
        rLeft + seat.width > width - 6 ||
        rTop < 6 ||
        rTop + seat.height > height - 6
      )
        continue;
      const box = allocBounds(
        pool,
        poolIndex,
        retain,
        rLeft,
        rTop,
        seat.width,
        seat.height,
      );
      let blocked = false;
      for (let j = 0; j < occupied.length; j++) {
        if (overlaps(box, occupied[j]!)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        poolIndex++;
        placements.set(key, box);
        occupied.push(box);
        placed = true;
        break;
      }
    }
    if (placed) continue;
    if (seat.focused) {
      for (let top = 12; top < height - seat.height; top += seat.height + 8) {
        const rTop = Math.round(top);
        if (
          12 + seat.width > width - 6 ||
          rTop < 6 ||
          rTop + seat.height > height - 6
        )
          continue;
        const box = allocBounds(
          pool,
          poolIndex,
          retain,
          12,
          rTop,
          seat.width,
          seat.height,
        );
        let blocked = false;
        for (let j = 0; j < occupied.length; j++) {
          if (overlaps(box, occupied[j]!)) {
            blocked = true;
            break;
          }
        }
        if (!blocked) {
          poolIndex++;
          placements.set(key, box);
          occupied.push(box);
          break;
        }
      }
    }
  }
  return placements;
}
