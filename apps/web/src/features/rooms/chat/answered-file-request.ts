import { isRunWorking } from "@/features/teamhub/run-status";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";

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

  // Older aborted attempts must not silence a later, independent result.
  return !runs.some(
    (run) =>
      run.agent.id === agentId &&
      (isRunWorking(run) ||
        run.queued ||
        (Date.parse(run.updated_at) >= Date.parse(request.created_at) &&
          (run.status === "aborted" ||
            run.failure ||
            run.recovery_interrupted_cause))),
  );
}
