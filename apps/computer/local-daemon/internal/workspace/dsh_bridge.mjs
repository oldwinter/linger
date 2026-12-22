/**
 * @lingerx/dsh-bridge - Lightweight Cordis bridge plugin for DeepSeek Harness (dsh).
 *
 * Mounted solely via declarative `--patch` overlays by the LingerX Local Computer Daemon:
 * 1. Subscribes to `agent/assistant-stream` (start / chunk / end) to push token-by-token
 *    ACP `session/update` text and reasoning deltas over stdio with strict idempotent
 *    deduplication against committed `assistant/message` notifications and automatic
 *    fallback to committed updates if future dsh versions change internal event shapes.
 * 2. Registers a fail-closed `tools/pre-execute` policy interceptor (plus monotonic
 *    `ctx.tools.addGuard` when available) that always blocks agent-initiated
 *    `plugin_manager` calls and, when `readOnlySweep` is enabled, hard-denies all file
 *    writes, command execution, plugin management, mutating tools, and non-read-only
 *    external MCP calls with structured error codes and reasons.
 * 3. Strictly preserves stdout purity: diagnostics go only to stderr (never stdout).
 */

import { Buffer } from "node:buffer";
import { StringDecoder } from "node:string_decoder";

export const name = "lingerx-dsh-bridge";
export const BRIDGE_PACKAGE_NAME = "@lingerx/dsh-bridge";
export const BRIDGE_VERSION = "1.0.0";
export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_READY_METHOD = "lingerx/bridge_ready";

const STDOUT_WRAPPED_SYMBOL = Symbol.for("lingerx.dshBridge.stdoutWrapped");
const MAX_DEDUP_RECORDS = 256;
const MAX_ACTIVE_SESSIONS = 64;

/** Built-in DeepSeek Harness tools proven to be strictly read-only. */
export const READ_ONLY_ALLOWED_TOOLS = Object.freeze(
  new Set([
    "read",
    "read_image",
    "glob",
    "grep",
    "skill",
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
    "session_search",
    "session_event_search",
    "session_trace",
    "session_event_trace",
    "session_event_read",
    "list_agents",
    "list_host",
    "list_subagent_models",
    "get_goal",
    "team_task_list",
    "team_task_get",
    "schedule_list",
    "schedule_view",
    "user_terminal_list",
    "user_terminal_read",
    "timeline_tree",
    "timeline_tasks",
    "timeline_read",
  ]),
);

const WRITE_FILE_TOOLS = Object.freeze(
  new Set([
    "write",
    "edit",
    "apply_patch",
    "str_replace_editor",
    "document_render",
    "document_convert",
    "document_recalculate",
    "enter_worktree",
    "exit_worktree",
    "delete_file",
    "move_file",
    "mkdir",
    "rm",
  ]),
);

const EXEC_COMMAND_TOOLS = Object.freeze(
  new Set([
    "bash",
    "pwsh",
    "shell",
    "exec",
    "run_code",
    "cua_run_code",
    "terminal_open",
    "terminal_send",
    "terminal_signal",
    "terminal_close",
    "job_kill",
    "subagent",
    "subagent_fork",
    "workflow",
    "ralph",
    "load_workspace_dependencies",
  ]),
);

const MUTATING_OR_NETWORK_TOOLS = Object.freeze(
  new Set([
    "web_search",
    "web_fetch",
    "send_message",
    "session_send_message",
    "interrupt_agent",
    "schedule_create",
    "schedule_edit",
    "create_goal",
    "update_goal",
    "team_task_create",
    "team_task_update",
    "timeline_reply",
    "ask_user_question",
    "todo_write",
    "present",
  ]),
);

function writeStderr(message) {
  try {
    process.stderr.write(`[lingerx-dsh-bridge] ${String(message)}\n`);
  } catch {
    // Never throw from diagnostic logging and never fall back to stdout.
  }
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeToolName(exec) {
  if (!isPlainRecord(exec)) return "";
  if (typeof exec.name === "string" && exec.name.trim() !== "") {
    return exec.name.trim();
  }
  if (
    isPlainRecord(exec.definition) &&
    typeof exec.definition.name === "string"
  ) {
    return exec.definition.name.trim();
  }
  return "";
}

function isPluginManagerTool(lowerName) {
  return (
    lowerName === "plugin_manager" ||
    lowerName === "tool-plugin-manager" ||
    lowerName.startsWith("plugin_manager:") ||
    lowerName.startsWith("tool-plugin-manager:")
  );
}

function isExternalMcpTool(exec, lowerName) {
  if (lowerName.startsWith("mcp__") || lowerName.includes("__")) {
    return true;
  }
  if (isPlainRecord(exec?.definition)) {
    const originName = exec.definition.origin?.name;
    if (typeof originName === "string") {
      const lowerOrigin = originName.toLowerCase();
      if (lowerOrigin.startsWith("mcp__") || lowerOrigin.includes("__")) {
        return true;
      }
    }
  }
  return false;
}

function extractMcpAnnotations(exec) {
  if (!isPlainRecord(exec)) return undefined;
  const candidates = [
    exec.definition?.annotations,
    exec.definition?.origin?.annotations,
    exec.schema?.annotations,
    exec.annotations,
  ];
  for (const candidate of candidates) {
    if (isPlainRecord(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isVerifiedReadOnlyMcpTool(exec, toolName, config) {
  if (config?.denyAllExternalMcp === true) {
    return false;
  }
  const allowlist = Array.isArray(config?.allowedReadOnlyMcpTools)
    ? config.allowedReadOnlyMcpTools
    : [];
  if (allowlist.includes(toolName)) {
    return true;
  }
  const annotations = extractMcpAnnotations(exec);
  if (!annotations) {
    return false;
  }
  return (
    annotations.readOnlyHint === true &&
    annotations.destructiveHint !== true &&
    annotations.openWorldHint !== true
  );
}

function makeDenial(code, reason) {
  return {
    kind: "deny",
    reason,
    info: {
      name: "LingerxPolicyDenied",
      code,
      reason,
    },
  };
}

/**
 * Evaluate a pending tool call against LingerX's hard security policy.
 * Returns a `{ kind: 'deny', reason, info }` decision when blocked, or
 * `undefined` when the call may proceed to the next policy layer.
 */
export function evaluateToolPolicy(exec, config = {}) {
  const toolName = normalizeToolName(exec);
  const lower = toolName.toLowerCase();
  const blockPluginManager = config?.blockPluginManager !== false;

  if (blockPluginManager && isPluginManagerTool(lower)) {
    return makeDenial(
      "PLUGIN_MANAGER_BLOCKED",
      `Tool "${toolName}" is blocked because extension management is restricted to LingerX Settings.`,
    );
  }

  if (config?.readOnlySweep !== true) {
    return undefined;
  }

  if (toolName === "") {
    return makeDenial(
      "READ_ONLY_SWEEP_TOOL_DENIED",
      "Read-only sweep denied a tool call with an empty or unrecognized tool name.",
    );
  }

  if (isPluginManagerTool(lower) || lower === "plugin_market") {
    return makeDenial(
      "PLUGIN_MANAGER_BLOCKED",
      `Read-only sweep denied plugin management tool "${toolName}".`,
    );
  }

  if (WRITE_FILE_TOOLS.has(lower)) {
    return makeDenial(
      "READ_ONLY_SWEEP_WRITE_DENIED",
      `Read-only sweep denied file mutation tool "${toolName}".`,
    );
  }

  if (EXEC_COMMAND_TOOLS.has(lower)) {
    return makeDenial(
      "READ_ONLY_SWEEP_EXEC_DENIED",
      `Read-only sweep denied command or code execution tool "${toolName}".`,
    );
  }

  if (MUTATING_OR_NETWORK_TOOLS.has(lower)) {
    return makeDenial(
      "READ_ONLY_SWEEP_MUTATION_DENIED",
      `Read-only sweep denied mutating or outbound tool "${toolName}".`,
    );
  }

  if (isExternalMcpTool(exec, lower)) {
    if (isVerifiedReadOnlyMcpTool(exec, toolName, config)) {
      return undefined;
    }
    return makeDenial(
      "READ_ONLY_SWEEP_MCP_WRITE_DENIED",
      `Read-only sweep denied non-read-only external MCP tool "${toolName}".`,
    );
  }

  if (READ_ONLY_ALLOWED_TOOLS.has(lower)) {
    return undefined;
  }

  return makeDenial(
    "READ_ONLY_SWEEP_TOOL_DENIED",
    `Read-only sweep denied unrecognized or non-read-only tool "${toolName}".`,
  );
}

function resolveSessionIdFromPayload(payload) {
  if (!isPlainRecord(payload)) return "";
  const candidates = [
    payload.agent?.session?.id,
    payload.agent?.session?.header?.id,
    payload.agent?.id,
    payload.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return "";
}

function resolveSessionIdFromSession(session) {
  if (!isPlainRecord(session)) return "";
  const candidates = [session.header?.id, session.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return "";
}

function stepKey(sessionId, turn, step) {
  if (Number.isFinite(turn) && Number.isFinite(step)) {
    return `${sessionId}\0${turn}\0${step}`;
  }
  return "";
}

function attemptRecordKey(sessionId, attemptId) {
  if (
    typeof sessionId === "string" &&
    sessionId !== "" &&
    typeof attemptId === "string" &&
    attemptId !== ""
  ) {
    return `${sessionId}\0${attemptId}`;
  }
  return "";
}

function dedupChannelKey(sessionId, messageId, channel) {
  if (
    typeof sessionId === "string" &&
    sessionId !== "" &&
    typeof messageId === "string" &&
    messageId !== "" &&
    (channel === "text" || channel === "reasoning")
  ) {
    return `${sessionId}\0${messageId}\0${channel}`;
  }
  return "";
}

function trimMapToMax(map, maxSize) {
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function consumePrefix(remaining, committed) {
  if (remaining.length === 0) {
    return { action: "pass", nextRemaining: "" };
  }
  if (committed === remaining) {
    return { action: "drop", nextRemaining: "" };
  }
  if (remaining.startsWith(committed)) {
    return { action: "drop", nextRemaining: remaining.slice(committed.length) };
  }
  if (committed.startsWith(remaining)) {
    return {
      action: "replace",
      text: committed.slice(remaining.length),
      nextRemaining: "",
    };
  }
  // If committed content diverged completely after streaming, keep committed
  // text intact without repeating an exact match, and clear remaining state.
  return { action: "pass", nextRemaining: "" };
}

/**
 * Create the single-layer streaming & idempotent commit-deduplication
 * controller keyed strictly by `(session, attempt, message, channel)`.
 *
 * @param {(notification: object) => void} emitNotification - Writes one ACP
 *   JSON-RPC `session/update` frame directly to the raw stdout sink.
 */
export function createStreamDedupController(emitNotification) {
  /** Active attempt keyed by sessionId. */
  const activeBySession = new Map();
  /** Active attempts keyed by `${sessionId}\0${attemptId}`. */
  const attemptsByKey = new Map();
  /** Most recent attempt keyed by `${sessionId}\0${turn}\0${step}`. */
  const attemptsByStep = new Map();
  /** Bound commit deduplication state keyed by `${sessionId}\0${messageId}\0${channel}`. */
  const dedupByMessageChannel = new Map();

  function recordAttempt(sessionId, attempt) {
    activeBySession.set(sessionId, attempt);
    trimMapToMax(activeBySession, MAX_ACTIVE_SESSIONS);
    const aKey = attemptRecordKey(sessionId, attempt.attemptId);
    if (aKey !== "") {
      attemptsByKey.set(aKey, attempt);
      trimMapToMax(attemptsByKey, MAX_DEDUP_RECORDS);
    }
    const sKey = stepKey(sessionId, attempt.turn, attempt.step);
    if (sKey !== "") {
      attemptsByStep.set(sKey, attempt);
      trimMapToMax(attemptsByStep, MAX_DEDUP_RECORDS);
    }
  }

  function deleteAttempt(sessionId, attempt) {
    if (!attempt) return;
    if (activeBySession.get(sessionId) === attempt) {
      activeBySession.delete(sessionId);
    }
    const aKey = attemptRecordKey(sessionId, attempt.attemptId);
    if (aKey !== "" && attemptsByKey.get(aKey) === attempt) {
      attemptsByKey.delete(aKey);
    }
    const sKey = stepKey(sessionId, attempt.turn, attempt.step);
    if (sKey !== "" && attemptsByStep.get(sKey) === attempt) {
      attemptsByStep.delete(sKey);
    }
    for (const [k, rec] of dedupByMessageChannel.entries()) {
      if (
        k.startsWith(`${sessionId}\0`) &&
        rec.attemptId === attempt.attemptId
      ) {
        dedupByMessageChannel.delete(k);
      }
    }
  }

  function clearSession(sessionId) {
    if (!sessionId) return;
    activeBySession.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of attemptsByKey.keys()) {
      if (key.startsWith(prefix)) attemptsByKey.delete(key);
    }
    for (const key of attemptsByStep.keys()) {
      if (key.startsWith(prefix)) attemptsByStep.delete(key);
    }
    for (const key of dedupByMessageChannel.keys()) {
      if (key.startsWith(prefix)) dedupByMessageChannel.delete(key);
    }
  }

  function clearAll() {
    activeBySession.clear();
    attemptsByKey.clear();
    attemptsByStep.clear();
    dedupByMessageChannel.clear();
  }

  function handleAssistantStream(payload) {
    try {
      if (!isPlainRecord(payload) || !isPlainRecord(payload.frame)) {
        return false;
      }
      const sessionId = resolveSessionIdFromPayload(payload);
      if (sessionId === "") {
        return false;
      }
      const frame = payload.frame;
      if (typeof frame.type !== "string") {
        return false;
      }

      if (frame.type === "start") {
        if (typeof frame.attemptId !== "string" || frame.attemptId === "") {
          return false;
        }
        const attempt = {
          attemptId: frame.attemptId,
          messageId: typeof frame.messageId === "string" ? frame.messageId : "",
          turn: typeof frame.turn === "number" ? frame.turn : NaN,
          step: typeof frame.step === "number" ? frame.step : NaN,
          streamedText: "",
          streamedReasoning: "",
          textSeq: 0,
          reasoningSeq: 0,
          ended: false,
          boundToCommit: false,
        };
        recordAttempt(sessionId, attempt);
        return true;
      }

      if (frame.type === "chunk") {
        if (
          !isPlainRecord(frame.chunk) ||
          typeof frame.chunk.type !== "string"
        ) {
          return false;
        }
        const hasAttemptId =
          typeof frame.attemptId === "string" && frame.attemptId !== "";
        let attempt = hasAttemptId
          ? attemptsByKey.get(attemptRecordKey(sessionId, frame.attemptId))
          : activeBySession.get(sessionId);
        if (!attempt) {
          if (!hasAttemptId) {
            return false;
          }
          attempt = {
            attemptId: frame.attemptId,
            messageId:
              typeof frame.messageId === "string" ? frame.messageId : "",
            turn: typeof frame.turn === "number" ? frame.turn : NaN,
            step: typeof frame.step === "number" ? frame.step : NaN,
            streamedText: "",
            streamedReasoning: "",
            textSeq: 0,
            reasoningSeq: 0,
            ended: false,
            boundToCommit: false,
          };
          recordAttempt(sessionId, attempt);
        }

        const chunk = frame.chunk;
        if (chunk.type === "text-delta") {
          if (typeof chunk.text !== "string" || chunk.text.length === 0) {
            return true;
          }
          attempt.streamedText += chunk.text;
          const lingerxMeta = {
            stream: true,
            attemptId: attempt.attemptId,
            channel: "text",
            seq: attempt.textSeq++,
          };
          if (Number.isFinite(attempt.turn)) lingerxMeta.turn = attempt.turn;
          if (Number.isFinite(attempt.step)) lingerxMeta.step = attempt.step;
          emitNotification({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: chunk.text },
                _meta: { lingerx: lingerxMeta },
              },
            },
          });
          return true;
        }

        if (chunk.type === "reasoning-delta") {
          if (typeof chunk.text !== "string" || chunk.text.length === 0) {
            return true;
          }
          attempt.streamedReasoning += chunk.text;
          const lingerxMeta = {
            stream: true,
            attemptId: attempt.attemptId,
            channel: "reasoning",
            seq: attempt.reasoningSeq++,
          };
          if (Number.isFinite(attempt.turn)) lingerxMeta.turn = attempt.turn;
          if (Number.isFinite(attempt.step)) lingerxMeta.step = attempt.step;
          emitNotification({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: chunk.text },
                _meta: { lingerx: lingerxMeta },
              },
            },
          });
          return true;
        }

        // Known non-text stream chunks (block-start, block-end, tool-call-delta,
        // usage, finish) and unrecognized future chunks are safely ignored.
        return true;
      }

      if (frame.type === "end") {
        const hasAttemptId =
          typeof frame.attemptId === "string" && frame.attemptId !== "";
        const attempt = hasAttemptId
          ? attemptsByKey.get(attemptRecordKey(sessionId, frame.attemptId))
          : activeBySession.get(sessionId);
        if (attempt) {
          attempt.ended = true;
          const outcomeKind = isPlainRecord(frame.outcome)
            ? frame.outcome.kind
            : undefined;
          if (
            outcomeKind === "abandoned" ||
            outcomeKind === "cancelled" ||
            outcomeKind === "canceled" ||
            outcomeKind === "error" ||
            outcomeKind === "aborted"
          ) {
            deleteAttempt(sessionId, attempt);
          } else if (outcomeKind === "committed" && attempt.boundToCommit) {
            if (activeBySession.get(sessionId) === attempt) {
              activeBySession.delete(sessionId);
            }
            const aKey = attemptRecordKey(sessionId, attempt.attemptId);
            if (aKey !== "" && attemptsByKey.get(aKey) === attempt) {
              attemptsByKey.delete(aKey);
            }
          }
        }
        return true;
      }

      return false;
    } catch (error) {
      writeStderr(`assistant-stream handler fallback: ${String(error)}`);
      return false;
    }
  }

  function handleSessionEvent(session, event) {
    try {
      if (!isPlainRecord(event) || typeof event.type !== "string") {
        return;
      }
      const sessionId = resolveSessionIdFromSession(session);
      if (sessionId === "") {
        return;
      }
      if (
        event.type === "turn/cancelled" ||
        event.type === "turn/canceled" ||
        event.type === "turn/aborted" ||
        event.type === "session/closed" ||
        event.type === "session/disposed"
      ) {
        clearSession(sessionId);
        return;
      }
      if (event.type !== "assistant/message") {
        return;
      }
      const data = isPlainRecord(event.data) ? event.data : undefined;
      const message = isPlainRecord(data?.message) ? data.message : undefined;
      const messageId = typeof message?.id === "string" ? message.id : "";
      if (messageId === "") {
        return;
      }

      const turn = typeof data?.turn === "number" ? data.turn : NaN;
      const step = typeof data?.step === "number" ? data.step : NaN;
      const explicitAttemptId =
        typeof data?.attemptId === "string" && data.attemptId !== ""
          ? data.attemptId
          : typeof message?.attemptId === "string" && message.attemptId !== ""
            ? message.attemptId
            : "";
      const sKey = stepKey(sessionId, turn, step);
      let attempt;
      if (explicitAttemptId !== "") {
        // Strict explicit attempt matching: if a late commit arrives for a
        // cancelled or unknown attemptId, NEVER fall back to another retry
        // active on the same (turn, step), or we would steal the retry's
        // dedup record and duplicate its final committed output.
        attempt = attemptsByKey.get(
          attemptRecordKey(sessionId, explicitAttemptId),
        );
        if (!attempt) {
          return;
        }
      } else {
        if (sKey !== "") {
          attempt = attemptsByStep.get(sKey);
        }
        if (!attempt) {
          const active = activeBySession.get(sessionId);
          if (active && !active.boundToCommit) {
            const turnMatches =
              !Number.isFinite(turn) ||
              !Number.isFinite(active.turn) ||
              active.turn === turn;
            const stepMatches =
              !Number.isFinite(step) ||
              !Number.isFinite(active.step) ||
              active.step === step;
            if (turnMatches && stepMatches) {
              attempt = active;
            }
          }
        }
      }

      if (!attempt || attempt.boundToCommit) {
        return;
      }
      if (
        typeof attempt.messageId === "string" &&
        attempt.messageId !== "" &&
        attempt.messageId !== messageId
      ) {
        return;
      }
      attempt.boundToCommit = true;
      if (sKey !== "" && attemptsByStep.get(sKey) === attempt) {
        attemptsByStep.delete(sKey);
      }
      const aKey = attemptRecordKey(sessionId, attempt.attemptId);
      if (aKey !== "" && attemptsByKey.get(aKey) === attempt) {
        attemptsByKey.delete(aKey);
      }
      if (activeBySession.get(sessionId) === attempt) {
        activeBySession.delete(sessionId);
      }

      if (attempt.streamedText.length > 0) {
        const textKey = dedupChannelKey(sessionId, messageId, "text");
        dedupByMessageChannel.set(textKey, {
          attemptId: attempt.attemptId,
          remaining: attempt.streamedText,
        });
        trimMapToMax(dedupByMessageChannel, MAX_DEDUP_RECORDS);
      }
      if (attempt.streamedReasoning.length > 0) {
        const reasonKey = dedupChannelKey(sessionId, messageId, "reasoning");
        dedupByMessageChannel.set(reasonKey, {
          attemptId: attempt.attemptId,
          remaining: attempt.streamedReasoning,
        });
        trimMapToMax(dedupByMessageChannel, MAX_DEDUP_RECORDS);
      }
    } catch (error) {
      writeStderr(`session-event dedup fallback: ${String(error)}`);
    }
  }

  function reconcileCommittedChunk(sessionId, messageId, updateType, text) {
    const channel =
      updateType === "agent_thought_chunk"
        ? "reasoning"
        : updateType === "agent_message_chunk"
          ? "text"
          : "";
    const key = dedupChannelKey(sessionId, messageId, channel);
    if (key === "") {
      return { action: "pass" };
    }
    const record = dedupByMessageChannel.get(key);
    if (!record) {
      return { action: "pass" };
    }

    const outcome = consumePrefix(record.remaining, text);
    record.remaining = outcome.nextRemaining;
    if (record.remaining.length === 0) {
      dedupByMessageChannel.delete(key);
    }
    return { ...outcome, attemptId: record.attemptId, channel };
  }

  return {
    handleAssistantStream,
    handleSessionEvent,
    reconcileCommittedChunk,
    clearSession,
    clearAll,
  };
}

/**
 * Filter a single complete NDJSON line produced by dsh-acp through the
 * single-layer deduplication controller. Returns:
 * - `null` when the line should be suppressed as an already-streamed duplicate;
 * - a replacement NDJSON line (without trailing `\n`) when only an unstreamed
 *   tail needs to be emitted;
 * - the original `line` unchanged for all other frames.
 */
export function filterAcpOutputLine(line, controller) {
  if (
    typeof line !== "string" ||
    line.length === 0 ||
    line[0] !== "{" ||
    !line.includes('"session/update"')
  ) {
    return line;
  }
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.jsonrpc !== "2.0" ||
    parsed.method !== "session/update" ||
    !isPlainRecord(parsed.params) ||
    !isPlainRecord(parsed.params.update)
  ) {
    return line;
  }
  const sessionId =
    typeof parsed.params.sessionId === "string" ? parsed.params.sessionId : "";
  const update = parsed.params.update;
  if (
    isPlainRecord(update._meta) &&
    (update._meta.lingerxStream === true ||
      (isPlainRecord(update._meta.lingerx) &&
        update._meta.lingerx.stream === true))
  ) {
    return line;
  }
  if (
    update.sessionUpdate !== "agent_message_chunk" &&
    update.sessionUpdate !== "agent_thought_chunk"
  ) {
    return line;
  }
  if (
    !isPlainRecord(update.content) ||
    update.content.type !== "text" ||
    typeof update.content.text !== "string"
  ) {
    return line;
  }
  const messageId =
    typeof update.messageId === "string" ? update.messageId : "";
  const decision = controller.reconcileCommittedChunk(
    sessionId,
    messageId,
    update.sessionUpdate,
    update.content.text,
  );
  if (decision.action === "drop") {
    return null;
  }
  if (decision.action === "replace") {
    const existingMeta = isPlainRecord(update._meta) ? update._meta : {};
    const rewritten = {
      ...parsed,
      params: {
        ...parsed.params,
        update: {
          ...update,
          content: {
            ...update.content,
            text: decision.text,
          },
          _meta: {
            ...existingMeta,
            lingerx: {
              deduped: true,
              attemptId: decision.attemptId,
              channel: decision.channel,
            },
          },
        },
      },
    };
    return JSON.stringify(rewritten);
  }
  return line;
}

function isInitializeSuccessResponseLine(line) {
  if (
    typeof line !== "string" ||
    line.length === 0 ||
    line[0] !== "{" ||
    !line.includes('"result"')
  ) {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  return (
    isPlainRecord(parsed) &&
    parsed.jsonrpc === "2.0" &&
    (parsed.id === 1 || parsed.id === "1") &&
    Object.prototype.hasOwnProperty.call(parsed, "result") &&
    !parsed.error
  );
}

/**
 * Wrap a writable stream (production `process.stdout` or a test sink) so
 * `dsh-acp` NDJSON frames pass through `filterAcpOutputLine` (when dedup is
 * enabled), emit the live `lingerx/bridge_ready` handshake frame immediately
 * after `initialize` completes, and allow bridge-owned streaming frames to
 * write directly to the underlying raw write function.
 */
export function installStdoutDeduplicator(
  stream,
  controller,
  options = undefined,
) {
  const rawWrite = stream.write.bind(stream);
  const decoder = new StringDecoder("utf8");
  const getHandshakeFrame =
    typeof options?.getHandshakeFrame === "function"
      ? options.getHandshakeFrame
      : undefined;
  const dedupEnabled = options?.dedupEnabled !== false;
  let pending = "";
  let emittedAfterInit = false;

  const emitRawFrame = (notification) => {
    try {
      const serialized = JSON.stringify(notification);
      if (typeof serialized !== "string" || serialized.includes("\n")) {
        return;
      }
      rawWrite(`${serialized}\n`);
    } catch (error) {
      writeStderr(`emit bridge frame failed: ${String(error)}`);
    }
  };

  if (stream[STDOUT_WRAPPED_SYMBOL]) {
    return {
      emitRawFrame,
      restore() {},
    };
  }

  const wrappedWrite = function wrappedStdoutWrite(chunk, encoding, callback) {
    const cb =
      typeof encoding === "function"
        ? encoding
        : typeof callback === "function"
          ? callback
          : undefined;
    const enc = typeof encoding === "string" ? encoding : undefined;

    let text;
    if (typeof chunk === "string") {
      text =
        enc && enc !== "utf8" && enc !== "utf-8"
          ? Buffer.from(chunk, enc).toString("utf8")
          : chunk;
    } else if (Buffer.isBuffer(chunk)) {
      text = decoder.write(chunk);
    } else if (ArrayBuffer.isView(chunk)) {
      text = decoder.write(
        Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
    } else {
      return rawWrite(chunk, encoding, callback);
    }

    pending += text;
    let newlineIndex = pending.indexOf("\n");
    if (newlineIndex === -1) {
      if (cb) cb();
      return true;
    }

    let out = "";
    while (newlineIndex !== -1) {
      const rawLine = pending.slice(0, newlineIndex);
      pending = pending.slice(newlineIndex + 1);
      const lineWithoutCr = rawLine.endsWith("\r")
        ? rawLine.slice(0, -1)
        : rawLine;
      const filtered = dedupEnabled
        ? filterAcpOutputLine(lineWithoutCr, controller)
        : lineWithoutCr;
      if (filtered !== null) {
        out += `${filtered}\n`;
      }
      if (
        !emittedAfterInit &&
        getHandshakeFrame &&
        isInitializeSuccessResponseLine(lineWithoutCr)
      ) {
        const hs = getHandshakeFrame();
        if (hs) {
          try {
            const hsLine = JSON.stringify(hs);
            if (typeof hsLine === "string" && !hsLine.includes("\n")) {
              out += `${hsLine}\n`;
              emittedAfterInit = true;
            }
          } catch (error) {
            writeStderr(`serialize bridge handshake failed: ${String(error)}`);
          }
        }
      }
      newlineIndex = pending.indexOf("\n");
    }

    if (out.length === 0) {
      if (cb) cb();
      return true;
    }
    return cb ? rawWrite(out, "utf8", cb) : rawWrite(out, "utf8");
  };

  stream[STDOUT_WRAPPED_SYMBOL] = true;
  stream.write = wrappedWrite;

  const restore = () => {
    if (pending.length > 0) {
      const trailing = pending + decoder.end();
      pending = "";
      if (trailing.length > 0) {
        rawWrite(trailing, "utf8");
      }
    }
    if (stream.write === wrappedWrite) {
      stream.write = rawWrite;
    }
    delete stream[STDOUT_WRAPPED_SYMBOL];
  };

  return { emitRawFrame, restore };
}

/**
 * Cordis plugin entrypoint mounted via `--patch`.
 *
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - Declarative overlay configuration:
 *   - `streamDeltas` (default `true`): subscribe to `agent/assistant-stream`
 *   - `readOnlySweep` (default `false`): enable hard read-only tool interception
 *   - `blockPluginManager` (default `true`): block agent-invoked `plugin_manager`
 *   - `denyAllExternalMcp` (default `false`): deny all external MCP tools in read-only sweep
 *   - `allowedReadOnlyMcpTools` (default `[]`): explicit read-only MCP allowlist
 *   - `bridgeNonce` (optional string): per-process cryptographic handshake nonce
 *   - `stdoutStream` (internal test override; defaults to `process.stdout`)
 */
export function apply(ctx, config = {}) {
  const effectiveConfig = isPlainRecord(config) ? config : {};
  const streamDeltas = effectiveConfig.streamDeltas !== false;
  const readOnlySweep = effectiveConfig.readOnlySweep === true;
  const blockPluginManager = effectiveConfig.blockPluginManager !== false;
  const bridgeNonce =
    typeof effectiveConfig.bridgeNonce === "string"
      ? effectiveConfig.bridgeNonce
      : "";
  const targetStream = effectiveConfig.stdoutStream ?? process.stdout;

  let emitRawFrame = () => {};
  let restoreStdout = () => {};
  const controller = createStreamDedupController((notification) => {
    emitRawFrame(notification);
  });

  let preExecuteRegistered = false;
  let toolsGuardRegistered = false;
  let registrationError = "";

  const buildHandshakeFrame = () => ({
    jsonrpc: "2.0",
    method: BRIDGE_READY_METHOD,
    params: {
      package: BRIDGE_PACKAGE_NAME,
      bridgeVersion: BRIDGE_VERSION,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      readOnlySweep,
      preExecuteRegistered,
      toolsGuardRegistered,
      blockPluginManager,
      streamDeltas,
      nonce: bridgeNonce,
      ...(registrationError ? { error: registrationError } : {}),
    },
  });

  if (targetStream && typeof targetStream.write === "function") {
    const installed = installStdoutDeduplicator(targetStream, controller, {
      dedupEnabled: streamDeltas,
      getHandshakeFrame: buildHandshakeFrame,
    });
    emitRawFrame = installed.emitRawFrame;
    restoreStdout = installed.restore;
  }

  const disposers = [
    () => {
      controller.clearAll();
      restoreStdout();
    },
  ];

  const registerListener = (eventName, listener) => {
    if (typeof ctx?.on !== "function") {
      return { ok: false, error: "Cordis context missing ctx.on" };
    }
    try {
      const dispose = ctx.on(eventName, listener);
      if (typeof dispose === "function") {
        disposers.push(dispose);
        return { ok: true, error: "" };
      }
      return {
        ok: false,
        error: `ctx.on(${eventName}) did not return a disposer`,
      };
    } catch (error) {
      const msg = String(error);
      writeStderr(`failed to subscribe to ${eventName}: ${msg}`);
      return { ok: false, error: msg };
    }
  };

  if (typeof ctx?.on !== "function") {
    registrationError = "Cordis context missing ctx.on";
    writeStderr("Cordis context missing ctx.on; bridge hooks skipped safely.");
    emitRawFrame(buildHandshakeFrame());
    return;
  }

  if (streamDeltas) {
    registerListener("agent/assistant-stream", (payload) => {
      controller.handleAssistantStream(payload);
    });
    registerListener("session/event", (session, event) => {
      controller.handleSessionEvent(session, event);
    });
    registerListener("agent/disposed", (payload) => {
      controller.clearSession(resolveSessionIdFromPayload(payload));
    });
  }

  const preExecResult = registerListener(
    "tools/pre-execute",
    async (exec, next) => {
      try {
        const denial = evaluateToolPolicy(exec, effectiveConfig);
        if (denial !== undefined) {
          return denial;
        }
      } catch (error) {
        if (readOnlySweep) {
          return makeDenial(
            "READ_ONLY_SWEEP_POLICY_ERROR",
            `Read-only sweep failed closed after policy evaluation error: ${String(error)}`,
          );
        }
        writeStderr(`pre-execute policy error: ${String(error)}`);
      }
      return typeof next === "function" ? next() : { kind: "allow" };
    },
  );
  preExecuteRegistered = preExecResult.ok;
  if (!preExecResult.ok) {
    registrationError = preExecResult.error;
  }

  // Defense-in-depth: also register a monotonic tool guard when the host
  // exposes ctx.tools.addGuard so listener ordering can never bypass denial.
  try {
    const toolsService =
      typeof ctx.get === "function" ? ctx.get("tools") : ctx.tools;
    if (toolsService && typeof toolsService.addGuard === "function") {
      const removeGuard = toolsService.addGuard((exec) => {
        const denial = evaluateToolPolicy(exec, effectiveConfig);
        if (!denial) return undefined;
        return { reason: denial.reason, info: denial.info };
      });
      if (typeof removeGuard === "function") {
        disposers.push(removeGuard);
        toolsGuardRegistered = true;
      }
    }
  } catch (error) {
    writeStderr(
      `optional tools.addGuard registration skipped: ${String(error)}`,
    );
  }

  // Emit live bridge readiness proof frame over ACP JSON-RPC stdout (and re-emit
  // right after the initialize response via the stdout wrapper so the parent
  // process deterministically observes it before session/prompt).
  emitRawFrame(buildHandshakeFrame());

  const cleanup = () => {
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn?.();
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
  };

  if (typeof ctx.effect === "function") {
    try {
      ctx.effect(() => cleanup, "lingerx.dsh-bridge");
    } catch {
      // Ignore if host Cordis context does not accept effect labels.
    }
  }
}

export default {
  name,
  apply,
};
