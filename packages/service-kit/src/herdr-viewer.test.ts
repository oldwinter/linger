import { expect, it } from "vitest";
import { HerdrViewerCredit, viewerFacts } from "./herdr-viewer.js";

it("forwards only supported viewer facts within the grid and cell limits", () => {
  const facts = {
    fg: "#a0b1c2",
    bg: "#010203",
    cursor: "#ABCDEF",
    cell: [1, 4096],
    size: { cols: 500, rows: 200 },
  };
  expect(
    viewerFacts({
      ...facts,
      type: "facts",
      size: { ...facts.size, other: true },
    }),
  ).toEqual(facts);
  for (const invalid of [
    { other: true },
    { fg: "#123" },
    { cursor: "#fffffg" },
    { cell: [0, 16] },
    { cell: [1, 4097] },
    { size: { cols: 501, rows: 50 } },
    { size: { cols: 80, rows: 201 } },
    { size: { cols: 80.5, rows: 25 } },
  ]) {
    expect(viewerFacts(invalid)).toBeNull();
  }
});

it("limits credit to parsed bytes outstanding in the active epoch", () => {
  const credit = new HerdrViewerCredit();
  credit.reset(1);
  credit.outstanding = 8;
  credit.reset(1);
  for (const bytes of [0, -1, 1.5, 9]) {
    expect(credit.acknowledge({ epoch: 1, bytes })).toBe(0);
  }
  expect(credit.acknowledge({ epoch: 1, bytes: 3 })).toBe(3);
  expect(credit.outstanding).toBe(5);
  credit.reset(2);
  expect(credit.outstanding).toBe(0);
  credit.outstanding = 4;
  expect(credit.acknowledge({ epoch: 1, bytes: 4 })).toBe(0);
  expect(credit.acknowledge({ epoch: 2, bytes: 4 })).toBe(4);
  expect(credit.acknowledge({ epoch: 2, bytes: 4 })).toBe(0);
});

it("tracks >512 KiB multi-chunk credit accounting without underflow or overflow", () => {
  const credit = new HerdrViewerCredit();
  credit.reset(1);
  const chunkBytes = 16 * 1024;
  const chunks = 40; // 640 KiB > 512 KiB
  let totalAcked = 0;
  for (let i = 0; i < chunks; i += 1) {
    credit.outstanding += chunkBytes;
    const acked = credit.acknowledge({ epoch: 1, bytes: chunkBytes });
    expect(acked).toBe(chunkBytes);
    totalAcked += acked;
  }
  expect(totalAcked).toBe(640 * 1024);
  expect(credit.outstanding).toBe(0);
  // Stale extra ACK is rejected cleanly.
  expect(credit.acknowledge({ epoch: 1, bytes: 1 })).toBe(0);
});
