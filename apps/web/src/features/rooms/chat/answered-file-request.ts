import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

// The streaming collection includes terminal history, oldest first.
function latestRun(runs: readonly TeamHubRunStatus[], agentId?: string) {
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index]!;
    if (!agentId || run.agent.id === agentId) return run;
  }
  return undefined;
}

function belongsToTurn(run: TeamHubRunStatus, request: TeamHubMessage) {
  const sent = Date.parse(request.created_at);
  return (
    Date.parse(run.created_at) >= sent && Date.parse(run.updated_at) >= sent
  );
}

export function hasCurrentRunFailure(
  messages: readonly TeamHubMessage[],
  runs: readonly TeamHubRunStatus[],
  currentActorId?: string,
  agentId?: string,
) {
  const latest = latestRun(runs, agentId);
  if (!latest?.failure || latest.replied) return false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (
      message.author.id === currentActorId &&
      message.message_kind === "conversation" &&
      !message.card
    ) {
      return belongsToTurn(latest, message);
    }
  }
  return true;
}

// Only use delivery metadata. An attachment tells us nothing about the
// purpose of the task, so choosing a template is always an explicit action.
export function hasAnsweredFileRequest(
  messages: readonly TeamHubMessage[],
  runs: readonly TeamHubRunStatus[],
  currentActorId?: string,
  agentId?: string,
) {
  const request = messages.at(-2);
  const answer = messages.at(-1);
  if (
    !currentActorId ||
    !agentId ||
    !request ||
    request.author.id !== currentActorId ||
    request.message_kind !== "conversation" ||
    request.card ||
    !request.attachments?.length ||
    !answer ||
    answer.author.id !== agentId ||
    answer.message_kind !== "conversation" ||
    answer.card ||
    !answer.segments?.length ||
    (answer.reply_to_message_id && answer.reply_to_message_id !== request.id)
  )
    return false;

  const latest = latestRun(runs, agentId);
  if (
    latest &&
    belongsToTurn(latest, request) &&
    (latest.status === "aborted" ||
      latest.failure ||
      latest.recovery_interrupted_cause)
  )
    return false;
  return !runs.some(
    (run) => run.agent.id === agentId && (isRunWorking(run) || run.queued),
  );
}
