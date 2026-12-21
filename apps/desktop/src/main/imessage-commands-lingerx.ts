import {
  channelIdempotencyKey,
  formatRunReceipt,
  type ChannelRunSummary,
  type RunCommand,
} from "@linger/service-kit/channel-bridge";

import {
  sendIMessageOne,
  type IMessageOutboundContext,
} from "./imessage-outbound.js";
import type { TeamHubRoomRun } from "./imessage-teamhub.js";

export interface IMessageCommandContext {
  readonly outboundCtx: IMessageOutboundContext;
  readonly roomId?: string;
  readonly commandAgentId?: string;
  readonly isAccountCurrent?: () => boolean;
  readonly isRoomCurrent?: () => boolean;
}

function phase(run: TeamHubRoomRun): ChannelRunSummary["phase"] {
  if (run.queued) return "queued";
  if (run.visibility_kind === "starting") return "starting";
  return run.visibility_kind?.startsWith("background_")
    ? "background"
    : "running";
}

function summary(run: TeamHubRoomRun): ChannelRunSummary {
  return {
    agent_name: run.agent.display_name,
    created_at: run.created_at,
    event_ordinal: run.event_ordinal,
    phase: phase(run),
    ...(run.usage ? { total_tokens: run.usage.total_tokens } : {}),
  };
}

function current(ctx: IMessageCommandContext) {
  return (
    !ctx.outboundCtx.isStopped() &&
    !ctx.outboundCtx.isSessionExpired() &&
    ctx.isAccountCurrent?.() !== false &&
    ctx.isRoomCurrent?.() !== false
  );
}

async function receipt(
  ctx: IMessageCommandContext,
  command: RunCommand,
): Promise<string | undefined> {
  const { roomId, commandAgentId } = ctx;
  const { teamhub, onSignedOut } = ctx.outboundCtx;
  // Older servers forward ordinary messages to a primary Chat. Never let a
  // command read or stop work there.
  if (!roomId || !commandAgentId || !teamhub.roomRuns)
    return "Run commands require an isolated iMessage Room.";
  const result = await teamhub.roomRuns(roomId);
  if (!current(ctx)) return;
  if (!result.ok) {
    if (result.status === 401) onSignedOut();
    return "Could not get the current status from TeamHub.";
  }
  const active = result.value.items.filter(
    (run) =>
      run.room_id === roomId &&
      run.agent.id === commandAgentId &&
      run.status === "active" &&
      !run.replied &&
      run.run_id,
  );
  if (command === "status" || !active.length)
    return formatRunReceipt(command, active.map(summary));
  if (!teamhub.cancelRun) return "Stop is unavailable for this channel.";
  const rank = { running: 0, starting: 1, queued: 2, background: 3 };
  const run = active.sort(
    (a, b) =>
      rank[phase(a)] - rank[phase(b)] ||
      Date.parse(b.created_at) - Date.parse(a.created_at) ||
      a.run_id.localeCompare(b.run_id),
  )[0]!;
  const stopped = await teamhub.cancelRun(
    roomId,
    run.run_id,
    channelIdempotencyKey("imessage-stop", run.run_id),
  );
  if (!current(ctx)) return;
  if (!stopped.ok && stopped.status === 401) onSignedOut();
  const status =
    stopped.ok &&
    stopped.value.run_id === run.run_id &&
    stopped.value.agent_actor_id === commandAgentId
      ? stopped.value.status
      : "unconfirmed";
  return formatRunReceipt(command, [{ ...summary(run), stop_status: status }]);
}

export async function handleIMessageRunCommand(
  ctx: IMessageCommandContext,
  command: RunCommand,
  chatId: number,
): Promise<void> {
  if (!current(ctx)) return;
  const text = await receipt(ctx, command).catch(() =>
    command === "stop"
      ? "Could not confirm the stop request. Check /status before retrying."
      : "Could not get the current status from TeamHub.",
  );
  if (!text || !current(ctx)) return;
  await sendIMessageOne(
    { ...ctx.outboundCtx, isStopped: () => !current(ctx) },
    { chatId },
    text,
  ).catch(() =>
    ctx.outboundCtx.log.warn("imessage.command_notice_failed", { command }),
  );
}
