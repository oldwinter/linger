import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";

import type {
  SelfRefineDocument,
  SelfRefineDocumentKind,
} from "./local-arena/index.js";
import type { WikiExcerptSource } from "./lora-forge/index.js";

const MAX_AGENT_WORKSPACES = 16;
const MAX_SOURCE_FILE_BYTES = 128 * 1024;
const MAX_CONTENT_CHARS = 24_000;
const MAX_TITLE_CHARS = 200;
const MAX_TAGS = 12;
const MAX_EXISTING_LINKS = 32;
const DEFAULT_SELF_REFINE_LIMIT = 24;
const DEFAULT_LORA_WIKI_LIMIT = 200;

const IGNORED_FILENAMES = new Set([
  "index.md",
  "readme.md",
  "instructions.md",
  "_plan.md",
]);

interface SourceFolderSpec {
  readonly relativeDir: string;
  readonly category: string;
  readonly kind: SelfRefineDocumentKind;
}

const WIKI_SOURCE_FOLDERS: readonly SourceFolderSpec[] = [
  { relativeDir: "knowledge/projects", category: "projects", kind: "wiki" },
  { relativeDir: "knowledge/topics", category: "topics", kind: "wiki" },
  { relativeDir: "knowledge/clients", category: "clients", kind: "wiki" },
  { relativeDir: "knowledge/people", category: "people", kind: "wiki" },
  { relativeDir: "timeline/meetings", category: "meetings", kind: "wiki" },
  { relativeDir: "timeline/daily", category: "daily", kind: "draft_note" },
];

export interface LoadLocalWikiSourcesOptions {
  /** Maximum number of documents returned after recency sorting. */
  readonly maxDocuments?: number;
}

interface DiscoveredLocalMarkdownDoc {
  readonly id: string;
  readonly kind: SelfRefineDocumentKind;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly existingLinks: readonly string[];
  readonly updatedAt: string;
  readonly mtimeMs: number;
  readonly sortKey: string;
  readonly dedupeKey: string;
}

function isConfinedWithin(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseMarkdownFrontmatter(raw: string): {
  readonly title?: string;
  readonly tags: readonly string[];
  readonly body: string;
} {
  const normalized = raw.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) {
    return { tags: [], body: normalized };
  }
  const closingIdx = normalized.indexOf("\n---", 4);
  if (closingIdx < 0) {
    return { tags: [], body: normalized };
  }
  const headerBlock = normalized.slice(4, closingIdx);
  const afterFence = normalized.slice(closingIdx + 4);
  const body = afterFence.startsWith("\n") ? afterFence.slice(1) : afterFence;

  let title: string | undefined;
  const tags: string[] = [];
  let readingTagList = false;

  for (const rawLine of headerBlock.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    if (readingTagList) {
      if (line.startsWith("- ")) {
        const tag = stripOptionalQuotes(line.slice(2));
        if (tag && tags.length < MAX_TAGS) tags.push(tag);
        continue;
      }
      readingTagList = false;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const rest = line.slice(colonIdx + 1).trim();

    if (key === "title" && rest) {
      title = stripOptionalQuotes(rest);
    } else if (key === "tags") {
      if (!rest) {
        readingTagList = true;
      } else if (rest.startsWith("[") && rest.endsWith("]")) {
        for (const item of rest.slice(1, -1).split(",")) {
          const tag = stripOptionalQuotes(item);
          if (tag && tags.length < MAX_TAGS) tags.push(tag);
        }
      } else {
        const tag = stripOptionalQuotes(rest);
        if (tag && tags.length < MAX_TAGS) tags.push(tag);
      }
    }
  }

  return { title, tags, body };
}

function extractHeadingTitle(body: string): string | undefined {
  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("# ")) {
      const heading = trimmed.slice(2).trim();
      if (heading) return heading;
    }
  }
  return undefined;
}

function extractExistingLinks(body: string): readonly string[] {
  const seen = new Set<string>();
  const markdownLinkPattern = /\[[^\]]{1,120}\]\(([^)\s]{1,240})\)/gu;
  for (const match of body.matchAll(markdownLinkPattern)) {
    const target = match[1]?.trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      if (seen.size >= MAX_EXISTING_LINKS) return [...seen];
    }
  }
  const wikiLinkPattern = /\[\[([^\]|]{1,120})(?:\|[^\]]{1,120})?\]\]/gu;
  for (const match of body.matchAll(wikiLinkPattern)) {
    const target = match[1]?.trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      if (seen.size >= MAX_EXISTING_LINKS) return [...seen];
    }
  }
  return [...seen];
}

async function readSafeSubdirEntries(
  dirPath: string,
): Promise<readonly string[]> {
  try {
    const entries = await fs.readdir(dirPath);
    return entries.sort((left, right) => left.localeCompare(right, "en"));
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
      return [];
    }
    return [];
  }
}

async function scanLocalMemoryWikiDocuments(
  memoryContextRoot: string,
  maxDocuments: number,
): Promise<readonly DiscoveredLocalMarkdownDoc[]> {
  const trimmedRoot = memoryContextRoot.trim();
  if (!trimmedRoot) return [];
  const resolvedRoot = path.resolve(trimmedRoot);

  let rootStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    rootStat = await fs.lstat(resolvedRoot);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }

  const agentDirs = (await readSafeSubdirEntries(resolvedRoot))
    .filter((name) => !name.startsWith("."))
    .slice(0, MAX_AGENT_WORKSPACES);

  const discovered: DiscoveredLocalMarkdownDoc[] = [];
  const seenContentKeys = new Set<string>();

  for (const agentDirName of agentDirs) {
    const agentPath = path.join(resolvedRoot, agentDirName);
    if (!isConfinedWithin(resolvedRoot, agentPath)) continue;
    let agentStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      agentStat = await fs.lstat(agentPath);
    } catch {
      continue;
    }
    if (agentStat.isSymbolicLink() || !agentStat.isDirectory()) continue;

    const memoryDir = path.join(agentPath, "memory");
    if (!isConfinedWithin(resolvedRoot, memoryDir)) continue;
    let memoryStat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      memoryStat = await fs.lstat(memoryDir);
    } catch {
      continue;
    }
    if (memoryStat.isSymbolicLink() || !memoryStat.isDirectory()) continue;

    for (const folder of WIKI_SOURCE_FOLDERS) {
      const folderPath = path.join(memoryDir, folder.relativeDir);
      if (!isConfinedWithin(resolvedRoot, folderPath)) continue;
      let folderStat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        folderStat = await fs.lstat(folderPath);
      } catch {
        continue;
      }
      if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) continue;

      const fileNames = await readSafeSubdirEntries(folderPath);
      for (const fileName of fileNames) {
        if (
          fileName.startsWith(".") ||
          !fileName.toLowerCase().endsWith(".md") ||
          IGNORED_FILENAMES.has(fileName.toLowerCase())
        ) {
          continue;
        }
        const filePath = path.join(folderPath, fileName);
        if (!isConfinedWithin(resolvedRoot, filePath)) continue;
        let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          fileStat = await fs.lstat(filePath);
        } catch {
          continue;
        }
        if (
          fileStat.isSymbolicLink() ||
          !fileStat.isFile() ||
          fileStat.size <= 0 ||
          fileStat.size > MAX_SOURCE_FILE_BYTES
        ) {
          continue;
        }

        let rawContent: string;
        try {
          rawContent = await fs.readFile(filePath, "utf8");
        } catch {
          continue;
        }

        const parsed = parseMarkdownFrontmatter(rawContent);
        const body = parsed.body.trim().slice(0, MAX_CONTENT_CHARS);
        if (body.length === 0) continue;

        const relativeUnderMemory = `${folder.relativeDir}/${fileName}`;
        const dedupeKey = sha256Hex(`${relativeUnderMemory}\n${body}`);
        if (seenContentKeys.has(dedupeKey)) continue;
        seenContentKeys.add(dedupeKey);

        const stem = fileName.slice(0, -3).trim() || "Untitled";
        const title = (parsed.title || extractHeadingTitle(body) || stem)
          .trim()
          .slice(0, MAX_TITLE_CHARS);
        const tags = Array.from(
          new Set([folder.category, ...parsed.tags]),
        ).slice(0, MAX_TAGS);
        const id = `wiki_${folder.category}_${sha256Hex(relativeUnderMemory).slice(0, 12)}`;

        discovered.push({
          id,
          kind: folder.kind,
          title,
          content: body,
          tags,
          existingLinks: extractExistingLinks(body),
          updatedAt: fileStat.mtime.toISOString(),
          mtimeMs: fileStat.mtimeMs,
          sortKey: relativeUnderMemory,
          dedupeKey,
        });
      }
    }
  }

  discovered.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.sortKey.localeCompare(right.sortKey, "en");
  });

  const limit = Math.max(1, Math.trunc(maxDocuments));
  return discovered.slice(0, limit);
}

/**
 * Loads recently updated local published Wiki and daily reflection pages from
 * the host's read-only Memory projection for offline Self-Refine passes.
 */
export async function loadLocalWikiDocumentsForSelfRefine(
  memoryContextRoot: string,
  options?: LoadLocalWikiSourcesOptions,
): Promise<readonly SelfRefineDocument[]> {
  const docs = await scanLocalMemoryWikiDocuments(
    memoryContextRoot,
    options?.maxDocuments ?? DEFAULT_SELF_REFINE_LIMIT,
  );
  return docs.map((doc) => ({
    id: doc.id,
    kind: doc.kind,
    title: doc.title,
    content: doc.content,
    existingLinks: doc.existingLinks,
    updatedAt: doc.updatedAt,
  }));
}

/**
 * Loads local published Wiki excerpts from the host's read-only Memory
 * projection so personal LoRA dataset builds include owner knowledge alongside
 * Blind Battle preference pairs.
 */
export async function loadLocalWikiExcerptsForLoraForge(
  memoryContextRoot: string,
  options?: LoadLocalWikiSourcesOptions,
): Promise<readonly WikiExcerptSource[]> {
  const docs = await scanLocalMemoryWikiDocuments(
    memoryContextRoot,
    options?.maxDocuments ?? DEFAULT_LORA_WIKI_LIMIT,
  );
  return docs.map((doc) => ({
    id: doc.id,
    title: doc.title,
    content: doc.content,
    tags: doc.tags,
  }));
}
