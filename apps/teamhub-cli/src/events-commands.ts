import { isRecord } from "@linger/service-kit";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { parseCliDurationMs } from "./duration.js";
import { CliError } from "./errors.js";
import { echo, invalidFlag } from "./input-issues.js";
import {
  formatJsonWithBudget,
  hasOutputBudgetOptions,
} from "./output-budget.js";

type EventStreamItem = components["schemas"]["AgentEventStreamItem"];

const DEFAULT_EVENTS_TIMEOUT_MS = 60_000;
const MIN_EVENTS_TIMEOUT_MS = 1_000;
const MAX_EVENTS_TIMEOUT_MS = 300_000;

const MIN_UNTIL_IDLE_MS = 100;
const MAX_UNTIL_IDLE_MS = 300_000;

const DEFAULT_MAX_EVENTS = 100;
const MIN_MAX_EVENTS = 1;
const MAX_MAX_EVENTS = 500;

const MAX_NDJSON_LINE_BYTES = 256 * 1024;
const ROOM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

const ALLOWLISTED_SUBSCRIPTION_TYPES = new Set([
  "message.created",
  "run.updated",
  "confirmation.updated",
  "work_item.updated",
  "room.updated",
]);

const ALL_STREAM_EVENT_TYPES = new Set([
  ...ALLOWLISTED_SUBSCRIPTION_TYPES,
  "heartbeat",
]);

const eventsTailInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    room_id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Optional Room ID filter; membership is verified fail-closed by TeamHub before streaming.",
    },
    types: {
      type: "array",
      minItems: 1,
      maxItems: 5,
      items: {
        enum: [
          "message.created",
          "run.updated",
          "confirmation.updated",
          "work_item.updated",
          "room.updated",
        ],
      },
      description: "Optional allowlisted event types to stream.",
    },
    format: {
      enum: ["ndjson", "text"],
      description:
        "Output line format (defaults to ndjson when --json is set, else readable single-line text).",
    },
    until_idle_ms: {
      type: "integer",
      minimum: MIN_UNTIL_IDLE_MS,
      maximum: MAX_UNTIL_IDLE_MS,
      description:
        "Exit cleanly with code 0 when no non-heartbeat event arrives for this duration in milliseconds.",
    },
    max_events: {
      type: "integer",
      minimum: MIN_MAX_EVENTS,
      maximum: MAX_MAX_EVENTS,
      description:
        "Maximum non-heartbeat events to emit before exiting (default 100, range 1..500).",
    },
    timeout_ms: {
      type: "integer",
      minimum: MIN_EVENTS_TIMEOUT_MS,
      maximum: MAX_EVENTS_TIMEOUT_MS,
      description:
        "Maximum stream duration in milliseconds (default 60000, range 1000..300000).",
    },
    include_heartbeats: {
      type: "boolean",
      description:
        "Emit heartbeat frames on stdout in addition to workspace events (default false).",
    },
  },
} as const;

const eventsTailOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["seq", "type", "occurred_at"],
  properties: {
    seq: { type: "integer", minimum: 0 },
    type: {
      enum: [
        "message.created",
        "run.updated",
        "confirmation.updated",
        "work_item.updated",
        "room.updated",
        "heartbeat",
      ],
    },
    occurred_at: { type: "string", format: "date-time" },
    room_id: { type: "string", minLength: 1, maxLength: 128 },
    actor_id: { type: "string", minLength: 1, maxLength: 128 },
    resource_id: { type: "string", minLength: 1, maxLength: 128 },
    status: { type: "string", minLength: 1, maxLength: 64 },
    excerpt: { type: "string", maxLength: 240 },
  },
} as const;

function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function parseEventTypesFlag(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(
      "--types",
      "invalid_value",
      "must be a comma-separated list of event types (message.created,run.updated,confirmation.updated,work_item.updated,room.updated).",
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token || !ALLOWLISTED_SUBSCRIPTION_TYPES.has(token)) {
      throw invalidFlag(
        "--types",
        "invalid_value",
        `unknown event type ${echo(token || raw)}; allowed: ${[...ALLOWLISTED_SUBSCRIPTION_TYPES].join(", ")}.`,
      );
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function parseEventLine(line: string): EventStreamItem {
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    throw new CliError(
      "invalid_response",
      "TeamHub returned a malformed NDJSON event line.",
    );
  }
  if (!isRecord(decoded)) {
    throw new CliError(
      "invalid_response",
      "TeamHub returned a non-object NDJSON event line.",
    );
  }
  const {
    seq,
    type,
    occurred_at,
    room_id,
    actor_id,
    resource_id,
    status,
    excerpt,
  } = decoded;
  if (
    typeof seq !== "number" ||
    !Number.isInteger(seq) ||
    seq < 0 ||
    typeof type !== "string" ||
    !ALL_STREAM_EVENT_TYPES.has(type) ||
    typeof occurred_at !== "string" ||
    !occurred_at
  ) {
    throw new CliError(
      "invalid_response",
      "TeamHub returned an event line missing required fields.",
    );
  }
  for (const [field, value] of [
    ["room_id", room_id],
    ["actor_id", actor_id],
    ["resource_id", resource_id],
    ["status", status],
    ["excerpt", excerpt],
  ] as const) {
    if (value !== undefined && typeof value !== "string") {
      throw new CliError(
        "invalid_response",
        `TeamHub returned an invalid ${field} field in event stream.`,
      );
    }
  }
  return {
    seq,
    type: type as EventStreamItem["type"],
    occurred_at,
    ...(room_id !== undefined ? { room_id: room_id as string } : {}),
    ...(actor_id !== undefined ? { actor_id: actor_id as string } : {}),
    ...(resource_id !== undefined
      ? { resource_id: resource_id as string }
      : {}),
    ...(status !== undefined ? { status: status as string } : {}),
    ...(excerpt !== undefined ? { excerpt: excerpt as string } : {}),
  };
}

function renderEventTextLine(event: EventStreamItem): string {
  const parts = [
    `[#${event.seq}]`,
    sanitizeSingleLine(displayText(event.occurred_at)),
    sanitizeSingleLine(displayText(event.type)),
  ];
  if (event.room_id) parts.push(`room=${sanitizeSingleLine(event.room_id)}`);
  if (event.actor_id) parts.push(`actor=${sanitizeSingleLine(event.actor_id)}`);
  if (event.resource_id)
    parts.push(`resource=${sanitizeSingleLine(event.resource_id)}`);
  if (event.status) parts.push(`status=${sanitizeSingleLine(event.status)}`);
  if (event.excerpt)
    parts.push(JSON.stringify(sanitizeSingleLine(event.excerpt)));
  return parts.join(" ");
}

export const eventsCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["events", "tail"],
    toolName: "events_tail",
    description:
      "Stream real-time sanitized workspace events as NDJSON or single-line text without polling loops.",
    readOnly: true,
    tier: "A",
    operationId: false,
    streaming: true,
    discoveryTags: [
      "events",
      "tail",
      "stream",
      "ndjson",
      "realtime",
      "watch",
      "subscribe",
    ],
    discoveryAliases: [
      "events tail",
      "tail events",
      "stream events",
      "watch events",
      "ndjson stream",
    ],
    usage: [
      "[--room-id <id>] [--types <csv>] [--format <ndjson|text>] [--until-idle <dur>] [--max-events <n>] [--timeout <dur>] [--include-heartbeats] [flags]",
    ],
    options: {
      "--room-id": {
        description: "Filter events to one authorized Room ID.",
        rejectLeadingHyphen: true,
      },
      "--types": {
        description:
          "Comma-separated allowlisted event types (message.created,run.updated,confirmation.updated,work_item.updated,room.updated).",
        rejectLeadingHyphen: true,
      },
      "--format": {
        description:
          "Line output format: ndjson or text (defaults to ndjson with --json, else readable text).",
        rejectLeadingHyphen: true,
      },
      "--until-idle": {
        description:
          "Exit cleanly with code 0 when no non-heartbeat event arrives for this duration (100ms..5m).",
        rejectLeadingHyphen: true,
      },
      "--max-events": {
        description:
          "Maximum non-heartbeat events to emit before exiting cleanly (default 100, range 1..500).",
        rejectLeadingHyphen: true,
      },
      "--timeout": {
        description:
          "Maximum stream duration before closing cleanly (default 60s, range 1s..5m).",
        rejectLeadingHyphen: true,
      },
      "--include-heartbeats": {
        description:
          "Emit heartbeat frames in addition to workspace events (default false).",
        boolean: true,
      },
    },
    notes: [
      "Emits one self-contained line per event as it arrives; --fields and --compact apply per NDJSON event line.",
      "Heartbeat frames are suppressed by default and never count toward --max-events or reset --until-idle.",
    ],
    examples: [
      "teamhub events tail --room-id room_one --format ndjson --max-events 10",
      "teamhub events tail --types message.created,confirmation.updated --until-idle 10s --json --fields seq,type,resource_id,status",
    ],
    inputSchema: eventsTailInputSchema,
    outputSchema: eventsTailOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawRoom = option(args, "--room-id");
      let roomId: string | undefined;
      if (rawRoom !== undefined) {
        const trimmed = rawRoom.trim();
        if (
          !ROOM_ID_RE.test(trimmed) ||
          /^(?:room|thread|task|meta|taskmeta):/u.test(trimmed)
        ) {
          throw invalidFlag(
            "--room-id",
            "invalid_format",
            `expected a bare Room ID without prefix; got ${echo(rawRoom)}.`,
          );
        }
        roomId = trimmed;
      }

      const rawTypes = option(args, "--types");
      const types =
        rawTypes !== undefined ? parseEventTypesFlag(rawTypes) : undefined;

      const rawFormat = option(args, "--format");
      let format: "ndjson" | "text" | undefined;
      if (rawFormat !== undefined) {
        const normalizedFormat = rawFormat.trim().toLowerCase();
        if (normalizedFormat !== "ndjson" && normalizedFormat !== "text") {
          throw invalidFlag(
            "--format",
            "invalid_value",
            `expected ndjson or text; got ${echo(rawFormat)}.`,
          );
        }
        format = normalizedFormat;
      }

      const rawUntilIdle = option(args, "--until-idle");
      const untilIdleMs =
        rawUntilIdle !== undefined
          ? parseCliDurationMs(rawUntilIdle, "--until-idle", {
              minMs: MIN_UNTIL_IDLE_MS,
              maxMs: MAX_UNTIL_IDLE_MS,
              minLabel: "100ms",
              maxLabel: "5m",
            })
          : undefined;

      const rawMaxEvents = option(args, "--max-events");
      let maxEvents = DEFAULT_MAX_EVENTS;
      if (rawMaxEvents !== undefined) {
        if (!/^\d+$/u.test(rawMaxEvents.trim())) {
          throw invalidFlag(
            "--max-events",
            "invalid_value",
            `expected an integer between ${MIN_MAX_EVENTS} and ${MAX_MAX_EVENTS}; got ${echo(rawMaxEvents)}.`,
          );
        }
        const parsedMax = Number(rawMaxEvents.trim());
        if (
          !Number.isSafeInteger(parsedMax) ||
          parsedMax < MIN_MAX_EVENTS ||
          parsedMax > MAX_MAX_EVENTS
        ) {
          throw invalidFlag(
            "--max-events",
            "out_of_range",
            `must be between ${MIN_MAX_EVENTS} and ${MAX_MAX_EVENTS}; got ${echo(rawMaxEvents)}.`,
          );
        }
        maxEvents = parsedMax;
      }

      const rawTimeout = option(args, "--timeout");
      const timeoutMs =
        rawTimeout !== undefined
          ? parseCliDurationMs(rawTimeout, "--timeout", {
              minMs: MIN_EVENTS_TIMEOUT_MS,
              maxMs: MAX_EVENTS_TIMEOUT_MS,
              minLabel: "1s",
              maxLabel: "5m",
            })
          : DEFAULT_EVENTS_TIMEOUT_MS;

      const includeHeartbeats = option(args, "--include-heartbeats") === "true";

      return {
        input: {
          ...(roomId !== undefined ? { room_id: roomId } : {}),
          ...(types !== undefined ? { types } : {}),
          ...(format !== undefined ? { format } : {}),
          ...(untilIdleMs !== undefined ? { until_idle_ms: untilIdleMs } : {}),
          max_events: maxEvents,
          timeout_ms: timeoutMs,
          include_heartbeats: includeHeartbeats,
        },
      };
    },
    async execute(input, context) {
      const stdout = context.stdout;
      if (!stdout) {
        throw new CliError(
          "internal_error",
          "Streaming stdout handler is unavailable.",
        );
      }

      const roomId =
        typeof input.room_id === "string" ? input.room_id : undefined;
      const types = Array.isArray(input.types)
        ? (input.types as string[])
        : undefined;
      const maxEvents = Number(input.max_events ?? DEFAULT_MAX_EVENTS);
      const timeoutMs = Number(input.timeout_ms ?? DEFAULT_EVENTS_TIMEOUT_MS);
      const untilIdleMs =
        typeof input.until_idle_ms === "number"
          ? input.until_idle_ms
          : undefined;
      const includeHeartbeats = input.include_heartbeats === true;
      const explicitFormat =
        input.format === "ndjson" || input.format === "text"
          ? input.format
          : undefined;
      const effectiveFormat: "ndjson" | "text" =
        explicitFormat ??
        (context.json || hasOutputBudgetOptions(context.outputBudget)
          ? "ndjson"
          : "text");

      const query = new URLSearchParams();
      if (roomId) query.set("room_id", roomId);
      if (types?.length) query.set("types", types.join(","));
      query.set(
        "timeout_seconds",
        String(Math.min(300, Math.max(1, Math.ceil(timeoutMs / 1_000)))),
      );
      query.set("max_events", String(maxEvents));

      const endpoint = `/api/agent/v1/events/stream?${query.toString()}`;

      type StopReason =
        | "none"
        | "timeout"
        | "idle"
        | "max_events"
        | "external_abort";
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const streamState: { stopReason: StopReason } = { stopReason: "none" };

      const stopStream = (reason: Exclude<StopReason, "none">) => {
        if (streamState.stopReason === "none") streamState.stopReason = reason;
        controller.abort();
        if (reader) {
          void reader.cancel().catch(() => undefined);
        }
      };

      const onParentAbort = () => {
        stopStream("external_abort");
      };
      if (context.signal?.aborted) {
        return {};
      }
      context.signal?.addEventListener("abort", onParentAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        stopStream("timeout");
      }, timeoutMs);

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const armIdleTimer = () => {
        if (untilIdleMs === undefined) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          stopStream("idle");
        }, untilIdleMs);
      };

      try {
        let response: Response;
        try {
          response = await context.client.request(endpoint, {
            method: "GET",
            headers: { accept: "application/x-ndjson" },
            signal: controller.signal,
          });
        } catch (error) {
          if (
            streamState.stopReason === "timeout" ||
            streamState.stopReason === "external_abort"
          ) {
            return {};
          }
          throw error;
        }

        if (!response.body) {
          return {};
        }

        armIdleTimer();
        reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: false });
        let buffered = "";
        let emittedEvents = 0;

        const handleLine = async (rawLine: string): Promise<boolean> => {
          const trimmed = rawLine.trim();
          if (!trimmed) return true;
          const event = parseEventLine(trimmed);
          if (event.type === "heartbeat") {
            if (includeHeartbeats) {
              const out =
                effectiveFormat === "ndjson"
                  ? formatJsonWithBudget(event, context.outputBudget)
                  : renderEventTextLine(event);
              await stdout(out + "\n");
            }
            return true;
          }
          armIdleTimer();
          const out =
            effectiveFormat === "ndjson"
              ? formatJsonWithBudget(event, context.outputBudget)
              : renderEventTextLine(event);
          await stdout(out + "\n");
          emittedEvents += 1;
          if (emittedEvents >= maxEvents) {
            stopStream("max_events");
            return false;
          }
          return true;
        };

        for (;;) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch {
            if (streamState.stopReason !== "none") {
              break;
            }
            throw new CliError(
              "connection_failed",
              "The event stream closed unexpectedly.",
              { retryable: true, dispatched: false },
            );
          }

          if (chunk.done) {
            buffered += decoder.decode();
            if (Buffer.byteLength(buffered, "utf8") > MAX_NDJSON_LINE_BYTES) {
              throw new CliError(
                "invalid_response",
                "TeamHub returned an oversized NDJSON event line.",
              );
            }
            if (buffered.trim()) {
              await handleLine(buffered);
            }
            break;
          }

          buffered += decoder.decode(chunk.value, { stream: true });
          for (;;) {
            const newlineIdx = buffered.indexOf("\n");
            if (newlineIdx < 0) {
              if (Buffer.byteLength(buffered, "utf8") > MAX_NDJSON_LINE_BYTES) {
                throw new CliError(
                  "invalid_response",
                  "TeamHub returned an oversized NDJSON event line.",
                );
              }
              break;
            }
            const line = buffered.slice(0, newlineIdx);
            buffered = buffered.slice(newlineIdx + 1);
            if (Buffer.byteLength(line, "utf8") > MAX_NDJSON_LINE_BYTES) {
              throw new CliError(
                "invalid_response",
                "TeamHub returned an oversized NDJSON event line.",
              );
            }
            const keepGoing = await handleLine(line);
            if (!keepGoing) return {};
          }
        }
        return {};
      } finally {
        clearTimeout(timeoutTimer);
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        context.signal?.removeEventListener("abort", onParentAbort);
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      }
    },
  },
];
