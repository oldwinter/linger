import type { BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  codeOfErrno,
  dirId,
  isSafeSingleBasename,
  matchesEntryIdentity,
  openPinnedConfinedDirectory,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-core.js";

export interface EnsureConfinedDirOptions {
  readonly rootDir?: string;
  readonly mode?: number;
  readonly enforceMode?: boolean;
  readonly platform?: NodeJS.Platform;
}

const isSubpathRel = (rel: string): boolean =>
  rel === "" ||
  (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));

async function resolvePinAnchor(
  resolvedTarget: string,
  explicitRoot?: string,
): Promise<{ readonly anchor: string; readonly target: string }> {
  if (explicitRoot !== undefined) {
    return { anchor: path.resolve(explicitRoot), target: resolvedTarget };
  }
  for (const base of [os.tmpdir(), os.homedir()]) {
    const resolvedBase = path.resolve(base);
    const realBase = await fsp.realpath(resolvedBase).catch(() => null);
    if (!realBase) continue;
    const relRaw = path.relative(resolvedBase, resolvedTarget);
    if (isSubpathRel(relRaw)) {
      return {
        anchor: realBase,
        target: relRaw ? path.join(realBase, relRaw) : realBase,
      };
    }
    if (isSubpathRel(path.relative(realBase, resolvedTarget))) {
      return { anchor: realBase, target: resolvedTarget };
    }
  }
  if (process.platform === "darwin") {
    for (const pfx of ["/var", "/tmp", "/etc"]) {
      if (resolvedTarget === pfx || resolvedTarget.startsWith(`${pfx}/`)) {
        const rp = `/private${pfx}`;
        return {
          anchor: rp,
          target: `${rp}${resolvedTarget.slice(pfx.length)}`,
        };
      }
    }
  }
  if (process.platform === "linux" || process.platform === "darwin") {
    return { anchor: path.parse(resolvedTarget).root, target: resolvedTarget };
  }
  const parent = path.dirname(resolvedTarget);
  return {
    anchor: parent === resolvedTarget ? resolvedTarget : parent,
    target: resolvedTarget,
  };
}

async function applyModeIfNeeded(
  dir: PinnedConfinedDirectory,
  st: BigIntStats | null,
  mode: number,
  platform: NodeJS.Platform,
  enforce?: boolean,
): Promise<boolean> {
  if (
    !enforce ||
    platform === "win32" ||
    process.platform === "win32" ||
    !st ||
    Number(st.mode & 0o777n) === mode
  ) {
    return true;
  }
  if (!(await dir.verifyStillConfined())) return false;
  await dir.chmod(mode, platform);
  return true;
}

/** Pins an existing directory hop-by-hop with `O_DIRECTORY | O_NOFOLLOW`. */
export async function pinExistingConfinedDirectory(
  targetDir: string,
  rootDir?: string,
): Promise<PinnedConfinedDirectory | null> {
  const { anchor, target } = await resolvePinAnchor(
    path.resolve(targetDir),
    rootDir,
  );
  return openPinnedConfinedDirectory(anchor, target, { allowSameDir: true });
}

/** Creates (if missing) and pins a non-symlink child directory inside `parentDir`. */
export async function ensureChildDirectory(
  parentDir: PinnedConfinedDirectory,
  name: string,
  options?: Omit<EnsureConfinedDirOptions, "rootDir">,
): Promise<PinnedConfinedDirectory | null> {
  if (!isSafeSingleBasename(name) || !(await parentDir.verifyStillConfined())) {
    return null;
  }
  const mode = options?.mode ?? 0o700;
  const platform = options?.platform ?? process.platform;
  let st = await parentDir.lstatEntry(name);
  if (!st) {
    const mkErr = await fsp.mkdir(parentDir.entryPath(name), { mode }).then(
      () => null,
      (e: unknown) => e,
    );
    if (mkErr && codeOfErrno(mkErr) !== "EEXIST") return null;
    if (!(await parentDir.verifyStillConfined())) return null;
    st = await parentDir.lstatEntry(name);
  }
  const expectedId = dirId(st);
  if (!expectedId || !(await parentDir.verifyStillConfined())) return null;
  const opened = await parentDir.openChildDirectory(name, expectedId);
  if (opened.kind !== "ok") return null;
  const child = opened.dir;
  try {
    const childStat = (await child.verifyStillConfined())
      ? await child.stat()
      : null;
    if (
      childStat &&
      matchesEntryIdentity(childStat, expectedId) &&
      (await applyModeIfNeeded(
        child,
        childStat,
        mode,
        platform,
        options?.enforceMode,
      ))
    ) {
      return child;
    }
  } catch {
    // Closed below.
  }
  await child.close();
  return null;
}

/** Ensures `targetDir` exists without following symlinks and returns a pinned dirfd. */
export async function ensureAndPinConfinedDirectory(
  targetDir: string,
  options?: EnsureConfinedDirOptions,
): Promise<PinnedConfinedDirectory | null> {
  const { anchor, target } = await resolvePinAnchor(
    path.resolve(targetDir),
    options?.rootDir,
  );
  const rel = path.relative(anchor, target);
  if (!isSubpathRel(rel)) return null;
  const segs =
    rel === "" || rel === "." ? [] : rel.split(/[\\/]/u).filter(Boolean);
  if (segs.some((s) => !isSafeSingleBasename(s))) return null;

  let cur = await openPinnedConfinedDirectory(anchor, anchor, {
    allowSameDir: true,
  });
  if (!cur) return null;
  const mode = options?.mode ?? 0o700;
  const platform = options?.platform ?? process.platform;
  if (segs.length === 0) {
    const ok = await applyModeIfNeeded(
      cur,
      await cur.stat(),
      mode,
      platform,
      options?.enforceMode,
    ).catch(() => false);
    if (ok) return cur;
    await cur.close();
    return null;
  }
  for (let i = 0; i < segs.length; i += 1) {
    const next = await ensureChildDirectory(cur, segs[i]!, {
      mode,
      enforceMode: i === segs.length - 1 && Boolean(options?.enforceMode),
      platform,
    });
    await cur.close();
    if (!next) return null;
    cur = next;
  }
  return cur;
}
