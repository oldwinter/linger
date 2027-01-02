import { createHmac, timingSafeEqual } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { mediaTypeForExtension } from "@linger/document-files/media-type";
import { sha256Hex } from "@linger/service-kit/node";

import {
  isCanonicalPathStrictlyInsideRoot,
  pinConfinedChildDir,
  pinParentDir,
  resolveConfinedFileUnderRoot,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  type PinnedParentDir,
} from "../../confined-file-io.js";
import type { StaticPrefixBundle } from "../prompt/static-prefixes.js";
import type { RuntimeViewPlan } from "../executor/workspace.js";
import type { ContextViewByteSummary } from "./estimated-context-breakdown.js";
import {
  sharedTaskScopeWire,
  type SharedTaskScopeWire,
} from "./shared-task-scope.js";

export type { ContextViewByteSummary };

const RUNTIME_WORKSPACE = "/workspace";
const MAX_FILE_COUNT = 10_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_WALK_DEPTH = 64;
const READ_CHUNK_BYTES = 64 * 1024;
const OPEN_SOURCE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);
const SOURCE_DIGEST_CACHE_LIMIT = 200_000;
// Match USER_MEMORY_FULL_INLINE_MAX_BYTES and AGENT_MEMORY_NOTE_MAX_BYTES so
// pre-send estimates reflect only prompt-injected memory baselines, never
// uninjected on-demand workspace libraries (knowledge/, timeline/, MEMORY.md,
// topics/, journal/, session_summaries/).
const MAX_PROMPT_INJECTED_USER_MEMORY_BYTES = 8_192;
const MAX_PROMPT_INJECTED_AGENT_MEMORY_NOTE_BYTES = 3_072;
// A source modified this close to its recorded read may change again within
// timestamp granularity, so its digest is never trusted without a reread.
const RACY_SOURCE_WINDOW_NS = 2_000_000_000n;
const SHA256 = /^[a-f0-9]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;

// The shapes of the ContextViewManifest definition in
// contracts/runner-gateway/envelope.schema.json. The manifest is served over
// HTTP rather than sent in an envelope, so the envelope type generator does not
// emit it; tests validate these values against that definition.
export interface ContextViewFile {
  readonly relative_path: string;
  readonly media_type: string;
  readonly size_bytes: number;
  readonly sha256: string;
  readonly executable?: true;
}

export interface ContextViewMapping {
  readonly kind: "inbox_view" | "memory" | "playground";
  readonly target_path: string;
  readonly access: "read_only" | "read_write";
  readonly files: readonly ContextViewFile[];
}

export interface ContextViewSkill {
  readonly package_name: string;
  readonly manifest_id: string;
  readonly package_sha256: string;
}

export interface ContextViewManifest {
  readonly version: 1;
  readonly execution_context_key: string;
  readonly runtime_instance_id: string;
  readonly shared_task_scope?: SharedTaskScopeWire;
  readonly mappings: readonly ContextViewMapping[];
  readonly skills: readonly ContextViewSkill[];
}

/** A Context View published for one Computer until released. */
export interface ContextViewSnapshot {
  readonly viewDigest: string;
  readonly byteSummary?: ContextViewByteSummary;
  release(): void;
}

/** One file that one Computer can download until released. */
export interface PublishedMedia {
  readonly sha256: string;
  release(): void;
}

export interface ContextViewSnapshotInput {
  readonly computerId: string;
  readonly plan: RuntimeViewPlan;
  readonly runtimeInstanceId: string;
  readonly skills: readonly ContextViewSkill[];
  readonly signal: AbortSignal;
}

/**
 * Serves Context View content to the Computer that runs the Context. A View is
 * named by the SHA-256 of its manifest bytes; the Computer fetches the manifest
 * and only the files it lacks, and verifies every file it writes. Files are
 * read from their source when requested, so a directory source that changed
 * since the snapshot is refused. Inline memory stays with the published View.
 */
export interface ContextViewContent {
  snapshot(input: ContextViewSnapshotInput): Promise<ContextViewSnapshot>;
  publishMedia(computerId: string, bytes: Uint8Array): PublishedMedia;
  /** Base URL handed to a Computer for the life of one connection. */
  contentUrl(
    computerId: string,
    connectionEpoch: number,
    publicOriginOverride?: string,
  ): string;
  handle(
    token: string,
    kind: string,
    id: string,
    request: Request,
  ): Promise<Response>;
}

interface DirectoryPublishedFile {
  readonly sourcePath: string;
  readonly confinedRoot: PinnedParentDir;
  readonly sizeBytes: number;
}

interface InlinePublishedFile {
  readonly text: string;
  readonly sizeBytes: number;
}

type PublishedFile = DirectoryPublishedFile | InlinePublishedFile;

interface PublishedView {
  readonly manifest: Uint8Array;
  readonly files: ReadonlyMap<string, PublishedFile>;
  holders: number;
}

interface SourceDigest {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly sha256: string;
  readonly executable: boolean;
}

export function createContextViewContent(options: {
  readonly publicOrigin: string;
  readonly signingKey: string;
  /** Content is served only on the Computer's current connection. */
  readonly isCurrentConnection: (
    computerId: string,
    connectionEpoch: number,
  ) => boolean;
  /** Optional deployment-wide static system-prompt prefixes for warm-up. */
  readonly staticPrefixes?: (
    computerId: string,
    options?: { readonly windowsGitBash?: boolean },
  ) => StaticPrefixBundle;
}): ContextViewContent {
  const publicOrigin = new URL(options.publicOrigin).origin;
  if (Buffer.byteLength(options.signingKey) < 32)
    throw new TypeError(
      "Context content signing key must be at least 32 bytes",
    );
  const published = new Map<string, Map<string, PublishedView>>();
  const digests = new Map<string, SourceDigest>();
  const media = new Set<{
    readonly computerId: string;
    readonly sha256: string;
    readonly bytes: Uint8Array;
  }>();

  const sign = (payload: string): string =>
    createHmac("sha256", options.signingKey)
      .update(`context-content\n${payload}`)
      .digest("base64url");

  const authorize = (
    token: string,
  ): { readonly computerId: string } | undefined => {
    if (!TOKEN.test(token)) return undefined;
    const [payload = "", signature = ""] = token.split(".");
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      return undefined;
    let claims: unknown;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
    if (
      typeof claims !== "object" ||
      claims === null ||
      typeof (claims as { c?: unknown }).c !== "string" ||
      !Number.isSafeInteger((claims as { e?: unknown }).e)
    )
      return undefined;
    const { c: computerId, e: connectionEpoch } = claims as {
      c: string;
      e: number;
    };
    return options.isCurrentConnection(computerId, connectionEpoch)
      ? { computerId }
      : undefined;
  };

  const digestFile = async (
    sourcePath: string,
    relativePath: string,
    confinedRoot: PinnedParentDir,
  ): Promise<SourceDigest> => {
    const { resolvedPath, parentDir, pinnedParent } =
      await resolveConfinedFileUnderRoot(
        sourcePath,
        confinedRoot,
        `Context View file (${relativePath})`,
      );
    const before = await lstat(resolvedPath, { bigint: true });
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > BigInt(MAX_FILE_BYTES)
    )
      throw new Error(`Context View file is invalid: ${relativePath}`);
    await verifyParentConfinement(
      parentDir,
      pinnedParent,
      "Context View source",
    );
    if (pinnedParent !== confinedRoot) {
      await verifyParentConfinement(
        confinedRoot.parentDir,
        confinedRoot,
        "Context View source",
      );
    }
    const cached = digests.get(resolvedPath);
    if (
      cached &&
      sameSource(cached, before) &&
      BigInt(Date.now()) * 1_000_000n - latestChangeNs(before) >=
        RACY_SOURCE_WINDOW_NS
    )
      return cached;
    const content = await readStable(resolvedPath, relativePath, confinedRoot);
    const digest: SourceDigest = {
      dev: before.dev,
      ino: before.ino,
      size: before.size,
      mtimeNs: before.mtimeNs,
      ctimeNs: before.ctimeNs,
      sha256: sha256Hex(content.bytes),
      executable: (Number(content.stats.mode) & 0o111) !== 0,
    };
    if (sameSource(digest, content.stats)) {
      if (digests.size >= SOURCE_DIGEST_CACHE_LIMIT) digests.clear();
      digests.set(resolvedPath, digest);
    }
    return digest;
  };

  return {
    async snapshot(input) {
      const files = new Map<string, PublishedFile>();
      const claimed = new Map<string, string>();
      const budget = { fileCount: 0, totalBytes: 0 };
      const targets = input.plan.mappings.map((mapping) =>
        relativeRuntimeTarget(mapping.targetPath),
      );
      const mappings: ContextViewMapping[] = [];
      let memoryBytes = 0;
      let injectedMemoryBytes = 0;
      let inboxViewBytes = 0;
      let playgroundBytes = 0;
      for (const mapping of input.plan.mappings) {
        input.signal.throwIfAborted();
        const targetPath = relativeRuntimeTarget(mapping.targetPath);
        const nested = targets.flatMap((candidate) =>
          candidate.startsWith(`${targetPath}/`)
            ? [candidate.slice(targetPath.length + 1)]
            : [],
        );
        const mappingFiles: ContextViewFile[] = [];
        const sources = mapping.inlineFiles
          ? Object.entries(mapping.inlineFiles)
              .filter(([relativePath]) => !isNestedTarget(relativePath, nested))
              .map(([relativePath, text]) => ({ relativePath, text }))
          : await (async () => {
              const pinnedRoot = await realDirectory(mapping.sourcePath);
              const pinnedLinkRoots = mapping.fileLinkRootPaths
                ? await Promise.all(
                    mapping.fileLinkRootPaths.map((root) =>
                      pinParentDir(root, "Context View file link root"),
                    ),
                  )
                : undefined;
              return walkDirectory({
                root: pinnedRoot,
                currentDir: pinnedRoot,
                relativeRoot: "",
                skip: nested,
                ...(pinnedLinkRoots ? { fileLinkRoots: pinnedLinkRoots } : {}),
                signal: input.signal,
                depth: 0,
              });
            })();
        for await (const source of sources) {
          input.signal.throwIfAborted();
          const inline = "text" in source;
          const digest = inline
            ? {
                sha256: sha256Hex(source.text),
                size: Buffer.byteLength(source.text),
                executable: false,
              }
            : await digestFile(
                source.sourcePath,
                source.relativePath,
                source.confinedRoot,
              );
          const sizeBytes = Number(digest.size);
          if (sizeBytes > MAX_FILE_BYTES)
            throw new Error(
              `Context View file is invalid: ${source.relativePath}`,
            );
          const joined = path.posix.join(targetPath, source.relativePath);
          const existing = claimed.get(joined);
          if (existing !== undefined) {
            if (existing !== digest.sha256)
              throw new Error("Context View maps multiple files to one path");
            continue;
          }
          claimed.set(joined, digest.sha256);
          budget.fileCount += 1;
          budget.totalBytes += sizeBytes;
          if (
            budget.fileCount > MAX_FILE_COUNT ||
            budget.totalBytes > MAX_TOTAL_BYTES
          )
            throw new Error("Context View exceeds its file limits");
          const existingFile = files.get(digest.sha256);
          if (inline || !existingFile || !("text" in existingFile)) {
            files.set(
              digest.sha256,
              inline
                ? { text: source.text, sizeBytes }
                : {
                    sourcePath: source.sourcePath,
                    confinedRoot: source.confinedRoot,
                    sizeBytes,
                  },
            );
          }
          mappingFiles.push({
            relative_path: source.relativePath,
            media_type:
              mediaTypeForExtension(
                path.posix.extname(source.relativePath).slice(1),
              ) ?? "application/octet-stream",
            size_bytes: sizeBytes,
            sha256: digest.sha256,
            ...(digest.executable ? { executable: true } : {}),
          });
        }
        mappingFiles.sort((left, right) =>
          left.relative_path < right.relative_path ? -1 : 1,
        );
        let mappingBytes = 0;
        let mappingInjectedMemoryBytes = 0;
        for (const file of mappingFiles) {
          mappingBytes += file.size_bytes;
          if (mapping.kind === "memory") {
            mappingInjectedMemoryBytes += promptInjectedMemoryFileBytes(
              targetPath,
              file.relative_path,
              file.size_bytes,
            );
          }
        }
        if (mapping.kind === "memory") {
          memoryBytes += mappingBytes;
          injectedMemoryBytes += mappingInjectedMemoryBytes;
        } else if (mapping.kind === "inbox_view") {
          inboxViewBytes += mappingBytes;
        } else if (mapping.kind === "playground") {
          playgroundBytes += mappingBytes;
        }
        mappings.push({
          kind: mapping.kind,
          target_path: targetPath,
          access: mapping.access,
          files: mappingFiles,
        });
      }
      const sortedSkills = [...input.skills].sort((left, right) =>
        left.package_name < right.package_name ? -1 : 1,
      );
      const manifest: ContextViewManifest = {
        version: 1,
        execution_context_key: input.plan.contextKey,
        runtime_instance_id: input.runtimeInstanceId,
        ...sharedTaskScopeWire(input.plan.sharedTaskScope),
        mappings,
        skills: sortedSkills,
      };
      const byteSummary: ContextViewByteSummary = Object.freeze({
        memoryBytes,
        injectedMemoryBytes,
        inboxViewBytes,
        playgroundBytes,
        skillCount: sortedSkills.length,
        skillMetadataBytes:
          sortedSkills.length > 0
            ? Buffer.byteLength(JSON.stringify(sortedSkills), "utf8")
            : 0,
      });
      const bytes = new TextEncoder().encode(JSON.stringify(manifest));
      const viewDigest = sha256Hex(bytes);
      input.signal.throwIfAborted();
      let views = published.get(input.computerId);
      if (!views) {
        views = new Map();
        published.set(input.computerId, views);
      }
      const view = views.get(viewDigest) ?? {
        manifest: bytes,
        files,
        holders: 0,
      };
      view.holders += 1;
      views.set(viewDigest, view);
      let released = false;
      return Object.freeze({
        viewDigest,
        byteSummary,
        release() {
          if (released) return;
          released = true;
          view.holders -= 1;
          if (view.holders > 0) return;
          const current = published.get(input.computerId);
          if (current?.get(viewDigest) !== view) return;
          current.delete(viewDigest);
          if (current.size === 0) published.delete(input.computerId);
        },
      });
    },
    publishMedia(computerId, bytes) {
      const file = { computerId, sha256: sha256Hex(bytes), bytes };
      media.add(file);
      return { sha256: file.sha256, release: () => void media.delete(file) };
    },
    contentUrl(computerId, connectionEpoch, publicOriginOverride) {
      const origin = publicOriginOverride
        ? new URL(publicOriginOverride).origin
        : publicOrigin;
      const payload = Buffer.from(
        JSON.stringify({ c: computerId, e: connectionEpoch }),
      ).toString("base64url");
      return `${origin}/v1/context-content/${payload}.${sign(payload)}`;
    },
    async handle(token, kind, id, request) {
      if (request.method !== "GET") return notFound();
      const principal = authorize(token);
      if (!principal) return notFound();
      if (kind === "static-prefixes" && id === "v1") {
        if (!options.staticPrefixes) return notFound();
        const rawGitBash = new URL(request.url).searchParams.get(
          "windows_git_bash",
        );
        const windowsGitBash =
          rawGitBash === "1" || rawGitBash === "true"
            ? true
            : rawGitBash === "0" || rawGitBash === "false"
              ? false
              : undefined;
        return new Response(
          JSON.stringify(
            options.staticPrefixes(
              principal.computerId,
              windowsGitBash === undefined ? undefined : { windowsGitBash },
            ),
          ),
          {
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
            },
          },
        );
      }
      if (!SHA256.test(id)) return notFound();
      if (kind === "media") {
        for (const file of media)
          if (file.computerId === principal.computerId && file.sha256 === id)
            return fileResponse(file.bytes);
        return notFound();
      }
      const views = published.get(principal.computerId);
      if (kind === "views") {
        const view = views?.get(id);
        if (!view) return notFound();
        return new Response(new Uint8Array(view.manifest), {
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        });
      }
      if (kind !== "files") return notFound();
      let file: PublishedFile | undefined;
      for (const view of views?.values() ?? []) {
        const candidate = view.files.get(id);
        if (candidate && "text" in candidate) {
          file = candidate;
          break;
        }
        file ??= candidate;
      }
      if (!file) return notFound();
      let bytes: Buffer;
      try {
        bytes =
          "text" in file
            ? Buffer.from(file.text)
            : (await readStable(file.sourcePath, id, file.confinedRoot)).bytes;
      } catch {
        return changed();
      }
      // The source changed after the snapshot; the next one names its content.
      if (bytes.byteLength !== file.sizeBytes || sha256Hex(bytes) !== id)
        return changed();
      return fileResponse(bytes);
    },
  };
}

function fileResponse(bytes: Uint8Array): Response {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
    },
  });
}

interface SourceFile {
  readonly relativePath: string;
  readonly sourcePath: string;
  readonly confinedRoot: PinnedParentDir;
}

function isNestedTarget(
  relativePath: string,
  targets: readonly string[],
): boolean {
  return targets.some(
    (target) =>
      relativePath === target || relativePath.startsWith(`${target}/`),
  );
}

async function* walkDirectory(options: {
  readonly root: PinnedParentDir;
  readonly currentDir: PinnedParentDir;
  readonly relativeRoot: string;
  readonly skip: readonly string[];
  readonly fileLinkRoots?: readonly PinnedParentDir[];
  readonly signal: AbortSignal;
  readonly depth: number;
}): AsyncGenerator<SourceFile> {
  if (options.depth > MAX_WALK_DEPTH) {
    throw new TypeError("Context View source nesting exceeds maximum depth");
  }
  await verifyParentConfinement(
    options.currentDir.parentDir,
    options.currentDir,
    "Context View source",
  );
  if (options.currentDir !== options.root) {
    await verifyParentConfinement(
      options.root.parentDir,
      options.root,
      "Context View source",
    );
  }
  const entries = await readdir(options.currentDir.canonicalPath, {
    withFileTypes: true,
  });
  entries.sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const entry of entries) {
    options.signal.throwIfAborted();
    const relativePath = options.relativeRoot
      ? `${options.relativeRoot}/${entry.name}`
      : entry.name;
    if (isNestedTarget(relativePath, options.skip)) continue;
    const absolutePath = path.join(
      options.currentDir.canonicalPath,
      entry.name,
    );
    let sourcePath = absolutePath;
    let confinedRoot = options.root;
    let metadata = await lstat(absolutePath, { bigint: true });
    if (entry.isSymbolicLink() || metadata.isSymbolicLink()) {
      if (!options.fileLinkRoots)
        throw new TypeError(
          `Context View source contains a symlink: ${relativePath}`,
        );
      sourcePath = await realpath(absolutePath);
      const matchedRoot = options.fileLinkRoots.find((linkRoot) =>
        isCanonicalPathStrictlyInsideRoot(linkRoot.canonicalPath, sourcePath),
      );
      if (!matchedRoot) {
        throw new TypeError(
          `Context View source contains an invalid file link: ${relativePath}`,
        );
      }
      await resolveConfinedFileUnderRoot(
        sourcePath,
        matchedRoot,
        "Context View file link",
      );
      metadata = await lstat(sourcePath, { bigint: true });
      if (
        metadata.isSymbolicLink() ||
        !metadata.isFile() ||
        metadata.nlink !== 1n
      ) {
        throw new TypeError(
          `Context View source contains an invalid file link: ${relativePath}`,
        );
      }
      confinedRoot = matchedRoot;
    } else if (metadata.isDirectory()) {
      const pinnedChild = await pinConfinedChildDir(
        options.currentDir,
        entry.name,
        "Context View source",
      );
      if (
        !pinnedChild ||
        pinnedChild.dev !== metadata.dev ||
        pinnedChild.ino !== metadata.ino ||
        !isCanonicalPathStrictlyInsideRoot(
          options.root.canonicalPath,
          pinnedChild.canonicalPath,
        )
      ) {
        throw new TypeError(
          `Context View source escaped confined directory: ${relativePath}`,
        );
      }
      yield* walkDirectory({
        ...options,
        currentDir: pinnedChild,
        relativeRoot: relativePath,
        depth: options.depth + 1,
      });
      continue;
    } else if (!metadata.isFile()) {
      throw new TypeError(
        `Context View source contains a non-file: ${relativePath}`,
      );
    } else if (metadata.nlink !== 1n) {
      throw new TypeError(
        `Context View source contains a hard-linked file: ${relativePath}`,
      );
    }
    yield { relativePath, sourcePath, confinedRoot };
  }
}

async function readStable(
  sourcePath: string,
  label: string,
  confinedRoot: PinnedParentDir,
): Promise<{ readonly bytes: Buffer; readonly stats: BigIntStats }> {
  const { resolvedPath, parentDir, baseName, pinnedParent } =
    await resolveConfinedFileUnderRoot(
      sourcePath,
      confinedRoot,
      `Context View file (${label})`,
    );
  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );
  if (
    !isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      expectedCanonicalFilePath,
    )
  ) {
    throw new Error(`Context View file escaped confined root: ${label}`);
  }

  const preStat = await lstat(resolvedPath, { bigint: true });
  if (
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.nlink !== 1n ||
    preStat.size > BigInt(MAX_FILE_BYTES)
  ) {
    throw new Error(`Context View file is invalid: ${label}`);
  }

  const handle = await open(resolvedPath, OPEN_SOURCE_READ_FLAGS);
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > BigInt(MAX_FILE_BYTES) ||
      before.dev !== preStat.dev ||
      before.ino !== preStat.ino
    ) {
      throw new Error(`Context View file is invalid: ${label}`);
    }

    await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
      mode: "read",
      label: `Context View file (${label})`,
    });
    await verifyParentConfinement(
      parentDir,
      pinnedParent,
      "Context View source",
    );
    if (pinnedParent !== confinedRoot) {
      await verifyParentConfinement(
        confinedRoot.parentDir,
        confinedRoot,
        "Context View source",
      );
    }

    const readLimit = MAX_FILE_BYTES + 1;
    const chunkSize = Math.min(readLimit, READ_CHUNK_BYTES);
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < readLimit) {
      const toRead = Math.min(chunkSize, readLimit - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
      totalRead += bytesRead;
      if (totalRead > MAX_FILE_BYTES) {
        throw new Error(`Context View file exceeds maximum size: ${label}`);
      }
    }
    const bytes = Buffer.concat(chunks, totalRead);

    const after = await handle.stat({ bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      !sameSourceStats(before, after) ||
      BigInt(bytes.byteLength) !== after.size
    ) {
      throw new Error(`Context View source changed while reading: ${label}`);
    }

    const postStat = await lstat(resolvedPath, { bigint: true });
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1n ||
      postStat.dev !== after.dev ||
      postStat.ino !== after.ino
    ) {
      throw new Error(`Context View source changed after reading: ${label}`);
    }
    await verifyParentConfinement(
      parentDir,
      pinnedParent,
      "Context View source",
    );
    if (pinnedParent !== confinedRoot) {
      await verifyParentConfinement(
        confinedRoot.parentDir,
        confinedRoot,
        "Context View source",
      );
    }
    return { bytes, stats: after };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function realDirectory(sourcePath: string): Promise<PinnedParentDir> {
  return pinParentDir(sourcePath, "Context View source");
}

function promptInjectedMemoryFileBytes(
  targetPath: string,
  relativePath: string,
  sizeBytes: number,
): number {
  const normalizedTarget = targetPath.replace(/^\/+|\/+$/gu, "");
  const normalizedFile = relativePath.replace(/^\/+/gu, "");
  if (normalizedTarget === "memory" && normalizedFile === "me/memory.md") {
    return Math.min(sizeBytes, MAX_PROMPT_INJECTED_USER_MEMORY_BYTES);
  }
  if (normalizedTarget === "agent-memory" && normalizedFile === "summary.md") {
    return Math.min(sizeBytes, MAX_PROMPT_INJECTED_AGENT_MEMORY_NOTE_BYTES);
  }
  return 0;
}

function relativeRuntimeTarget(targetPath: string): string {
  const relative = path.posix.relative(RUNTIME_WORKSPACE, targetPath);
  if (!relative || relative.startsWith("..") || path.posix.isAbsolute(relative))
    throw new TypeError(
      `Context View target is outside the workspace: ${targetPath}`,
    );
  return relative;
}

function sameSource(
  digest: Pick<SourceDigest, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs">,
  stats: BigIntStats,
): boolean {
  return (
    digest.dev === stats.dev &&
    digest.ino === stats.ino &&
    digest.size === stats.size &&
    digest.mtimeNs === stats.mtimeNs &&
    digest.ctimeNs === stats.ctimeNs
  );
}

function sameSourceStats(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function latestChangeNs(stats: BigIntStats): bigint {
  return stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs;
}

function notFound(): Response {
  return new Response(null, {
    status: 404,
    headers: { "cache-control": "no-store" },
  });
}

function changed(): Response {
  return new Response(null, {
    status: 409,
    headers: { "cache-control": "no-store" },
  });
}
