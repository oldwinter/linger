import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import { wikiPageExcerpt } from "./wiki-page-share";

export interface WikiPageActionContext {
  documentId: string;
  title: string;
  pageKey?: string;
  markdown?: string;
  url: string;
}

/**
 * Builds the structured prompt sent to Another Me when asking about a Wiki
 * page. Carries the page title, document_id, optional page path, bounded
 * summary excerpt, link, and the user's question.
 */
export function buildAskAboutWikiPagePrompt(
  context: WikiPageActionContext,
  question?: string,
): string {
  const title = context.title.trim() || context.documentId;
  const trimmedQuestion = (question ?? "").trim();
  const excerpt = context.markdown ? wikiPageExcerpt(context.markdown) : "";
  const headerLines = [
    trimmedQuestion ||
      `Let's discuss this Wiki page: ${title}. What stands out or needs follow-up?`,
    "",
    `Wiki page: ${title}`,
    `Document ID: ${context.documentId}`,
  ];
  if (context.pageKey?.trim()) {
    headerLines.push(`Path: ${context.pageKey.trim()}`);
  }
  if (excerpt) {
    headerLines.push(`Summary: ${excerpt}`);
  }
  if (context.url.trim()) {
    headerLines.push(`Link: ${context.url.trim()}`);
  }
  return headerLines.join("\n");
}

/** Keeps an unsent composer draft and appends the Wiki prompt once. */
export function appendWikiPromptToDraft(
  currentBody: string,
  prompt: string,
): string {
  const trimmed = currentBody.replace(/\s+$/u, "");
  if (!trimmed) return prompt;
  if (trimmed.includes(prompt)) return trimmed;
  return `${trimmed}\n\n${prompt}`;
}

export interface WikiAgentDispatchPayload {
  /** Direct chat message posted into the Agent's Direct Room. */
  chatMessage: string;
  /** Concise title for an optional assigned Work Item (`issue`). */
  issueTitle: string;
  /** Detailed description for the Work Item carrying full Wiki reference. */
  issueDescription: string;
}

/**
 * Builds both the Direct Room dispatch message and the Work Item payload for
 * assigning a specialist Agent to act on a Wiki page.
 */
export function buildDispatchToAgentPayload(
  context: WikiPageActionContext,
  instruction: string,
): WikiAgentDispatchPayload {
  const title = context.title.trim() || context.documentId;
  const trimmedInstruction = instruction.trim();
  const excerpt = context.markdown ? wikiPageExcerpt(context.markdown) : "";
  const refLines = [
    `Wiki page: ${title}`,
    `Document ID: ${context.documentId}`,
    ...(context.pageKey?.trim() ? [`Path: ${context.pageKey.trim()}`] : []),
    ...(excerpt ? [`Summary: ${excerpt}`] : []),
    ...(context.url.trim() ? [`Link: ${context.url.trim()}`] : []),
  ];

  const chatMessage = [trimmedInstruction, "", ...refLines].join("\n");
  const rawIssueTitle = `[Wiki: ${title}] ${trimmedInstruction}`;
  const issueTitle =
    rawIssueTitle.length <= 220
      ? rawIssueTitle
      : `${rawIssueTitle.slice(0, 219).trimEnd()}\u2026`;
  const issueDescription = [
    trimmedInstruction,
    "",
    "### Referenced Wiki Page",
    ...refLines.map((line) => `- ${line}`),
  ].join("\n");

  return { chatMessage, issueTitle, issueDescription };
}

/**
 * Returns specialist General Agents eligible for Wiki page dispatch, sorted by
 * display name. Another Me is excluded because it has a dedicated "Ask about
 * this page" entry point.
 */
export function selectDispatchableAgents(
  agents: readonly TeamHubTenantAgent[],
): TeamHubTenantAgent[] {
  return agents
    .filter((agent) => agent.agent_type !== "anotherme")
    .slice()
    .sort((left, right) =>
      left.actor.display_name.localeCompare(right.actor.display_name),
    );
}

/**
 * Deterministic bounded idempotency key for living-page messages and Work Items
 * so retries replay safely without creating duplicate dispatches.
 */
export function wikiLivingActionIdempotencyKey(
  kind: "ask" | "dispatch-chat" | "dispatch-issue",
  documentId: string,
  targetId: string,
  nonce: string,
): string {
  const raw = `wiki-${kind}:${documentId}:${targetId}:${nonce}`;
  return raw.replace(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 128);
}
