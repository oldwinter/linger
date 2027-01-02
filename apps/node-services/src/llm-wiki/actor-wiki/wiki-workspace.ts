import { lstat, readdir } from "node:fs/promises";
import { join, posix, resolve } from "node:path";

import { sha256Hex } from "@linger/service-kit/node";

import {
  ensureConfinedParentDir,
  isCanonicalPathStrictlyInsideRoot,
  pinConfinedChildDir,
  readConfinedRegularFileBuffer,
  verifyParentConfinement,
  type PinnedParentDir,
} from "../../confined-file-io.js";

export const MAX_WIKI_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_WIKI_TREE_DEPTH = 64;

export function isWikiPageKey(value: string): boolean {
  return (
    value.length <= 512 &&
    /^[a-z0-9][a-z0-9._/-]*\.md$/u.test(value) &&
    !value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  );
}

export function isPublishableWikiMarkdownPath(value: string): boolean {
  return (
    value.endsWith(".md") &&
    !["INSTRUCTIONS.md", "_plan.md"].includes(posix.basename(value))
  );
}

export interface GeneratedWorkspaceFile {
  content: Uint8Array;
  mediaType: "text/markdown";
  relativePath: string;
}

interface TreeEntry {
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export async function scanGeneratedWiki(
  directory: string,
): Promise<{ files: GeneratedWorkspaceFile[]; pageCount: number }> {
  const { pinnedRoot, entries: treeEntries } = await scanTree(directory);
  const entries = [...treeEntries.values()];
  if (!entries.some((entry) => entry.relativePath === "index.md")) {
    throw new Error("Wiki candidate is missing index.md");
  }
  const publishedEntries = entries.filter(({ relativePath }) =>
    isPublishableWikiMarkdownPath(relativePath),
  );
  if (publishedEntries.length > 10000) {
    throw new Error("Wiki candidate exceeds 10000 pages");
  }
  for (const entry of publishedEntries) {
    if (!isWikiPageKey(entry.relativePath)) {
      throw new Error(
        `Invalid Wiki page key: ${entry.relativePath}; use lowercase ASCII page paths`,
      );
    }
    if (entry.sizeBytes === 0 || entry.sizeBytes > MAX_WIKI_PAGE_BYTES) {
      throw new Error(`Invalid Wiki page size: ${entry.relativePath}`);
    }
  }
  const files = await Promise.all(
    publishedEntries.map(async (entry) => {
      const read = await readConfinedRegularFileBuffer(
        resolveWorkspacePath(pinnedRoot.canonicalPath, entry.relativePath),
        {
          maxBytes: MAX_WIKI_PAGE_BYTES,
          allowEmpty: false,
          label: `Wiki page (${entry.relativePath})`,
          confinedRoot: pinnedRoot,
        },
      );
      if (sha256Hex(read.content) !== entry.sha256) {
        throw new Error(
          `Wiki page changed concurrently during scan: ${entry.relativePath}`,
        );
      }
      return {
        content: new Uint8Array(read.content),
        mediaType: "text/markdown" as const,
        relativePath: entry.relativePath,
      };
    }),
  );
  return { files, pageCount: publishedEntries.length };
}

export async function checkpointTree(
  directory: string,
): Promise<Map<string, string>> {
  const { entries } = await scanTree(directory);
  return new Map(
    [...entries.values()].map(({ relativePath, sha256 }) => [
      relativePath,
      sha256,
    ]),
  );
}

async function scanTree(root: string): Promise<{
  readonly pinnedRoot: PinnedParentDir;
  readonly entries: Map<string, TreeEntry>;
}> {
  const files = new Map<string, TreeEntry>();
  const collisionKeys = new Set<string>();
  const pinnedRoot = await ensureConfinedParentDir(
    root,
    "Wiki workspace",
    0o700,
  );

  const visit = async (
    pinnedDir: PinnedParentDir,
    relativeDirectory: string,
    depth: number,
  ): Promise<void> => {
    if (depth > MAX_WIKI_TREE_DEPTH) {
      throw new Error("Wiki workspace directory nesting exceeds maximum depth");
    }
    await verifyParentConfinement(
      pinnedDir.parentDir,
      pinnedDir,
      "Wiki workspace",
    );
    if (pinnedDir !== pinnedRoot) {
      await verifyParentConfinement(
        pinnedRoot.parentDir,
        pinnedRoot,
        "Wiki workspace",
      );
    }
    const entries = await readdir(pinnedDir.canonicalPath, {
      withFileTypes: true,
    });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = normalizeRelativePath(
        relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name,
      );
      const collisionKey = relativePath.toLocaleLowerCase("en-US");
      if (collisionKeys.has(collisionKey)) {
        throw new Error(`Workspace path collision: ${relativePath}`);
      }
      collisionKeys.add(collisionKey);
      if (entry.isSymbolicLink()) {
        throw new Error(`Workspace contains a symlink: ${relativePath}`);
      }
      const absolutePath = join(pinnedDir.canonicalPath, entry.name);
      const metadata = await lstat(absolutePath, { bigint: true });
      if (metadata.isSymbolicLink()) {
        throw new Error(`Workspace contains a symlink: ${relativePath}`);
      }
      if (metadata.isDirectory()) {
        const pinnedChild = await pinConfinedChildDir(
          pinnedDir,
          entry.name,
          "Wiki workspace",
        );
        if (
          !pinnedChild ||
          pinnedChild.dev !== metadata.dev ||
          pinnedChild.ino !== metadata.ino ||
          !isCanonicalPathStrictlyInsideRoot(
            pinnedRoot.canonicalPath,
            pinnedChild.canonicalPath,
          )
        ) {
          throw new Error(
            `Workspace directory escaped confined root: ${relativePath}`,
          );
        }
        await visit(pinnedChild, relativePath, depth + 1);
      } else if (metadata.isFile()) {
        if (metadata.nlink !== 1n) {
          throw new Error(
            `Workspace contains a hard-linked file: ${relativePath}`,
          );
        }
        if (metadata.size > BigInt(MAX_WIKI_PAGE_BYTES)) {
          throw new Error(`Invalid Wiki page size: ${relativePath}`);
        }
        const hashed = await hashFile(absolutePath, pinnedRoot, relativePath);
        files.set(relativePath, {
          relativePath,
          sha256: hashed.sha256,
          sizeBytes: hashed.sizeBytes,
        });
      } else {
        throw new Error(`Workspace contains a special file: ${relativePath}`);
      }
    }
  };

  await visit(pinnedRoot, "", 0);
  return { pinnedRoot, entries: files };
}

function resolveWorkspacePath(root: string, relativePath: string): string {
  return resolve(root, ...normalizeRelativePath(relativePath).split("/"));
}

function normalizeRelativePath(value: string): string {
  if (
    !value ||
    value !== value.normalize("NFC") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    value
      .split("/")
      .some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Invalid workspace relative path: ${value}`);
  }
  return value;
}

async function hashFile(
  filePath: string,
  pinnedRoot: PinnedParentDir,
  relativePath: string,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const result = await readConfinedRegularFileBuffer(filePath, {
    maxBytes: MAX_WIKI_PAGE_BYTES,
    label: `Wiki workspace file (${relativePath})`,
    confinedRoot: pinnedRoot,
  });
  return {
    sha256: sha256Hex(result.content),
    sizeBytes: result.content.byteLength,
  };
}
