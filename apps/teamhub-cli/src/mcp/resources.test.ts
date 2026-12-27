import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeCliConfig } from "../test-support/cli-config.js";
import { requestUrlText } from "../test-support/fetch-text.js";
import { JSONRPC_ERROR, type JsonRpcResponse } from "./protocol.js";
import { createMcpServer } from "./server.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createResourceServer(fetchImpl: typeof fetch) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-res-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-res-cfg-"));
  roots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_mcp_res_token_123456",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(fetchImpl);
  const server = createMcpServer({
    cwd,
    env,
    fetch: fetcher,
    readOnly: true,
  });

  const rpc = async (method: string, params?: unknown) =>
    (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    )) as JsonRpcResponse;

  return { server, fetcher, rpc };
}

describe("MCP read-only linger:// resources", () => {
  it("lists static resources and resource templates with valid schemas", async () => {
    const { rpc, fetcher } = createResourceServer(async () => {
      throw new Error("list methods must not call fetch");
    });

    const listRes = await rpc("resources/list");
    expect("result" in listRes).toBe(true);
    if ("result" in listRes) {
      const { resources } = listRes.result as {
        resources: Array<{ uri: string; name: string; mimeType: string }>;
      };
      expect(resources.map((r) => r.uri)).toEqual([
        "linger://whoami/capabilities",
        "linger://models/status",
        "linger://rooms",
        "linger://pulse/goals",
        "linger://brief/today",
      ]);
      expect(resources.every((r) => r.mimeType === "application/json")).toBe(
        true,
      );
    }

    const templatesRes = await rpc("resources/templates/list");
    expect("result" in templatesRes).toBe(true);
    if ("result" in templatesRes) {
      const { resourceTemplates } = templatesRes.result as {
        resourceTemplates: Array<{
          uriTemplate: string;
          name: string;
          mimeType: string;
        }>;
      };
      expect(resourceTemplates.map((t) => t.uriTemplate)).toEqual([
        "linger://rooms/{roomId}/recent",
        "linger://docs/{docId}",
        "linger://wiki/memory/{entryId}",
      ]);
      expect(
        resourceTemplates.every((t) => t.mimeType === "application/json"),
      ).toBe(true);
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reads every static and templated linger:// resource via verified /api/agent/v1/* endpoints", async () => {
    const docMarkdown = "# Architecture Spec\n\nWave 5 MCP Server.\n";
    const docBytes = Buffer.from(docMarkdown, "utf8");
    const docSha256 = createHash("sha256").update(docBytes).digest("hex");
    const encodedFilename = Buffer.from("spec.md", "utf8").toString(
      "base64url",
    );

    const requestedEndpoints: string[] = [];
    const { rpc } = createResourceServer(async (url, init) => {
      const urlText = requestUrlText(url);
      const parsedUrl = new URL(urlText);
      requestedEndpoints.push(`${init?.method ?? "GET"} ${parsedUrl.pathname}`);

      if (parsedUrl.pathname === "/api/agent/v1/whoami/capabilities") {
        return Response.json({
          actor: {
            kind: "anotherme",
            agent_id: "agent_alpha",
            tenant_id: "tenant_alpha",
            task_context: false,
            sponsor_bound: true,
          },
          policy: {
            mode: "default",
            read_only_sweep: false,
            external_taint: false,
            allowed_tiers: ["tier_a", "tier_b"],
            allowed_action_count: 88,
            restricted_reasons: [],
          },
          sandbox_passport: null,
          output_controls: {
            supported_flags: ["fields", "compact", "max_tokens"],
          },
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/models/status") {
        return Response.json({
          computer_id: "comp_1",
          online: true,
          available: true,
          mode: "local",
          runtime: "omlx",
          runtime_model: "qwen3-4b:Q4_K_M",
          byok_configured: false,
          byok_key_saved: false,
          loaded_models: ["qwen3-4b:Q4_K_M"],
          downloaded_count: 2,
          free_memory_gb: 14.2,
          total_memory_gb: 32,
          disk_free_gb: 120,
          multimodal: {
            image_ready: true,
            video_ready: false,
            exclusive_active: false,
          },
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/sidebar") {
        return Response.json({
          sort_mode: "default",
          pinned_order: ["room_alpha"],
          manual_order: [],
          custom_sections: [],
          collapsed_sections: {},
          pinned_rooms: [
            {
              room_id: "room_alpha",
              name: "Engineering",
              kind: "group",
              pinned: true,
            },
          ],
          ungrouped_rooms: [],
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/personal-pulse/goals/query") {
        return Response.json({
          goals: [
            {
              id: "goal_w5",
              title: "Unified MCP Server",
              outcome: "Ship Wave 5",
              status: "active",
              health: "on_track",
              cadence: "weekly",
              contract_locked: true,
              contract_revision: 1,
              progress_percent: 90,
              checkpoints: [],
              boundaries: {},
              linked_work_item_ids: [],
            },
          ],
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/brief/today") {
        return Response.json({
          generated_at: "2026-12-27T08:00:00Z",
          window_hours: 24,
          pending_confirmations: [],
          active_work_items: [
            {
              id: "wi_w6",
              room_id: "room_alpha",
              title: "Wave 6 brief resource",
              status: "in_progress",
              updated_at: "2026-12-27T07:55:00Z",
            },
          ],
          recent_failed_runs: [],
          active_goals: [],
          summary_counts: {
            pending_confirmations: 0,
            active_work_items: 1,
            recent_failed_runs: 0,
            active_goals: 0,
            truncated: false,
          },
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/messages/read") {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        expect(body).toEqual({ inbox_id: "room:room_alpha", limit: 20 });
        return Response.json({
          mode: "inbox",
          inbox_id: "room:room_alpha",
          messages: [
            {
              message_id: "msg_1",
              inbox_id: "room:room_alpha",
              author_actor_id: "actor_human",
              author: "Owner",
              author_kind: "human",
              body: "Hello room",
              segments: [{ type: "text", content: "Hello room" }],
              message_kind: "conversation",
              created_at: "2026-12-27T07:00:00Z",
              context_message_ids: [],
              resource_references: [],
              context_messages: [],
            },
          ],
          has_more: false,
        });
      }

      if (
        parsedUrl.pathname === "/api/agent/v1/files/document_spec_1/content"
      ) {
        expect(parsedUrl.searchParams.get("format")).toBe("markdown");
        return new Response(docBytes, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "x-content-sha256": docSha256,
            "x-document-version-id": "rev_42",
            "x-document-filename": encodedFilename,
            "x-document-read-only": "false",
          },
        });
      }

      if (parsedUrl.pathname === "/api/agent/v1/wiki/memory/get") {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        expect(body).toEqual({
          entry_id: "memory_0123456789abcdef01234567",
        });
        return Response.json({
          id: "memory_0123456789abcdef01234567",
          kind: "daily",
          path: "daily/2026-12-27.md",
          title: "Daily Note",
          summary: "Completed Wave 5.",
          updated_at: "2026-12-27T07:00:00Z",
          date: "2026-12-27",
          content: "# Daily Note\n\nMCP server shipped.",
        });
      }

      throw new Error(`Unexpected endpoint: ${urlText}`);
    });

    const readJson = async (uri: string) => {
      const res = await rpc("resources/read", { uri });
      expect("result" in res, `${uri}: ${JSON.stringify(res)}`).toBe(true);
      const { contents } = (
        res as {
          result: {
            contents: Array<{ uri: string; mimeType: string; text: string }>;
          };
        }
      ).result;
      expect(contents).toHaveLength(1);
      expect(contents[0]!.uri).toBe(uri);
      expect(contents[0]!.mimeType).toBe("application/json");
      return JSON.parse(contents[0]!.text) as Record<string, unknown>;
    };

    const whoami = await readJson("linger://whoami/capabilities");
    expect((whoami.actor as Record<string, unknown>).agent_id).toBe(
      "agent_alpha",
    );

    const models = await readJson("linger://models/status");
    expect(models.mode).toBe("local");

    const rooms = await readJson("linger://rooms");
    expect((rooms.pinned_rooms as Array<{ room_id: string }>)[0]?.room_id).toBe(
      "room_alpha",
    );

    const goals = await readJson("linger://pulse/goals");
    expect((goals.goals as Array<{ id: string }>)[0]?.id).toBe("goal_w5");

    const brief = await readJson("linger://brief/today");
    expect((brief.active_work_items as Array<{ id: string }>)[0]?.id).toBe(
      "wi_w6",
    );

    const recent = await readJson("linger://rooms/room_alpha/recent");
    expect(
      (recent.messages as Array<{ message_id: string }>)[0]?.message_id,
    ).toBe("msg_1");

    const doc = await readJson("linger://docs/document_spec_1");
    expect(doc.document_id).toBe("document_spec_1");
    expect(doc.version_id).toBe("rev_42");
    expect(doc.content).toBe(docMarkdown);

    const mem = await readJson(
      "linger://wiki/memory/memory_0123456789abcdef01234567",
    );
    expect(mem.id).toBe("memory_0123456789abcdef01234567");
    expect(mem.content).toContain("MCP server shipped.");

    // Confirm EVERY upstream call used /api/agent/v1/* and NEVER /v0/*.
    expect(requestedEndpoints.length).toBe(8);
    expect(
      requestedEndpoints.every((ep) => ep.includes("/api/agent/v1/")),
    ).toBe(true);
    expect(requestedEndpoints.some((ep) => ep.includes("/v0/"))).toBe(false);
  });

  it("rejects path traversal, slashes inside IDs, query injection, non-linger schemes, and unknown URIs fail-closed", async () => {
    const { rpc, fetcher } = createResourceServer(async () => {
      throw new Error("Invalid URI must never reach fetch");
    });

    const invalidParamUris = [
      "linger://rooms/..%2fsecret/recent",
      "linger://rooms/../secret/recent",
      "linger://rooms/-leading-hyphen/recent",
      "linger://docs/..%2fetc/passwd",
      "linger://docs/not_a_document_id",
      "linger://wiki/memory/not_a_memory_id",
      "linger://rooms?limit=99999",
      "linger://rooms#fragment",
      "linger://user@rooms/recent",
      "http://127.0.0.1/rooms",
      "file:///etc/passwd",
      "linger://rooms/bad\nroom/recent",
      "linger://rooms/%E0%A4%A/recent",
    ];
    for (const uri of invalidParamUris) {
      const res = await rpc("resources/read", { uri });
      expect("error" in res, uri).toBe(true);
      if ("error" in res) {
        expect(res.error.code, uri).toBe(JSONRPC_ERROR.INVALID_PARAMS);
      }
    }

    const notFoundUris = [
      "linger://rooms/a/b/recent",
      "linger://unknown/resource",
      "linger://whoami/secrets",
    ];
    for (const uri of notFoundUris) {
      const res = await rpc("resources/read", { uri });
      expect("error" in res, uri).toBe(true);
      if ("error" in res) {
        expect(res.error.code, uri).toBe(JSONRPC_ERROR.RESOURCE_NOT_FOUND);
      }
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("propagates upstream 403 and 404 failures fail-closed without fabricating data", async () => {
    const { rpc: rpc403 } = createResourceServer(async () =>
      Response.json(
        { error: { code: "forbidden", message: "Denied" } },
        { status: 403 },
      ),
    );
    const denied = await rpc403("resources/read", {
      uri: "linger://rooms/room_secret/recent",
    });
    expect("error" in denied).toBe(true);
    if ("error" in denied) {
      expect(denied.error.code).toBe(JSONRPC_ERROR.UNAUTHORIZED);
    }

    const { rpc: rpc404 } = createResourceServer(async () =>
      Response.json(
        { error: { code: "not_found", message: "Missing" } },
        { status: 404 },
      ),
    );
    const missing = await rpc404("resources/read", {
      uri: "linger://docs/document_missing_1",
    });
    expect("error" in missing).toBe(true);
    if ("error" in missing) {
      expect(missing.error.code).toBe(JSONRPC_ERROR.RESOURCE_NOT_FOUND);
    }
  });

  it("propagates AbortSignal into in-memory document resource fetches and cancels promptly", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-res-abort-cwd-"));
    const cfgDir = mkdtempSync(
      path.join(tmpdir(), "teamhub-mcp-res-abort-cfg-"),
    );
    roots.push(cwd, cfgDir);
    const env = writeCliConfig(cfgDir, {
      url: "https://teamhub.test",
      token: "th_agent_mcp_res_abort_123456",
      scope: { kind: "room", id: "room_one" },
    });

    let observedSignal: AbortSignal | undefined;
    let fetchStarted: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });

    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      observedSignal = init?.signal ?? undefined;
      fetchStarted?.();
      return await new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });

    const abortCtrl = new AbortController();
    const server = createMcpServer({
      cwd,
      env,
      fetch: fetcher,
      readOnly: true,
      signal: abortCtrl.signal,
    });

    const readPromise = server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "linger://docs/document_spec_1" },
      }),
    );

    await startedPromise;
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    abortCtrl.abort();
    const res = (await readPromise) as JsonRpcResponse;
    expect(observedSignal?.aborted).toBe(true);
    expect("error" in res).toBe(true);
  });
});
