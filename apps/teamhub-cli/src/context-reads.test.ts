import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

it.each([true, false])(
  "reports a Room without team.md as a result, not an error (json=%s)",
  async (json) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "teamhub-cli-team-md-"),
    );
    try {
      const result = { room_id: "room_one", published: false, revision: 0 };
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(
        ["room", "protocol", ...(json ? ["--json"] : [])],
        {
          cwd: directory,
          env: writeCliConfig(path.join(directory, "config"), {
            scope: { kind: "room", id: "room_one" },
          }),
          fetch: vi.fn<typeof fetch>().mockResolvedValue(Response.json(result)),
          stdout: (value) => {
            stdout.push(value);
          },
          stderr: (value) => {
            stderr.push(value);
          },
        },
      );
      expect([code, stderr.join("")]).toEqual([0, ""]);
      if (json) expect(JSON.parse(stdout.join(""))).toEqual(result);
      else
        expect(stdout.join("")).toBe(
          "No team.md collaboration protocol has been published in this Room yet.\n",
        );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
