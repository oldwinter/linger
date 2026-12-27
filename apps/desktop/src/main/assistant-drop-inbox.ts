import { z } from "zod";

import type { DesktopAssistantDropInboxUpdateRequest } from "../shared/assistant-workspaces-api.js";
import type { DaemonControlRequester } from "./local-vaults.js";

const route = "/v1/storage/assistant-workspaces/drop-inbox";

const statusSchema = z.object({
  instance_id: z.string().optional(),
  agent_id: z.string(),
  workspace_path: z.string(),
  inbox_path: z.string(),
  outbox_path: z.string(),
  rules_path: z.string(),
  rules_exists: z.boolean(),
  enabled: z.boolean(),
  rules_markdown: z.string().optional(),
  rules: z.object({
    enabled: z.boolean(),
    debounce_sec: z.number().int(),
    airgap_only: z.boolean(),
    auto_ocr: z.enum(["off", "local"]),
    output_format: z.enum(["markdown", "json", "text"]),
    max_budget_usd: z.number(),
    move_to_processed: z.boolean(),
    instructions: z.string(),
  }),
  watcher_running: z.boolean(),
  watcher_active: z.boolean().optional(),
  processed_count: z.number().int().nonnegative(),
  rejected_count: z.number().int().nonnegative(),
  last_batch_at_ms: z.number().optional(),
});

export async function requestDropInbox(
  request: DaemonControlRequester,
  headers: Readonly<Record<string, string>>,
  agentId: string,
  update?: DesktopAssistantDropInboxUpdateRequest,
) {
  const response = update
    ? await request(
        "PUT",
        route,
        {
          agent_id: agentId,
          ...(update.enabled !== undefined && { enabled: update.enabled }),
          ...(update.scaffoldOnly !== undefined && {
            scaffold_only: update.scaffoldOnly,
          }),
          ...(update.rulesMarkdown !== undefined && {
            rules_markdown: update.rulesMarkdown,
          }),
        },
        { headers },
      )
    : await request(
        "GET",
        `${route}?agent_id=${encodeURIComponent(agentId)}`,
        undefined,
        { headers },
      );
  if (response.status !== 200)
    throw new Error("Assistant Inbox request failed");
  const result = statusSchema.safeParse(response.body);
  if (!result.success) throw new Error("Incomplete assistant Inbox response");
  const status = result.data;
  if (
    status.agent_id !== agentId ||
    status.enabled !== status.rules.enabled ||
    (!status.rules_exists && (status.enabled || update)) ||
    (update?.enabled !== undefined && status.enabled !== update.enabled)
  ) {
    throw new Error("Assistant Inbox state mismatch");
  }
  // A legacy daemon may acknowledge only the switch. Never retry a document
  // write as a toggle or treat a reconstructed document as a saved draft.
  if (
    update?.rulesMarkdown !== undefined &&
    (!status.rules_markdown?.trim() ||
      status.rules_markdown !== update.rulesMarkdown)
  ) {
    throw new Error("Assistant Inbox document was not confirmed");
  }
  return status;
}
