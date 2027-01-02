import { posix } from "node:path";

import { parseFrontmatterFields } from "openwiki/dist/okf/frontmatter.js";
import { isRecord } from "@linger/service-kit";

import {
  assertSafeSingleSegment,
  PinnedDirFd,
  unlinkConfinedEntryInDirFd,
  withPinnedDirFd,
} from "../confined-dirfd-core.js";
import { writeConfinedFileInDirFd } from "../confined-dirfd-ops.js";
import { pinParentDir } from "../confined-file-io.js";
import { isComputerOffline, ModelCallError } from "../runtime-model-call.js";
import { redactSensitiveText } from "../sensitive-text.js";
import { truncateUtf16 } from "../text-truncate.js";
import {
  checkpointTree,
  isPublishableWikiMarkdownPath,
  MAX_WIKI_PAGE_BYTES,
} from "./actor-wiki/wiki-workspace.js";
import { ActorAssetError } from "./actor-wiki/actor-asset-client.js";
import { wikiLogger } from "./log.js";
import {
  canonicalRawSourceUrl,
  isRawSourceUrl,
  OMITTED_PERSONAL_PAGES,
  rawSourceUrlsIn,
} from "./personal-wiki-policy.js";
import {
  normalizeRegisteredNodeMetadata,
  WikiCandidateValidationError,
} from "./wiki-candidate-validation.js";
import {
  pathExistsConfined,
  readConfinedTextInDirFd,
  readConfinedWikiFile,
  removeConfinedWikiPath,
  writeConfinedWikiFile,
} from "./wiki-confined-fs.js";
import { makeConfinedTreeWritableStrict } from "./wiki-confined-tree-ops.js";

/**
 * The candidate Wiki tree a generation builds in its operation directory:
 * application-owned index pages, provenance bookkeeping, and the error
 * mapping TeamHub reads.
 */

const INDEX_EXCLUDED_FILES = new Set(["index.md", "log.md", "INSTRUCTIONS.md"]);
const MAX_INDEX_TREE_DEPTH = 64;

/**
 * Writes every directory's index.md from its pages' titles and descriptions
 * and its subdirectories, in the deterministic OpenWiki index format. A
 * directory without pages gets none.
 */
export async function synchronizeWikiIndexes(directory: string): Promise<void> {
  const pinnedRoot = await pinParentDir(directory, "Wiki index");
  const visit = async (
    dirFd: PinnedDirFd,
    isRoot: boolean,
    depth: number,
  ): Promise<boolean> => {
    if (depth > MAX_INDEX_TREE_DEPTH) {
      throw new Error("Wiki index directory nesting exceeds maximum depth");
    }
    const files: { href: string; label: string; description?: string }[] = [];
    const directories: { href: string; label: string }[] = [];
    for (const name of await dirFd.readdirNames("Wiki index")) {
      if (name.startsWith(".")) continue;
      assertSafeSingleSegment(name, "Wiki index");
      const stat = await dirFd.lstatEntry(name, "Wiki index");
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        throw new Error("Wiki index directory must not contain a symlink");
      }
      if (stat.isDirectory()) {
        const childFd = await dirFd.openChildDirFd(name, "Wiki index", {
          dev: stat.dev,
          ino: stat.ino,
        });
        if (!childFd) continue;
        let hasContent: boolean;
        try {
          hasContent = await visit(childFd, false, depth + 1);
        } finally {
          await childFd.close();
        }
        if (hasContent) {
          directories.push({
            href: `${encodeURIComponent(name)}/`,
            label: name,
          });
        }
        continue;
      }
      if (!stat.isFile()) {
        throw new Error("Wiki index directory must not contain a special file");
      }
      if (stat.nlink !== 1n) {
        throw new Error(
          "Wiki index directory must not contain a hard-linked file",
        );
      }
      if (!name.endsWith(".md") || INDEX_EXCLUDED_FILES.has(name)) {
        continue;
      }
      const raw = await readConfinedTextInDirFd(dirFd, name, {
        label: `Wiki index page (${name})`,
        maxBytes: MAX_WIKI_PAGE_BYTES,
      });
      const fields = parseFrontmatterFields(raw) ?? {};
      const title = usableString(fields.title);
      const description = usableString(fields.description);
      files.push({
        href: encodeURIComponent(name),
        label: title ?? posix.basename(name, ".md"),
        ...(description ? { description } : {}),
      });
    }
    if (!isRoot && files.length + directories.length === 0) {
      await unlinkConfinedEntryInDirFd(dirFd, "index.md", {
        label: "Wiki index",
      });
      return false;
    }
    const sections = [
      renderIndexLinks("Files", files),
      renderIndexLinks("Directories", directories),
    ]
      .filter(Boolean)
      .join("\n\n");
    const version = isRoot ? '---\nokf_version: "0.2"\n---\n\n' : "";
    await writeConfinedFileInDirFd(
      dirFd,
      "index.md",
      `${version}${sections || "# Files"}\n`,
      { label: "Wiki index", fileMode: 0o600 },
    );
    return true;
  };
  await withPinnedDirFd(pinnedRoot, "Wiki index", (rootFd) =>
    visit(rootFd, true, 0),
  );
}

function renderIndexLinks(
  heading: string,
  links: { href: string; label: string; description?: string }[],
): string {
  if (links.length === 0) return "";
  const items = links
    .sort((left, right) => left.href.localeCompare(right.href))
    .map(({ description, href, label }) => {
      const link = `- [${label.replace(/([\\[\]])/gu, "\\$1")}](${href})`;
      return description ? `${link} - ${description}` : link;
    });
  return `# ${heading}\n\n${items.join("\n")}`;
}

function usableString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function generationInvocationError(error: unknown): ActorAssetError {
  if (error instanceof ActorAssetError) return error;
  const detail =
    error instanceof Error && error.message.trim()
      ? truncateUtf16(
          redactSensitiveText(error.message).replace(/\s+/gu, " ").trim(),
          500,
        )
      : undefined;
  // A request too large for one invocation fails again on every retry.
  if (error instanceof ModelCallError && error.kind === "invalid_request")
    return new ActorAssetError(
      "WIKI_OPERATION_FAILED",
      `Wiki generation failed${detail ? `: ${detail}` : ""}`,
      "terminal",
      { cause: error },
    );
  // TeamHub waits for the Computer instead of spending a refresh attempt.
  if (isComputerOffline(error))
    return new ActorAssetError(
      "WIKI_COMPUTER_OFFLINE",
      `The Wiki owner's Computer is offline${detail ? `: ${detail}` : ""}`,
      "retryable",
      { cause: error },
    );
  if (error instanceof ModelCallError && error.rateLimited)
    return new ActorAssetError(
      "WIKI_RUNTIME_RATE_LIMITED",
      `The Wiki owner's Local Computer Runtime hit a rate or quota limit${detail ? `: ${detail}` : ""}`,
      "terminal",
      { cause: error },
    );
  if (error instanceof ModelCallError && error.kind === "runtime_unavailable") {
    if (error.runtimeOutcome === "runtime_incompatible")
      return new ActorAssetError(
        "WIKI_RUNTIME_INCOMPATIBLE",
        `The Wiki owner's Local Computer Runtime is incompatible${detail ? `: ${detail}` : ""}`,
        "terminal",
        { cause: error },
      );
    if (error.runtimeOutcome === "auth_required")
      return new ActorAssetError(
        "WIKI_RUNTIME_AUTH_REQUIRED",
        `The Wiki owner's Local Computer Runtime requires sign-in${detail ? `: ${detail}` : ""}`,
        "terminal",
        { cause: error },
      );
    return new ActorAssetError(
      "WIKI_RUNTIME_UNAVAILABLE",
      `The Wiki owner's Local Computer Runtime is unavailable${detail ? `: ${detail}` : ""}`,
      "retryable",
      { cause: error },
    );
  }
  return new ActorAssetError(
    "WIKI_OPERATION_RETRYABLE",
    `Wiki Runtime run is temporarily unavailable${detail ? `: ${detail}` : ""}`,
    "retryable",
    { cause: error },
  );
}

export function logGenerationStep(
  phase: string,
  startedAt: number,
  fields: Record<string, number | undefined> = {},
): void {
  wikiLogger().log("info", "wiki.generation_phase", {
    phase,
    duration_ms: Date.now() - startedAt,
    ...fields,
  });
}

export function safeRunError(error: unknown): string {
  if (error instanceof WikiCandidateValidationError) {
    return truncateUtf16(
      `Wiki candidate validation failed: ${[...new Set(error.issues.map((issue) => issue.code))].join(", ")}`,
      512,
    );
  }
  return error instanceof ActorAssetError
    ? truncateUtf16(redactSensitiveText(error.message), 512)
    : "Wiki generation failed";
}

export async function removeOmittedPersonalPages(
  directory: string,
): Promise<void> {
  for (const relativePath of OMITTED_PERSONAL_PAGES) {
    await removeConfinedWikiPath(directory, relativePath, {
      label: "Wiki omitted page",
      recursive: true,
    });
  }
}

export async function existingTeamHubSourceUrlsByPage(
  directory: string,
  paths: Iterable<string>,
): Promise<Map<string, string[]>> {
  const resourcesByPage = new Map<string, string[]>();
  for (const relativePath of paths) {
    if (
      !isPublishableWikiMarkdownPath(relativePath) ||
      isIndexPage(relativePath)
    )
      continue;
    const content = await readConfinedWikiFile(
      directory,
      relativePath,
      "Wiki page",
      MAX_WIKI_PAGE_BYTES,
    );
    const resources = new Set(
      rawSourceUrlsIn(content).map(canonicalRawSourceUrl),
    );
    const fields = parseFrontmatterFields(content);
    for (const source of Array.isArray(fields?.sources) ? fields.sources : []) {
      if (!isRecord(source) || typeof source.resource !== "string") continue;
      const canonical = canonicalRawSourceUrl(source.resource);
      if (isRawSourceUrl(canonical)) resources.add(canonical);
    }
    if (resources.size > 0) {
      resourcesByPage.set(relativePath, [...resources].sort());
    }
  }
  return resourcesByPage;
}

export async function normalizeChangedMemoryNodeMetadata(
  directory: string,
  baseline: ReadonlyMap<string, string>,
): Promise<void> {
  for (const [relativePath, digest] of await checkpointTree(directory)) {
    if (
      !relativePath.endsWith(".md") ||
      isIndexPage(relativePath) ||
      baseline.get(relativePath) === digest
    ) {
      continue;
    }
    const content = await readConfinedWikiFile(
      directory,
      relativePath,
      "Wiki page",
      MAX_WIKI_PAGE_BYTES,
    );
    const normalized = normalizeRegisteredNodeMetadata(relativePath, content);
    if (normalized !== content) {
      await writeConfinedWikiFile(directory, relativePath, normalized, {
        label: "Wiki page",
      });
    }
  }
}

export function isIndexPage(path: string): boolean {
  return path === "index.md" || path.endsWith("/index.md");
}

export async function pathExists(path: string): Promise<boolean> {
  return pathExistsConfined(path, "Wiki path");
}

export async function makeTreeWritable(directory: string): Promise<void> {
  await makeConfinedTreeWritableStrict(
    directory,
    "Wiki candidate baseline",
    0o750,
    0o640,
  );
}
