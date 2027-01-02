import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { ArtifactFolderActionResult } from "../shared/api.js";
import {
  closePinnedDirs,
  isMissingOrRealDirInPinnedCache,
  MAX_ARTIFACT_COMPLETE_MARKER_BYTES,
  openPinnedArtifactStaging,
  placeFileWithoutClobber,
  removePinnedCacheEntry,
  replaceConfinedArtifactDir,
  sanitizeFolderSegment,
  writeBoundedResponseToFile,
} from "./artifact-fs.js";
import {
  extractSafeZipArchive,
  extractSafeZipArchiveFromFile,
  MAX_ZIP_ARCHIVE_OVERHEAD_BYTES,
  MAX_ZIP_TOTAL_BYTES,
  normalizeSafeZipMemberPath,
} from "./artifact-zip-extract.js";
import {
  ensureAndPinConfinedDirectory,
  isSafeSingleBasename,
  readRegularFileInPinnedDir,
  writeFileAtomicInPinnedDir,
  type EntryIdentity,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export {
  extractSafeZipArchive,
  extractSafeZipArchiveFromFile,
  normalizeSafeZipMemberPath,
  sanitizeFolderSegment,
};

const PUBLICATION_GROUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TOTAL_BYTES = MAX_ZIP_TOTAL_BYTES;
const MAX_ARCHIVE_OVERHEAD_BYTES = MAX_ZIP_ARCHIVE_OVERHEAD_BYTES;
const DEFAULT_FETCH_TIMEOUT_MS = 120_000;
const COMPLETE_MARKER = ".complete.json";
const INVALID_ARCHIVE_ERRORS = new Set(
  "EMPTY_ARCHIVE TOO_MANY_FILES UNSAFE_ARCHIVE_PATH DUPLICATE_ARCHIVE_PATH FILE_TOO_LARGE ARCHIVE_TOO_LARGE INVALID_ZIP UNSUPPORTED_ZIP ENCRYPTED_ZIP_UNSUPPORTED SYMLINK_UNSUPPORTED UNSUPPORTED_COMPRESSION".split(
    " ",
  ),
);

// Directory extensions that macOS LaunchServices executes/opens as packages
// instead of browsing inside Finder when passed to shell.openPath.
const MACOS_PACKAGE_EXTENSIONS = new Set(
  ".action .app .appex .bundle .component .framework .kext .mdimporter .mpkg .pkg .plugin .prefpane .qlgenerator .saver .scptd .service .slidesaver .systemextension .workflow .xpc".split(
    " ",
  ),
);

export interface OpenArtifactFolderRequest {
  readonly publicationGroupId: string;
  readonly rootPath: string;
  readonly roomId?: string;
}

export interface ArtifactFoldersHost {
  openFolder(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  downloadZip?(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  revealZip?(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult>;
  dispose(): void;
}

export interface ArtifactFoldersOptions {
  readonly cacheRoot: string;
  readonly downloadsDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly resolveServerUrl: () => string | undefined;
  readonly fetchArchive: (
    url: string,
    signal: AbortSignal,
  ) => Promise<Response>;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly showItemInFolder: (targetPath: string) => void;
  readonly fetchTimeoutMs?: number;
}

/** Reports whether a directory name looks like an executable macOS bundle. */
export function isMacOsPackageName(folderName: string): boolean {
  const ext = path.posix.extname(folderName).toLowerCase();
  return ext !== "" && MACOS_PACKAGE_EXTENSIONS.has(ext);
}

async function readConfinedArtifactFolderCache(
  cacheRoot: PinnedConfinedDirectory,
  groupId: string,
  platform: NodeJS.Platform,
): Promise<{
  readonly folderPath: string;
  readonly revealOnly: boolean;
} | null> {
  const openedGroup = await cacheRoot.openChildDirectory(groupId);
  if (openedGroup.kind !== "ok") return null;
  try {
    const marker = await readRegularFileInPinnedDir(
      openedGroup.dir,
      COMPLETE_MARKER,
      MAX_ARTIFACT_COMPLETE_MARKER_BYTES,
    );
    if (!marker.ok) return null;
    const parsed = JSON.parse(marker.data.toString("utf8")) as {
      folderName?: unknown;
      revealOnly?: unknown;
    };
    if (typeof parsed.folderName !== "string") return null;
    const safe = sanitizeFolderSegment(parsed.folderName);
    if (!safe || safe !== parsed.folderName || !isSafeSingleBasename(safe)) {
      return null;
    }
    const openedFolder = await openedGroup.dir.openChildDirectory(safe);
    if (openedFolder.kind !== "ok") return null;
    const folderPath = openedFolder.dir.expectedDir;
    await openedFolder.dir.close();
    const revealOnly =
      Boolean(parsed.revealOnly) ||
      (platform === "darwin" && isMacOsPackageName(safe));
    return { folderPath, revealOnly };
  } catch {
    return null;
  } finally {
    await openedGroup.dir.close();
  }
}

/**
 * Downloads, safely caches, and opens published `artifact_tree` folders inside
 * the OS file manager (Finder / Explorer / xdg-open). All filesystem writes are
 * strictly scoped under `cacheRoot`.
 */
export class ArtifactFolders implements ArtifactFoldersHost {
  readonly #cacheRoot: string;
  readonly #downloadsDir: string | undefined;
  readonly #platform: NodeJS.Platform;
  readonly #resolveServerUrl: () => string | undefined;
  readonly #fetchArchive: (
    url: string,
    signal: AbortSignal,
  ) => Promise<Response>;
  readonly #openPath: (directoryPath: string) => Promise<string>;
  readonly #openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly #showItemInFolder: (targetPath: string) => void;
  readonly #fetchTimeoutMs: number;
  readonly #inFlight = new Map<string, Promise<ArtifactFolderActionResult>>();
  readonly #inFlightZip = new Map<
    string,
    Promise<ArtifactFolderActionResult>
  >();
  readonly #inFlightRevealZip = new Map<
    string,
    Promise<ArtifactFolderActionResult>
  >();
  readonly #downloadedZips = new Map<string, string>();
  readonly #controllers = new Set<AbortController>();
  #disposed = false;

  constructor(options: ArtifactFoldersOptions) {
    this.#cacheRoot = options.cacheRoot;
    this.#downloadsDir = options.downloadsDir;
    this.#platform = options.platform ?? process.platform;
    this.#resolveServerUrl = options.resolveServerUrl;
    this.#fetchArchive = options.fetchArchive;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#showItemInFolder = options.showItemInFolder;
    this.#fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  }

  dispose(): void {
    this.#disposed = true;
    for (const controller of this.#controllers) {
      controller.abort();
    }
    this.#controllers.clear();
  }

  async openFolder(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }

    const existing = this.#inFlight.get(groupId);
    if (existing) return existing;

    const task = this.#openOrDownload(
      groupId,
      request.rootPath,
      roomId || undefined,
    ).finally(() => {
      this.#inFlight.delete(groupId);
    });
    this.#inFlight.set(groupId, task);
    return task;
  }

  async downloadZip(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed || !this.#downloadsDir) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const existing = this.#inFlightZip.get(groupId);
    if (existing) return existing;
    const task = this.#downloadZipImpl(
      groupId,
      request.rootPath,
      roomId || undefined,
    ).finally(() => {
      this.#inFlightZip.delete(groupId);
    });
    this.#inFlightZip.set(groupId, task);
    return task;
  }

  async revealZip(
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    if (this.#disposed || !this.#downloadsDir) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    const groupId = request.publicationGroupId.trim();
    const roomId = request.roomId?.trim();
    if (
      !PUBLICATION_GROUP_ID_PATTERN.test(groupId) ||
      (roomId !== undefined &&
        roomId !== "" &&
        !PUBLICATION_GROUP_ID_PATTERN.test(roomId))
    ) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const existing = this.#inFlightRevealZip.get(groupId);
    if (existing) return existing;
    const task = this.#revealZipImpl(groupId, request).finally(() => {
      this.#inFlightRevealZip.delete(groupId);
    });
    this.#inFlightRevealZip.set(groupId, task);
    return task;
  }

  async #revealZipImpl(
    groupId: string,
    request: OpenArtifactFolderRequest,
  ): Promise<ArtifactFolderActionResult> {
    const hadRecord = this.#downloadedZips.has(groupId);
    const existingPath = await this.#verifyDownloadedZip(groupId);
    if (existingPath) {
      return this.#showZipInFolder(existingPath, false);
    }
    if (hadRecord) {
      this.#downloadedZips.delete(groupId);
    }
    const downloaded = await this.downloadZip(request);
    if (!downloaded.ok) return downloaded;
    return this.#showZipInFolder(downloaded.path, hadRecord);
  }

  #showZipInFolder(
    targetPath: string,
    redownloaded: boolean,
  ): ArtifactFolderActionResult {
    try {
      this.#showItemInFolder(targetPath);
      return { ok: true, path: targetPath, redownloaded };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async #verifyDownloadedZip(groupId: string): Promise<string | null> {
    const recorded = this.#downloadedZips.get(groupId);
    if (!recorded || !this.#downloadsDir) return null;
    try {
      const realDownloads = await fs.realpath(this.#downloadsDir);
      const stat = await fs.lstat(recorded);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      const realTarget = await fs.realpath(recorded);
      if (!isPathWithinRoot(realDownloads, realTarget, this.#platform)) {
        return null;
      }
      return normalizePlatformPath(realTarget, this.#platform);
    } catch {
      return null;
    }
  }

  async #downloadZipImpl(
    groupId: string,
    rawRootPath: string,
    roomId?: string,
  ): Promise<ArtifactFolderActionResult> {
    const downloadsDir = this.#downloadsDir;
    const serverUrl = this.#resolveServerUrl();
    if (!downloadsDir || !serverUrl) {
      return { ok: false, code: "NOT_AVAILABLE" };
    }
    let archiveUrl: URL;
    try {
      archiveUrl = new URL(
        `/v0/document-publication-groups/${encodeURIComponent(groupId)}/archive.zip`,
        serverUrl,
      );
      if (roomId) {
        archiveUrl.searchParams.set("room_id", roomId);
      }
    } catch {
      return { ok: false, code: "NOT_AVAILABLE" };
    }

    const safeStem =
      sanitizeFolderSegment(
        path.posix.basename(rawRootPath.replaceAll("\\", "/")),
      ) || groupId;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#fetchTimeoutMs);
    this.#controllers.add(controller);

    let stagingPath: string | undefined;
    try {
      await fs.mkdir(downloadsDir, { recursive: true });
      const realDownloads = await fs.realpath(downloadsDir);
      const runId = crypto.randomUUID();
      stagingPath = path.join(
        realDownloads,
        `.linger-zip-${groupId}-${runId}.tmp`,
      );
      const response = await this.#fetchArchive(
        archiveUrl.href,
        controller.signal,
      );
      if (response.status === 404) {
        return { ok: false, code: "NOT_FOUND" };
      }
      if (!response.ok) {
        return {
          ok: false,
          code: "DOWNLOAD_FAILED",
          message: `HTTP ${response.status}`,
        };
      }
      await writeBoundedResponseToFile(
        response,
        stagingPath,
        MAX_TOTAL_BYTES + MAX_ARCHIVE_OVERHEAD_BYTES,
      );
      await fs.chmod(stagingPath, 0o644);
      if (this.#disposed) {
        return { ok: false, code: "CANCELLED" };
      }

      const targetPath = await placeFileWithoutClobber(
        stagingPath,
        realDownloads,
        `${safeStem}.zip`,
        this.#platform,
      );
      const realTarget = await fs.realpath(targetPath);
      if (!isPathWithinRoot(realDownloads, realTarget, this.#platform)) {
        return { ok: false, code: "DOWNLOAD_FAILED" };
      }
      const cleanPath = normalizePlatformPath(realTarget, this.#platform);
      this.#downloadedZips.set(groupId, cleanPath);
      return { ok: true, path: cleanPath };
    } catch (error) {
      if (controller.signal.aborted) {
        return timedOut
          ? {
              ok: false,
              code: "DOWNLOAD_FAILED",
              message: "Archive download timed out",
            }
          : { ok: false, code: "CANCELLED" };
      }
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
      if (stagingPath) {
        await fs.rm(stagingPath, { force: true });
      }
    }
  }

  async #openOrDownload(
    groupId: string,
    rawRootPath: string,
    roomId?: string,
  ): Promise<ArtifactFolderActionResult> {
    const safeName =
      sanitizeFolderSegment(
        path.posix.basename(rawRootPath.replaceAll("\\", "/")),
      ) || groupId;
    const pinnedCacheRoot = await ensureAndPinConfinedDirectory(
      this.#cacheRoot,
      { mode: 0o700, platform: this.#platform },
    );
    if (!pinnedCacheRoot) {
      return {
        ok: false,
        code: "DOWNLOAD_FAILED",
        message: "Artifact cache directory failed confinement",
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const runId = crypto.randomUUID();
    const stagingGroupName = `.staging-${groupId}-${runId}`;
    const stagingZipName = `.download-${groupId}-${runId}.zip`;
    let stagingGroupId: EntryIdentity | null = null;
    let stagingMoved = false;
    let pinnedStagingGroup: PinnedConfinedDirectory | null = null;
    let pinnedFinalGroup: PinnedConfinedDirectory | null = null;
    let pinnedFinalFolder: PinnedConfinedDirectory | null = null;

    try {
      if (!(await isMissingOrRealDirInPinnedCache(pinnedCacheRoot, groupId))) {
        return {
          ok: false,
          code: "DOWNLOAD_FAILED",
          message: "Artifact folder cache entry failed confinement",
        };
      }
      const cached = await readConfinedArtifactFolderCache(
        pinnedCacheRoot,
        groupId,
        this.#platform,
      );
      if (cached)
        return this.#revealOrOpen(cached.folderPath, cached.revealOnly);
      const serverUrl = this.#resolveServerUrl();
      if (!serverUrl) return { ok: false, code: "NOT_AVAILABLE" };
      let archiveUrl: URL;
      try {
        archiveUrl = new URL(
          `/v0/document-publication-groups/${encodeURIComponent(groupId)}/archive.zip`,
          serverUrl,
        );
        if (roomId) archiveUrl.searchParams.set("room_id", roomId);
      } catch {
        return { ok: false, code: "NOT_AVAILABLE" };
      }

      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#fetchTimeoutMs);
      this.#controllers.add(controller);

      const response = await this.#fetchArchive(
        archiveUrl.href,
        controller.signal,
      );
      if (response.status === 404) return { ok: false, code: "NOT_FOUND" };
      if (!response.ok)
        return {
          ok: false,
          code: "DOWNLOAD_FAILED",
          message: `HTTP ${response.status}`,
        };
      await writeBoundedResponseToFile(
        response,
        stagingZipName,
        MAX_TOTAL_BYTES + MAX_ARCHIVE_OVERHEAD_BYTES,
        { pinnedDir: pinnedCacheRoot, platform: this.#platform },
      );
      clearTimeout(timer);

      const staged = await openPinnedArtifactStaging(
        pinnedCacheRoot,
        stagingGroupName,
        this.#platform,
      );
      if (!staged) return { ok: false, code: "DOWNLOAD_FAILED" };
      pinnedStagingGroup = staged.dir;
      stagingGroupId = staged.id;

      const { containsInfoPlist } = await extractSafeZipArchiveFromFile(
        stagingZipName,
        safeName,
        {
          pinnedZipDir: pinnedCacheRoot,
          pinnedParentDir: pinnedStagingGroup,
          platform: this.#platform,
        },
      );
      if (this.#disposed) return { ok: false, code: "CANCELLED" };
      const revealOnly =
        this.#platform === "darwin" &&
        (isMacOsPackageName(safeName) || containsInfoPlist);
      await writeFileAtomicInPinnedDir(
        pinnedStagingGroup,
        COMPLETE_MARKER,
        JSON.stringify({ folderName: safeName, revealOnly }),
        { mode: 0o600, platform: this.#platform },
      );
      await pinnedStagingGroup.close();
      pinnedStagingGroup = null;

      pinnedFinalGroup = await replaceConfinedArtifactDir(
        pinnedCacheRoot,
        stagingGroupName,
        stagingGroupId,
        groupId,
      );
      if (!pinnedFinalGroup) return { ok: false, code: "DOWNLOAD_FAILED" };
      stagingMoved = true;
      const openedFolder = await pinnedFinalGroup.openChildDirectory(safeName);
      if (openedFolder.kind !== "ok")
        return { ok: false, code: "INVALID_ARCHIVE" };
      pinnedFinalFolder = openedFolder.dir;
      return this.#revealOrOpen(pinnedFinalFolder.expectedDir, revealOnly);
    } catch (error) {
      if (controller.signal.aborted) {
        return timedOut
          ? {
              ok: false,
              code: "DOWNLOAD_FAILED",
              message: "Archive download timed out",
            }
          : { ok: false, code: "CANCELLED" };
      }
      const code =
        error instanceof Error && INVALID_ARCHIVE_ERRORS.has(error.message)
          ? "INVALID_ARCHIVE"
          : "DOWNLOAD_FAILED";
      return {
        ok: false,
        code,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (timer) clearTimeout(timer);
      this.#controllers.delete(controller);
      await closePinnedDirs([
        pinnedFinalFolder,
        pinnedFinalGroup,
        pinnedStagingGroup,
      ]);
      if (!stagingMoved && stagingGroupId) {
        await removePinnedCacheEntry(
          pinnedCacheRoot,
          stagingGroupName,
          stagingGroupId,
        );
      }
      await removePinnedCacheEntry(pinnedCacheRoot, stagingZipName);
      await pinnedCacheRoot.close();
    }
  }

  async #revealOrOpen(
    realFolder: string,
    revealOnly: boolean,
  ): Promise<ArtifactFolderActionResult> {
    const cleanTarget = normalizePlatformPath(realFolder, this.#platform);
    try {
      if (revealOnly) {
        this.#showItemInFolder(cleanTarget);
        return { ok: true, path: cleanTarget };
      }
      if (this.#platform === "linux" && this.#openWithXdg) {
        await this.#openWithXdg(cleanTarget);
        return { ok: true, path: cleanTarget };
      }
      const errMsg = await this.#openPath(cleanTarget);
      if (errMsg) {
        return { ok: false, code: "OPEN_FAILED", message: errMsg };
      }
      return { ok: true, path: cleanTarget };
    } catch (error) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
