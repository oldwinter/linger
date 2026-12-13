import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  CommandArguments,
  CommandInputReader,
} from "./command-definition.js";
import { businessCommandDefinitions } from "./business-commands.js";
import { renderBusinessResult } from "./business-render.js";
import {
  commandOptions,
  domainHelp,
  parseDomainCommand,
} from "./domain-commands.js";
import { runCli } from "./cli.js";
import { displayText } from "./display-text.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { personalProfileDocument } from "./test-support/command-examples.js";

const reader: CommandInputReader = {
  cwd: "/work",
  localPath: (source) => source,
  text: async (source) =>
    source === "body.md" ? "Keep Unicode café €\n" : "file body",
  json: async (source) =>
    source === "arguments.json"
      ? { query: "Research" }
      : source === "profile.json"
        ? personalProfileDocument
        : { type: "free_text" },
};
function args(
  options: Record<string, string | string[]> = {},
  positionals: string[] = [],
): CommandArguments {
  const entries = Object.entries(options).flatMap(([name, input]) =>
    (Array.isArray(input) ? input : [input]).map((value) => ({ name, value })),
  );
  return {
    positionals,
    ordered: entries,
    options: Object.fromEntries(
      Object.entries(options).map(([key, value]) => [
        key,
        Array.isArray(value) ? value : [value],
      ]),
    ),
  };
}
const command = (name: string) => {
  const definition = businessCommandDefinitions.find(
    (item) => item.command.join(" ") === name,
  );
  if (!definition) throw new Error(`Missing ${name}`);
  return definition;
};

async function rejectedBeforeIO(argv: string[]) {
  const fetcher = vi.fn<typeof fetch>();
  const readInput = vi.fn(async () => "unexpected file access");
  const stdout: string[] = [],
    stderr: string[] = [];
  const exitCode = await runCli([...argv, "--json"], {
    cwd: "/work",
    env: {
      TEAMHUB_URL: "https://teamhub.example",
      TEAMHUB_TOKEN: "th_agent_fixture",
    },
    fetch: fetcher,
    readInput,
    stdout: (value) => {
      stdout.push(value);
    },
    stderr: (value) => {
      stderr.push(value);
    },
  });
  expect(exitCode).toBe(2);
  expect(JSON.parse(stderr.join("")).error.code).toBe("usage");
  expect(stdout).toEqual([]);
  expect(fetcher).not.toHaveBeenCalled();
  expect(readInput).not.toHaveBeenCalled();
}

describe("business command recovery options", () => {
  it.each(businessCommandDefinitions.filter((item) => item.readOnly))(
    "does not offer an operation identity for read-only $command",
    (definition) => {
      expect(definition.operationId).toBe(false);
      expect(domainHelp(definition.command)).not.toContain("--operation-id");
    },
  );
  it.each(businessCommandDefinitions.filter((item) => item.readOnly))(
    "rejects operation identity before I/O for read-only $command",
    async (definition) => {
      const argv = [...definition.command, "--operation-id", "read_fixture"];
      await expect(
        parseDomainCommand(argv, { cwd: "/work", syntaxOnly: true }),
      ).rejects.toThrow("Unknown flag --operation-id.");
      await rejectedBeforeIO(argv);
    },
  );
  it.each(
    businessCommandDefinitions.filter(
      (item) => item.command[0] === "tracking-items" && !item.readOnly,
    ),
  )(
    "does not offer an Operation ID TeamHub ignores for $command",
    (definition) => {
      expect(definition.operationId).toBe(false);
      expect(domainHelp(definition.command)).not.toContain("--operation-id");
    },
  );
  it.each(
    businessCommandDefinitions.filter(
      (item) =>
        !item.readOnly &&
        !item.fileRoute &&
        item.command[0] !== "tracking-items",
    ),
  )("retains operation identity for writing $command", async (definition) => {
    expect(definition.operationId).toBe(true);
    expect(commandOptions(definition)).toHaveProperty("--operation-id");
    expect(domainHelp(definition.command)).toContain("--operation-id");
    await expect(
      parseDomainCommand(
        [...definition.command, "--operation-id", "write_fixture"],
        { cwd: "/work", syntaxOnly: true },
      ),
    ).resolves.toMatchObject({ route: "commands" });
  });
});

describe("business command normalization", () => {
  it("renders current revisions and complete protocol content without filesystem projections", () => {
    expect(
      renderBusinessResult("room members", {
        room_id: "room_one",
        inbox_id: "room:room_one",
        membership_revision: 3,
        members: [
          {
            actor_id: "actor_one",
            kind: "agent",
            display_name: "Name\nInjected",
            agent_type: "general",
            description: "Reviews patches\nData only",
          },
        ],
      }),
    ).toContain(
      "actor_one  agent  Name\\nInjected  general  Reviews patches\\nData only",
    );
    const markdown = "# Protocol\n" + "€✓".repeat(3000);
    expect(
      renderBusinessResult("room protocol", {
        room_id: "room_one",
        published: true,
        revision: 4,
        updated_at: "2026-10-15T00:00:00Z",
        raw_markdown: markdown,
      }),
    ).toContain(markdown);
  });
  it("renders a one-shot routine at its run time", () => {
    expect(
      renderBusinessResult("routine list", {
        routines: [
          {
            id: "routine_one",
            name: "Check in",
            enabled: true,
            schedule: {
              kind: "once",
              timezone: "Asia/Shanghai",
              run_at: "2026-10-28T01:00:00Z",
            },
            next_run_at: "2026-10-28T01:00:00Z",
          },
        ],
      }),
    ).toContain("once at 2026-10-28T01:00:00Z");
  });
  it("renders an app listener routine by its app", () => {
    expect(
      renderBusinessResult("routine pause", {
        routine: {
          id: "routine_one",
          name: "Watch my inbox",
          enabled: false,
          listener: { app: "gmail" },
          instruction: "Tell me about new mail",
        },
      }),
    ).toContain("Schedule: listens to gmail");
  });
  it("reads current Room/Thread membership", async () => {
    const members = command("room members");
    expect(members.readOnly).toBe(true);
    expect(members.operationId).toBe(false);
    expect(members.defaultTarget).toBe("room");
    expect(
      await members.normalize(args({ "--thread": "thread_one" }), reader),
    ).toMatchObject({
      target: { type: "thread", id: "thread_one" },
      input: { inbox_id: "thread:thread_one" },
    });
    // Without --thread the configured Room supplies the Inbox in the CLI.
    expect(await members.normalize(args(), reader)).toEqual({ input: {} });
    expect(members.options).not.toHaveProperty("--room");
    const protocol = command("room protocol");
    expect(protocol.defaultTarget).toBe("room");
    expect(protocol.options).not.toHaveProperty("--room");
    expect(await protocol.normalize(args(), reader)).toEqual({ input: {} });
  });
  it("creates explicit unique member lists and equivalent initial message sources", async () => {
    const definition = command("room create");
    const direct = await definition.normalize(
      args({
        "--name": "Review",
        "--member-id": ["actor_one", "actor_two"],
        "--content": "Hello",
      }),
      reader,
    );
    const structured = await definition.normalize(
      args({
        "--name": "Review",
        "--member-ids": '["actor_one","actor_two"]',
        "--initial-message-segments": '[{"type":"text","content":"Hello"}]',
      }),
      reader,
    );
    expect(direct.input).toEqual(structured.input);
    await expect(
      definition.normalize(
        args({
          "--name": "Review",
          "--member-id": ["actor_one", "actor_one"],
          "--content": "Hello",
        }),
        reader,
      ),
    ).rejects.toThrow();
  });
  it("delegates a Task with a name and a plain-text requirement only", async () => {
    const definition = command("task create");
    expect(
      (
        await definition.normalize(
          args({ "--name": "Review", "--requirement": "Check the report." }),
          reader,
        )
      ).input,
    ).toEqual({ name: "Review", requirement: "Check the report." });
    expect(definition.options).not.toHaveProperty("--member-id");
    expect(definition.options).not.toHaveProperty("--title");
  });
  it("manages a delegated Task by ID from the Room Context", async () => {
    const check = command("task check");
    expect(check.readOnly).toBe(true);
    expect(check.defaultTarget).toBe("room");
    expect((await check.normalize(args(), reader)).input).toEqual({});
    expect(
      (await check.normalize(args({ "--task-id": "task_one" }), reader)).input,
    ).toEqual({ task_id: "task_one" });
    const send = command("task send");
    expect(send.defaultTarget).toBe("room");
    expect(
      (
        await send.normalize(
          args({ "--task-id": "task_one", "--message": "Use the Q3 data." }),
          reader,
        )
      ).input,
    ).toEqual({ task_id: "task_one", message: "Use the Q3 data." });
    expect(
      (
        await send.normalize(
          args({
            "--task-id": "task_one",
            "--message-file": "body.md",
            "--steer": "",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      task_id: "task_one",
      message: "Keep Unicode café €\n",
      steer: true,
    });
    for (const options of [
      { "--task-id": "task_one" },
      { "--message": "x" },
      { "--task-id": "task_one", "--message": "x", "--message-file": "a" },
      { "--task-id": "task_one", "--message": "  " },
    ] as Record<string, string>[])
      await expect(send.normalize(args(options), reader)).rejects.toThrow();
    expect(
      (
        await command("task stop").normalize(
          args({ "--task-id": "task_one" }),
          reader,
        )
      ).input,
    ).toEqual({ task_id: "task_one" });
    await expect(
      command("task stop").normalize(args(), reader),
    ).rejects.toThrow();
  });
  it("requires exactly one schedule and explicit timezone without deduplicating weekdays", async () => {
    const definition = command("routine create");
    expect(
      (
        await definition.normalize(
          args({
            "--name": "Review",
            "--content": "Check evidence",
            "--weekly": "09:00",
            "--timezone": "Asia/Shanghai",
            "--weekday": ["monday", "friday"],
          }),
          reader,
        )
      ).input.schedule,
    ).toEqual({
      kind: "weekly",
      time: "09:00",
      timezone: "Asia/Shanghai",
      weekdays: ["monday", "friday"],
    });
    expect(
      (
        await definition.normalize(
          args({
            "--name": "Check CI",
            "--content": "Check pipeline",
            "--every-minutes": "10",
          }),
          reader,
        )
      ).input.schedule,
    ).toEqual({
      kind: "every_n_minutes",
      interval_minutes: 10,
    });
    expect(
      (
        await definition.normalize(
          args({
            "--name": "Hourly",
            "--content": "Check pipeline",
            "--every-minutes": "60",
          }),
          reader,
        )
      ).input.schedule,
    ).toEqual({
      kind: "every_n_minutes",
      interval_minutes: 60,
    });
    expect(
      (
        await definition.normalize(
          args({
            "--name": "Legacy hourly",
            "--content": "Check pipeline",
            "--every-hours": "2",
          }),
          reader,
        )
      ).input.schedule,
    ).toEqual({
      kind: "every_n_hours",
      interval_hours: 2,
    });
    const invalidSchedules: Record<string, string | string[]>[] = [
      { "--daily": "09:00" },
      { "--every-minutes": "20", "--timezone": "UTC" },
      { "--every-minutes": "5" },
      { "--every-minutes": "15" },
      { "--every-minutes": "10090" },
      { "--every-hours": "0" },
      { "--every-hours": "169" },
      { "--every-hours": "2", "--timezone": "UTC" },
      { "--every-minutes": "60", "--every-hours": "1" },
      {
        "--weekly": "09:00",
        "--timezone": "UTC",
        "--weekday": ["monday", "monday"],
      },
    ];
    for (const options of invalidSchedules)
      await expect(
        definition.normalize(
          args({ "--name": "Review", "--content": "Check", ...options }),
          reader,
        ),
      ).rejects.toThrow();
  });
  it("updates only the given Routine fields and rejects an empty patch", async () => {
    const definition = command("routine update");
    expect(
      (
        await definition.normalize(
          args(
            {
              "--name": "Updated review",
              "--content": "Check again",
              "--every-hours": "2",
              "--off": "true",
              "--expected-revision": "4",
            },
            ["routine_one"],
          ),
          reader,
        )
      ).input,
    ).toEqual({
      routine_id: "routine_one",
      name: "Updated review",
      instruction: "Check again",
      schedule: { kind: "every_n_hours", interval_hours: 2 },
      enabled: false,
      expected_revision: 4,
    });
    expect(
      (
        await definition.normalize(
          args({ "--no-mention": "true" }, ["routine_one"]),
          reader,
        )
      ).input,
    ).toEqual({ routine_id: "routine_one", mention_actor_id: null });
    for (const options of [
      {},
      { "--name": "x", "--on": "true", "--off": "true" },
      { "--name": "x", "--mention-actor-id": "self", "--no-mention": "true" },
      { "--name": "x", "--expected-revision": "0" },
    ] as Record<string, string>[])
      await expect(
        definition.normalize(args(options, ["routine_one"]), reader),
      ).rejects.toThrow();
    expect(
      renderBusinessResult("routine update", {
        routine: {
          id: "routine_one",
          name: "Updated review",
          instruction: "Check again",
          schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
          enabled: true,
        },
      }),
    ).toContain("Updated routine routine_one");
  });
  it("maps read section handles and only permits an offset with one section", async () => {
    const definition = command("knowledge read");
    const evidence = "raw_0123456789abcdef_0123456789abcdef";
    expect(
      (
        await definition.normalize(
          args({ "--section-id": ["part_one", "part_two"] }, [evidence]),
          reader,
        )
      ).input,
    ).toEqual({ evidenceId: evidence, sectionIds: ["part_one", "part_two"] });
    await expect(
      definition.normalize(
        args({ "--section-id": ["part_one", "part_two"], "--offset": "0" }, [
          evidence,
        ]),
        reader,
      ),
    ).rejects.toThrow();
  });
  it("reports an app write that TeamHub holds for confirmation", () => {
    const text = renderBusinessResult("apps execute", {
      confirmation: {
        status: "pending",
        roomId: "room_one",
        messageId: "message_card",
        interactionId: "interaction_one",
      },
    });
    expect(text).toContain("(card message_card)");
    expect(text).toContain("Do not run this command again");
    expect(renderBusinessResult("apps execute", { data: { id: 1 } })).toBe(
      'App tool result:\n{\n  "id": 1\n}',
    );
  });
  it("loads complete apps arguments from a JSON file and retains business names", async () => {
    const input = (
      await command("apps execute").normalize(
        args({
          "--connectionId": "connection_one",
          "--toolSlug": "NOTION_SEARCH",
          "--toolVersion": "20261013_01",
          "--arguments-file": "arguments.json",
        }),
        reader,
      )
    ).input;
    expect(input).toEqual({
      connectionId: "connection_one",
      toolSlug: "NOTION_SEARCH",
      toolVersion: "20261013_01",
      arguments: { query: "Research" },
    });
    expect(
      command("apps list").project?.({
        connections: [
          {
            connectionId: "connection_one",
            appKey: "notion",
            displayName: "Notion",
            identityLabel: "Personal",
          },
        ],
      }),
    ).toEqual({
      connections: [
        {
          connectionId: "connection_one",
          name: "notion",
          displayName: "Notion",
          identityLabel: "Personal",
        },
      ],
    });
  });
  it("renders Task status, approvals, activity and the last report", () => {
    const detail = renderBusinessResult("task check", {
      task: {
        task_id: "task_one",
        name: "Review",
        status: "waiting_for_approval",
        origin_room_id: "room_one",
        work_room_id: "room_work",
        created_at: "2026-10-27T01:00:00Z",
        status_since: "2026-10-27T01:05:00Z",
        recent_activity: [
          {
            at: "2026-10-27T01:05:00Z",
            kind: "waiting_for_approval",
            summary: "Run ended with 1 pending card",
          },
        ],
        pending_approvals: [
          {
            kind: "permission",
            id: "hi_one",
            title: "Run git push",
            created_at: "2026-10-27T01:04:00Z",
            expires_at: "2026-10-27T01:14:00Z",
          },
        ],
        last_report: { at: "2026-10-27T01:03:00Z", body: "Draft ready." },
        queued_message_count: 0,
      },
    });
    expect(detail).toContain("Task: Review (task_one)");
    expect(detail).toContain("Status: waiting_for_approval since");
    expect(detail).toContain(
      "permission: Run git push (expires 2026-10-27T01:14:00Z)",
    );
    expect(detail).toContain("Draft ready.");
    expect(
      renderBusinessResult("task check", {
        tasks: [
          {
            task_id: "task_one",
            name: "Review",
            status: "failed",
            reason: "agent_run_failed",
            created_at: "a",
            updated_at: "b",
          },
        ],
      }),
    ).toContain("task_one  Review  failed  agent_run_failed  b");
    expect(
      renderBusinessResult("task send", {
        accepted: true,
        task_id: "task_one",
        status: "running",
        delivery: "queued",
        duplicate_request: false,
      }),
    ).toBe("Message queued behind the running turn\nTask ID: task_one");
  });
});

describe("owner profile commands", () => {
  it("writes the whole Profile document from one JSON source with an optional base revision", async () => {
    const write = command("personal-profile write");
    await expect(write.normalize(args(), reader)).rejects.toThrow();
    expect(
      (
        await write.normalize(
          args({
            "--base-revision": "personal_profile_revision_one",
            "--file": "profile.json",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      base_revision_id: "personal_profile_revision_one",
      profile: personalProfileDocument,
    });
    const inline = JSON.stringify(personalProfileDocument);
    expect(
      (
        await write.normalize(
          args({ "--content": inline, "--source-app": ["gmail", "github"] }),
          reader,
        )
      ).input,
    ).toEqual({
      profile: personalProfileDocument,
      source_apps: ["gmail", "github"],
    });
    await expect(
      write.normalize(args({ "--content": "# Owner" }), reader),
    ).rejects.toMatchObject({
      code: "invalid_input",
      details: {
        issues: [
          {
            path: "--content",
            code: "invalid_json",
            message: "line 1, column 1: expected a value.",
          },
        ],
      },
    });
    await expect(
      write.normalize(
        args({ "--content": inline, "--file": "profile.json" }),
        reader,
      ),
    ).rejects.toThrow("--content, --file cannot be used together.");
    await expect(
      write.normalize(
        args({
          "--content": JSON.stringify({ ...personalProfileDocument, extra: 1 }),
        }),
        reader,
      ),
    ).rejects.toThrow();
    const withoutKind = {
      ...personalProfileDocument,
      background: {
        ...personalProfileDocument.background,
        timeline: personalProfileDocument.background.timeline.map(
          ({ kind: _kind, ...rest }) => rest,
        ),
      },
    };
    expect(
      (
        await write.normalize(
          args({ "--content": JSON.stringify(withoutKind) }),
          reader,
        )
      ).input,
    ).toEqual({ profile: withoutKind });
    expect(
      (await command("personal-profile show").normalize(args(), reader)).input,
    ).toEqual({});
  });
  it("updates only the given Account fields and requires one", async () => {
    const update = command("account-profile update");
    await expect(update.normalize(args(), reader)).rejects.toThrow(
      "One of --name, --bio, --organization is required.",
    );
    expect(
      (await update.normalize(args({ "--bio": "Builds things." }), reader))
        .input,
    ).toEqual({ bio: "Builds things." });
  });
});

describe("agent commands", () => {
  async function run(
    argv: string[],
    response: unknown,
    kind: "room" | "task" = "room",
  ) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(response));
    const stdout: string[] = [],
      stderr: string[] = [];
    const state = await mkdtemp(path.join(tmpdir(), "cli-agent-"));
    try {
      const exitCode = await runCli(argv, {
        cwd: state,
        env: writeCliConfig(path.join(state, "config"), {
          scope: { kind, id: `${kind}_fixture` },
        }),
        fetch: fetcher,
        readInput: async () => "Review every patch.\n",
        stdout: (value) => {
          stdout.push(value);
        },
        stderr: (value) => {
          stderr.push(value);
        },
      });
      return {
        exitCode,
        stdout: stdout.join(""),
        stderr: stderr.join(""),
        fetcher,
        body: () =>
          JSON.parse(displayText(fetcher.mock.calls[0]![1]!.body)) as Record<
            string,
            unknown
          >,
        path: () => new URL(displayText(fetcher.mock.calls[0]![0])).pathname,
      };
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  }

  it("reads one Agent with its complete prompt", async () => {
    const result = await run(["agent", "get", "--agent-id", "actor_two"], {
      actor_id: "actor_two",
      name: "Reviewer",
      description: "",
      prompt: "Review every patch.\nReport risks.",
    });
    expect(result.exitCode).toBe(0);
    expect(result.path()).toBe("/api/agent/v1/agents/get");
    expect(result.body()).toEqual({ actor_id: "actor_two" });
    expect(result.stdout).toBe(
      "Agent: Reviewer\nActor ID: actor_two\nDescription: —\nPrompt:\nReview every patch.\nReport risks.\n",
    );
  });

  it("creates an Agent from a prompt file and reports the Room it joined", async () => {
    const result = await run(
      [
        "agent",
        "create",
        "--name",
        "Reviewer",
        "--description",
        "Reviews patches",
        "--prompt-file",
        "-",
      ],
      { status: "applied", actor_id: "actor_two", room_id: "room_fixture" },
    );
    expect(result.exitCode).toBe(0);
    expect(result.path()).toBe("/api/agent/v1/agents");
    expect(result.body()).toEqual({
      name: "Reviewer",
      description: "Reviews patches",
      prompt: "Review every patch.\n",
      invocation_id: expect.stringMatching(/^agent-invocation-sha256:/u),
    });
    expect(result.stdout).toBe(
      "Created Agent actor_two in Room room_fixture. Wake it with an Agent reference in that Room.\n",
    );
  });

  it("creates a Room at once and names the Documents it did not deliver", async () => {
    const result = await run(
      [
        "room",
        "create",
        "--name",
        "Launch",
        "--member-id",
        "actor_two",
        "--content",
        "Plan the launch.",
      ],
      {
        accepted: true,
        status: "created",
        room_id: "room_new",
        skipped_artifacts: [
          { document_id: "document_gone", reason: "deleted" },
        ],
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.path()).toBe("/api/agent/v1/creation-approval-requests");
    expect(result.stdout).toBe(
      "Created Room room_new. Continue the work there; its handoff wakes you in that Room.\nNot delivered: document_gone (deleted)\n",
    );
    expect(
      renderBusinessResult("room create", {
        accepted: true,
        status: "pending_approval",
        creation_approval_request_id: "approval_one",
        message_id: "message_one",
      }),
    ).toContain("Room creation approval requested");
  });

  it("changes only the given fields and reports a pending card without failing", async () => {
    const result = await run(
      ["agent", "update", "--prompt", "Line one\\nLine two"],
      {
        status: "confirmation_pending",
        room_id: "room_fixture",
        message_id: "message_card",
        interaction_id: "interaction_one",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.path()).toBe("/api/agent/v1/agents/updates");
    expect(result.body()).toEqual({
      prompt: "Line one\nLine two",
      invocation_id: expect.stringMatching(/^agent-invocation-sha256:/u),
    });
    expect(result.stdout).toContain("(card message_card)");
    expect(result.stdout).toContain("expires after 24 hours");
    expect(result.stdout).toContain("Do not run this command again");
    expect(
      renderBusinessResult("agent update", {
        status: "applied",
        actor_id: "actor_two",
      }),
    ).toBe("Applied the change to Agent actor_two.");
  });

  it.each([
    [["agent", "update", "--agent-id", "actor_two"]],
    [["agent", "update", "--prompt", "One", "--prompt-file", "-"]],
    [["agent", "create", "--name", "Reviewer"]],
  ])("rejects %j before any request", async (argv) => {
    const result = await run(argv, {});
    expect(result.exitCode).toBe(2);
    expect(result.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["agent", "list"],
    ["agent", "get", "--agent-id", "actor_two"],
    ["agent", "create", "--name", "Reviewer", "--prompt", "Review."],
    ["agent", "update", "--name", "Reviewer"],
  ])("explains in a Task that the Meta must do %s %s", async (...argv) => {
    const result = await run([...argv, "--json"], {}, "task");
    expect(result.exitCode).toBe(4);
    expect(result.fetcher).not.toHaveBeenCalled();
    expect(JSON.parse(result.stderr).error).toMatchObject({
      code: "forbidden",
      message:
        "A Task cannot list, read, create, or change Agents. Say what you need in your final reply; the Meta that started the Task can do it.",
    });
  });
});

describe("profile command text output", () => {
  it("renders an empty Personal Profile with how to create one", () => {
    expect(
      renderBusinessResult("personal-profile show", { current: null }),
    ).toBe(
      "No Personal Profile yet. Write one with teamhub personal-profile write (omit --base-revision).",
    );
  });
  it("renders the current Personal Profile as its editable JSON document", () => {
    const profile = {
      ...personalProfileDocument,
      name: "\u9879\u76ee Owner",
    };
    expect(
      renderBusinessResult("personal-profile show", {
        current: {
          revision_id: "revision_one",
          profile,
          markdown: "# rendered",
          created_at: "2026-10-30T00:00:00Z",
        },
      }),
    ).toBe(
      `Revision: revision_one\nCreated at: 2026-10-30T00:00:00Z\nSource apps: unknown\nProfile (edit this JSON and write the complete document back):\n${JSON.stringify(profile, null, 2)}`,
    );
  });
  it("renders a published Personal Profile revision", () => {
    expect(
      renderBusinessResult("personal-profile write", {
        revision_id: "revision_two",
        created_at: "2026-10-30T00:00:00Z",
      }),
    ).toBe(
      "Published Personal Profile revision revision_two at 2026-10-30T00:00:00Z.",
    );
  });
  it.each(["account-profile show", "account-profile update"])(
    "renders %s as single-line Account fields",
    (command) => {
      expect(
        renderBusinessResult(command, {
          name: "Alice",
          bio: "Line one\nLine two",
          organization: "",
        }),
      ).toBe("Name: Alice\nBio: Line one\\nLine two\nOrganization: ");
    },
  );
  it("renders a written Tracking Item with the revision for later edits", () => {
    expect(
      renderBusinessResult("tracking-items add", {
        id: "ti_1",
        status: "open",
        revision: 1,
        kind: "todo",
        content: "Reply to the lab",
        due_at: null,
        due_text: "next week",
      }),
    ).toBe(
      "Tracking Item ti_1 (open, revision 1)\nKind: todo\nContent: Reply to the lab\nDue: next week",
    );
  });
  it("fails loudly for a command without a text renderer", () => {
    expect(() => renderBusinessResult("unknown command", {})).toThrow(
      "No business renderer for unknown command",
    );
  });
  // Without --json the CLI reports a missing renderer as connection_failed,
  // even after a successful write. An empty result may fail on missing
  // fields; only the missing-renderer fallback is a defect.
  it.each(businessCommandDefinitions.map((item) => [item.command.join(" ")]))(
    "has a text renderer for %s",
    (command) => {
      const definition = businessCommandDefinitions.find(
        (item) => item.command.join(" ") === command,
      )!;
      try {
        definition.render?.({});
      } catch (error) {
        expect(String(error)).not.toContain("No business renderer");
      }
    },
  );
});

describe("specialist bot mobilization commands", () => {
  it("normalizes task create with optional --agent-id and renders assignee", async () => {
    const create = command("task create");
    expect(
      (
        await create.normalize(
          args({
            "--name": "Audit migrations",
            "--requirement": "Check every migration file.",
            "--agent-id": "actor_specialist",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      name: "Audit migrations",
      requirement: "Check every migration file.",
      agent_id: "actor_specialist",
    });
    expect(
      renderBusinessResult("task create", {
        accepted: true,
        task_id: "task_1",
        assignee_agent_id: "actor_specialist",
        status: "running",
      }),
    ).toBe(
      "Task created and running\nTask ID: task_1\nAssignee: actor_specialist",
    );
  });

  it("normalizes task create with optional --wiki-context and renders mounted Wiki pages", async () => {
    const create = command("task create");
    expect(
      (
        await create.normalize(
          args({
            "--name": "Ship Wiki P1-2",
            "--requirement":
              "Deliver multi-agent proposals and task context mounting.",
            "--wiki-context": "auto",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      name: "Ship Wiki P1-2",
      requirement: "Deliver multi-agent proposals and task context mounting.",
      wiki_context: "auto",
    });
    expect(
      renderBusinessResult("task create", {
        accepted: true,
        task_id: "task_2",
        status: "running",
        mounted_wiki_pages: ["projects/lingerx", "adrs/river-queue"],
      }),
    ).toBe(
      "Task created and running\nTask ID: task_2\nMounted Wiki: projects/lingerx, adrs/river-queue",
    );
  });

  it("normalizes agent dispatch in direct and task modes and rejects invalid mode", async () => {
    const dispatch = command("agent dispatch");
    expect(dispatch.defaultTarget).toBe("room");
    expect(dispatch.unavailableInTask).toBeTruthy();

    expect(
      (
        await dispatch.normalize(
          args({
            "--agent-id": "actor_specialist",
            "--content": "Start auditing Q4 metrics.",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      agent_id: "actor_specialist",
      content: "Start auditing Q4 metrics.",
    });

    expect(
      (
        await dispatch.normalize(
          args({
            "--agent-id": "actor_specialist",
            "--content": "Run full release check.",
            "--mode": "task",
            "--name": "Release check",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      agent_id: "actor_specialist",
      content: "Run full release check.",
      mode: "task",
      name: "Release check",
    });

    await expect(
      dispatch.normalize(
        args({
          "--agent-id": "actor_specialist",
          "--content": "Hi",
          "--mode": "invalid",
        }),
        reader,
      ),
    ).rejects.toThrow();

    expect(
      renderBusinessResult("agent dispatch", {
        accepted: true,
        mode: "direct",
        agent_id: "actor_specialist",
        room_id: "room_direct_1",
        message_id: "msg_1",
      }),
    ).toBe(
      "Dispatched specialist Agent in its Direct Room\nAgent ID: actor_specialist\nRoom ID: room_direct_1\nMessage ID: msg_1",
    );

    expect(
      renderBusinessResult("agent dispatch", {
        accepted: true,
        mode: "task",
        agent_id: "actor_specialist",
        task_id: "task_99",
        status: "running",
      }),
    ).toBe(
      "Dispatched Task to specialist Agent\nAgent ID: actor_specialist\nTask ID: task_99\nStatus: running",
    );
  });

  it("normalizes routine create with --target-agent-id and renders room_id", async () => {
    const create = command("routine create");
    expect(
      (
        await create.normalize(
          args({
            "--name": "Morning CI watch",
            "--content": "Check overnight CI failures.",
            "--daily": "09:00",
            "--timezone": "UTC",
            "--target-agent-id": "actor_specialist",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      name: "Morning CI watch",
      instruction: "Check overnight CI failures.",
      schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
      target_agent_id: "actor_specialist",
    });

    expect(
      renderBusinessResult("routine create", {
        routine: {
          id: "routine_1",
          room_id: "room_direct_specialist",
          name: "Morning CI watch",
          instruction: "Check overnight CI failures.",
          enabled: true,
          mention_actor_id: "actor_specialist",
          schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
          revision: 1,
        },
      }),
    ).toContain("Room ID: room_direct_specialist");
  });

  it("normalizes task update with --state resolved", async () => {
    const update = command("task update");
    expect(
      (
        await update.normalize(
          args({
            "--task-id": "workitem_123",
            "--state": "resolved",
          }),
          reader,
        )
      ).input,
    ).toEqual({
      task_id: "workitem_123",
      state: "resolved",
    });
  });

  it("supports teamhub automation primary commands alongside 100% routine aliases", async () => {
    const subcommands = [
      "trigger-options",
      "create",
      "list",
      "show",
      "update",
      "pause",
      "enable",
      "run",
      "delete",
      "watch-pr",
      "watch-pr stop",
    ];
    for (const sub of subcommands) {
      const autoDef = command(`automation ${sub}`);
      const routineDef = command(`routine ${sub}`);
      expect(autoDef.toolName).toBe(routineDef.toolName);
      expect(autoDef.compatibilityAlias).toBe(false);
      expect(routineDef.compatibilityAlias).toBe(true);
    }

    // --in relative duration for once reminder
    const createAuto = command("automation create");
    const inResult = (
      await createAuto.normalize(
        args({
          "--name": "Call back",
          "--content": "Remind user to call Alex.",
          "--in": "1h30m",
          "--timezone": "Asia/Shanghai",
        }),
        reader,
      )
    ).input as {
      schedule: { kind: string; run_at: string; timezone?: string };
    };
    expect(inResult.schedule.kind).toBe("once");
    expect(inResult.schedule.timezone).toBe("Asia/Shanghai");
    expect(inResult.schedule.run_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/u,
    );

    // --in and --at are mutually exclusive
    await expect(
      createAuto.normalize(
        args({
          "--name": "Bad",
          "--content": "Conflict",
          "--in": "30m",
          "--at": "2026-12-30T10:00:00Z",
        }),
        reader,
      ),
    ).rejects.toThrow(/--at|--in/u);

    // once_wait with --for relative deadline
    const waitForResult = (
      await createAuto.normalize(
        args({
          "--name": "Wait on PR",
          "--content": "Report review outcome.",
          "--wait-source": "github",
          "--wait-key": "oldwinter/linger#42",
          "--wait-kind": ["review", "ci_passed"],
          "--for": "7d",
          "--timezone": "UTC",
        }),
        reader,
      )
    ).input as {
      schedule: {
        kind: string;
        wait_event_source: string;
        wait_event_key: string;
        wait_event_kinds: string[];
        run_at?: string;
      };
    };
    expect(waitForResult.schedule.kind).toBe("once_wait");
    expect(waitForResult.schedule.wait_event_source).toBe("github");
    expect(waitForResult.schedule.wait_event_kinds).toEqual([
      "review",
      "ci_passed",
    ]);
    expect(waitForResult.schedule.run_at).toMatch(/Z$/u);

    // once_wait omitting both --by and --for delegates default TTL to backend
    const waitDefaultTtl = (
      await createAuto.normalize(
        args({
          "--name": "Wait on issue",
          "--content": "Report Linear update.",
          "--wait-source": "linear",
          "--wait-key": "eng-123",
          "--wait-kind": "issue.update",
        }),
        reader,
      )
    ).input as {
      schedule: {
        kind: string;
        wait_event_source: string;
        wait_event_key: string;
        wait_event_kinds: string[];
        run_at?: string;
      };
    };
    expect(waitDefaultTtl.schedule).toEqual({
      kind: "once_wait",
      wait_event_source: "linear",
      wait_event_key: "eng-123",
      wait_event_kinds: ["issue.update"],
    });

    // Internal-only quota_reset must be rejected on create and update (both flag and --schedule JSON)
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait on quota",
          "--content": "Should fail.",
          "--wait-source": "quota_reset",
          "--wait-key": "claude:acct_1",
        }),
        reader,
      ),
    ).rejects.toMatchObject({
      message: "--wait-source has an invalid value.",
      details: {
        issues: [
          expect.objectContaining({
            path: "--wait-source",
            message: expect.stringContaining("github, linear, or webhook"),
          }),
        ],
      },
    });
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait on quota json",
          "--content": "Should fail.",
          "--schedule": JSON.stringify({
            kind: "once_wait",
            wait_event_source: "quota_reset",
            wait_event_key: "task_123",
          }),
        }),
        reader,
      ),
    ).rejects.toThrow();
    await expect(
      command("automation update").normalize(
        args(
          {
            "--wait-source": "quota_reset",
            "--wait-key": "task_123",
          },
          ["routine_one"],
        ),
        reader,
      ),
    ).rejects.toMatchObject({
      message: "--wait-source has an invalid value.",
      details: {
        issues: [
          expect.objectContaining({
            path: "--wait-source",
            message: expect.stringContaining("github, linear, or webhook"),
          }),
        ],
      },
    });

    // Existing internal quota_reset records remain readable in automation show and list
    const renderedQuotaShow = renderBusinessResult("automation show", {
      routine: {
        id: "routine_quota_internal",
        room_id: "room_one",
        name: "Resume after quota reset: Deploy",
        instruction: "Resume waiting task.",
        enabled: true,
        revision: 1,
        schedule: {
          kind: "once_wait",
          wait_event_source: "quota_reset",
          wait_event_key: "task_123",
          run_at: "2026-12-30T18:00:00Z",
          timezone: "UTC",
        },
      },
    });
    expect(renderedQuotaShow).toContain("once_wait quota_reset task_123");
    const renderedQuotaList = renderBusinessResult("automation list", {
      routines: [
        {
          id: "routine_quota_internal",
          name: "Resume after quota reset: Deploy",
          instruction: "Resume waiting task.",
          enabled: true,
          revision: 1,
          schedule: {
            kind: "once_wait",
            wait_event_source: "quota_reset",
            wait_event_key: "task_123",
            run_at: "2026-12-30T18:00:00Z",
            timezone: "UTC",
          },
        },
      ],
    });
    expect(renderedQuotaList).toContain("quota_reset");

    // --by and --for conflict on once_wait
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait conflict",
          "--content": "Conflict",
          "--wait-source": "github",
          "--wait-key": "oldwinter/linger#42",
          "--by": "2026-12-30T10:00:00Z",
          "--for": "2h",
        }),
        reader,
      ),
    ).rejects.toThrow(/--by|--for/u);

    // automation update supports --in
    const updateAuto = command("automation update");
    const updateIn = (
      await updateAuto.normalize(
        args({ "--in": "45m", "--timezone": "UTC" }, ["routine_one"]),
        reader,
      )
    ).input as {
      routine_id: string;
      schedule: { kind: string; run_at: string };
    };
    expect(updateIn.routine_id).toBe("routine_one");
    expect(updateIn.schedule.kind).toBe("once");
    expect(updateIn.schedule.run_at).toMatch(/Z$/u);

    // automation show normalization & rich rendering
    const showAuto = command("automation show");
    expect(
      (
        await showAuto.normalize(
          args({ "--target-agent-id": "actor_specialist" }, ["routine_show_1"]),
          reader,
        )
      ).input,
    ).toEqual({
      routine_id: "routine_show_1",
      target_agent_id: "actor_specialist",
    });

    const renderedShow = renderBusinessResult("automation show", {
      routine: {
        id: "routine_show_1",
        room_id: "room_one",
        name: "Watch PR oldwinter/linger#42",
        instruction: "Check CI and reviews.",
        enabled: true,
        revision: 4,
        created_by_actor_id: "actor_owner",
        mention_actor_id: "actor_general",
        model_override: "fast",
        precheck_command: "git status -s",
        schedule: {
          kind: "once_wait",
          wait_event_source: "github",
          wait_event_key: "oldwinter/linger#42",
          wait_event_kinds: ["ci_passed", "ci_failed"],
          run_at: "2026-12-30T18:00:00Z",
          timezone: "UTC",
        },
        watch_pr: {
          pr_subject: "oldwinter/linger#42",
          attempt: 1,
          max_attempts: 3,
          awaiting_push: true,
          last_head_sha: "abc1234",
        },
        last_fire_at: "2026-12-20T10:00:00Z",
        last_fire_status: "fired",
        last_fire_detail: "CI passed",
      },
    });
    expect(renderedShow).toContain("Automation routine_show_1");
    expect(renderedShow).toContain("Name: Watch PR oldwinter/linger#42");
    expect(renderedShow).toContain("Enabled: true");
    expect(renderedShow).toContain("Revision: 4");
    expect(renderedShow).toContain("Created by: actor_owner");
    expect(renderedShow).toContain("Deadline: 2026-12-30T18:00:00Z");
    expect(renderedShow).toContain("PR: oldwinter/linger#42");
    expect(renderedShow).toContain("Attempts: 1/3");
    expect(renderedShow).toContain("Awaiting push: true");
    expect(renderedShow).toContain("Head SHA: abc1234");
    expect(renderedShow).toContain("Precheck command: git status -s");
    expect(renderedShow).toContain("Model override: fast");
    expect(renderedShow).toContain("Last fire status: fired");
    expect(renderedShow).toContain("Last fire at: 2026-12-20T10:00:00Z");
    expect(renderedShow).toContain("Last fire detail: CI passed");
  });

  it("blocks trigger-options in Task context and separates plain once_wait kinds, watch-pr kinds, and unavailability warnings in Room context", async () => {
    for (const cmdName of [
      "automation trigger-options",
      "routine trigger-options",
    ]) {
      const def = command(cmdName);
      expect(def.defaultTarget).toBe("room");
      expect(def.unavailableInTask).toContain("Task context");
    }

    const taskRoot = await mkdtemp(
      path.join(tmpdir(), "teamhub-trigger-task-"),
    );
    const roomRoot = await mkdtemp(
      path.join(tmpdir(), "teamhub-trigger-room-"),
    );
    try {
      const taskEnv = writeCliConfig(taskRoot, {
        scope: { kind: "task", id: "task_one" },
      });
      const taskFetch = vi.fn<typeof fetch>();
      for (const argv of [
        ["automation", "trigger-options"],
        ["routine", "trigger-options"],
      ]) {
        let stderr = "";
        const code = await runCli(argv, {
          cwd: taskRoot,
          env: taskEnv,
          fetch: taskFetch,
          stdout: () => {},
          stderr: (chunk) => {
            stderr += chunk;
          },
        });
        expect(code, argv.join(" ")).not.toBe(0);
        expect(stderr).toContain("Task context");
      }
      expect(taskFetch).not.toHaveBeenCalled();

      const roomEnv = writeCliConfig(roomRoot, {
        scope: { kind: "room", id: "room_one" },
      });
      const roomFetch = vi.fn<typeof fetch>(async () =>
        Response.json({
          room_id: "room_one",
          cadences: [
            {
              kind: "once_wait",
              description: "Wait once for an external event.",
              cli_flags: ["--wait-source", "--wait-key", "--wait-kind"],
              requires_timezone: false,
            },
          ],
          limits: {
            min_interval_minutes: 10,
            max_interval_minutes: 10080,
            interval_step_minutes: 10,
            max_routines_per_room: 100,
            once_wait_default_ttl_seconds: 2592000,
            watch_pr_default_ttl_seconds: 7200,
            watch_pr_max_ttl_seconds: 604800,
            watch_pr_default_max_attempts: 2,
            watch_pr_max_attempts: 3,
          },
          app_listeners: [
            {
              app: "slack",
              connected: true,
              active_listener_count: 0,
              listener_enabled: false,
            },
          ],
          once_wait_sources: [
            {
              source: "github",
              description: "Raw GitHub webhook events.",
              key_format: "owner/repo#number",
              watch_pr_supported: true,
              event_kinds: [
                { kind: "check_run", description: "Check run event." },
                { kind: "pull_request", description: "PR event." },
              ],
            },
            {
              source: "linear",
              description: "Raw Linear webhook events.",
              key_format: "eng-123",
              watch_pr_supported: false,
              event_kinds: [
                { kind: "issue.update", description: "Issue updated." },
              ],
            },
          ],
          watch_pr_event_kinds: [
            { kind: "ci_failed", description: "CI failed." },
            { kind: "pr_merged", description: "PR merged." },
          ],
          webhooks: {
            supported_adapters: ["standard", "github", "linear"],
            endpoints: [],
          },
          availability: {
            connected_apps: "available",
            room_routines: "available",
            webhooks: "unavailable",
            warnings: [
              "Webhook endpoints lookup is temporarily unavailable; webhooks.endpoints may be incomplete.",
            ],
          },
        }),
      );

      let stdout = "";
      const code = await runCli(["automation", "trigger-options"], {
        cwd: roomRoot,
        env: roomEnv,
        fetch: roomFetch,
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(stdout).toContain(
        "Once-wait event sources (plain --wait-source / --wait-kind):",
      );
      expect(stdout).toContain("once_wait kinds: check_run, pull_request");
      expect(stdout).toContain("once_wait kinds: issue.update");
      expect(stdout).toContain(
        "Watch-PR normalized event kinds (automation watch-pr only):",
      );
      expect(stdout).toContain("ci_failed, pr_merged");
      expect(stdout).toContain("Warnings:");
      expect(stdout).toContain("(unavailable — webhook lookup failed)");
      expect(stdout).not.toContain("(none configured)");
      expect(stdout).not.toContain("quota_reset");
    } finally {
      await rm(taskRoot, { recursive: true, force: true });
      await rm(roomRoot, { recursive: true, force: true });
    }
  });

  it("resolves automation update revision via /routines/get (supporting 51st+ and cross-agent routines)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "teamhub-update-rev-"));
    try {
      const env = writeCliConfig(root, {
        scope: { kind: "room", id: "room_one" },
      });
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        calls.push({ url, body });
        if (url.endsWith("/api/agent/v1/routines/query")) {
          throw new Error(
            "automation update must use /routines/get, never 50-item /routines/query",
          );
        }
        if (url.endsWith("/api/agent/v1/routines/get")) {
          return Response.json({
            routine: {
              id: body.routine_id,
              name: "Old Name",
              instruction: "Old instruction",
              schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
              enabled: true,
              revision: body.target_agent_id ? 11 : 7,
            },
          });
        }
        if (url.endsWith("/api/agent/v1/routines/updates")) {
          return Response.json({
            routine: {
              id: body.routine_id,
              name: body.name ?? "Old Name",
              instruction: "Old instruction",
              schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
              enabled: true,
              revision: Number(body.expected_revision) + 1,
            },
          });
        }
        throw new Error(`unexpected url ${url}`);
      });

      // 1. 51st+ routine in current room
      const code51 = await runCli(
        ["automation", "update", "routine_51", "--name", "Fifty-First"],
        {
          cwd: root,
          env,
          fetch: fetchMock,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(code51).toBe(0);
      expect(calls[0]?.url).toContain("/api/agent/v1/routines/get");
      expect(calls[0]?.body).toEqual({ routine_id: "routine_51" });
      expect(calls[1]?.url).toContain("/api/agent/v1/routines/updates");
      expect(calls[1]?.body.expected_revision).toBe(7);

      // 2. Cross-agent routine forwarding target_agent_id
      const codeCross = await runCli(
        [
          "automation",
          "update",
          "routine_cross_99",
          "--target-agent-id",
          "actor_specialist",
          "--name",
          "Cross Updated",
        ],
        {
          cwd: root,
          env,
          fetch: fetchMock,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(codeCross).toBe(0);
      expect(calls[2]?.url).toContain("/api/agent/v1/routines/get");
      expect(calls[2]?.body).toEqual({
        routine_id: "routine_cross_99",
        target_agent_id: "actor_specialist",
      });
      expect(calls[3]?.url).toContain("/api/agent/v1/routines/updates");
      expect(calls[3]?.body.expected_revision).toBe(11);
      expect(calls[3]?.body.target_agent_id).toBe("actor_specialist");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
