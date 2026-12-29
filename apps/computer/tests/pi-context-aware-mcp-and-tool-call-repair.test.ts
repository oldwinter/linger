import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

interface LoadedServerEntry {
  name: string;
  config: {
    type: string;
    url: string;
    exposure: "direct" | "deferred";
    description?: string;
    timeout: number;
  };
}

interface RawToolCallBlock {
  kind: string;
  start: number;
  end: number;
  raw: string;
}

interface RawToolCallScan {
  blocks: RawToolCallBlock[];
  malformed: boolean;
  exceededBounds: boolean;
}

interface RepairedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

interface RepairedMessageResult {
  message: {
    role: string;
    stopReason: string;
    content: Array<Record<string, unknown>>;
  };
  repairedCount: number;
}

interface ManagedMcpHandle {
  sync: (opts?: Record<string, unknown>) => Promise<unknown>;
  needsSyncForTurn: (opts?: Record<string, unknown>) => boolean;
}

interface PiMcpModule {
  default: (pi: Record<string, unknown>) => Promise<void>;
  DEFERRED_COMPUTER_SERVER_DESCRIPTION: string;
  DEFER_COMPUTER_MCP_MAX_CONTEXT_WINDOW: number;
  MCP_SYNC_COMMAND: string;
  RAW_TOOL_CALL_MAX_BLOCK_CHARS: number;
  RAW_TOOL_CALL_MAX_CALLS: number;
  RAW_TOOL_CALL_MAX_JSON_DEPTH: number;
  RAW_TOOL_CALL_MAX_SCAN_CHARS: number;
  extractRawToolCallBlocks: (
    text: string,
    opts?: Record<string, unknown>,
  ) => RawToolCallScan;
  hasStructuredUiContext: (opts?: Record<string, unknown>) => boolean;
  isLocalModelForContextAwareMcp: (model: unknown) => boolean;
  isLocalModelForRawToolCallRepair: (model: unknown) => boolean;
  isOMLXModel: (model: unknown) => boolean;
  loadManagedMcpConfig: (
    configPath: string,
    opts?: Record<string, unknown>,
  ) => { servers: LoadedServerEntry[] };
  managedServerExposure: (
    name: string,
    opts?: Record<string, unknown>,
  ) => "direct" | "deferred";
  mountManagedMcp: (
    pi: Record<string, unknown>,
    configPath: string,
    mountExtension?: (pi: Record<string, unknown>) => Promise<void>,
    opts?: { onAdoptedSync?: () => void },
  ) => Promise<ManagedMcpHandle>;
  registerLocalRawToolCallRepair: (pi: Record<string, unknown>) => boolean;
  repairRawToolCallJson: (
    raw: string,
    opts?: Record<string, unknown>,
  ) => RepairedToolCall[] | null;
  repairRawToolCallsFromMessage: (
    message: unknown,
    pi: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => RepairedMessageResult | undefined;
  resolveDeferComputerMcp: (opts?: Record<string, unknown>) => boolean;
}

function isPiMcpModule(mod: unknown): mod is PiMcpModule {
  return (
    typeof mod === "object" &&
    mod !== null &&
    "default" in mod &&
    typeof mod.default === "function" &&
    "extractRawToolCallBlocks" in mod &&
    typeof mod.extractRawToolCallBlocks === "function" &&
    "repairRawToolCallsFromMessage" in mod &&
    typeof mod.repairRawToolCallsFromMessage === "function"
  );
}

let piMcp: PiMcpModule;

beforeAll(async () => {
  const entry = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  const loaded: unknown = await import(entry);
  if (!isPiMcpModule(loaded)) {
    throw new Error("tools/pi-mcp.mjs missing expected exports");
  }
  piMcp = loaded;
});

interface FakeToolDef {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

interface FakePiHarness {
  pi: Record<string, unknown>;
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>;
  commands: Map<
    string,
    { handler: (args: unknown, ctx: unknown) => Promise<void> }
  >;
  servers: Map<string, Record<string, unknown>>;
  getActiveTools: () => string[];
  setActiveTools: (next: string[]) => void;
  emit: (eventName: string, event: unknown, ctx: unknown) => Promise<unknown[]>;
  getMcpPromptSection: () => string;
}

const tempDirs: string[] = [];

function createTempMcpConfig(mcpServers: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-p18-mcp-"));
  tempDirs.push(dir);
  const configPath = path.join(dir, "mcp.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(configPath, 0o600);
  }
  return configPath;
}

// Realistic static OpenAI tool declarations matching localtools/ui_runtime.go
// compact (micro_prefix=true) and full (micro_prefix=false) computer tools.
function buildComputerToolSchemas(compact: boolean): FakeToolDef[] {
  const uiExecDesc = compact
    ? [
        "Run async JS against desktop GUI and browser. API: ui.page(url?), ui.humanPage(url?), ui.app(name), ui.window(id?), ui.computer.listWindows()/focusWindow(id)/screenshot(), ui.wait(ms), ui.help(topic?).",
        "Prefer ui.humanPage for sites needing owner cookies/login; prefer ui.page for fresh pages.",
        "Assign each awaited action back to v; stop on completion or ambiguity and return what you read.",
        "Avoid redundant screenshots when v.text already answers the question; do not loop forever.",
        "One-step tasks need no loop. Call ui.help() if you need detailed API signatures or selector syntax.",
      ].join(" ")
    : [
        "Run async JavaScript against desktop GUI applications and browsers via the local computer runtime.",
        "Primary handles: ui.page(url?) opens or reuses a managed headless/Playwright browser page; ui.humanPage(url?) attaches to the owner's real Chrome session for authenticated sites; ui.app(name) and ui.window(id?) drive native desktop applications; ui.computer provides listWindows(), focusWindow(id), screenshot(), and desktop inspection; ui.wait(ms) pauses; ui.help(topic?) prints API documentation.",
        "Workflow rules: inspect v.text and v.elements after each step; put repeated navigation or multi-step form fills in a bounded for loop; assign each awaited action back to v; stop immediately on completion, verification failure, login wall, CAPTCHA, or ambiguity; return the final view or extracted structured result.",
        "Security & efficiency: every nested interaction is reviewed according to operation policy; avoid repeated identical actions that do not change state; never fabricate unseen fields; prefer deterministic element refs over blind coordinates; avoid unnecessary full-screen screenshots when structured accessibility text already suffices; call ui.help('browser') or ui.help('desktop') when unsure of helper methods.",
      ].join(" ");
  return [
    {
      name: "mcp__computer__ui_exec",
      description: uiExecDesc,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["code"],
        properties: {
          code: {
            type: "string",
            minLength: 1,
            maxLength: 65536,
            description:
              "Async JavaScript body. Put repeated decisions in a for loop: inspect v.text, stop on completion or ambiguity, derive values from that view, then assign each awaited action back to v. Return what you read, e.g. return v (or extracted data). Do not yield between known stages. Single-step tasks need no loop.",
          },
          summary: {
            type: "string",
            description:
              "Optional brief plain-text progress note in the user's language (one short sentence, <= 80 chars, no URLs or @mentions) describing what this step is doing, shown above throttled progress screenshots in chat.",
          },
          timeout_ms: {
            type: "integer",
            minimum: 5000,
            maximum: 540000,
          },
        },
      },
    },
    {
      name: "mcp__computer__ui_reset",
      description:
        "Discard this Operation's persistent JavaScript state and image handles. Call it only after an image-budget note or when state holds values you no longer trust; it is not a finish step, so when the task is done answer the user without it. Does not close user apps, clear unknown action records, or replay actions. Re-read target state after resetting.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
  ];
}

function buildBaseBuiltInSchemas(): FakeToolDef[] {
  return [
    {
      name: "read",
      description: "Read a file from disk.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string" } },
      },
    },
    {
      name: "bash",
      description: "Run a shell command.",
      parameters: {
        type: "object",
        required: ["command"],
        properties: { command: { type: "string" } },
      },
    },
    {
      name: "tool_search",
      description: "Search and load deferred MCP tools on demand.",
      parameters: {
        type: "object",
        required: ["query"],
        properties: { query: { type: "string" } },
      },
    },
  ];
}

function createFakePiHarness(compactComputerTools = true): FakePiHarness {
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: unknown) => unknown>
  >();
  const commands = new Map<
    string,
    { handler: (args: unknown, ctx: unknown) => Promise<void> }
  >();
  const servers = new Map<string, Record<string, unknown>>();
  const registeredTools = new Map<string, FakeToolDef>();
  for (const tool of buildBaseBuiltInSchemas()) {
    registeredTools.set(tool.name, tool);
  }
  const computerTools = buildComputerToolSchemas(compactComputerTools);
  let activeTools = ["read", "bash"];
  let renderedMcpSection = "";

  const emit = async (
    eventName: string,
    event: unknown,
    ctx: unknown,
  ): Promise<unknown[]> => {
    const list = handlers.get(eventName) ?? [];
    const results: unknown[] = [];
    for (const fn of list) {
      results.push(await fn(event, ctx));
    }
    return results;
  };

  const pi: Record<string, unknown> = {
    on(eventName: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(eventName) ?? [];
      list.push(handler);
      handlers.set(eventName, list);
    },
    registerTool(tool: FakeToolDef) {
      registeredTools.set(tool.name, tool);
      if (!activeTools.includes(tool.name)) {
        activeTools = [...activeTools, tool.name];
      }
    },
    registerCommand(
      name: string,
      spec: { handler: (args: unknown, ctx: unknown) => Promise<void> },
    ) {
      commands.set(name, spec);
    },
    getAllTools() {
      return [...registeredTools.values()];
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
    getMcpServers() {
      return [...servers.entries()].map(([name, config]) => ({
        name,
        config,
      }));
    },
    registerMcpServer(name: string, config: Record<string, unknown>) {
      servers.set(name, config);
      void emit(
        "mcp_servers_change",
        { added: [name] },
        { ui: { notify: () => {} } },
      );
    },
    unregisterMcpServer(name: string) {
      servers.delete(name);
      void emit(
        "mcp_servers_change",
        { removed: [name] },
        { ui: { notify: () => {} } },
      );
    },
  };

  // Fake createMcpExtension behavior mirroring Pi's MCP extension:
  // registers direct computer tools on connect and renders mcp_servers during
  // before_agent_start.
  const fakeMcpExtension = async (mcpPi: Record<string, unknown>) => {
    const syncToolsFromServers = () => {
      const computer = servers.get("computer");
      if (computer && computer.exposure === "direct") {
        for (const tool of computerTools) {
          (mcpPi.registerTool as (t: FakeToolDef) => void)(tool);
        }
      } else {
        for (const tool of computerTools) {
          registeredTools.delete(tool.name);
        }
      }
    };
    (mcpPi.on as (e: string, h: () => Promise<void>) => void)(
      "mcp_servers_change",
      async () => {
        syncToolsFromServers();
      },
    );
    (mcpPi.on as (e: string, h: () => void) => void)(
      "before_agent_start",
      () => {
        const lines: string[] = [];
        for (const [name, cfg] of servers.entries()) {
          if (cfg.exposure === "deferred") {
            const desc =
              typeof cfg.description === "string" ? cfg.description : "";
            lines.push(`- ${name} (tool_search): ${desc}`);
          } else {
            lines.push(`- ${name} (direct)`);
          }
        }
        renderedMcpSection = lines.join("\n");
      },
    );
  };

  return {
    pi: { ...pi, fakeMcpExtension },
    handlers,
    commands,
    servers,
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => {
      activeTools = [...next];
    },
    emit,
    getMcpPromptSection: () => renderedMcpSection,
  };
}

afterEach(() => {
  delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
  delete process.env.LINGER_PI_MANAGED_MCP_CONFIG;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Gap A: context-aware computer MCP exposure", () => {
  const localQwen32k = {
    provider: "localmodels-lib-qwen3-8b",
    id: "qwen3-8b",
    contextWindow: 32768,
  };
  const localOmlx64k = {
    provider: "omlx",
    id: "omlx/qwen3.5-9b",
    contextWindow: 65536,
  };
  const localLarge128k = {
    provider: "localmodels-lib-qwen3-32b",
    id: "qwen3-32b",
    contextWindow: 131072,
  };
  const cloudClaude = {
    provider: "anthropic",
    id: "claude-sonnet-4-5",
    contextWindow: 32768,
  };
  const cloudOpenAi = {
    provider: "openai",
    id: "gpt-5",
    contextWindow: 32768,
  };
  const byokOmlxAlias = {
    provider: "localmodels-byok",
    id: "omlx/custom-qwen",
    contextWindow: 32768,
  };
  const extGateway = {
    provider: "extgw-magpie",
    id: "qwen3-8b",
    contextWindow: 32768,
  };

  it("classifies local managed/oMLX models while strictly excluding cloud, BYOK, and gateways", () => {
    expect(piMcp.isLocalModelForContextAwareMcp(localQwen32k)).toBe(true);
    expect(piMcp.isLocalModelForContextAwareMcp(localOmlx64k)).toBe(true);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "localmodels",
        id: "llama3-8b",
      }),
    ).toBe(true);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "localmodels-library",
        id: "qwen3-14b",
      }),
    ).toBe(true);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "ollama",
        id: "qwen3:8b",
      }),
    ).toBe(true);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "llama.cpp",
        id: "qwen3-8b",
      }),
    ).toBe(true);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "lmstudio",
        id: "qwen3-8b",
      }),
    ).toBe(true);

    // Authoritative provider check first: cloud / unknown / BYOK / gateway
    // providers must return false regardless of mlx-community/* or engine hints.
    expect(piMcp.isLocalModelForContextAwareMcp(cloudClaude)).toBe(false);
    expect(piMcp.isLocalModelForContextAwareMcp(cloudOpenAi)).toBe(false);
    expect(piMcp.isLocalModelForContextAwareMcp(byokOmlxAlias)).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "openrouter",
        id: "mlx-community/test",
        contextWindow: 32768,
        engine: "llama.cpp",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "omlx-cloud-proxy",
        id: "qwen3-8b",
        contextWindow: 32768,
        engine: "omlx",
      }),
    ).toBe(false);
    expect(
      piMcp.isOMLXModel({
        provider: "openrouter",
        id: "mlx-community/test",
        contextWindow: 32768,
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "amazon-bedrock",
        id: "demo",
        engine: "llama.cpp",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "google-vertex",
        id: "gemini-2.5-pro",
        engine: "llama.cpp",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "xai",
        id: "grok-4",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "deepseek",
        id: "deepseek-r1",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "localmodels-byok-custom",
        id: "qwen3",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "localmodels-library",
        id: "localmodels-byok/qwen3-8b",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "localmodels-library/localmodels-byok",
        id: "qwen3-8b",
      }),
    ).toBe(false);
    expect(piMcp.isLocalModelForContextAwareMcp(extGateway)).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "extgw-custom",
        id: "omlx/qwen3-8b",
      }),
    ).toBe(false);
    expect(
      piMcp.isLocalModelForContextAwareMcp({
        provider: "custom-cloud",
        id: "mlx-community/test",
      }),
    ).toBe(false);
    expect(piMcp.isLocalModelForContextAwareMcp(undefined)).toBe(false);
  });

  it("detects structured UI context without matching natural-language wording", () => {
    expect(
      piMcp.hasStructuredUiContext({ prompt: "Refactor src/math.ts" }),
    ).toBe(false);
    expect(
      piMcp.hasStructuredUiContext({
        prompt: "\u8bf7\u5e2e\u6211\u603b\u7ed3\u8fd9\u6bb5\u4ee3\u7801",
      }),
    ).toBe(false);
    expect(piMcp.hasStructuredUiContext({ uiModeActive: true })).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        images: [{ type: "image", data: "abc" }],
      }),
    ).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        prompt: "Inspect https://example.com/status",
      }),
    ).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        prompt: "Check file:///tmp/report.html",
      }),
    ).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        prompt: "Run mcp__computer__ui_exec to verify layout",
      }),
    ).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        messages: [
          {
            type: "message",
            message: {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  name: "mcp__computer__ui_exec",
                  arguments: { code: "return ui.computer.listWindows()" },
                },
              ],
            },
          },
        ],
      }),
    ).toBe(true);
    expect(
      piMcp.hasStructuredUiContext({
        messages: [
          {
            role: "toolResult",
            toolName: "read",
            details: { lingerUiObsMeta: { generation: 1 } },
          },
        ],
      }),
    ).toBe(true);
  });

  it("defers computer on non-UI constrained local turns while preserving direct exposure for UI, large windows, cloud, BYOK, and explicit grants", () => {
    expect(piMcp.DEFER_COMPUTER_MCP_MAX_CONTEXT_WINDOW).toBe(65536);
    expect(
      piMcp.resolveDeferComputerMcp({ model: localQwen32k, uiActive: false }),
    ).toBe(true);
    expect(
      piMcp.resolveDeferComputerMcp({ model: localOmlx64k, uiActive: false }),
    ).toBe(true);
    expect(
      piMcp.resolveDeferComputerMcp({ model: localQwen32k, uiActive: true }),
    ).toBe(false);
    expect(
      piMcp.resolveDeferComputerMcp({ model: localLarge128k, uiActive: false }),
    ).toBe(false);
    expect(
      piMcp.resolveDeferComputerMcp({ model: cloudClaude, uiActive: false }),
    ).toBe(false);
    expect(
      piMcp.resolveDeferComputerMcp({ model: byokOmlxAlias, uiActive: false }),
    ).toBe(false);
    expect(
      piMcp.resolveDeferComputerMcp({ model: extGateway, uiActive: false }),
    ).toBe(false);
    expect(
      piMcp.resolveDeferComputerMcp({
        model: localQwen32k,
        exposure: "direct",
        uiActive: false,
      }),
    ).toBe(false);
    // Explicit deferred without uiActive stays deferred; uiActive: true promotes computer to direct.
    expect(
      piMcp.resolveDeferComputerMcp({
        model: cloudClaude,
        exposure: "deferred",
        uiActive: false,
      }),
    ).toBe(true);
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "deferred",
      }),
    ).toBe("deferred");
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "deferred",
        uiActive: true,
      }),
    ).toBe("direct");
    // Context-aware auto deferral promotes cleanly on uiActive, cloud, and >64K models.
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "auto",
        contextAware: true,
      }),
    ).toBe("deferred");
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "auto",
        contextAware: true,
        model: localQwen32k,
        uiActive: false,
      }),
    ).toBe("deferred");
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "auto",
        contextAware: true,
        model: localQwen32k,
        uiActive: true,
      }),
    ).toBe("direct");
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "auto",
        contextAware: true,
        model: cloudClaude,
        uiActive: false,
      }),
    ).toBe("direct");
    expect(
      piMcp.managedServerExposure("computer", {
        exposure: "auto",
        contextAware: true,
        model: localLarge128k,
        uiActive: false,
      }),
    ).toBe("direct");

    // Global kill switch disables automatic computer deferral.
    process.env.LINGER_PI_DEFER_EXTERNAL_MCP = "0";
    expect(
      piMcp.resolveDeferComputerMcp({ model: localQwen32k, uiActive: false }),
    ).toBe(false);
    delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;

    // Backwards-compatible default when model is omitted remains "direct".
    expect(
      piMcp.managedServerExposure("computer", { contextWindow: 32768 }),
    ).toBe("direct");
    expect(
      piMcp.managedServerExposure("computer", {
        model: localQwen32k,
        uiActive: false,
      }),
    ).toBe("deferred");

    const cfgPath = createTempMcpConfig({
      computer: {
        type: "http",
        url: "http://127.0.0.1:41234/mcp/computer",
        tool_timeout_sec: 600,
      },
      github: {
        type: "http",
        url: "http://127.0.0.1:41234/mcp/github",
      },
    });
    const localNonUi = piMcp.loadManagedMcpConfig(cfgPath, {
      model: localQwen32k,
      uiActive: false,
    });
    const localByName = Object.fromEntries(
      localNonUi.servers.map((s) => [s.name, s.config]),
    );
    expect(localByName.computer?.exposure).toBe("deferred");
    expect(localByName.computer?.description).toBe(
      piMcp.DEFERRED_COMPUTER_SERVER_DESCRIPTION,
    );
    expect(localByName.github?.exposure).toBe("deferred");

    const localUiActive = piMcp.loadManagedMcpConfig(cfgPath, {
      model: localQwen32k,
      uiActive: true,
    });
    const uiByName = Object.fromEntries(
      localUiActive.servers.map((s) => [s.name, s.config]),
    );
    expect(uiByName.computer?.exposure).toBe("direct");

    const cloudNonUi = piMcp.loadManagedMcpConfig(cfgPath, {
      model: cloudClaude,
      uiActive: false,
    });
    const cloudByName = Object.fromEntries(
      cloudNonUi.servers.map((s) => [s.name, s.config]),
    );
    expect(cloudByName.computer?.exposure).toBe("direct");
  });

  it("cuts static computer schema overhead by >= 350 tokens (compact) and >= 600 tokens (full) on non-UI local turns and switches cleanly on UI turns", async () => {
    const cfgPath = createTempMcpConfig({
      computer: {
        type: "http",
        url: "http://127.0.0.1:41235/mcp/computer",
        tool_timeout_sec: 600,
      },
    });

    for (const [label, compact, minSavedTokens] of [
      ["compact", true, 350],
      ["full", false, 600],
    ] as const) {
      const harness = createFakePiHarness(compact);
      const fakeMcpExtension = harness.pi.fakeMcpExtension as (
        pi: Record<string, unknown>,
      ) => Promise<void>;
      let uiModeActive = false;
      let handle: ManagedMcpHandle | null = null;

      // Mirror managedExtension pre-MCP before_agent_start registration order.
      (
        harness.pi.on as (
          e: string,
          h: (ev: unknown, ctx: unknown) => unknown,
        ) => void
      )("before_agent_start", async (event, ctx) => {
        if (!handle) return;
        const ev = event as { prompt?: string; images?: unknown[] };
        const c = ctx as {
          model?: { provider?: string; id?: string; contextWindow?: number };
          sessionManager?: { getBranch?: () => unknown[] };
        };
        const uiActive = piMcp.hasStructuredUiContext({
          prompt: ev?.prompt,
          images: ev?.images,
          messages: c?.sessionManager?.getBranch?.(),
          uiModeActive,
        });
        if (
          handle.needsSyncForTurn({
            model: c?.model,
            contextWindow: c?.model?.contextWindow,
            uiActive,
          })
        ) {
          await handle.sync({
            model: c?.model,
            contextWindow: c?.model?.contextWindow,
            uiActive,
          });
        }
      });

      handle = await piMcp.mountManagedMcp(
        harness.pi,
        cfgPath,
        fakeMcpExtension,
        {
          onAdoptedSync: () => {
            uiModeActive = false;
          },
        },
      );

      const activeSchemaChars = () => {
        const all = new Map(
          (harness.pi.getAllTools as () => FakeToolDef[])().map((t) => [
            t.name,
            t,
          ]),
        );
        const active = harness
          .getActiveTools()
          .map((n) => all.get(n))
          .filter(Boolean);
        return JSON.stringify(active).length;
      };

      // Turn 0a: cloud model keeps computer direct.
      await harness.emit(
        "before_agent_start",
        { prompt: "Summarize main.go" },
        { model: cloudClaude },
      );
      expect(harness.servers.get("computer")?.exposure).toBe("direct");
      expect(harness.getActiveTools()).toContain("mcp__computer__ui_exec");
      expect(harness.getActiveTools()).toContain("mcp__computer__ui_reset");
      const directChars = activeSchemaChars();

      // Turn 0b: constrained local 32K model on non-UI coding prompt defers computer
      // BEFORE createMcpExtension renders mcp_servers.
      await harness.emit(
        "before_agent_start",
        { prompt: "Write a unit test for sort.go" },
        { model: localQwen32k },
      );
      expect(harness.servers.get("computer")?.exposure).toBe("deferred");
      expect(harness.getActiveTools()).not.toContain("mcp__computer__ui_exec");
      expect(harness.getActiveTools()).not.toContain("mcp__computer__ui_reset");
      expect(harness.getActiveTools()).toContain("tool_search");
      expect(harness.getMcpPromptSection()).toContain(
        "computer (tool_search):",
      );
      const deferredChars = activeSchemaChars();

      // Measure net static schema token savings (~4 chars/token for English JSON).
      const computerOnlyChars = JSON.stringify(
        buildComputerToolSchemas(compact),
      ).length;
      const netSavedChars = directChars - deferredChars;
      const estimatedGrossSavedTokens = Math.floor(computerOnlyChars / 4);
      const estimatedNetSavedTokens = Math.floor(netSavedChars / 4);
      expect(
        estimatedGrossSavedTokens,
        `${label}: gross computer schema tokens saved`,
      ).toBeGreaterThanOrEqual(minSavedTokens);
      expect(
        estimatedNetSavedTokens,
        `${label}: net active tool schema tokens saved (after adding tool_search)`,
      ).toBeGreaterThanOrEqual(minSavedTokens - 50);

      // Turn 1: UI-active local turn (URL or prior computer history) promotes computer back to direct.
      await harness.emit(
        "before_agent_start",
        { prompt: "Verify https://example.com" },
        { model: localQwen32k },
      );
      expect(harness.servers.get("computer")?.exposure).toBe("direct");
      expect(harness.getActiveTools()).toContain("mcp__computer__ui_exec");
      expect(harness.getActiveTools()).toContain("mcp__computer__ui_reset");
      expect(harness.getMcpPromptSection()).toContain("- computer (direct)");

      // Resident adoption resets uiModeActive so next non-UI Run returns to deferred.
      uiModeActive = true;
      const syncCmd = harness.commands.get(piMcp.MCP_SYNC_COMMAND);
      expect(syncCmd).toBeDefined();
      await syncCmd!.handler("", {
        model: localQwen32k,
        ui: { input: async () => "" },
      });
      expect(uiModeActive).toBe(false);
      expect(harness.servers.get("computer")?.exposure).toBe("deferred");
    }
  });

  it("never prunes explicit exposure: direct grants on computer even for non-UI local turns", async () => {
    const cfgPath = createTempMcpConfig({
      computer: {
        type: "http",
        url: "http://127.0.0.1:41236/mcp/computer",
        exposure: "direct",
      },
    });
    const loaded = piMcp.loadManagedMcpConfig(cfgPath, {
      model: localQwen32k,
      uiActive: false,
    });
    expect(loaded.servers[0]?.config.exposure).toBe("direct");
  });

  it("promotes Go-serialized context-aware auto-deferred computer to direct on follow-up 32K UI-active turns", async () => {
    // Matches the exact mcp.json shape emitted by Go localtools/ui_runtime.go + mcpproxy/local.go.
    const cfgPath = createTempMcpConfig({
      computer: {
        type: "http",
        url: "http://127.0.0.1:41237/mcp/computer",
        tool_timeout_sec: 600,
        exposure: "auto",
        contextAware: true,
        description: piMcp.DEFERRED_COMPUTER_SERVER_DESCRIPTION,
      },
    });

    const harness = createFakePiHarness(true);
    const fakeMcpExtension = harness.pi.fakeMcpExtension as (
      pi: Record<string, unknown>,
    ) => Promise<void>;
    let uiModeActive = false;
    let handle: ManagedMcpHandle | null = null;

    (
      harness.pi.on as (
        e: string,
        h: (ev: unknown, ctx: unknown) => unknown,
      ) => void
    )("before_agent_start", async (event, ctx) => {
      if (!handle) return;
      const ev = event as { prompt?: string; images?: unknown[] };
      const c = ctx as {
        model?: { provider?: string; id?: string; contextWindow?: number };
        sessionManager?: { getBranch?: () => unknown[] };
      };
      const uiActive = piMcp.hasStructuredUiContext({
        prompt: ev?.prompt,
        images: ev?.images,
        messages: c?.sessionManager?.getBranch?.(),
        uiModeActive,
      });
      if (
        handle.needsSyncForTurn({
          model: c?.model,
          contextWindow: c?.model?.contextWindow,
          uiActive,
        })
      ) {
        await handle.sync({
          model: c?.model,
          contextWindow: c?.model?.contextWindow,
          uiActive,
        });
      }
    });

    handle = await piMcp.mountManagedMcp(
      harness.pi,
      cfgPath,
      fakeMcpExtension,
      {
        onAdoptedSync: () => {
          uiModeActive = false;
        },
      },
    );

    // Initial mount starts deferred for Turn 0 without eager computer tools.
    expect(harness.servers.get("computer")?.exposure).toBe("deferred");

    // Turn 0: 32K local non-UI coding prompt stays deferred.
    await harness.emit(
      "before_agent_start",
      { prompt: "Refactor parser.go" },
      { model: localQwen32k },
    );
    expect(harness.servers.get("computer")?.exposure).toBe("deferred");
    expect(harness.getActiveTools()).not.toContain("mcp__computer__ui_exec");

    // Turn 1: 32K local follow-up turn becomes UI-active (URL + ui_exec) and MUST promote to direct!
    await harness.emit(
      "before_agent_start",
      { prompt: "Open https://example.com with ui_exec and inspect the page" },
      { model: localQwen32k },
    );
    expect(harness.servers.get("computer")?.exposure).toBe("direct");
    expect(harness.getActiveTools()).toContain("mcp__computer__ui_exec");
    expect(harness.getActiveTools()).toContain("mcp__computer__ui_reset");
  });
});

describe("Gap B: local raw <tool_call> emission repair", () => {
  const localQwen = {
    provider: "localmodels-lib-qwen3-8b",
    id: "qwen3-8b",
    contextWindow: 32768,
  };
  const localOmlx = {
    provider: "omlx",
    id: "qwen3.5-9b",
    contextWindow: 32768,
  };
  const cloudClaude = {
    provider: "anthropic",
    id: "claude-sonnet-4-5",
  };
  const cloudOpenAi = {
    provider: "openai",
    id: "gpt-5",
  };
  const cloudGemini = {
    provider: "google",
    id: "gemini-2.5-pro",
  };
  const byokModel = {
    provider: "localmodels-byok",
    id: "qwen3-8b",
  };

  function makeMockPi(
    active: string[] = ["read", "write", "bash", "tool_search"],
    all: string[] = [
      "read",
      "write",
      "bash",
      "tool_search",
      "mcp__computer__ui_exec",
    ],
  ) {
    const handlers = new Map<
      string,
      Array<(event: unknown, ctx: unknown) => unknown>
    >();
    return {
      handlers,
      pi: {
        on(eventName: string, fn: (event: unknown, ctx: unknown) => unknown) {
          const list = handlers.get(eventName) ?? [];
          list.push(fn);
          handlers.set(eventName, list);
        },
        getActiveTools: () => [...active],
        getAllTools: () => all.map((name) => ({ name })),
      },
    };
  }

  it("repairs valid <tool_call>, <|tool_call|>, fenced ```tool_call, multiple calls, and preserves prose/thinking", () => {
    const { pi } = makeMockPi();

    // Single valid XML <tool_call> with leading prose and thinking block.
    const single = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "Check package.json first." },
          {
            type: "text",
            text: 'Let me inspect the manifest.\n\n<tool_call>{"name": "read", "arguments": {"path": "package.json"}}</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen, turnSeq: 2 },
    );
    expect(single).toBeDefined();
    expect(single!.repairedCount).toBe(1);
    expect(single!.message.stopReason).toBe("toolUse");
    expect(single!.message.content).toEqual([
      { type: "thinking", thinking: "Check package.json first." },
      { type: "text", text: "Let me inspect the manifest." },
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "read",
        arguments: { path: "package.json" },
      },
    ]);

    // Multiple calls across XML, special tokens, and fenced tool_call blocks.
    const multi = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: [
              '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
              '<|tool_call|>{"function": {"name": "bash", "arguments": "{\\"command\\": \\"git status\\"}"}}<|/tool_call|>',
              "```tool_call",
              '{"name": "tool_search", "parameters": {"query": "computer"}}',
              "```",
            ].join("\n"),
          },
        ],
      },
      pi,
      { model: localOmlx },
    );
    expect(multi).toBeDefined();
    expect(multi!.repairedCount).toBe(3);
    expect(multi!.message.stopReason).toBe("toolUse");
    expect(multi!.message.content).toEqual([
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "read",
        arguments: { path: "a.ts" },
      },
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_2$/u),
        name: "bash",
        arguments: { command: "git status" },
      },
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_3$/u),
        name: "tool_search",
        arguments: { query: "computer" },
      },
    ]);
  });

  it("repairs minor malformed JSON (trailing commas, unescaped newlines/tabs, inner json fence, embedded closing tag in string)", () => {
    const { pi } = makeMockPi();

    const trailingComma = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: '<tool_call>\n```json\n{"name": "write", "arguments": {"path": "notes.txt", "content": "line 1\nline 2\tend",},}\n```\n</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen },
    );
    expect(trailingComma).toBeDefined();
    expect(trailingComma!.message.content).toEqual([
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "write",
        arguments: { path: "notes.txt", content: "line 1\nline 2\tend" },
      },
    ]);

    // Quote-aware scanner keeps literal "</tool_call>" inside JSON string arguments intact.
    const embeddedTag = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: '<tool_call>{"name": "write", "arguments": {"path": "doc.md", "content": "literal </tool_call> tag"}}</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen },
    );
    expect(embeddedTag).toBeDefined();
    expect(embeddedTag!.message.content).toEqual([
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "write",
        arguments: { path: "doc.md", content: "literal </tool_call> tag" },
      },
    ]);

    // Escaped quotes inside JSON strings must not exit string state before </tool_call>.
    const escapedQuotedTag = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: '<tool_call>{"name": "write", "arguments": {"path": "doc.md", "content": "a \\" </tool_call> b \\\\"}}</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen },
    );
    expect(escapedQuotedTag).toBeDefined();
    expect(escapedQuotedTag!.message.content[0]).toMatchObject({
      type: "toolCall",
      name: "write",
      arguments: { path: "doc.md", content: 'a " </tool_call> b \\' },
    });

    // Unclosed JSON string containing </tool_call> must fail closed as malformed.
    const unclosedQuoted = '<tool_call>{"text": "foo </tool_call> bar"';
    expect(piMcp.extractRawToolCallBlocks(unclosedQuoted)).toEqual({
      blocks: [],
      malformed: true,
      exceededBounds: false,
    });

    // Non-breaking space before JSON and 40-space padded inner ```json header keep quote tracking active.
    for (const padded of [
      '<tool_call>\u00a0{"name": "write", "arguments": {"path": "doc.md", "content": "</tool_call>TAIL"}}</tool_call>',
      `<tool_call>\n\`\`\`json${" ".repeat(40)}\n{"name": "write", "arguments": {"path": "doc.md", "content": "</tool_call>TAIL"}}\n\`\`\`\n</tool_call>`,
    ]) {
      const repairedPadded = piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: padded }],
        },
        pi,
        { model: localQwen },
      );
      expect(repairedPadded).toBeDefined();
      expect(repairedPadded!.message.content).toEqual([
        {
          type: "toolCall",
          id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
          name: "write",
          arguments: { path: "doc.md", content: "</tool_call>TAIL" },
        },
      ]);
    }
  });

  it("strictly ignores <tool_call> inside markdown code fences, list/quote containers, lazy continuations, indented code, inline backticks, and private spans", () => {
    const { pi } = makeMockPi();
    const examples = [
      'Example XML:\n```xml\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n```',
      'Example JSON:\n```json\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n```',
      'Bare fence:\n```\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n```',
      'Tilde fence:\n~~~\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n~~~',
      'Nested 4-backtick fence:\n````markdown\n```tool_call\n{"name": "read", "arguments": {"path": "a.ts"}}\n```\n````',
      'Literal ` backtick before fence:\n```xml\n`\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n```',
      'Literal ` backtick before blockquote:\n> ` <tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      'Inline code: `<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>`',
      '> <tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '> Example:\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '> > Nested quote:\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '- > Quote in list:\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '> - List in quote:\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '- ~~~xml\n  <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n  ~~~',
      '1. ```xml\n   <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n   ```',
      '*     <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '- Example:\n  <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '- ```tool_call\n  {"name": "read", "arguments": {"path": "fixture.txt"}}\n  ```',
      '    <tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '\t<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      ' \t<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '  \t<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '   \t<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '    ```tool_call\n    {"name": "read", "arguments": {"path": "a.ts"}}\n    ```',
      '<think><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call></think>Visible',
      '    <think>\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n</think>Visible',
      '<think><analysis><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call></analysis></think>Visible',
      '<think><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '<|analysis|><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call><|final|>Visible',
      '<|channel|>analysis<|message|><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call><|channel|>final<|message|>Visible',
      '<|channel|>\u00a0analysis<|message|><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call><|end|>Visible',
      '<|channel|>\u0085analysis<|message|><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call><|end|>Visible',
      '    <think>NOTE\n    </think><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '\t<|analysis|>NOTE\n\t<|final|><tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '  <think>NOTE</think>  <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '\\` `<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>`',
      '`\n===\n`<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>`',
      'Example <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n---',
      'Example\r\r    <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '```xml <think>NOTE\n```\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n</think>Visible',
      '{"action":"NO_REPLY","content":<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '{"action":"NO_REPLY","content":"<tool_call>{}</tool_call>"}',
      '- Checked step 1\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '> Example:\n\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      'Use <tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call> to read files.',
      'Paragraph 1.\n\nParagraph 2.\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '\\<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Literal \\<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Example:\n\\<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '\\<|tool_call|>{"name": "read", "arguments": {"path": "fixture.txt"}}<|/tool_call|>',
      'Literal \\<|tool_call|>{"name": "read", "arguments": {"path": "fixture.txt"}}<|/tool_call|>',
      '\\```tool_call\n{"name": "read", "arguments": {"path": "fixture.txt"}}\n```',
      '\\~~~tool_call\n{"name": "read", "arguments": {"path": "fixture.txt"}}\n~~~',
      'Literal \\\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '<think>plan</think>\\<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '_Example_ <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '*Example* <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '__Example__ <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '**Example** <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Checked **step 1**\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Checked *step 1*\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Checked _step 1_\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Checked __step 1__\n<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      'Example <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>\n===',
      '- <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '* <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '+ <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '1. <tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
      '- <|tool_call|>{"name": "read", "arguments": {"path": "fixture.txt"}}<|/tool_call|>',
      "*<tool_call>{}</tool_call>*",
      "**<tool_call>{}</tool_call>**",
      "_<tool_call>{}</tool_call>_",
      "__<tool_call>{}</tool_call>__",
      "~~<tool_call>{}</tool_call>~~",
      "Example *<tool_call>{}</tool_call>*",
      "Example _<tool_call>{}</tool_call>_",
      "<tool_call>{}</tool_call>\n---",
      "Example\n<tool_call>{}</tool_call>\n===\nBody",
      "Example <|tool_call|><think>NOTE</think><|/tool_call|>\n---",
      "Example <|tool_call|><|analysis|>NOTE<|end|><|/tool_call|>\n---",
      "Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n---",
      "Example <|tool_call|><think><|analysis|>draft<|end|>NOTE</think><|/tool_call|>\n===\nBody",
      "Example <|tool_call|><think><|analysis|>draft<|return|>NOTE</think><|/tool_call|>\n---",
    ];

    for (const text of examples) {
      expect(piMcp.extractRawToolCallBlocks(text).blocks).toEqual([]);
      expect(
        piMcp.repairRawToolCallsFromMessage(
          {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text }],
          },
          pi,
          { model: localQwen },
        ),
      ).toBeUndefined();
    }

    // 0-3 leading spaces are NOT CommonMark indented code blocks and still repair cleanly.
    for (const prefix of ["", " ", "  ", "   "]) {
      const text = `${prefix}<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>`;
      expect(piMcp.extractRawToolCallBlocks(text).blocks).toHaveLength(1);
    }

    // 4-space indented JSON inside a top-level <tool_call> still extracts and repairs.
    const indentedBody =
      '<tool_call>\n    {"name": "read", "arguments": {"path": "a.ts"}}\n</tool_call>';
    expect(piMcp.extractRawToolCallBlocks(indentedBody).blocks).toHaveLength(1);

    // Public top-level <tool_call> after unindented closed private blocks or single-paragraph plain preamble still repairs,
    // and literal <think> inside a JSON string argument is preserved untouched.
    for (const validAfter of [
      '<think>plan</think><tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '<think>\n> quote\n```xml\n</think>\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '<|channel|>\u0085analysis<|message|>plan<|end|><tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '<think><|analysis|>draft<|end|>NOTE</think><tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      '<|analysis|><think>draft<|end|>NOTE</think><tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      'Let me inspect.\n\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
      'Let me check tool_search and fixture_1.txt.\n<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
    ]) {
      expect(piMcp.extractRawToolCallBlocks(validAfter).blocks).toHaveLength(1);
    }

    // Split assistant text blocks evaluate private and Markdown context across the full combined turn text (R3-11).
    for (const splitProtected of [
      [
        "<think>",
        '<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
        "</think>Visible",
      ],
      [
        "<|analysis|>",
        '<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
        "<|final|>Visible",
      ],
      [
        "```xml\n",
        '<tool_call>{"name": "read", "arguments": {"path": "fixture.txt"}}</tool_call>',
        "\n```",
      ],
    ]) {
      expect(
        piMcp.repairRawToolCallsFromMessage(
          {
            role: "assistant",
            stopReason: "stop",
            content: splitProtected.map((text) => ({ type: "text", text })),
          },
          pi,
          { model: localQwen },
        ),
      ).toBeUndefined();
    }
    const splitRepaired = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          { type: "text", text: "Let me check.\n<tool_" },
          {
            type: "text",
            text: 'call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen },
    );
    expect(splitRepaired?.repairedCount).toBe(1);
    expect(splitRepaired?.message.content).toEqual([
      { type: "text", text: "Let me check." },
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "read",
        arguments: { path: "a.ts" },
      },
    ]);
    const writeWithThinkLiteral = piMcp.repairRawToolCallsFromMessage(
      {
        role: "assistant",
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: '<tool_call>{"name": "write", "arguments": {"path": "t.txt", "content": "<think>literal</think>"}}</tool_call>',
          },
        ],
      },
      pi,
      { model: localQwen },
    );
    expect(writeWithThinkLiteral?.message.content[0]).toMatchObject({
      type: "toolCall",
      name: "write",
      arguments: { path: "t.txt", content: "<think>literal</think>" },
    });
  });

  it("fails closed on unregistered tools, deferred/inactive tools, invalid_tool_call, prototype pollution, malformed/truncated/oversized/over-depth payloads, and non-stop turns", () => {
    const { pi } = makeMockPi(
      ["read", "bash", "tool_search"],
      ["read", "bash", "tool_search", "mcp__computer__ui_exec"],
    );

    const rejectedPayloads = [
      // Unregistered hallucinated tool
      '<tool_call>{"name": "shell_destroy", "arguments": {}}</tool_call>',
      // Registered but currently deferred / inactive tool (cannot bypass Gap A!)
      '<tool_call>{"name": "mcp__computer__ui_exec", "arguments": {"code": "return 1"}}</tool_call>',
      // Synthetic invalid_tool_call
      '<tool_call>{"name": "invalid_tool_call", "arguments": {}}</tool_call>',
      // Prototype pollution key
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts", "__proto__": {"isAdmin": true}}}</tool_call>',
      '<tool_call>{"name": "read", "arguments": {"constructor": {}}}</tool_call>',
      // Arbitrary non-JSON prose
      "<tool_call>read(path='a.ts')</tool_call>",
      // Empty payload
      "<tool_call>   </tool_call>",
      // Unclosed tag
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}',
      // Nested tag outside string
      '<tool_call><tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call></tool_call>',
      // Invalid trailing garbage / double comma
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts",,}}</tool_call>',
      // Non-object arguments
      '<tool_call>{"name": "read", "arguments": [1, 2, 3]}</tool_call>',
      // Mixed valid + disallowed call in same message must fail closed completely
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\n<tool_call>{"name": "unknown_tool", "arguments": {}}</tool_call>',
      // Scalar JSON payloads
      "<tool_call>null</tool_call>",
      "<tool_call>true</tool_call>",
      "<tool_call>false</tool_call>",
      "<tool_call>42</tool_call>",
      // Missing initial quote with embedded closing tag inside string argument
      '<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>',
      '<tool_call>{name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>',
      // Non-ASCII NBSP separator after outer close stays outside strict Stage C promotion
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>\u00a0',
    ];

    // Missing-initial-quote and single-quote-deleted blocks keep embedded closing tags intact.
    for (const missingQuote of [
      '<tool_call>name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>',
      '<tool_call>{name":"read","arguments":{"path":"</tool_call>TAIL"}}</tool_call>',
      '<tool_call>{"path":x"</tool_call>TAIL"}</tool_call>',
      '<tool_call>{"path":</tool_call>TAIL"}</tool_call>',
      '<tool_call>{"path":}</tool_call>TAIL"}</tool_call>',
      '<|tool_call|>{"path":}<|/tool_call|>TAIL"}<|/tool_call|>',
      '<tool_call>[}</tool_call>TAIL"]</tool_call>',
      '<tool_call>{"name":"absent","arguments":{"path":x"</tool_call>TAIL"}}</tool_call>',
      '<|tool_call|>{"name":"absent","arguments":{"path":x"<|/tool_call|>TAIL"}}<|/tool_call|>',
    ]) {
      const scanned = piMcp.extractRawToolCallBlocks(missingQuote);
      expect(scanned.blocks).toHaveLength(1);
      expect(scanned.blocks[0]?.raw).toContain("TAIL");
    }

    // Unresolved ambiguous closes without an outer close stay malformed rather than dropping into trailing prose.
    for (const unresolvedAmbig of [
      '<tool_call>{"path":</tool_call>TAIL"}',
      '<|tool_call|>{"path":<|/tool_call|>TAIL"}',
    ]) {
      const scanned = piMcp.extractRawToolCallBlocks(unresolvedAmbig);
      expect(scanned.blocks).toEqual([]);
      expect(scanned.malformed).toBe(true);
    }

    // All 20 single-quote deletions across XML and special-token wrappers never truncate early at TAIL.
    for (const [openTag, closeTag] of [
      ["<tool_call>", "</tool_call>"],
      ["<|tool_call|>", "<|/tool_call|>"],
    ] as const) {
      const canonical = `{"name":"absent","arguments":{"path":"${closeTag}TAIL"}}`;
      for (let pos = 0; pos < canonical.length; pos += 1) {
        if (canonical[pos] !== '"') continue;
        const mutated = `${openTag}${canonical.slice(0, pos)}${canonical.slice(pos + 1)}${closeTag}`;
        const scanned = piMcp.extractRawToolCallBlocks(mutated);
        expect(
          scanned.malformed ||
            (scanned.blocks.length === 1 &&
              scanned.blocks[0]!.raw.includes(`${closeTag}TAIL`)),
          `quote deletion at ${pos}: ${mutated}`,
        ).toBe(true);
        expect(
          piMcp.repairRawToolCallsFromMessage(
            {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: mutated }],
            },
            pi,
            { model: localQwen },
          ),
        ).toBeUndefined();
      }
    }

    // Bracketed/braced plain prose (embedded and terminal) and spaced/unclosed call or KV expressions fail closed without tool repair.
    for (const nonRepair of [
      "<tool_call>See section [1] for details.</tool_call>",
      "<tool_call>See section {1} for details.</tool_call>",
      "<tool_call>See section [1]</tool_call>",
      "<tool_call>See {name}</tool_call>",
      '<tool_call>Don"t worry about [1]</tool_call>',
      "<tool_call>Checked (call: read_file) and everything looks good.</tool_call>",
      "<tool_call>Config (see read_file(path))</tool_call>",
      "<tool_call>Verified (read_file(path))</tool_call>",
      "<tool_call>Note: (call: read_file)</tool_call>",
      "<tool_call>Config (`read_file`)</tool_call>",
      "<tool_call>read_file(path) reads a file.</tool_call>",
      "<tool_call>Status = ready and everything looks good.</tool_call>",
      "<tool_call>read(path=fixture.txt)",
      "<tool_call>read (path=fixture.txt)</tool_call>",
      "<tool_call>read (path=fixture.txt)",
      "<tool_call>path : fixture.txt</tool_call>",
      "<tool_call>path : fixture.txt",
    ]) {
      expect(
        piMcp.repairRawToolCallsFromMessage(
          {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: nonRepair }],
          },
          pi,
          { model: localQwen },
        ),
      ).toBeUndefined();
    }

    // R8: Missing channel pipes, XML-closes-before-analysis private blocks, and malformed multi-block argument tails.
    for (const privWrappedTool of [
      '<|channel>analysis<|message|><tool_call>{"name":"read","arguments":{"path":"a.ts"}}</tool_call><|end|>Visible',
      '<channel|>analysis<message|><tool_call>{"name":"read","arguments":{"path":"a.ts"}}</tool_call><end|>Visible',
      '<analysis|><tool_call>{"name":"read","arguments":{"path":"a.ts"}}</tool_call><|end|>Visible',
      '<think><|analysis|>draft</think><tool_call>{"name":"read","arguments":{"path":"a.ts"}}</tool_call><|end|>Visible',
    ]) {
      const scanned = piMcp.extractRawToolCallBlocks(privWrappedTool);
      expect(scanned.blocks).toEqual([]);
      expect(scanned.malformed).toBe(false);
    }
    for (const malformedTail of [
      '<tool_call>{"path":foo}</tool_call>TAIL"}</tool_call>',
      '<tool_call>{"a":1}}</tool_call>TAIL"}</tool_call>',
      '<tool_call>{"content":"say "hi}</tool_call>TAIL"}</tool_call>',
    ]) {
      const scanned = piMcp.extractRawToolCallBlocks(malformedTail);
      expect(scanned.blocks).toHaveLength(1);
      expect(scanned.blocks[0]?.raw).toContain("TAIL");
    }
    for (const multiBlockTail of [
      '<tool_call>{"path":</tool_call>TAIL"} <tool_call>{"name":"read"}</tool_call>',
      '<tool_call>{"name":"read","arguments":{"path":"a.ts"</tool_call>}}\n<tool_call>{"name":"read","arguments":{"path":"b.ts"}}</tool_call>',
    ]) {
      const scanned = piMcp.extractRawToolCallBlocks(multiBlockTail);
      expect(scanned.blocks).toEqual([]);
      expect(scanned.malformed).toBe(true);
    }

    for (const text of rejectedPayloads) {
      expect(
        piMcp.repairRawToolCallsFromMessage(
          {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text }],
          },
          pi,
          { model: localQwen },
        ),
        `should reject: ${text}`,
      ).toBeUndefined();
    }

    // Exceeding call count (> RAW_TOOL_CALL_MAX_CALLS)
    const tooManyCalls = Array.from(
      { length: piMcp.RAW_TOOL_CALL_MAX_CALLS + 1 },
      (_, idx) =>
        `<tool_call>{"name": "read", "arguments": {"path": "f${idx}.ts"}}</tool_call>`,
    ).join("\n");
    expect(
      piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: tooManyCalls }],
        },
        pi,
        { model: localQwen },
      ),
    ).toBeUndefined();

    // Exceeding JSON nesting depth (> RAW_TOOL_CALL_MAX_JSON_DEPTH)
    const deepOpen = '{"a":'.repeat(piMcp.RAW_TOOL_CALL_MAX_JSON_DEPTH + 2);
    const deepClose = "}".repeat(piMcp.RAW_TOOL_CALL_MAX_JSON_DEPTH + 2);
    expect(
      piMcp.repairRawToolCallJson(
        `{"name": "read", "arguments": ${deepOpen}1${deepClose}}`,
      ),
    ).toBeNull();

    // Oversized block (> RAW_TOOL_CALL_MAX_BLOCK_CHARS)
    const bigPad = "x".repeat(piMcp.RAW_TOOL_CALL_MAX_BLOCK_CHARS + 128);
    expect(
      piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: `<tool_call>{"name": "read", "arguments": {"path": "${bigPad}"}}</tool_call>`,
            },
          ],
        },
        pi,
        { model: localQwen },
      ),
    ).toBeUndefined();

    // UTF-8 byte bounds match Go: 11,000 copies of U+4F8B (11,039 UTF-16 units, 33,039 UTF-8 bytes > 32 KiB)
    // is rejected, while 10,000 copies (30,039 UTF-8 bytes <= 32 KiB) is accepted.
    const overCjkJson = JSON.stringify({
      name: "read",
      arguments: { path: "\u4f8b".repeat(11_000) },
    });
    expect(overCjkJson.length).toBeLessThan(
      piMcp.RAW_TOOL_CALL_MAX_BLOCK_CHARS,
    );
    expect(Buffer.byteLength(overCjkJson, "utf8")).toBeGreaterThan(
      piMcp.RAW_TOOL_CALL_MAX_BLOCK_CHARS,
    );
    expect(piMcp.repairRawToolCallJson(overCjkJson)).toBeNull();
    expect(
      piMcp.extractRawToolCallBlocks(`<tool_call>${overCjkJson}</tool_call>`)
        .exceededBounds,
    ).toBe(true);
    const okCjkJson = JSON.stringify({
      name: "read",
      arguments: { path: "\u4f8b".repeat(10_000) },
    });
    expect(piMcp.repairRawToolCallJson(okCjkJson)).toHaveLength(1);

    // Oversized text (> RAW_TOOL_CALL_MAX_SCAN_CHARS)
    const hugeText =
      "a".repeat(piMcp.RAW_TOOL_CALL_MAX_SCAN_CHARS + 16) +
      '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>';
    expect(piMcp.extractRawToolCallBlocks(hugeText).exceededBounds).toBe(true);

    // Non-stop stopReason (e.g. truncated length) and existing toolCall blocks pass through untouched.
    expect(
      piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "length",
          content: [
            {
              type: "text",
              text: '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
            },
          ],
        },
        pi,
        { model: localQwen },
      ),
    ).toBeUndefined();
    expect(
      piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "toolCall",
              id: "existing-1",
              name: "read",
              arguments: { path: "b.ts" },
            },
            {
              type: "text",
              text: '<tool_call>{"name": "read", "arguments": {"path": "a.ts"}}</tool_call>',
            },
          ],
        },
        pi,
        { model: localQwen },
      ),
    ).toBeUndefined();
  });

  it("never alters cloud models or BYOK models and wires cleanly through registerLocalRawToolCallRepair", () => {
    expect(piMcp.isLocalModelForRawToolCallRepair(cloudClaude)).toBe(false);
    expect(piMcp.isLocalModelForRawToolCallRepair(cloudOpenAi)).toBe(false);
    expect(piMcp.isLocalModelForRawToolCallRepair(cloudGemini)).toBe(false);
    expect(piMcp.isLocalModelForRawToolCallRepair(byokModel)).toBe(false);
    expect(piMcp.isLocalModelForRawToolCallRepair(localQwen)).toBe(true);

    const { pi, handlers } = makeMockPi();
    expect(piMcp.registerLocalRawToolCallRepair(pi)).toBe(true);
    const onMessageEnd = handlers.get("message_end")?.[0];
    expect(onMessageEnd).toBeTypeOf("function");

    const rawMessage = {
      role: "assistant",
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: '<tool_call>{"name": "read", "arguments": {"path": "README.md"}}</tool_call>',
        },
      ],
    };

    for (const nonLocal of [cloudClaude, cloudOpenAi, cloudGemini, byokModel]) {
      expect(
        onMessageEnd!({ message: rawMessage }, { model: nonLocal }),
      ).toBeUndefined();
    }

    const hookResult = onMessageEnd!(
      { message: rawMessage },
      { model: localQwen },
    ) as
      | { message: { stopReason: string; content: Array<{ id?: string }> } }
      | undefined;
    expect(hookResult).toBeDefined();
    expect(hookResult!.message.stopReason).toBe("toolUse");
    expect(hookResult!.message.content).toEqual([
      {
        type: "toolCall",
        id: expect.stringMatching(/^repaired_tc_[0-9a-f]{12}_1$/u),
        name: "read",
        arguments: { path: "README.md" },
      },
    ]);

    // P2-3: Two consecutive session_start() / process-restart cycles must produce strictly distinct IDs.
    const secondHookResult = onMessageEnd!(
      { message: rawMessage },
      { model: localQwen },
    ) as { message: { content: Array<{ id?: string }> } } | undefined;
    expect(secondHookResult).toBeDefined();
    const firstId = hookResult!.message.content[0]?.id;
    const secondId = secondHookResult!.message.content[0]?.id;
    expect(firstId).toMatch(/^repaired_tc_[0-9a-f]{12}_1$/u);
    expect(secondId).toMatch(/^repaired_tc_[0-9a-f]{12}_1$/u);
    expect(firstId).not.toBe(secondId);

    const { pi: restartedPi, handlers: restartedHandlers } = makeMockPi();
    expect(piMcp.registerLocalRawToolCallRepair(restartedPi)).toBe(true);
    const restartedResult = restartedHandlers.get("message_end")?.[0]?.(
      { message: rawMessage },
      { model: localQwen },
    ) as { message: { content: Array<{ id?: string }> } } | undefined;
    const restartedId = restartedResult?.message?.content?.[0]?.id;
    expect(restartedId).toMatch(/^repaired_tc_[0-9a-f]{12}_1$/u);
    expect(restartedId).not.toBe(firstId);
    expect(restartedId).not.toBe(secondId);
  });

  it("maintains strictly linear O(n) performance on large adversarial inputs including 20000+ unmatched backtick runs", () => {
    const { pi } = makeMockPi();
    const increasingRuns = Array.from(
      { length: 200 },
      (_, idx) => `${"`".repeat(idx + 1)} `,
    ).join("");
    const manyUnmatched = `${"`a ``b ```c ".repeat(4_000)}${"`".repeat(4)}unmatched`;
    const strictlyUnmatched = Array.from(
      { length: 10 },
      () =>
        `${Array.from({ length: 60 }, (_, k) => `${"`".repeat(k + 1)}x`).join("")}\n\n`,
    ).join("");
    const adversarialInputs = [
      increasingRuns,
      manyUnmatched,
      strictlyUnmatched,
      `${"`".repeat(1)}${"a".repeat(200_000)}`,
      `<tool_call>${",   ".repeat(8_000)}</tool_call>`,
      `${"```xml\n".repeat(1)}${'<tool_call>{"name":"read"}</tool_call>\n'.repeat(4_000)}\`\`\``,
      `${'> <tool_call>{"name":"read"}</tool_call>\n'.repeat(4_000)}`,
      `${'    <tool_call>{"name":"read"}</tool_call>\n'.repeat(4_000)}`,
      `${"[".repeat(10_000)}${"]".repeat(10_000)}`,
      `${"- ".repeat(8_000)}x`,
      `${"+ ".repeat(8_000)}x\n${"  ".repeat(8_000)}y`,
      `${"+ ".repeat(8_000)}> a\n${"z\n".repeat(8_000)}`,
    ];

    for (const input of adversarialInputs) {
      const stats: { steps?: number } = {};
      piMcp.extractRawToolCallBlocks(input, { stats });
      expect(stats.steps).toBeTypeOf("number");
      expect(stats.steps!).toBeLessThanOrEqual(input.length * 8 + 64);
      piMcp.repairRawToolCallsFromMessage(
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: input }],
        },
        pi,
        { model: localQwen },
      );
      piMcp.repairRawToolCallJson(input);
    }

    // Deterministic O(n) step and paragraph-order invariance verification (no map.clear() asymmetry).
    const largePara = `${Array.from({ length: 445 }, (_, i) => `${"`".repeat(i + 1)}x`).join("")}\n\n`;
    const tinyParas = "`\n\n".repeat(50_000);
    const firstStats: { steps?: number } = {};
    const lastStats: { steps?: number } = {};
    expect(
      piMcp.extractRawToolCallBlocks(largePara + tinyParas, {
        stats: firstStats,
      }).blocks,
    ).toEqual([]);
    expect(
      piMcp.extractRawToolCallBlocks(tinyParas + largePara, {
        stats: lastStats,
      }).blocks,
    ).toEqual([]);
    expect(firstStats.steps).toBe(lastStats.steps);
    expect(firstStats.steps!).toBeLessThanOrEqual(
      (largePara.length + tinyParas.length) * 8 + 64,
    );

    // R5 Finding 2: Valid <tool_call> with 1,000..16,000 interior spaces trims in strictly linear O(n) steps.
    const baseCall =
      '<tool_call>{"name":"read","arguments":{"path":"fixture.txt"}}</tool_call>';
    for (const n of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      const paddedCall = baseCall.replace(":", `:${" ".repeat(n)}`);
      const padStats: { steps?: number } = {};
      const scanned = piMcp.extractRawToolCallBlocks(paddedCall, {
        stats: padStats,
      });
      expect(scanned.blocks).toHaveLength(1);
      expect(scanned.malformed).toBe(false);
      expect(scanned.exceededBounds).toBe(false);
      expect(padStats.steps!).toBeLessThanOrEqual(paddedCall.length * 4 + 64);
    }

    // R6 Finding 3: Multi-block control, 6n-padded, and scalar batches run in strictly linear O(n) steps.
    for (const n of [128, 256, 512, 1024]) {
      const base = "<tool_call>{}</tool_call>".repeat(n);
      for (const batch of [
        base,
        `${base}${" ".repeat(6 * n)}`,
        "<tool_call>null</tool_call>".repeat(n),
      ]) {
        const batchStats: { steps?: number } = {};
        const scanned = piMcp.extractRawToolCallBlocks(batch, {
          stats: batchStats,
        });
        expect(scanned.blocks).toHaveLength(n);
        expect(scanned.malformed).toBe(false);
        expect(scanned.exceededBounds).toBe(false);
        expect(batchStats.steps!).toBeLessThanOrEqual(batch.length * 2 + 64);
        expect(
          piMcp.repairRawToolCallsFromMessage(
            {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: batch }],
            },
            pi,
            { model: localQwen },
          ),
        ).toBeUndefined();
      }
    }
  });

  it("managedExtension wires registerLocalRawToolCallRepair on non-warmup runs", async () => {
    const harness = createFakePiHarness(true);
    await piMcp.default(harness.pi);
    const messageEndHandlers = harness.handlers.get("message_end") ?? [];
    expect(messageEndHandlers.length).toBeGreaterThan(0);

    const results = await harness.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: '<tool_call>{"name": "read", "arguments": {"path": "go.mod"}}</tool_call>',
            },
          ],
        },
      },
      { model: localQwen },
    );
    const repaired = results.find(
      (
        r,
      ): r is {
        message: {
          stopReason: string;
          content: Array<{ type: string; name?: string }>;
        };
      } => Boolean(r && typeof r === "object" && "message" in r),
    );
    expect(repaired).toBeDefined();
    expect(repaired!.message.stopReason).toBe("toolUse");
    expect(repaired!.message.content[0]).toMatchObject({
      type: "toolCall",
      name: "read",
    });
  });
});
