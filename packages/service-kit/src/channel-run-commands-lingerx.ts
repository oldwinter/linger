export type RunCommand = "status" | "stop";

export interface ChannelRunSummary {
  readonly agent_name: string;
  readonly phase: "queued" | "starting" | "running" | "background";
  readonly created_at: string;
  readonly event_ordinal: number;
  readonly total_tokens?: number;
  readonly stop_status?:
    | "cancel_requested"
    | "canceled"
    | "already_terminal"
    | "unavailable"
    | "unconfirmed";
}

export function parseChannelRunCommand(
  text: string,
  bot: { telegram?: boolean; username?: string; id?: string } = {},
): RunCommand | undefined {
  const input = text.trim();
  if (input.length > 180 || !input.includes("/")) return;
  const match =
    /^(?:(?:@([\p{L}\p{N}_.-]{1,64})|<@!?([a-zA-Z0-9_]{1,64})>)[ \t]+)?\/([a-zA-Z]+)(?:@([a-zA-Z0-9_]{1,32}))?$/u.exec(
      input,
    );
  if (!match) return;
  const [, name, id, verb, suffix] = match;
  const username = bot.username?.trim().replace(/^@/, "").toLowerCase();
  const mention = name?.toLowerCase();
  if (id && id !== bot.id?.trim()) return;
  if (
    mention &&
    mention !== username &&
    mention !== "linger" &&
    mention !== "lingerx"
  )
    return;
  if (
    suffix &&
    (!bot.telegram || (username && username !== suffix.toLowerCase()))
  )
    return;
  const command = verb?.toLowerCase();
  return command === "status" || command === "stop" ? command : undefined;
}

function elapsed(run: ChannelRunSummary): string {
  const seconds = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(run.created_at)) / 1000),
  );
  if (!Number.isFinite(seconds)) return "";
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function agentName(run: ChannelRunSummary): string {
  return run.agent_name.replace(/\s+/g, " ").trim().slice(0, 64) || "Linger";
}

export function formatRunReceipt(
  command: RunCommand,
  runs: readonly ChannelRunSummary[],
): string {
  const first = runs[0];
  if (!first)
    return command === "stop"
      ? "No active task to stop."
      : "No tasks are running right now.";
  if (command === "stop") {
    switch (first.stop_status) {
      case "already_terminal":
        return "The task has already finished.";
      case "unavailable":
        return "Stop is unavailable. The agent service is not connected.";
      case "cancel_requested":
      case "canceled":
        return `Stop requested for ${agentName(first)} (${elapsed(first)}).`;
      default:
        return "Could not confirm the stop request. Check /status before retrying.";
    }
  }
  const lines = runs
    .slice(0, 8)
    .map((run) =>
      [
        agentName(run),
        run.phase,
        elapsed(run),
        run.event_ordinal > 0 ? `event ${run.event_ordinal}` : "",
        run.total_tokens !== undefined ? `${run.total_tokens} tokens` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    );
  if (runs.length > lines.length)
    lines.push(`+ ${runs.length - lines.length} more`);
  return lines.join("\n");
}
