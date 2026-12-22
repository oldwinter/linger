import {
  formatRunReceipt,
  parseChannelRunCommand,
  type RunCommand,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type { InboundChannelMessage } from "./adapter.js";
import type { OutboundRunnerState } from "./outbound-delivery.js";
import { constantTimeStringEqual } from "./reaction-approval-lingerx.js";
import type { ChannelsTeamHubClient } from "./teamhub-client.js";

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

export function parseRunCommand(
  msg: InboundChannelMessage,
  runner: Pick<CommandRunner, "adapter" | "botUsername" | "botId">,
): RunCommand | undefined {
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
  return parseChannelRunCommand(msg.text, {
    telegram: runner.adapter.provider === "telegram",
    username: runner.botUsername,
    id: runner.botId,
  });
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
  command: RunCommand,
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
    saved = await persist(commandCursor(msg));
    if (saved) {
      if (!current()) return true;
      notice =
        command === "stop"
          ? "Could not confirm the stop request. Check /status before retrying."
          : "Could not get the current status from TeamHub.";
      const result = await ctx.teamHub.runCommand?.(
        runner.bindingId,
        {
          command,
          sender_external_id: sender,
          ...(room ? { expected_room_id: room } : {}),
          sent_at: new Date(
            msg.providerTimestampMs ?? msg.receivedAtMs,
          ).toISOString(),
        },
        signal,
      );
      if (result?.ok) notice = formatRunReceipt(command, result.value.runs);
      else if (result?.status === 403 || result?.status === 401) return true;
      else if (result?.status === 409) {
        if (!sameOwner()) return true;
        conflict = true;
        notice = "The channel Room changed. Please send the command again.";
        if (current()) await ctx.drainOutbound();
      } else if (!result || result.status === 404)
        notice = "Run commands are unavailable for this channel.";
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
