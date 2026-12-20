/** Zero-I/O byte totals collected while building a Context View snapshot. */
export interface ContextViewByteSummary {
  /** Total bytes mounted under read-only memory directories (includes on-demand library files). */
  readonly memoryBytes: number;
  /**
   * Bytes of prompt-injected memory baseline files only (e.g. `memory/me/memory.md`
   * and `agent-memory/summary.md`, capped to their inline prompt budgets). Excludes
   * on-demand workspace libraries (`knowledge/`, `timeline/`, `MEMORY.md`, `topics/`,
   * `journal/`, `session_summaries/`) that are not sent in the prompt.
   */
  readonly injectedMemoryBytes?: number;
  readonly inboxViewBytes: number;
  readonly playgroundBytes: number;
  readonly skillCount: number;
  readonly skillMetadataBytes: number;
}

/**
 * Zero-LLM-cost, pre-send byte/token breakdown of context sources mounted for a
 * run. Always kept strictly separate from provider-reported billing usage.
 */
export interface EstimatedContextBreakdown {
  readonly system_instructions_tokens: number;
  readonly memory_tokens: number;
  readonly skills_tokens: number;
  readonly mcp_tools_tokens: number;
  readonly history_and_inbox_tokens: number;
  readonly total_estimated_tokens: number;
  readonly method: "char_estimate_v1";
  readonly estimated: true;
}

export interface EstimatedContextSkillSource {
  readonly name?: string;
  readonly packageName?: string;
  readonly config?: unknown;
}

export interface EstimatedContextMcpServerSource {
  readonly name: string;
  readonly tool_names: readonly string[];
}

export interface EstimatedContextBreakdownInput {
  readonly baseInstructions?: string;
  readonly developerInstructions?: string;
  readonly contextViewBytes?: ContextViewByteSummary;
  readonly skills?: readonly EstimatedContextSkillSource[];
  readonly mcpServers?: readonly EstimatedContextMcpServerSource[];
  readonly inputText?: string;
}

// Deterministic framing estimates for mounted skill catalog entries and
// attached MCP tool JSON schemas when raw schema payloads live on the remote
// MCP server rather than in the runner-gateway prepare frame.
const ESTIMATED_SKILL_INDEX_BYTES_PER_SKILL = 320;
const ESTIMATED_MCP_TOOL_SCHEMA_BYTES = 480;
const ESTIMATED_MCP_DEFAULT_SERVER_BYTES = 1_600;

/** Estimates tokens from UTF-8 byte length using `Math.ceil(bytes / 4)`. */
export function estimateTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

function utf8ByteLength(text: string | undefined): number {
  if (!text) return 0;
  return Buffer.byteLength(text, "utf8");
}

function safeJsonByteLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  try {
    const encoded = JSON.stringify(value);
    if (!encoded || encoded === "{}" || encoded === "[]") return 0;
    return Buffer.byteLength(encoded, "utf8");
  } catch {
    return 0;
  }
}

const MEMORY_BLOCK_TAGS: readonly {
  readonly openPrefix: string;
  readonly closeTag: string;
}[] = [
  { openPrefix: "<user-memory-update", closeTag: "</user-memory-update>" },
  { openPrefix: "<user-memory", closeTag: "</user-memory>" },
  { openPrefix: "<agent_memory", closeTag: "</agent_memory>" },
];

/**
 * Extracts prompt-injected memory XML blocks (`<user-memory>`,
 * `<user-memory-update>`, `<agent_memory>`) in linear time so they are counted
 * strictly under `memory_tokens` and never double-counted under
 * `history_and_inbox_tokens` or `system_instructions_tokens`.
 */
export function partitionPromptMemoryBlocks(text: string | undefined): {
  readonly memoryBytes: number;
  readonly remainderBytes: number;
} {
  if (!text) return { memoryBytes: 0, remainderBytes: 0 };
  const totalBytes = utf8ByteLength(text);
  let memoryBytes = 0;
  let cursor = 0;
  while (cursor < text.length) {
    let bestStart = -1;
    let bestTag: (typeof MEMORY_BLOCK_TAGS)[number] | undefined;
    for (const tag of MEMORY_BLOCK_TAGS) {
      let searchFrom = cursor;
      while (searchFrom < text.length) {
        const idx = text.indexOf(tag.openPrefix, searchFrom);
        if (idx === -1) break;
        const nextChar = text.charAt(idx + tag.openPrefix.length);
        if (nextChar === ">" || nextChar === " " || nextChar === "\n") {
          if (bestStart === -1 || idx < bestStart) {
            bestStart = idx;
            bestTag = tag;
          }
          break;
        }
        searchFrom = idx + tag.openPrefix.length;
      }
    }
    if (bestStart === -1 || !bestTag) break;
    const openEnd = text.indexOf(">", bestStart + bestTag.openPrefix.length);
    if (openEnd === -1) break;
    const closeIdx = text.indexOf(bestTag.closeTag, openEnd + 1);
    if (closeIdx === -1) break;
    const blockEnd = closeIdx + bestTag.closeTag.length;
    memoryBytes += utf8ByteLength(text.slice(bestStart, blockEnd));
    cursor = blockEnd;
  }
  return {
    memoryBytes,
    remainderBytes: Math.max(0, totalBytes - memoryBytes),
  };
}

/**
 * Computes a zero-I/O, zero-LLM-cost estimated token census across the 5
 * major context sources before dispatching a local run.
 */
export function computeEstimatedContextBreakdown(
  input: EstimatedContextBreakdownInput,
): EstimatedContextBreakdown {
  const basePartition = partitionPromptMemoryBlocks(input.baseInstructions);
  const devPartition = partitionPromptMemoryBlocks(input.developerInstructions);
  const inputPartition = partitionPromptMemoryBlocks(input.inputText);

  const systemBytes =
    basePartition.remainderBytes + devPartition.remainderBytes;
  const inlinePromptMemoryBytes =
    basePartition.memoryBytes +
    devPartition.memoryBytes +
    inputPartition.memoryBytes;

  let memoryBytes: number;
  if (input.contextViewBytes?.injectedMemoryBytes !== undefined) {
    memoryBytes = Math.max(
      inlinePromptMemoryBytes,
      Math.max(0, input.contextViewBytes.injectedMemoryBytes),
    );
  } else if (inlinePromptMemoryBytes > 0) {
    memoryBytes = inlinePromptMemoryBytes;
  } else {
    memoryBytes = Math.max(0, input.contextViewBytes?.memoryBytes ?? 0);
  }

  let skillsBytes = 0;
  if (input.skills && input.skills.length > 0) {
    for (const skill of input.skills) {
      skillsBytes +=
        utf8ByteLength(skill.name) +
        utf8ByteLength(skill.packageName) +
        safeJsonByteLength(skill.config) +
        ESTIMATED_SKILL_INDEX_BYTES_PER_SKILL;
    }
  } else if (
    input.contextViewBytes &&
    (input.contextViewBytes.skillCount > 0 ||
      input.contextViewBytes.skillMetadataBytes > 0)
  ) {
    skillsBytes =
      Math.max(0, input.contextViewBytes.skillMetadataBytes) +
      Math.max(0, input.contextViewBytes.skillCount) *
        ESTIMATED_SKILL_INDEX_BYTES_PER_SKILL;
  }

  let mcpBytes = 0;
  for (const server of input.mcpServers ?? []) {
    mcpBytes += utf8ByteLength(server.name);
    if (server.tool_names.length > 0) {
      for (const toolName of server.tool_names) {
        mcpBytes += utf8ByteLength(toolName) + ESTIMATED_MCP_TOOL_SCHEMA_BYTES;
      }
    } else {
      mcpBytes += ESTIMATED_MCP_DEFAULT_SERVER_BYTES;
    }
  }

  const historyAndInboxBytes =
    Math.max(0, input.contextViewBytes?.inboxViewBytes ?? 0) +
    inputPartition.remainderBytes;

  const system_instructions_tokens = estimateTokensFromBytes(systemBytes);
  const memory_tokens = estimateTokensFromBytes(memoryBytes);
  const skills_tokens = estimateTokensFromBytes(skillsBytes);
  const mcp_tools_tokens = estimateTokensFromBytes(mcpBytes);
  const history_and_inbox_tokens =
    estimateTokensFromBytes(historyAndInboxBytes);
  const total_estimated_tokens =
    system_instructions_tokens +
    memory_tokens +
    skills_tokens +
    mcp_tools_tokens +
    history_and_inbox_tokens;

  return Object.freeze({
    system_instructions_tokens,
    memory_tokens,
    skills_tokens,
    mcp_tools_tokens,
    history_and_inbox_tokens,
    total_estimated_tokens,
    method: "char_estimate_v1",
    estimated: true,
  });
}

/**
 * Convenience helper for RemoteRuntimeProvider: returns an estimated context
 * breakdown when either Context View byte totals or mounted skills exist.
 */
export function buildRunStartEstimatedContextBreakdown(
  sessionOptions: {
    readonly base_instructions?: string;
    readonly developer_instructions?: string;
  },
  resources: {
    currentContextViewByteSummary?(): ContextViewByteSummary | undefined;
    mountedSkills?(): readonly EstimatedContextSkillSource[];
  },
  mcpServers: readonly EstimatedContextMcpServerSource[] | undefined,
  inputText: string | undefined,
): EstimatedContextBreakdown | undefined {
  const contextViewBytes = resources.currentContextViewByteSummary?.();
  const skills = resources.mountedSkills?.();
  if (contextViewBytes === undefined && skills === undefined) return undefined;
  return computeEstimatedContextBreakdown({
    baseInstructions: sessionOptions.base_instructions,
    developerInstructions: sessionOptions.developer_instructions,
    ...(contextViewBytes ? { contextViewBytes } : {}),
    ...(skills ? { skills } : {}),
    ...(mcpServers ? { mcpServers } : {}),
    ...(inputText ? { inputText } : {}),
  });
}
