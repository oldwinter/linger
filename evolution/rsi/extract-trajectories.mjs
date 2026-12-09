import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createRedactionStats,
  finalizeRedactionStats,
  redactString,
  redactValue,
} from "./redact.mjs";

export const SCHEMA_VERSION = 1;
export const DEFAULT_OBS_TRUNC = 20_000;
export const DEFAULT_ARGS_TRUNC = 2_000;
export const DEFAULT_MAX_TRAJECTORY_CHARS = 160_000;

const GRADER_VERDICT_MARKERS = Object.freeze([
  "deterministic_eval_summary",
  "deterministic_eval_result",
  "judge_scope_and_deterministic_status",
  "Judge findings on the rendered result",
  '"passed_count"',
  '"pass_rate"',
  '"test_pass_rate"',
]);

const KNOWN_ROLE_DOMAIN_MAP = Object.freeze([
  { token: "evolver", domain: "linger-evolver" },
  { token: "upstream sync", domain: "upstream-sync" },
  { token: "ui/ux", domain: "ux-auditor" },
  { token: "code reviewer", domain: "code-reviewer" },
  { token: "research analyst", domain: "research-analyst" },
  { token: "ambition", domain: "ambition-bot" },
  { token: "mobile", domain: "mobile-expert" },
  { token: "security", domain: "security-auditor" },
  { token: "perf", domain: "perf-engineer" },
  { token: "architect", domain: "architect" },
  { token: "coordinator", domain: "coordinator" },
  { token: "local-models", domain: "local-models-expert" },
  { token: "pi", domain: "local-models-expert" },
]);

const DAEMON_SIGNAL_PATTERNS = Object.freeze([
  { id: "hook_unmatched", pattern: /hook\.unmatched/i },
  {
    id: "auth_probe_timeout",
    pattern: /auth.*probe.*timeout|authentication_required/i,
  },
  {
    id: "gateway_disconnect",
    pattern: /gateway.*disconnect|connection closed|websocket.*closed/i,
  },
  { id: "quota_rate_limited", pattern: /quota_rate_limited|rate.?limit|429/i },
  {
    id: "model_unavailable",
    pattern: /model_not_offered|model is unavailable/i,
  },
  { id: "context_identity_invalid", pattern: /context_identity_invalid/i },
  { id: "disk_no_space", pattern: /no space left on device/i },
  {
    id: "timeout_aborted",
    pattern: /aborted due to timeout|context deadline exceeded/i,
  },
]);

function clipText(value, limit) {
  const text =
    value === null || value === undefined
      ? ""
      : String(value).replace(/\0/g, "");
  if (!limit || limit <= 0 || text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...(+${text.length - limit} chars truncated)`;
}

function stableHash(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

export function slugify(value, fallback = "item") {
  const ascii = String(value ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length >= 2) {
    return ascii.slice(0, 48);
  }
  return `${fallback}-${stableHash(value ?? fallback).slice(0, 8)}`;
}

export function normalizeDomainSlug(agentName, agentType = "", actorId = "") {
  const raw = String(agentName ?? "").trim();
  const lower = raw.toLowerCase();
  for (const entry of KNOWN_ROLE_DOMAIN_MAP) {
    if (lower.includes(entry.token)) {
      return entry.domain;
    }
  }
  if (agentType === "anotherme" || lower === "linger") {
    return "linger-core";
  }
  const ascii = raw
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii.length >= 3) {
    return ascii.slice(0, 40);
  }
  if (actorId) {
    return `agent-${stableHash(actorId).slice(0, 8)}`;
  }
  return "general";
}

export function sanitizeForHarness2Context(text) {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }
  let sanitized = text;
  for (const marker of GRADER_VERDICT_MARKERS) {
    if (sanitized.includes(marker)) {
      const safe = marker.includes("_")
        ? marker.replace(/_/g, "-")
        : marker.replace(/\s+/g, "-");
      sanitized = sanitized.split(marker).join(safe);
    }
  }
  return sanitized;
}

export function extractDbUrlFromEnvFile(envFilePath) {
  if (!existsSync(envFilePath)) {
    return null;
  }
  const content = readFileSync(envFilePath, "utf8");
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (key === "TEAMHUB_DATABASE_URL" || key === "DATABASE_URL") {
      let val = trimmed.slice(eqIndex + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val.startsWith("postgres")) {
        return val;
      }
    }
  }
  return null;
}

export function buildTeamHubMetadataSql(sinceIso = null) {
  const runFilter = sinceIso
    ? `WHERE r.created_at >= '${sinceIso.replace(/'/g, "''")}'::timestamptz`
    : "";
  const msgFilter = sinceIso
    ? `WHERE m.created_at >= '${sinceIso.replace(/'/g, "''")}'::timestamptz`
    : "";
  return [
    "BEGIN;",
    "SET TRANSACTION READ ONLY;",
    "SET LOCAL statement_timeout = '120000';",
    "SELECT json_build_object(",
    "  'agents', COALESCE((",
    "    SELECT json_agg(row_to_json(a)) FROM (",
    "      SELECT ar.actor_id, COALESCE(ac.display_name, ar.actor_id) AS display_name,",
    "             ar.agent_management_id, ar.status, ar.local_runtime_type,",
    "             ar.runtime_model, ar.runtime_reasoning_effort, ar.agent_type,",
    "             ar.description, ar.instructions, ar.receives_all_messages,",
    "             ar.inherit_shared_mcps, ar.created_at, ar.updated_at",
    "      FROM public.agent_registrations ar",
    "      LEFT JOIN public.actors ac ON ac.id = ar.actor_id",
    "      ORDER BY ar.actor_id",
    "    ) a",
    "  ), '[]'::json),",
    "  'rooms', COALESCE((",
    "    SELECT json_agg(row_to_json(rm)) FROM (",
    "      SELECT id, name, description, direct_human_actor_id, direct_agent_actor_id,",
    "             parent_room_id, team_md_raw_markdown, team_md_collaborate_pattern,",
    "             team_md_revision, archived_at, created_at, updated_at",
    "      FROM public.rooms ORDER BY created_at",
    "    ) rm",
    "  ), '[]'::json),",
    "  'skills', COALESCE((",
    "    SELECT json_agg(row_to_json(sk)) FROM (",
    "      SELECT s.skill_id, s.owner_kind, s.name, s.access_scope,",
    "             m.manifest_version, m.description, m.file_count, m.size_bytes,",
    "             m.files, s.created_at",
    "      FROM public.skills s",
    "      LEFT JOIN public.skill_manifests m ON m.manifest_id = s.latest_manifest_id",
    "      ORDER BY s.owner_kind, s.name",
    "    ) sk",
    "  ), '[]'::json),",
    "  'agent_memories', COALESCE((",
    "    SELECT json_agg(row_to_json(am)) FROM (",
    "      SELECT agent_id, revision, document FROM public.agent_memories ORDER BY agent_id",
    "    ) am",
    "  ), '[]'::json),",
    "  'contexts', COALESCE((",
    "    SELECT json_agg(row_to_json(ctx)) FROM (",
    "      SELECT context_key, agent_actor_id, agent_management_id, context_kind,",
    "             task_id, room_id, room_kind, session_provider_kind, session_thread_id,",
    "             terminal_reason, compaction_state, created_at, updated_at",
    "      FROM public.agent_execution_contexts ORDER BY created_at",
    "    ) ctx",
    "  ), '[]'::json),",
    "  'work_items', COALESCE((",
    "    SELECT json_agg(row_to_json(wi)) FROM (",
    "      SELECT id, number, kind, title, description, priority, state, resolution,",
    "             task_execution_generation, task_execution_status, task_execution_reason_code,",
    "             wait_reason, wake_source, external_taint, created_at, updated_at",
    "      FROM public.work_items ORDER BY created_at",
    "    ) wi",
    "  ), '[]'::json),",
    "  'task_attempts', COALESCE((",
    "    SELECT json_agg(row_to_json(ta)) FROM (",
    "      SELECT id, task_id, generation, attempt_number, status, current_input_revision,",
    "             deadline_at, stop_reason_code, created_at, finished_at",
    "      FROM public.task_attempts ORDER BY task_id, generation, attempt_number",
    "    ) ta",
    "  ), '[]'::json),",
    "  'task_input_revisions', COALESCE((",
    "    SELECT json_agg(row_to_json(tir)) FROM (",
    "      SELECT task_id, generation, attempt_id, input_revision, cause,",
    "             source_message_id, created_at",
    "      FROM public.task_input_revisions ORDER BY task_id, generation, input_revision",
    "    ) tir",
    "  ), '[]'::json),",
    "  'task_execution_facts', COALESCE((",
    "    SELECT json_agg(row_to_json(tef)) FROM (",
    "      SELECT id, task_id, generation, execution_revision, fact_kind,",
    "             execution_status, reason_code, caused_by_actor_id, created_at",
    "      FROM public.task_execution_facts ORDER BY task_id, created_at",
    "    ) tef",
    "  ), '[]'::json),",
    "  'task_effects', COALESCE((",
    "    SELECT json_agg(row_to_json(te)) FROM (",
    "      SELECT id, task_id, generation, operation, status, error, created_at, completed_at",
    "      FROM public.task_effects ORDER BY task_id, created_at",
    "    ) te",
    "  ), '[]'::json),",
    "  'decisions', COALESCE((",
    "    SELECT json_agg(row_to_json(d)) FROM (",
    "      SELECT id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id,",
    "             alter_ego_task_id, status, request, answer, result, expires_at,",
    "             decided_at, finished_at, created_at",
    "      FROM public.decisions ORDER BY created_at",
    "    ) d",
    "  ), '[]'::json),",
    "  'runs', COALESCE((",
    "    SELECT json_agg(row_to_json(r)) FROM (",
    "      SELECT run_id, context_key, status, terminal, usage, context_kind, context_id,",
    "             policy_mode, external_taint, attempt_count, cancellation_requested,",
    "             queue_ahead, visibility_title, status_room_id,",
    "             created_at, started_at, finished_at, updated_at",
    `      FROM public.agent_local_runs r ${runFilter}`,
    "      ORDER BY created_at",
    "    ) r",
    "  ), '[]'::json),",
    "  'run_inputs', COALESCE((",
    "    SELECT json_agg(row_to_json(ri)) FROM (",
    "      SELECT lri.run_id, lri.ordinal, lri.relation, ari.input_id, ari.source_kind,",
    "             ari.status, ari.steer_outcome, ari.source_message_id, ari.payload, ari.created_at",
    "      FROM public.agent_local_run_inputs lri",
    "      JOIN public.agent_runtime_inputs ari ON ari.input_id = lri.input_id",
    "      ORDER BY lri.run_id, lri.ordinal",
    "    ) ri",
    "  ), '[]'::json),",
    "  'messages', COALESCE((",
    "    SELECT json_agg(row_to_json(m)) FROM (",
    "      SELECT id, room_id, author_actor_id, body, message_kind, team_protocol,",
    "             local_run_id, card_kind, card_title, human_waiting, continues, created_at",
    `      FROM public.messages m ${msgFilter}`,
    "      ORDER BY created_at",
    "    ) m",
    "  ), '[]'::json)",
    ")::text;",
    "COMMIT;",
  ].join("\n");
}

export function buildTeamHubEventsSql(sinceIso = null) {
  const whereClause = sinceIso
    ? `WHERE created_at >= '${sinceIso.replace(/'/g, "''")}'::timestamptz`
    : "";
  return [
    "BEGIN;",
    "SET TRANSACTION READ ONLY;",
    "SET LOCAL statement_timeout = '180000';",
    "SELECT json_build_object(",
    "  'local_run_id', local_run_id,",
    "  'event_ordinal', event_ordinal,",
    "  'event_type', event_type,",
    "  'outcome', outcome,",
    "  'activity_id', activity_id,",
    "  'message_id', message_id,",
    "  'payload', payload,",
    "  'created_at', created_at",
    ")::text",
    "FROM public.agent_runtime_status_events",
    whereClause,
    "ORDER BY local_run_id, event_ordinal;",
    "COMMIT;",
  ]
    .filter(Boolean)
    .join("\n");
}

function runPsqlJson(psqlUrl, sql) {
  const stdout = execFileSync(
    "psql",
    [
      "--no-psqlrc",
      "--quiet",
      "--tuples-only",
      "--no-align",
      "-v",
      "ON_ERROR_STOP=1",
      psqlUrl,
    ],
    {
      input: sql,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  const line = stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("{") && entry.endsWith("}"));
  if (!line) {
    throw new Error("psql read-only query returned no JSON object");
  }
  return JSON.parse(line);
}

async function streamPsqlEventsByRun(psqlUrl, sinceIso, onRunEvents) {
  const sql = buildTeamHubEventsSql(sinceIso);
  const child = spawn(
    "psql",
    [
      "--no-psqlrc",
      "--quiet",
      "--tuples-only",
      "--no-align",
      "-v",
      "ON_ERROR_STOP=1",
      psqlUrl,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });

  let stderrText = "";
  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });
  child.stdin.on("error", () => {
    // Ignore EPIPE when psql exits early; exitPromise reports the real status.
  });

  child.stdin.end(sql, "utf8");

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });

  let currentRunId = null;
  let currentEvents = [];
  let totalEvents = 0;

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) {
        continue;
      }
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      totalEvents += 1;
      const runId = event.local_run_id;
      if (currentRunId !== null && runId !== currentRunId) {
        await onRunEvents(currentRunId, currentEvents);
        currentEvents = [];
      }
      currentRunId = runId;
      currentEvents.push(event);
    }

    if (currentRunId !== null && currentEvents.length > 0) {
      await onRunEvents(currentRunId, currentEvents);
    }
  } finally {
    rl.close();
  }

  const { code: exitCode, signal } = await exitPromise;

  if (exitCode !== 0) {
    const statusDesc = signal ? `signal ${signal}` : `exit ${exitCode}`;
    throw new Error(
      `psql event stream failed (${statusDesc}): ${stderrText.slice(0, 400)}`,
    );
  }
  return totalEvents;
}

function extractInputText(inputRow) {
  const payload = inputRow?.payload;
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const parts = [];
  if (Array.isArray(payload.segments)) {
    for (const seg of payload.segments) {
      if (seg && typeof seg.content === "string" && seg.content.trim()) {
        parts.push(seg.content.trim());
      }
    }
  }
  if (
    parts.length === 0 &&
    typeof payload.rawMessage === "string" &&
    payload.rawMessage.trim()
  ) {
    parts.push(payload.rawMessage.trim());
  }
  if (parts.length === 0 && payload.notificationRender) {
    parts.push(JSON.stringify(payload.notificationRender));
  }
  return parts.join("\n").trim();
}

function summarizeUsage(usageObj) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    models: [],
  };
  if (!usageObj || typeof usageObj !== "object") {
    return totals;
  }
  const modelSet = new Set();
  for (const entryList of Object.values(usageObj)) {
    const items = Array.isArray(entryList) ? entryList : [entryList];
    for (const item of items) {
      if (!item || typeof item !== "object") {
        continue;
      }
      if (typeof item.model === "string" && item.model.trim()) {
        modelSet.add(item.model.trim());
      }
      const inputVal = Number(item.input ?? item.input_tokens ?? 0);
      const outputVal = Number(item.output ?? item.output_tokens ?? 0);
      const reasoningVal = Number(item.reasoning ?? item.reasoning_tokens ?? 0);
      const cacheReadVal = Number(
        item.cache_read ?? item.cache_read_tokens ?? item.last?.cache_read ?? 0,
      );
      const cacheWriteVal = Number(
        item.cache_write ??
          item.cache_write_tokens ??
          item.last?.cache_write ??
          0,
      );
      if (Number.isFinite(inputVal)) totals.input_tokens += inputVal;
      if (Number.isFinite(outputVal)) totals.output_tokens += outputVal;
      if (Number.isFinite(reasoningVal))
        totals.reasoning_tokens += reasoningVal;
      if (Number.isFinite(cacheReadVal))
        totals.cache_read_tokens += cacheReadVal;
      if (Number.isFinite(cacheWriteVal))
        totals.cache_write_tokens += cacheWriteVal;
    }
  }
  totals.models = [...modelSet].sort();
  return totals;
}

export function extractActivityContent(payload) {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const texts = [];
  if (typeof payload.content === "string" && payload.content.trim()) {
    texts.push(payload.content.trim());
  } else {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") {
        continue;
      }
      if (typeof block.content === "string" && block.content.trim()) {
        texts.push(block.content.trim());
      } else if (typeof block.text === "string" && block.text.trim()) {
        texts.push(block.text.trim());
      }
    }
  }
  if (texts.length === 0) {
    for (const key of ["detail", "error", "message", "stderr", "output"]) {
      if (typeof payload[key] === "string" && payload[key].trim()) {
        texts.push(payload[key].trim());
        break;
      }
    }
  }
  return texts.join("\n");
}

export function classifyToolFailureSignature(toolTitle, toolKind, errorText) {
  const text = String(errorText ?? "");
  if (!text.trim()) {
    return `${toolTitle}:${toolKind || "tool"}:empty_failure`;
  }
  if (/must be an absolute path|path is not absolute/i.test(text)) {
    return `${toolTitle}:relative_path_rejected`;
  }
  if (/--file sends plain text|--file path could not be read/i.test(text)) {
    return "teamhub_cli:message_file_flag_misuse";
  }
  if (/Unknown JSON field:/i.test(text)) {
    return "gh_cli:unknown_json_field";
  }
  if (
    /accepts at most \d+ arg|requires at least \d+ arg|accepts \d+ arg\(s\), received|unknown flag:|unknown shorthand flag/i.test(
      text,
    )
  ) {
    return "cli:arg_count_or_flag_error";
  }
  if (/syntax error near unexpected token/i.test(text)) {
    return "shell:unquoted_path_or_syntax_error";
  }
  if (/cannot kill task.*not running/i.test(text)) {
    return "manage_task:kill_non_running_task";
  }
  if (/input does not match task create/i.test(text)) {
    return "teamhub_cli:task_create_schema_error";
  }
  if (
    /A local file could not be written|The -o path could not be written/i.test(
      text,
    )
  ) {
    return "teamhub_cli:docs_get_output_write_failed";
  }
  if (/BROWSER_CONNECTION_FAILED/i.test(text)) {
    return "computer_ui:browser_extension_disconnected";
  }
  if (/outcome_unknown/i.test(text)) {
    return "connector:outcome_unknown";
  }
  if (/unknown tool:/i.test(text)) {
    return "tool_call:unknown_tool_name";
  }
  if (
    /target not found|does not appear in|multiple occurrences|did not match any/i.test(
      text,
    )
  ) {
    return "edit_file:target_mismatch";
  }
  if (/is a directory|EISDIR|binary file/i.test(text)) {
    return `${toolTitle}:directory_or_binary_rejected`;
  }
  if (
    /fatal:\s+(?:not a git repository|ambiguous argument|bad revision|pathspec)/i.test(
      text,
    )
  ) {
    return "git:command_failed";
  }
  if (/not found|No such file or directory|ENOENT/i.test(text)) {
    return `${toolTitle}:path_or_binary_not_found`;
  }
  if (/Command exited with code (\d+)/i.test(text)) {
    const match = text.match(/Command exited with code (\d+)/i);
    return `${toolTitle}:${toolKind || "cmd"}:exit_${match[1]}`;
  }
  if (/permission|EACCES|denied/i.test(text)) {
    return `${toolTitle}:permission_denied`;
  }
  if (/timeout|timed out/i.test(text)) {
    return `${toolTitle}:timeout`;
  }
  return `${toolTitle}:${toolKind || "tool"}:failed`;
}

/**
 * Renders a TeamHub run record + its ordered status/activity events into
 * Google Harness2's shared [USER]/[REASONING]/[ACTION]/[OBSERVATION]/[ERROR]
 * markdown grammar.
 */
export function renderTeamHubRunToHarness2(
  runRecord,
  {
    obsTrunc = DEFAULT_OBS_TRUNC,
    argsTrunc = DEFAULT_ARGS_TRUNC,
    maxChars = DEFAULT_MAX_TRAJECTORY_CHARS,
  } = {},
) {
  const lines = [];
  const inputs = Array.isArray(runRecord.inputs) ? runRecord.inputs : [];
  for (const inp of inputs) {
    if (inp.text && inp.text.trim()) {
      const tag = inp.source_kind === "inbox" ? "USER INBOX" : "USER";
      lines.push(`[${tag}] ${clipText(inp.text, obsTrunc)}`);
    }
  }

  const events = Array.isArray(runRecord.events) ? runRecord.events : [];
  const startedMap = new Map();

  for (const ev of events) {
    const type = ev.event_type;
    const payload = ev.payload ?? {};

    if (type === "status.changed") {
      if (typeof payload.title === "string" && payload.title.trim()) {
        lines.push(`[REASONING] ${clipText(payload.title.trim(), obsTrunc)}`);
      }
      continue;
    }

    if (type === "activity.started") {
      const title = payload.title || payload.kind || "tool";
      const kind = payload.kind || "";
      const inputStr = extractActivityContent(payload);
      if (ev.activity_id) {
        startedMap.set(ev.activity_id, { title, kind, lastDetail: "" });
      }
      const label = kind && kind !== title ? `${title}(${kind})` : title;
      lines.push(
        `[ACTION] ${label}: ${clipText(inputStr || "(no args)", argsTrunc)}`,
      );
      continue;
    }

    if (type === "activity.updated") {
      const detail = extractActivityContent(payload);
      if (detail && ev.activity_id) {
        const prev = startedMap.get(ev.activity_id);
        if (prev) {
          prev.lastDetail = detail;
        } else {
          startedMap.set(ev.activity_id, {
            title: "tool",
            kind: "",
            lastDetail: detail,
          });
        }
      }
      continue;
    }

    if (type === "activity.finished") {
      const failed = ev.outcome === "failed";
      const prev = ev.activity_id ? startedMap.get(ev.activity_id) : null;
      const outputStr =
        extractActivityContent(payload) ||
        (failed && prev?.lastDetail ? prev.lastDetail : "") ||
        (failed ? "(failed)" : "(ok)");
      lines.push(
        `[OBSERVATION${failed ? " ERROR" : ""}] ${clipText(outputStr, obsTrunc)}`,
      );
      continue;
    }

    if (type === "presentation.output_created") {
      const outputId = payload.output_id || ev.message_id || "";
      lines.push(`[HARNESS] presentation output created: ${outputId}`);
    }
  }

  if (runRecord.final_response && runRecord.final_response.trim()) {
    lines.push(
      `[ASSISTANT] ${clipText(runRecord.final_response.trim(), obsTrunc)}`,
    );
  }

  if (runRecord.status === "failed" || runRecord.status === "canceled") {
    const errMsg = runRecord.error_message || runRecord.status;
    lines.push(`[ERROR] ${clipText(errMsg, 1000)}`);
  }

  const usage = runRecord.usage_summary;
  if (usage && (usage.input_tokens > 0 || usage.output_tokens > 0)) {
    lines.push(
      `[HARNESS] run ${runRecord.status} | tokens in=${usage.input_tokens} cache_read=${usage.cache_read_tokens} out=${usage.output_tokens} reasoning=${usage.reasoning_tokens}`,
    );
  }

  const rendered = lines.join("\n").trim();
  if (!rendered) {
    return "(no parseable events in trajectory)";
  }
  if (rendered.length > maxChars) {
    const dropped = rendered.length - maxChars;
    return `${rendered.slice(0, maxChars)}\n...(+${dropped} chars — render truncation)`;
  }
  return rendered;
}

/**
 * Parses an Antigravity runtime transcript.jsonl file into normalized steps
 * and Harness2 grammar lines.
 */
export function parseAntigravityTranscript(rawContent, filePath, stats = null) {
  const steps = [];
  const lines = [];
  let model = "";
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let toolCalls = 0;
  let errorSteps = 0;
  let createdAt = null;
  let updatedAt = null;

  for (const rawLine of String(rawContent ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const clean = redactValue(obj, stats);
    if (clean.created_at) {
      if (!createdAt) createdAt = clean.created_at;
      updatedAt = clean.created_at;
    }
    if (clean.model && !model) {
      model = clean.model;
    }
    totalInput += Number(clean.input_tokens ?? 0) || 0;
    totalCacheRead += Number(clean.cache_read_tokens ?? 0) || 0;
    totalOutput += Number(clean.output_tokens ?? 0) || 0;

    const stepType = clean.type || "UNKNOWN";
    steps.push({
      step_index: clean.step_index ?? steps.length,
      type: stepType,
      source: clean.source ?? "",
      status: clean.status ?? "",
      created_at: clean.created_at ?? null,
      model: clean.model ?? null,
      thinking:
        typeof clean.thinking === "string"
          ? clipText(clean.thinking, 4_000)
          : null,
      content:
        typeof clean.content === "string"
          ? clipText(clean.content, DEFAULT_OBS_TRUNC)
          : null,
      tool_calls: Array.isArray(clean.tool_calls) ? clean.tool_calls : [],
      error: clean.error ?? null,
    });

    if (stepType === "USER_INPUT" && clean.content) {
      lines.push(`[USER] ${clipText(clean.content, DEFAULT_OBS_TRUNC)}`);
    } else if (stepType === "PLANNER_RESPONSE") {
      if (clean.thinking) {
        lines.push(`[REASONING] ${clipText(clean.thinking, 4_000)}`);
      }
      if (Array.isArray(clean.tool_calls)) {
        for (const tc of clean.tool_calls) {
          toolCalls += 1;
          const name = tc?.name || "tool";
          const args = tc?.args ? JSON.stringify(tc.args) : "";
          lines.push(`[ACTION] ${name}: ${clipText(args, DEFAULT_ARGS_TRUNC)}`);
        }
      }
      if (clean.content) {
        lines.push(`[ASSISTANT] ${clipText(clean.content, DEFAULT_OBS_TRUNC)}`);
      }
    } else if (stepType === "GENERIC" && clean.content) {
      const failed =
        /Command exited with code [1-9]|failed to parse|error:/i.test(
          clean.content,
        );
      if (failed) errorSteps += 1;
      lines.push(
        `[OBSERVATION${failed ? " ERROR" : ""}] ${clipText(clean.content, DEFAULT_OBS_TRUNC)}`,
      );
    } else if (stepType === "ERROR_MESSAGE") {
      errorSteps += 1;
      lines.push(
        `[ERROR] ${clipText(clean.error || clean.content || "error", 2_000)}`,
      );
    } else if (stepType === "SYSTEM_MESSAGE" && clean.content) {
      lines.push(`[HARNESS] ${clipText(clean.content, 2_000)}`);
    }
  }

  const normalizedPath = String(filePath ?? "").replace(/\\/g, "/");
  const brainMatch = normalizedPath.match(/\/brain\/([^/]+)\//);
  const threadId = brainMatch
    ? brainMatch[1]
    : slugify(path.basename(normalizedPath), "ag");

  return {
    schema_version: SCHEMA_VERSION,
    runtime: "antigravity",
    thread_id: threadId,
    source_path: normalizedPath,
    model,
    created_at: createdAt,
    updated_at: updatedAt,
    step_count: steps.length,
    tool_call_count: toolCalls,
    error_step_count: errorSteps,
    usage: {
      input_tokens: totalInput,
      cache_read_tokens: totalCacheRead,
      output_tokens: totalOutput,
    },
    steps,
    harness2_trajectory: clipText(
      lines.join("\n").trim(),
      DEFAULT_MAX_TRAJECTORY_CHARS,
    ),
  };
}

function flattenContentBlocks(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return content ? JSON.stringify(content) : "";
  }
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      if (typeof item.text === "string") {
        parts.push(item.text);
      } else if (typeof item.thinking === "string") {
        parts.push(item.thinking);
      }
    }
  }
  return parts.join("\n");
}

/**
 * Parses a Pi runtime session JSONL file into normalized steps and Harness2
 * grammar lines.
 */
export function parsePiTranscript(rawContent, filePath, stats = null) {
  const steps = [];
  const lines = [];
  let sessionId = "";
  let sessionName = "";
  let cwd = "";
  let model = "";
  let provider = "";
  let createdAt = null;
  let updatedAt = null;
  let toolCalls = 0;
  let errorSteps = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  for (const rawLine of String(rawContent ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const clean = redactValue(obj, stats);
    if (clean.timestamp) {
      if (!createdAt) createdAt = clean.timestamp;
      updatedAt = clean.timestamp;
    }

    if (clean.type === "session") {
      sessionId = clean.id || sessionId;
      cwd = clean.cwd || cwd;
      continue;
    }
    if (clean.type === "session_info") {
      sessionName = clean.name || sessionName;
      continue;
    }
    if (clean.type === "model_change") {
      provider = clean.provider || provider;
      model = clean.modelId
        ? `${provider ? `${provider}/` : ""}${clean.modelId}`
        : model;
      continue;
    }
    if (
      clean.type === "message" &&
      clean.message &&
      typeof clean.message === "object"
    ) {
      const msg = clean.message;
      const role = msg.role || "unknown";
      const usage = msg.usage || {};
      totalInput += Number(usage.input ?? usage.inputTokens ?? 0) || 0;
      totalCacheRead +=
        Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0) || 0;
      totalOutput += Number(usage.output ?? usage.outputTokens ?? 0) || 0;

      if (role === "user") {
        const text = flattenContentBlocks(msg.content);
        steps.push({
          role,
          text: clipText(text, DEFAULT_OBS_TRUNC),
          timestamp: clean.timestamp ?? null,
        });
        if (text.trim()) {
          lines.push(`[USER] ${clipText(text.trim(), DEFAULT_OBS_TRUNC)}`);
        }
      } else if (role === "assistant") {
        const blocks = Array.isArray(msg.content) ? msg.content : [];
        const assistantTexts = [];
        const callRecords = [];
        for (const block of blocks) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "thinking" && block.thinking) {
            lines.push(`[REASONING] ${clipText(block.thinking, 4_000)}`);
          } else if (block.type === "toolCall" || block.type === "tool_use") {
            toolCalls += 1;
            const name = block.name || "tool";
            const args = block.arguments ?? block.input ?? {};
            callRecords.push({ name, args });
            lines.push(
              `[ACTION] ${name}: ${clipText(JSON.stringify(args), DEFAULT_ARGS_TRUNC)}`,
            );
          } else if (block.type === "text" && block.text) {
            assistantTexts.push(block.text);
            lines.push(
              `[ASSISTANT] ${clipText(block.text, DEFAULT_OBS_TRUNC)}`,
            );
          }
        }
        steps.push({
          role,
          text: clipText(assistantTexts.join("\n"), DEFAULT_OBS_TRUNC),
          tool_calls: callRecords,
          stop_reason: msg.stopReason ?? null,
          timestamp: clean.timestamp ?? null,
        });
      } else if (role === "toolResult") {
        const text = flattenContentBlocks(msg.content);
        const failed = msg.isError === true;
        if (failed) errorSteps += 1;
        steps.push({
          role,
          tool_name: msg.toolName ?? "",
          is_error: failed,
          text: clipText(text, DEFAULT_OBS_TRUNC),
          timestamp: clean.timestamp ?? null,
        });
        lines.push(
          `[OBSERVATION${failed ? " ERROR" : ""}] ${clipText(text, DEFAULT_OBS_TRUNC)}`,
        );
      }
    }
  }

  const normalizedPath = String(filePath ?? "").replace(/\\/g, "/");
  return {
    schema_version: SCHEMA_VERSION,
    runtime: "pi",
    thread_id: sessionId || path.basename(path.dirname(normalizedPath)),
    session_name: sessionName,
    cwd,
    source_path: normalizedPath,
    model,
    created_at: createdAt,
    updated_at: updatedAt,
    step_count: steps.length,
    tool_call_count: toolCalls,
    error_step_count: errorSteps,
    usage: {
      input_tokens: totalInput,
      cache_read_tokens: totalCacheRead,
      output_tokens: totalOutput,
    },
    steps,
    harness2_trajectory: clipText(
      lines.join("\n").trim(),
      DEFAULT_MAX_TRAJECTORY_CHARS,
    ),
  };
}

/**
 * Parses a Codex runtime rollout-*.jsonl file into normalized steps and
 * Harness2 grammar lines (aligned with google-research/harness2 CodexSubstrate).
 */
export function parseCodexRollout(rawContent, filePath, stats = null) {
  const steps = [];
  const lines = [];
  let sessionId = "";
  let cwd = "";
  let model = "";
  let createdAt = null;
  let updatedAt = null;
  let toolCalls = 0;
  let errorSteps = 0;

  for (const rawLine of String(rawContent ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const clean = redactValue(obj, stats);
    if (clean.timestamp) {
      if (!createdAt) createdAt = clean.timestamp;
      updatedAt = clean.timestamp;
    }

    if (clean.type === "session_meta" && clean.payload) {
      sessionId = clean.payload.session_id || clean.payload.id || sessionId;
      cwd = clean.payload.cwd || cwd;
      model = clean.payload.model || model;
      continue;
    }

    const payload = clean.payload;
    if (!payload || typeof payload !== "object") {
      continue;
    }
    const ptype = payload.type || "";
    if (ptype === "function_call" || ptype === "custom_tool_call") {
      toolCalls += 1;
      const name = payload.name || "shell";
      const args = payload.arguments ?? payload.input ?? "";
      steps.push({
        type: ptype,
        name,
        args: clipText(
          typeof args === "string" ? args : JSON.stringify(args),
          DEFAULT_ARGS_TRUNC,
        ),
      });
      lines.push(
        `[ACTION] ${name}: ${clipText(typeof args === "string" ? args : JSON.stringify(args), DEFAULT_ARGS_TRUNC)}`,
      );
    } else if (
      ptype === "function_call_output" ||
      ptype === "custom_tool_call_output"
    ) {
      const outText = flattenContentBlocks(
        payload.output ?? payload.content ?? "",
      );
      const failed = /exit_code[^0-9]*[1-9]|failed|error:/i.test(outText);
      if (failed) errorSteps += 1;
      steps.push({
        type: ptype,
        output: clipText(outText, DEFAULT_OBS_TRUNC),
        failed,
      });
      lines.push(
        `[OBSERVATION${failed ? " ERROR" : ""}] ${clipText(outText, DEFAULT_OBS_TRUNC)}`,
      );
    } else if (ptype === "message") {
      const role = payload.role || "assistant";
      const text = flattenContentBlocks(payload.content ?? payload.text ?? "");
      if (text.trim()) {
        steps.push({
          type: "message",
          role,
          text: clipText(text, DEFAULT_OBS_TRUNC),
        });
        const tag =
          role === "user"
            ? "USER"
            : role === "assistant"
              ? "ASSISTANT"
              : "HARNESS";
        lines.push(`[${tag}] ${clipText(text.trim(), DEFAULT_OBS_TRUNC)}`);
      }
    } else if (ptype === "reasoning" || ptype === "agent_reasoning") {
      const text = flattenContentBlocks(
        payload.summary ?? payload.text ?? payload.content ?? "",
      );
      if (text.trim()) {
        steps.push({ type: "reasoning", text: clipText(text, 4_000) });
        lines.push(`[REASONING] ${clipText(text.trim(), 4_000)}`);
      }
    }
  }

  const normalizedPath = String(filePath ?? "").replace(/\\/g, "/");
  return {
    schema_version: SCHEMA_VERSION,
    runtime: "codex",
    thread_id:
      sessionId || slugify(path.basename(normalizedPath, ".jsonl"), "codex"),
    cwd,
    source_path: normalizedPath,
    model,
    created_at: createdAt,
    updated_at: updatedAt,
    step_count: steps.length,
    tool_call_count: toolCalls,
    error_step_count: errorSteps,
    usage: { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 },
    steps,
    harness2_trajectory: clipText(
      lines.join("\n").trim(),
      DEFAULT_MAX_TRAJECTORY_CHARS,
    ),
  };
}

function collectFilesMatching(rootDir, predicate, results = []) {
  if (!rootDir || !existsSync(rootDir)) {
    return results;
  }
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesMatching(fullPath, predicate, results);
    } else if (entry.isFile() && predicate(fullPath, entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function readContextViewsSqlite(sqlitePath) {
  const byKey = new Map();
  if (!sqlitePath || !existsSync(sqlitePath)) {
    return byKey;
  }
  try {
    const out = execFileSync(
      "sqlite3",
      [
        "-readonly",
        sqlitePath,
        "SELECT json_object('execution_context_key', execution_context_key, 'workspace_path', workspace_path, 'ready', ready) FROM context_views_v3;",
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    for (const line of out.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const row = JSON.parse(trimmed);
        if (row.execution_context_key) {
          byKey.set(row.execution_context_key, row);
        }
      } catch {
        // Ignore malformed sqlite JSON rows.
      }
    }
  } catch {
    // Context views SQLite is optional enrichment.
  }
  return byKey;
}

export function scanDaemonLogs(logsDir, stats = null) {
  const summary = {
    logs_dir: logsDir,
    files_scanned: 0,
    total_lines: 0,
    warn_lines: 0,
    error_lines: 0,
    signals: Object.create(null),
    samples: Object.create(null),
  };
  if (!logsDir || !existsSync(logsDir)) {
    return {
      ...summary,
      signals: {},
      samples: {},
    };
  }
  const files = readdirSync(logsDir)
    .filter((name) => /^(computer-daemon|desktop-).*\.log$/i.test(name))
    .sort()
    .map((name) => path.join(logsDir, name));

  for (const filePath of files) {
    let fileStat;
    try {
      fileStat = statSync(filePath);
    } catch {
      continue;
    }
    if (!fileStat.isFile()) continue;
    summary.files_scanned += 1;
    const content = readFileSync(filePath, "utf8");
    for (const line of content.split(/\r?\n/u)) {
      if (!line) continue;
      summary.total_lines += 1;
      const isWarn = /\bWARN\b|"level"\s*:\s*"warn"/i.test(line);
      const isErr = /\bERROR\b|"level"\s*:\s*"error"/i.test(line);
      if (isWarn) summary.warn_lines += 1;
      if (isErr) summary.error_lines += 1;
      if (!isWarn && !isErr) continue;

      for (const sig of DAEMON_SIGNAL_PATTERNS) {
        if (sig.pattern.test(line)) {
          summary.signals[sig.id] = (summary.signals[sig.id] ?? 0) + 1;
          if (!summary.samples[sig.id]) {
            summary.samples[sig.id] = [];
          }
          if (summary.samples[sig.id].length < 3) {
            summary.samples[sig.id].push(
              clipText(redactString(line, stats), 320),
            );
          }
        }
      }
    }
  }

  const orderedSignals = {};
  const orderedSamples = {};
  for (const key of Object.keys(summary.signals).sort(
    (a, b) => summary.signals[b] - summary.signals[a],
  )) {
    orderedSignals[key] = summary.signals[key];
    orderedSamples[key] = summary.samples[key] ?? [];
  }
  return {
    logs_dir: logsDir,
    files_scanned: summary.files_scanned,
    total_lines: summary.total_lines,
    warn_lines: summary.warn_lines,
    error_lines: summary.error_lines,
    signals: orderedSignals,
    samples: orderedSamples,
  };
}

function writeHarnessSnapshot({
  outDir,
  repoRoot,
  agents,
  rooms,
  skills,
  memories,
  redactionStats,
}) {
  const snapDir = path.join(outDir, "harness-snapshot");
  const editableDir = path.join(snapDir, "codex-surface");
  mkdirSync(path.join(editableDir, ".agents", "skills"), { recursive: true });
  mkdirSync(path.join(editableDir, "sub_agents"), { recursive: true });
  mkdirSync(path.join(editableDir, "scripts"), { recursive: true });
  mkdirSync(path.join(snapDir, "rooms"), { recursive: true });

  // Export project skills into .agents/skills/<name>/SKILL.md
  const exportedSkills = [];
  const repoSkillsDir = path.join(repoRoot, ".agents", "skills");
  if (existsSync(repoSkillsDir)) {
    for (const entry of readdirSync(repoSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(repoSkillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      const safeName = slugify(entry.name, "skill");
      const destDir = path.join(editableDir, ".agents", "skills", safeName);
      mkdirSync(destDir, { recursive: true });
      const body = redactString(
        readFileSync(skillFile, "utf8"),
        redactionStats,
      );
      writeFileSync(path.join(destDir, "SKILL.md"), body, "utf8");
      exportedSkills.push(safeName);
    }
  }

  // Export live specialist agents into sub_agents/<slug>/AGENT.md
  const exportedAgents = [];
  for (const agent of agents) {
    const roleSlug = normalizeDomainSlug(
      agent.display_name,
      agent.agent_type,
      agent.actor_id,
    );
    let uniqueSlug = roleSlug;
    let suffix = 2;
    while (exportedAgents.some((a) => a.slug === uniqueSlug)) {
      uniqueSlug = `${roleSlug}-${suffix}`;
      suffix += 1;
    }
    const agentDir = path.join(editableDir, "sub_agents", uniqueSlug);
    mkdirSync(agentDir, { recursive: true });
    const safeDisplayName = redactString(
      agent.display_name || "",
      redactionStats,
    );
    const desc = redactString(
      agent.description ||
        `${agent.display_name} (${agent.local_runtime_type || "local"})`,
      redactionStats,
    )
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, 200);
    const instructions = redactString(agent.instructions || "", redactionStats);
    const md = [
      "---",
      `description: ${JSON.stringify(desc)}`,
      "---",
      "",
      `# ${safeDisplayName}`,
      "",
      `- runtime: ${agent.local_runtime_type || "unknown"}`,
      `- model: ${agent.runtime_model || "unknown"}`,
      `- type: ${agent.agent_type || "general"}`,
      "",
      instructions.trim(),
      "",
    ].join("\n");
    writeFileSync(path.join(agentDir, "AGENT.md"), md, "utf8");
    exportedAgents.push({
      slug: uniqueSlug,
      actor_id: agent.actor_id,
      display_name: safeDisplayName,
      runtime: agent.local_runtime_type,
      model: agent.runtime_model,
    });
  }

  // Export room team.md protocols as reference snapshots (outside editable tree)
  let roomsWithTeamMd = 0;
  for (const room of rooms) {
    if (!room.team_md_raw_markdown || !room.team_md_raw_markdown.trim()) {
      continue;
    }
    roomsWithTeamMd += 1;
    const roomSlug = `${slugify(room.name, "room")}-${stableHash(room.id).slice(0, 6)}`;
    writeFileSync(
      path.join(snapDir, "rooms", `${roomSlug}.team.md`),
      redactString(room.team_md_raw_markdown, redactionStats),
      "utf8",
    );
  }

  // Synthesize concise Harness2 CODEX_SURFACE AGENTS.md (strictly <= 8,000 chars)
  const repoAgentsPath = path.join(repoRoot, "AGENTS.md");
  const repoAgentsBody = existsSync(repoAgentsPath)
    ? redactString(readFileSync(repoAgentsPath, "utf8"), redactionStats).trim()
    : "";
  const skillTriggers = exportedSkills.map(
    (name) =>
      `- When the ${name} workflow applies, read .agents/skills/${name}/SKILL.md and follow it.`,
  );
  const agentsMdParts = [
    "# LingerX Execution Harness Baseline",
    "",
    "Core operating rules for LingerX specialist agents.",
    "",
    "## Repo Invariants",
    "",
    clipText(repoAgentsBody, 4_200),
    "",
    "## Skill Triggers",
    "",
    ...(skillTriggers.length > 0
      ? skillTriggers
      : ["- No repo skills discovered."]),
    "",
  ];
  const agentsMd = clipText(agentsMdParts.join("\n"), 7_600);
  writeFileSync(
    path.join(editableDir, "AGENTS.md"),
    `${agentsMd.trim()}\n`,
    "utf8",
  );

  writeFileSync(
    path.join(snapDir, "metadata.json"),
    `${JSON.stringify(
      {
        schema_version: SCHEMA_VERSION,
        agents_count: agents.length,
        exported_subagents: exportedAgents,
        exported_repo_skills: exportedSkills,
        teamhub_skills: skills.map((s) => ({
          skill_id: s.skill_id,
          name: s.name,
          owner_kind: s.owner_kind,
          manifest_version: s.manifest_version,
        })),
        rooms_with_team_md: roomsWithTeamMd,
        agent_memories_count: memories.length,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  return {
    snapshot_dir: snapDir,
    codex_surface_dir: editableDir,
    agents_md_chars: agentsMd.length,
    exported_repo_skills: exportedSkills.length,
    exported_subagents: exportedAgents.length,
    rooms_with_team_md: roomsWithTeamMd,
  };
}

function writeHarness2CorpusTask({
  corpusRoot,
  domain,
  taskId,
  taskPrompt,
  rollouts,
  meta,
}) {
  const safeDomain = slugify(domain, "general");
  const safeTask = slugify(taskId, "task");
  const taskDir = path.join(corpusRoot, "tasks", safeDomain, safeTask);
  mkdirSync(path.join(taskDir, "rollouts"), { recursive: true });
  mkdirSync(path.join(taskDir, "deliverables"), { recursive: true });

  writeFileSync(
    path.join(taskDir, "task.md"),
    `${sanitizeForHarness2Context(taskPrompt || `(No prompt recorded for ${taskId})`).trim()}\n`,
    "utf8",
  );

  for (let i = 0; i < rollouts.length; i += 1) {
    const rollout = rollouts[i];
    const label = `base_${i + 1}`;
    writeFileSync(
      path.join(taskDir, "rollouts", `${label}.md`),
      `${sanitizeForHarness2Context(rollout.trajectory || "(empty trajectory)").trim()}\n`,
      "utf8",
    );
    writeFileSync(
      path.join(taskDir, "deliverables", `${label}.md`),
      `${sanitizeForHarness2Context(rollout.deliverable || "(no deliverable produced)").trim()}\n`,
      "utf8",
    );
  }

  // Keep telemetry metadata outside the Harness2 context/ copy boundary.
  writeFileSync(
    path.join(taskDir, "meta.json"),
    `${JSON.stringify({ ...meta, domain: safeDomain, task_id: safeTask }, null, 2)}\n`,
    "utf8",
  );

  return {
    domain: safeDomain,
    task_id: safeTask,
    task_dir: taskDir,
    rollout_count: rollouts.length,
  };
}

export async function extractTrajectories(options = {}) {
  const outDir = path.resolve(
    options.outDir || path.join(homedir(), ".lingerx", "rsi", "raw", "latest"),
  );
  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const stateDir = options.stateDir
    ? path.resolve(options.stateDir)
    : path.join(
        homedir(),
        "Library",
        "Application Support",
        "LingerX",
        "computer",
        "state",
      );
  const logsDir = options.logsDir
    ? path.resolve(options.logsDir)
    : path.join(homedir(), "Library", "Application Support", "LingerX", "logs");
  const envFile = options.envFile
    ? path.resolve(options.envFile)
    : path.join(homedir(), ".lingerx", "instances", "desktop", "native.env");

  const psqlUrl =
    options.psqlUrl ||
    (options.skipDb ? null : extractDbUrlFromEnvFile(envFile));
  const sinceIso = options.sinceIso || null;
  const maxCorpusTasksPerDomain = Number(options.maxCorpusTasksPerDomain ?? 25);

  mkdirSync(path.join(outDir, "raw"), { recursive: true });
  mkdirSync(path.join(outDir, "harness2-corpus", "tasks"), { recursive: true });

  const redactionStats = createRedactionStats();
  const contextViews = readContextViewsSqlite(
    path.join(stateDir, "context-views.sqlite"),
  );

  let metadata = {
    agents: [],
    rooms: [],
    skills: [],
    agent_memories: [],
    contexts: [],
    work_items: [],
    task_attempts: [],
    task_input_revisions: [],
    task_execution_facts: [],
    task_effects: [],
    decisions: [],
    runs: [],
    run_inputs: [],
    messages: [],
  };

  if (psqlUrl) {
    metadata = runPsqlJson(psqlUrl, buildTeamHubMetadataSql(sinceIso));
  }

  const agentsByActorId = new Map(metadata.agents.map((a) => [a.actor_id, a]));
  const rawSlugCounts = new Map();
  for (const agent of metadata.agents) {
    const base = normalizeDomainSlug(
      agent.display_name,
      agent.agent_type,
      agent.actor_id,
    );
    rawSlugCounts.set(base, (rawSlugCounts.get(base) ?? 0) + 1);
  }
  const domainByActorId = new Map();
  const agentDirectory = {};
  for (const agent of metadata.agents) {
    const base = normalizeDomainSlug(
      agent.display_name,
      agent.agent_type,
      agent.actor_id,
    );
    const uniqueDomain =
      (rawSlugCounts.get(base) ?? 0) > 1
        ? `${base}-${stableHash(agent.actor_id).slice(0, 6)}`
        : base;
    domainByActorId.set(agent.actor_id, uniqueDomain);
    agentDirectory[uniqueDomain] = {
      actor_id: agent.actor_id,
      display_name: redactString(agent.display_name || "", redactionStats),
      runtime: agent.local_runtime_type || null,
      model: agent.runtime_model || null,
      agent_type: agent.agent_type || null,
    };
  }
  const roomsById = new Map(metadata.rooms.map((r) => [r.id, r]));
  const contextsByKey = new Map(
    metadata.contexts.map((c) => [c.context_key, c]),
  );
  const contextsByThreadId = new Map();
  for (const ctx of metadata.contexts) {
    if (ctx.session_thread_id) {
      contextsByThreadId.set(ctx.session_thread_id, ctx);
    }
  }
  const workItemsById = new Map(metadata.work_items.map((w) => [w.id, w]));

  // Pre-index native runtime transcripts by thread_id so Harness2 corpus rollouts
  // can be enriched with full tool arguments and stderr when TeamHub status events
  // omit payload.content.
  const runtimeHomesDir = path.join(stateDir, "runtime-homes");
  const nativeTrajectoryByThreadId = new Map();
  const transcriptsStream = createWriteStream(
    path.join(outDir, "raw", "runtime-transcripts.jsonl"),
    { encoding: "utf8" },
  );
  const runtimeCounts = {
    antigravity: 0,
    pi: 0,
    codex: 0,
    linked_to_teamhub: 0,
  };

  const agFiles = collectFilesMatching(
    path.join(runtimeHomesDir, "antigravity"),
    (_full, name) => name === "transcript.jsonl",
  ).sort();
  for (const fp of agFiles) {
    const parsed = parseAntigravityTranscript(
      readFileSync(fp, "utf8"),
      fp,
      redactionStats,
    );
    const linkedCtx = contextsByThreadId.get(parsed.thread_id) ?? null;
    if (linkedCtx) {
      runtimeCounts.linked_to_teamhub += 1;
      parsed.teamhub_context_key = linkedCtx.context_key;
      parsed.task_id = linkedCtx.task_id || null;
      parsed.room_id = linkedCtx.room_id || null;
      const agAgent = linkedCtx.agent_actor_id
        ? (agentsByActorId.get(linkedCtx.agent_actor_id) ?? null)
        : null;
      parsed.agent_name = agAgent?.display_name || null;
      parsed.domain =
        domainByActorId.get(linkedCtx.agent_actor_id) ||
        normalizeDomainSlug(
          agAgent?.display_name || "",
          agAgent?.agent_type || "",
          linkedCtx.agent_actor_id || "",
        );
    } else {
      parsed.domain = "antigravity-standalone";
    }
    if (parsed.thread_id && parsed.harness2_trajectory) {
      nativeTrajectoryByThreadId.set(parsed.thread_id, {
        trajectory: parsed.harness2_trajectory,
        error_step_count: parsed.error_step_count,
        tool_call_count: parsed.tool_call_count,
      });
    }
    transcriptsStream.write(`${JSON.stringify(parsed)}\n`);
    runtimeCounts.antigravity += 1;
  }

  const piFiles = collectFilesMatching(
    path.join(runtimeHomesDir, "pi"),
    (full, name) =>
      name.endsWith(".jsonl") &&
      full.includes(`${path.sep}sessions${path.sep}`),
  ).sort();
  for (const fp of piFiles) {
    const parsed = parsePiTranscript(
      readFileSync(fp, "utf8"),
      fp,
      redactionStats,
    );
    const linkedCtx = contextsByThreadId.get(parsed.thread_id) ?? null;
    if (linkedCtx) {
      runtimeCounts.linked_to_teamhub += 1;
      parsed.teamhub_context_key = linkedCtx.context_key;
    }
    parsed.domain = normalizeDomainSlug(
      parsed.session_name || "pi",
      "",
      parsed.thread_id,
    );
    if (parsed.thread_id && parsed.harness2_trajectory) {
      nativeTrajectoryByThreadId.set(parsed.thread_id, {
        trajectory: parsed.harness2_trajectory,
        error_step_count: parsed.error_step_count,
        tool_call_count: parsed.tool_call_count,
      });
    }
    transcriptsStream.write(`${JSON.stringify(parsed)}\n`);
    runtimeCounts.pi += 1;
  }

  const cxFiles = collectFilesMatching(
    path.join(runtimeHomesDir, "codex"),
    (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
  ).sort();
  for (const fp of cxFiles) {
    const parsed = parseCodexRollout(
      readFileSync(fp, "utf8"),
      fp,
      redactionStats,
    );
    parsed.domain = "codex-runtime";
    if (parsed.thread_id && parsed.harness2_trajectory) {
      nativeTrajectoryByThreadId.set(parsed.thread_id, {
        trajectory: parsed.harness2_trajectory,
        error_step_count: parsed.error_step_count,
        tool_call_count: parsed.tool_call_count,
      });
    }
    transcriptsStream.write(`${JSON.stringify(parsed)}\n`);
    runtimeCounts.codex += 1;
  }

  await new Promise((resolve, reject) => {
    transcriptsStream.on("error", reject);
    transcriptsStream.end(resolve);
  });

  const inputsByRunId = new Map();
  for (const inp of metadata.run_inputs) {
    const list = inputsByRunId.get(inp.run_id) ?? [];
    list.push({
      ordinal: inp.ordinal,
      relation: inp.relation,
      input_id: inp.input_id,
      source_kind: inp.source_kind,
      status: inp.status,
      steer_outcome: inp.steer_outcome,
      source_message_id: inp.source_message_id,
      created_at: inp.created_at,
      text: redactString(extractInputText(inp), redactionStats),
    });
    inputsByRunId.set(inp.run_id, list);
  }

  const messagesByRunId = new Map();
  const messagesById = new Map();
  for (const msg of metadata.messages) {
    const cleanMsg = {
      id: msg.id,
      room_id: msg.room_id,
      author_actor_id: msg.author_actor_id,
      message_kind: msg.message_kind,
      card_kind: msg.card_kind,
      card_title: msg.card_title
        ? redactString(msg.card_title, redactionStats)
        : null,
      local_run_id: msg.local_run_id,
      human_waiting: msg.human_waiting,
      created_at: msg.created_at,
      body: redactString(msg.body || "", redactionStats),
    };
    messagesById.set(msg.id, cleanMsg);
    if (msg.local_run_id) {
      const list = messagesByRunId.get(msg.local_run_id) ?? [];
      list.push(cleanMsg);
      messagesByRunId.set(msg.local_run_id, list);
    }
  }

  const attemptsByTaskId = new Map();
  for (const att of metadata.task_attempts) {
    const list = attemptsByTaskId.get(att.task_id) ?? [];
    list.push(redactValue(att, redactionStats));
    attemptsByTaskId.set(att.task_id, list);
  }

  const revisionsByTaskId = new Map();
  for (const rev of metadata.task_input_revisions) {
    const list = revisionsByTaskId.get(rev.task_id) ?? [];
    list.push(redactValue(rev, redactionStats));
    revisionsByTaskId.set(rev.task_id, list);
  }

  const factsByTaskId = new Map();
  for (const fact of metadata.task_execution_facts) {
    const list = factsByTaskId.get(fact.task_id) ?? [];
    list.push(redactValue(fact, redactionStats));
    factsByTaskId.set(fact.task_id, list);
  }

  const effectsByTaskId = new Map();
  for (const eff of metadata.task_effects) {
    const list = effectsByTaskId.get(eff.task_id) ?? [];
    list.push(redactValue(eff, redactionStats));
    effectsByTaskId.set(eff.task_id, list);
  }

  const decisionsByTaskId = new Map();
  const decisionsByRoomId = new Map();
  for (const dec of metadata.decisions) {
    const cleanDec = redactValue(dec, redactionStats);
    if (cleanDec.alter_ego_task_id) {
      const list = decisionsByTaskId.get(cleanDec.alter_ego_task_id) ?? [];
      list.push(cleanDec);
      decisionsByTaskId.set(cleanDec.alter_ego_task_id, list);
    }
    if (cleanDec.room_id) {
      const list = decisionsByRoomId.get(cleanDec.room_id) ?? [];
      list.push(cleanDec);
      decisionsByRoomId.set(cleanDec.room_id, list);
    }
  }

  const runsById = new Map(metadata.runs.map((r) => [r.run_id, r]));
  const seenRunIds = new Set();
  const runsByTaskId = new Map();
  const corpusCandidatesByDomain = new Map();

  const runsStream = createWriteStream(path.join(outDir, "raw", "runs.jsonl"), {
    encoding: "utf8",
  });

  let exportedRunsCount = 0;
  let totalToolCalls = 0;
  let totalFailedToolCalls = 0;
  let streamedEventsCount = 0;

  function emitNormalizedRun(runRow, rawEvents) {
    seenRunIds.add(runRow.run_id);
    const ctx = contextsByKey.get(runRow.context_key) ?? null;
    const agent = ctx?.agent_actor_id
      ? (agentsByActorId.get(ctx.agent_actor_id) ?? null)
      : null;
    const roomId =
      ctx?.room_id ||
      runRow.status_room_id ||
      (runRow.context_kind === "room" ? runRow.context_id : null);
    const room = roomId ? (roomsById.get(roomId) ?? null) : null;
    const taskId =
      ctx?.task_id ||
      (runRow.context_kind === "task" ? runRow.context_id : null);
    const workItem = taskId ? (workItemsById.get(taskId) ?? null) : null;
    const ctxView = contextViews.get(runRow.context_key) ?? null;
    const domain =
      (ctx?.agent_actor_id ? domainByActorId.get(ctx.agent_actor_id) : null) ||
      normalizeDomainSlug(
        agent?.display_name || "",
        agent?.agent_type || "",
        ctx?.agent_actor_id || "",
      );

    const terminalClean = redactValue(runRow.terminal, redactionStats);
    const finalResponse =
      (typeof terminalClean?.finalResponse === "string" &&
        terminalClean.finalResponse) ||
      (messagesByRunId.get(runRow.run_id) ?? [])
        .map((m) => m.body)
        .filter(Boolean)
        .join("\n\n") ||
      "";
    const errorMessage =
      runRow.status === "failed" || runRow.status === "canceled"
        ? redactString(
            terminalClean?.message ||
              terminalClean?.error ||
              terminalClean?.reason ||
              (terminalClean ? JSON.stringify(terminalClean) : runRow.status),
            redactionStats,
          )
        : null;

    const activityMeta = new Map();
    const failureSignatures = [];
    let toolCallCount = 0;
    let failedToolCallCount = 0;

    const cleanEvents = rawEvents.map((ev) => {
      const payloadClean = redactValue(ev.payload, redactionStats);
      if (ev.event_type === "activity.started") {
        toolCallCount += 1;
        if (ev.activity_id) {
          activityMeta.set(ev.activity_id, {
            title: payloadClean?.title || "tool",
            kind: payloadClean?.kind || "",
            lastDetail: "",
          });
        }
      } else if (ev.event_type === "activity.updated") {
        const detail = extractActivityContent(payloadClean);
        if (detail && ev.activity_id) {
          const existing = activityMeta.get(ev.activity_id);
          if (existing) {
            existing.lastDetail = detail;
          } else {
            activityMeta.set(ev.activity_id, {
              title: "tool",
              kind: "",
              lastDetail: detail,
            });
          }
        }
      } else if (
        ev.event_type === "activity.finished" &&
        ev.outcome === "failed"
      ) {
        failedToolCallCount += 1;
        const meta = activityMeta.get(ev.activity_id) ?? {
          title: "tool",
          kind: "",
          lastDetail: "",
        };
        const errText =
          extractActivityContent(payloadClean) || meta.lastDetail || "";
        failureSignatures.push({
          signature: classifyToolFailureSignature(
            meta.title,
            meta.kind,
            errText,
          ),
          tool_title: meta.title,
          tool_kind: meta.kind,
          event_ordinal: ev.event_ordinal,
          excerpt: clipText(errText, 240),
        });
      }
      return {
        event_ordinal: ev.event_ordinal,
        event_type: ev.event_type,
        outcome: ev.outcome || null,
        activity_id: ev.activity_id || null,
        message_id: ev.message_id || null,
        created_at: ev.created_at,
        payload: payloadClean,
      };
    });

    totalToolCalls += toolCallCount;
    totalFailedToolCalls += failedToolCallCount;

    const usageSummary = summarizeUsage(runRow.usage);
    const createdMs = Date.parse(runRow.created_at || "");
    const startedMs = Date.parse(runRow.started_at || "");
    const finishedMs = Date.parse(runRow.finished_at || "");
    const providerReadyMs =
      Number.isFinite(createdMs) &&
      Number.isFinite(startedMs) &&
      startedMs >= createdMs
        ? startedMs - createdMs
        : null;
    const durationMs =
      Number.isFinite(startedMs) &&
      Number.isFinite(finishedMs) &&
      finishedMs >= startedMs
        ? finishedMs - startedMs
        : null;

    const runInputs = inputsByRunId.get(runRow.run_id) ?? [];
    const normalizedRun = {
      schema_version: SCHEMA_VERSION,
      source: "teamhub_postgres",
      run_id: runRow.run_id,
      context_key: runRow.context_key,
      context_kind: runRow.context_kind || ctx?.context_kind || "unknown",
      domain,
      agent: agent
        ? {
            actor_id: agent.actor_id,
            display_name: redactString(
              agent.display_name || "",
              redactionStats,
            ),
            runtime: agent.local_runtime_type,
            model: agent.runtime_model,
            agent_type: agent.agent_type,
          }
        : null,
      room: room
        ? {
            id: room.id,
            name: room.name ? redactString(room.name, redactionStats) : null,
            has_team_md: Boolean(
              room.team_md_raw_markdown && room.team_md_raw_markdown.trim(),
            ),
            collaborate_pattern: room.team_md_collaborate_pattern || null,
          }
        : null,
      task_id: taskId || null,
      work_item_title:
        workItem?.title || runRow.visibility_title
          ? redactString(
              workItem?.title || runRow.visibility_title,
              redactionStats,
            )
          : null,
      session_thread_id: ctx?.session_thread_id || null,
      workspace_path: ctxView?.workspace_path
        ? redactString(ctxView.workspace_path, redactionStats)
        : null,
      status: runRow.status,
      policy_mode: runRow.policy_mode || null,
      attempt_count: runRow.attempt_count ?? 1,
      queue_ahead: runRow.queue_ahead ?? null,
      created_at: runRow.created_at,
      started_at: runRow.started_at,
      finished_at: runRow.finished_at,
      provider_ready_ms: providerReadyMs,
      duration_ms: durationMs,
      usage_summary: usageSummary,
      event_count: cleanEvents.length,
      tool_call_count: toolCallCount,
      failed_tool_call_count: failedToolCallCount,
      failure_signatures: failureSignatures,
      inputs: runInputs,
      final_response: finalResponse,
      error_message: errorMessage,
      events: cleanEvents,
    };

    runsStream.write(`${JSON.stringify(normalizedRun)}\n`);
    exportedRunsCount += 1;

    if (taskId) {
      const list = runsByTaskId.get(taskId) ?? [];
      list.push(normalizedRun.run_id);
      runsByTaskId.set(taskId, list);
    }

    // Index high-signal runs for Harness2 corpus materialization
    const hasPrompt =
      Boolean(workItem?.description) ||
      Boolean(workItem?.title) ||
      runInputs.some((i) => i.text && i.text.trim().length > 20);
    if (hasPrompt && (cleanEvents.length >= 4 || runRow.status === "failed")) {
      const teamhubMd = renderTeamHubRunToHarness2(normalizedRun);
      const nativeMatch = ctx?.session_thread_id
        ? (nativeTrajectoryByThreadId.get(ctx.session_thread_id) ?? null)
        : null;
      const trajectoryMd = nativeMatch
        ? `${teamhubMd}\n\n[HARNESS] Linked native runtime transcript (${ctx.session_thread_id})\n${nativeMatch.trajectory}`
        : teamhubMd;
      const taskPrompt = [
        workItem?.title
          ? `# ${redactString(workItem.title, redactionStats)}`
          : `# LingerX Run ${runRow.run_id}`,
        "",
        workItem?.description
          ? redactString(workItem.description, redactionStats)
          : "",
        "",
        ...runInputs.map((i) => i.text).filter(Boolean),
      ]
        .filter(Boolean)
        .join("\n\n");
      const signalScore =
        (runRow.status === "failed" ? 50 : 0) +
        failedToolCallCount * 6 +
        (nativeMatch
          ? Math.min(nativeMatch.error_step_count * 4, 40) + 20
          : 0) +
        Math.min(toolCallCount, 40) +
        (taskId ? 15 : 0);

      const domainList = corpusCandidatesByDomain.get(domain) ?? [];
      domainList.push({
        taskId: taskId || runRow.run_id,
        runId: runRow.run_id,
        signalScore,
        status: runRow.status,
        toolCallCount,
        failedToolCallCount,
        failureSignatures: failureSignatures.map((f) => f.signature),
        taskPrompt,
        trajectory: trajectoryMd,
        deliverable:
          finalResponse ||
          (errorMessage ? `ERROR: ${errorMessage}` : "(no deliverable)"),
        meta: {
          run_id: runRow.run_id,
          work_item_id: taskId || null,
          agent_name: agent?.display_name
            ? redactString(agent.display_name, redactionStats)
            : null,
          runtime: agent?.local_runtime_type || null,
          model: agent?.runtime_model || usageSummary.models[0] || null,
          status: runRow.status,
          duration_ms: durationMs,
          provider_ready_ms: providerReadyMs,
          tool_call_count: toolCallCount,
          failed_tool_call_count: failedToolCallCount,
          failure_signatures: failureSignatures.map((f) => f.signature),
          usage: usageSummary,
          created_at: runRow.created_at,
        },
      });
      corpusCandidatesByDomain.set(domain, domainList);
    }
  }

  if (psqlUrl) {
    streamedEventsCount = await streamPsqlEventsByRun(
      psqlUrl,
      sinceIso,
      async (runId, events) => {
        const runRow = runsById.get(runId);
        if (!runRow) {
          return;
        }
        emitNormalizedRun(runRow, events);
      },
    );

    // Emit runs that had zero status events (e.g. admitted/offline failures).
    for (const runRow of metadata.runs) {
      if (!seenRunIds.has(runRow.run_id)) {
        emitNormalizedRun(runRow, []);
      }
    }
  }

  await new Promise((resolve, reject) => {
    runsStream.on("error", reject);
    runsStream.end(resolve);
  });

  // Export tasks.jsonl (work_items with attempts, revisions, facts, effects, decisions)
  const tasksStream = createWriteStream(
    path.join(outDir, "raw", "tasks.jsonl"),
    {
      encoding: "utf8",
    },
  );
  for (const wi of metadata.work_items) {
    const attempts = attemptsByTaskId.get(wi.id) ?? [];
    const revisions = revisionsByTaskId.get(wi.id) ?? [];
    const facts = factsByTaskId.get(wi.id) ?? [];
    const effects = effectsByTaskId.get(wi.id) ?? [];
    const decisions = decisionsByTaskId.get(wi.id) ?? [];
    const runIds = runsByTaskId.get(wi.id) ?? [];
    const record = {
      schema_version: SCHEMA_VERSION,
      task_id: wi.id,
      number: wi.number,
      kind: wi.kind,
      title: redactString(wi.title || "", redactionStats),
      description: redactString(wi.description || "", redactionStats),
      priority: wi.priority,
      state: wi.state,
      resolution: wi.resolution,
      task_execution_status: wi.task_execution_status,
      task_execution_reason_code: wi.task_execution_reason_code,
      wait_reason: wi.wait_reason,
      wake_source: wi.wake_source,
      created_at: wi.created_at,
      updated_at: wi.updated_at,
      run_ids: runIds,
      attempts,
      input_revisions: revisions,
      human_or_meta_interventions: revisions.filter((r) => r.input_revision > 1)
        .length,
      execution_facts_count: facts.length,
      effects_count: effects.length,
      failed_effects: effects.filter(
        (e) => e.status === "failed" || Boolean(e.error),
      ),
      decisions,
    };
    tasksStream.write(`${JSON.stringify(record)}\n`);
  }
  await new Promise((resolve, reject) => {
    tasksStream.on("error", reject);
    tasksStream.end(resolve);
  });

  // Scan local daemon logs for runtime/infra signals
  const daemonSignals = scanDaemonLogs(logsDir, redactionStats);
  writeFileSync(
    path.join(outDir, "raw", "daemon-signals.json"),
    `${JSON.stringify(daemonSignals, null, 2)}\n`,
    "utf8",
  );

  // Write current LingerX base harness snapshot in Harness2 CODEX_SURFACE format
  const harnessSnapshot = writeHarnessSnapshot({
    outDir,
    repoRoot,
    agents: metadata.agents,
    rooms: metadata.rooms,
    skills: metadata.skills,
    memories: metadata.agent_memories,
    redactionStats,
  });

  // Materialize top Harness2 corpus tasks per domain (preserving both failures & successes for contrast)
  const corpusRoot = path.join(outDir, "harness2-corpus");
  const corpusIndex = [];
  for (const [domain, candidates] of [
    ...corpusCandidatesByDomain.entries(),
  ].sort((a, b) => a[0].localeCompare(b[0]))) {
    const groupedByTask = new Map();
    for (const cand of candidates) {
      const bucket = groupedByTask.get(cand.taskId) ?? [];
      bucket.push(cand);
      groupedByTask.set(cand.taskId, bucket);
    }
    const rankedTasks = [...groupedByTask.entries()]
      .map(([taskId, runs]) => {
        const sortedRuns = runs.sort((a, b) => b.signalScore - a.signalScore);
        return {
          taskId,
          runs: sortedRuns.slice(0, 3),
          topScore: sortedRuns[0].signalScore,
          hasFailure: sortedRuns.some(
            (r) => r.status === "failed" || r.failedToolCallCount > 0,
          ),
        };
      })
      .sort(
        (a, b) => b.topScore - a.topScore || a.taskId.localeCompare(b.taskId),
      );

    const selected = rankedTasks.slice(0, maxCorpusTasksPerDomain);
    for (const entry of selected) {
      const first = entry.runs[0];
      const written = writeHarness2CorpusTask({
        corpusRoot,
        domain,
        taskId: entry.taskId,
        taskPrompt: first.taskPrompt,
        rollouts: entry.runs.map((r) => ({
          trajectory: r.trajectory,
          deliverable: r.deliverable,
        })),
        meta: {
          ...first.meta,
          signal_score: entry.topScore,
          has_failure: entry.hasFailure,
          rollout_run_ids: entry.runs.map((r) => r.runId),
        },
      });
      corpusIndex.push({
        ...written,
        signal_score: entry.topScore,
        has_failure: entry.hasFailure,
        status: first.status,
        failed_tool_call_count: first.failedToolCallCount,
      });
    }
  }

  writeFileSync(
    path.join(corpusRoot, "index.json"),
    `${JSON.stringify(
      {
        schema_version: SCHEMA_VERSION,
        generated_at: new Date().toISOString(),
        base_harness_dir: harnessSnapshot.codex_surface_dir,
        task_count: corpusIndex.length,
        domains: [...new Set(corpusIndex.map((c) => c.domain))].sort(),
        tasks: corpusIndex,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const manifest = {
    schema_version: SCHEMA_VERSION,
    extracted_at: new Date().toISOString(),
    output_dir: outDir,
    sources: {
      teamhub_postgres: Boolean(psqlUrl),
      state_dir: existsSync(stateDir) ? stateDir : null,
      logs_dir: existsSync(logsDir) ? logsDir : null,
      since_iso: sinceIso,
    },
    counts: {
      agents: metadata.agents.length,
      rooms: metadata.rooms.length,
      skills: metadata.skills.length,
      contexts: metadata.contexts.length,
      context_views_sqlite: contextViews.size,
      work_items: metadata.work_items.length,
      task_attempts: metadata.task_attempts.length,
      task_input_revisions: metadata.task_input_revisions.length,
      decisions: metadata.decisions.length,
      messages: metadata.messages.length,
      teamhub_runs: exportedRunsCount,
      teamhub_status_events: streamedEventsCount,
      teamhub_tool_calls: totalToolCalls,
      teamhub_failed_tool_calls: totalFailedToolCalls,
      runtime_transcripts: runtimeCounts,
      harness2_corpus_tasks: corpusIndex.length,
    },
    harness_snapshot: harnessSnapshot,
    agent_directory: agentDirectory,
    daemon_signals: {
      files_scanned: daemonSignals.files_scanned,
      warn_lines: daemonSignals.warn_lines,
      error_lines: daemonSignals.error_lines,
      signals: daemonSignals.signals,
    },
    redaction: finalizeRedactionStats(redactionStats),
  };

  writeFileSync(
    path.join(outDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  return manifest;
}

function printHelp() {
  const usage = [
    "Usage: node evolution/rsi/extract-trajectories.mjs [options]",
    "",
    "Extracts LingerX execution trajectories (TeamHub PostgreSQL, Antigravity/Pi/Codex",
    "runtime transcripts, context-views.sqlite, and daemon logs) into redacted raw JSONL",
    "datasets and a Google Harness2 CODEX_SURFACE corpus.",
    "",
    "Options:",
    "  --out <dir>                    Output directory (default: ~/.lingerx/rsi/raw/latest)",
    "  --psql-url <url>               Explicit TeamHub PostgreSQL URL (read-only transaction)",
    "  --env-file <path>              Env file containing TEAMHUB_DATABASE_URL",
    "  --state-dir <dir>              LingerX computer/state directory",
    "  --logs-dir <dir>               LingerX logs directory",
    "  --repo-root <dir>              Linger repository root (default: cwd)",
    "  --since <ISO8601>              Optional lower bound for TeamHub run timestamps",
    "  --max-corpus-per-domain <n>    Max Harness2 corpus tasks per domain (default: 25)",
    "  --skip-db                      Skip TeamHub PostgreSQL extraction",
    "  --help                         Show this usage message",
  ].join("\n");
  process.stdout.write(`${usage}\n`);
}

export async function runCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "psql-url": { type: "string" },
      "env-file": { type: "string" },
      "state-dir": { type: "string" },
      "logs-dir": { type: "string" },
      "repo-root": { type: "string" },
      since: { type: "string" },
      "max-corpus-per-domain": { type: "string" },
      "skip-db": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    printHelp();
    return null;
  }

  const manifest = await extractTrajectories({
    outDir: values.out,
    psqlUrl: values["psql-url"],
    envFile: values["env-file"],
    stateDir: values["state-dir"],
    logsDir: values["logs-dir"],
    repoRoot: values["repo-root"],
    sinceIso: values.since,
    maxCorpusTasksPerDomain:
      values["max-corpus-per-domain"] !== undefined
        ? Number(values["max-corpus-per-domain"])
        : 25,
    skipDb: values["skip-db"],
  });

  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().catch((error) => {
    process.stderr.write(
      `extract-trajectories error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
