import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  assertNoSymlinkAncestors,
  assertSafeSingleSegment,
  ensureConfinedParentDir,
  hasAsciiControlChars,
  hasTraversalSegment,
  isSafeSingleSegment,
  openPinnedDirFd,
  removeConfinedDirTreeInDirFd,
  renameConfinedEntryInDirFd,
  writeConfinedFileInDirFd,
  type EntryIdentity,
  type PinnedDirFd,
  type PinnedParentDir,
} from "./confined-file-io.js";

const STALE_PARTIAL_AGE_MS = 10 * 60_000;

export interface ParsedModelPackageName {
  readonly scope?: string;
  readonly pkg: string;
}

export function parseModelPackageName(name: string): ParsedModelPackageName {
  if (
    typeof name !== "string" ||
    !name ||
    hasAsciiControlChars(name) ||
    hasTraversalSegment(name) ||
    path.isAbsolute(name) ||
    name.includes("\\")
  ) {
    throw new Error(`Unsafe model package name: ${name}`);
  }
  const parts = name.split("/");
  if (parts.length === 1) {
    const pkg = parts[0]!;
    if (pkg.startsWith("@") || !isSafeSingleSegment(pkg)) {
      throw new Error(`Unsafe model package name: ${name}`);
    }
    return { pkg };
  }
  if (parts.length === 2) {
    const [scope, pkg] = parts as [string, string];
    if (
      !scope.startsWith("@") ||
      scope.length < 2 ||
      !isSafeSingleSegment(scope) ||
      !isSafeSingleSegment(pkg)
    ) {
      throw new Error(`Unsafe model package name: ${name}`);
    }
    return { scope, pkg };
  }
  throw new Error(`Unsafe model package name: ${name}`);
}

export async function assertModelPackageTargetChainSymlinkFree(
  home: string,
  root: string,
  parsed: ParsedModelPackageName,
): Promise<void> {
  if (!home || !home.trim() || hasAsciiControlChars(home)) {
    throw new Error("Invalid model packages home directory");
  }
  const targetParent = parsed.scope ? path.join(root, parsed.scope) : root;
  await assertNoSymlinkAncestors(targetParent, "Model packages");
  await assertNoSymlinkAncestors(
    path.join(targetParent, parsed.pkg),
    "Model package",
  );
}

async function openPackageParentDirFd(
  home: string,
  scope: string | undefined,
): Promise<{
  readonly pinnedRoot: PinnedParentDir;
  readonly parentFd: PinnedDirFd;
}> {
  const pinnedHome = await ensureConfinedParentDir(
    home,
    "Model packages home",
    0o700,
  );
  const homeFd = await openPinnedDirFd(pinnedHome, "Model packages home");
  let modelsFd: PinnedDirFd | undefined;
  let rootFd: PinnedDirFd | undefined;
  let keepRoot = false;
  try {
    modelsFd = await homeFd.ensureChildDirFd(
      "models",
      "Model packages directory",
      0o700,
    );
    rootFd = await modelsFd.ensureChildDirFd(
      "node_modules",
      "Model packages root",
      0o700,
    );
    const pinnedRoot = rootFd.pinned;
    if (!scope) {
      keepRoot = true;
      return { pinnedRoot, parentFd: rootFd };
    }
    const parentFd = await rootFd.ensureChildDirFd(
      scope,
      "Model packages scope",
      0o700,
    );
    return { pinnedRoot, parentFd };
  } finally {
    if (!keepRoot) await rootFd?.close();
    await modelsFd?.close();
    await homeFd.close();
  }
}

async function writeExtractedFileInStaging(
  stagingFd: PinnedDirFd,
  relativeFile: string,
  body: Buffer,
): Promise<void> {
  const parts = relativeFile.split("/");
  if (parts.length === 0) {
    throw new Error(`Unsafe path in model package: ${relativeFile}`);
  }
  for (const seg of parts) {
    assertSafeSingleSegment(seg, "Model package entry");
  }
  const leafName = parts[parts.length - 1]!;
  const dirParts = parts.slice(0, -1);
  if (dirParts.length === 0) {
    await writeConfinedFileInDirFd(stagingFd, leafName, body, {
      label: "Model package file",
      fileMode: 0o644,
    });
    return;
  }
  let current: PinnedDirFd | undefined;
  try {
    for (const segment of dirParts) {
      const next = await (current ?? stagingFd).ensureChildDirFd(
        segment,
        "Model package subdirectory",
        0o700,
      );
      await current?.close();
      current = next;
    }
    await writeConfinedFileInDirFd(current!, leafName, body, {
      label: "Model package file",
      fileMode: 0o644,
    });
  } finally {
    await current?.close();
  }
}

async function pruneStalePartialsInDirFd(
  parentFd: PinnedDirFd,
  pkg: string,
): Promise<void> {
  for (const entry of await parentFd.readdirNames("Model packages")) {
    if (!isSafeSingleSegment(entry) || !entry.startsWith(`${pkg}.partial-`)) {
      continue;
    }
    const partialStat = await parentFd.lstatEntry(
      entry,
      "Model package partial",
    );
    if (
      !partialStat ||
      partialStat.isSymbolicLink() ||
      !partialStat.isDirectory()
    ) {
      continue;
    }
    if (Date.now() - Number(partialStat.mtimeMs) > STALE_PARTIAL_AGE_MS) {
      await removeConfinedDirTreeInDirFd(
        parentFd,
        entry,
        "Stale model package partial",
        { expectedIdentity: { dev: partialStat.dev, ino: partialStat.ino } },
      );
    }
  }
}

/**
 * Stages unpacked model-package files and the integrity marker strictly inside
 * a pinned parent dirfd (`mirrorHome -> models -> node_modules -> [@scope]`),
 * removes any stale partials or prior package directory via dirfd-anchored
 * removal, and atomically swaps staging into place via `/proc/self/fd`.
 */
export async function stageAndCommitModelPackage(params: {
  readonly home: string;
  readonly name: string;
  readonly parsed: ParsedModelPackageName;
  readonly entries: readonly [string, Buffer][];
  readonly markerFilename: string;
  readonly markerJson: string;
  readonly expectedIntegrity: string;
  readonly readInstalledIntegrity: (
    directory: string,
    confinedRoot: PinnedParentDir,
  ) => string | undefined;
}): Promise<void> {
  const { pinnedRoot, parentFd } = await openPackageParentDirFd(
    params.home,
    params.parsed.scope,
  );
  const stagingName = `${params.parsed.pkg}.partial-${randomUUID()}`;
  let stagingIdentity: EntryIdentity | undefined;
  try {
    await pruneStalePartialsInDirFd(parentFd, params.parsed.pkg);
    const stagingFd = await parentFd.ensureChildDirFd(
      stagingName,
      "Model package staging",
      0o700,
    );
    stagingIdentity = { dev: stagingFd.pinned.dev, ino: stagingFd.pinned.ino };
    try {
      for (const [file, body] of params.entries) {
        await writeExtractedFileInStaging(stagingFd, file, body);
      }
      await writeConfinedFileInDirFd(
        stagingFd,
        params.markerFilename,
        params.markerJson,
        { label: "Model package marker", fileMode: 0o600 },
      );
    } finally {
      await stagingFd.close();
    }

    const existingStat = await parentFd.lstatEntry(
      params.parsed.pkg,
      "Model package",
    );
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        throw new Error("Model package target must be a real directory");
      }
      await removeConfinedDirTreeInDirFd(
        parentFd,
        params.parsed.pkg,
        "Model package",
        { expectedIdentity: { dev: existingStat.dev, ino: existingStat.ino } },
      );
    }
    const renamed = await renameConfinedEntryInDirFd(
      parentFd,
      stagingName,
      params.parsed.pkg,
      {
        label: "Model package",
        expectedKind: "directory",
        expectedIdentity: stagingIdentity,
        disallowOverwrite: true,
      },
    );
    if (!renamed) {
      throw new Error("Model package staging rename failed confinement check");
    }
  } catch (error) {
    if (stagingIdentity) {
      await removeConfinedDirTreeInDirFd(
        parentFd,
        stagingName,
        "Model package staging",
        { expectedIdentity: stagingIdentity },
      ).catch(() => undefined);
    }
    const directory = path.join(pinnedRoot.canonicalPath, params.name);
    if (
      params.readInstalledIntegrity(directory, pinnedRoot) ===
      params.expectedIntegrity
    ) {
      return;
    }
    throw error;
  } finally {
    await parentFd.close();
  }
}
