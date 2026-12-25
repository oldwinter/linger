import { statfs } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { isDiskFullError, postgresSpaceBlocked } from "./postgres-space.js";

vi.mock("node:fs/promises", () => ({
  lstat: vi.fn(async () => undefined),
  statfs: vi.fn(),
}));

it.each([
  [0, 10, 2, true],
  [1, 10, 0, true],
  [1, 0, 0, false],
  [1, 10, 2, false],
] as const)(
  "detects exhausted blocks or inodes (%i, %i, %i)",
  async (bavail, files, ffree, blocked) => {
    vi.mocked(statfs).mockResolvedValueOnce({
      bavail,
      files,
      ffree,
      blocks: 10,
      bsize: 4096,
      bfree: 1,
      type: 0,
    });
    expect(await postgresSpaceBlocked("fixture")).toBe(blocked);
  },
);

it("checks structured causes up to five levels without following cycles forever", () => {
  let error: Error = Object.assign(new Error("write"), { code: "ENOSPC" });
  for (let i = 1; i < 5; i++) error = new Error("wrapped", { cause: error });
  expect(isDiskFullError(error)).toBe(true);
  expect(isDiskFullError(new Error("too deep", { cause: error }))).toBe(false);
  const cycle = new Error("ENOSPC");
  cycle.cause = cycle;
  expect(isDiskFullError(cycle)).toBe(false);
});
