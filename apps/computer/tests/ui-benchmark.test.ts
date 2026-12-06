import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_BENCHMARK_DIR = path.resolve(THIS_DIR, "../benchmarks/ui-benchmark");

it("passes the ui-benchmark python self-test suite", async () => {
  const { stderr } = await execFileAsync(
    "python3",
    [
      "-B",
      "-m",
      "unittest",
      "discover",
      "-s",
      UI_BENCHMARK_DIR,
      "-p",
      "test_*.py",
    ],
    {
      timeout: 60_000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  expect(stderr).toContain("OK");
}, 60_000);
