import {
  formatRunReceipt,
  parseChannelRunCommand,
  type RunCommand,
} from "@linger/service-kit/channel-bridge";

import type { InboundChannelMessage } from "./adapter.js";
import type {
  InboundDeliveryContext,
  InboundDeliveryRunner,
} from "./inbound-delivery.js";
import type { PersistedInboundIntentEntry } from "./pending-card-codec.js";
import { constantTimeStringEqual } from "./reaction-approval-lingerx.js";

export function parseRunCommand(
  msg: InboundChannelMessage,
  runner: Pick<InboundDeliveryRunner, "adapter" | "botUsername" | "botId">,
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

export async function handleRunCommand(
  runner: InboundDeliveryRunner,
  msg: InboundChannelMessage,
  ctx: InboundDeliveryContext,
  command: RunCommand,
  remember: () => readonly PersistedInboundIntentEntry[],
): Promise<boolean> {
  const owner = runner.ownerExternalId?.trim();
  const sender = msg.senderExternalId.trim();
  const room = runner.roomId;
  const epoch = runner.outboundRoomEpoch;
  const { signal } = runner.controller;
  const current = () =>
    !signal.aborted &&
    runner.isActive?.() !== false &&
    room === runner.roomId &&
    epoch === runner.outboundRoomEpoch &&
    owner === runner.ownerExternalId?.trim();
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
  let saved = false;
  let notice = "Could not save the command. Please try again.";
  try {
    // A command may advance the adapter cursor, never change the paired owner.
    const patch = { ...msg.adapterStatePatch };
    delete patch.remote_user_id;
    saved = await ctx.teamHub.reportStatus(runner.bindingId, {
      touch_inbound: true,
      adapter_state_patch: {
        ...patch,
        inbound_intents: remember(),
      },
    });
    if (saved) {
      runner.persistedInboundIntentIds.add(msg.externalId);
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
      else if (result?.status === 409)
        notice = "The channel Room changed. Please send the command again.";
      else if (!result || result.status === 404)
        notice = "Run commands are unavailable for this channel.";
    }
  } catch {
    ctx.logger.log("warn", "channels.run_command_failed", {
      binding_id: runner.bindingId,
      command,
    });
  }
  if (current()) {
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
