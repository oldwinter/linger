import { describe, expect, it } from "vitest";

import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

import {
  appendWikiPromptToDraft,
  buildAskAboutWikiPagePrompt,
  buildDispatchToAgentPayload,
  selectDispatchableAgents,
  wikiLivingActionIdempotencyKey,
} from "./wiki-living-actions-model";

function mockAgent(
  id: string,
  displayName: string,
  agentType: "anotherme" | "general",
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: displayName,
      id,
      kind: "agent",
      tenant_id: "tenant-northstar",
    },
    agent_management_id: `mgmt-${id}`,
    agent_type: agentType,
    configuration_revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Sponsor",
      id: "actor-sponsor",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    description: `${displayName} specialist`,
    instructions: "Help the user.",
    runtime: {
      provider: "anthropic",
      model: "claude",
    } as TeamHubTenantAgent["runtime"],
    skill_bindings: [],
    updated_at: "2026-12-01T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

describe("wiki-living-actions-model", () => {
  it("builds an Ask prompt carrying title, document_id, path, excerpt, link, and question", () => {
    const prompt = buildAskAboutWikiPagePrompt(
      {
        documentId: "document_wiki_123",
        markdown:
          "# LingerX\n\nPersonal AI collaboration workspace with local runtime.",
        pageKey: "projects/lingerx.md",
        title: "LingerX",
        url: "https://linger.example/t/tenant-1/documents/document_wiki_123",
      },
      "What are the open P0 risks?",
    );

    expect(prompt).toContain("What are the open P0 risks?");
    expect(prompt).toContain("Wiki page: LingerX");
    expect(prompt).toContain("Document ID: document_wiki_123");
    expect(prompt).toContain("Path: projects/lingerx.md");
    expect(prompt).toContain("Personal AI collaboration workspace");
    expect(prompt).toContain(
      "Link: https://linger.example/t/tenant-1/documents/document_wiki_123",
    );
  });

  it("uses a default prompt when no explicit question is provided", () => {
    const prompt = buildAskAboutWikiPagePrompt({
      documentId: "document_wiki_123",
      title: "Architecture",
      url: "https://linger.example/t/t1/documents/document_wiki_123",
    });

    expect(prompt).toContain("Let's discuss this Wiki page: Architecture.");
    expect(prompt).toContain("Document ID: document_wiki_123");
  });

  it("preserves unsent composer drafts and avoids duplicate appending", () => {
    const prompt = "Wiki page: LingerX";
    expect(appendWikiPromptToDraft("", prompt)).toBe(prompt);
    const combined = appendWikiPromptToDraft("Existing thought", prompt);
    expect(combined).toBe("Existing thought\n\nWiki page: LingerX");
    expect(appendWikiPromptToDraft(combined, prompt)).toBe(combined);
  });

  it("builds both direct-chat and Work Item payloads for specialist Agent dispatch", () => {
    const payload = buildDispatchToAgentPayload(
      {
        documentId: "document_wiki_456",
        markdown: "# Sync Engine\n\nHandles Obsidian vault sync.",
        pageKey: "topics/sync-engine.md",
        title: "Sync Engine",
        url: "https://linger.example/t/t1/documents/document_wiki_456",
      },
      "Design conflict recovery tests",
    );

    expect(payload.chatMessage).toContain("Design conflict recovery tests");
    expect(payload.chatMessage).toContain("Document ID: document_wiki_456");
    expect(payload.issueTitle).toBe(
      "[Wiki: Sync Engine] Design conflict recovery tests",
    );
    expect(payload.issueDescription).toContain("### Referenced Wiki Page");
    expect(payload.issueDescription).toContain("- Path: topics/sync-engine.md");
  });

  it("filters out Another Me and sorts specialist General Agents alphabetically", () => {
    const selected = selectDispatchableAgents([
      mockAgent("actor-another", "Another Me", "anotherme"),
      mockAgent("actor-ui", "UI Reviewer", "general"),
      mockAgent("actor-arch", "Architect", "general"),
    ]);

    expect(selected.map((agent) => agent.actor.display_name)).toEqual([
      "Architect",
      "UI Reviewer",
    ]);
  });

  it("creates bounded, sanitized idempotency keys", () => {
    const key = wikiLivingActionIdempotencyKey(
      "dispatch-issue",
      "document/with spaces",
      "actor_123",
      "a".repeat(200),
    );
    expect(key.length).toBeLessThanOrEqual(128);
    expect(key).toMatch(/^[A-Za-z0-9._:-]+$/u);
  });
});
