import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { sha256Hex } from "@linger/service-kit/node";

import type {
  SelfRefineDocument,
  SelfRefineDocumentKind,
} from "./local-arena/index.js";
import type {
  MyRulesCorrectionSource,
  PocketNoteSource,
  WikiExcerptSource,
} from "./lora-forge/index.js";

const MAX_AGENT_WORKSPACES = 16;
const MAX_SOURCE_FILE_BYTES = 128 * 1024;
const MAX_CONTENT_CHARS = 24_000;
const MAX_TITLE_CHARS = 200;
const MAX_RULE_FIELD_CHARS = 4_000;
const MAX_TAGS = 12;
const MAX_EXISTING_LINKS = 32;
const MAX_POCKET_DATES_PER_WORKSPACE = 400;
const MAX_RULES_PER_FILE = 250;
const DEFAULT_SELF_REFINE_LIMIT = 24;
const DEFAULT_LORA_WIKI_LIMIT = 200;
const DEFAULT_LORA_POCKET_NOTES_LIMIT = 200;
const DEFAULT_LORA_RULES_LIMIT = 200;

const SELF_REFINE_DOC_ID_PATTERN = /^wiki_[a-z]+_[a-f0-9]{12}$/u;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const TRAILING_DATE_TAG_PATTERN = /\s*\[\d{4}-\d{2}-\d{2}\]\s*$/u;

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
  { relativeDir: "knowledge/adrs", category: "adrs", kind: "wiki" },
  { relativeDir: "knowledge/runbooks", category: "runbooks", kind: "wiki" },
  { relativeDir: "knowledge/ideas", category: "ideas", kind: "wiki" },
  { relativeDir: "timeline/meetings", category: "meetings", kind: "wiki" },
  { relativeDir: "timeline/daily", category: "daily", kind: "draft_note" },
];

const POCKET_NOTE_MEMORY_FOLDERS: readonly (readonly string[])[] = [
  ["pocket-notes"],
  ["timeline", "pocket-notes"],
];

const STRUCTURED_RULES_FILES: readonly {
  readonly base: "memory" | "memory-state";
  readonly relativeSegments: readonly string[];
  readonly fileName: string;
  readonly format: "json" | "jsonl";
}[] = [
  {
    base: "memory",
    relativeSegments: ["me"],
    fileName: "my-rules.json",
    format: "json",
  },
  {
    base: "memory",
    relativeSegments: ["me"],
    fileName: "my-rules.jsonl",
    format: "jsonl",
  },
  {
    base: "memory",
    relativeSegments: ["me"],
    fileName: "corrections.json",
    format: "json",
  },
  {
    base: "memory",
    relativeSegments: ["me"],
    fileName: "corrections.jsonl",
    format: "jsonl",
  },
  {
    base: "memory-state",
    relativeSegments: [],
    fileName: "my-rules.json",
    format: "json",
  },
  {
    base: "memory-state",
    relativeSegments: [],
    fileName: "corrections.json",
    format: "json",
  },
];

const MARKDOWN_RULES_FILES: readonly string[] = ["rules.md", "my-rules.md"];

export interface LoadLocalWikiSourcesOptions {
  /** Maximum number of documents returned after recency sorting. */
  readonly maxDocuments?: number;
}

export interface ApplyLocalWikiSelfRefineRewriteParams {
  readonly documentId: string;
  readonly documentKind: SelfRefineDocumentKind;
  readonly rewrittenContent: string;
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
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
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

function resolveMaxDocuments(
  requested: number | undefined,
  fallback: number,
): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return fallback;
  }
  const truncated = Math.trunc(requested);
  if (truncated < 1) {
    return fallback;
  }
  return truncated;
}

function parseMarkdownFrontmatter(raw: string): {
  readonly title?: string;
  readonly date?: string;
  readonly tags: readonly string[];
  readonly body: string;
  readonly frontmatterBlock?: string;
} {
  const normalized = raw.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/u.test(lines[0] ?? "")) {
    return { tags: [], body: normalized };
  }
  let closingLineIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/u.test(lines[i] ?? "")) {
      closingLineIdx = i;
      break;
    }
  }
  if (closingLineIdx < 0) {
    return { tags: [], body: normalized };
  }
  const headerLines = lines.slice(1, closingLineIdx);
  const frontmatterBlock = lines.slice(0, closingLineIdx + 1).join("\n");
  const body = lines.slice(closingLineIdx + 1).join("\n");

  let title: string | undefined;
  let date: string | undefined;
  const tags: string[] = [];
  let readingTagList = false;

  for (const rawLine of headerLines) {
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
    } else if (key === "date" && rest) {
      date = stripOptionalQuotes(rest);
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

  return {
    ...(title ? { title } : {}),
    ...(date ? { date } : {}),
    tags,
    body,
    frontmatterBlock,
  };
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

async function resolveSafeMemoryContextRoot(
  memoryContextRoot: string,
): Promise<string | null> {
  const trimmedRoot = memoryContextRoot.trim();
  if (!trimmedRoot || trimmedRoot.includes("\0")) return null;
  const resolvedRoot = path.resolve(trimmedRoot);

  let rootStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    rootStat = await fs.lstat(resolvedRoot);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }
  try {
    return await fs.realpath(resolvedRoot);
  } catch {
    return null;
  }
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

async function resolveConfinedDirectory(
  realRoot: string,
  baseDir: string,
  relativeSegments: readonly string[],
): Promise<string | null> {
  let current = baseDir;
  for (const segment of relativeSegments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\")
    ) {
      return null;
    }
    const nextPath = path.join(current, segment);
    if (!isConfinedWithin(realRoot, nextPath)) return null;
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(nextPath);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    let realNext: string;
    try {
      realNext = await fs.realpath(nextPath);
    } catch {
      return null;
    }
    if (!isConfinedWithin(realRoot, realNext)) return null;
    current = realNext;
  }
  return current;
}

async function readConfinedTextFile(
  realRoot: string,
  realFolderPath: string,
  fileName: string,
): Promise<{
  readonly content: string;
  readonly realFilePath: string;
  readonly mtime: Date;
  readonly mtimeMs: number;
} | null> {
  if (
    !fileName ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("/") ||
    fileName.includes("\\")
  ) {
    return null;
  }
  const filePath = path.join(realFolderPath, fileName);
  if (!isConfinedWithin(realRoot, filePath)) return null;
  let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    fileStat = await fs.lstat(filePath);
  } catch {
    return null;
  }
  if (
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    fileStat.size <= 0 ||
    fileStat.size > MAX_SOURCE_FILE_BYTES
  ) {
    return null;
  }
  let realFilePath: string;
  try {
    realFilePath = await fs.realpath(filePath);
  } catch {
    return null;
  }
  if (
    !isConfinedWithin(realRoot, realFilePath) ||
    !isConfinedWithin(realFolderPath, realFilePath)
  ) {
    return null;
  }

  const noFollowFlag = Number.isInteger(fsConstants.O_NOFOLLOW)
    ? fsConstants.O_NOFOLLOW
    : 0;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(realFilePath, fsConstants.O_RDONLY | noFollowFlag);
    const handleStat = await handle.stat();
    if (
      !handleStat.isFile() ||
      handleStat.size <= 0 ||
      handleStat.size > MAX_SOURCE_FILE_BYTES
    ) {
      return null;
    }
    const content = await handle.readFile("utf8");
    return {
      content,
      realFilePath,
      mtime: handleStat.mtime,
      mtimeMs: handleStat.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}

function buildWikiDocumentId(
  category: string,
  agentDirName: string,
  relativeDir: string,
  fileName: string,
): string {
  const workspaceRelativePath = `${agentDirName}/${relativeDir}/${fileName}`;
  return `wiki_${category}_${sha256Hex(workspaceRelativePath).slice(0, 12)}`;
}

async function scanLocalMemoryWikiDocuments(
  memoryContextRoot: string,
  requestedMaxDocuments: number | undefined,
  defaultMaxDocuments: number,
): Promise<readonly DiscoveredLocalMarkdownDoc[]> {
  const realRoot = await resolveSafeMemoryContextRoot(memoryContextRoot);
  if (!realRoot) return [];

  const candidateAgentDirs = (await readSafeSubdirEntries(realRoot)).filter(
    (name) => !name.startsWith("."),
  );

  const discovered: DiscoveredLocalMarkdownDoc[] = [];
  const seenContentKeys = new Set<string>();
  let activeWorkspacesScanned = 0;

  for (const agentDirName of candidateAgentDirs) {
    if (activeWorkspacesScanned >= MAX_AGENT_WORKSPACES) break;

    const realAgentPath = await resolveConfinedDirectory(realRoot, realRoot, [
      agentDirName,
    ]);
    if (!realAgentPath) continue;

    const realMemoryDir = await resolveConfinedDirectory(
      realRoot,
      realAgentPath,
      ["memory"],
    );
    if (!realMemoryDir) continue;

    activeWorkspacesScanned += 1;

    for (const folder of WIKI_SOURCE_FOLDERS) {
      const realFolderPath = await resolveConfinedDirectory(
        realRoot,
        realMemoryDir,
        folder.relativeDir.split("/"),
      );
      if (!realFolderPath) continue;

      const fileNames = await readSafeSubdirEntries(realFolderPath);
      for (const fileName of fileNames) {
        if (
          fileName.startsWith(".") ||
          !fileName.toLowerCase().endsWith(".md") ||
          IGNORED_FILENAMES.has(fileName.toLowerCase())
        ) {
          continue;
        }
        const loaded = await readConfinedTextFile(
          realRoot,
          realFolderPath,
          fileName,
        );
        if (!loaded) continue;

        const parsed = parseMarkdownFrontmatter(loaded.content);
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
        const workspaceRelativePath = `${agentDirName}/${relativeUnderMemory}`;
        const id = buildWikiDocumentId(
          folder.category,
          agentDirName,
          folder.relativeDir,
          fileName,
        );

        discovered.push({
          id,
          kind: folder.kind,
          title,
          content: body,
          tags,
          existingLinks: extractExistingLinks(body),
          updatedAt: loaded.mtime.toISOString(),
          mtimeMs: loaded.mtimeMs,
          sortKey: workspaceRelativePath,
          dedupeKey,
        });
      }
    }
  }

  discovered.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.sortKey.localeCompare(right.sortKey, "en");
  });

  const limit = resolveMaxDocuments(requestedMaxDocuments, defaultMaxDocuments);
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
    options?.maxDocuments,
    DEFAULT_SELF_REFINE_LIMIT,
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
 * Safely writes back an accepted Self-Refine rewrite into the exact matching
 * local Wiki or daily markdown document inside `memoryContextRoot`. Enforces
 * strict `fs.realpath` containment, allowed folder & kind checks, bounded
 * payload size, YAML frontmatter preservation, and atomic `temp + rename`.
 */
export async function applyLocalWikiSelfRefineRewrite(
  memoryContextRoot: string,
  params: ApplyLocalWikiSelfRefineRewriteParams,
): Promise<void> {
  const documentId =
    typeof params.documentId === "string" ? params.documentId.trim() : "";
  if (!SELF_REFINE_DOC_ID_PATTERN.test(documentId)) {
    throw new Error("Invalid Self-Refine documentId");
  }
  if (params.documentKind !== "wiki" && params.documentKind !== "draft_note") {
    throw new Error("Invalid Self-Refine documentKind");
  }
  if (typeof params.rewrittenContent !== "string") {
    throw new Error("rewrittenContent must be a string");
  }
  if (params.rewrittenContent.includes("\0")) {
    throw new Error("rewrittenContent contains an illegal null byte");
  }
  const normalizedRewrite = params.rewrittenContent
    .replaceAll("\r\n", "\n")
    .trim();
  if (normalizedRewrite.length === 0) {
    throw new Error("rewrittenContent must not be empty");
  }
  if (Buffer.byteLength(normalizedRewrite, "utf8") > MAX_SOURCE_FILE_BYTES) {
    throw new Error(
      `rewrittenContent exceeds maximum size of ${String(MAX_SOURCE_FILE_BYTES)} bytes`,
    );
  }

  const realRoot = await resolveSafeMemoryContextRoot(memoryContextRoot);
  if (!realRoot) {
    throw new Error("memoryContextRoot is unavailable or invalid");
  }

  const candidateAgentDirs = (await readSafeSubdirEntries(realRoot)).filter(
    (name) => !name.startsWith("."),
  );
  let activeWorkspacesScanned = 0;

  for (const agentDirName of candidateAgentDirs) {
    if (activeWorkspacesScanned >= MAX_AGENT_WORKSPACES) break;

    const realAgentPath = await resolveConfinedDirectory(realRoot, realRoot, [
      agentDirName,
    ]);
    if (!realAgentPath) continue;

    const realMemoryDir = await resolveConfinedDirectory(
      realRoot,
      realAgentPath,
      ["memory"],
    );
    if (!realMemoryDir) continue;

    activeWorkspacesScanned += 1;

    for (const folder of WIKI_SOURCE_FOLDERS) {
      if (folder.kind !== params.documentKind) continue;

      const realFolderPath = await resolveConfinedDirectory(
        realRoot,
        realMemoryDir,
        folder.relativeDir.split("/"),
      );
      if (!realFolderPath) continue;

      const fileNames = await readSafeSubdirEntries(realFolderPath);
      for (const fileName of fileNames) {
        if (
          fileName.startsWith(".") ||
          !fileName.toLowerCase().endsWith(".md") ||
          IGNORED_FILENAMES.has(fileName.toLowerCase())
        ) {
          continue;
        }
        const computedId = buildWikiDocumentId(
          folder.category,
          agentDirName,
          folder.relativeDir,
          fileName,
        );
        if (computedId !== documentId) continue;

        const existing = await readConfinedTextFile(
          realRoot,
          realFolderPath,
          fileName,
        );
        if (!existing) {
          throw new Error(
            `Self-Refine target "${documentId}" is unreadable or escaped confinement`,
          );
        }

        const parsedExisting = parseMarkdownFrontmatter(existing.content);
        const rewriteHasFrontmatter = /^---[ \t]*\n/u.test(normalizedRewrite);
        const finalContent =
          parsedExisting.frontmatterBlock && !rewriteHasFrontmatter
            ? `${parsedExisting.frontmatterBlock}\n${normalizedRewrite}\n`
            : `${normalizedRewrite}\n`;

        if (Buffer.byteLength(finalContent, "utf8") > MAX_SOURCE_FILE_BYTES) {
          throw new Error(
            `Final rewritten document exceeds maximum size of ${String(MAX_SOURCE_FILE_BYTES)} bytes`,
          );
        }

        // Re-verify live target realpath confinement immediately before writing.
        const targetPath = path.join(realFolderPath, fileName);
        const liveStat = await fs.lstat(targetPath);
        if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
          throw new Error(
            `Self-Refine target "${documentId}" must be a confined regular file`,
          );
        }
        const realTarget = await fs.realpath(targetPath);
        if (
          !isConfinedWithin(realRoot, realTarget) ||
          !isConfinedWithin(realFolderPath, realTarget)
        ) {
          throw new Error(
            `Self-Refine target "${documentId}" escaped memoryContextRoot`,
          );
        }

        const tempPath = path.join(
          realFolderPath,
          `.${fileName}.${randomUUID()}.tmp`,
        );
        const noFollowFlag = Number.isInteger(fsConstants.O_NOFOLLOW)
          ? fsConstants.O_NOFOLLOW
          : 0;
        let writeHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
        try {
          writeHandle = await fs.open(
            tempPath,
            fsConstants.O_WRONLY |
              fsConstants.O_CREAT |
              fsConstants.O_EXCL |
              noFollowFlag,
            0o600,
          );
          await writeHandle.writeFile(finalContent, "utf8");
          await writeHandle.close();
          writeHandle = undefined;
          await fs.rename(tempPath, realTarget);
          return;
        } catch (error) {
          if (writeHandle) {
            await writeHandle.close().catch(() => undefined);
          }
          await fs.unlink(tempPath).catch(() => undefined);
          throw error;
        }
      }
    }
  }

  throw new Error(
    `Self-Refine target document "${documentId}" was not found under memoryContextRoot`,
  );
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
    options?.maxDocuments,
    DEFAULT_LORA_WIKI_LIMIT,
  );
  return docs.map((doc) => ({
    id: doc.id,
    title: doc.title,
    content: doc.content,
    tags: doc.tags,
  }));
}

function stripPocketNoteBoilerplate(body: string): string {
  const normalized = body.replaceAll("\r\n", "\n").trim();
  const evidenceMarker = "## Authoritative Raw Evidence";
  const markerIdx = normalized.indexOf(evidenceMarker);
  if (markerIdx >= 0) {
    const afterMarker = normalized
      .slice(markerIdx + evidenceMarker.length)
      .trim();
    if (afterMarker.length > 0) {
      return afterMarker;
    }
  }
  return normalized;
}

function resolvePocketNoteDate(
  explicitDate: string | undefined,
  fileName: string,
  mtime: Date,
): string {
  if (explicitDate && ISO_DATE_PATTERN.test(explicitDate.trim())) {
    return explicitDate.trim();
  }
  const stem = fileName.replace(/\.md$/iu, "").trim();
  if (ISO_DATE_PATTERN.test(stem)) {
    return stem;
  }
  const match = /\b(\d{4}-\d{2}-\d{2})\b/u.exec(stem);
  if (match?.[1]) {
    return match[1];
  }
  return mtime.toISOString().slice(0, 10);
}

/**
 * Loads bounded, symlink-safe personal Pocket Notes from Memory staging
 * (`<agent>/memory-state/evidence/<YYYY-MM-DD>/sessions/pocket-note.md`) and
 * optional projected folders (`<agent>/memory/pocket-notes/*.md`,
 * `<agent>/memory/timeline/pocket-notes/*.md`) for personal LoRA builds.
 */
export async function loadLocalPocketNotesForLoraForge(
  memoryContextRoot: string,
  options?: LoadLocalWikiSourcesOptions,
): Promise<readonly PocketNoteSource[]> {
  const realRoot = await resolveSafeMemoryContextRoot(memoryContextRoot);
  if (!realRoot) return [];

  const candidateAgentDirs = (await readSafeSubdirEntries(realRoot)).filter(
    (name) => !name.startsWith("."),
  );

  interface DiscoveredPocketNote {
    readonly id: string;
    readonly date: string;
    readonly content: string;
    readonly mtimeMs: number;
    readonly sortKey: string;
  }

  const discovered: DiscoveredPocketNote[] = [];
  const seenContentKeys = new Set<string>();
  let activeWorkspacesScanned = 0;

  const pushPocketNote = (params: {
    readonly workspaceRelativePath: string;
    readonly date: string;
    readonly content: string;
    readonly mtimeMs: number;
  }): void => {
    const bounded = params.content.trim().slice(0, MAX_CONTENT_CHARS);
    if (bounded.length === 0) return;
    const dedupeKey = sha256Hex(`${params.date}\n${bounded}`);
    if (seenContentKeys.has(dedupeKey)) return;
    seenContentKeys.add(dedupeKey);
    discovered.push({
      id: `pocket_${params.date}_${sha256Hex(params.workspaceRelativePath).slice(0, 12)}`,
      date: params.date,
      content: bounded,
      mtimeMs: params.mtimeMs,
      sortKey: params.workspaceRelativePath,
    });
  };

  for (const agentDirName of candidateAgentDirs) {
    if (activeWorkspacesScanned >= MAX_AGENT_WORKSPACES) break;

    const realAgentPath = await resolveConfinedDirectory(realRoot, realRoot, [
      agentDirName,
    ]);
    if (!realAgentPath) continue;

    const [realMemoryStateDir, realMemoryDir] = await Promise.all([
      resolveConfinedDirectory(realRoot, realAgentPath, ["memory-state"]),
      resolveConfinedDirectory(realRoot, realAgentPath, ["memory"]),
    ]);
    if (!realMemoryStateDir && !realMemoryDir) continue;

    activeWorkspacesScanned += 1;

    // 1. Canonical staged Pocket Notes: memory-state/evidence/<YYYY-MM-DD>/sessions/pocket-note.md
    if (realMemoryStateDir) {
      const realEvidenceDir = await resolveConfinedDirectory(
        realRoot,
        realMemoryStateDir,
        ["evidence"],
      );
      if (realEvidenceDir) {
        const dateDirs = (await readSafeSubdirEntries(realEvidenceDir))
          .filter((entry) => ISO_DATE_PATTERN.test(entry))
          .sort((left, right) => right.localeCompare(left, "en"))
          .slice(0, MAX_POCKET_DATES_PER_WORKSPACE);

        for (const dateDir of dateDirs) {
          const realSessionsDir = await resolveConfinedDirectory(
            realRoot,
            realEvidenceDir,
            [dateDir, "sessions"],
          );
          if (!realSessionsDir) continue;
          const loaded = await readConfinedTextFile(
            realRoot,
            realSessionsDir,
            "pocket-note.md",
          );
          if (!loaded) continue;
          const parsed = parseMarkdownFrontmatter(loaded.content);
          const date = resolvePocketNoteDate(
            parsed.date ?? dateDir,
            "pocket-note.md",
            loaded.mtime,
          );
          const content = stripPocketNoteBoilerplate(parsed.body);
          pushPocketNote({
            workspaceRelativePath: `${agentDirName}/memory-state/evidence/${dateDir}/sessions/pocket-note.md`,
            date,
            content,
            mtimeMs: loaded.mtimeMs,
          });
        }
      }
    }

    // 2. Projected markdown pocket note folders under memory/.
    if (realMemoryDir) {
      for (const segments of POCKET_NOTE_MEMORY_FOLDERS) {
        const realFolderPath = await resolveConfinedDirectory(
          realRoot,
          realMemoryDir,
          segments,
        );
        if (!realFolderPath) continue;
        const fileNames = await readSafeSubdirEntries(realFolderPath);
        for (const fileName of fileNames) {
          if (
            fileName.startsWith(".") ||
            !fileName.toLowerCase().endsWith(".md") ||
            IGNORED_FILENAMES.has(fileName.toLowerCase())
          ) {
            continue;
          }
          const loaded = await readConfinedTextFile(
            realRoot,
            realFolderPath,
            fileName,
          );
          if (!loaded) continue;
          const parsed = parseMarkdownFrontmatter(loaded.content);
          const date = resolvePocketNoteDate(
            parsed.date,
            fileName,
            loaded.mtime,
          );
          const content = stripPocketNoteBoilerplate(parsed.body);
          pushPocketNote({
            workspaceRelativePath: `${agentDirName}/memory/${segments.join("/")}/${fileName}`,
            date,
            content,
            mtimeMs: loaded.mtimeMs,
          });
        }
      }
    }
  }

  discovered.sort((left, right) => {
    if (right.date !== left.date) return right.date.localeCompare(left.date);
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return left.sortKey.localeCompare(right.sortKey, "en");
  });

  const limit = resolveMaxDocuments(
    options?.maxDocuments,
    DEFAULT_LORA_POCKET_NOTES_LIMIT,
  );
  return discovered.slice(0, limit).map(({ id, date, content }) => ({
    id,
    date,
    content,
  }));
}

function readFirstNonEmptyString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "string") {
      const trimmed = raw.trim().slice(0, MAX_RULE_FIELD_CHARS);
      if (trimmed.length > 0) return trimmed;
    }
  }
  return "";
}

function parseStructuredRuleItem(
  raw: unknown,
  fallbackIdPrefix: string,
  index: number,
): MyRulesCorrectionSource | null {
  if (!isRecord(raw)) return null;
  const ruleText = readFirstNonEmptyString(raw, [
    "ruleText",
    "rule_text",
    "rule",
    "preference",
  ]);
  const prompt = readFirstNonEmptyString(raw, [
    "prompt",
    "userPrompt",
    "user_prompt",
    "input",
  ]);
  const originalReply = readFirstNonEmptyString(raw, [
    "originalReply",
    "original_reply",
    "rejected",
    "before",
  ]);
  const correctedReply = readFirstNonEmptyString(raw, [
    "correctedReply",
    "corrected_reply",
    "chosen",
    "after",
  ]);
  const explicitId = readFirstNonEmptyString(raw, ["id"]);

  if (prompt && correctedReply) {
    return {
      id:
        explicitId ||
        `${fallbackIdPrefix}_${sha256Hex(`${ruleText}\n${prompt}\n${correctedReply}`).slice(0, 12)}`,
      ruleText: ruleText || "Follow the owner's explicit correction.",
      prompt,
      originalReply,
      correctedReply,
    };
  }
  if (ruleText) {
    return {
      id:
        explicitId ||
        `${fallbackIdPrefix}_${sha256Hex(`${String(index)}\n${ruleText}`).slice(0, 12)}`,
      ruleText,
      prompt: "Apply the owner's communication and working-style rule.",
      originalReply: "",
      correctedReply: ruleText,
    };
  }
  return null;
}

function parseStructuredRulesPayload(
  rawText: string,
  format: "json" | "jsonl",
  fallbackIdPrefix: string,
): readonly MyRulesCorrectionSource[] {
  const items: unknown[] = [];
  if (format === "jsonl") {
    for (const rawLine of rawText.replaceAll("\r\n", "\n").split("\n")) {
      if (items.length >= MAX_RULES_PER_FILE) break;
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as unknown);
      } catch {
        // Ignore malformed JSONL lines gracefully.
      }
    }
  } else {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (Array.isArray(parsed)) {
        items.push(...parsed.slice(0, MAX_RULES_PER_FILE));
      } else if (isRecord(parsed)) {
        const list = Array.isArray(parsed.corrections)
          ? parsed.corrections
          : Array.isArray(parsed.rules)
            ? parsed.rules
            : [];
        items.push(...list.slice(0, MAX_RULES_PER_FILE));
      }
    } catch {
      return [];
    }
  }

  const parsed: MyRulesCorrectionSource[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = parseStructuredRuleItem(items[i], fallbackIdPrefix, i);
    if (entry) parsed.push(entry);
  }
  return parsed;
}

function extractStandingRulesFromUserMemoryMarkdown(
  rawMarkdown: string,
  workspaceRelativePath: string,
): readonly MyRulesCorrectionSource[] {
  const parsed = parseMarkdownFrontmatter(rawMarkdown);
  const lines = parsed.body.replaceAll("\r\n", "\n").split("\n");
  const results: MyRulesCorrectionSource[] = [];
  let inStyleSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^##\s+/u.test(trimmed)) {
      const heading = trimmed
        .replace(/^##\s+/u, "")
        .trim()
        .toLowerCase();
      inStyleSection =
        heading.includes("communication") ||
        heading.includes("working style") ||
        heading.includes("rules") ||
        heading.includes("preferences");
      continue;
    }
    if (!inStyleSection) continue;
    if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue;
    const cleaned = trimmed
      .slice(2)
      .replace(TRAILING_DATE_TAG_PATTERN, "")
      .trim()
      .slice(0, MAX_RULE_FIELD_CHARS);
    if (!cleaned || /^none recorded\.?$/iu.test(cleaned)) continue;
    results.push({
      id: `rule_mem_${sha256Hex(`${workspaceRelativePath}\n${cleaned}`).slice(0, 12)}`,
      ruleText: cleaned,
      prompt: "Apply the owner's communication and working-style rule.",
      originalReply: "",
      correctedReply: cleaned,
    });
    if (results.length >= MAX_RULES_PER_FILE) break;
  }
  return results;
}

function extractRulesFromMarkdownFile(
  rawMarkdown: string,
  workspaceRelativePath: string,
): readonly MyRulesCorrectionSource[] {
  const parsed = parseMarkdownFrontmatter(rawMarkdown);
  const normalized = parsed.body.replaceAll("\r\n", "\n");
  const results: MyRulesCorrectionSource[] = [];

  // Check for structured correction blocks (Rule/Prompt/Original/Corrected) first.
  const blocks = normalized.split(/\n(?:---+|##\s+[^\n]+)\n/u);
  let foundStructuredBlock = false;
  for (const block of blocks) {
    if (results.length >= MAX_RULES_PER_FILE) break;
    const ruleMatch = /^rule\s*:\s*(.+)$/imu.exec(block);
    const promptMatch = /^prompt\s*:\s*(.+)$/imu.exec(block);
    const originalMatch = /^original\s*:\s*(.+)$/imu.exec(block);
    const correctedMatch = /^corrected\s*:\s*(.+)$/imu.exec(block);
    if (promptMatch?.[1] && correctedMatch?.[1]) {
      foundStructuredBlock = true;
      const ruleText = (
        ruleMatch?.[1]?.trim() || "Follow the owner's explicit correction."
      ).slice(0, MAX_RULE_FIELD_CHARS);
      const prompt = promptMatch[1].trim().slice(0, MAX_RULE_FIELD_CHARS);
      const originalReply = (originalMatch?.[1]?.trim() || "").slice(
        0,
        MAX_RULE_FIELD_CHARS,
      );
      const correctedReply = correctedMatch[1]
        .trim()
        .slice(0, MAX_RULE_FIELD_CHARS);
      results.push({
        id: `rule_md_${sha256Hex(`${workspaceRelativePath}\n${prompt}\n${correctedReply}`).slice(0, 12)}`,
        ruleText,
        prompt,
        originalReply,
        correctedReply,
      });
    }
  }
  if (foundStructuredBlock) return results;

  // Otherwise extract bulleted standing rules.
  for (const rawLine of normalized.split("\n")) {
    if (results.length >= MAX_RULES_PER_FILE) break;
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ") && !trimmed.startsWith("* ")) continue;
    const cleaned = trimmed
      .slice(2)
      .replace(TRAILING_DATE_TAG_PATTERN, "")
      .trim()
      .slice(0, MAX_RULE_FIELD_CHARS);
    if (!cleaned || /^none recorded\.?$/iu.test(cleaned)) continue;
    results.push({
      id: `rule_md_${sha256Hex(`${workspaceRelativePath}\n${cleaned}`).slice(0, 12)}`,
      ruleText: cleaned,
      prompt: "Apply the owner's communication and working-style rule.",
      originalReply: "",
      correctedReply: cleaned,
    });
  }
  return results;
}

/**
 * Loads bounded, symlink-safe personal rules and user corrections from Memory
 * projections (`<agent>/memory/me/memory.md` Communication & Working Style,
 * `<agent>/memory/me/rules.md`, `<agent>/memory/me/my-rules.{md,json,jsonl}`,
 * `<agent>/memory/me/corrections.{json,jsonl}`, and `<agent>/memory-state/`).
 */
export async function loadLocalMyRulesCorrectionsForLoraForge(
  memoryContextRoot: string,
  options?: LoadLocalWikiSourcesOptions,
): Promise<readonly MyRulesCorrectionSource[]> {
  const realRoot = await resolveSafeMemoryContextRoot(memoryContextRoot);
  if (!realRoot) return [];

  const candidateAgentDirs = (await readSafeSubdirEntries(realRoot)).filter(
    (name) => !name.startsWith("."),
  );

  interface DiscoveredRuleItem {
    readonly item: MyRulesCorrectionSource;
    readonly mtimeMs: number;
    readonly sortKey: string;
    readonly index: number;
  }

  const discovered: DiscoveredRuleItem[] = [];
  const seenKeys = new Set<string>();
  let activeWorkspacesScanned = 0;

  const pushItems = (
    items: readonly MyRulesCorrectionSource[],
    mtimeMs: number,
    sortKey: string,
  ): void => {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item) continue;
      const dedupeKey = sha256Hex(
        `${item.ruleText}\n${item.prompt}\n${item.originalReply}\n${item.correctedReply}`,
      );
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      discovered.push({ item, mtimeMs, sortKey, index });
    }
  };

  for (const agentDirName of candidateAgentDirs) {
    if (activeWorkspacesScanned >= MAX_AGENT_WORKSPACES) break;

    const realAgentPath = await resolveConfinedDirectory(realRoot, realRoot, [
      agentDirName,
    ]);
    if (!realAgentPath) continue;

    const [realMemoryDir, realMemoryStateDir] = await Promise.all([
      resolveConfinedDirectory(realRoot, realAgentPath, ["memory"]),
      resolveConfinedDirectory(realRoot, realAgentPath, ["memory-state"]),
    ]);
    if (!realMemoryDir && !realMemoryStateDir) continue;

    activeWorkspacesScanned += 1;

    // 1. Structured JSON/JSONL correction ledgers.
    for (const spec of STRUCTURED_RULES_FILES) {
      const baseDir =
        spec.base === "memory" ? realMemoryDir : realMemoryStateDir;
      if (!baseDir) continue;
      const targetDir =
        spec.relativeSegments.length > 0
          ? await resolveConfinedDirectory(
              realRoot,
              baseDir,
              spec.relativeSegments,
            )
          : baseDir;
      if (!targetDir) continue;
      const loaded = await readConfinedTextFile(
        realRoot,
        targetDir,
        spec.fileName,
      );
      if (!loaded) continue;
      const relPath = [
        agentDirName,
        spec.base,
        ...spec.relativeSegments,
        spec.fileName,
      ].join("/");
      const items = parseStructuredRulesPayload(
        loaded.content,
        spec.format,
        `rule_${sha256Hex(relPath).slice(0, 8)}`,
      );
      pushItems(items, loaded.mtimeMs, relPath);
    }

    // 2. Standing rules from memory/me/memory.md and memory/me/{rules,my-rules}.md.
    if (realMemoryDir) {
      const realMeDir = await resolveConfinedDirectory(
        realRoot,
        realMemoryDir,
        ["me"],
      );
      if (realMeDir) {
        const memoryDoc = await readConfinedTextFile(
          realRoot,
          realMeDir,
          "memory.md",
        );
        if (memoryDoc) {
          const relPath = `${agentDirName}/memory/me/memory.md`;
          pushItems(
            extractStandingRulesFromUserMemoryMarkdown(
              memoryDoc.content,
              relPath,
            ),
            memoryDoc.mtimeMs,
            relPath,
          );
        }
        for (const fileName of MARKDOWN_RULES_FILES) {
          const rulesDoc = await readConfinedTextFile(
            realRoot,
            realMeDir,
            fileName,
          );
          if (!rulesDoc) continue;
          const relPath = `${agentDirName}/memory/me/${fileName}`;
          pushItems(
            extractRulesFromMarkdownFile(rulesDoc.content, relPath),
            rulesDoc.mtimeMs,
            relPath,
          );
        }
      }
    }
  }

  discovered.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    const keyCmp = left.sortKey.localeCompare(right.sortKey, "en");
    if (keyCmp !== 0) return keyCmp;
    return left.index - right.index;
  });

  const limit = resolveMaxDocuments(
    options?.maxDocuments,
    DEFAULT_LORA_RULES_LIMIT,
  );
  return discovered.slice(0, limit).map((entry) => entry.item);
}
