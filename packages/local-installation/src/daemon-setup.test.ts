import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createJsonlLineBuffer,
  parseLastJsonObject,
  parseSetupInspect,
  runDaemonSetup,
  SETUP_INSPECT_SCHEMA,
} from "./daemon-setup.js";

it("ignores interleaved stderr chunks and bounds oversized lines without dropping valid JSONL", () => {
  const seen: string[] = [];
  const lines = createJsonlLineBuffer((line) => seen.push(line), 256);

  // Interleaved stderr arriving mid-line must not corrupt stdout JSONL reassembly.
  lines.push('{"event":"result",', "stdout");
  lines.push(
    "2026/12/05 INFO local_models.installer_lock phase=idle\n",
    "stderr",
  );
  lines.push('"ok":true}\n', "stdout");

  // A >maxLineLength chunk containing many small valid lines must preserve every line.
  const manyLines = Array.from(
    { length: 20 },
    (_, i) => `{"seq":${i},"pad":"1234567890"}`,
  ).join("\n");
  expect(manyLines.length).toBeGreaterThan(256);
  lines.push(`${manyLines}\n`, "stdout");

  // A single unterminated line exceeding maxLineLength is dropped cleanly until \n,
  // and the next valid JSONL line parses intact.
  lines.push("x".repeat(200), "stdout");
  lines.push("y".repeat(200), "stdout");
  lines.push('\n{"event":"after_oversized"}\n', "stdout");
  lines.push('{"event":"tail_without_newline"}');
  lines.flush();

  expect(seen[0]).toBe('{"event":"result","ok":true}');
  expect(seen.slice(1, 21)).toHaveLength(20);
  expect(seen[21]).toBe('{"event":"after_oversized"}');
  expect(seen[22]).toBe('{"event":"tail_without_newline"}');
});

it("extracts JSON objects surrounded by leading and trailing diagnostic noise", () => {
  const doc = {
    schema: SETUP_INSPECT_SCHEMA,
    ok: true,
    report: { schema: "localmodels.setup-report/v1" },
  };
  const noisy = `warning: slow probe\n${JSON.stringify(doc)}\ntrailing cleanup log\n`;
  expect(parseLastJsonObject(noisy)).toEqual(doc);
  expect(parseSetupInspect(noisy)).toMatchObject({
    ok: true,
    report: { schema: "localmodels.setup-report/v1" },
  });
});

it("preserves value flags and double-dash separators in runDaemonSetup", async () => {
  const run = vi.fn(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await runDaemonSetup(
    ["prepare", "--config", "/abs/config.json", "--", "qwen3-8b:Q4_K_M"],
    {
      home: path.resolve("/home-a"),
      run,
    },
  );
  const args = (run.mock.calls[0] as unknown as [string, string[]])[1];
  expect(args.slice(0, 4)).toEqual([
    "localmodels",
    "prepare",
    "--config",
    "/abs/config.json",
  ]);
  expect(args.slice(-2)).toEqual(["--", "qwen3-8b:Q4_K_M"]);
});
