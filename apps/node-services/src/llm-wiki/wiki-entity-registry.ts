import { parseOkfFrontmatter } from "@linger/knowledge-format";
import { isNodeError } from "@linger/service-kit";
import {
  assertSafeSingleSegment,
  PinnedDirFd,
  withPinnedDirFd,
} from "../confined-dirfd-core.js";
import {
  assertNoSymlinkAncestors,
  pinParentDir,
  type PinnedParentDir,
} from "../confined-file-io.js";
import { MAX_WIKI_PAGE_BYTES } from "./actor-wiki/wiki-workspace.js";
import {
  PERSONAL_WIKI_ENTITY_TYPES,
  type PersonalWikiNodeTypeId,
} from "./personal-wiki-node-types.js";
import { readConfinedTextInDirFd } from "./wiki-confined-fs.js";
import { truncateUtf16WithEllipsis } from "../text-truncate.js";

const MAX_ENTITY_TREE_DEPTH = 64;

/**
 * A read-only index of the existing durable pages: routing tasks see it (or
 * its candidates) to map new evidence to existing entities. Never published.
 */

const MAX_SUMMARY_CHARS = 160;

/** One existing durable page as the registry lists it. */
export interface WikiEntityEntry {
  path: string;
  type: PersonalWikiNodeTypeId;
  name: string;
  aliases: string[];
  parts: string[];
  updated: string | undefined;
  description: string;
}

/** Every durable page under `wikiRoot`, by type and path. */
export async function readEntityIndex(
  wikiRoot: string,
): Promise<WikiEntityEntry[]> {
  await assertNoSymlinkAncestors(wikiRoot, "Wiki entity registry");
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = await pinParentDir(wikiRoot, "Wiki entity registry");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return [];
    throw error;
  }
  const entries: WikiEntityEntry[] = [];
  await withPinnedDirFd(pinnedRoot, "Wiki entity registry", async (rootFd) => {
    for (const definition of PERSONAL_WIKI_ENTITY_TYPES) {
      const defFd = await rootFd.openChildDirFd(
        definition.directory,
        "Wiki entity registry",
      );
      if (!defFd) continue;
      let pages: { readonly path: string; readonly content: string }[];
      try {
        pages = await readMarkdownPagesInDirFd(defFd, definition.directory, 0);
      } finally {
        await defFd.close();
      }
      pages.sort((left, right) =>
        left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
      );
      for (const { path: pagePath, content } of pages) {
        const fields = parseOkfFrontmatter(content).fields ?? {};
        entries.push({
          path: pagePath,
          type: definition.id,
          name:
            text(fields[definition.nameField]) ||
            text(fields.title) ||
            (/^# (.+)$/mu.exec(content)?.[1] ?? "").trim() ||
            "unknown",
          aliases: Array.isArray(fields.aliases)
            ? fields.aliases.map(text).filter(Boolean)
            : [],
          parts: entityParts(content, definition.partsSection),
          updated: latestChangeDate(content),
          description: clip(text(fields.description)),
        });
      }
    }
  });
  return entries;
}

/** The registry file: one line per page, grouped by type. */
export function renderEntityRegistry(
  entries: readonly WikiEntityEntry[],
): string {
  const lines = [
    "# Existing Wiki entities",
    "",
    "Application-generated and read-only. Use it to find existing entities before writing; it is navigation, not evidence.",
    "Each line: path | name | aliases | parts | last update | summary.",
  ];
  for (const definition of PERSONAL_WIKI_ENTITY_TYPES) {
    lines.push("", `## ${definition.directory}/ (${definition.id})`);
    const pages = entries.filter((entry) => entry.type === definition.id);
    lines.push(
      ...(pages.length
        ? pages.map(
            (entry) =>
              `- ${[
                entry.path,
                entry.name,
                `aliases: ${entry.aliases.join("; ") || "none"}`,
                `parts: ${entry.parts.join("; ") || "none"}`,
                `updated: ${entry.updated ?? "unknown"}`,
                entry.description,
              ]
                .filter(Boolean)
                .join(" | ")}`,
          )
        : ["- none"]),
    );
  }
  return `${lines.join("\n")}\n`;
}

async function readMarkdownPagesInDirFd(
  dirFd: PinnedDirFd,
  relativePrefix: string,
  depth: number,
): Promise<{ readonly path: string; readonly content: string }[]> {
  if (depth > MAX_ENTITY_TREE_DEPTH) {
    throw new Error("Wiki entity registry nesting exceeds maximum depth");
  }
  const pages: { readonly path: string; readonly content: string }[] = [];
  for (const name of await dirFd.readdirNames("Wiki entity registry")) {
    assertSafeSingleSegment(name, "Wiki entity registry");
    const stat = await dirFd.lstatEntry(name, "Wiki entity registry");
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error("Wiki entity registry must not contain a symlink");
    }
    const relativePath = `${relativePrefix}/${name}`;
    if (stat.isDirectory()) {
      const childFd = await dirFd.openChildDirFd(name, "Wiki entity registry", {
        dev: stat.dev,
        ino: stat.ino,
      });
      if (!childFd) continue;
      try {
        pages.push(
          ...(await readMarkdownPagesInDirFd(childFd, relativePath, depth + 1)),
        );
      } finally {
        await childFd.close();
      }
    } else if (stat.isFile()) {
      if (stat.nlink !== 1n) {
        throw new Error(
          "Wiki entity registry must not contain a hard-linked file",
        );
      }
      if (name.endsWith(".md") && name !== "index.md") {
        const content = await readConfinedTextInDirFd(dirFd, name, {
          label: `Wiki entity page (${relativePath})`,
          maxBytes: MAX_WIKI_PAGE_BYTES,
        });
        pages.push({ path: relativePath, content });
      }
    } else {
      throw new Error("Wiki entity registry must not contain a special file");
    }
  }
  return pages;
}

/** Subheadings inside one H2 section: the entity's recorded parts. */
export function entityParts(content: string, section: string): string[] {
  const body = new RegExp(
    `^## ${escapeRegExp(section)}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`,
    "mu",
  ).exec(content)?.[1];
  if (!body) return [];
  return [...body.matchAll(/^#{3,6} (.+)$/gmu)].map((match) =>
    match[1]!.replace(/^[A-Z][A-Za-z ]{0,30}:\s+/u, "").trim(),
  );
}

/** The newest dated entry in the page's Change Log. */
function latestChangeDate(content: string): string | undefined {
  const log = /^## Change Log\s*$([\s\S]*?)(?=^## |(?![\s\S]))/mu.exec(
    content,
  )?.[1];
  const dates = [...(log ?? "").matchAll(/^\s*-\s*(\d{4}-\d{2}-\d{2})/gmu)].map(
    (match) => match[1]!,
  );
  return dates.sort().at(-1);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

function clip(value: string): string {
  return truncateUtf16WithEllipsis(value, MAX_SUMMARY_CHARS);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
