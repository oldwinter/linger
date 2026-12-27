/**
 * Pure Canvas 2D geometry and painters for Horizon Story signature slides:
 * 1. Folded Hairpin Thread Ribbon (Highlight Conversation)
 * 2. Concentric Orbital Laps Clock (Peak Workday)
 * 3. 3D Isometric Activity City Skyline (Archetype Title)
 */

import type { StoryDailyPoint, StoryWorkdaySummary } from "./story-model";

const DAY_MS = 86_400_000;

export function clampNum(lo: number, value: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/* ==========================================================================
   1. Folded Hairpin Thread Ribbon
   ========================================================================== */

const THREAD_THICK = 0.62;
const THREAD_MAX_ROWS = 45;
const THREAD_TONES = [
  ["#2A0B02", "#BE4114"],
  ["#FFF3E2", "#F57D4F"],
] as const;

type ThreadPiece = {
  readonly from: number;
  readonly to: number;
  readonly right: boolean;
} & (
  | { readonly x: number; readonly y: number; readonly bend?: undefined }
  | { readonly x: number; readonly y: number; readonly bend: number }
);

interface ThreadBlock {
  readonly day: number;
  readonly from: number;
  readonly to: number;
}

export interface ThreadLayout {
  readonly w: number;
  readonly h: number;
  readonly thick: number;
  readonly corner: number;
  readonly gap: number;
  readonly length: number;
  readonly pieces: readonly ThreadPiece[];
  readonly blocks: readonly ThreadBlock[];
}

export function layThreadRibbon(
  days: readonly StoryDailyPoint[],
  w: number,
  h: number,
): ThreadLayout {
  const totalRaw = days.reduce((acc, d) => acc + Math.max(1, d.count), 0);
  // Cap rendered tiles at 600 so ultra-long conversations stay visually chunky and fast.
  const stride = totalRaw > 600 ? totalRaw / 600 : 1;
  const tileDays: number[] = [];
  days.forEach((entry, dayIdx) => {
    const tiles = Math.max(1, Math.round(entry.count / stride));
    for (let i = 0; i < tiles; i++) tileDays.push(dayIdx);
  });
  const count = Math.max(1, tileDays.length);

  const fold = (rows: number) => {
    const row = h / (rows - 1 + THREAD_THICK);
    const thick = row * THREAD_THICK;
    const left = (row + thick) / 2;
    const right = w - (row + thick) / 2;
    const length =
      right +
      (right - left) * Math.max(0, rows - 2) +
      (w - left) +
      ((rows - 1) * Math.PI * row) / 2;
    const block = w - left < row ? 0 : Math.min(length / count, thick);
    return { rows, row, thick, left, right, length, block };
  };

  let best = fold(3);
  for (let rows = 5; rows <= THREAD_MAX_ROWS; rows += 2) {
    const next = fold(rows);
    if (next.block > best.block) best = next;
  }

  const { rows, row, thick, left, right, length } = best;
  const pieces: ThreadPiece[] = [];
  let at = 0;
  const add = (
    long: number,
    piece: { x: number; y: number; right: boolean; bend?: number },
  ) => {
    pieces.push({ ...piece, from: at, to: at + long });
    at += long;
  };
  for (let idx = 0; idx < rows; idx++) {
    const forward = idx % 2 === 0;
    const y = thick / 2 + idx * row;
    const start = idx === 0 ? 0 : forward ? left : right;
    const stop = idx === rows - 1 ? w : forward ? right : left;
    add(Math.abs(stop - start), { x: start, y, right: forward });
    if (idx < rows - 1) {
      add((Math.PI * row) / 2, {
        x: stop,
        y: y + row / 2,
        right: forward,
        bend: row / 2,
      });
    }
  }

  const each = length / count;
  const gap = Math.min(3, each * 0.2);
  return {
    w,
    h,
    thick,
    corner: Math.min(9, thick * 0.18, Math.max(1, (each - gap) * 0.25)),
    gap,
    length,
    pieces,
    blocks: tileDays.map((day, idx) => ({
      day,
      from: idx === 0 ? -gap / 2 : idx * each,
      to: idx === count - 1 ? length + gap / 2 : (idx + 1) * each,
    })),
  };
}

function traceThreadEdge(
  ctx: CanvasRenderingContext2D,
  layout: ThreadLayout,
  [from, to]: readonly [number, number],
  side: number,
  back: boolean,
) {
  const list = back ? [...layout.pieces].reverse() : layout.pieces;
  for (const piece of list) {
    const s0 = Math.max(from, piece.from) - piece.from;
    const s1 = Math.min(to, piece.to) - piece.from;
    if (s1 - s0 < (piece.bend === undefined ? 0.01 : 1)) continue;
    const [start, stop] = back ? [s1, s0] : [s0, s1];
    const way = piece.right ? 1 : -1;
    if (piece.bend === undefined) {
      ctx.lineTo(piece.x + way * start, piece.y - way * side);
      ctx.lineTo(piece.x + way * stop, piece.y - way * side);
    } else {
      const bend = piece.bend;
      const angle = (len: number) => -Math.PI / 2 + (way * len) / bend;
      ctx.arc(
        piece.x,
        piece.y,
        bend + way * side,
        angle(start),
        angle(stop),
        piece.right === back,
      );
    }
  }
}

function placeOnThread(layout: ThreadLayout, at: number, side = 0) {
  const piece =
    layout.pieces.find(({ to }) => at < to) ?? layout.pieces.at(-1)!;
  const way = piece.right ? 1 : -1;
  if (piece.bend === undefined) {
    return {
      x: piece.x + way * (at - piece.from),
      y: piece.y - way * side,
    };
  }
  const angle = -Math.PI / 2 + (way * (at - piece.from)) / piece.bend;
  const far = piece.bend + way * side;
  return {
    x: piece.x + Math.cos(angle) * far,
    y: piece.y + Math.sin(angle) * far,
  };
}

function threadInset(
  layout: ThreadLayout,
  at: number,
  side: number,
  room: number,
): number {
  const piece =
    layout.pieces.find(({ to }) => at < to) ?? layout.pieces.at(-1)!;
  const stretch =
    piece.bend === undefined
      ? 1
      : piece.bend / (piece.bend + (piece.right ? side : -side));
  return Math.min((layout.corner + layout.gap / 2) * stretch, room * 0.46);
}

export function paintThreadRibbon(
  ctx: CanvasRenderingContext2D,
  layout: ThreadLayout,
  ratio: number,
  at: number,
  pointedDay: number | null,
) {
  const { thick, corner, gap } = layout;
  const side = thick / 2 - corner;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, layout.w, layout.h);
  ctx.lineWidth = corner * 2;
  ctx.lineJoin = "round";

  for (let tone = 0; tone < THREAD_TONES.length; tone++) {
    const colors = THREAD_TONES[tone]!;
    for (let faded = 0; faded < colors.length; faded++) {
      ctx.beginPath();
      for (const block of layout.blocks) {
        if (block.from >= at) break;
        const end = Math.min(block.to, at);
        const room = end - block.from;
        if (room < corner * 2 + gap) continue;
        if (
          block.day % 2 !== tone ||
          Number(pointedDay !== null && pointedDay !== block.day) !== faded
        ) {
          continue;
        }
        const ends = (offset: number): readonly [number, number] => [
          block.from + threadInset(layout, block.from, offset, room),
          end - threadInset(layout, end, offset, room),
        ];
        const startPt = placeOnThread(layout, ends(side)[0], side);
        ctx.moveTo(startPt.x, startPt.y);
        traceThreadEdge(ctx, layout, ends(side), side, false);
        traceThreadEdge(ctx, layout, ends(-side), -side, true);
        ctx.closePath();
      }
      ctx.fillStyle = colors[faded]!;
      ctx.strokeStyle = colors[faded]!;
      ctx.fill();
      ctx.stroke();
    }
  }
}

export function threadBlockAt(
  layout: ThreadLayout,
  x: number,
  y: number,
): { readonly day: number; readonly x: number; readonly y: number } | null {
  let nearest: { day: number; x: number; y: number } | null = null;
  let far = layout.thick;
  for (const block of layout.blocks) {
    const mid = placeOnThread(layout, (block.from + block.to) / 2);
    const dist = Math.hypot(mid.x - x, mid.y - y);
    if (dist >= far) continue;
    far = dist;
    nearest = { day: block.day, x: mid.x, y: mid.y };
  }
  return nearest;
}

/* ==========================================================================
   2. Concentric Orbital Laps Clock (Peak Workday)
   ========================================================================== */

const TURN = Math.PI * 2;
const LAPS_HOLE = 0.35;
const LAPS_MAKES_ROOM = 0.3;
const LAPS_DAY_COLOR = "#2B0A1E";
const LAPS_EXTRA_COLOR = "#E3006F";

export interface LapPart {
  readonly segIndex: number;
  readonly lap: number;
  readonly from: number;
  readonly to: number;
}

export function layWorkdayLaps(
  workday: StoryWorkdaySummary,
): readonly LapPart[] {
  const parts: LapPart[] = [];
  const hasHours = workday.agentHours >= 1;
  const lapUnit = hasHours
    ? workday.agentHours > 24
      ? 24
      : Math.max(4, workday.agentHours / 2)
    : Math.max(10, workday.totalEvents / 2);

  const segments =
    workday.segments.length > 0
      ? workday.segments
      : [
          {
            label: workday.day,
            hours: hasHours ? workday.agentHours : workday.totalEvents,
            count: workday.totalEvents,
          },
        ];

  let at = 0;
  segments.forEach((seg, segIndex) => {
    const span = (hasHours ? seg.hours : Math.max(1, seg.count)) / lapUnit;
    if (span <= 0) return;
    const end = at + span;
    while (at < end - 1e-6) {
      const lap = Math.floor(at + 1e-9);
      const to = Math.min(end, lap + 1);
      parts.push({ segIndex, lap, from: at, to });
      at = to;
    }
  });
  return parts;
}

function ringsAt(at: number, total: number): number {
  const whole = Math.floor(at);
  if (whole + 1 >= total) return Math.max(1, Math.ceil(total));
  const t = clampNum(
    0,
    (at - whole - 1 + LAPS_MAKES_ROOM) / LAPS_MAKES_ROOM,
    1,
  );
  return whole + 1 + t * t * (3 - 2 * t);
}

export function paintWorkdayLaps(
  ctx: CanvasRenderingContext2D,
  parts: readonly LapPart[],
  radius: number,
  ratio: number,
  at: number,
  pointedSeg: number | null,
) {
  const total = parts.at(-1)?.to ?? 1;
  const hole = radius * LAPS_HOLE;
  const ring = (radius - hole) / ringsAt(at, total);
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, radius * 2, radius * 2);
  ctx.lineWidth = Math.max(1.5, ring - Math.min(4, ring * 0.14));

  for (const part of parts) {
    if (part.from >= at) break;
    const middle = hole + (part.lap + 0.5) * ring;
    const start = (part.from - part.lap) * TURN - TURN / 4;
    const end = Math.max(
      (Math.min(part.to, at) - part.lap) * TURN - TURN / 4,
      start + 1 / Math.max(1, middle),
    );
    const gap = (end - start) * middle > 4 ? 1.4 / middle : 0;
    ctx.globalAlpha =
      pointedSeg === null || pointedSeg === part.segIndex ? 1 : 0.22;
    ctx.strokeStyle = part.lap === 0 ? LAPS_DAY_COLOR : LAPS_EXTRA_COLOR;
    ctx.beginPath();
    ctx.arc(radius, radius, middle, start, end - gap);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

export function workdayPartAt(
  parts: readonly LapPart[],
  radius: number,
  x: number,
  y: number,
): LapPart | null {
  const total = parts.at(-1)?.to ?? 1;
  const hole = radius * LAPS_HOLE;
  const far = Math.hypot(x - radius, y - radius);
  const lap = Math.floor(
    (far - hole) / ((radius - hole) / Math.max(1, Math.ceil(total))),
  );
  if (lap < 0) return null;
  const turn = (Math.atan2(y - radius, x - radius) / TURN + 1.25) % 1;
  return (
    parts.find(({ from, to }) => from <= lap + turn && lap + turn < to) ?? null
  );
}

export function workdayPartMiddle(
  part: LapPart,
  totalLaps: number,
  radius: number,
): { readonly x: number; readonly y: number } {
  const hole = radius * LAPS_HOLE;
  const far =
    hole +
    (part.lap + 1) * ((radius - hole) / Math.max(1, Math.ceil(totalLaps)));
  const angle = ((part.from + part.to) / 2 - part.lap) * TURN - TURN / 4;
  return {
    x: radius + Math.cos(angle) * far,
    y: radius + Math.sin(angle) * far,
  };
}

/* ==========================================================================
   3. 3D Isometric Activity City Skyline (Archetype Title)
   ========================================================================== */

const CITY_RISE_START = 160;
const CITY_RISE_WAVE = 560;
const CITY_RISE_TIME = 420;
export const CITY_RECORD_AT = CITY_RISE_START + CITY_RISE_WAVE + 60;
const CITY_RECORD_TIME = 560;
export const CITY_DONE_MS = CITY_RECORD_AT + CITY_RECORD_TIME;

const CITY_MIN_WEEKS = 14;
const CITY_STREET = 0.09;
const CITY_SHEAR = 0.2;

const STONE = ["#F8F4FF", "#BBA6F5", "#8A6CE0"] as const;
const LIME = ["#F1FFA6", "#DDFB4B", "#A3BF2B"] as const;
const POINTED_TOWER = ["#FFC4A6", "#FF8552", "#CF4E22"] as const;
const GROUND = "#4B28BE";

type Point2D = readonly [x: number, y: number];

export interface CityTower {
  readonly day: string;
  readonly count: number;
  readonly lit: boolean;
  readonly covers: boolean;
  readonly delay: number;
  readonly time: number;
  readonly height: number;
  readonly lot: readonly [Point2D, Point2D, Point2D, Point2D];
}

export interface CityLayout {
  readonly w: number;
  readonly h: number;
  readonly ratio: number;
  readonly towers: readonly CityTower[];
  readonly record: CityTower;
  readonly peak: number;
  readonly groundLots: ReadonlyArray<
    readonly [Point2D, Point2D, Point2D, Point2D]
  >;
}

export function layActivityCity(
  daily: readonly StoryDailyPoint[],
  viewport: {
    readonly w: number;
    readonly h: number;
    readonly m: number;
    readonly portrait: boolean;
  },
  textBounds: { readonly right: number; readonly bottom: number },
  floor: number,
): CityLayout | null {
  const first = daily[0];
  if (!first) return null;
  const { w, h, m, portrait } = viewport;
  const ratio = Math.min(
    2,
    typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
  );
  const dayOf = (day: string) => Math.round(Date.parse(day) / DAY_MS);
  const start = dayOf(first.day);
  const best = daily.reduce((top, item) =>
    item.count > top.count ? item : top,
  );
  const offset = 6 - ((((dayOf(best.day) - start) % 7) + 7) % 7);
  const lastDay = dayOf(daily.at(-1)!.day);
  const used = Math.max(1, Math.floor((lastDay - start + offset) / 7) + 1);
  const weeks = Math.max(CITY_MIN_WEEKS, used);

  const days = daily.map(({ day, count }) => {
    const at = Math.max(0, dayOf(day) - start + offset);
    return {
      day,
      count,
      x: Math.floor(at / 7) + weeks - used,
      y: at % 7,
    };
  });
  const record = days.find(({ day }) => day === best.day) ?? days[0]!;

  const turn = 0.98;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  const across = weeks * cos + 7 * sin;
  const size = portrait
    ? (w * 0.94) / across
    : Math.min(
        (w - m * 2) /
          (weeks - CITY_STREET * 2 + (7 - CITY_STREET * 2) * CITY_SHEAR),
        h * 0.072,
      );

  const view = (rise: number) => {
    const [weekX, weekY] = portrait
      ? [cos * size, sin * 0.5 * size]
      : [size, 0];
    const [dayX, dayY] = portrait
      ? [-sin * size, cos * 0.5 * size]
      : [-CITY_SHEAR * size, rise * size];
    const left = portrait
      ? (w - across * size) / 2 - 7 * dayX
      : w - m - (weeks - CITY_STREET) * weekX - CITY_STREET * dayX;
    const top =
      floor - weeks * weekY - (7 - (portrait ? 0 : CITY_STREET)) * dayY;
    const snap = (value: number) =>
      portrait ? value : Math.round(value * ratio) / ratio;
    return {
      weekY,
      dayY,
      place: (x: number, y: number): Point2D => [
        snap(left + x * weekX + y * dayX),
        snap(top + x * weekY + y * dayY),
      ],
    };
  };

  const steep = view(0.3);
  const ceiling = h * (portrait ? 0.14 : 0.16);
  const ordered = daily.map(({ count }) => count).sort((a, b) => a - b);
  const median = Math.max(1, ordered[Math.floor(ordered.length / 2)] ?? 1);
  const scale = Math.max(
    0.2,
    Math.min(
      (h * 0.56) / Math.max(1, best.count),
      (size * 2.2) / median,
      ...days.map(({ x, y, count }) => {
        const [lx, base] = steep.place(x, y);
        const cap = lx < textBounds.right ? textBounds.bottom : ceiling;
        return Math.max(0.25, (base - cap) / Math.max(1, count));
      }),
    ),
  );

  const rise = Math.min(
    0.3,
    ...days
      .filter(({ y }) => y < 6)
      .map(({ y, count }) =>
        Math.max(
          0.2,
          ((best.count - count) * scale * 0.8) / ((6 - y) * Math.max(1, size)),
        ),
      ),
  );
  const { weekY, dayY, place } = view(rise);
  const lotOf = (
    x: number,
    y: number,
  ): readonly [Point2D, Point2D, Point2D, Point2D] => [
    place(x + CITY_STREET, y + 1 - CITY_STREET),
    place(x + 1 - CITY_STREET, y + 1 - CITY_STREET),
    place(x + 1 - CITY_STREET, y + CITY_STREET),
    place(x + CITY_STREET, y + CITY_STREET),
  ];

  const depth = (p: { readonly x: number; readonly y: number }) =>
    p.x * weekY + p.y * dayY;
  const recordLot = lotOf(record.x, record.y);
  const sortedDays = [...days].sort((a, b) => depth(a) - depth(b) || a.x - b.x);
  const towers: CityTower[] = sortedDays.map(({ day, count, x, y }) => {
    const isRecord = day === best.day;
    const lot = lotOf(x, y);
    const height = Math.round(Math.max(2, count * scale) * ratio) / ratio;
    return {
      day,
      count,
      lit: isRecord,
      covers:
        depth({ x, y }) > depth(record) &&
        Math.abs(lot[0][0] - recordLot[0][0]) < size * 1.25 &&
        lot[3][1] - height < recordLot[3][1],
      delay: isRecord
        ? CITY_RECORD_AT
        : CITY_RISE_START + (x / weeks) * CITY_RISE_WAVE + y * 14,
      time: isRecord ? CITY_RECORD_TIME : CITY_RISE_TIME,
      height,
      lot,
    };
  });

  const groundLots: Array<readonly [Point2D, Point2D, Point2D, Point2D]> = [];
  for (let x = 0; x < weeks; x++) {
    for (let y = 0; y < 7; y++) {
      groundLots.push(lotOf(x, y));
    }
  }

  const topOf = (tower: CityTower) => tower.lot[3][1] - tower.height;
  const recordTower = towers.find(({ day }) => day === best.day) ?? towers[0]!;
  const around = towers.filter(
    ({ lot }) => Math.abs(lot[0][0] - recordLot[0][0]) < size * 3.5,
  );
  const peak = Math.min(...around.map(topOf));

  return {
    w,
    h,
    ratio,
    towers,
    record: recordTower,
    peak,
    groundLots,
  };
}

export function paintActivityCity(
  ctx: CanvasRenderingContext2D,
  city: CityLayout,
  elapsed: number,
  pointed: CityTower | null,
) {
  const { w, h, ratio, towers, record, peak, groundLots } = city;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, w, h);

  ctx.globalAlpha = clampNum(0, elapsed / 260, 1);
  ctx.fillStyle = GROUND;
  ctx.beginPath();
  for (const [a, b, c, e] of groundLots) {
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]);
    ctx.lineTo(e[0], e[1]);
    ctx.closePath();
  }
  ctx.fill();
  ctx.globalAlpha = 1;

  const seen = 1 - 0.86 * clampNum(0, (elapsed - CITY_RECORD_AT) / 400, 1);
  for (const tower of towers) {
    if (elapsed <= tower.delay) continue;
    const left = 1 - clampNum(0, (elapsed - tower.delay) / tower.time, 1);
    const z = tower.height * (1 - left * left * left * left);
    const [a, b, c, e] = tower.lot;
    const colors = tower === pointed ? POINTED_TOWER : tower.lit ? LIME : STONE;
    if (tower.covers && tower !== pointed) ctx.globalAlpha = seen;

    ctx.fillStyle = colors[1];
    ctx.beginPath();
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.lineTo(b[0], b[1] - z);
    ctx.lineTo(a[0], a[1] - z);
    ctx.fill();

    ctx.fillStyle = colors[2];
    ctx.beginPath();
    ctx.moveTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]);
    ctx.lineTo(c[0], c[1] - z);
    ctx.lineTo(b[0], b[1] - z);
    ctx.fill();

    ctx.fillStyle = colors[0];
    ctx.beginPath();
    ctx.moveTo(a[0], a[1] - z);
    ctx.lineTo(b[0], b[1] - z);
    ctx.lineTo(c[0], c[1] - z);
    ctx.lineTo(e[0], e[1] - z);
    ctx.fill();

    ctx.globalAlpha = 1;
  }

  const [front, , back] = record.lot;
  const roof = (front[1] + back[1]) / 2 - record.height;
  const spire = clampNum(
    0,
    (elapsed - CITY_RECORD_AT - CITY_RECORD_TIME * 0.45) / 260,
    1,
  );
  if (
    pointed === null &&
    peak < record.lot[3][1] - record.height &&
    spire > 0
  ) {
    ctx.fillStyle = LIME[1];
    ctx.fillRect(
      (front[0] + back[0]) / 2 - 1.5,
      roof,
      3,
      (peak - 6 - roof) * spire,
    );
  }
}

export function cityTowerAt(
  city: CityLayout,
  x: number,
  y: number,
): CityTower | null {
  for (let i = city.towers.length - 1; i >= 0; i--) {
    const tower = city.towers[i]!;
    const [a, b, c, e] = tower.lot;
    const h = tower.height;
    if (x < a[0] || x > c[0] || y > b[1] || y < e[1] - h) continue;
    const outline: readonly Point2D[] = [
      a,
      b,
      c,
      [c[0], c[1] - h],
      [e[0], e[1] - h],
      [a[0], a[1] - h],
    ];
    const inside = outline.every(([x0, y0], idx) => {
      const [x1, y1] = outline[(idx + 1) % outline.length]!;
      return (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) <= 0;
    });
    if (inside) return tower;
  }
  return null;
}
