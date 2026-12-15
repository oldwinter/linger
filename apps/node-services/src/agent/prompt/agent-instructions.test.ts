import { describe, expect, it } from "vitest";

import { assembleExecutionContextDeveloperInstructions } from "../agent-features/context-instructions/context-instructions.js";
import {
  extractNeverRedlines,
  extractPermanentRules,
  renderHelperContextBlock,
  renderNeverRedlinesBlock,
  renderWritingStyleProfileBlock,
  STYLE_PROFILE_PROVENANCE_LABEL,
} from "./agent-instructions.js";

describe("Never hard redlines, permanent rules, and writing style prompt injection", () => {
  it("extracts structured ## Never and ## Permanent Rules sections without duplicates", () => {
    const instructions = [
      "## Role",
      "Draft weekly product updates for the leadership team.",
      "",
      "## Never",
      "- Never send or publish externally without my confirmation",
      "- Never fabricate data or metrics",
      "- never fabricate data or metrics",
      "- Never delete original files",
      "",
      "## Permanent Rules",
      "- Keep replies under 3 short paragraphs",
      "- Lead with the decision first",
    ].join("\n");

    expect(extractNeverRedlines(instructions)).toEqual([
      "Never send or publish externally without my confirmation",
      "Never fabricate data or metrics",
      "Never delete original files",
    ]);
    expect(extractPermanentRules(instructions)).toEqual([
      "Keep replies under 3 short paragraphs",
      "Lead with the decision first",
    ]);
  });

  it("injects highest-priority <hard-redlines> into dynamic instructions across all tiers without mutating static prefix", () => {
    const baseInput = {
      agentName: "Release Writer",
      agentActorId: "actor-writer",
      agentType: "general" as const,
      sponsor: { displayName: "Owner", actorId: "actor-owner" },
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      contextKind: "meta" as const,
      roomId: "room-1",
      roomKind: "direct" as const,
    };

    const withoutRedlines = assembleExecutionContextDeveloperInstructions({
      ...baseInput,
      instructionTier: "minimal",
      agentInstructions: "Help draft release notes cleanly.",
    });
    const withRedlines = assembleExecutionContextDeveloperInstructions({
      ...baseInput,
      instructionTier: "minimal",
      agentInstructions: [
        "Help draft release notes cleanly.",
        "",
        "## Never",
        "- Never send externally without confirmation",
        "",
        "## Permanent Rules",
        "- Use plain sentences instead of bullet walls",
      ].join("\n"),
    });

    // Static prompt cache prefix remains byte-identical.
    expect(withRedlines.static).toBe(withoutRedlines.static);
    expect(withRedlines.dynamic).toContain(
      '<hard-redlines priority="highest">',
    );
    expect(withRedlines.dynamic).toContain(
      "- Never send externally without confirmation",
    );
    expect(withRedlines.dynamic).toContain("<permanent-rules>");
    expect(withRedlines.dynamic).toContain(
      "- Use plain sentences instead of bullet walls",
    );
    // Hard redlines appear at the very front of the dynamic section (even in minimal tier).
    const minimalDynamic = withRedlines.dynamic ?? "";
    expect(
      minimalDynamic.startsWith('<hard-redlines priority="highest">'),
    ).toBe(true);

    const alterEgo = assembleExecutionContextDeveloperInstructions({
      agentName: "Release Writer",
      agentActorId: "actor-writer",
      agentType: "general",
      sponsor: { displayName: "Owner", actorId: "actor-owner" },
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      contextKind: "document",
      instructionTier: "full",
      agentInstructions: "## Never\n- Never fabricate metrics\n",
    });
    const docDynamic = alterEgo.dynamic ?? "";
    expect(docDynamic.indexOf("<hard-redlines")).toBeLessThan(
      docDynamic.indexOf("<agent-instructions>"),
    );
  });

  it("renders mounted style-profile.md into <writing-style-profile> without duplicating its excerpt in <helper-context>", () => {
    const styleMarkdown = [
      "# Personal Writing Style Profile",
      "",
      "## Banned AI-Cliche Phrases",
      "- Certainly!",
      "- Delve into",
    ].join("\n");

    const sources = [
      {
        id: "aks-style",
        sourceKind: "note" as const,
        title: "Personal Writing Style Profile",
        provenanceLabel: STYLE_PROFILE_PROVENANCE_LABEL,
        excerpt: styleMarkdown,
      },
      {
        id: "aks-notes",
        sourceKind: "note" as const,
        title: "Release Checklist",
        excerpt: "Always run smoke checks before tagging.",
      },
    ];

    const styleBlock = renderWritingStyleProfileBlock(sources);
    expect(styleBlock).toContain(
      `<writing-style-profile source="${STYLE_PROFILE_PROVENANCE_LABEL}">`,
    );
    expect(styleBlock).toContain("- Delve into");

    const helperBlock = renderHelperContextBlock({
      helperPurpose: "ongoing_help",
      knowledgeSources: sources,
    });
    expect(helperBlock).toContain("Release Checklist");
    expect(helperBlock).toContain("Always run smoke checks before tagging.");
    expect(helperBlock).not.toContain("- Delve into");
  });

  it("returns empty string when no redlines are configured", () => {
    expect(renderNeverRedlinesBlock([])).toBe("");
    expect(extractNeverRedlines("Plain instructions with no sections")).toEqual(
      [],
    );
  });
});
