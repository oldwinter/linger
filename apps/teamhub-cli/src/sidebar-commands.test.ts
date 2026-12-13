import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const sampleSidebarResponse = {
  sort_mode: "default",
  pinned_order: ["room_pin_1"],
  manual_order: [],
  custom_sections: [
    {
      id: "sec_life",
      name: "Daily Life",
      room_ids: ["room_direct_1", "room_collab_1"],
      collapsed: false,
      rooms: [
        {
          room_id: "room_direct_1",
          name: "Health Bot",
          kind: "direct",
          direct_agent_actor_id: "actor_bot_1",
          pinned: false,
        },
        {
          room_id: "room_collab_1",
          name: "Life Squad",
          kind: "group",
          pinned: false,
        },
      ],
    },
  ],
  collapsed_sections: {},
  pinned_rooms: [
    {
      room_id: "room_pin_1",
      name: "Control Center",
      kind: "direct",
      direct_agent_actor_id: "actor_anotherme",
      pinned: true,
    },
  ],
  ungrouped_rooms: [],
  updated_at: "2026-12-13T10:00:00Z",
  affected_section_id: "sec_life",
  resolved_room_ids: ["room_direct_1", "room_collab_1"],
};

async function runConfigured(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
    responder?: (request: Request) => Response | Promise<Response>;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-sidebar-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: options.scope ?? { kind: "room", id: "room_one" },
  });
  const requests: {
    method: string;
    path: string;
    headers: Headers;
    body?: unknown;
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    requests.push({
      method: request.method,
      path: url.pathname,
      headers: request.headers,
      body: text ? JSON.parse(text) : undefined,
    });
    if (options.responder) return await options.responder(request);
    return Response.json(sampleSidebarResponse);
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: root,
    env,
    fetch: fetcher,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), requests };
}

describe("sidebar CLI commands", () => {
  it("reads synchronized sidebar organization and renders groups and pinned rooms", async () => {
    const res = await runConfigured(["sidebar", "show"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0]).toMatchObject({
      method: "GET",
      path: "/api/agent/v1/sidebar",
    });
    expect(res.stdout).toContain("Sidebar: sort=default  groups=1  pinned=1");
    expect(res.stdout).toContain("Daily Life (sec_life, 2 room(s))");
    expect(res.stdout).toContain(
      "Health Bot (room_direct_1 [direct] agent=actor_bot_1)",
    );
    expect(res.stdout).toContain(
      "Control Center (room_pin_1 [direct] agent=actor_anotherme)",
    );
  });

  it("creates a custom group with repeated and comma-separated --agent-id and --room-id flags and forwards --operation-id", async () => {
    const res = await runConfigured([
      "sidebar",
      "group",
      "create",
      "Daily Life",
      "--agent-id",
      "actor_bot_1,actor_bot_2",
      "--agent-id",
      "actor_bot_3",
      "--room-id",
      "room_collab_1",
      "--id",
      "sec_life",
      "--collapsed",
      "--operation-id",
      "op-life-create-1",
      "--json",
    ]);
    expect(res.code).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/groups",
      body: {
        id: "sec_life",
        name: "Daily Life",
        room_ids: ["room_collab_1"],
        agent_ids: ["actor_bot_1", "actor_bot_2", "actor_bot_3"],
        collapsed: true,
      },
    });
    expect(res.requests[0]!.headers.get("x-teamhub-operation-id")).toBe(
      "op-life-create-1",
    );
    expect(JSON.parse(res.stdout)).toMatchObject({
      affected_section_id: "sec_life",
      sort_mode: "default",
    });
  });

  it("sends rename, delete, add, remove, sort, collapse, and pin payloads cleanly", async () => {
    const rename = await runConfigured([
      "sidebar",
      "group",
      "rename",
      "sec_life",
      "Home Life",
      "--json",
    ]);
    expect(rename.code).toBe(0);
    expect(rename.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/groups/rename",
      body: { group: "sec_life", name: "Home Life" },
    });

    const del = await runConfigured([
      "sidebar",
      "group",
      "delete",
      "sec_life",
      "--json",
    ]);
    expect(del.code).toBe(0);
    expect(del.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/groups/delete",
      body: { group: "sec_life" },
    });

    const add = await runConfigured([
      "sidebar",
      "group",
      "add",
      "sec_life",
      "--agent-id",
      "actor_bot_1",
      "--room-id",
      "room_collab_1",
      "--json",
    ]);
    expect(add.code).toBe(0);
    expect(add.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/groups/rooms/add",
      body: {
        group: "sec_life",
        room_ids: ["room_collab_1"],
        agent_ids: ["actor_bot_1"],
      },
    });

    const remove = await runConfigured([
      "sidebar",
      "group",
      "remove",
      "sec_life",
      "--agent-id",
      "actor_bot_1",
      "--json",
    ]);
    expect(remove.code).toBe(0);
    expect(remove.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/groups/rooms/remove",
      body: { group: "sec_life", agent_ids: ["actor_bot_1"] },
    });

    const sort = await runConfigured([
      "sidebar",
      "sort",
      "manual",
      "--manual-order",
      "room_a,room_b",
      "--manual-agent",
      "actor_bot_1",
      "--json",
    ]);
    expect(sort.code).toBe(0);
    expect(sort.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/sort",
      body: {
        sort_mode: "manual",
        manual_order: ["room_a", "room_b"],
        manual_agent_ids: ["actor_bot_1"],
      },
    });

    const collapse = await runConfigured([
      "sidebar",
      "collapse",
      "sec_life",
      "--expanded",
      "--json",
    ]);
    expect(collapse.code).toBe(0);
    expect(collapse.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/collapse",
      body: { section: "sec_life", collapsed: false },
    });

    const unpin = await runConfigured([
      "sidebar",
      "pin",
      "--room-id",
      "room_collab_1",
      "--unpin",
      "--json",
    ]);
    expect(unpin.code).toBe(0);
    expect(unpin.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/pin",
      body: { room_ids: ["room_collab_1"], pinned: false },
    });

    const orderOnly = await runConfigured([
      "sidebar",
      "pin",
      "--room-id",
      "room_b,room_a",
      "--order",
      "--json",
    ]);
    expect(orderOnly.code).toBe(0);
    expect(orderOnly.requests[0]).toMatchObject({
      method: "POST",
      path: "/api/agent/v1/sidebar/pin",
      body: { room_ids: ["room_b", "room_a"], pinned: true, order_only: true },
    });
  });

  it("blocks invalid inputs offline and refuses Tier B writes inside a Task context", async () => {
    const missingTargets = await runConfigured([
      "sidebar",
      "group",
      "add",
      "sec_life",
    ]);
    expect(missingTargets.code).toBe(2);
    expect(missingTargets.requests).toHaveLength(0);

    const badSort = await runConfigured(["sidebar", "sort", "alphabetical"]);
    expect(badSort.code).toBe(2);
    expect(badSort.requests).toHaveLength(0);

    const pinConflict = await runConfigured([
      "sidebar",
      "pin",
      "--room-id",
      "room_one",
      "--unpin",
      "--order",
    ]);
    expect(pinConflict.code).toBe(2);
    expect(pinConflict.requests).toHaveLength(0);

    const taskWrite = await runConfigured(
      ["sidebar", "group", "create", "Blocked In Task"],
      { scope: { kind: "task", id: "workitem_task_1" } },
    );
    expect(taskWrite.code).toBe(4);
    expect(taskWrite.requests).toHaveLength(0);

    // Tier A read remains allowed in a Task context.
    const taskRead = await runConfigured(["sidebar", "show", "--json"], {
      scope: { kind: "task", id: "workitem_task_1" },
    });
    expect(taskRead.code).toBe(0);
    expect(taskRead.requests).toHaveLength(1);
  });
});
