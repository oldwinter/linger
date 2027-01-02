import { randomUUID } from "node:crypto";
import {
  constants as fsConstants,
  lstatSync,
  readdirSync,
  renameSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { isNodeError } from "@linger/service-kit";

import {
  assertNoSymlinkAncestors,
  assertNoSymlinkAncestorsSync,
  ConfinedFileTooLargeError,
  ensureConfinedParentDir,
  ensureConfinedParentDirSync,
  hardenConfinedDirMode,
  hardenConfinedDirModeSync,
  hasAsciiControlChars,
  isCanonicalPathStrictlyInsideRoot,
  pinConfinedChildDir,
  pinParentDir,
  pinParentDirSync,
  readConfinedRegularFile,
  readConfinedRegularFileSync,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  verifyParentConfinementSync,
  writeConfinedFileAtomic,
  writeConfinedFileAtomicSync,
  type PinnedParentDir,
} from "../../../confined-file-io.js";

export const TENANTS_DIRNAME = "tenants";
export const MAX_SOUL_GROWTH_FILE_BYTES = 8 * 1024 * 1024;

const SYMLINK_DIR_MSG =
  "Refusing to traverse symlink or non-directory in soul-growth dir";
const UNSAFE_FILE_MSG =
  "Refusing to access non-regular or hard-linked file in soul-growth dir";

const OPEN_EXCLUSIVE_WRITE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

export class SoulGrowthSymlinkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SoulGrowthSymlinkError";
  }
}

export function formatBigIntStatSignature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function isSafeSoulGrowthFilename(filename: string): boolean {
  return !(
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    hasAsciiControlChars(filename)
  );
}

export function assertSafeSoulGrowthFilename(filename: string): void {
  if (!isSafeSoulGrowthFilename(filename)) {
    throw new RangeError("Soul-growth filename escaped tenant directory");
  }
}

function isConfinementErrno(error: unknown): boolean {
  return (
    isNodeError(error, "ELOOP") ||
    isNodeError(error, "EMLINK") ||
    isNodeError(error, "ENXIO") ||
    isNodeError(error, "ENOTDIR")
  );
}

function rethrowConfinementError(
  error: unknown,
  fallbackMessage: string,
): never {
  if (
    error instanceof SoulGrowthSymlinkError ||
    error instanceof RangeError ||
    error instanceof TypeError ||
    error instanceof ConfinedFileTooLargeError
  ) {
    throw error;
  }
  if (isConfinementErrno(error)) {
    throw new SoulGrowthSymlinkError(fallbackMessage, { cause: error });
  }
  if (isNodeError(error)) {
    throw error;
  }
  throw new SoulGrowthSymlinkError(
    error instanceof Error ? error.message : fallbackMessage,
    { cause: error },
  );
}

function wrapSync<T>(fn: () => T, fallbackMessage: string): T {
  try {
    return fn();
  } catch (error) {
    rethrowConfinementError(error, fallbackMessage);
  }
}

async function wrapAsync<T>(
  fn: () => Promise<T>,
  fallbackMessage: string,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    rethrowConfinementError(error, fallbackMessage);
  }
}

function resolveDirectChildPath(
  parentCanonical: string,
  childName: string,
  escapeMessage: string,
): string {
  const childPath = path.resolve(parentCanonical, childName);
  const rel = path.relative(parentCanonical, childPath);
  if (
    !rel ||
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    rel.includes(path.sep)
  ) {
    throw new RangeError(escapeMessage);
  }
  return childPath;
}

export function findExactDirEntrySync(
  parentDir: string,
  expectedName: string,
): Dirent | undefined {
  for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
    if (entry.name === expectedName) return entry;
  }
  return undefined;
}

export async function findExactDirEntry(
  parentDir: string,
  expectedName: string,
): Promise<Dirent | undefined> {
  for (const entry of await readdir(parentDir, { withFileTypes: true })) {
    if (entry.name === expectedName) return entry;
  }
  return undefined;
}

export function pinConfinedChildDirSync(
  pinnedParent: PinnedParentDir,
  segment: string,
  label: string,
): PinnedParentDir | undefined {
  assertSafeSoulGrowthFilename(segment);
  wrapSync(
    () =>
      verifyParentConfinementSync(pinnedParent.parentDir, pinnedParent, label),
    SYMLINK_DIR_MSG,
  );
  const childPath = path.join(pinnedParent.canonicalPath, segment);
  let childStat: BigIntStats;
  try {
    childStat = lstatSync(childPath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, SYMLINK_DIR_MSG);
  }
  if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
    throw new SoulGrowthSymlinkError(SYMLINK_DIR_MSG);
  }
  let pinnedChild: PinnedParentDir;
  try {
    pinnedChild = pinParentDirSync(childPath, label);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, SYMLINK_DIR_MSG);
  }
  if (
    pinnedChild.dev !== childStat.dev ||
    pinnedChild.ino !== childStat.ino ||
    !isCanonicalPathStrictlyInsideRoot(
      pinnedParent.canonicalPath,
      pinnedChild.canonicalPath,
    )
  ) {
    throw new SoulGrowthSymlinkError(
      "Soul-growth directory escaped confined path",
    );
  }
  wrapSync(
    () =>
      verifyParentConfinementSync(pinnedParent.parentDir, pinnedParent, label),
    SYMLINK_DIR_MSG,
  );
  return pinnedChild;
}

export function resolveExistingTenantsDirSync(
  rootDir: string,
): PinnedParentDir | undefined {
  wrapSync(
    () => assertNoSymlinkAncestorsSync(rootDir, "Soul-growth root"),
    SYMLINK_DIR_MSG,
  );
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = pinParentDirSync(rootDir, "Soul-growth root");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, SYMLINK_DIR_MSG);
  }
  return pinConfinedChildDirSync(
    pinnedRoot,
    TENANTS_DIRNAME,
    "Soul-growth tenants",
  );
}

export async function resolveExistingTenantsDir(
  rootDir: string,
): Promise<PinnedParentDir | undefined> {
  await wrapAsync(
    () => assertNoSymlinkAncestors(rootDir, "Soul-growth root"),
    SYMLINK_DIR_MSG,
  );
  let pinnedRoot: PinnedParentDir;
  try {
    pinnedRoot = await pinParentDir(rootDir, "Soul-growth root");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, SYMLINK_DIR_MSG);
  }
  return wrapAsync(
    () =>
      pinConfinedChildDir(pinnedRoot, TENANTS_DIRNAME, "Soul-growth tenants"),
    SYMLINK_DIR_MSG,
  );
}

export function resolveExistingTenantDirSync(
  rootDir: string,
  tenantId: string,
): PinnedParentDir | undefined {
  const pinnedTenants = resolveExistingTenantsDirSync(rootDir);
  if (!pinnedTenants) return undefined;
  const exactEntry = findExactDirEntrySync(
    pinnedTenants.canonicalPath,
    tenantId,
  );
  if (!exactEntry) return undefined;
  if (exactEntry.isSymbolicLink() || !exactEntry.isDirectory()) {
    throw new SoulGrowthSymlinkError(SYMLINK_DIR_MSG);
  }
  return pinConfinedChildDirSync(pinnedTenants, tenantId, "Soul-growth tenant");
}

export async function resolveExistingTenantDir(
  rootDir: string,
  tenantId: string,
): Promise<PinnedParentDir | undefined> {
  const pinnedTenants = await resolveExistingTenantsDir(rootDir);
  if (!pinnedTenants) return undefined;
  const exactEntry = await findExactDirEntry(
    pinnedTenants.canonicalPath,
    tenantId,
  );
  if (!exactEntry) return undefined;
  if (exactEntry.isSymbolicLink() || !exactEntry.isDirectory()) {
    throw new SoulGrowthSymlinkError(SYMLINK_DIR_MSG);
  }
  return wrapAsync(
    () => pinConfinedChildDir(pinnedTenants, tenantId, "Soul-growth tenant"),
    SYMLINK_DIR_MSG,
  );
}

function assertNonCollidingDirEntry(
  exactEntry: Dirent | undefined,
  stat: BigIntStats | undefined,
): void {
  if (exactEntry) {
    if (exactEntry.isSymbolicLink() || !exactEntry.isDirectory()) {
      throw new SoulGrowthSymlinkError(SYMLINK_DIR_MSG);
    }
    return;
  }
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SoulGrowthSymlinkError(SYMLINK_DIR_MSG);
  }
  throw new RangeError("Case-insensitive tenant directory collision");
}

function assertWritableFileEntry(
  exactEntry: Dirent | undefined,
  stat: BigIntStats | undefined,
): void {
  if (exactEntry && (exactEntry.isSymbolicLink() || !exactEntry.isFile())) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  if (!exactEntry) {
    throw new RangeError("Case-insensitive filename collision");
  }
}

export function ensureConfinedTenantDirSync(
  rootDir: string,
  tenantId: string,
): PinnedParentDir {
  const { pinnedRoot, pinnedTenants } = wrapSync(() => {
    const root = ensureConfinedParentDirSync(
      rootDir,
      "Soul-growth root",
      0o700,
    );
    hardenConfinedDirModeSync(root, 0o700, "Soul-growth root");
    const tenants = ensureConfinedParentDirSync(
      path.join(root.canonicalPath, TENANTS_DIRNAME),
      "Soul-growth tenants",
      0o700,
    );
    if (
      !isCanonicalPathStrictlyInsideRoot(
        root.canonicalPath,
        tenants.canonicalPath,
      )
    ) {
      throw new SoulGrowthSymlinkError(
        "Soul-growth tenants path escaped storage root",
      );
    }
    hardenConfinedDirModeSync(tenants, 0o700, "Soul-growth tenants");
    return { pinnedRoot: root, pinnedTenants: tenants };
  }, SYMLINK_DIR_MSG);

  const tenantPath = resolveDirectChildPath(
    pinnedTenants.canonicalPath,
    tenantId,
    "Soul-growth tenant path escaped storage root",
  );
  const exactEntry = findExactDirEntrySync(
    pinnedTenants.canonicalPath,
    tenantId,
  );
  let existingStat: BigIntStats | undefined;
  if (!exactEntry) {
    try {
      existingStat = lstatSync(tenantPath, { bigint: true });
    } catch (error) {
      if (!isNodeError(error, "ENOENT"))
        rethrowConfinementError(error, SYMLINK_DIR_MSG);
    }
  }
  assertNonCollidingDirEntry(exactEntry, existingStat);

  return wrapSync(() => {
    const pinnedTenant = ensureConfinedParentDirSync(
      tenantPath,
      "Soul-growth tenant",
      0o700,
    );
    if (
      !isCanonicalPathStrictlyInsideRoot(
        pinnedTenants.canonicalPath,
        pinnedTenant.canonicalPath,
      )
    ) {
      throw new SoulGrowthSymlinkError(
        "Soul-growth tenant path escaped storage root",
      );
    }
    hardenConfinedDirModeSync(pinnedTenant, 0o700, "Soul-growth tenant");
    verifyParentConfinementSync(
      pinnedTenants.parentDir,
      pinnedTenants,
      "Soul-growth tenants",
    );
    verifyParentConfinementSync(
      pinnedRoot.parentDir,
      pinnedRoot,
      "Soul-growth root",
    );
    return pinnedTenant;
  }, SYMLINK_DIR_MSG);
}

export async function ensureConfinedTenantDir(
  rootDir: string,
  tenantId: string,
): Promise<PinnedParentDir> {
  const { pinnedRoot, pinnedTenants } = await wrapAsync(async () => {
    const root = await ensureConfinedParentDir(
      rootDir,
      "Soul-growth root",
      0o700,
    );
    await hardenConfinedDirMode(root, 0o700, "Soul-growth root");
    const tenants = await ensureConfinedParentDir(
      path.join(root.canonicalPath, TENANTS_DIRNAME),
      "Soul-growth tenants",
      0o700,
    );
    if (
      !isCanonicalPathStrictlyInsideRoot(
        root.canonicalPath,
        tenants.canonicalPath,
      )
    ) {
      throw new SoulGrowthSymlinkError(
        "Soul-growth tenants path escaped storage root",
      );
    }
    await hardenConfinedDirMode(tenants, 0o700, "Soul-growth tenants");
    return { pinnedRoot: root, pinnedTenants: tenants };
  }, SYMLINK_DIR_MSG);

  const tenantPath = resolveDirectChildPath(
    pinnedTenants.canonicalPath,
    tenantId,
    "Soul-growth tenant path escaped storage root",
  );
  const exactEntry = await findExactDirEntry(
    pinnedTenants.canonicalPath,
    tenantId,
  );
  let existingStat: BigIntStats | undefined;
  if (!exactEntry) {
    try {
      existingStat = await lstat(tenantPath, { bigint: true });
    } catch (error) {
      if (!isNodeError(error, "ENOENT"))
        rethrowConfinementError(error, SYMLINK_DIR_MSG);
    }
  }
  assertNonCollidingDirEntry(exactEntry, existingStat);

  return wrapAsync(async () => {
    const pinnedTenant = await ensureConfinedParentDir(
      tenantPath,
      "Soul-growth tenant",
      0o700,
    );
    if (
      !isCanonicalPathStrictlyInsideRoot(
        pinnedTenants.canonicalPath,
        pinnedTenant.canonicalPath,
      )
    ) {
      throw new SoulGrowthSymlinkError(
        "Soul-growth tenant path escaped storage root",
      );
    }
    await hardenConfinedDirMode(pinnedTenant, 0o700, "Soul-growth tenant");
    await verifyParentConfinement(
      pinnedTenants.parentDir,
      pinnedTenants,
      "Soul-growth tenants",
    );
    await verifyParentConfinement(
      pinnedRoot.parentDir,
      pinnedRoot,
      "Soul-growth root",
    );
    return pinnedTenant;
  }, SYMLINK_DIR_MSG);
}

function assertWritableExactChildSync(
  pinnedTenant: PinnedParentDir,
  filename: string,
): string {
  assertSafeSoulGrowthFilename(filename);
  const targetPath = resolveDirectChildPath(
    pinnedTenant.canonicalPath,
    filename,
    "Soul-growth path escaped tenant directory",
  );
  const exactEntry = findExactDirEntrySync(
    pinnedTenant.canonicalPath,
    filename,
  );
  let stat: BigIntStats | undefined;
  try {
    stat = lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if (!isNodeError(error, "ENOENT"))
      rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
  assertWritableFileEntry(exactEntry, stat);
  return targetPath;
}

async function assertWritableExactChild(
  pinnedTenant: PinnedParentDir,
  filename: string,
): Promise<string> {
  assertSafeSoulGrowthFilename(filename);
  const targetPath = resolveDirectChildPath(
    pinnedTenant.canonicalPath,
    filename,
    "Soul-growth path escaped tenant directory",
  );
  const exactEntry = await findExactDirEntry(
    pinnedTenant.canonicalPath,
    filename,
  );
  let stat: BigIntStats | undefined;
  try {
    stat = await lstat(targetPath, { bigint: true });
  } catch (error) {
    if (!isNodeError(error, "ENOENT"))
      rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
  assertWritableFileEntry(exactEntry, stat);
  return targetPath;
}

export function readConfinedTenantTextIfExistsSync(
  rootDir: string,
  tenantId: string,
  filename: string,
): string | undefined {
  assertSafeSoulGrowthFilename(filename);
  const pinnedTenant = resolveExistingTenantDirSync(rootDir, tenantId);
  if (!pinnedTenant) return undefined;
  const exactEntry = findExactDirEntrySync(
    pinnedTenant.canonicalPath,
    filename,
  );
  if (!exactEntry) return undefined;
  if (exactEntry.isSymbolicLink() || !exactEntry.isFile()) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  const targetPath = path.join(pinnedTenant.canonicalPath, filename);
  try {
    return readConfinedRegularFileSync(targetPath, {
      maxBytes: MAX_SOUL_GROWTH_FILE_BYTES,
      label: "Soul-growth file",
      confinedRoot: pinnedTenant,
    }).content;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
}

export async function readConfinedTenantTextIfExists(
  rootDir: string,
  tenantId: string,
  filename: string,
): Promise<string | undefined> {
  assertSafeSoulGrowthFilename(filename);
  const pinnedTenant = await resolveExistingTenantDir(rootDir, tenantId);
  if (!pinnedTenant) return undefined;
  const exactEntry = await findExactDirEntry(
    pinnedTenant.canonicalPath,
    filename,
  );
  if (!exactEntry) return undefined;
  if (exactEntry.isSymbolicLink() || !exactEntry.isFile()) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  const targetPath = path.join(pinnedTenant.canonicalPath, filename);
  try {
    return (
      await readConfinedRegularFile(targetPath, {
        maxBytes: MAX_SOUL_GROWTH_FILE_BYTES,
        label: "Soul-growth file",
        confinedRoot: pinnedTenant,
      })
    ).content;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
}

export function writeConfinedTenantFileAtomicSync(
  rootDir: string,
  tenantId: string,
  filename: string,
  content: string,
): void {
  const pinnedTenant = ensureConfinedTenantDirSync(rootDir, tenantId);
  const targetPath = assertWritableExactChildSync(pinnedTenant, filename);
  wrapSync(
    () =>
      writeConfinedFileAtomicSync(targetPath, content, {
        maxBytes: MAX_SOUL_GROWTH_FILE_BYTES,
        label: "Soul-growth file",
        dirMode: 0o700,
        fileMode: 0o600,
        enforceDirMode: true,
        pinnedParent: pinnedTenant,
      }),
    UNSAFE_FILE_MSG,
  );
}

export async function writeConfinedTenantFileAtomic(
  rootDir: string,
  tenantId: string,
  filename: string,
  content: string,
): Promise<void> {
  const pinnedTenant = await ensureConfinedTenantDir(rootDir, tenantId);
  const targetPath = await assertWritableExactChild(pinnedTenant, filename);
  await wrapAsync(
    () =>
      writeConfinedFileAtomic(targetPath, content, {
        maxBytes: MAX_SOUL_GROWTH_FILE_BYTES,
        label: "Soul-growth file",
        dirMode: 0o700,
        fileMode: 0o600,
        enforceDirMode: true,
        pinnedParent: pinnedTenant,
      }),
    UNSAFE_FILE_MSG,
  );
}

async function safeUnlinkConfinedTemp(
  tmpPath: string,
  pinnedTenant: PinnedParentDir,
  tmpIdentity?: { readonly dev: bigint; readonly ino: bigint },
): Promise<void> {
  try {
    await verifyParentConfinement(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    const stat = await lstat(tmpPath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) return;
    if (
      tmpIdentity &&
      (stat.dev !== tmpIdentity.dev || stat.ino !== tmpIdentity.ino)
    ) {
      return;
    }
    await verifyParentConfinement(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    await unlink(tmpPath);
  } catch {
    // Preserve original error and never unlink outside confined tenant dir.
  }
}

/**
 * Confined two-phase atomic write for `applyReflectionTrait`: stages a
 * verified sibling temp file (`O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK`,
 * `fchmod(0o600)`, Linux `/proc/self/fd` parity), invokes `shouldCommit` to
 * verify no external race occurred, re-verifies confinement and target
 * single-link invariants, and atomically renames into place.
 */
export async function writeConfinedTenantFileWithPreRenameCheck(options: {
  readonly rootDir: string;
  readonly tenantId: string;
  readonly filename: string;
  readonly content: string;
  readonly shouldCommit: (targetPath: string) => Promise<boolean>;
}): Promise<boolean> {
  const payloadBuf = Buffer.from(options.content, "utf8");
  if (payloadBuf.byteLength > MAX_SOUL_GROWTH_FILE_BYTES) {
    throw new ConfinedFileTooLargeError(
      "Soul-growth file",
      payloadBuf.byteLength,
      MAX_SOUL_GROWTH_FILE_BYTES,
    );
  }

  const pinnedTenant = await ensureConfinedTenantDir(
    options.rootDir,
    options.tenantId,
  );
  const targetPath = await assertWritableExactChild(
    pinnedTenant,
    options.filename,
  );
  const tmpBase = `.${options.filename}.${process.pid}.${randomUUID()}.tmp`;
  const tmpPath = path.join(pinnedTenant.canonicalPath, tmpBase);

  const handle = await wrapAsync(
    () => open(tmpPath, OPEN_EXCLUSIVE_WRITE_FLAGS, 0o600),
    UNSAFE_FILE_MSG,
  );

  let tmpCreated = true;
  let tmpIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined;
  try {
    try {
      const fdStat = await handle.stat({ bigint: true });
      if (!fdStat.isFile() || fdStat.nlink !== 1n) {
        throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
      }
      await verifyLinuxFdConfinement(handle.fd, tmpPath, {
        mode: "exclusive_write",
        label: "Soul-growth temporary file",
      });
      await verifyParentConfinement(
        pinnedTenant.parentDir,
        pinnedTenant,
        "Soul-growth tenant",
      );
      const tmpLstat = await lstat(tmpPath, { bigint: true });
      if (
        tmpLstat.isSymbolicLink() ||
        !tmpLstat.isFile() ||
        tmpLstat.nlink !== 1n ||
        tmpLstat.dev !== fdStat.dev ||
        tmpLstat.ino !== fdStat.ino
      ) {
        throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
      }
      tmpIdentity = { dev: fdStat.dev, ino: fdStat.ino };

      if (process.platform !== "win32") {
        await handle.chmod(0o600);
      }
      let offset = 0;
      while (offset < payloadBuf.byteLength) {
        const { bytesWritten } = await handle.write(
          payloadBuf,
          offset,
          payloadBuf.byteLength - offset,
          offset,
        );
        if (bytesWritten <= 0) {
          throw new Error("Short write while staging soul-growth file");
        }
        offset += bytesWritten;
      }
      await handle.datasync().catch(async () => {
        await handle.sync();
      });
    } finally {
      await handle.close().catch(() => undefined);
    }

    if (!(await options.shouldCommit(targetPath))) {
      await safeUnlinkConfinedTemp(tmpPath, pinnedTenant, tmpIdentity);
      tmpCreated = false;
      return false;
    }

    await verifyParentConfinement(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    await assertWritableExactChild(pinnedTenant, options.filename);
    const preRenameTmpStat = await lstat(tmpPath, { bigint: true });
    if (
      preRenameTmpStat.isSymbolicLink() ||
      !preRenameTmpStat.isFile() ||
      preRenameTmpStat.nlink !== 1n ||
      !tmpIdentity ||
      preRenameTmpStat.dev !== tmpIdentity.dev ||
      preRenameTmpStat.ino !== tmpIdentity.ino
    ) {
      throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
    }
    await verifyParentConfinement(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    await rename(tmpPath, targetPath);
    tmpCreated = false;
    return true;
  } catch (error) {
    if (tmpCreated) {
      await safeUnlinkConfinedTemp(tmpPath, pinnedTenant, tmpIdentity);
    }
    rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
}

export function quarantineCorruptRegistrySync(
  rootDir: string,
  tenantId: string,
  registryFilename: string,
  backupName: string,
): boolean {
  assertSafeSoulGrowthFilename(registryFilename);
  assertSafeSoulGrowthFilename(backupName);
  const pinnedTenant = resolveExistingTenantDirSync(rootDir, tenantId);
  if (!pinnedTenant) return false;
  const corruptEntry = findExactDirEntrySync(
    pinnedTenant.canonicalPath,
    registryFilename,
  );
  if (!corruptEntry) return false;
  if (corruptEntry.isSymbolicLink() || !corruptEntry.isFile()) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  const sourcePath = path.join(pinnedTenant.canonicalPath, registryFilename);
  const backupPath = path.join(pinnedTenant.canonicalPath, backupName);
  let preStat: BigIntStats;
  try {
    preStat = lstatSync(sourcePath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
  if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.nlink !== 1n) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  try {
    lstatSync(backupPath);
    return false;
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) return false;
  }
  return wrapSync(() => {
    verifyParentConfinementSync(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    const recheck = lstatSync(sourcePath, { bigint: true });
    if (
      recheck.isSymbolicLink() ||
      !recheck.isFile() ||
      recheck.nlink !== 1n ||
      recheck.dev !== preStat.dev ||
      recheck.ino !== preStat.ino
    ) {
      throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
    }
    verifyParentConfinementSync(
      pinnedTenant.parentDir,
      pinnedTenant,
      "Soul-growth tenant",
    );
    renameSync(sourcePath, backupPath);
    return true;
  }, UNSAFE_FILE_MSG);
}

export function hasConfinedRegularFileSync(
  pinnedTenant: PinnedParentDir,
  filename: string,
): boolean {
  assertSafeSoulGrowthFilename(filename);
  const exactEntry = findExactDirEntrySync(
    pinnedTenant.canonicalPath,
    filename,
  );
  if (!exactEntry) return false;
  if (exactEntry.isSymbolicLink() || !exactEntry.isFile()) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  let stat: BigIntStats;
  try {
    stat = lstatSync(path.join(pinnedTenant.canonicalPath, filename), {
      bigint: true,
    });
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    rethrowConfinementError(error, UNSAFE_FILE_MSG);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) {
    throw new SoulGrowthSymlinkError(UNSAFE_FILE_MSG);
  }
  return true;
}

export function statRegularFileSignatureSync(
  pinnedTenant: PinnedParentDir,
  filename: string,
): string {
  assertSafeSoulGrowthFilename(filename);
  try {
    const info = lstatSync(path.join(pinnedTenant.canonicalPath, filename), {
      bigint: true,
    });
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
      return "non-regular";
    }
    return formatBigIntStatSignature(info);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return "missing";
    throw error;
  }
}
