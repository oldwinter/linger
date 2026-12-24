import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import type { TeamHubConfig } from "./config.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { maybeRespondSideChatEndpoint } from "./test-support/side-chat-openapi-mock.js";

async function invoke(
  args: string[],
  scope: TeamHubConfig["scope"],
  failure?: Response,
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-side-chat-"));
  const requests: Request[] = [];
  let stderr = "";
  try {
    const code = await runCli(["side-chat", ...args, "--json"], {
      cwd: root,
      env: writeCliConfig(root, { scope }),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return (
          failure ??
          maybeRespondSideChatEndpoint(new URL(request.url).pathname) ??
          Response.error()
        );
      },
      stdout: () => {},
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stderr, requests };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const current = { kind: "room", id: "room_ctx" } as const;

describe.each(["list", "create"])("side-chat %s Room selection", (command) => {
  const write = command === "create";
  const args = write
    ? ["--operation-id", "op_side_1", "--title", "Review"]
    : ["--kind", "standard"];

  it.each([
    { name: "omitted", selector: [], room: {} },
    {
      name: "positional",
      selector: ["room_one"],
      room: { room_id: "room_one" },
    },
    {
      name: "flag",
      selector: ["--room-id", "room_one"],
      room: { room_id: "room_one" },
    },
  ])(
    "keeps the caller context separate from the $name target",
    async ({ selector, room }) => {
      const { code, stderr, requests } = await invoke(
        [command, ...selector, ...args],
        current,
      );
      expect(code, stderr).toBe(0);
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(new URL(request.url).pathname).toBe(
        `/api/agent/v1/side-chats/${command}`,
      );
      expect(request.headers.get("x-teamhub-context-kind")).toBe("room");
      expect(request.headers.get("x-teamhub-context-id")).toBe(current.id);
      expect(request.headers.get("x-teamhub-operation-id")).toBe(
        write ? "op_side_1" : null,
      );
      expect(await request.json()).toEqual({
        ...room,
        ...(write
          ? { operation_id: "op_side_1", title: "Review" }
          : { kind: "standard" }),
      });
    },
  );

  it.each([
    [""],
    ["  "],
    ["--room-id="],
    ["--room-id", " \t "],
    ["--room-id", "\u0085"],
    ["\u0085"],
    ["--room-id", ""],
    ["bad room"],
    ["x".repeat(129)],
    ["room_one", "--room-id", "room_two"],
    ["--room-id", "room_one", "--room-id", "room_two"],
  ])(
    "rejects invalid selectors before dispatch (case %#): %j",
    async (...selector) => {
      const result = await invoke([command, ...selector], current);
      expect(result.code).toBe(2);
      expect(result.requests).toHaveLength(0);
    },
  );

  it("propagates a missing Room without inventing a target", async () => {
    const result = await invoke(
      [command],
      undefined,
      Response.json({ error: { code: "invalid_request" } }, { status: 400 }),
    );
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr).error.code).toBe("invalid_request");
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.headers.has("x-teamhub-context-id")).toBe(false);
    expect(await result.requests[0]!.json()).not.toHaveProperty("room_id");
  });

  it("never retries a denied target in the current Room", async () => {
    const result = await invoke(
      [command, "room_other"],
      current,
      Response.json({ error: { code: "not_found" } }, { status: 404 }),
    );
    expect(result.code).toBe(5);
    expect(result.requests).toHaveLength(1);
    expect(await result.requests[0]!.json()).toMatchObject({
      room_id: "room_other",
    });
  });
});

it("does not create a Side Chat in a Task", async () => {
  const result = await invoke(["create"], { kind: "task", id: "task_1" });
  expect(result.code).toBe(4);
  expect(result.requests).toHaveLength(0);
});
