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

async function runConfigured(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-msg-pins-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: options.scope ?? { kind: "room", id: "room_ctx" },
  });
  const requests: {
    method: string;
    path: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    requests.push({
      method: request.method,
      path: url.pathname,
      headers: request.headers,
      body,
    });
    if (url.pathname === "/api/agent/v1/messages/pins/list") {
      return Response.json({
        room_id: typeof body.room_id === "string" ? body.room_id : "room_ctx",
        items: [
          {
            message_id: "msg_1",
            room_id:
              typeof body.room_id === "string" ? body.room_id : "room_ctx",
            room_seq: 12,
            body: "Release checklist pinned",
            message_kind: "conversation",
            author: { id: "actor_1", kind: "human", display_name: "Alice" },
            pinned_by_actor_id: "actor_1",
            pinned_at: "2026-12-14T09:00:00Z",
            created_at: "2026-12-14T08:50:00Z",
          },
        ],
      });
    }
    return Response.json({
      room_id: typeof body.room_id === "string" ? body.room_id : "room_ctx",
      message_id: String(body.message_id),
      pinned: url.pathname === "/api/agent/v1/messages/pin",
    });
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: root,
    env,
    fetch: fetcher,
    stdout: (chunk) => {
      stdout.push(chunk);
    },
    stderr: (chunk) => {
      stderr.push(chunk);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), requests };
}

describe("message pin CLI commands", () => {
  it("lists pinned messages in current or explicit Room", async () => {
    const defRes = await runConfigured(["message", "pins", "--json"]);
    expect(defRes.code, defRes.stderr).toBe(0);
    expect(defRes.requests[0]?.path).toBe("/api/agent/v1/messages/pins/list");
    expect(defRes.requests[0]?.body).toEqual({});
    expect(JSON.parse(defRes.stdout)).toMatchObject({ room_id: "room_ctx" });

    const textRes = await runConfigured([
      "message",
      "pins",
      "--room-id",
      "room_9",
    ]);
    expect(textRes.code, textRes.stderr).toBe(0);
    expect(textRes.requests[0]?.body).toEqual({ room_id: "room_9" });
    expect(textRes.stdout).toContain("Pinned messages in room_9: 1");
    expect(textRes.stdout).toContain("Release checklist pinned");
  });

  it("pins and unpins a message with --operation-id forwarding and rejects missing message-id", async () => {
    const pinRes = await runConfigured([
      "message",
      "pin",
      "msg_1",
      "--room-id",
      "room_9",
      "--operation-id",
      "op_pin_1",
      "--json",
    ]);
    expect(pinRes.code, pinRes.stderr).toBe(0);
    expect(pinRes.requests[0]?.path).toBe("/api/agent/v1/messages/pin");
    expect(pinRes.requests[0]?.headers.get("x-teamhub-operation-id")).toBe(
      "op_pin_1",
    );
    expect(pinRes.requests[0]?.body).toEqual({
      room_id: "room_9",
      message_id: "msg_1",
      operation_id: "op_pin_1",
    });
    expect(JSON.parse(pinRes.stdout)).toMatchObject({
      room_id: "room_9",
      message_id: "msg_1",
      pinned: true,
    });

    const unpinRes = await runConfigured(["message", "unpin", "msg_1"]);
    expect(unpinRes.code, unpinRes.stderr).toBe(0);
    expect(unpinRes.requests[0]?.path).toBe("/api/agent/v1/messages/unpin");
    expect(unpinRes.stdout).toContain(
      "Unpinned message msg_1 in room room_ctx.",
    );

    const missing = await runConfigured(["message", "pin"]);
    expect(missing.code).toBe(2);
    expect(missing.requests).toHaveLength(0);
  });
});
