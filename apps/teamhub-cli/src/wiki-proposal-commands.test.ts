import { describe, expect, it, vi } from "vitest";
import { createInputReader, parseArguments } from "./command-input.js";
import { wikiProposalCommandDefinitions } from "./wiki-proposal-commands.js";

const proposeCommand = wikiProposalCommandDefinitions[0]!;

describe("teamhub wiki propose", () => {
  it("parses flags, repeatable --ref, and submits to /api/agent/v1/wiki/proposals", async () => {
    const parsed = parseArguments(
      [
        "--page",
        "adrs/river-queue",
        "--kind",
        "add_adr",
        "--title",
        "Adopt River on PostgreSQL",
        "--section",
        "Decision",
        "--content",
        "Use River for durable background jobs.",
        "--ref",
        "PR #789",
        "--ref",
        "document://doc_1",
      ],
      proposeCommand.options,
    );
    const { input } = await proposeCommand.normalize(
      parsed,
      createInputReader({ cwd: process.cwd() }),
    );
    expect(input).toEqual({
      page_key: "adrs/river-queue",
      kind: "add_adr",
      title: "Adopt River on PostgreSQL",
      target_section: "Decision",
      content: "Use River for durable background jobs.",
      source_refs: ["PR #789", "document://doc_1"],
    });

    const post = vi.fn().mockResolvedValue({
      data: {
        proposal: {
          id: "wprop_123",
          page_key: "adrs/river-queue",
          kind: "add_adr",
          title: "Adopt River on PostgreSQL",
          target_section: "Decision",
          content: "Use River for durable background jobs.",
          source_refs: ["PR #789", "document://doc_1"],
          status: "pending",
          proposer_actor_id: "actor_bot",
          created_at: "2026-12-13T01:00:00Z",
        },
      },
      response: new Response(null, { status: 201 }),
    });
    const result = await proposeCommand.execute!(input, {
      client: { api: { POST: post } } as never,
      config: {} as never,
      cwd: process.cwd(),
    } as never);
    expect(post).toHaveBeenCalledWith("/api/agent/v1/wiki/proposals", {
      body: input,
    });
    const rendered = proposeCommand.render!(result);
    expect(rendered).toContain("Proposal ID: wprop_123");
    expect(rendered).toContain("Page: adrs/river-queue");
    expect(rendered).toContain("Sources: PR #789, document://doc_1");
  });

  it("reads content from stdin via --content-file - and rejects invalid kind", async () => {
    const parsedStdin = parseArguments(
      [
        "--page",
        "runbooks/migrations",
        "--kind",
        "add_runbook",
        "--title",
        "Verify max+1 migration",
        "--content-file",
        "-",
      ],
      proposeCommand.options,
    );
    const { input } = await proposeCommand.normalize(
      parsedStdin,
      createInputReader({
        cwd: process.cwd(),
        readInput: async () =>
          "Always check latest migration before opening a PR.\n",
      }),
    );
    expect(input).toEqual({
      page_key: "runbooks/migrations",
      kind: "add_runbook",
      title: "Verify max+1 migration",
      content: "Always check latest migration before opening a PR.",
    });

    const badKind = parseArguments(
      [
        "--page",
        "projects/lingerx",
        "--kind",
        "invalid_kind",
        "--title",
        "Title",
        "--content",
        "Body",
      ],
      proposeCommand.options,
    );
    await expect(
      proposeCommand.normalize(
        badKind,
        createInputReader({ cwd: process.cwd() }),
      ),
    ).rejects.toThrow(/--kind/);
  });
});
