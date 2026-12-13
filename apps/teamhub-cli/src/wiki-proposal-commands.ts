import type { components as WikiProposalApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  oneOf,
  option,
  requiredOption,
  values,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type WikiProposalKind =
  WikiProposalApiComponents["schemas"]["AgentWikiProposalKind"];
type CreateProposalBody =
  WikiProposalApiComponents["schemas"]["AgentCreateWikiProposalRequest"];
type CreateProposalResponse =
  WikiProposalApiComponents["schemas"]["AgentCreateWikiProposalResponse"];

const VALID_PROPOSAL_KINDS = new Set<WikiProposalKind>([
  "add_fact",
  "update_claim",
  "add_adr",
  "add_runbook",
  "add_idea",
  "correction",
]);

const MAX_SOURCE_REFS = 20;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function renderWikiProposalResult(result: Record<string, unknown>): string {
  const proposal = result.proposal as Record<string, unknown> | undefined;
  if (!proposal) return "Wiki proposal submitted.";
  const refs = Array.isArray(proposal.source_refs) ? proposal.source_refs : [];
  const rows = [
    "Wiki proposal submitted for Human review",
    `Proposal ID: ${line(proposal.id)}`,
    `Status: ${line(proposal.status)}`,
    `Page: ${line(proposal.page_key)}`,
    `Kind: ${line(proposal.kind)}`,
    `Title: ${line(proposal.title)}`,
  ];
  if (typeof proposal.target_section === "string" && proposal.target_section) {
    rows.push(`Section: ${line(proposal.target_section)}`);
  }
  if (refs.length > 0) {
    rows.push(`Sources: ${refs.map((ref) => line(ref)).join(", ")}`);
  }
  return rows.join("\n");
}

const wikiProposeCommand: CommandDefinition = {
  command: ["wiki", "propose"],
  toolName: "propose_wiki_update",
  operationId: false,
  readOnly: false,
  description:
    "Submit a structured, cited Personal Wiki write proposal for your bound Sponsor Human to review and merge.",
  usage: [
    "teamhub wiki propose --page <page-key> --kind <add_fact|update_claim|add_adr|add_runbook|add_idea|correction> --title <title> (--content <text> | --content-file <path>) [--section <heading>] [--ref <citation>...]",
  ],
  options: {
    "--page": {
      description:
        "Target Personal Wiki page key (for example projects/lingerx, adrs/river-queue, runbooks/migration-recovery, or ideas/multi-agent-wiki).",
    },
    "--kind": {
      description:
        "Proposal kind: add_fact, update_claim, add_adr, add_runbook, add_idea, or correction.",
    },
    "--title": {
      description: "Concise proposal title, 1-200 characters.",
    },
    "--content": {
      description:
        "Proposed factual update, ADR, runbook step, idea, or correction (1-4000 characters).",
    },
    "--content-file": {
      description:
        "Read the proposal content from a UTF-8 file, or - for stdin.",
    },
    "--section": {
      description: "Optional target Markdown section heading within the page.",
    },
    "--ref": {
      description:
        "Supporting source citation (document ID, teamhub:// URI, PR URL, or commit SHA). Repeat up to 20 times.",
      repeatable: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      page_key: { type: "string", minLength: 1, maxLength: 512 },
      kind: {
        type: "string",
        enum: [
          "add_fact",
          "update_claim",
          "add_adr",
          "add_runbook",
          "add_idea",
          "correction",
        ],
      },
      title: { type: "string", minLength: 1, maxLength: 200 },
      target_section: { type: "string", maxLength: 200 },
      content: { type: "string", minLength: 1, maxLength: 4000 },
      source_refs: {
        type: "array",
        maxItems: MAX_SOURCE_REFS,
        items: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    required: ["page_key", "kind", "title", "content"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["proposal"],
    properties: {
      proposal: {
        type: "object",
        required: [
          "id",
          "page_key",
          "kind",
          "title",
          "target_section",
          "content",
          "source_refs",
          "status",
          "proposer_actor_id",
          "created_at",
        ],
        properties: {
          id: { type: "string" },
          page_key: { type: "string" },
          kind: {
            type: "string",
            enum: [
              "add_fact",
              "update_claim",
              "add_adr",
              "add_runbook",
              "add_idea",
              "correction",
            ],
          },
          title: { type: "string" },
          target_section: { type: "string" },
          content: { type: "string" },
          source_refs: { type: "array", items: { type: "string" } },
          status: {
            type: "string",
            enum: ["pending", "accepted", "rejected"],
          },
          proposer_actor_id: { type: "string" },
          created_at: { type: "string" },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  normalize: async (args, reader) => {
    assertPositionals(args, 0);
    const pageKey = requiredOption(args, "--page").trim();
    if (!pageKey || [...pageKey].length > 512) {
      throw invalidFlag(
        "--page",
        "invalid_format",
        "Expected a non-empty Wiki page key (1-512 characters).",
      );
    }
    const rawKind = requiredOption(args, "--kind").trim() as WikiProposalKind;
    if (!VALID_PROPOSAL_KINDS.has(rawKind)) {
      throw invalidFlag(
        "--kind",
        "invalid_value",
        "Expected one of add_fact, update_claim, add_adr, add_runbook, add_idea, or correction.",
      );
    }
    const title = requiredOption(args, "--title").trim();
    if (!title || [...title].length > 200) {
      throw invalidFlag(
        "--title",
        "out_of_range",
        "Expected a non-empty proposal title (1-200 characters).",
      );
    }
    const inline = option(args, "--content");
    const file = option(args, "--content-file");
    oneOf(args, ["--content", "--content-file"]);
    const content = (
      inline ?? (await reader.text(file!, "--content-file"))
    ).trim();
    if (!content || [...content].length > 4000) {
      throw invalidFlag(
        inline !== undefined ? "--content" : "--content-file",
        "out_of_range",
        "Proposal content must be 1-4000 characters.",
      );
    }
    const section = option(args, "--section")?.trim();
    if (section !== undefined && [...section].length > 200) {
      throw invalidFlag(
        "--section",
        "out_of_range",
        "Section heading must be at most 200 characters.",
      );
    }
    const refs = values(args, "--ref")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (refs.length > MAX_SOURCE_REFS) {
      throw invalidFlag(
        "--ref",
        "out_of_range",
        `At most ${MAX_SOURCE_REFS} source citations may be attached.`,
      );
    }
    for (const ref of refs) {
      if ([...ref].length > 512) {
        throw invalidFlag(
          "--ref",
          "out_of_range",
          "Each source citation must be at most 512 characters.",
        );
      }
    }
    const body: CreateProposalBody = {
      page_key: pageKey,
      kind: rawKind,
      title,
      content,
      ...(section ? { target_section: section } : {}),
      ...(refs.length > 0 ? { source_refs: refs } : {}),
    };
    return { input: body as unknown as Record<string, unknown> };
  },
  execute: async (input, context) => {
    const body = input as unknown as CreateProposalBody;
    const data: CreateProposalResponse = await teamHubData(
      context.client.api.POST("/api/agent/v1/wiki/proposals", { body }),
    );
    return { proposal: data.proposal };
  },
  render: renderWikiProposalResult,
};

export const wikiProposalCommandDefinitions: readonly CommandDefinition[] = [
  wikiProposeCommand,
];
