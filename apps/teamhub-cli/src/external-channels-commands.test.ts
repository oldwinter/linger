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

async function setupContext(scopeKind: "room" | "task" = "room") {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-extchan-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: {
      kind: scopeKind,
      id: scopeKind === "room" ? "room_one" : "task_one",
    },
  });
  return { root, env };
}

async function execCli(
  args: readonly string[],
  fetchImpl: typeof fetch,
  scopeKind: "room" | "task" = "room",
): Promise<{ code: number; stdout: string; stderr: string }> {
  const { root, env } = await setupContext(scopeKind);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: root,
    env,
    fetch: fetchImpl,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestBodyJson(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("external channel CLI commands", () => {
  it("allows and lists external askers", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/api/agent/v1/external-channels/askers/allow")) {
        const body = requestBodyJson(init);
        expect(body).toEqual({
          provider: "slack",
          workspace_id: "T012345",
          external_user_id: "U99999",
          display_name: "Alice",
        });
        return Response.json(
          {
            id: "eask_0123456789abcdef0123456789abcdef",
            tenant_id: "tenant_1",
            agent_actor_id: "actor_agent",
            provider: "slack",
            workspace_id: "T012345",
            external_user_id: "U99999",
            display_name: "Alice",
            granted_by_actor_id: "actor_owner",
            status: "active",
            created_at: "2026-10-27T00:00:00Z",
            updated_at: "2026-10-27T00:00:00Z",
          },
          { status: 201 },
        );
      }
      return Response.json({
        items: [],
        active_count: 0,
        max_active: 200,
      });
    });

    const res = await execCli(
      [
        "channel",
        "askers",
        "allow",
        "--provider",
        "slack",
        "--workspace",
        "T012345",
        "--user",
        "U99999",
        "--name",
        "Alice",
      ],
      fetchMock,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Allowed external asker");
    expect(res.stdout).toContain("Alice");
  });

  it("supports --leave-thread muting and rejects conflicting positional + flag", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      expect(requestUrl(input)).toContain(
        "/api/agent/v1/external-channels/threads/leave",
      );
      const body = requestBodyJson(init);
      expect(body).toEqual({
        link_id: "ecl_0123456789abcdef0123456789abcdef",
      });
      return Response.json({
        id: "ecl_0123456789abcdef0123456789abcdef",
        tenant_id: "tenant_1",
        agent_actor_id: "actor_agent",
        provider: "github",
        workspace_id: "acme/core",
        channel_id: "acme/core",
        thread_id: "#42",
        room_id: "room_1",
        trigger_external_user_id: "alice",
        trigger_display_name: "Alice",
        triggered_by_owner: false,
        external_url: "https://github.com/acme/core/issues/42",
        deep_link: {
          label: "Open in Linger",
          url: "http://localhost:3000/t/tenant_1/rooms/room_1/chat",
        },
        muted_at: "2026-10-27T01:00:00Z",
        created_at: "2026-10-27T00:00:00Z",
        updated_at: "2026-10-27T00:00:00Z",
      });
    });

    const ok = await execCli(
      [
        "channel",
        "threads",
        "leave",
        "--leave-thread",
        "ecl_0123456789abcdef0123456789abcdef",
      ],
      fetchMock,
    );
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("Left and muted external thread");
    expect(ok.stdout).toContain("[muted]");

    const conflict = await execCli(
      [
        "channel",
        "threads",
        "leave",
        "ecl_0123456789abcdef0123456789abcdef",
        "--leave-thread",
        "ecl_0123456789abcdef0123456789abcdef",
      ],
      fetchMock,
    );
    expect(conflict.code).toBe(2);
  });

  it("prepares watermarked reply for non-owner external thread", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        link_id: "ecl_0123456789abcdef0123456789abcdef",
        provider: "linear",
        workspace_id: "org_1",
        channel_id: "ENG",
        thread_id: "ENG-42",
        body: "Fix ready.\n\n[Open in Linger](http://localhost:3000/t/t1/rooms/r1/chat)\n\nasked by Alice via CodeBot",
        attribution_applied: true,
        attribution_footer: "asked by Alice via CodeBot",
        deep_link: {
          label: "Open in Linger",
          url: "http://localhost:3000/t/t1/rooms/r1/chat",
        },
        skipped_mirror_policy: false,
      }),
    );

    const res = await execCli(
      [
        "channel",
        "reply-prepare",
        "ecl_0123456789abcdef0123456789abcdef",
        "--body",
        "Fix ready.",
      ],
      fetchMock,
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("asked by Alice via CodeBot");
    expect(res.stdout).toContain("Open in Linger");
  });

  it("blocks mutating channel commands inside a delegated Task context", async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.reject(new Error("must not call network from Task context")),
    );
    const res = await execCli(
      [
        "channel",
        "askers",
        "allow",
        "--provider",
        "slack",
        "--workspace",
        "T012345",
        "--user",
        "U99999",
      ],
      fetchMock,
      "task",
    );
    expect(res.code).toBe(4);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
