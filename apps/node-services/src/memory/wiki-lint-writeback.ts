import {
  applyWikiLintWarningsToMarkdown,
  computeWikiLintBodyHash,
  isLintCandidateWikiPageKey,
  lintWikiMarkdownPage,
  readWikiLintState,
  writeWikiLintState,
  type WikiLintChainRunner,
  type WikiLintLogger,
  type WikiLintPageStateEntry,
  type WikiLintRunResult,
  type WikiLintWarning,
} from "../wiki-lint-core.js";
import {
  ModelCallError,
  type AnotherMeActor,
  type ModelCall,
  type ModelOwner,
  type ModelPlacement,
} from "../runtime-model-call.js";
import {
  readWikiFilePathsMap,
  syncLintedPagesToLocalMirror,
} from "./published-memory-files.js";
import {
  applyPublishedWikiLintWarnings,
  downloadPublishedWikiPage,
  isSettledWikiPublication,
  readPublishedWiki,
  TeamHubWikiReadError,
  waitForCurrentPublishedWiki,
  type TeamHubWikiAccess,
  type WikiLintWritebackRequest,
  type WikiReadCache,
} from "./teamhub-wiki.js";

const DEFAULT_MAX_PAGES_PER_RUN = 50;
// Release the subject lane for Daily. Longer refreshes use the scheduler's
// deferred lint passes instead of holding the midnight task open.
const DEFAULT_WAIT_FOR_REFRESH_TIMEOUT_MS = 30_000;

export class WikiLintPublicationChangedError extends Error {
  constructor() {
    super("Personal Wiki publication changed during lint");
  }
}

export interface TeamHubPublishedWikiLintOptions {
  readonly memoryRoot: string;
  readonly memorySubjectKey: string;
  readonly stateFilePath: string;
  readonly access: TeamHubWikiAccess;
  readonly owner: ModelOwner;
  readonly placement?: ModelPlacement;
  readonly anotherMe?: AnotherMeActor;
  readonly modelCall?: ModelCall;
  readonly runModelChain?: WikiLintChainRunner;
  readonly onLog?: WikiLintLogger;
  readonly localOnly?: boolean;
  readonly maxPagesPerRun?: number;
  readonly waitTimeoutMs?: number;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly onWriteStarted?: () => void;
  readonly pollMs?: number;
}

/**
 * Waits for any in-flight Wiki refresh to finish publishing, downloads the
 * canonical TeamHub Wiki pages, runs incremental heterogeneous lint, persists
 * `lint_warnings` back to TeamHub with optimistic concurrency checks, and syncs
 * accepted pages to the local readable mirror.
 */
export async function runTeamHubPublishedWikiLint(
  options: TeamHubPublishedWikiLintOptions,
): Promise<WikiLintRunResult> {
  const localOnly = options.localOnly ?? true;
  const maxPages = Math.max(
    1,
    options.maxPagesPerRun ?? DEFAULT_MAX_PAGES_PER_RUN,
  );
  const now = options.now ?? (() => new Date());

  const cache: WikiReadCache = {};
  const published = await waitForCurrentPublishedWiki(
    options.access,
    options.owner.ownerActorId,
    {
      until: "current_and_idle",
      cache,
      timeoutMs: options.waitTimeoutMs ?? DEFAULT_WAIT_FOR_REFRESH_TIMEOUT_MS,
      pollMs: options.pollMs,
      signal: options.signal,
    },
  );
  // A refresh can start while downloading a page or running a model. Use
  // conditional reads and keep the revision/version/hash checks on the POST.
  const assertCurrent = async () => {
    options.signal?.throwIfAborted();
    const latest = await readPublishedWiki(
      options.access,
      options.owner.ownerActorId,
      {
        cache,
        signal: options.signal,
        failOnGenerationFailure: true,
      },
    );
    options.signal?.throwIfAborted();
    if (
      !latest ||
      !isSettledWikiPublication(latest) ||
      latest.revision !== published.revision
    )
      throw new WikiLintPublicationChangedError();
  };

  const candidates = published.pages
    .filter((page) => isLintCandidateWikiPageKey(page.path))
    .sort((left, right) => left.path.localeCompare(right.path, "en"));

  if (candidates.length === 0) {
    return {
      scannedPages: 0,
      skippedUnchangedPages: 0,
      lintedPages: 0,
      updatedPages: 0,
      warningsWritten: 0,
      failedPages: 0,
      localOnlySkipped: false,
    };
  }

  const mirrorMaps = await readWikiFilePathsMap(
    options.memoryRoot,
    options.memorySubjectKey,
  ).catch(() => ({
    localByCanonicalKey: new Map<string, string>(),
    canonicalKeyByMirrorPath: new Map<string, string>(),
  }));

  const previousState = await readWikiLintState(
    options.stateFilePath,
    options.onLog,
  );
  const nextPages: Record<string, WikiLintPageStateEntry> = {};
  const existingSet = new Set(candidates.map((page) => page.path));
  for (const [pageKey, entry] of Object.entries(previousState.pages)) {
    if (existingSet.has(pageKey)) {
      nextPages[pageKey] = entry;
    }
  }

  let scannedPages = 0;
  let skippedUnchangedPages = 0;
  let lintedPages = 0;
  let failedPages = 0;
  let localOnlySkipped = false;
  let skippedReason: string | undefined;

  const pendingUpdates: WikiLintWritebackRequest["updates"] = [];
  const pendingMeta = new Map<
    string,
    {
      readonly entry: WikiLintPageStateEntry;
      readonly warnings: readonly WikiLintWarning[];
      readonly checkedBy: string;
    }
  >();

  for (const page of candidates) {
    options.signal?.throwIfAborted();
    if (lintedPages >= maxPages) break;
    scannedPages += 1;
    let originalMarkdown: string;
    try {
      const bytes = await downloadPublishedWikiPage(
        options.access,
        options.owner.ownerActorId,
        published.revision,
        page,
        options.signal,
      );
      originalMarkdown = new TextDecoder().decode(bytes);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof TeamHubWikiReadError) await assertCurrent();
      failedPages += 1;
      options.onLog?.(
        "wiki_lint_page_download_failed",
        {
          page: page.path,
          error: error instanceof Error ? error.message : String(error),
        },
        "ERROR",
      );
      continue;
    }

    const bodyHash = computeWikiLintBodyHash(originalMarkdown);
    if (previousState.pages[page.path]?.sha256 === bodyHash) {
      skippedUnchangedPages += 1;
      continue;
    }

    await assertCurrent();
    try {
      const linted = await lintWikiMarkdownPage(
        {
          owner: options.owner,
          ...(options.placement ? { placement: options.placement } : {}),
          ...(options.anotherMe ? { anotherMe: options.anotherMe } : {}),
          ...(options.modelCall ? { modelCall: options.modelCall } : {}),
          ...(options.runModelChain
            ? { runModelChain: options.runModelChain }
            : {}),
          localOnly,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(mirrorMaps.canonicalKeyByMirrorPath.size > 0
            ? { canonicalKeyMap: mirrorMaps.canonicalKeyByMirrorPath }
            : {}),
        },
        page.path,
        originalMarkdown,
      );
      lintedPages += 1;
      const entry: WikiLintPageStateEntry = {
        sha256: linted.bodyHash,
        lintedAt: now().toISOString(),
        warningCount: linted.warnings.length,
        checkedBy: linted.checkedBy,
      };
      if (linted.changed) {
        pendingUpdates.push({
          page_key: page.path,
          expected_document_version_id: page.documentVersionId,
          expected_sha256: page.sha256,
          markdown: linted.updatedMarkdown,
        });
        pendingMeta.set(page.path, {
          entry,
          warnings: linted.warnings,
          checkedBy: linted.checkedBy,
        });
      } else {
        nextPages[page.path] = entry;
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      if (
        localOnly &&
        error instanceof ModelCallError &&
        (error.kind === "runtime_unavailable" ||
          error.kind === "computer_offline")
      ) {
        localOnlySkipped = true;
        skippedReason = error.message;
        break;
      }
      failedPages += 1;
      options.onLog?.(
        "wiki_lint_page_failed",
        {
          page: page.path,
          error: error instanceof Error ? error.message : String(error),
        },
        "ERROR",
      );
    }
  }

  let updatedPages = 0;
  let warningsWritten = 0;
  await assertCurrent();
  if (pendingUpdates.length > 0) {
    options.onWriteStarted?.();
    const writeResult = await applyPublishedWikiLintWarnings(
      options.access,
      options.owner.ownerActorId,
      {
        wiki_revision_id: published.revision,
        updates: pendingUpdates,
      },
      options.signal,
    );
    const mirrorTransforms = new Map<string, (existing: string) => string>();
    for (const pageKey of writeResult.updated_pages) {
      const meta = pendingMeta.get(pageKey);
      if (!meta) continue;
      updatedPages += 1;
      warningsWritten += meta.warnings.length;
      nextPages[pageKey] = meta.entry;
      mirrorTransforms.set(pageKey, (existingLocal) =>
        applyWikiLintWarningsToMarkdown(existingLocal, meta.warnings, {
          checkedBy: meta.checkedBy,
        }),
      );
    }
    if (writeResult.skipped_pages.length > 0) {
      options.onLog?.("wiki_lint_writeback_skipped_pages", {
        wiki_revision_id: published.revision,
        skipped_pages: writeResult.skipped_pages,
      });
    }
    if (mirrorTransforms.size > 0) {
      await syncLintedPagesToLocalMirror(
        options.memoryRoot,
        options.memorySubjectKey,
        mirrorTransforms,
      ).catch((error: unknown) => {
        options.onLog?.(
          "wiki_lint_mirror_sync_failed",
          {
            memory_subject_key: options.memorySubjectKey,
            error: error instanceof Error ? error.message : String(error),
          },
          "ERROR",
        );
      });
    }
  }

  await writeWikiLintState(options.stateFilePath, {
    schemaVersion: 1,
    updatedAt: now().toISOString(),
    pages: nextPages,
  });

  return {
    scannedPages,
    skippedUnchangedPages,
    lintedPages,
    updatedPages,
    warningsWritten,
    failedPages,
    localOnlySkipped,
    ...(skippedReason ? { skippedReason } : {}),
  };
}
