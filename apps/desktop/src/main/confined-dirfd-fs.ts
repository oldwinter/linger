import { randomBytes } from "node:crypto";
import { constants as fsConstants, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

interface DirId {
  readonly dev: bigint;
  readonly ino: bigint;
}
interface DirState {
  readonly resolvedBase: string;
  readonly baseId: DirId;
  readonly baseReal: string;
  readonly ancestors: readonly (DirId & { readonly path: string })[];
  readonly expectedDir: string;
  readonly dirIdentity: DirId;
  readonly handle: fsp.FileHandle | undefined;
  readonly host: NodeJS.Platform;
}
export interface RemoveConfinedEntryOptions {
  readonly maxDepth?: number;
  readonly shouldContinue?: () => boolean;
  readonly unlinkTopLevelSymlink?: boolean;
  readonly unlinkNestedSymlinks?: boolean;
}
export interface RemoveConfinedEntryResult {
  readonly removed: boolean;
  readonly freedBytes: number;
  readonly skippedSymlink: boolean;
  readonly aborted: boolean;
}
export type OpenConfinedRegularFileResult =
  | {
      readonly ok: true;
      readonly handle: fsp.FileHandle;
      readonly stat: BigIntStats;
      readonly realPath: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "unconfined"
        | "not_regular_file"
        | "hardlinked"
        | "too_large";
    };

const O_NOF = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
const O_NB = fsConstants.O_NONBLOCK ?? 0;
const DIR_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | O_NOF | O_NB;
const READ_FLAGS = fsConstants.O_RDONLY | O_NOF | O_NB;
const EXCL_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  O_NOF |
  O_NB;
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;
const lstatBi = (p: string) => fsp.lstat(p, { bigint: true }).catch(() => null);
const lstatOrNull = (p: string) =>
  fsp
    .lstat(p, { bigint: true })
    .catch((e: unknown) => (codeOf(e) === "ENOENT" ? null : Promise.reject(e)));

export const isSafeSingleBasename = (name: string): boolean =>
  name.length > 0 && name !== "." && name !== ".." && !/[/\\\0]/u.test(name);

const samePath = (a: string, b: string, plat: NodeJS.Platform) => {
  const na = normalizePlatformPath(a, plat);
  const nbPath = normalizePlatformPath(b, plat);
  return plat === "win32" || plat === "darwin"
    ? na.toLowerCase() === nbPath.toLowerCase()
    : na === nbPath;
};
const dirId = (s: BigIntStats | null): DirId | null => {
  if (!s || s.isSymbolicLink() || !s.isDirectory() || s.dev < 0n) return null;
  const ino = BigInt.asUintN(64, s.ino);
  return ino === 0n ? null : { dev: s.dev, ino };
};
const eqDir = (s: BigIntStats | null, exp: DirId) => {
  const id = dirId(s);
  return Boolean(id && id.dev === exp.dev && id.ino === exp.ino);
};

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const singleReg = (s: BigIntStats) =>
  !s.isSymbolicLink() &&
  s.isFile() &&
  s.nlink === 1n &&
  s.dev >= 0n &&
  BigInt.asUintN(64, s.ino) !== 0n &&
  s.size >= 0n &&
  s.size <= MAX_SAFE;
const safeSize = (s: BigIntStats) =>
  s.isFile() && s.size >= 0n && s.size <= MAX_SAFE ? Number(s.size) : 0;

async function linuxFdMatches(fd: number, expected: string, baseReal: string) {
  const link = await fsp.readlink(`/proc/self/fd/${fd}`).catch(() => null);
  if (!link || link.endsWith(" (deleted)")) return false;
  const norm = normalizePlatformPath(link, "linux");
  return norm === expected && isPathWithinRoot(baseReal, norm, "linux");
}

async function verifyDirPath(
  dirPath: string,
  id: DirId,
  baseReal: string,
  plat: NodeJS.Platform,
) {
  const [st, real] = await Promise.all([
    lstatBi(dirPath),
    fsp.realpath(dirPath).catch(() => null),
  ]);
  return Boolean(
    eqDir(st, id) &&
    real &&
    samePath(real, dirPath, plat) &&
    isPathWithinRoot(baseReal, real, plat),
  );
}

async function openVerifiedDirFd(
  openPath: string,
  expectedPath: string,
  baseReal: string,
  host: NodeJS.Platform,
  expectedId?: DirId,
) {
  let h: fsp.FileHandle | undefined;
  let keep = false;
  try {
    const st =
      host === "win32"
        ? await fsp.lstat(openPath, { bigint: true })
        : await (h = await fsp.open(openPath, DIR_FLAGS)).stat({
            bigint: true,
          });
    const id = dirId(st);
    if (
      !id ||
      (expectedId && (id.dev !== expectedId.dev || id.ino !== expectedId.ino))
    ) {
      return { kind: "rejected" as const };
    }
    const ok =
      host === "linux" && h
        ? await linuxFdMatches(h.fd, expectedPath, baseReal)
        : await verifyDirPath(expectedPath, id, baseReal, host);
    if (!ok) return { kind: "rejected" as const };
    keep = true;
    return { kind: "ok" as const, id, handle: h };
  } catch (e) {
    return {
      kind:
        codeOf(e) === "ENOENT" ? ("missing" as const) : ("rejected" as const),
    };
  } finally {
    if (!keep && h) await h.close().catch(() => undefined);
  }
}

/** Pinned directory handle confined inside a verified root directory. */
export class PinnedConfinedDirectory {
  readonly #s: DirState;
  #closed = false;
  readonly baseReal: string;
  readonly expectedDir: string;
  constructor(s: DirState) {
    this.#s = s;
    this.baseReal = s.baseReal;
    this.expectedDir = s.expectedDir;
  }
  get fd() {
    return this.#closed ? undefined : this.#s.handle?.fd;
  }
  #base() {
    const s = this.#s;
    return s.host === "linux" && s.handle
      ? `/proc/self/fd/${s.handle.fd}`
      : s.expectedDir;
  }
  entryPath(name: string): string {
    if (!isSafeSingleBasename(name)) throw new Error(`Unsafe entry: ${name}`);
    return `${this.#base()}${this.#s.host === "linux" && this.#s.handle ? "/" : path.sep}${name}`;
  }
  async verifyStillConfined(): Promise<boolean> {
    if (this.#closed) return false;
    const s = this.#s;
    try {
      if (s.handle) {
        if (!eqDir(await s.handle.stat({ bigint: true }), s.dirIdentity))
          return false;
        if (s.host === "linux")
          return linuxFdMatches(s.handle.fd, s.expectedDir, s.baseReal);
      }
      if (!eqDir(await lstatBi(s.resolvedBase), s.baseId)) return false;
      if (!samePath(await fsp.realpath(s.resolvedBase), s.baseReal, s.host))
        return false;
      for (const anc of s.ancestors) {
        if (!eqDir(await lstatBi(anc.path), anc)) return false;
      }
      return verifyDirPath(s.expectedDir, s.dirIdentity, s.baseReal, s.host);
    } catch {
      return false;
    }
  }
  async readdir(): Promise<string[]> {
    return (await this.verifyStillConfined())
      ? fsp.readdir(this.#base()).catch(() => [])
      : [];
  }
  async lstatEntry(name: string): Promise<BigIntStats | null> {
    return isSafeSingleBasename(name) && (await this.verifyStillConfined())
      ? lstatBi(this.entryPath(name))
      : null;
  }
  async openChildDirectory(name: string) {
    const s = this.#s;
    if (!isSafeSingleBasename(name) || !(await this.verifyStillConfined()))
      return { kind: "rejected" as const };
    const exp = normalizePlatformPath(path.join(s.expectedDir, name), s.host);
    if (
      !isPathWithinRoot(s.baseReal, exp, s.host) ||
      samePath(exp, s.expectedDir, s.host)
    ) {
      return { kind: "rejected" as const };
    }
    const res = await openVerifiedDirFd(
      this.entryPath(name),
      exp,
      s.baseReal,
      s.host,
    );
    if (res.kind !== "ok") return res;
    const ancestors = [
      ...s.ancestors,
      { path: s.expectedDir, ...s.dirIdentity },
    ];
    return {
      kind: "ok" as const,
      dir: new PinnedConfinedDirectory({
        ...s,
        ancestors,
        expectedDir: exp,
        dirIdentity: res.id,
        handle: res.handle,
      }),
    };
  }
  async chmod(mode: number, platform = this.#s.host): Promise<void> {
    if (platform === "win32" || this.#s.host === "win32") return;
    if (!this.#s.handle || !(await this.verifyStillConfined()))
      throw new Error("Directory failed confinement");
    await this.#s.handle.chmod(mode);
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#s.handle?.close().catch(() => undefined);
  }
}

/** Pins `targetDir` inside `baseDir` via hop-by-hop `O_DIRECTORY | O_NOFOLLOW`. */
export async function openPinnedConfinedDirectory(
  baseDir: string,
  targetDir: string,
  options?: { readonly allowSameDir?: boolean },
): Promise<PinnedConfinedDirectory | null> {
  const host = process.platform;
  const resolvedBase = path.resolve(baseDir);
  const rel = path.relative(resolvedBase, path.resolve(targetDir));
  const same = rel === "" || rel === ".";
  const out =
    rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  if ((same && !options?.allowSameDir) || (!same && out)) return null;
  const segs = same ? [] : rel.split(/[\\/]/u).filter(Boolean);
  if (segs.some((s) => !isSafeSingleBasename(s))) return null;

  const [bStat, rawReal] = await Promise.all([
    lstatBi(resolvedBase),
    fsp.realpath(resolvedBase).catch(() => null),
  ]);
  const baseId = dirId(bStat);
  if (!baseId || !rawReal) return null;
  const baseReal = normalizePlatformPath(rawReal, host);
  const root = await openVerifiedDirFd(
    resolvedBase,
    baseReal,
    baseReal,
    host,
    baseId,
  );
  if (root.kind !== "ok") return null;

  let cur = new PinnedConfinedDirectory({
    resolvedBase,
    baseId,
    baseReal,
    ancestors: [],
    expectedDir: baseReal,
    dirIdentity: baseId,
    handle: root.handle,
    host,
  });
  for (const seg of segs) {
    const next = await cur.openChildDirectory(seg);
    await cur.close();
    if (next.kind !== "ok") return null;
    cur = next.dir;
  }
  return cur;
}

const rmRes = (
  removed: boolean,
  freedBytes = 0,
  skippedSymlink = false,
  aborted = false,
): RemoveConfinedEntryResult => ({
  removed,
  freedBytes,
  skippedSymlink,
  aborted,
});

/** Recursively removes `entryName` inside `parentDir` without following symlinks. */
export async function removeConfinedEntryRecursive(
  parentDir: PinnedConfinedDirectory,
  entryName: string,
  options: RemoveConfinedEntryOptions = {},
  depth = 0,
): Promise<RemoveConfinedEntryResult> {
  const cont = options.shouldContinue;
  const ok = async () =>
    (!cont || cont()) && (await parentDir.verifyStillConfined());
  if (depth > (options.maxDepth ?? 32) || !isSafeSingleBasename(entryName))
    return rmRes(false);
  if (!(await ok())) return rmRes(false, 0, false, true);

  const target = parentDir.entryPath(entryName);
  const info = await lstatOrNull(target);
  if (!info) return rmRes(false);

  if (info.isSymbolicLink() || !info.isDirectory()) {
    const allow =
      depth === 0
        ? options.unlinkTopLevelSymlink
        : options.unlinkNestedSymlinks;
    if (info.isSymbolicLink() && !allow) return rmRes(false, 0, true);
    if (!(await ok())) return rmRes(false, 0, false, true);
    try {
      await fsp.unlink(target);
      return rmRes(true, info.isSymbolicLink() ? 0 : safeSize(info));
    } catch (e) {
      if (codeOf(e) === "ENOENT") return rmRes(false);
      if (codeOf(e) === "EISDIR") return rmRes(false, 0, false, true);
      throw e;
    }
  }

  const opened = await parentDir.openChildDirectory(entryName);
  if (opened.kind !== "ok") return rmRes(false, 0, opened.kind === "rejected");
  let freed = 0;
  let skipped = false;
  let aborted = false;
  try {
    for (const child of await opened.dir.readdir()) {
      if (cont && !cont()) {
        aborted = true;
        break;
      }
      const r = await removeConfinedEntryRecursive(
        opened.dir,
        child,
        options,
        depth + 1,
      );
      freed += r.freedBytes;
      skipped ||= r.skippedSymlink;
      aborted = r.aborted;
      if (aborted) break;
    }
  } finally {
    await opened.dir.close();
  }
  if (skipped || aborted) return rmRes(false, freed, skipped, aborted);
  if (!(await ok())) return rmRes(false, freed, false, true);
  try {
    await fsp.rmdir(target);
    return rmRes(true, freed);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return rmRes(false, freed);
    if (codeOf(e) === "ENOTDIR" || codeOf(e) === "ELOOP")
      return rmRes(false, freed, true);
    throw e;
  }
}

/** Atomically writes a private regular file inside pinned `dir` via fd-based chmod/sync. */
export async function writeFileAtomicInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  content: string | Buffer,
  options?: { readonly mode?: number; readonly platform?: NodeJS.Platform },
): Promise<void> {
  if (!isSafeSingleBasename(filename))
    throw new Error(`Unsafe filename: ${filename}`);
  const host = process.platform;
  const plat = options?.platform ?? host;
  const mode = options?.mode ?? 0o600;
  if (!(await dir.verifyStillConfined())) {
    throw new Error("Directory failed confinement before write");
  }
  const tag = randomBytes(8).toString("hex");
  const tmpPath = dir.entryPath(`.${filename}.${process.pid}.${tag}.tmp`);
  const targetPath = dir.entryPath(filename);
  let h: fsp.FileHandle | undefined;
  let created = false;
  let renamed = false;
  try {
    h = await fsp.open(tmpPath, EXCL_FLAGS, mode);
    created = true;
    if (!singleReg(await h.stat({ bigint: true }))) {
      throw new Error("Temp file is not a regular file");
    }
    await h.writeFile(
      content,
      typeof content === "string" ? "utf8" : undefined,
    );
    if (plat !== "win32" && host !== "win32") await h.chmod(mode);
    await h.sync();
    await h.close();
    h = undefined;
    const cur = await lstatOrNull(targetPath);
    if (cur && !singleReg(cur)) {
      throw new Error("Target file is not a single-link regular file");
    }
    if (!(await dir.verifyStillConfined())) {
      throw new Error("Directory failed confinement before rename");
    }
    await fsp.rename(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (h) await h.close().catch(() => undefined);
    if (created && !renamed) await fsp.unlink(tmpPath).catch(() => undefined);
  }
}

/** Opens a single-link regular file inside an already-pinned `dir`. */
export async function openRegularFileInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  maxBytes?: number,
): Promise<OpenConfinedRegularFileResult> {
  if (!isSafeSingleBasename(filename) || !(await dir.verifyStillConfined())) {
    return { ok: false, reason: "unconfined" };
  }
  const host = process.platform;
  const expected = normalizePlatformPath(
    path.join(dir.expectedDir, filename),
    host,
  );
  let h: fsp.FileHandle | undefined;
  let keep = false;
  try {
    h = await fsp.open(dir.entryPath(filename), READ_FLAGS);
    const stat = await h.stat({ bigint: true });
    if (!stat.isFile()) return { ok: false, reason: "not_regular_file" };
    if (stat.nlink !== 1n) return { ok: false, reason: "hardlinked" };
    if (!singleReg(stat)) return { ok: false, reason: "unconfined" };
    if (maxBytes !== undefined && stat.size > BigInt(maxBytes))
      return { ok: false, reason: "too_large" };
    const ok =
      host === "linux"
        ? await linuxFdMatches(h.fd, expected, dir.baseReal)
        : await dir.verifyStillConfined();
    if (!ok) return { ok: false, reason: "unconfined" };
    keep = true;
    return { ok: true, handle: h, stat, realPath: expected };
  } catch (e) {
    const c = codeOf(e);
    const r =
      c === "ENOENT"
        ? "not_found"
        : c === "EISDIR"
          ? "not_regular_file"
          : "unconfined";
    return { ok: false, reason: r };
  } finally {
    if (!keep && h) await h.close().catch(() => undefined);
  }
}
