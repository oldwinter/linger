import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { createInputReader, parseArguments } from "./command-input.js";
import type { TeamHubConfig } from "./config.js";
import { sideChatCommandDefinitions } from "./side-chat-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { maybeRespondSideChatEndpoint } from "./test-support/side-chat-openapi-mock.js";

async function invoke(
  args: string[],
  scope: TeamHubConfig["scope"],
  failure?: Response,
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-side-chat-"));
  const requests: Request[] = [];
  let stdout = "";
  let stderr = "";
  try {
    // Keep a trailing option without a value at the end of argv.
    const argv = ["side-chat", args[0]!, "--json", ...args.slice(1)];
    const code = await runCli(argv, {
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
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr, requests };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const current = { kind: "room", id: "room_ctx" } as const;

describe.each([
  ["list", "--include-archived", "include_archived", true],
  ["create", "--ephemeral", "ephemeral", true],
  ["update", "--archive", "archived", true],
  ["update", "--restore", "archived", false],
  ["update", "--promote", "promote", true],
  [
    "update",
    "--clear-reasoning-effort",
    "clear_reasoning_effort_override",
    true,
  ],
  ["recap", "--archive", "archive", true],
  ["recap", "--steer", "steer", true],
  ["compare", "--unredacted", "unredacted", true],
] as const)("side-chat %s %s", (command, flag, field, value) => {
  const target = command === "list" || command === "create" ? [] : ["side_one"];
  const write = command !== "list" && command !== "compare";
  const args = [
    command,
    ...target,
    ...(write ? ["--operation-id", "op_side_1"] : []),
  ];

  it("sends the requested change once", async () => {
    const { code, stderr, requests } = await invoke([...args, flag], current);
    expect(code, stderr).toBe(0);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.headers.get("x-teamhub-operation-id")).toBe(
      write ? "op_side_1" : null,
    );
    expect(await request.json()).toEqual({
      ...(target.length ? { side_chat_id: "side_one" } : {}),
      ...(write ? { operation_id: "op_side_1" } : {}),
      [field]: value,
    });
  });

  it("does not treat a false option as enabled", async () => {
    const definition = sideChatCommandDefinitions.find(
      (item) => item.command[1] === command,
    )!;
    const parsed = parseArguments(
      [...target, ...(command === "update" ? ["--title", "Review"] : []), flag],
      definition.options,
    );
    expect(parsed.options[flag]).toEqual(["true"]);
    // CLI flags take no value. Exercise a false value at the normalizer boundary.
    const { input } = await definition.normalize(
      { ...parsed, options: { ...parsed.options, [flag]: ["false"] } },
      createInputReader({ cwd: "." }),
    );
    expect(input).not.toHaveProperty(field);
  });

  it.each([
    { flags: [flag, flag], issue: "conflict" },
    { flags: [`${flag}=false`], issue: "invalid_value" },
  ])("rejects $issue before dispatch", async ({ flags, issue }) => {
    const result = await invoke([...args, ...flags], current);
    expect(result.code).toBe(2);
    expect(result.requests).toHaveLength(0);
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "usage",
      details: { issues: [{ path: flag, code: issue }] },
    });
  });
});

it("rejects archive and restore together even with a valid title", async () => {
  const result = await invoke(
    ["update", "side_one", "--title", "Review", "--archive", "--restore"],
    current,
  );
  expect(result.code).toBe(2);
  expect(result.requests).toHaveLength(0);
  expect(JSON.parse(result.stderr).error.details.issues).toMatchObject([
    { path: "--restore", code: "conflict" },
  ]);
});

it("does not retry a denied unredacted comparison", async () => {
  const result = await invoke(
    ["compare", "side_one", "--unredacted"],
    current,
    Response.json({ error: { code: "forbidden" } }, { status: 403 }),
  );
  expect(result.code).toBe(4);
  expect(result.requests).toHaveLength(1);
  expect(await result.requests[0]!.json()).toEqual({
    side_chat_id: "side_one",
    unredacted: true,
  });
  expect(result.stdout).toBe("");
});

describe.each([
  ["--target-agent", "target_agent_actor_id"],
  ["--forked-from", "forked_from_message_id"],
  ["--work-item-id", "work_item_id"],
])("side-chat create %s", (flag, field) => {
  it.each([[`${flag}=`], [flag, ""], [flag, "\u0085"]])(
    "rejects an explicit empty ID locally (case %#)",
    async (...selector) => {
      const result = await invoke(["create", ...selector], current);
      expect(result.code).toBe(2);
      expect(result.requests).toHaveLength(0);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: "invalid_input",
        details: { issues: [{ path: field, code: "invalid_value" }] },
      });
    },
  );

  it("keeps a valid ID", async () => {
    const result = await invoke(["create", flag, " id_one "], current);
    expect(result.code, result.stderr).toBe(0);
    expect(await result.requests[0]!.json()).toMatchObject({
      [field]: "id_one",
    });
  });
});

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

describe.each(["update", "recap", "compare", "delete"])(
  "side-chat %s Room selection",
  (command) => {
    const write = command !== "compare";
    const args = [
      command,
      "side_one",
      ...(command === "update" ? ["--title", "Review"] : []),
      ...(write ? ["--operation-id", "op_side_1"] : []),
    ];

    it.each([
      ["--room-id="],
      ["--room-id", ""],
      ["--room-id", " \t "],
      ["--room-id", "\u0085"],
      ["--room-id", "bad room"],
      ["--room-id", "x".repeat(129)],
    ])("rejects invalid Room IDs locally (case %#)", async (...selector) => {
      const result = await invoke([...args, ...selector], current);
      expect(result.code).toBe(2);
      expect(result.requests).toHaveLength(0);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: "invalid_input",
        details: { issues: [{ path: "room_id", code: "invalid_value" }] },
      });
    });

    it.each([
      { issue: "missing", selector: ["--room-id"] },
      { issue: "conflict", selector: ["--room-id=one", "--room-id", "two"] },
    ])("reports a --room-id $issue locally", async ({ issue, selector }) => {
      const result = await invoke([...args, ...selector], current);
      expect(result.code).toBe(2);
      expect(result.requests).toHaveLength(0);
      expect(JSON.parse(result.stderr).error).toMatchObject({
        code: "usage",
        details: { issues: [{ path: "--room-id", code: issue }] },
      });
    });

    it.each([
      { name: "omitted", selector: [], room: {} },
      {
        name: "explicit",
        selector: ["--room-id", " room:one/1 "],
        room: { room_id: "room:one/1" },
      },
    ])("preserves the $name Room target", async ({ selector, room }) => {
      const { code, stdout, stderr, requests } = await invoke(
        [...args, ...selector],
        current,
      );
      expect(code, stderr).toBe(command === "delete" ? 6 : 0);
      expect(stderr).toBe("");
      if (command === "delete") {
        expect(JSON.parse(stdout)).toMatchObject({
          status: "pending_confirmation",
          action_code: "side_chat.delete",
          approval_request_id: "dec_side_1",
        });
      }
      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(new URL(request.url).pathname).toBe(
        `/api/agent/v1/side-chats/${command}`,
      );
      expect(request.headers.get("x-teamhub-context-id")).toBe(current.id);
      expect(request.headers.get("x-teamhub-operation-id")).toBe(
        write ? "op_side_1" : null,
      );
      expect(await request.json()).toEqual({
        side_chat_id: "side_one",
        ...room,
        ...(command === "update" ? { title: "Review" } : {}),
        ...(write ? { operation_id: "op_side_1" } : {}),
      });
    });

    it("does not retry a denied target in the current Room", async () => {
      const result = await invoke(
        [...args, "--room-id=room_other"],
        current,
        Response.json({ error: { code: "not_found" } }, { status: 404 }),
      );
      expect(result.code).toBe(5);
      expect(result.requests).toHaveLength(1);
      expect(await result.requests[0]!.json()).toMatchObject({
        room_id: "room_other",
      });
    });
  },
);

it("does not create a Side Chat in a Task", async () => {
  const result = await invoke(["create"], { kind: "task", id: "task_1" });
  expect(result.code).toBe(4);
  expect(result.requests).toHaveLength(0);
});
