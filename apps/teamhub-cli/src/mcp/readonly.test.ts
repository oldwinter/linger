import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resolveCommandApproval,
  resolveCommandTier,
} from "../command-manifest.js";
import { commandDefinitions } from "../domain-commands.js";
import { writeCliConfig } from "../test-support/cli-config.js";
import { requestUrlText } from "../test-support/fetch-text.js";
import type { JsonRpcResponse } from "./protocol.js";
import { createMcpServer } from "./server.js";
import {
  classifyMcpReadOnlyCommandBlock,
  isMcpReadOnlyCommandAllowed,
  type McpActionReceipt,
  type McpActionReceiptTransport,
} from "./tools.js";

const tempRoots: string[] = [];

afterEach(() => {
  tempRoots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

interface ToolCallEnvelope {
  readonly isError: boolean;
  readonly parsed: Record<string, unknown>;
  readonly receipt?: McpActionReceipt;
  readonly metaReceipt?: McpActionReceipt;
  readonly raw: JsonRpcResponse;
}

function createServerFixture(
  fetchImpl: typeof fetch,
  options: {
    readonly readOnly: boolean;
    readonly transport?: McpActionReceiptTransport;
  },
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-readonly-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mcp-readonly-cfg-"));
  tempRoots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_readonly_fixture_token_12345",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(fetchImpl);
  const server = createMcpServer({
    cwd,
    env,
    fetch: fetcher,
    readOnly: options.readOnly,
    ...(options.transport ? { transport: options.transport } : {}),
  });

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolCallEnvelope> => {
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
          action_receipt?: McpActionReceipt;
          _meta?: { action_receipt?: McpActionReceipt };
        };
      }
    ).result;
    return {
      isError: result.isError === true,
      parsed: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
      receipt: result.action_receipt,
      metaReceipt: result._meta?.action_receipt,
      raw,
    };
  };

  return { cwd, server, fetcher, callTool };
}

function expectDeniedReadOnlyReceipt(
  res: ToolCallEnvelope,
  expected: {
    readonly command: string;
    readonly tier: "A" | "B" | "C";
    readonly transport: McpActionReceiptTransport;
  },
): void {
  expect(res.isError, expected.command).toBe(true);
  expect(res.parsed.code, expected.command).toBe("operation_forbidden");
  expect(res.parsed.command, expected.command).toBe(expected.command);
  expect(res.parsed.next_action, expected.command).toBe("check_capabilities");
  expect(res.parsed.retryable, expected.command).toBe(false);
  const expectedReceipt = {
    receipt_version: "v1",
    transport: expected.transport,
    command: expected.command,
    tier: expected.tier,
    read_only_enforced: true,
    dry_run: false,
    outcome: "denied",
    exit_code: 4,
  };
  expect(res.receipt, expected.command).toMatchObject(expectedReceipt);
  expect(res.metaReceipt, expected.command).toMatchObject(expectedReceipt);
}

const CARD_EMITTING_COMMANDS: ReadonlyArray<{
  readonly command: string;
  readonly toolName: string;
  readonly argv: readonly string[];
  readonly objectArgs: Record<string, unknown>;
  readonly expectedEndpoint: string;
  readonly mockResponse: Record<string, unknown>;
}> = [
  {
    command: "browser secure-form",
    toolName: "request_secure_form",
    argv: [
      "--domain",
      "erp.acme.example",
      "--field",
      "user:username:Username",
      "--field",
      "pass:password:Password",
    ],
    objectArgs: {
      domain: "erp.acme.example",
      field: ["user:username:Username", "pass:password:Password"],
    },
    expectedEndpoint: "https://teamhub.test/api/agent/v1/computer/secure-form",
    mockResponse: {
      status: "secure_form_requested",
      room_id: "room_one",
      message_id: "msg_sf_1",
      interaction_id: "inter_sf_1",
    },
  },
  {
    command: "browser connect",
    toolName: "request_browser_connection",
    argv: [],
    objectArgs: {},
    expectedEndpoint:
      "https://teamhub.test/api/agent/v1/computer/browser-connection",
    mockResponse: {
      status: "connection_requested",
      message_id: "msg_bc_1",
      interaction_id: "inter_bc_1",
    },
  },
  {
    command: "apps connect",
    toolName: "connect_app",
    argv: ["linear"],
    objectArgs: { app_key: "linear" },
    expectedEndpoint: "https://teamhub.test/api/agent/v1/apps/account",
    mockResponse: {
      status: "ready",
      account: {
        connection_id: "conn_linear_1",
        app_key: "linear",
        identity_label: "user@acme.example",
      },
    },
  },
  {
    command: "computer permissions request",
    toolName: "request_computer_permission",
    argv: ["--permissions", "screen_recording"],
    objectArgs: { permissions: "screen_recording" },
    expectedEndpoint:
      "https://teamhub.test/api/agent/v1/computer/permissions/request",
    mockResponse: {
      status: "permission_requested",
      subject: "linger",
      computer_id: "comp_1",
      permissions: { platform: "darwin", host: "desktop", subjects: [] },
      room_id: "room_one",
      message_id: "msg_perm_1",
      interaction_id: "inter_perm_1",
    },
  },
  {
    command: "web connect",
    toolName: "connect_web_backend",
    argv: ["tavily"],
    objectArgs: { backend: "tavily" },
    expectedEndpoint: "https://teamhub.test/api/agent/v1/web/connect",
    mockResponse: {
      status: "connection_requested",
      message_id: "msg_web_1",
      interaction_id: "inter_web_1",
    },
  },
];

describe("MCP --read-only enforcement and security audit regressions", () => {
  it.each(["mcp_stdio", "mcp_http"] as const)(
    "blocks computer hc file-read positional/object/prefix/whitespace bypass vectors under --read-only with zero HTTP calls (%s)",
    async (transport) => {
      const { callTool, fetcher } = createServerFixture(
        async () => {
          throw new Error(
            "Blocked computer hc file-read must never send HTTP requests",
          );
        },
        { readOnly: true, transport },
      );

      const blockedInvocations: ReadonlyArray<Record<string, unknown>> = [
        { command: "computer hc file-read", args: ["/etc/passwd"] },
        {
          command: "computer hc file-read",
          args: ["/etc/passwd", "--on", "prod-box"],
        },
        { command: "computer hc file-read", args: ["--", "/etc/passwd"] },
        { command: "computer hc file-read", args: { path: "/etc/passwd" } },
        {
          command: "computer hc file-read",
          args: { path: "/etc/passwd", on: "prod-box" },
        },
        {
          command: "computer hc file-read",
          args: { _positionals: ["/etc/passwd"] },
        },
        {
          command: "  teamhub   computer   hc   file-read  ",
          args: ["/etc/passwd"],
        },
        {
          command: "teamhub computer hc file-read",
          args: ["/etc/hosts"],
        },
      ];

      for (const invokeArgs of blockedInvocations) {
        const res = await callTool("invoke_capability", invokeArgs);
        expectDeniedReadOnlyReceipt(res, {
          command: "computer hc file-read",
          tier: "A",
          transport,
        });
      }

      // Uppercase, mixed-case, and double-prefix variants fail closed as unregistered before execution.
      for (const badCommand of [
        "COMPUTER HC FILE-READ",
        "Computer Hc File-Read",
        "TEAMHUB computer hc file-read",
        "teamhub teamhub computer hc file-read",
      ]) {
        const res = await callTool("invoke_capability", {
          command: badCommand,
          args: ["/etc/passwd"],
        });
        expect(res.isError, badCommand).toBe(true);
        expect(res.parsed.code, badCommand).toBe("usage");
        expect(res.receipt, badCommand).toMatchObject({
          receipt_version: "v1",
          transport,
          command: "unknown",
          read_only_enforced: true,
          outcome: "failed",
          exit_code: 2,
        });
      }

      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it.each(["mcp_stdio", "mcp_http"] as const)(
    "marks all 5 card-emitting commands readOnly=false and blocks them fail-closed under --read-only with zero HTTP calls (%s)",
    async (transport) => {
      const { callTool, fetcher } = createServerFixture(
        async () => {
          throw new Error(
            "Blocked card-emitting command must never send HTTP requests",
          );
        },
        { readOnly: true, transport },
      );

      for (const entry of CARD_EMITTING_COMMANDS) {
        const def = commandDefinitions.find(
          (item) => item.command.join(" ") === entry.command,
        );
        expect(def, entry.command).toBeDefined();
        expect(def!.readOnly, entry.command).toBe(false);
        expect(resolveCommandApproval(def!), entry.command).toBe("judge");
        expect(resolveCommandTier(def!), entry.command).toBe("B");

        // describe_capability truthfully reports non-read-only status under --read-only.
        const described = await callTool("describe_capability", {
          command: entry.command,
        });
        expect(described.isError, entry.command).toBe(false);
        expect(described.parsed.read_only, entry.command).toBe(false);
        expect(described.parsed.tier, entry.command).toBe("B");
        expect(described.parsed.approval, entry.command).toBe("judge");
        expect(described.parsed.allowed_in_read_only, entry.command).toBe(
          false,
        );

        // Both argv, object args, and prefixed/whitespace variants are blocked locally.
        const variants: ReadonlyArray<Record<string, unknown>> = [
          { command: entry.command, args: [...entry.argv] },
          { command: entry.command, args: entry.objectArgs },
          {
            command: `  teamhub   ${entry.command.replaceAll(" ", "   ")}  `,
            args: [...entry.argv],
          },
        ];
        for (const variant of variants) {
          const res = await callTool("invoke_capability", variant);
          expectDeniedReadOnlyReceipt(res, {
            command: entry.command,
            tier: "B",
            transport,
          });
        }
      }

      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("blocks sibling host-inspection (computer hc *), local-bridge/fallback-card (web open/search), and alias write commands under --read-only with zero HTTP calls", async () => {
    const { callTool, fetcher } = createServerFixture(
      async () => {
        throw new Error(
          "Blocked sibling command under --read-only must never send HTTP requests",
        );
      },
      { readOnly: true, transport: "mcp_stdio" },
    );

    const siblingReadOnlyTierABlocked: ReadonlyArray<{
      readonly command: string;
      readonly args: readonly string[];
    }> = [
      { command: "computer hc read", args: ["local/t1", "--lines", "100"] },
      { command: "computer hc get", args: ["local/t1"] },
      { command: "computer hc ls", args: ["--all"] },
      { command: "computer hc status", args: [] },
      { command: "computer hc templates", args: [] },
      { command: "computer hc machines", args: [] },
      { command: "web open", args: ["https://example.com"] },
      {
        command: "web open",
        args: ["https://example.com", "--backend", "firecrawl"],
      },
      {
        command: "web open",
        args: ["https://example.com", "--output", "page.md"],
      },
      { command: "web search", args: ["linger security"] },
      {
        command: "web search",
        args: ["linger security", "--backend", "tavily"],
      },
      { command: "outlook download", args: ["msg_1"] },
      { command: "feishu-mail download", args: ["msg_1"] },
      { command: "figma export", args: ["https://figma.com/file/abc"] },
      { command: "gdrive download", args: ["file_1"] },
      { command: "slack download", args: ["--file-id", "F123"] },
      { command: "agent package export", args: ["-o", "pkg.zip"] },
      { command: "wiki export-garden", args: ["-o", "garden.zip"] },
    ];

    for (const item of siblingReadOnlyTierABlocked) {
      const res = await callTool("invoke_capability", {
        command: item.command,
        args: [...item.args],
      });
      expectDeniedReadOnlyReceipt(res, {
        command: item.command,
        tier: "A",
        transport: "mcp_stdio",
      });
    }

    // Compatibility alias write commands remain blocked fail-closed.
    for (const aliasWrite of [
      {
        command: "routine create",
        args: ["--name", "Test", "--in", "30m", "--content", "Check"],
      },
      { command: "routine run", args: ["routine_1"] },
      { command: "routine delete", args: ["routine_1"] },
    ]) {
      const res = await callTool("invoke_capability", aliasWrite);
      expectDeniedReadOnlyReceipt(res, {
        command: aliasWrite.command,
        tier: "B",
        transport: "mcp_stdio",
      });
    }

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps tools/list, discover_capabilities, and describe_capability consistent under --read-only", async () => {
    const { server, callTool, fetcher } = createServerFixture(
      async () => {
        throw new Error("Offline discovery/describe must never call fetch");
      },
      { readOnly: true },
    );

    // tools/list only exposes the 3 governed meta-tools.
    const toolsListRaw = (await server.handleRawJson(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    )) as JsonRpcResponse;
    expect("result" in toolsListRaw).toBe(true);
    if ("result" in toolsListRaw) {
      const tools = (toolsListRaw.result as { tools: Array<{ name: string }> })
        .tools;
      expect(tools.map((t) => t.name)).toEqual([
        "discover_capabilities",
        "describe_capability",
        "invoke_capability",
      ]);
    }

    // discover_capabilities under --read-only excludes every blocked command.
    for (const domain of [
      "browser",
      "computer",
      "apps",
      "web",
      "docs",
      "mcp",
    ]) {
      const catalog = await callTool("discover_capabilities", {
        domain,
        limit: 25,
      });
      expect(catalog.isError, domain).toBe(false);
      const hits = catalog.parsed.hits as Array<{ command: string }>;
      for (const hit of hits) {
        const def = commandDefinitions.find(
          (item) => item.command.join(" ") === hit.command,
        );
        expect(def, hit.command).toBeDefined();
        expect(isMcpReadOnlyCommandAllowed(def!), hit.command).toBe(true);
      }
    }

    // Specific blocked queries never surface blocked commands in --read-only mode.
    const browserQuery = await callTool("discover_capabilities", {
      query: "secure form browser connect",
      limit: 25,
    });
    const browserCommands = (
      browserQuery.parsed.hits as Array<{ command: string }>
    ).map((h) => h.command);
    expect(browserCommands).not.toContain("browser secure-form");
    expect(browserCommands).not.toContain("browser connect");

    const hcQuery = await callTool("discover_capabilities", {
      query: "herdr core file read",
      limit: 25,
    });
    const hcCommands = (hcQuery.parsed.hits as Array<{ command: string }>).map(
      (h) => h.command,
    );
    expect(hcCommands.some((c) => c.startsWith("computer hc "))).toBe(false);

    // Safe read-only commands remain discoverable and marked allowed_in_read_only: true.
    const computerDomain = await callTool("discover_capabilities", {
      domain: "computer",
      limit: 25,
    });
    expect(
      (computerDomain.parsed.hits as Array<{ command: string }>).map(
        (h) => h.command,
      ),
    ).toEqual(["computer permissions status"]);

    const allowedDesc = await callTool("describe_capability", {
      command: "computer permissions status",
    });
    expect(allowedDesc.isError).toBe(false);
    expect(allowedDesc.parsed.read_only).toBe(true);
    expect(allowedDesc.parsed.allowed_in_read_only).toBe(true);

    const blockedDesc = await callTool("describe_capability", {
      command: "computer hc file-read",
    });
    expect(blockedDesc.isError).toBe(false);
    expect(blockedDesc.parsed.allowed_in_read_only).toBe(false);

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("enforces exhaustive structural --read-only invariants across every registered command", () => {
    const blockedToolNames = new Set(
      commandDefinitions
        .filter((def) => !isMcpReadOnlyCommandAllowed(def))
        .map((def) => def.toolName),
    );
    const forbiddenCardToolNames = new Set(
      CARD_EMITTING_COMMANDS.map((entry) => entry.toolName),
    );

    for (const def of commandDefinitions) {
      const name = def.command.join(" ");
      const allowed = isMcpReadOnlyCommandAllowed(def);

      // 1. Card-emitting commands must never be marked readOnly: true.
      if (forbiddenCardToolNames.has(def.toolName)) {
        expect(def.readOnly, `${name} must not be readOnly`).toBe(false);
        expect(allowed, `${name} must be blocked in --read-only`).toBe(false);
      }

      // 2. All computer hc / herdr_core_* commands must fail closed in --read-only.
      if (
        (def.command[0] === "computer" && def.command[1] === "hc") ||
        def.toolName.startsWith("herdr_core_")
      ) {
        expect(allowed, `${name} must be blocked in --read-only`).toBe(false);
        expect(classifyMcpReadOnlyCommandBlock(def), name).toBe(
          "host_inspection",
        );
      }

      // 3. Any command with a non-docs/ls fileRoute must fail closed in --read-only.
      if (def.fileRoute !== undefined && def.fileRoute !== "docs/ls") {
        expect(allowed, `${name} fileRoute must be blocked`).toBe(false);
      }

      // 4. Any command accepting output file path flags must fail closed in --read-only.
      const hasOutputFlag = Object.keys(def.options).some((flag) => {
        const lower = flag.toLowerCase();
        return (
          lower === "-o" ||
          lower === "--output" ||
          lower === "--output-file" ||
          lower.endsWith("-output")
        );
      });
      if (hasOutputFlag) {
        expect(allowed, `${name} accepts output path flag`).toBe(false);
      }

      // 5. No allowed command may have readOnly=false, non-A tier, non-allow approval,
      //    recursive mcp domain, unbounded streaming, or share a toolName with a blocked command.
      if (allowed) {
        expect(def.readOnly, name).toBe(true);
        expect(resolveCommandApproval(def), name).toBe("allow");
        expect(resolveCommandTier(def), name).toBe("A");
        expect(def.command[0], name).not.toBe("mcp");
        expect(Boolean(def.streaming) && name !== "events tail", name).toBe(
          false,
        );
        expect(
          blockedToolNames.has(def.toolName),
          `${name} shares blocked toolName ${def.toolName}`,
        ).toBe(false);
      }
    }
  });

  it("positive controls: safe read-only queries succeed under --read-only, and hardened commands still succeed when readOnly=false", async () => {
    // Part A: Safe read-only commands succeed under createMcpServer({ readOnly: true }).
    const readOnlyFixture = createServerFixture(
      async (url) => {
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
        if (urlText.endsWith("/api/agent/v1/computer/permissions/status")) {
          return Response.json({
            computer_id: "comp_1",
            permissions: {
              platform: "linux",
              host: "standalone",
              subjects: [],
            },
          });
        }
        if (urlText.endsWith("/api/agent/v1/web/backends/query")) {
          return Response.json({
            default_open: "direct",
            backends: [],
          });
        }
        if (urlText.endsWith("/api/agent/v1/apps/connections")) {
          return Response.json({ connections: [] });
        }
        if (urlText.endsWith("/api/agent/v1/rooms/get")) {
          return Response.json({
            id: "room_one",
            tenant_id: "tenant_1",
            name: "General",
            kind: "room",
            archived: false,
            created_at: "2026-10-01T00:00:00Z",
            updated_at: "2026-12-27T00:00:00Z",
          });
        }
        if (urlText.includes("/api/agent/v1/files")) {
          return Response.json({ files: [] });
        }
        throw new Error(`Unexpected read-only URL: ${urlText}`);
      },
      { readOnly: true, transport: "mcp_stdio" },
    );

    for (const safeCall of [
      { command: "whoami", args: { capabilities: true } },
      { command: "computer permissions status", args: [] },
      { command: "web list", args: [] },
      { command: "apps list", args: [] },
      { command: "room get", args: ["room_one"] },
      { command: "docs list", args: [] },
      { command: "doctor", args: ["--offline"] },
      { command: "capabilities search", args: ["pulse goals"] },
    ]) {
      const res = await readOnlyFixture.callTool("invoke_capability", safeCall);
      expect(res.isError, safeCall.command).toBe(false);
      expect(res.receipt, safeCall.command).toMatchObject({
        receipt_version: "v1",
        transport: "mcp_stdio",
        command: safeCall.command,
        tier: "A",
        read_only_enforced: true,
        outcome: "succeeded",
        exit_code: 0,
      });
    }

    // Part B: All 5 card-emitting commands and computer hc file-read still succeed when readOnly=false.
    const calledUrls: string[] = [];
    const readWriteFixture = createServerFixture(
      async (url) => {
        const urlText = requestUrlText(url);
        calledUrls.push(urlText);
        if (urlText.endsWith("/api/agent/v1/computer/herdr-core/call")) {
          return Response.json({
            computer_id: "comp_1",
            tool_name: "file_read",
            result: { content: "hello world\n" },
          });
        }
        const match = CARD_EMITTING_COMMANDS.find(
          (entry) => entry.expectedEndpoint === urlText,
        );
        if (match) {
          return Response.json(match.mockResponse);
        }
        throw new Error(`Unexpected read-write URL: ${urlText}`);
      },
      { readOnly: false, transport: "mcp_stdio" },
    );

    const hcRes = await readWriteFixture.callTool("invoke_capability", {
      command: "computer hc file-read",
      args: ["/tmp/demo.txt"],
    });
    expect(hcRes.isError).toBe(false);
    expect(hcRes.receipt).toMatchObject({
      command: "computer hc file-read",
      tier: "A",
      read_only_enforced: false,
      outcome: "succeeded",
      exit_code: 0,
    });

    for (const entry of CARD_EMITTING_COMMANDS) {
      const res = await readWriteFixture.callTool("invoke_capability", {
        command: entry.command,
        args: [...entry.argv],
      });
      expect(res.isError, entry.command).toBe(false);
      expect(res.receipt, entry.command).toMatchObject({
        command: entry.command,
        tier: "B",
        read_only_enforced: false,
        outcome: "succeeded",
        exit_code: 0,
      });
    }

    expect(calledUrls).toEqual([
      "https://teamhub.test/api/agent/v1/computer/herdr-core/call",
      ...CARD_EMITTING_COMMANDS.map((entry) => entry.expectedEndpoint),
    ]);
  });

  it("blocks meetings memo set --file /etc/passwd --dry-run and all Meeting Workspace writes under --read-only while allowing Tier A reads", async () => {
    const readOnlyFixture = createServerFixture(
      async (url) => {
        const urlText = requestUrlText(url);
        if (urlText.includes("/api/agent/v1/meetings/memo?")) {
          return Response.json({
            capture_id: "cap_1",
            memo_markdown: "Notes",
            version: 1,
            state_version: "mmemo1:1:1798520400000000000",
          });
        }
        if (urlText.includes("/api/agent/v1/meetings/transcript?")) {
          return Response.json({
            capture_id: "cap_1",
            revision_version: 0,
            base_offset_ms: 0,
            has_edits: false,
            state_version: "mtrans1:0:0",
            segments: [],
            speakers: [],
            rendered_markdown: "",
          });
        }
        throw new Error(`Unexpected --read-only network call: ${urlText}`);
      },
      { readOnly: true, transport: "mcp_stdio" },
    );

    // Local file read via --file on meetings memo set MUST be denied locally even with --dry-run.
    const memoFileDryRun = await readOnlyFixture.callTool("invoke_capability", {
      command: "meetings memo set",
      args: ["cap_1", "--file", "/etc/passwd", "--dry-run"],
    });
    expectDeniedReadOnlyReceipt(memoFileDryRun, {
      command: "meetings memo set",
      tier: "B",
      transport: "mcp_stdio",
    });

    // All remaining Meeting Workspace writes fail closed locally with zero network calls.
    for (const denied of [
      {
        command: "meetings transcript edit",
        tier: "B" as const,
        args: ["cap_1", "--operation", "reset_to_original", "--dry-run"],
      },
      {
        command: "meetings speakers set",
        tier: "B" as const,
        args: ["cap_1", "speaker_0", "--display-name", "Alice", "--dry-run"],
      },
      {
        command: "meetings speakers delete",
        tier: "B" as const,
        args: ["cap_1", "speaker_0", "--dry-run"],
      },
      {
        command: "meetings hide",
        tier: "C" as const,
        args: ["cap_1", "--dry-run"],
      },
    ]) {
      const res = await readOnlyFixture.callTool("invoke_capability", {
        command: denied.command,
        args: denied.args,
      });
      expectDeniedReadOnlyReceipt(res, {
        command: denied.command,
        tier: denied.tier,
        transport: "mcp_stdio",
      });
    }
    expect(readOnlyFixture.fetcher).not.toHaveBeenCalled();

    // Tier A reads remain permitted under --read-only.
    for (const allowed of ["meetings memo get", "meetings transcript get"]) {
      const res = await readOnlyFixture.callTool("invoke_capability", {
        command: allowed,
        args: ["cap_1"],
      });
      expect(res.isError, allowed).toBe(false);
      expect(res.receipt, allowed).toMatchObject({
        command: allowed,
        tier: "A",
        read_only_enforced: true,
        outcome: "succeeded",
        exit_code: 0,
      });
    }
  });

  it("blocks all 7 Meeting Workspace Slice 2 writes under --read-only (including --dry-run) while allowing Tier A preferences get and templates list", async () => {
    const readOnlyFixture = createServerFixture(
      async (url) => {
        const urlText = requestUrlText(url);
        if (urlText.endsWith("/api/agent/v1/meetings/preferences")) {
          return Response.json({
            auto_summarize_meetings: true,
            default_template_id: "auto",
            default_length_mode: "standard",
            auto_format_preference: { instructions: "", variables: [] },
            allowed_template_variables: ["meeting_title"],
            state_version: "mpref1:0123456789abcdef",
          });
        }
        if (urlText.endsWith("/api/agent/v1/meetings/templates")) {
          return Response.json({
            items: [],
            series_defaults: [],
            allowed_template_variables: ["meeting_title"],
            state_version: "mtpls1:0123456789abcdef",
          });
        }
        throw new Error(`Unexpected --read-only network call: ${urlText}`);
      },
      { readOnly: true, transport: "mcp_stdio" },
    );

    for (const denied of [
      {
        command: "meetings preferences set",
        tier: "B" as const,
        args: ["--no-auto-summarize", "--dry-run"],
      },
      {
        command: "meetings templates create",
        tier: "B" as const,
        args: ["--slug", "test", "--name-en", "Test", "--dry-run"],
      },
      {
        command: "meetings templates update",
        tier: "B" as const,
        args: ["mstpl_1", "--name-en", "Updated", "--dry-run"],
      },
      {
        command: "meetings templates delete",
        tier: "C" as const,
        args: ["mstpl_1", "--dry-run"],
      },
      {
        command: "meetings templates favorite",
        tier: "B" as const,
        args: ["one_on_one", "--favorite", "--dry-run"],
      },
      {
        command: "meetings series-defaults set",
        tier: "B" as const,
        args: ["cal_1", "--template", "auto", "--dry-run"],
      },
      {
        command: "meetings series-defaults delete",
        tier: "B" as const,
        args: ["cal_1", "--dry-run"],
      },
    ]) {
      const res = await readOnlyFixture.callTool("invoke_capability", {
        command: denied.command,
        args: denied.args,
      });
      expectDeniedReadOnlyReceipt(res, {
        command: denied.command,
        tier: denied.tier,
        transport: "mcp_stdio",
      });
    }
    expect(readOnlyFixture.fetcher).not.toHaveBeenCalled();

    for (const allowed of [
      "meetings preferences get",
      "meetings templates list",
    ]) {
      const res = await readOnlyFixture.callTool("invoke_capability", {
        command: allowed,
        args: [],
      });
      expect(res.isError, allowed).toBe(false);
      expect(res.receipt, allowed).toMatchObject({
        command: allowed,
        tier: "A",
        read_only_enforced: true,
        outcome: "succeeded",
        exit_code: 0,
      });
    }
  });
});
