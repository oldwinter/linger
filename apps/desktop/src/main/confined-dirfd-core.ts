import { constants as fsConstants, type BigIntStats } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
} from "./local-models-storage.js";

export interface EntryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface DirState {
  readonly resolvedBase: string;
  readonly baseId: EntryIdentity;
  readonly baseReal: string;
  readonly ancestors: readonly (EntryIdentity & { readonly path: string })[];
  readonly expectedDir: string;
  readonly dirIdentity: EntryIdentity;
  readonly handle: fsp.FileHandle | undefined;
  readonly host: NodeJS.Platform;
}

export type OpenChildDirectoryResult =
  | { readonly kind: "ok"; readonly dir: PinnedConfinedDirectory }
  | { readonly kind: "missing" | "rejected" | "identity_mismatch" };

const O_NOF = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
const O_NB = fsConstants.O_NONBLOCK ?? 0;
export const DIR_OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | O_NOF | O_NB;
export const READ_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | O_NOF | O_NB;
export const EXCL_CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  O_NOF |
  O_NB;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export const codeOfErrno = (e: unknown) =>
  (e as NodeJS.ErrnoException | undefined)?.code;
export const lstatBigInt = (p: string) =>
  fsp.lstat(p, { bigint: true }).catch(() => null);
export const lstatBigIntOrNull = (p: string) =>
  fsp
    .lstat(p, { bigint: true })
    .catch((e: unknown) =>
      codeOfErrno(e) === "ENOENT" ? null : Promise.reject(e),
    );
export const isSafeSingleBasename = (name: string): boolean =>
  name.length > 0 && name !== "." && name !== ".." && !/[/\\\0]/u.test(name);
export const readEntryIdentity = (
  s: BigIntStats | null,
): EntryIdentity | null => {
  if (!s || s.dev < 0n) return null;
  const ino = BigInt.asUintN(64, s.ino);
  return ino === 0n ? null : { dev: s.dev, ino };
};
export const matchesEntryIdentity = (
  s: BigIntStats | null,
  exp: EntryIdentity,
): boolean => {
  const id = readEntryIdentity(s);
  const expIno = BigInt.asUintN(64, exp.ino);
  return Boolean(
    id &&
    exp.dev >= 0n &&
    expIno !== 0n &&
    id.dev === exp.dev &&
    id.ino === expIno,
  );
};
export const isSingleLinkRegularFile = (s: BigIntStats): boolean =>
  !s.isSymbolicLink() &&
  s.isFile() &&
  s.nlink === 1n &&
  readEntryIdentity(s) !== null &&
  s.size >= 0n &&
  s.size <= MAX_SAFE_BIGINT;
export const safeRegularFileSize = (s: BigIntStats): number =>
  s.isFile() && s.size >= 0n && s.size <= MAX_SAFE_BIGINT ? Number(s.size) : 0;
const samePath = (a: string, b: string, plat: NodeJS.Platform) => {
  const na = normalizePlatformPath(a, plat);
  const nb = normalizePlatformPath(b, plat);
  return plat === "win32" || plat === "darwin"
    ? na.toLowerCase() === nb.toLowerCase()
    : na === nb;
};
export const dirId = (s: BigIntStats | null): EntryIdentity | null =>
  s && !s.isSymbolicLink() && s.isDirectory() ? readEntryIdentity(s) : null;
const eqDir = (s: BigIntStats | null, exp: EntryIdentity) =>
  Boolean(dirId(s) && matchesEntryIdentity(s, exp));

export async function linuxFdMatches(
  fd: number,
  expected: string,
  baseReal: string,
): Promise<boolean> {
  const link = await fsp.readlink(`/proc/self/fd/${fd}`).catch(() => null);
  if (!link || link.endsWith(" (deleted)")) return false;
  const norm = normalizePlatformPath(link, "linux");
  return norm === expected && isPathWithinRoot(baseReal, norm, "linux");
}

async function verifyNonLinuxDirPath(
  dirPath: string,
  id: EntryIdentity,
  baseReal: string,
  plat: NodeJS.Platform,
): Promise<boolean> {
  const [st, real] = await Promise.all([
    lstatBigInt(dirPath),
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
  expectedId?: EntryIdentity,
) {
  let h: fsp.FileHandle | undefined;
  let keep = false;
  try {
    const st =
      host === "win32"
        ? await fsp.lstat(openPath, { bigint: true })
        : await (h = await fsp.open(openPath, DIR_OPEN_FLAGS)).stat({
            bigint: true,
          });
    const id = dirId(st);
    if (!id) return { kind: "rejected" as const };
    if (expectedId && !matchesEntryIdentity(st, expectedId)) {
      return { kind: "identity_mismatch" as const };
    }
    const ok =
      host === "linux" && h
        ? await linuxFdMatches(h.fd, expectedPath, baseReal)
        : await verifyNonLinuxDirPath(expectedPath, id, baseReal, host);
    if (!ok) return { kind: "rejected" as const };
    keep = true;
    return { kind: "ok" as const, id, handle: h };
  } catch (e) {
    return {
      kind:
        codeOfErrno(e) === "ENOENT"
          ? ("missing" as const)
          : ("rejected" as const),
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

  get fd(): number | undefined {
    return this.#closed ? undefined : this.#s.handle?.fd;
  }

  #base(): string {
    const s = this.#s;
    return s.host === "linux" && s.handle
      ? `/proc/self/fd/${s.handle.fd}`
      : s.expectedDir;
  }

  entryPath(name: string): string {
    if (!isSafeSingleBasename(name)) throw new Error(`Unsafe entry: ${name}`);
    const sep = this.#s.host === "linux" && this.#s.handle ? "/" : path.sep;
    return `${this.#base()}${sep}${name}`;
  }

  async stat(): Promise<BigIntStats | null> {
    if (this.#closed) return null;
    if (this.#s.handle) {
      return this.#s.handle.stat({ bigint: true }).catch(() => null);
    }
    return lstatBigInt(this.#s.expectedDir);
  }

  async verifyStillConfined(): Promise<boolean> {
    if (this.#closed) return false;
    const s = this.#s;
    try {
      if (s.handle) {
        if (!eqDir(await s.handle.stat({ bigint: true }), s.dirIdentity)) {
          return false;
        }
        if (s.host === "linux") {
          return linuxFdMatches(s.handle.fd, s.expectedDir, s.baseReal);
        }
      }
      if (!eqDir(await lstatBigInt(s.resolvedBase), s.baseId)) return false;
      if (!samePath(await fsp.realpath(s.resolvedBase), s.baseReal, s.host)) {
        return false;
      }
      for (const anc of s.ancestors) {
        if (!eqDir(await lstatBigInt(anc.path), anc)) return false;
      }
      return verifyNonLinuxDirPath(
        s.expectedDir,
        s.dirIdentity,
        s.baseReal,
        s.host,
      );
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
      ? lstatBigInt(this.entryPath(name))
      : null;
  }

  async openChildDirectory(
    name: string,
    expectedIdentity?: EntryIdentity,
  ): Promise<OpenChildDirectoryResult> {
    const s = this.#s;
    if (!isSafeSingleBasename(name) || !(await this.verifyStillConfined())) {
      return { kind: "rejected" };
    }
    const exp = normalizePlatformPath(path.join(s.expectedDir, name), s.host);
    if (
      !isPathWithinRoot(s.baseReal, exp, s.host) ||
      samePath(exp, s.expectedDir, s.host)
    ) {
      return { kind: "rejected" };
    }
    const res = await openVerifiedDirFd(
      this.entryPath(name),
      exp,
      s.baseReal,
      s.host,
      expectedIdentity,
    );
    if (res.kind !== "ok") return res;
    const ancestors = [
      ...s.ancestors,
      { path: s.expectedDir, ...s.dirIdentity },
    ];
    return {
      kind: "ok",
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
    if (!this.#s.handle || !(await this.verifyStillConfined())) {
      throw new Error("Directory failed confinement");
    }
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
    lstatBigInt(resolvedBase),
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
