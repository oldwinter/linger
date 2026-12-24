import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { inferModelFamily } from "../runtime-model-call.js";

export interface WikiGeneratedMetadata {
  readonly by: "linger-llm-wiki/1";
  readonly at: string;
  readonly model?: string;
  readonly model_family?: string;
}

/**
 * Builds frontmatter `generated` provenance including the actual compiler
 * model and inferred model family so nightly heterogeneous lint selects a
 * genuinely different reviewer family.
 */
export function buildWikiGeneratedMetadata(
  now: Date,
  compilerModel?: string,
): WikiGeneratedMetadata {
  const trimmed = compilerModel?.trim();
  const modelFamily = trimmed
    ? inferModelFamily(undefined, trimmed)
    : undefined;
  return {
    by: "linger-llm-wiki/1",
    at: now.toISOString(),
    ...(trimmed ? { model: trimmed } : {}),
    ...(modelFamily ? { model_family: modelFamily } : {}),
  };
}

/** Formats the rejection error when a generated page drops human-pinned facts. */
export function formatMissingPinnedFactsError(
  path: string,
  missing: readonly {
    readonly content: string;
    readonly targetSection?: string;
  }[],
): string {
  return `Human pinned facts must be preserved verbatim on ${path}: ${missing
    .map((fact) =>
      fact.targetSection
        ? `[${fact.targetSection}] "${fact.content}"`
        : `"${fact.content}"`,
    )
    .join("; ")}`;
}

/** Builds the allowlisted top-level frontmatter field names for a Wiki node type. */
export function allowedWikiFrontmatterFields(definition: {
  readonly kind: string;
  readonly fields: readonly string[];
}): Set<string> {
  return new Set([
    "type",
    "title",
    "description",
    "language",
    "status",
    ...definition.fields,
    "relations",
    ...(definition.kind === "entity" ? ["items"] : []),
    "graph", // Historical author metadata only; never used for native graph identity/topology.
    "generated",
    "lint_warnings",
  ]);
}

/** A batch checkpoint resumes only under the prompts that wrote it. */
export function agentWikiGenerationKey(promptsRoot: string): string {
  const hash = createHash("sha256").update("agent-wiki/1");
  for (const folder of ["llm-wiki", "memory-agent"]) {
    const prompts = join(promptsRoot, folder);
    for (const file of readdirSync(prompts, {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()) {
      hash
        .update(`\0${folder}/${relative(prompts, file)}\0`)
        .update(readFileSync(file));
    }
  }
  return hash.digest("hex");
}
