export interface HerdrViewerFacts {
  fg?: string;
  bg?: string;
  cursor?: string;
  cell?: [number, number];
  size?: { cols: number; rows: number };
}

function positive(value: unknown, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= max
  );
}

/** Only these fields may cross the viewer -> core FACTS boundary. */
export function viewerFacts(
  message: Record<string, unknown>,
): HerdrViewerFacts | null {
  const facts: HerdrViewerFacts = {};
  for (const key of ["fg", "bg", "cursor"] as const) {
    const color = message[key];
    if (color === undefined) continue;
    if (typeof color !== "string" || !/^#[0-9a-f]{6}$/iu.test(color))
      return null;
    facts[key] = color;
  }
  const { cell, size } = message;
  if (cell !== undefined) {
    if (
      !Array.isArray(cell) ||
      cell.length !== 2 ||
      !positive(cell[0], 4096) ||
      !positive(cell[1], 4096)
    )
      return null;
    facts.cell = [cell[0], cell[1]];
  }
  if (size !== undefined) {
    if (
      !size ||
      typeof size !== "object" ||
      !("cols" in size) ||
      !("rows" in size) ||
      !positive(size.cols, 500) ||
      !positive(size.rows, 200)
    )
      return null;
    facts.size = { cols: size.cols, rows: size.rows };
  }
  return Object.keys(facts).length ? facts : null;
}

/** A replacement channel starts with a fresh core window. Late ACKs must not refill it. */
export class HerdrViewerCredit {
  epoch = 0;
  outstanding = 0;

  reset(epoch: unknown) {
    const next = positive(epoch, Number.MAX_SAFE_INTEGER) ? epoch : 0;
    if (this.epoch !== next) {
      this.epoch = next;
      this.outstanding = 0;
    }
  }

  acknowledge({ epoch, bytes }: Record<string, unknown>) {
    if (
      !this.epoch ||
      epoch !== this.epoch ||
      !positive(bytes, Math.min(this.outstanding, 0xffffffff))
    )
      return 0;
    this.outstanding -= bytes;
    return bytes;
  }
}
