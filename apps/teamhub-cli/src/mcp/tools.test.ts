import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appKeys, connectorVersions } from "../connector-runtime.js";
import connectorSchemas from "../test-support/connector-tool-inputs.json" with { type: "json" };
import { writeCliConfig } from "../test-support/cli-config.js";
import { requestBodyText, requestUrlText } from "../test-support/fetch-text.js";
import { JSONRPC_ERROR, type JsonRpcResponse } from "./protocol.js";
import { createMcpServer } from "./server.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createConfiguredServer(
  fetchImpl: typeof fetch,
  options?: { readOnly?: boolean },
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-tools-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-tools-cfg-"));
  roots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_mcp_secret_token_987654321",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(fetchImpl);
  const server = createMcpServer({
    cwd,
    env,
    fetch: fetcher,
    readOnly: options?.readOnly ?? false,
  });

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{
    isError: boolean;
    parsed: Record<string, unknown>;
    raw: JsonRpcResponse;
  }> => {
    const raw = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    )) as JsonRpcResponse;
    expect("result" in raw, JSON.stringify(raw)).toBe(true);
    const result = (
      raw as {
        result: {
          content: Array<{ type: string; text: string }>;
          isError?: boolean;
        };
      }
    ).result;
    return {
      isError: result.isError === true,
      parsed: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      raw,
    };
  };

  return { cwd, server, fetcher, callTool };
}

describe("MCP progressive discovery and governed invocation", () => {
  it("discover_capabilities works 100% offline for English and Chinese queries", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("discover_capabilities must run offline");
    });
    const server = createMcpServer({
      cwd: "/",
      env: {},
      fetch: fetcher,
      readOnly: false,
    });

    const runDiscover = async (args: Record<string, unknown>) => {
      const res = (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "discover_capabilities", arguments: args },
        }),
      )) as JsonRpcResponse;
      expect("result" in res).toBe(true);
      const result = (
        res as { result: { content: Array<{ text: string }>; isError?: true } }
      ).result;
      expect(result.isError).toBeUndefined();
      return JSON.parse(result.content[0]!.text) as {
        query: string;
        total_matches: number;
        hits: Array<{
          command: string;
          summary: string;
          domain: string;
          tier: string;
          supports_dry_run: boolean;
        }>;
      };
    };

    const enPulse = await runDiscover({ query: "pulse goals", limit: 5 });
    expect(enPulse.hits[0]?.command).toBe("pulse goals");
    expect(enPulse.hits[0]?.tier).toBe("A");
    expect(enPulse.hits[0]?.supports_dry_run).toBe(false);

    // Chinese queries via Unicode escapes to keep TS files strictly English-only:
    // personal goals, wait approval, local MCP server.
    const zhGoals = await runDiscover({ query: "\u4e2a\u4eba\u76ee\u6807" });
    expect(zhGoals.hits.some((h) => h.command === "pulse goals")).toBe(true);

    const zhWait = await runDiscover({ query: "\u7b49\u5f85\u5ba1\u6279" });
    expect(zhWait.hits.some((h) => h.command === "wait approval")).toBe(true);

    const zhMcp = await runDiscover({ query: "\u672c\u5730MCP\u670d\u52a1" });
    expect(zhMcp.hits.some((h) => h.command === "mcp serve")).toBe(true);

    // Query-less domain listing works offline too.
    const roomDomain = await runDiscover({ domain: "room", limit: 15 });
    expect(roomDomain.hits.length).toBeGreaterThan(0);
    expect(roomDomain.hits.every((h) => h.domain === "room")).toBe(true);
    const roomUpdate = roomDomain.hits.find((h) => h.command === "room update");
    expect(roomUpdate?.supports_dry_run).toBe(true);

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("describe_capability returns exact offline schema and fails closed on unknown commands", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("describe_capability must run offline");
    });
    const server = createMcpServer({
      cwd: "/",
      env: {},
      fetch: fetcher,
      readOnly: false,
    });

    const callDescribe = async (command: string) => {
      const res = (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "describe_capability", arguments: { command } },
        }),
      )) as JsonRpcResponse;
      expect("result" in res).toBe(true);
      const result = (
        res as { result: { content: Array<{ text: string }>; isError?: true } }
      ).result;
      return {
        isError: result.isError === true,
        payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      };
    };

    const roomUpdate = await callDescribe("  teamhub  room   update  ");
    expect(roomUpdate.isError).toBe(false);
    expect(roomUpdate.payload.command).toBe("room update");
    expect(roomUpdate.payload.tier).toBe("B");
    expect(roomUpdate.payload.supports_dry_run).toBe(true);
    expect(roomUpdate.payload.input_schema).toBeDefined();
    expect(roomUpdate.payload.global_output_flags).toEqual([
      "fields",
      "compact",
      "max_tokens",
    ]);

    const unknown = await callDescribe("room nonexistent-command");
    expect(unknown.isError).toBe(true);
    expect(unknown.payload.code).toBe("usage");
    expect(unknown.payload.next_action).toBe("fix_arguments");

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("invoke_capability executes Tier A reads with Wave 2 output budget flags (fields, compact, max_tokens)", async () => {
    const { callTool, fetcher } = createConfiguredServer(async (url) => {
      const urlText = requestUrlText(url);
      if (urlText.endsWith("/api/agent/v1/whoami/capabilities")) {
        return Response.json({
          actor: {
            kind: "anotherme",
            agent_id: "agent_1",
            tenant_id: "tenant_1",
            room_id: "room_one",
            task_context: false,
            sponsor_bound: true,
          },
          policy: {
            mode: "default",
            read_only_sweep: false,
            external_taint: false,
            allowed_tiers: ["tier_a", "tier_b", "tier_c"],
            allowed_action_count: 120,
            restricted_reasons: [],
          },
          sandbox_passport: null,
          output_controls: {
            supported_flags: ["fields", "compact", "max_tokens"],
          },
        });
      }
      if (urlText.endsWith("/api/agent/v1/personal-pulse/goals/query")) {
        return Response.json({
          goals: [
            {
              id: "goal_1",
              title: "Ship Wave 5 MCP Server",
              outcome: "Zero-dependency local MCP server",
              status: "active",
              health: "on_track",
              cadence: "weekly",
              contract_locked: true,
              contract_revision: 2,
              progress_percent: 80,
              checkpoints: [],
              boundaries: { notes: "" },
              linked_work_item_ids: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    const whoami = await callTool("invoke_capability", {
      command: "whoami",
      args: { capabilities: true },
      fields: "actor.kind,policy.mode",
      compact: true,
      max_tokens: 128,
    });
    expect(whoami.isError).toBe(false);
    expect(whoami.parsed).toEqual({
      actor: { kind: "anotherme" },
      policy: { mode: "default" },
    });

    const goals = await callTool("invoke_capability", {
      command: "pulse goals",
      args: ["--status", "active"],
      fields: "id,title,status",
      compact: true,
    });
    expect(goals.isError).toBe(false);
    expect(goals.parsed).toEqual({
      goals: [
        { id: "goal_1", title: "Ship Wave 5 MCP Server", status: "active" },
      ],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("invoke_capability supports Wave 3 dry_run and expected_version on Tier B writes", async () => {
    const receivedBodies: Record<string, unknown>[] = [];
    const { callTool } = createConfiguredServer(async (url, init) => {
      const urlText = requestUrlText(url);
      expect(urlText).toBe("https://teamhub.test/api/agent/v1/rooms/update");
      const body = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      receivedBodies.push(body);
      if (body.dry_run === true) {
        return Response.json({
          dry_run: true,
          action: "room.update",
          tier: "B",
          requires_confirmation: false,
          affected_count: 1,
          expected_state_version: "roomupd1:abc123",
          risk_flags: ["metadata_change"],
          frozen_diff: {
            resource_type: "room",
            target_id: "room_one",
            summary: "Rename room",
            changes: [{ field: "name", before: "Old", after: "Release Ops" }],
          },
        });
      }
      return Response.json({
        id: "room_one",
        tenant_id: "tenant_1",
        name: "Release Ops",
        kind: "room",
        archived: false,
        created_at: "2026-10-01T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      });
    });

    const dryRun = await callTool("invoke_capability", {
      command: "room update",
      args: { room_id: "room_one", name: "Release Ops" },
      dry_run: true,
    });
    expect(dryRun.isError).toBe(false);
    expect(dryRun.parsed.dry_run).toBe(true);
    expect(dryRun.parsed.expected_state_version).toBe("roomupd1:abc123");

    const apply = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name", "Release Ops"],
      expected_version: "roomupd1:abc123",
    });
    expect(apply.isError).toBe(false);
    expect(apply.parsed.name).toBe("Release Ops");
    expect(receivedBodies[0]?.dry_run).toBe(true);
    expect(receivedBodies[1]?.expected_state_version).toBe("roomupd1:abc123");
  });

  it("blocks recursive mcp commands, unbounded events tail, prototype pollution, and Tier B/C writes under --read-only with zero HTTP requests", async () => {
    const { server, callTool, fetcher } = createConfiguredServer(
      async () => {
        throw new Error("Blocked invocation must never hit the network");
      },
      { readOnly: true },
    );

    // Recursion guard: mcp serve and mcp list blocked.
    const mcpServe = await callTool("invoke_capability", {
      command: "mcp serve",
    });
    expect(mcpServe.isError).toBe(true);
    expect(mcpServe.parsed.code).toBe("operation_forbidden");

    const mcpList = await callTool("invoke_capability", {
      command: "mcp list",
    });
    expect(mcpList.isError).toBe(true);
    expect(mcpList.parsed.code).toBe("operation_forbidden");

    // --read-only blocks Tier B and Tier C writes locally with ZERO HTTP requests.
    for (const writeCall of [
      {
        command: "room update",
        args: { room_id: "room_one", name: "Blocked" },
      },
      { command: "room delete", args: { room_id: "room_one" } },
      { command: "message send", args: ["--content", "Blocked"] },
      { command: "docs get", args: ["document_one", "-o", "escape.md"] },
    ]) {
      const res = await callTool("invoke_capability", writeCall);
      expect(res.isError, writeCall.command).toBe(true);
      expect(res.parsed.code, writeCall.command).toBe("operation_forbidden");
      expect(res.parsed.next_action, writeCall.command).toBe(
        "check_capabilities",
      );
    }

    // Unbounded events tail blocked locally.
    const unboundedEvents = await callTool("invoke_capability", {
      command: "events tail",
    });
    expect(unboundedEvents.isError).toBe(true);
    expect(unboundedEvents.parsed.code).toBe("invalid_input");

    const overLimitEvents = await callTool("invoke_capability", {
      command: "events tail",
      args: ["--max-events", "100", "--timeout", "10s"],
    });
    expect(overLimitEvents.isError).toBe(true);
    expect(overLimitEvents.parsed.code).toBe("invalid_input");

    // Prototype pollution key via JSON.parse rejected with -32602.
    const protoRaw = (await server.handleRawJson(
      '{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"invoke_capability","arguments":{"command":"pulse goals","args":{"__proto__":{"polluted":true}}}}}',
    )) as JsonRpcResponse;
    expect("error" in protoRaw).toBe(true);
    if ("error" in protoRaw) {
      expect(protoRaw.error.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    }

    // Stdin smuggling (including normalized path variants) rejected locally.
    for (const badStdinArgs of [
      ["--file", "-"],
      ["--file", "/dev/../dev/stdin"],
      ["--sample-file=/proc/self/./fd/0"],
      ["--FILE=-"],
    ]) {
      const stdinSmuggle = await callTool("invoke_capability", {
        command: "pulse goals",
        args: badStdinArgs,
      });
      expect(stdinSmuggle.isError, badStdinArgs.join(" ")).toBe(true);
      expect(stdinSmuggle.parsed.code, badStdinArgs.join(" ")).toBe(
        "invalid_input",
      );
    }

    // Oversized fields parameter (> 512 chars) rejected with -32602.
    const longFieldsRaw = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "pulse goals",
            fields: "a".repeat(513),
          },
        },
      }),
    )) as JsonRpcResponse;
    expect("error" in longFieldsRaw).toBe(true);
    if ("error" in longFieldsRaw) {
      expect(longFieldsRaw.error.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("blocks local filesystem writes (docs get/image/file) and local file uploads (webhook check --sample-file/--filters-file) under --read-only with zero I/O", async () => {
    const { cwd, callTool, fetcher } = createConfiguredServer(
      async () => {
        throw new Error(
          "Blocked local-IO command under --read-only must never call fetch",
        );
      },
      { readOnly: true },
    );

    const secretFile = path.join(cwd, "secret-sample.json");
    writeFileSync(secretFile, JSON.stringify({ secret: "top-secret-value" }));

    // 1. docs get (even WITHOUT -o/--output), docs image get, docs file get, ocr, briefing audio, downloads blocked locally.
    const docsGetRes = await callTool("invoke_capability", {
      command: "docs get",
      args: ["document_one"],
    });
    expect(docsGetRes.isError).toBe(true);
    expect(docsGetRes.parsed.code).toBe("operation_forbidden");
    expect(docsGetRes.parsed.next_action).toBe("check_capabilities");
    expect(String(docsGetRes.parsed.message)).toContain(
      "linger://docs/{docId}",
    );

    for (const blockedLocalIo of [
      {
        command: "docs get",
        args: ["document_one", "--format", "blocks"],
      },
      { command: "docs image get", args: ["document_one", "block_1"] },
      { command: "docs file get", args: ["document_one", "block_1"] },
      { command: "briefing audio", args: ["br_1", "0"] },
      { command: "gmail download", args: ["msg_1"] },
      { command: "ocr", args: [secretFile] },
    ]) {
      const res = await callTool("invoke_capability", blockedLocalIo);
      expect(res.isError, blockedLocalIo.command).toBe(true);
      expect(res.parsed.code, blockedLocalIo.command).toBe(
        "operation_forbidden",
      );
      expect(res.parsed.next_action, blockedLocalIo.command).toBe(
        "check_capabilities",
      );
    }

    // 2. webhook check with --sample-file or --filters-file blocked locally (argv & object forms).
    for (const blockedWebhook of [
      {
        command: "webhook check",
        args: ["wh_123", "--sample-file", secretFile],
      },
      {
        command: "webhook check",
        args: ["wh_123", `--sample-file=${secretFile}`],
      },
      {
        command: "webhook check",
        args: ["wh_123", "--filters-file", secretFile],
      },
      {
        command: "webhook check",
        args: { hook_id: "wh_123", sample_file: secretFile },
      },
      {
        command: "webhook check",
        args: { hook_id: "wh_123", filters_file: secretFile },
      },
    ]) {
      const res = await callTool("invoke_capability", blockedWebhook);
      expect(res.isError, JSON.stringify(blockedWebhook.args)).toBe(true);
      expect(res.parsed.code, JSON.stringify(blockedWebhook.args)).toBe(
        "operation_forbidden",
      );
      expect(res.parsed.next_action, JSON.stringify(blockedWebhook.args)).toBe(
        "check_capabilities",
      );
    }

    // Zero files created in cwd (only our fixture secret-sample.json exists) and zero HTTP calls.
    expect(readdirSync(cwd)).toEqual(["secret-sample.json"]);
    expect(fetcher).not.toHaveBeenCalled();

    // Pure JSON `docs list` remains allowed under --read-only.
    const docsListServer = createConfiguredServer(
      async () => Response.json({ files: [] }),
      { readOnly: true },
    );
    const docsListRes = await docsListServer.callTool("invoke_capability", {
      command: "docs list",
    });
    expect(docsListRes.isError).toBe(false);
    expect(docsListRes.parsed).toEqual({ documents: [] });
  });

  it("allows bounded events tail invocations under --read-only and parses NDJSON events", async () => {
    const encoder = new TextEncoder();
    const { callTool } = createConfiguredServer(
      async (url) => {
        expect(requestUrlText(url)).toContain("/api/agent/v1/events/stream");
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                JSON.stringify({
                  seq: 1,
                  type: "message.created",
                  occurred_at: "2026-12-27T07:00:00Z",
                  room_id: "room_one",
                  resource_id: "msg_evt_1",
                }) + "\n",
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      },
      { readOnly: true },
    );

    const res = await callTool("invoke_capability", {
      command: "events tail",
      args: { max_events: 5, timeout: "5s" },
    });
    expect(res.isError).toBe(false);
    expect(res.parsed).toEqual({
      events: [
        {
          seq: 1,
          type: "message.created",
          occurred_at: "2026-12-27T07:00:00Z",
          room_id: "room_one",
          resource_id: "msg_evt_1",
        },
      ],
    });
  });

  it("bridges Tier C exit code 6 to structured approval_required with safe suggested_tool and omits suggested_tool on unsafe request_id", async () => {
    let requestIdToReturn = "dec_0123456789abcdef";
    const { callTool } = createConfiguredServer(async (url) => {
      expect(requestUrlText(url)).toBe(
        "https://teamhub.test/api/agent/v1/rooms/delete",
      );
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: requestIdToReturn,
        room_id: "room_one",
        message_id: "msg_confirm_1",
        expires_at: "2026-12-27T08:00:00Z",
        action_code: "room.delete",
        action_summary: "Permanently delete room_one",
      });
    });

    // Safe request_id -> includes suggested_tool for wait approval.
    const safeRes = await callTool("invoke_capability", {
      command: "room delete",
      args: { room_id: "room_one", rationale: "Cleanup" },
    });
    expect(safeRes.isError).toBe(false);
    expect(safeRes.parsed).toEqual({
      status: "approval_required",
      exit_code: 6,
      request_id: "dec_0123456789abcdef",
      action: "room.delete",
      summary: "Permanently delete room_one",
      next_action: "wait_for_approval",
      suggested_tool: {
        name: "invoke_capability",
        arguments: {
          command: "wait approval",
          args: ["dec_0123456789abcdef", "--timeout", "10m"],
        },
      },
    });

    // Unsafe metachar request_id -> request_id: null and NO suggested_tool!
    requestIdToReturn = "dec_1234; rm -rf /";
    const unsafeRes = await callTool("invoke_capability", {
      command: "room delete",
      args: ["room_one"],
    });
    expect(unsafeRes.isError).toBe(false);
    expect(unsafeRes.parsed.status).toBe("approval_required");
    expect(unsafeRes.parsed.exit_code).toBe(6);
    expect(unsafeRes.parsed.request_id).toBeNull();
    expect(unsafeRes.parsed.next_action).toBe("wait_for_approval");
    expect(unsafeRes.parsed).not.toHaveProperty("suggested_tool");
  });

  it("preserves Wave 2 structured CliError recovery fields (401/403/409/400) without leaking credentials", async () => {
    const cases: ReadonlyArray<{
      status: number;
      code: string;
      expectedNextAction: string;
      expectedRetryable: boolean;
    }> = [
      {
        status: 401,
        code: "unauthenticated",
        expectedNextAction: "reauthenticate",
        expectedRetryable: false,
      },
      {
        status: 403,
        code: "forbidden",
        expectedNextAction: "check_capabilities",
        expectedRetryable: false,
      },
      {
        status: 409,
        code: "version_conflict",
        expectedNextAction: "retry_with_operation_id",
        expectedRetryable: true,
      },
      {
        status: 400,
        code: "invalid_input",
        expectedNextAction: "fix_arguments",
        expectedRetryable: false,
      },
    ];

    for (const c of cases) {
      const { callTool } = createConfiguredServer(async () =>
        Response.json(
          {
            error: {
              code: c.code,
              message:
                "Internal upstream secret Bearer th_agent_mcp_secret_token_987654321 stack trace",
            },
          },
          { status: c.status },
        ),
      );
      const res = await callTool("invoke_capability", {
        command: "room update",
        args: { room_id: "room_one", name: "Renamed" },
      });
      expect(res.isError, c.code).toBe(true);
      expect(res.parsed.code, c.code).toBe(c.code);
      expect(res.parsed.next_action, c.code).toBe(c.expectedNextAction);
      expect(res.parsed.retryable, c.code).toBe(c.expectedRetryable);
      const serialized = JSON.stringify(res.parsed);
      expect(serialized).not.toContain("th_agent_mcp_secret_token_987654321");
      expect(serialized).not.toContain("stack trace");
    }
  });

  it("blocks skills preflight --manifest under --read-only with zero FS reads while allowing inline --commands/--mcp-tools", async () => {
    const { cwd, callTool, fetcher } = createConfiguredServer(
      async () => {
        throw new Error(
          "Offline/blocked skills preflight must never call fetch",
        );
      },
      { readOnly: true },
    );

    const secretManifest = path.join(cwd, "secret-skill.json");
    writeFileSync(
      secretManifest,
      JSON.stringify({
        ai_native_requirements: { cli_commands: ["brief today"] },
      }),
    );

    // Both argv and object forms of --manifest MUST be blocked fail-closed under --read-only.
    for (const blockedArgs of [
      ["--manifest", secretManifest, "--offline"],
      [`--manifest=${secretManifest}`, "--offline"],
      { manifest: secretManifest, offline: true },
    ]) {
      const blocked = await callTool("invoke_capability", {
        command: "skills preflight",
        args: blockedArgs,
      });
      expect(blocked.isError, JSON.stringify(blockedArgs)).toBe(true);
      expect(blocked.parsed.code).toBe("operation_forbidden");
      const receipt = (
        blocked.raw as {
          result: { action_receipt?: Record<string, unknown> };
        }
      ).result.action_receipt;
      expect(receipt).toMatchObject({
        receipt_version: "v1",
        command: "skills preflight",
        tier: "A",
        read_only_enforced: true,
        outcome: "denied",
        exit_code: 4,
      });
      expect(JSON.stringify(receipt)).not.toContain(secretManifest);
    }

    // Pure inline preflight works cleanly under --read-only MCP.
    const allowed = await callTool("invoke_capability", {
      command: "skills preflight",
      args: [
        "--commands",
        "pulse goals,brief today",
        "--mcp-tools",
        "invoke_capability,linger://brief/today",
        "--offline",
      ],
    });
    expect(allowed.isError).toBe(false);
    expect(allowed.parsed.preflight_status).toBe("ready");
    expect(allowed.parsed.required_max_tier).toBe("A");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("attaches standardized sanitized action_receipt across succeeded, approval_required, denied, and failed outcomes on stdio and http without secret/arg leakage", async () => {
    const runReceiptCheck = async (transport: "mcp_stdio" | "mcp_http") => {
      const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-receipt-cwd-"));
      const cfgDir = mkdtempSync(
        path.join(tmpdir(), "teamhub-mcp-receipt-cfg-"),
      );
      roots.push(cwd, cfgDir);
      const secretToken = "th_agent_receipt_secret_token_987654";
      const env = writeCliConfig(cfgDir, {
        url: "https://teamhub.test",
        token: secretToken,
        scope: { kind: "room", id: "room_one" },
      });

      const server = createMcpServer({
        cwd,
        env,
        fetch: async (url) => {
          const urlText = requestUrlText(url);
          if (urlText.includes("/api/agent/v1/brief/today")) {
            return Response.json({
              generated_at: "2026-12-27T08:00:00Z",
              window_hours: 24,
              pending_confirmations: [],
              active_work_items: [],
              recent_failed_runs: [],
              active_goals: [],
              summary_counts: {
                pending_confirmations: 0,
                active_work_items: 0,
                recent_failed_runs: 0,
                active_goals: 0,
                truncated: false,
              },
            });
          }
          if (urlText.includes("/api/agent/v1/rooms/delete")) {
            return Response.json({
              status: "pending_confirmation",
              approval_request_id: "dec_receipt_0123",
              room_id: "room_one",
              message_id: "msg_receipt_1",
              expires_at: "2026-12-27T08:10:00Z",
              action_code: "room.delete",
              action_summary: "Delete room_one",
            });
          }
          if (urlText.includes("/api/agent/v1/rooms/update")) {
            return Response.json(
              {
                error: {
                  code: "invalid_input",
                  message: "Invalid room update request",
                },
              },
              { status: 400 },
            );
          }
          throw new Error(`Unexpected URL: ${urlText}`);
        },
        readOnly: false,
        transport,
      });

      const invoke = async (toolArgs: Record<string, unknown>) => {
        const res = (await server.handleRawJson(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "invoke_capability", arguments: toolArgs },
          }),
        )) as {
          result: {
            content: Array<{ text: string }>;
            isError?: boolean;
            action_receipt?: Record<string, unknown>;
            _meta?: { action_receipt?: Record<string, unknown> };
          };
        };
        expect(res.result.action_receipt).toBeDefined();
        expect(res.result._meta?.action_receipt).toEqual(
          res.result.action_receipt,
        );
        const receipt = res.result.action_receipt!;
        expect(receipt.receipt_version).toBe("v1");
        expect(receipt.transport).toBe(transport);
        expect(typeof receipt.duration_ms).toBe("number");
        expect((receipt.duration_ms as number) >= 0).toBe(true);
        expect(Number.isNaN(Date.parse(String(receipt.recorded_at)))).toBe(
          false,
        );
        // Zero secret / raw arg / local path leakage inside action_receipt!
        const serializedReceipt = JSON.stringify(receipt);
        expect(serializedReceipt).not.toContain(secretToken);
        expect(serializedReceipt).not.toContain("super-secret-rationale");
        expect(serializedReceipt).not.toContain("/Users/");
        expect(serializedReceipt).not.toContain("cookie");
        return { isError: res.result.isError === true, receipt };
      };

      // 1. Succeeded
      const ok = await invoke({
        command: "brief today",
        args: { window_hours: 24 },
      });
      expect(ok.isError).toBe(false);
      expect(ok.receipt).toMatchObject({
        command: "brief today",
        tier: "A",
        read_only_enforced: false,
        dry_run: false,
        outcome: "succeeded",
        exit_code: 0,
      });

      // 2. Approval required (Tier C exit 6)
      const approval = await invoke({
        command: "room delete",
        args: {
          room_id: "room_one",
          rationale: "super-secret-rationale Bearer cookie=123",
        },
      });
      expect(approval.isError).toBe(false);
      expect(approval.receipt).toMatchObject({
        command: "room delete",
        tier: "C",
        read_only_enforced: false,
        dry_run: false,
        outcome: "approval_required",
        exit_code: 6,
      });

      // 3. Denied (recursive mcp command)
      const denied = await invoke({ command: "mcp serve" });
      expect(denied.isError).toBe(true);
      expect(denied.receipt).toMatchObject({
        command: "mcp serve",
        tier: "B",
        outcome: "denied",
        exit_code: 4,
      });

      // 4. Failed (unregistered command -> command: "unknown", tier: "unknown")
      const unknown = await invoke({
        command: "secret_super-secret-rationale_cmd",
      });
      expect(unknown.isError).toBe(true);
      expect(unknown.receipt).toMatchObject({
        command: "unknown",
        tier: "unknown",
        outcome: "failed",
        exit_code: 2,
      });

      // 5. Failed upstream 400 with dry_run: true
      const failedUpstream = await invoke({
        command: "room update",
        args: { room_id: "room_one", name: "super-secret-rationale" },
        dry_run: true,
      });
      expect(failedUpstream.isError).toBe(true);
      expect(failedUpstream.receipt).toMatchObject({
        command: "room update",
        tier: "B",
        dry_run: true,
        outcome: "failed",
        exit_code: 2,
      });
    };

    await runReceiptCheck("mcp_stdio");
    await runReceiptCheck("mcp_http");
  });

  it("classifies exit-0 confirmation_pending and pending_approval responses as approval_required even when --fields/--compact strip status (P1)", async () => {
    const { callTool } = createConfiguredServer(async (url) => {
      const urlText = requestUrlText(url);
      if (urlText.includes("/api/agent/v1/agents/updates")) {
        return Response.json({
          status: "confirmation_pending",
          room_id: "room_one",
          message_id: "msg_confirm_1",
          interaction_id: "inter_confirm_1",
        });
      }
      if (urlText.includes("/api/agent/v1/creation-approval-requests")) {
        return Response.json({
          accepted: true,
          status: "pending_approval",
          creation_approval_request_id: "req_room_create_1",
          message_id: "msg_room_create_1",
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    // 1. agent update -> status: "confirmation_pending" (exit 0)
    const agentPending = await callTool("invoke_capability", {
      command: "agent update",
      args: { prompt: "Updated instructions" },
    });
    expect(agentPending.isError).toBe(false);
    expect(agentPending.parsed).toEqual({
      status: "confirmation_pending",
      room_id: "room_one",
      message_id: "msg_confirm_1",
      interaction_id: "inter_confirm_1",
    });
    const agentReceipt = (
      agentPending.raw as {
        result: { action_receipt?: Record<string, unknown> };
      }
    ).result.action_receipt;
    expect(agentReceipt).toMatchObject({
      receipt_version: "v1",
      command: "agent update",
      outcome: "approval_required",
      exit_code: 0,
    });

    // 2. agent update with --fields + --compact stripping `status` from trimmed output
    const agentPendingTrimmed = await callTool("invoke_capability", {
      command: "agent update",
      args: { prompt: "Updated instructions" },
      fields: "message_id,interaction_id",
      compact: true,
    });
    expect(agentPendingTrimmed.isError).toBe(false);
    expect(agentPendingTrimmed.parsed).toEqual({
      message_id: "msg_confirm_1",
      interaction_id: "inter_confirm_1",
    });
    const agentTrimmedReceipt = (
      agentPendingTrimmed.raw as {
        result: { action_receipt?: Record<string, unknown> };
      }
    ).result.action_receipt;
    expect(agentTrimmedReceipt).toMatchObject({
      receipt_version: "v1",
      command: "agent update",
      outcome: "approval_required",
      exit_code: 0,
    });

    // 3. room create -> status: "pending_approval" (exit 0), untrimmed and with --fields stripping `status`
    const roomPending = await callTool("invoke_capability", {
      command: "room create",
      args: {
        name: "Ops Room",
        member_id: ["actor_two"],
        content: "Coordinate rollout",
      },
    });
    expect(roomPending.isError).toBe(false);
    expect(roomPending.parsed).toEqual({
      accepted: true,
      status: "pending_approval",
      creation_approval_request_id: "req_room_create_1",
      message_id: "msg_room_create_1",
    });
    const roomUntrimmedReceipt = (
      roomPending.raw as {
        result: { action_receipt?: Record<string, unknown> };
      }
    ).result.action_receipt;
    expect(roomUntrimmedReceipt).toMatchObject({
      receipt_version: "v1",
      command: "room create",
      outcome: "approval_required",
      exit_code: 0,
    });

    const roomPendingTrimmed = await callTool("invoke_capability", {
      command: "room create",
      args: {
        name: "Ops Room",
        member_id: ["actor_two"],
        content: "Coordinate rollout",
      },
      fields: "creation_approval_request_id,message_id",
      compact: true,
    });
    expect(roomPendingTrimmed.isError).toBe(false);
    expect(roomPendingTrimmed.parsed).toEqual({
      creation_approval_request_id: "req_room_create_1",
      message_id: "msg_room_create_1",
    });
    const roomReceipt = (
      roomPendingTrimmed.raw as {
        result: { action_receipt?: Record<string, unknown> };
      }
    ).result.action_receipt;
    expect(roomReceipt).toMatchObject({
      receipt_version: "v1",
      command: "room create",
      outcome: "approval_required",
      exit_code: 0,
    });
  });

  it("supports describe_capability array args on skills preflight and since_ms on room catchup via invoke_capability (P2-1)", async () => {
    const fakeBinDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-p21-bin-"));
    roots.push(fakeBinDir);
    const toolPath = path.join(fakeBinDir, "my-mcp-bin");
    writeFileSync(toolPath, "#!/bin/sh\n");
    chmodSync(toolPath, 0o755);

    const seenCatchupUrls: string[] = [];
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-p21-cwd-"));
    const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-p21-cfg-"));
    roots.push(cwd, cfgDir);
    const env = {
      ...writeCliConfig(cfgDir, {
        url: "https://teamhub.test",
        token: "th_agent_p21_secret",
        scope: { kind: "room", id: "room_one" },
      }),
      PATH: fakeBinDir,
    };
    const server = createMcpServer({
      cwd,
      env,
      fetch: async (url) => {
        const urlText = requestUrlText(url);
        if (urlText.includes("/api/agent/v1/rooms/room_one/catchup")) {
          seenCatchupUrls.push(urlText);
          return Response.json({
            room: { id: "room_one", name: "Ops Room", kind: "room" },
            window: {
              since: "2026-12-27T07:30:00Z",
              until: "2026-12-27T08:00:00Z",
              message_count: 0,
              truncated: false,
            },
            highlights: [],
            open_work_items: [],
            pending_confirmations: [],
            recent_runs: [],
          });
        }
        throw new Error(`Unexpected URL: ${urlText}`);
      },
      readOnly: true,
    });

    const invoke = async (toolArgs: Record<string, unknown>) =>
      (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "invoke_capability", arguments: toolArgs },
        }),
      )) as {
        result?: {
          content: Array<{ text: string }>;
          isError?: boolean;
          action_receipt?: Record<string, unknown>;
        };
        error?: { code: number; message: string };
      };

    // 1. skills preflight with schema-advertised array args
    const preflightRes = await invoke({
      command: "skills preflight",
      args: {
        commands: ["pulse goals", "brief today"],
        mcp_tools: ["invoke_capability", "linger://brief/today"],
        shared_cli: ["my-mcp-bin"],
        offline: true,
      },
    });
    expect(preflightRes.error).toBeUndefined();
    expect(preflightRes.result?.isError).not.toBe(true);
    const preflightParsed = JSON.parse(
      preflightRes.result!.content[0]!.text,
    ) as {
      preflight_status: string;
      required_max_tier: string;
      missing_capabilities: string[];
    };
    expect(preflightParsed.preflight_status).toBe("ready");
    expect(preflightParsed.required_max_tier).toBe("A");
    expect(preflightParsed.missing_capabilities).toEqual([]);

    // 2. room catchup with schema-advertised since_ms (30m = 1800000ms -> since=<RFC3339>)
    const catchupSubHour = await invoke({
      command: "room catchup",
      args: { room_id: "room_one", since_ms: 1_800_000, limit: 15 },
    });
    expect(catchupSubHour.error).toBeUndefined();
    expect(catchupSubHour.result?.isError).not.toBe(true);
    expect(seenCatchupUrls[0]).toContain("since=");
    expect(seenCatchupUrls[0]).toContain("limit=15");

    // 3. room catchup with whole-hour since_ms (2h = 7200000ms -> since_hours=2)
    const catchupWholeHour = await invoke({
      command: "room catchup",
      args: { room_id: "room_one", since_ms: 7_200_000 },
    });
    expect(catchupWholeHour.error).toBeUndefined();
    expect(catchupWholeHour.result?.isError).not.toBe(true);
    expect(seenCatchupUrls[1]).toContain("since_hours=2");

    // 4. Invalid since_ms (0, negative, non-integer, or conflicting with since) -> -32602
    for (const badArgs of [
      { room_id: "room_one", since_ms: 0 },
      { room_id: "room_one", since_ms: -60_000 },
      { room_id: "room_one", since_ms: 1.5 },
      { room_id: "room_one", since: "2h", since_ms: 7_200_000 },
    ]) {
      const badRes = await invoke({
        command: "room catchup",
        args: badArgs,
      });
      expect(badRes.error?.code, JSON.stringify(badArgs)).toBe(-32602);
    }
  });

  it("classifies nested connector confirmation envelopes (gmail send) as approval_required across raw, --fields + --compact, and --max-tokens 64 on mcp_stdio and mcp_http (Round 2 P1)", async () => {
    for (const transport of ["mcp_stdio", "mcp_http"] as const) {
      const cwd = mkdtempSync(
        path.join(tmpdir(), `teamhub-mcp-gmail-${transport}-cwd-`),
      );
      const cfgDir = mkdtempSync(
        path.join(tmpdir(), `teamhub-mcp-gmail-${transport}-cfg-`),
      );
      roots.push(cwd, cfgDir);
      const env = writeCliConfig(cfgDir, {
        url: "https://teamhub.test",
        token: "th_agent_gmail_confirm_secret_123456",
        scope: { kind: "room", id: "room_one" },
      });

      const server = createMcpServer({
        cwd,
        env,
        readOnly: false,
        transport,
        fetch: async (url, init) => {
          const endpoint = requestUrlText(url);
          const body = JSON.parse(
            init?.body == null ? "{}" : requestBodyText(init.body),
          ) as Record<string, unknown>;
          if (endpoint.endsWith("/api/agent/v1/apps/account")) {
            return Response.json({
              status: "ready",
              account: {
                connection_id: "connection_gmail",
                app_key: appKeys.gmail,
                display_name: "Work Gmail",
                identity_label: "owner@example.com",
              },
            });
          }
          if (endpoint.endsWith("/api/agent/v1/apps/tools/bind")) {
            const slugs = Array.isArray(body.tool_slugs)
              ? (body.tool_slugs as string[])
              : [];
            return Response.json({
              tools: slugs.map((slug) => ({
                tool_slug: slug,
                tool_version: connectorVersions.gmail,
                app_key: appKeys.gmail,
                input_schema: (connectorSchemas as Record<string, unknown>)[
                  slug
                ] ?? { type: "object" },
              })),
            });
          }
          if (endpoint.endsWith("/api/agent/v1/apps/tools/execute")) {
            return Response.json({
              status: "confirmation_pending",
              room_id: "room_one",
              message_id: "msg_gmail_confirm_1",
              interaction_id: "inter_gmail_confirm_1",
            });
          }
          throw new Error(`Unexpected URL: ${endpoint}`);
        },
      });

      const invokeGmailSend = async (extra: Record<string, unknown> = {}) => {
        const res = (await server.handleRawJson(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "invoke_capability",
              arguments: {
                command: "gmail send",
                args: {
                  to: "bob@example.com",
                  subject: "Release Plan",
                  content: "Please review the launch checklist.",
                },
                ...extra,
              },
            },
          }),
        )) as {
          result: {
            content: Array<{ text: string }>;
            isError?: boolean;
            action_receipt?: Record<string, unknown>;
            _meta?: { action_receipt?: Record<string, unknown> };
          };
        };
        expect(res.result.isError, transport).not.toBe(true);
        expect(res.result.action_receipt, transport).toMatchObject({
          receipt_version: "v1",
          transport,
          command: "gmail send",
          read_only_enforced: false,
          dry_run: false,
          outcome: "approval_required",
          exit_code: 0,
        });
        expect(res.result._meta?.action_receipt, transport).toEqual(
          res.result.action_receipt,
        );
        // Zero secret / raw arg leakage in action_receipt.
        const receiptText = JSON.stringify(res.result.action_receipt);
        expect(receiptText).not.toContain("bob@example.com");
        expect(receiptText).not.toContain("th_agent_gmail_confirm_secret");
        return JSON.parse(res.result.content[0]!.text) as Record<
          string,
          unknown
        >;
      };

      // 1. Raw response keeps full nested connector confirmation envelope intact.
      const rawBody = await invokeGmailSend();
      expect(rawBody.result).toEqual({
        action: "confirmation_requested",
        confirmation: {
          status: "pending",
          interactionId: "inter_gmail_confirm_1",
          messageId: "msg_gmail_confirm_1",
          roomId: "room_one",
        },
      });

      // 2. --fields + --compact stripping `result` completely still yields approval_required.
      const trimmedBody = await invokeGmailSend({
        fields: "account.name",
        compact: true,
      });
      expect(trimmedBody).toEqual({ account: { name: "gmail" } });

      // 3. --max-tokens 64 output budget still yields approval_required.
      const budgetedBody = await invokeGmailSend({ max_tokens: 64 });
      expect(budgetedBody).toBeTruthy();
    }
  });

  it("parses option values and -- terminators accurately without forging dry_run or letting -- swallow MCP flags (#2796)", async () => {
    const receivedBodies: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const { callTool, fetcher } = createConfiguredServer(async (url, init) => {
      const urlText = requestUrlText(url);
      const body = JSON.parse(
        init?.body == null ? "{}" : requestBodyText(init.body),
      ) as Record<string, unknown>;
      receivedBodies.push({ url: urlText, body });

      const bodyRoomId =
        typeof body.room_id === "string" ? body.room_id : "room_one";
      const bodyName = typeof body.name === "string" ? body.name : "";

      if (urlText.endsWith("/api/agent/v1/rooms/update")) {
        if (body.dry_run === true) {
          return Response.json({
            dry_run: true,
            action: "room.update",
            tier: "B",
            requires_confirmation: false,
            affected_count: 1,
            expected_state_version: "roomupd1:dryplan123",
            risk_flags: ["metadata_change"],
            frozen_diff: {
              resource_type: "room",
              target_id: bodyRoomId,
              summary: `Rename room to ${bodyName}`,
              changes: [
                {
                  field: "name",
                  before: "Old",
                  after: bodyName,
                },
              ],
            },
          });
        }
        return Response.json({
          id: bodyRoomId,
          tenant_id: "tenant_1",
          name: bodyName || "Unnamed",
          kind: "room",
          archived: false,
          created_at: "2026-10-01T00:00:00Z",
          updated_at: "2026-12-27T00:00:00Z",
        });
      }
      if (urlText.endsWith("/api/agent/v1/rooms/delete")) {
        if (body.dry_run === true) {
          return Response.json({
            dry_run: true,
            action: "room.delete",
            tier: "C",
            requires_confirmation: true,
            affected_count: 1,
            expected_state_version: "roomv1:delplan456",
            risk_flags: ["destructive", "irreversible"],
            frozen_diff: {
              resource_type: "room",
              target_id: bodyRoomId,
              summary: "Plan room deletion",
              changes: [],
            },
          });
        }
        throw new Error("Expected dry_run: true for room delete dry-run test");
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    const getReceipt = (raw: JsonRpcResponse): Record<string, unknown> =>
      (
        raw as {
          result: { action_receipt?: Record<string, unknown> };
        }
      ).result.action_receipt!;

    // 1. Exact #2796 PoC: `--dry-run` as value of `--name` must NOT forge action_receipt.dry_run.
    const spoofedDryRunValue = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name", "--dry-run"],
    });
    expect(spoofedDryRunValue.isError).toBe(false);
    expect(spoofedDryRunValue.parsed.name).toBe("--dry-run");
    expect(receivedBodies.at(-1)?.body).toMatchObject({
      room_id: "room_one",
      name: "--dry-run",
    });
    expect(receivedBodies.at(-1)?.body.dry_run).toBeUndefined();
    expect(getReceipt(spoofedDryRunValue.raw)).toMatchObject({
      command: "room update",
      dry_run: false,
      outcome: "succeeded",
      exit_code: 0,
    });

    // 2. Explicit `dry_run: false` alongside `--name --dry-run` must NOT conflict.
    const explicitFalseDryRun = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name", "--dry-run"],
      dry_run: false,
    });
    expect(explicitFalseDryRun.isError).toBe(false);
    expect(explicitFalseDryRun.parsed.name).toBe("--dry-run");
    expect(getReceipt(explicitFalseDryRun.raw).dry_run).toBe(false);

    // 3. Explicit `dry_run: true` alongside `--name --dry-run` MUST inject real `--dry-run`.
    const realDryRunWithFlagName = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name", "--dry-run"],
      dry_run: true,
    });
    expect(realDryRunWithFlagName.isError).toBe(false);
    expect(realDryRunWithFlagName.parsed.dry_run).toBe(true);
    expect(receivedBodies.at(-1)?.body).toMatchObject({
      room_id: "room_one",
      name: "--dry-run",
      dry_run: true,
    });
    expect(getReceipt(realDryRunWithFlagName.raw).dry_run).toBe(true);

    // 4. Genuine `--dry-run` flag in `args` sets `action_receipt.dry_run: true`.
    const genuineFlagDryRun = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name", "Plan Name", "--dry-run"],
    });
    expect(genuineFlagDryRun.isError).toBe(false);
    expect(genuineFlagDryRun.parsed.dry_run).toBe(true);
    expect(getReceipt(genuineFlagDryRun.raw).dry_run).toBe(true);

    // 5. `--dry-run` placed after `--` is a positional argument, NOT a dry-run flag.
    const dryRunAfterTerminator = await callTool("invoke_capability", {
      command: "room update",
      args: ["--name", "After Dash", "--", "--dry-run"],
    });
    expect(dryRunAfterTerminator.isError).toBe(false);
    expect(receivedBodies.at(-1)?.body).toMatchObject({
      room_id: "--dry-run",
      name: "After Dash",
    });
    expect(receivedBodies.at(-1)?.body.dry_run).toBeUndefined();
    expect(getReceipt(dryRunAfterTerminator.raw).dry_run).toBe(false);

    // 6. Option values `--json`, `--help`, and `--file=-` on `--name` are values, not flags.
    for (const specialName of ["--json", "--help", "--file=-"]) {
      const res = await callTool("invoke_capability", {
        command: "room update",
        args: ["room_one", "--name", specialName],
      });
      expect(res.isError, specialName).toBe(false);
      expect(res.parsed.name, specialName).toBe(specialName);
      expect(res.parsed.id, specialName).toBe("room_one");
      expect(getReceipt(res.raw).dry_run, specialName).toBe(false);
    }

    // 7. MCP-managed flags (`--dry-run`, `--fields`, `--compact`, `--expected-version`, `--json`)
    // are injected strictly BEFORE `--` terminator (including leading-dash positionals).
    const deleteBeforeTerminator = await callTool("invoke_capability", {
      command: "room delete",
      args: ["--", "room_one"],
      dry_run: true,
    });
    expect(deleteBeforeTerminator.isError).toBe(false);
    expect(deleteBeforeTerminator.parsed.dry_run).toBe(true);
    expect(receivedBodies.at(-1)?.body).toMatchObject({
      room_id: "room_one",
      dry_run: true,
    });
    expect(getReceipt(deleteBeforeTerminator.raw).dry_run).toBe(true);

    const updateBeforeTerminator = await callTool("invoke_capability", {
      command: "room update",
      args: ["--name", "Renamed", "--", "-room-leading-dash"],
      dry_run: true,
      expected_version: "roomupd1:dryplan123",
      fields: "action,expected_state_version",
      compact: true,
    });
    expect(updateBeforeTerminator.isError).toBe(false);
    expect(updateBeforeTerminator.parsed).toEqual({
      action: "room.update",
      expected_state_version: "roomupd1:dryplan123",
    });
    expect(receivedBodies.at(-1)?.body).toMatchObject({
      room_id: "-room-leading-dash",
      name: "Renamed",
      dry_run: true,
      expected_state_version: "roomupd1:dryplan123",
    });
    expect(getReceipt(updateBeforeTerminator.raw).dry_run).toBe(true);

    // 8. `room update` with `args: ["--", "room_one"], dry_run: true` parses `--dry-run` & `--json`
    // BEFORE `--`, so CLI sees 1 positional and returns structured JSON error for missing `--name`
    // (NOT "got 3 positional arguments" in human text) with zero HTTP calls.
    const callsBeforeValidationErrors = fetcher.mock.calls.length;
    const missingUpdateField = await callTool("invoke_capability", {
      command: "room update",
      args: ["--", "room_one"],
      dry_run: true,
    });
    expect(missingUpdateField.isError).toBe(true);
    expect(missingUpdateField.parsed.code).toBe("invalid_input");
    expect(String(missingUpdateField.parsed.message)).toContain("--name");
    expect(getReceipt(missingUpdateField.raw)).toMatchObject({
      dry_run: false,
      outcome: "failed",
      exit_code: 2,
    });

    // 9. Dangling `--name` with `dry_run: true` must fail cleanly without swallowing `--dry-run`.
    const danglingOption = await callTool("invoke_capability", {
      command: "room update",
      args: ["room_one", "--name"],
      dry_run: true,
    });
    expect(danglingOption.isError).toBe(true);
    expect(danglingOption.parsed.code).toBe("usage");
    expect(String(danglingOption.parsed.message)).toContain("--name");
    expect(getReceipt(danglingOption.raw)).toMatchObject({
      dry_run: false,
      outcome: "failed",
      exit_code: 2,
    });

    // 9b. Duplicate `--dry-run` (whether both in `args`, split across `args` + top-level `dry_run: true`,
    // or all three) MUST behave identically: exit code 2, `action_receipt.dry_run: false`, zero POSTs (P2-1).
    for (const dupCase of [
      {
        label: "two_in_args",
        toolArgs: {
          command: "room update",
          args: ["room_one", "--name", "Y", "--dry-run", "--dry-run"],
        },
      },
      {
        label: "args_plus_top_level",
        toolArgs: {
          command: "room update",
          args: ["room_one", "--name", "Y", "--dry-run"],
          dry_run: true,
        },
      },
      {
        label: "two_in_args_plus_top_level",
        toolArgs: {
          command: "room update",
          args: ["room_one", "--name", "Y", "--dry-run", "--dry-run"],
          dry_run: true,
        },
      },
    ]) {
      const dupRes = await callTool("invoke_capability", dupCase.toolArgs);
      expect(dupRes.isError, dupCase.label).toBe(true);
      expect(dupRes.parsed.code, dupCase.label).toBe("usage");
      expect(dupRes.parsed.exit_code, dupCase.label).toBe(2);
      expect(getReceipt(dupRes.raw), dupCase.label).toMatchObject({
        command: "room update",
        tier: "B",
        dry_run: false,
        outcome: "failed",
        exit_code: 2,
      });
    }

    // 10. Unsupported `--dry-run` command must keep `action_receipt.dry_run: false`.
    const unsupportedDryRunParam = await callTool("invoke_capability", {
      command: "brief today",
      dry_run: true,
    });
    expect(unsupportedDryRunParam.isError).toBe(true);
    expect(getReceipt(unsupportedDryRunParam.raw).dry_run).toBe(false);

    const unsupportedDryRunFlag = await callTool("invoke_capability", {
      command: "brief today",
      args: ["--dry-run"],
    });
    expect(unsupportedDryRunFlag.isError).toBe(true);
    expect(getReceipt(unsupportedDryRunFlag.raw).dry_run).toBe(false);

    // 11. `events tail` bounds placed after `--` must NOT bypass the MCP bound guard.
    const eventsAfterTerminator = await callTool("invoke_capability", {
      command: "events tail",
      args: ["--", "--max-events", "5", "--timeout", "5s"],
    });
    expect(eventsAfterTerminator.isError).toBe(true);
    expect(eventsAfterTerminator.parsed.code).toBe("invalid_input");

    expect(fetcher).toHaveBeenCalledTimes(callsBeforeValidationErrors);
  });

  it("rejects conflicting or duplicate MCP-managed flags between args and top-level parameters (#2796)", async () => {
    const { server, fetcher } = createConfiguredServer(async () => {
      throw new Error("Conflicting flag calls must fail before network I/O");
    });

    const invalidCases: ReadonlyArray<Record<string, unknown>> = [
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--dry-run"],
        dry_run: false,
      },
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--compact"],
        compact: false,
      },
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--fields", "id"],
        fields: "name",
      },
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--max-tokens", "128"],
        max_tokens: 256,
      },
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--expected-version", "roomupd1:a"],
        expected_version: "roomupd1:b",
      },
      {
        command: "room update",
        args: ["room_one", "--name", "X", "--json=false"],
      },
    ];

    for (const toolArgs of invalidCases) {
      const raw = (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "invoke_capability", arguments: toolArgs },
        }),
      )) as JsonRpcResponse;
      expect("error" in raw, JSON.stringify(toolArgs)).toBe(true);
      if ("error" in raw) {
        expect(raw.error.code, JSON.stringify(toolArgs)).toBe(
          JSONRPC_ERROR.INVALID_PARAMS,
        );
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("preserves Tier C exit-6 approval_required request_id and suggested_tool when --json is an option value or fields/max_tokens trim stdout (#2796)", async () => {
    const receivedBodies: Record<string, unknown>[] = [];
    const longSummary =
      "Permanently delete room_one and all associated room history metadata for quarterly compliance cleanup after sponsor confirmation.";
    const { callTool } = createConfiguredServer(async (url, init) => {
      expect(requestUrlText(url)).toBe(
        "https://teamhub.test/api/agent/v1/rooms/delete",
      );
      receivedBodies.push(
        JSON.parse(
          init?.body == null ? "{}" : requestBodyText(init.body),
        ) as Record<string, unknown>,
      );
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_tierc_0123456789",
        room_id: "room_one",
        message_id: "msg_confirm_tierc_1",
        expires_at: "2026-12-27T08:00:00Z",
        action_code: "room.delete",
        action_summary: longSummary,
      });
    });

    const expectedApprovalPayload = {
      status: "approval_required",
      exit_code: 6,
      request_id: "dec_tierc_0123456789",
      action: "room.delete",
      summary: longSummary,
      next_action: "wait_for_approval",
      suggested_tool: {
        name: "invoke_capability",
        arguments: {
          command: "wait approval",
          args: ["dec_tierc_0123456789", "--timeout", "10m"],
        },
      },
    };

    // 1. Exact #2796 PoC: `--rationale --json` must still inject real `--json` and emit full approval_required.
    const jsonAsValue = await callTool("invoke_capability", {
      command: "room delete",
      args: ["room_one", "--rationale", "--json"],
    });
    expect(jsonAsValue.isError).toBe(false);
    expect(jsonAsValue.parsed).toEqual(expectedApprovalPayload);
    expect(receivedBodies.at(-1)).toMatchObject({
      room_id: "room_one",
      rationale: "--json",
    });

    // 2. Exact #2796 PoC: `fields: "status"` strips approval_request_id from stdout,
    //    but MCP bridge must still extract request_id & suggested_tool from unprojected payload.
    const withFieldsProjection = await callTool("invoke_capability", {
      command: "room delete",
      args: ["room_one"],
      fields: "status",
    });
    expect(withFieldsProjection.isError).toBe(false);
    expect(withFieldsProjection.parsed).toEqual(expectedApprovalPayload);

    // 3. Exact #2796 PoC: tight `max_tokens: 64` trims stdout,
    //    but MCP bridge must still extract full request_id & suggested_tool.
    const withTightBudget = await callTool("invoke_capability", {
      command: "room delete",
      args: ["room_one"],
      max_tokens: 64,
    });
    expect(withTightBudget.isError).toBe(false);
    expect(withTightBudget.parsed).toEqual(expectedApprovalPayload);

    // 4. Combined edge case: `--rationale --json` + `--fields status` in args + `compact: true` + `--` terminator.
    const combined = await callTool("invoke_capability", {
      command: "room delete",
      args: ["--rationale", "--json", "--fields", "status", "--", "room_one"],
      compact: true,
    });
    expect(combined.isError).toBe(false);
    expect(combined.parsed).toEqual(expectedApprovalPayload);
    expect(
      (
        combined.raw as {
          result: { action_receipt?: Record<string, unknown> };
        }
      ).result.action_receipt,
    ).toMatchObject({
      command: "room delete",
      tier: "C",
      dry_run: false,
      outcome: "approval_required",
      exit_code: 6,
    });
  });

  it("shares confirmation request_id validation with wait approval (accepts dec.v1:42, rejects _test) (P2-2)", async () => {
    let requestIdToReturn = "dec.v1:42";
    const { callTool } = createConfiguredServer(async (url) => {
      const urlText = requestUrlText(url);
      if (urlText.endsWith("/api/agent/v1/rooms/delete")) {
        return Response.json({
          status: "pending_confirmation",
          approval_request_id: requestIdToReturn,
          room_id: "room_one",
          message_id: "msg_confirm_p22",
          expires_at: "2026-12-27T08:00:00Z",
          action_code: "room.delete",
          action_summary: "Delete room_one",
        });
      }
      if (urlText.includes("/api/agent/v1/confirmations/")) {
        return Response.json({
          request_id: "dec.v1:42",
          action: "room.delete",
          status: "approved",
          created_at: "2026-12-27T07:55:00Z",
          decided_at: "2026-12-27T07:56:00Z",
          execution_status: "succeeded",
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    // 1. Valid wait-approval ID containing `.` and `:` (dec.v1:42) emits suggested_tool,
    //    and executing that exact suggested_tool succeeds via wait approval.
    const validRes = await callTool("invoke_capability", {
      command: "room delete",
      args: ["room_one"],
    });
    expect(validRes.isError).toBe(false);
    expect(validRes.parsed.request_id).toBe("dec.v1:42");
    expect(validRes.parsed.suggested_tool).toEqual({
      name: "invoke_capability",
      arguments: {
        command: "wait approval",
        args: ["dec.v1:42", "--timeout", "10m"],
      },
    });

    const suggested = validRes.parsed.suggested_tool as {
      name: string;
      arguments: Record<string, unknown>;
    };
    const waited = await callTool(suggested.name, suggested.arguments);
    expect(waited.isError).toBe(false);
    expect(waited.parsed).toMatchObject({
      request_id: "dec.v1:42",
      status: "approved",
      execution_status: "succeeded",
    });

    // 2. IDs rejected by `teamhub wait approval` (such as `_test` or leading `-`/`.`/`:`)
    //    must NOT emit a suggested_tool from MCP.
    for (const badId of [
      "_test",
      "-leading-dash",
      ".dotstart",
      ":colonstart",
      " dec.v1:42 ",
      "dec_1234; rm -rf /",
      "../etc/passwd",
      "a".repeat(129),
    ]) {
      requestIdToReturn = badId;
      const res = await callTool("invoke_capability", {
        command: "room delete",
        args: ["room_one"],
      });
      expect(res.isError, badId).toBe(false);
      expect(res.parsed.status, badId).toBe("approval_required");
      expect(res.parsed.request_id, badId).toBeNull();
      expect(res.parsed, badId).not.toHaveProperty("suggested_tool");
    }

    // Confirm `wait approval` itself rejects `_test` with exit code 2.
    const waitBadRes = await callTool("invoke_capability", {
      command: "wait approval",
      args: ["_test", "--timeout", "10m"],
    });
    expect(waitBadRes.isError).toBe(true);
    expect(waitBadRes.parsed.exit_code).toBe(2);
  });

  it("P2-10: honors schema maxItems up to 200 for meetings transcript edit segment_ids while keeping 64 cap for unrelated arrays", async () => {
    const seenSegmentCounts: number[] = [];
    const { server, callTool, fetcher } = createConfiguredServer(
      async (input, init) => {
        const urlText = requestUrlText(input);
        if (urlText.endsWith("/api/agent/v1/meetings/transcript/edits")) {
          const bodyText =
            input instanceof Request
              ? await input.clone().text()
              : requestBodyText(init?.body);
          const body = bodyText
            ? (JSON.parse(bodyText) as { segment_ids?: string[] })
            : {};
          seenSegmentCounts.push(body.segment_ids?.length ?? 0);
          return Response.json({
            capture_id: "cap_01",
            revision_version: 1,
            updated_at: "2026-12-29T06:00:00Z",
            base_offset_ms: 0,
            has_edits: true,
            state_version: "mtrans1:1:1766988000000000000",
            segments: [],
            speakers: [],
            rendered_markdown: "merged",
          });
        }
        throw new Error(`Unexpected URL: ${urlText}`);
      },
    );

    const ids65 = Array.from({ length: 65 }, (_, i) => `seg_${i + 1}`);
    const ids200 = Array.from({ length: 200 }, (_, i) => `seg_${i + 1}`);
    const ids201 = Array.from({ length: 201 }, (_, i) => `seg_${i + 1}`);

    const res65 = await callTool("invoke_capability", {
      command: "meetings transcript edit",
      args: {
        capture_id: "cap_01",
        operation: "merge_segments",
        segment_ids: ids65,
      },
    });
    expect(res65.isError).toBe(false);

    const res200 = await callTool("invoke_capability", {
      command: "meetings transcript edit",
      args: {
        capture_id: "cap_01",
        operation: "merge_segments",
        segment_ids: ids200,
      },
    });
    expect(res200.isError).toBe(false);
    expect(seenSegmentCounts).toEqual([65, 200]);

    // 201 segment_ids must fail with JSON-RPC INVALID_PARAMS without hitting TeamHub.
    const callsBefore201 = fetcher.mock.calls.length;
    const raw201 = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "meetings transcript edit",
            args: {
              capture_id: "cap_01",
              operation: "merge_segments",
              segment_ids: ids201,
            },
          },
        },
      }),
    )) as { error?: { code: number; message: string } };
    expect(raw201.error?.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    expect(raw201.error?.message).toMatch(
      /exceeds maximum list length \(200\)/u,
    );
    expect(fetcher.mock.calls.length).toBe(callsBefore201);

    // Unrelated array parameter (`skills preflight` `commands`) remains capped at 64.
    const cmds65 = Array.from({ length: 65 }, (_, i) => `room list ${i}`);
    const rawCmds65 = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "skills preflight",
            args: {
              commands: cmds65,
              offline: true,
            },
          },
        },
      }),
    )) as { error?: { code: number; message: string } };
    expect(rawCmds65.error?.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    expect(rawCmds65.error?.message).toMatch(
      /exceeds maximum list length \(64\)/u,
    );
  });

  it("P0-4: honors schema maxItems up to 200 for docs trash move/purge document_ids and rejects 201 before HTTP", async () => {
    const seenCounts: Array<{ path: string; count: number }> = [];
    const { server, callTool, fetcher } = createConfiguredServer(
      async (input, init) => {
        const urlText = requestUrlText(input);
        const bodyText =
          input instanceof Request
            ? await input.clone().text()
            : requestBodyText(init?.body);
        const body = bodyText
          ? (JSON.parse(bodyText) as { document_ids?: string[] })
          : {};
        if (urlText.endsWith("/api/agent/v1/library/trash/move")) {
          seenCounts.push({
            path: "move",
            count: body.document_ids?.length ?? 0,
          });
          return Response.json({
            succeeded: body.document_ids ?? [],
            failed: [],
            state_version: `ltrashv1:${"a".repeat(64)}`,
          });
        }
        if (urlText.endsWith("/api/agent/v1/library/trash/purge")) {
          seenCounts.push({
            path: "purge",
            count: body.document_ids?.length ?? 0,
          });
          return Response.json({
            status: "pending_confirmation",
            approval_request_id: "dec_mcp_purge_1",
            room_id: "room_one",
            message_id: "msg_mcp_purge_1",
            expires_at: "2026-12-30T10:15:00Z",
            action_code: "docs.trash.purge",
            action_summary: "Permanently purge 200 eligible Document(s)",
          });
        }
        throw new Error(`Unexpected URL: ${urlText}`);
      },
    );

    const ids65 = Array.from({ length: 65 }, (_, i) => `doc_${i + 1}`);
    const ids200 = Array.from({ length: 200 }, (_, i) => `doc_${i + 1}`);
    const ids201 = Array.from({ length: 201 }, (_, i) => `doc_${i + 1}`);

    const move65 = await callTool("invoke_capability", {
      command: "docs trash move",
      args: { document_ids: ids65 },
    });
    expect(move65.isError).toBe(false);

    const purge200 = await callTool("invoke_capability", {
      command: "docs trash purge",
      args: { document_ids: ids200, rationale: "Bulk cleanup" },
    });
    expect(purge200.isError).toBe(false);
    expect(seenCounts).toEqual([
      { path: "move", count: 65 },
      { path: "purge", count: 200 },
    ]);

    const callsBefore201 = fetcher.mock.calls.length;
    const raw201 = (await server.handleRawJson(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "invoke_capability",
          arguments: {
            command: "docs trash move",
            args: { document_ids: ids201 },
          },
        },
      }),
    )) as { error?: { code: number; message: string } };
    expect(raw201.error?.code).toBe(JSONRPC_ERROR.INVALID_PARAMS);
    expect(raw201.error?.message).toMatch(
      /exceeds maximum list length \(200\)/u,
    );
    expect(fetcher.mock.calls.length).toBe(callsBefore201);
  });

  it("P0-4 R2: rejects invalid docs trash purge selectors (all=false, empty, conflicting) before HTTP in MCP invoke_capability", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const { server, callTool, fetcher } = createConfiguredServer(
      async (input, init) => {
        const urlText = requestUrlText(input);
        const bodyText =
          input instanceof Request
            ? await input.clone().text()
            : requestBodyText(init?.body);
        const body = bodyText
          ? (JSON.parse(bodyText) as Record<string, unknown>)
          : {};
        if (urlText.endsWith("/api/agent/v1/library/trash/purge")) {
          receivedBodies.push(body);
          return Response.json({
            status: "pending_confirmation",
            approval_request_id: "dec_mcp_purge_r2",
            room_id: "room_one",
            message_id: "msg_mcp_purge_r2",
            expires_at: "2026-12-30T10:15:00Z",
            action_code: "docs.trash.purge",
            action_summary: "Permanently purge trashed Document(s)",
          });
        }
        throw new Error(`Unexpected URL: ${urlText}`);
      },
    );

    const invalidArgsList: Array<Record<string, unknown>> = [
      { all: false, document_ids: ["doc_1"] },
      { all: false },
      {},
      { all: true, document_ids: ["doc_1"] },
      { "--all": false, "document-ids": ["doc_1"] },
      { all: false, document_id: ["doc_1"] },
      { all: true, document_id: ["doc_1"] },
      { positionals: [], all: true, document_id: [] },
      { _positionals: [], all: true, document_id: [] },
      { positionals: [], all: false, document_ids: ["doc_1"] },
      { document_id: [] },
      { _positionals: ["extra"], all: true, document_id: [] },
      { _positionals: ["extra"], all: true, document_ids: ["doc_1"] },
    ];
    for (let i = 0; i < invalidArgsList.length; i += 1) {
      const invalidArgs = invalidArgsList[i]!;
      const raw = (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 100 + i,
          method: "tools/call",
          params: {
            name: "invoke_capability",
            arguments: {
              command: "docs trash purge",
              args: invalidArgs,
            },
          },
        }),
      )) as { error?: { code: number; message: string } };
      expect(raw.error?.code, JSON.stringify(invalidArgs)).toBe(
        JSONRPC_ERROR.INVALID_PARAMS,
      );
    }
    expect(fetcher).not.toHaveBeenCalled();

    const validAll = await callTool("invoke_capability", {
      command: "docs trash purge",
      args: { all: true },
    });
    expect(validAll.isError).toBe(false);

    const validAllDryFalse = await callTool("invoke_capability", {
      command: "docs trash purge",
      args: { all: true, dry_run: false },
    });
    expect(validAllDryFalse.isError).toBe(false);

    const validIds = await callTool("invoke_capability", {
      command: "docs trash purge",
      args: { document_ids: ["doc_1"] },
    });
    expect(validIds.isError).toBe(false);

    const validSingularId = await callTool("invoke_capability", {
      command: "docs trash purge",
      args: { document_id: ["doc_2"] },
    });
    expect(validSingularId.isError).toBe(false);

    expect(receivedBodies).toEqual([
      { purge_all: true, operation_id: expect.any(String) },
      { purge_all: true, operation_id: expect.any(String) },
      { document_ids: ["doc_1"], operation_id: expect.any(String) },
      { document_ids: ["doc_2"], operation_id: expect.any(String) },
    ]);
  });

  it("P0-5b: supports Meeting Workspace templates, preferences, and series-defaults via MCP object args and enforces input-schema-guard", async () => {
    const received: Array<{
      method: string;
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const { server, callTool, fetcher } = createConfiguredServer(
      async (input, init) => {
        const urlText = requestUrlText(input);
        const method =
          input instanceof Request ? input.method : (init?.method ?? "GET");
        const bodyText =
          input instanceof Request
            ? await input.clone().text()
            : requestBodyText(init?.body);
        const body = bodyText
          ? (JSON.parse(bodyText) as Record<string, unknown>)
          : {};
        received.push({ method, url: urlText, body });
        if (
          urlText.endsWith("/api/agent/v1/meetings/templates") &&
          method === "POST"
        ) {
          return Response.json(
            {
              id: "mstpl_mcp_1",
              slug: body.slug,
              is_builtin: false,
              is_favorite: false,
              name: { en: body.name_en, zh_cn: "" },
              description: { en: "", zh_cn: "" },
              sections: body.sections ?? [],
              prompt_instructions: "",
              allowed_variables: body.allowed_variables ?? [],
              default_length_mode: "concise",
              state_version: "mtpl1:mstpl_mcp_1:0123456789abcdef",
            },
            { status: 201 },
          );
        }
        if (
          urlText.endsWith(
            "/api/agent/v1/meetings/templates/one_on_one/favorite",
          )
        ) {
          return Response.json({
            id: "one_on_one",
            slug: "one_on_one",
            is_builtin: true,
            is_favorite: body.is_favorite === true,
            name: { en: "1:1", zh_cn: "" },
            description: { en: "", zh_cn: "" },
            sections: [],
            prompt_instructions: "",
            allowed_variables: [],
            default_length_mode: "standard",
            state_version: "mtpl1:one_on_one:fedcba9876543210",
          });
        }
        if (
          urlText.endsWith("/api/agent/v1/meetings/templates/mstpl_mcp_1") &&
          method === "DELETE"
        ) {
          return Response.json({
            status: "pending_confirmation",
            approval_request_id: "dec_mcp_tpl_del_1",
            room_id: "room_one",
            message_id: "msg_mcp_tpl_del_1",
            expires_at: "2026-12-30T10:15:00Z",
            action_code: "meetings.templates.delete",
            action_summary: "Permanently delete custom template mstpl_mcp_1",
          });
        }
        throw new Error(`Unexpected URL: ${method} ${urlText}`);
      },
    );

    // 1. Guard rejects boolean=false and conflicting/missing favorite selectors before any HTTP call.
    const invalidCalls: ReadonlyArray<{
      command: string;
      args: Record<string, unknown>;
    }> = [
      {
        command: "meetings templates favorite",
        args: { template_id: "one_on_one", favorite: false },
      },
      {
        command: "meetings templates favorite",
        args: { template_id: "one_on_one", no_favorite: false },
      },
      {
        command: "meetings templates favorite",
        args: { template_id: "one_on_one", favorite: true, no_favorite: true },
      },
      {
        command: "meetings templates favorite",
        args: { template_id: "one_on_one" },
      },
      {
        command: "meetings preferences set",
        args: { auto_summarize: false },
      },
      {
        command: "meetings preferences set",
        args: { clear_self_speaker_profile: false },
      },
    ];
    for (let i = 0; i < invalidCalls.length; i += 1) {
      const item = invalidCalls[i]!;
      const raw = (await server.handleRawJson(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 500 + i,
          method: "tools/call",
          params: {
            name: "invoke_capability",
            arguments: item,
          },
        }),
      )) as { error?: { code: number; message: string } };
      expect(raw.error?.code, JSON.stringify(item)).toBe(
        JSONRPC_ERROR.INVALID_PARAMS,
      );
    }
    expect(fetcher).not.toHaveBeenCalled();

    // 2. Object args with `sections_json` array of objects and `allowed_variables` array convert cleanly.
    const created = await callTool("invoke_capability", {
      command: "meetings templates create",
      args: {
        slug: "mcp_sync",
        name_en: "MCP Sync",
        sections_json: [{ key: "decisions", heading_en: "Decisions" }],
        allowed_variables: ["meeting_title", "attendees"],
        default_length: "concise",
      },
    });
    expect(created.isError).toBe(false);
    expect(received[0]?.body).toMatchObject({
      slug: "mcp_sync",
      name_en: "MCP Sync",
      sections: [{ key: "decisions", heading_en: "Decisions" }],
      allowed_variables: ["meeting_title", "attendees"],
      default_length_mode: "concise",
    });

    // 3. Valid `meetings templates favorite` with `no_favorite: true` passes guard and sends `is_favorite: false`.
    const unpinned = await callTool("invoke_capability", {
      command: "meetings templates favorite",
      args: { template_id: "one_on_one", no_favorite: true },
    });
    expect(unpinned.isError).toBe(false);
    expect(received[1]?.body).toMatchObject({ is_favorite: false });

    // 4. Tier C `meetings templates delete` maps exit-code 6 to MCP `approval_required` receipt.
    const delCard = await callTool("invoke_capability", {
      command: "meetings templates delete",
      args: { template_id: "mstpl_mcp_1", rationale: "Retired" },
    });
    expect(delCard.isError).toBe(false);
    expect(delCard.parsed).toMatchObject({
      status: "approval_required",
      exit_code: 6,
      request_id: "dec_mcp_tpl_del_1",
      action: "meetings.templates.delete",
      next_action: "wait_for_approval",
    });
  });
});
