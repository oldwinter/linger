import {
  type ExecutionContextKey,
  type ExecutionContextRef,
  type SharedTaskScope,
  encodeExecutionContextRef,
} from "./context-ref.js";
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import path from "node:path";
import {
  createAgentLogger,
  type AgentLogger,
} from "../observability/agent-log.js";
import {
  ensureConfinedParentDir,
  hardenConfinedDirMode,
  isSafeSingleSegment,
  pinConfinedChildDir,
  removeConfinedEntryInDirFd,
  verifyParentConfinement,
  withPinnedDirFd,
  writeConfinedFileInDirFd,
  type PinnedParentDir,
} from "../../confined-file-io.js";
import type { DocumentInputContent } from "./teamhub-context-resolvers.js";

export interface AgentContextRoots {
  readonly agentRoot: string;
  readonly documentProjectionRoot: string;
  readonly playgroundRoot: string;
  readonly metaPlaygroundRoot: string;
  readonly alterEgoPlaygroundRoot: string;
}

export type RuntimeViewMappingKind = "inbox_view" | "memory" | "playground";

interface RuntimeViewMount {
  readonly kind: RuntimeViewMappingKind;
  readonly targetPath: string;
  readonly access: "read_only" | "read_write";
}

interface DirectoryViewMapping extends RuntimeViewMount {
  readonly sourcePath: string;
  readonly fileLinkRootPaths?: readonly string[];
  readonly inlineFiles?: never;
}

interface InlineViewMapping extends RuntimeViewMount {
  readonly kind: "memory";
  readonly access: "read_only";
  readonly inlineFiles: Readonly<Record<string, string>>;
  readonly sourcePath?: never;
}

export type RuntimeViewMapping = DirectoryViewMapping | InlineViewMapping;

export interface RuntimeViewPlan {
  readonly ref: ExecutionContextRef;
  readonly contextKey: ExecutionContextKey;
  readonly playgroundRootPath?: string;
  readonly mappings: readonly RuntimeViewMapping[];
  /** The Runner links `playground/<taskId>` to this shared Task directory. */
  readonly sharedTaskScope?: SharedTaskScope;
}

export interface StagedDocumentProjection {
  readonly mapping: DirectoryViewMapping;
  activate(): Promise<DirectoryViewMapping>;
  discard(): Promise<void>;
  release(): Promise<void>;
}

export interface AgentContextHost {
  ensureAgentRoots(agentId: string): Promise<AgentContextRoots>;
  stageDocumentProjection(input: {
    readonly agentId: string;
    readonly runtimeInstanceKey: string;
    readonly documentComment: {
      readonly commentsMarkdown: string;
      readonly currentDocument: DocumentInputContent;
    };
  }): Promise<StagedDocumentProjection>;
  prepareRuntimeView(
    ref: ExecutionContextRef,
    sharedTaskScope?: SharedTaskScope,
  ): Promise<RuntimeViewPlan>;
  releaseRuntimeView(ref: ExecutionContextRef): Promise<void>;
}

const RUNTIME_WORKSPACE = "/workspace";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const DOCUMENT_AUTHORITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;

export interface CreateAgentContextHostOptions {
  readonly logger?: AgentLogger;
  readonly rootPath: string;
}

export const createAgentContextHost = async (
  options: CreateAgentContextHostOptions,
): Promise<AgentContextHost> => {
  if (options.rootPath.trim() === "") {
    throw new Error("Agent Context root path is required");
  }
  const pinnedRoot = await ensureConfinedParentDir(
    path.resolve(options.rootPath),
    "Agent Context root",
    0o700,
  );
  await hardenConfinedDirMode(pinnedRoot, 0o700, "Agent Context root");
  return new FileSystemAgentContextHost(
    pinnedRoot,
    options.logger ?? createAgentLogger({ component: "context-host" }),
  );
};

class FileSystemAgentContextHost implements AgentContextHost {
  private readonly roots = new Map<string, AgentContextRoots>();
  private readonly agentTails = new Map<string, Promise<void>>();

  constructor(
    private readonly pinnedContextRoot: PinnedParentDir,
    private readonly logger: AgentLogger,
  ) {}

  async ensureAgentRoots(agentId: string): Promise<AgentContextRoots> {
    assertSafeId(agentId, "agentId");
    const cached = this.roots.get(agentId);
    if (cached) return cached;

    return this.withTail(this.agentTails, agentId, async () => {
      const existing = this.roots.get(agentId);
      if (existing) return existing;

      const pinnedAgent = await ensureOwnedChild(
        this.pinnedContextRoot,
        agentId,
      );
      const pinnedDocProj = await ensureOwnedChild(
        pinnedAgent,
        "document-projections",
      );
      const pinnedPlayground = await ensureOwnedChild(
        pinnedAgent,
        "playground",
      );
      const pinnedShared = await ensureOwnedChild(pinnedPlayground, "shared");
      const sharedPath = pinnedShared.canonicalPath;
      const result: AgentContextRoots = {
        agentRoot: pinnedAgent.canonicalPath,
        documentProjectionRoot: pinnedDocProj.canonicalPath,
        playgroundRoot: pinnedPlayground.canonicalPath,
        metaPlaygroundRoot: sharedPath,
        alterEgoPlaygroundRoot: sharedPath,
      };
      this.roots.set(agentId, result);
      return result;
    });
  }

  async stageDocumentProjection(input: {
    readonly agentId: string;
    readonly runtimeInstanceKey: string;
    readonly documentComment: Parameters<
      AgentContextHost["stageDocumentProjection"]
    >[0]["documentComment"];
  }): Promise<StagedDocumentProjection> {
    assertSafeId(input.agentId, "agentId");
    if (
      input.runtimeInstanceKey.trim() === "" ||
      input.runtimeInstanceKey.length > 1024
    ) {
      throw new TypeError("Document projection authority is invalid");
    }
    const { commentsMarkdown, currentDocument } = input.documentComment;
    assertDocumentAuthorityId(
      currentDocument.documentId,
      "currentDocument.documentId",
    );
    if (
      commentsMarkdown.length < 1 ||
      commentsMarkdown.length > 4 * 1024 * 1024 ||
      !validDocumentFilename(currentDocument.filename) ||
      currentDocument.mediaType !== "text/markdown" ||
      !(currentDocument.bytes instanceof Uint8Array) ||
      !SHA256.test(currentDocument.sha256) ||
      createHash("sha256").update(currentDocument.bytes).digest("hex") !==
        currentDocument.sha256
    ) {
      throw new TypeError("Document Comment projection is invalid");
    }
    if (path.extname(currentDocument.filename).toLowerCase() !== ".md") {
      throw new Error(
        "Current Document projection filename must use the .md extension",
      );
    }
    const currentDocumentBytes = new Uint8Array(currentDocument.bytes);

    await this.ensureAgentRoots(input.agentId);
    const viewId = createHash("sha256")
      .update(input.runtimeInstanceKey)
      .digest("hex");
    const scopeSegments = [
      input.agentId,
      "document-projections",
      viewId,
      "state-root",
      currentDocument.documentId,
    ] as const;
    const pinnedScope = await ensureOwnedChain(
      this.pinnedContextRoot,
      scopeSegments,
    );
    const mapping: DirectoryViewMapping = Object.freeze({
      kind: "inbox_view",
      sourcePath: pinnedScope.canonicalPath,
      targetPath: path.posix.join(
        RUNTIME_WORKSPACE,
        currentDocument.documentId,
      ),
      access: "read_only",
    });
    let released = false;
    const activate = (): Promise<DirectoryViewMapping> =>
      this.withTail(this.agentTails, input.agentId, async () => {
        if (released) throw new Error("Document projection stage is released");
        const activeScope = await pinOwnedChain(
          this.pinnedContextRoot,
          scopeSegments,
          "Document projection scope",
        );
        await activateDocumentScope(
          activeScope,
          currentDocument.filename,
          currentDocumentBytes,
          commentsMarkdown,
        );
        return mapping;
      });
    const release = (): Promise<void> =>
      this.withTail(this.agentTails, input.agentId, async () => {
        released = true;
      });
    return Object.freeze({ mapping, activate, discard: release, release });
  }

  async prepareRuntimeView(
    ref: ExecutionContextRef,
    sharedTaskScope?: SharedTaskScope,
  ): Promise<RuntimeViewPlan> {
    assertSafeId(ref.agentId, "agentId");
    const contextKey = encodeExecutionContextRef(ref);
    const logger = this.logger.child({
      agentId: ref.agentId,
      contextKey,
      contextKind: ref.kind,
    });
    const startedAt = Date.now();
    const roots = await this.ensureAgentRoots(ref.agentId);
    try {
      const plan = await this.withTail(
        this.agentTails,
        ref.agentId,
        async () => {
          const pinnedAgent = await pinOwnedChain(
            this.pinnedContextRoot,
            [ref.agentId],
            "Agent Context",
          );
          // Memory writes this projection only for an Another Me.
          const memoryRoot = await publishedProjection(pinnedAgent);
          const mappings: RuntimeViewMapping[] = [];
          if (ref.kind === "document") {
            assertSafeId(ref.documentId, "documentId");
            const viewId = createHash("sha256")
              .update(contextKey)
              .digest("hex");
            const pinnedDocScope = await pinOwnedChain(
              pinnedAgent,
              ["document-projections", viewId, "state-root", ref.documentId],
              "Document projection",
            );
            const commentsStat = await withPinnedDirFd(
              pinnedDocScope,
              "Document projection",
              (fd) => fd.lstatEntry("comments.md", "Document projection"),
            );
            if (!isRegularSingleLink(commentsStat)) {
              throw new Error("Document Comment has no canonical projection");
            }
            mappings.push({
              kind: "inbox_view",
              sourcePath: pinnedDocScope.canonicalPath,
              fileLinkRootPaths: [roots.agentRoot],
              targetPath: path.posix.join(RUNTIME_WORKSPACE, ref.documentId),
              access: "read_only",
            });
          }
          if (memoryRoot) {
            mappings.push({
              kind: "memory",
              sourcePath: memoryRoot,
              targetPath: path.posix.join(RUNTIME_WORKSPACE, "memory"),
              access: "read_only",
            });
          }
          const pinnedSharedPlayground = await pinOwnedChain(
            pinnedAgent,
            ["playground", "shared"],
            "Agent Context playground",
          );
          // A shared Task directory is linked by the Runner; its files never
          // pass through this snapshot.
          const scopeId =
            ref.kind === "alter_ego"
              ? sharedTaskScope
                ? null
                : ref.taskId
              : ref.kind === "document"
                ? ref.documentId
                : ref.roomId;
          if (scopeId) {
            assertSafeId(scopeId, "scopeId");
            await ensureOwnedChild(pinnedSharedPlayground, scopeId);
          }
          mappings.push({
            kind: "playground",
            sourcePath: pinnedSharedPlayground.canonicalPath,
            targetPath: path.posix.join(RUNTIME_WORKSPACE, "playground"),
            access: "read_write",
          });

          return {
            ref,
            contextKey,
            playgroundRootPath: pinnedSharedPlayground.canonicalPath,
            mappings,
            ...(sharedTaskScope ? { sharedTaskScope } : {}),
          };
        },
      );
      logger.log("info", "context_host.runtime_view_prepared", {
        durationMs: Date.now() - startedAt,
        mappingCount: plan.mappings.length,
      });
      return plan;
    } catch (error) {
      logger.log("error", "context_host.runtime_view_failed", {
        durationMs: Date.now() - startedAt,
        error,
      });
      throw error;
    }
  }

  async releaseRuntimeView(ref: ExecutionContextRef): Promise<void> {
    assertSafeId(ref.agentId, "agentId");
    await this.ensureAgentRoots(ref.agentId);
  }

  private async withTail<T>(
    tails: Map<string, Promise<void>>,
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  }
}

const assertSafeId = (value: string, name: string): void => {
  if (!SAFE_ID.test(value)) {
    throw new Error(`${name} must be a canonical path-safe opaque ID`);
  }
};

const ensureOwnedChild = async (
  pinnedParent: PinnedParentDir,
  segment: string,
): Promise<PinnedParentDir> => {
  if (!isSafeSingleSegment(segment)) {
    throw new Error("Agent Context directory path escapes its root");
  }
  return withPinnedDirFd(pinnedParent, "Agent Context", async (parentFd) => {
    const existing = await parentFd.lstatEntry(segment, "Agent Context");
    if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
      throw new Error("Agent Context path must be a real directory");
    }
    const childFd = await parentFd.ensureChildDirFd(segment, "Agent Context");
    try {
      return childFd.pinned;
    } finally {
      await childFd.close();
    }
  });
};

const ensureOwnedChain = async (
  pinnedRoot: PinnedParentDir,
  segments: readonly string[],
): Promise<PinnedParentDir> => {
  let current = pinnedRoot;
  for (const segment of segments) {
    current = await ensureOwnedChild(current, segment);
  }
  return current;
};

const pinOwnedChain = async (
  pinnedRoot: PinnedParentDir,
  segments: readonly string[],
  label: string,
): Promise<PinnedParentDir> => {
  let current = pinnedRoot;
  await verifyParentConfinement(current.parentDir, current, label);
  for (const segment of segments) {
    const next = await pinConfinedChildDir(current, segment, label);
    if (!next) throw new Error("Agent Context path must be a real directory");
    current = next;
  }
  return current;
};

const activateDocumentScope = async (
  activeScope: PinnedParentDir,
  filename: string,
  docBytes: Uint8Array,
  commentsMarkdown: string,
): Promise<void> => {
  const scope = "Document projection scope";
  const stale = "Stale document projection entry";
  await withPinnedDirFd(activeScope, scope, async (fd) => {
    await writeConfinedFileInDirFd(fd, filename, docBytes, {
      label: "Document projection file",
      fileMode: 0o600,
    });
    await writeConfinedFileInDirFd(fd, "comments.md", commentsMarkdown, {
      label: "Document projection comments",
      fileMode: 0o600,
    });
    for (const name of await fd.readdirNames(scope)) {
      if (name === filename || name === "comments.md") continue;
      await removeConfinedEntryInDirFd(fd, name, stale);
    }
  });
};

const isRegularSingleLink = (stat: BigIntStats | undefined): boolean =>
  Boolean(stat && !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n);

/** The Memory projection directory once Memory has published it: its marker exists. */
const publishedProjection = async (
  pinnedAgent: PinnedParentDir,
): Promise<string | undefined> => {
  const markerStat = await withPinnedDirFd(pinnedAgent, "Agent Context", (fd) =>
    fd.lstatEntry("memory.revision", "Agent Context memory revision"),
  );
  if (!markerStat) return undefined;
  if (!isRegularSingleLink(markerStat)) {
    throw new Error(
      "Agent Context memory revision marker must be a single-link regular file",
    );
  }
  return (await pinOwnedChain(pinnedAgent, ["memory"], "Agent Context"))
    .canonicalPath;
};

const assertDocumentAuthorityId = (value: string, label: string): void => {
  if (!DOCUMENT_AUTHORITY_ID.test(value)) {
    throw new TypeError(`${label} must be a canonical Document authority ID`);
  }
};

const validDocumentFilename = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= 255 &&
  value !== "." &&
  value !== ".." &&
  !value.includes("\u0000") &&
  !value.includes("/") &&
  !value.includes("\\");
