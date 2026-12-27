import {
  parseChannelRunCommand,
  type PendingCardState,
  type RunCommand,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type { InboundChannelMessage } from "./adapter.js";
import { graphemeSafeSliceLength } from "./channel-resilience-lingerx.js";
import type { OutboundRunnerState } from "./outbound-delivery.js";
import { constantTimeStringEqual } from "./reaction-approval-lingerx.js";
import { isPendingCardSuperseded } from "./supervisor-room-state.js";
import type {
  ChannelRunSummary,
  ChannelsTeamHubClient,
} from "./teamhub-client.js";

export type ChannelSlashCommand = RunCommand | "help";

export interface CommandRunner extends OutboundRunnerState {
  readonly controller: AbortController;
  readonly persistedInboundIntentIds: Set<string>;
  pendingCommandIds?: Set<string>;
  ownerExternalId?: string | undefined;
  readonly botUsername?: string;
  readonly botId?: string;
}

export interface CommandContext {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly drainOutbound: () => Promise<void>;
  readonly sendNotice: (text: string) => Promise<void>;
}

const HELP_COMMAND_RE =
  /^(?:(?:@([\p{L}\p{N}_.-]{1,64})|<@!?([a-zA-Z0-9_]{1,64})>)[ \t]+)?\/help(?:@([a-zA-Z0-9_]{1,32}))?$/iu;

const CHANNEL_HELP_TEXT = [
  "Available commands:",
  "- /status — Check active tasks and pending prompts",
  "- /stop — Stop the currently running task",
  "- /help — Show this command guide",
  "",
  "Quick approvals: react or reply with \u{1F44D} to approve or \u{1F44E} to deny a pending approval, or reply 1 / 2. For questions, reply with an option number or your own answer.",
].join("\n");

// Normalize fullwidth slash/at/ideographic space commonly entered on mobile
// CJK keyboards before parsing slash commands (never touches zero-width chars).
function normalizeSlashCommandInput(raw: string): string {
  return raw
    .replace(/[\u00A0\u3000]/gu, " ")
    .replace(/^\s*[\uFF20]/u, "@")
    .replace(/(^|[ \t])\uFF0F/gu, "$1/");
}

function parseHelpCommand(
  normalizedText: string,
  bot: { telegram?: boolean; username?: string; id?: string },
): "help" | undefined {
  const input = normalizedText.trim();
  if (input.length > 180 || !input.includes("/")) return undefined;
  const match = HELP_COMMAND_RE.exec(input);
  if (!match) return undefined;
  const [, name, id, suffix] = match;
  const username = bot.username?.trim().replace(/^@/, "").toLowerCase();
  const mention = name?.toLowerCase();
  if (id && id !== bot.id?.trim()) return undefined;
  if (
    mention &&
    mention !== username &&
    mention !== "linger" &&
    mention !== "lingerx"
  ) {
    return undefined;
  }
  if (
    suffix &&
    (!bot.telegram || !username || username !== suffix.toLowerCase())
  ) {
    return undefined;
  }
  return "help";
}

function formatDuration(createdAt: string): string {
  const parsed = Date.parse(createdAt);
  if (!Number.isFinite(parsed)) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - parsed) / 1000));
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${String(hours)}h ${String(minutes % 60)}m`;
}

function truncateGraphemeSafe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return value.slice(0, graphemeSafeSliceLength(value, maxChars));
}

function formatAgentLabel(run: ChannelRunSummary): string {
  return (
    truncateGraphemeSafe(run.agent_name.replace(/\s+/g, " ").trim(), 64) ||
    "Linger"
  );
}

function formatPhaseLabel(phase: ChannelRunSummary["phase"]): string {
  switch (phase) {
    case "queued":
      return "waiting to start";
    case "starting":
      return "starting";
    case "background":
      return "running in background";
    case "running":
    default:
      return "running";
  }
}

function formatPendingPromptLine(
  card: PendingCardState | undefined,
): string | undefined {
  if (!card) return undefined;
  const title = truncateGraphemeSafe(
    card.title.replace(/\s+/g, " ").trim(),
    120,
  );
  if (!title) return undefined;
  if (card.kind === "approval") {
    return `Waiting for your approval: ${title} (react \u{1F44D}/\u{1F44E} or reply 1 to approve, 2 to deny)`;
  }
  return `Waiting for your answer: ${title} (reply with an option number or your answer)`;
}

function formatSingleStopOutcome(run: ChannelRunSummary): string {
  const name = formatAgentLabel(run);
  const duration = formatDuration(run.created_at);
  const elapsedPart = duration ? ` (${duration})` : "";
  switch (run.stop_status) {
    case "already_terminal":
      return `${name}: already finished`;
    case "unavailable":
      return `${name}: stop unavailable right now`;
    case "cancel_requested":
    case "canceled":
      return `${name}: stop requested${elapsedPart}`;
    default:
      return `${name}: could not confirm stop`;
  }
}

/** Formats concise, jargon-free channel receipts for /status and /stop. */
export function formatChannelRunReceipt(
  command: RunCommand,
  runs: readonly ChannelRunSummary[],
  activePendingCard?: PendingCardState,
): string {
  const pendingLine =
    command === "status"
      ? formatPendingPromptLine(activePendingCard)
      : undefined;
  const first = runs[0];
  if (!first) {
    if (command === "stop") return "No active task to stop.";
    return pendingLine
      ? `No tasks are running right now.\n${pendingLine}`
      : "No tasks are running right now.";
  }

  if (command === "stop") {
    if (runs.length === 1) {
      const duration = formatDuration(first.created_at);
      const elapsedPart = duration ? ` (${duration})` : "";
      switch (first.stop_status) {
        case "already_terminal":
          return "The task has already finished.";
        case "unavailable":
          return "Stop is unavailable right now. Please try again in a moment.";
        case "cancel_requested":
        case "canceled":
          return `Stop requested for ${formatAgentLabel(first)}${elapsedPart}.`;
        default:
          return "Could not confirm the stop request. Check /status before retrying.";
      }
    }
    const lines = runs.slice(0, 8).map(formatSingleStopOutcome);
    if (runs.length > lines.length) {
      lines.push(`+ ${String(runs.length - lines.length)} more`);
    }
    return lines.join("\n");
  }

  const lines = runs
    .slice(0, 8)
    .map((run) =>
      [
        formatAgentLabel(run),
        formatPhaseLabel(run.phase),
        formatDuration(run.created_at),
      ]
        .filter(Boolean)
        .join(" \u00B7 "),
    );
  if (runs.length > lines.length) {
    lines.push(`+ ${String(runs.length - lines.length)} more`);
  }
  if (pendingLine) {
    lines.push(pendingLine);
  }
  return lines.join("\n");
}

export function parseRunCommand(
  msg: InboundChannelMessage,
  runner: Pick<CommandRunner, "adapter" | "botUsername" | "botId">,
): ChannelSlashCommand | undefined {
  if (
    msg.hasMedia ||
    msg.attachments?.length ||
    msg.allowTextDecisionReply === false ||
    msg.hasQuoteReference ||
    msg.replyToExternalId?.trim() ||
    msg.contextMessageIds?.length ||
    msg.quotedText?.trim()
  )
    return;
  const normalized = normalizeSlashCommandInput(msg.text);
  const bot = {
    telegram: runner.adapter.provider === "telegram",
    username: runner.botUsername,
    id: runner.botId,
  };
  return (
    parseChannelRunCommand(normalized, bot) ?? parseHelpCommand(normalized, bot)
  );
}

// RFC 3339 4-digit-year millisecond bounds (strictly within ECMAScript Date ±8.64e15 ms).
const MIN_RFC3339_TIMESTAMP_MS = -62_167_219_200_000;
const MAX_RFC3339_TIMESTAMP_MS = 253_402_300_799_999;

function formatSafeCommandSentAt(rawTs: number | undefined): string {
  const safeTs =
    typeof rawTs === "number" &&
    Number.isFinite(rawTs) &&
    rawTs >= MIN_RFC3339_TIMESTAMP_MS &&
    rawTs <= MAX_RFC3339_TIMESTAMP_MS
      ? rawTs
      : Date.now();
  const date = new Date(safeTs);
  return Number.isFinite(date.getTime())
    ? date.toISOString()
    : new Date().toISOString();
}

// An adapter may advance its cursor, never replace the owner or intent ledger.
function commandCursor(msg: InboundChannelMessage): Record<string, unknown> {
  const patch = { ...msg.adapterStatePatch };
  delete patch.remote_user_id;
  delete patch.inbound_intents;
  return patch;
}

export async function acknowledgeRunCommandReplay(
  runner: CommandRunner,
  msg: InboundChannelMessage,
  ctx: CommandContext,
): Promise<boolean> {
  if (!runner.persistedInboundIntentIds.has(msg.externalId)) return false;
  const patch = commandCursor(msg);
  if (!Object.keys(patch).length) return true;
  try {
    return await ctx.teamHub.reportStatus(runner.bindingId, {
      adapter_state_patch: patch,
    });
  } catch {
    ctx.logger.log("warn", "channels.run_command_cursor_failed", {
      binding_id: runner.bindingId,
    });
    return false;
  }
}

export async function handleRunCommand(
  runner: CommandRunner,
  msg: InboundChannelMessage,
  ctx: CommandContext,
  command: ChannelSlashCommand,
  persist: (cursor: Record<string, unknown>) => Promise<boolean>,
): Promise<boolean> {
  const owner = runner.ownerExternalId?.trim();
  const sender = msg.senderExternalId.trim();
  const room = runner.roomId;
  const epoch = runner.outboundRoomEpoch;
  const { signal } = runner.controller;
  const sameOwner = () =>
    !signal.aborted &&
    runner.isActive?.() !== false &&
    owner === runner.ownerExternalId?.trim();
  const current = () =>
    sameOwner() && room === runner.roomId && epoch === runner.outboundRoomEpoch;
  if (
    !owner ||
    !sender ||
    !msg.externalId.trim() ||
    !constantTimeStringEqual(owner, sender) ||
    !current()
  )
    return false;

  // Fence redeliveries before dispatch. A timed-out stop must never be
  // reinterpreted as a request to cancel the next Run after a restart.
  const pending = (runner.pendingCommandIds ??= new Set());
  pending.add(msg.externalId);
  let saved = false;
  let conflict = false;
  let notice = "Could not save the command. Please try again.";
  try {
    // Prepare and validate command arguments before persisting the dedupe
    // cursor so argument construction can never fail after cursor commit.
    const cursor = commandCursor(msg);
    const runCommandBody =
      command === "help"
        ? undefined
        : {
            command,
            sender_external_id: sender,
            ...(room ? { expected_room_id: room } : {}),
            sent_at: formatSafeCommandSentAt(
              msg.providerTimestampMs ?? msg.receivedAtMs,
            ),
          };
    saved = await persist(cursor);
    if (saved) {
      if (!current()) return true;
      if (command === "help" || !runCommandBody) {
        notice = CHANNEL_HELP_TEXT;
      } else {
        notice =
          command === "stop"
            ? "Could not confirm the stop request. Check /status before retrying."
            : "Could not check the current status right now. Please try again in a moment.";
        const result = await ctx.teamHub.runCommand?.(
          runner.bindingId,
          runCommandBody,
          signal,
        );
        if (result?.ok) {
          const activeCard =
            runner.pendingCard &&
            !isPendingCardSuperseded(runner, runner.pendingCard)
              ? runner.pendingCard
              : undefined;
          notice = formatChannelRunReceipt(
            command,
            result.value.runs,
            activeCard,
          );
        } else if (result?.status === 403 || result?.status === 401) {
          return true;
        } else if (result?.status === 409) {
          if (!sameOwner()) return true;
          conflict = true;
          notice = "The channel Room changed. Please send the command again.";
          if (current()) await ctx.drainOutbound();
        } else if (!result || result.status === 404) {
          notice = "Run commands are unavailable for this channel.";
        }
      }
    }
  } catch {
    ctx.logger.log("warn", "channels.run_command_failed", {
      binding_id: runner.bindingId,
      command,
    });
  } finally {
    pending.delete(msg.externalId);
  }
  // Only the generic conflict notice can cross a Room refresh.
  if (conflict ? sameOwner() : current()) {
    try {
      await ctx.sendNotice(notice);
    } catch {
      ctx.logger.log("warn", "channels.run_notice_failed", {
        binding_id: runner.bindingId,
        command,
      });
    }
  }
  return saved;
}
