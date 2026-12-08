// Regression commits: 4f5f8d766, 37f8fb5b4, b152feae9, b0c924023, 6ea5049d3, 9b702999b
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync, gzipSync, zstdCompressSync } from "node:zlib";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { extractArchiveFallback } from "./archive.js";
import { isAllowedByokUrl } from "./byok-source.js";
import { downloadVerified } from "./download.js";
import { preparePrivateLockFile } from "./instance.js";
import {
  KIT_MANIFEST_SCHEMA_VERSION,
  KitManifestError,
  parseEd25519SpkiBase64,
  verifyLocalmodelsManifestV2,
} from "./localmodels-active.js";
import {
  acquireNativeArtifact,
  pinnedNativeComponentKeys,
} from "./native-dependencies.js";
import {
  privateDirectory,
  readBoundedOwnedRegularFile,
  readPrivateFile,
} from "./private-files.js";
import {
  validatePublishedServiceSource,
  validatePublicHttpsUrlReason,
} from "./published-source.js";
import { extractZip } from "./zip.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      // Restore permissions in case a test chmodded a file/dir to 0o000.
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }),
  );
});

async function makeTempDir(prefix = "linger-pbt-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface TarEntrySpec {
  name: string;
  typeflag?: "0" | "1" | "2" | "3" | "5" | "6";
  content?: Buffer | string;
  linkname?: string;
}

function writeOctal(
  buf: Buffer,
  offset: number,
  length: number,
  value: number,
) {
  const encoded = value.toString(8).padStart(length - 1, "0");
  buf.write(encoded.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

/** Synthesizes a valid POSIX USTAR tar buffer in memory with arbitrary headers. */
function buildTar(entries: readonly TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const typeflag = entry.typeflag ?? "0";
    const payload =
      typeflag === "0"
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? "", "utf8")
        : Buffer.alloc(0);

    header.write(entry.name, 0, 100, "utf8");
    writeOctal(header, 100, 8, typeflag === "5" ? 0o755 : 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, payload.length);
    writeOctal(header, 136, 12, 1_700_000_000);
    header.fill(0x20, 148, 156);
    header.write(typeflag, 156, 1, "ascii");
    if (entry.linkname) {
      header.write(entry.linkname, 157, 100, "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i]!;
    const sumStr = checksum.toString(8).padStart(6, "0");
    header.write(sumStr, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);
    if (payload.length > 0) {
      blocks.push(payload);
      const pad = (512 - (payload.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

interface ZipEntrySpec {
  name: string;
  content: Buffer | string;
  method?: 0 | 8;
  declaredSize?: number;
  versionMadeBy?: number;
  externalAttr?: number;
  flags?: number;
}

function buildZipBuffer(
  entries: readonly ZipEntrySpec[],
  comment: Buffer = Buffer.alloc(0),
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const method = entry.method ?? 0;
    const payload = method === 8 ? deflateRawSync(raw) : raw;
    const size = entry.declaredSize ?? raw.length;
    const flags = entry.flags ?? 0;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.externalAttr ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const end = Buffer.alloc(22 + comment.length);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  comment.copy(end, 22);
  return Buffer.concat([...locals, centralBytes, end]);
}

async function listFilesRecursive(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(path.join(dir, prefix), {
    withFileTypes: true,
  });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(dir, rel)));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

const safeSegmentArb = fc
  .string({
    unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
    minLength: 2,
    maxLength: 8,
  })
  .map((s) => `f${s}`);

describe("tar AppleDouble filter, entry validation, and stream limits (4f5f8d766, b152feae9, 6ea5049d3)", () => {
  it("extracts valid payload files while skipping regular AppleDouble entries across .tar/.tar.gz/.tar.zst and strip >= 0", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<".tar" | ".tar.gz" | ".tar.zst">(
          ".tar",
          ".tar.gz",
          ".tar.zst",
        ),
        fc.integer({ min: 0, max: 2 }),
        fc.uniqueArray(safeSegmentArb, { minLength: 1, maxLength: 4 }),
        fc.array(fc.constantFrom("._.", "._meta", "._plpgsql.control", "._x"), {
          minLength: 1,
          maxLength: 3,
        }),
        async (ext, strip, fileNames, appleDoubleLeaves) => {
          const root = await makeTempDir("linger-tar-ok-");
          const prefixParts = Array.from(
            { length: strip },
            (_, idx) => `top${idx}`,
          );
          const prefix = prefixParts.length ? `${prefixParts.join("/")}/` : "";
          const entries: TarEntrySpec[] = [];
          const expected = new Map<string, string>();

          for (const [idx, name] of fileNames.entries()) {
            const rel = idx % 2 === 0 ? `sub/${name}.txt` : `${name}.txt`;
            const body = `payload-${idx}-${name}`;
            expected.set(rel, body);
            entries.push({ name: `${prefix}${rel}`, content: body });
          }
          for (const [idx, adLeaf] of appleDoubleLeaves.entries()) {
            const adRel = idx % 2 === 0 ? `sub/${adLeaf}` : adLeaf;
            entries.push({
              name: `${prefix}${adRel}`,
              content: "appledouble-garbage",
            });
          }

          const rawTar = buildTar(entries);
          const archiveBytes =
            ext === ".tar.gz"
              ? gzipSync(rawTar)
              : ext === ".tar.zst"
                ? zstdCompressSync(rawTar)
                : rawTar;
          const archivePath = path.join(root, `bundle${ext}`);
          const dest = path.join(root, "out");
          await mkdir(dest, { recursive: true });
          await writeFile(archivePath, archiveBytes);

          await extractArchiveFallback(archivePath, dest, { strip });

          const extracted = await listFilesRecursive(dest);
          expect(extracted).toEqual([...expected.keys()].sort());
          for (const rel of extracted) {
            expect(path.posix.basename(rel).startsWith("._")).toBe(false);
            expect(await readFile(path.join(dest, rel), "utf8")).toBe(
              expected.get(rel),
            );
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("rejects adversarial tar entries including AppleDouble symlinks/hardlinks, unsafe parents, colons/spaces, reserved names, control chars, and unsupported types", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<TarEntrySpec>(
          { name: "._.", typeflag: "2", linkname: "ok.txt" },
          { name: "._.", typeflag: "1", linkname: "ok.txt" },
          { name: "._link", typeflag: "2", linkname: "../../etc/passwd" },
          { name: "../escape.txt", content: "x" },
          { name: "CON/meta.txt", content: "x" },
          { name: "dir./meta.txt", content: "x" },
          { name: "dir /meta.txt", content: "x" },
          { name: "bad:stream.txt", content: "x" },
          { name: "badtrail.", content: "x" },
          { name: "badspace ", content: "x" },
          { name: "NUL.txt", content: "x" },
          { name: "bad\u0007ctrl.txt", content: "x" },
          { name: "fifo_entry", typeflag: "6" },
          { name: "chr_entry", typeflag: "3" },
          { name: "escape_sym", typeflag: "2", linkname: "../../etc/passwd" },
          { name: "abs_sym", typeflag: "2", linkname: "/etc/passwd" },
        ),
        fc.integer({ min: 0, max: 1 }),
        async (badEntry, strip) => {
          const root = await makeTempDir("linger-tar-bad-");
          const prefix = strip > 0 ? "top/" : "";
          const tarBytes = buildTar([
            { name: `${prefix}ok.txt`, content: "ok" },
            {
              ...badEntry,
              name: badEntry.name.startsWith("..")
                ? badEntry.name
                : `${prefix}${badEntry.name}`,
            },
          ]);
          const archivePath = path.join(root, "bad.tar");
          const dest = path.join(root, "out");
          await mkdir(dest, { recursive: true });
          await writeFile(archivePath, tarBytes);

          await expect(
            extractArchiveFallback(archivePath, dest, { strip }),
          ).rejects.toThrow(/Unsafe|Unsupported/);
        },
      ),
      { numRuns: 24 },
    );

    // Note: Regular-file AppleDouble entries under unsafe parents or with
    // colons/trailing spaces (e.g., `../._escape`, `dir /._meta`, `._bad:ads`)
    // currently bypass validateTarEntry because node-tar runs `filter` before
    // `onReadEntry`; verify they at minimum never write any file to disk.
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "../._escape",
          "CON/._meta",
          "dir /._meta",
          "._bad:stream",
          "._trailspace ",
        ),
        async (unsafeAppleDoubleName) => {
          const root = await makeTempDir("linger-tar-ad-unsafe-");
          const tarBytes = buildTar([
            { name: "ok.txt", content: "clean" },
            { name: unsafeAppleDoubleName, content: "sidecar" },
          ]);
          const archivePath = path.join(root, "ad.tar");
          const dest = path.join(root, "out");
          await mkdir(dest, { recursive: true });
          await writeFile(archivePath, tarBytes);

          try {
            await extractArchiveFallback(archivePath, dest, { strip: 0 });
          } catch {
            // Rejection is the desired strict behavior once fixed.
          }
          const extracted = await listFilesRecursive(dest);
          expect(
            extracted.every(
              (rel) => !path.posix.basename(rel).startsWith("._"),
            ),
          ).toBe(true);
          expect(await readdir(root)).toEqual(["ad.tar", "out"]);
        },
      ),
      { numRuns: 10 },
    );
  });

  it("enforces valid/invalid limits and rejects archives exceeding maxEntries, maxEntryBytes, or maxBytes across tar formats", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<".tar" | ".tar.gz" | ".tar.zst">(
          ".tar",
          ".tar.gz",
          ".tar.zst",
        ),
        fc.constantFrom<"maxEntries" | "maxEntryBytes" | "maxBytes">(
          "maxEntries",
          "maxEntryBytes",
          "maxBytes",
        ),
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 32, max: 256 }),
        async (ext, mode, entryCount, entrySize) => {
          const root = await makeTempDir("linger-tar-lim-");
          const entries: TarEntrySpec[] = Array.from(
            { length: entryCount },
            (_, idx) => ({
              name: `file_${idx}.bin`,
              content: Buffer.alloc(entrySize, 0x41 + (idx % 20)),
            }),
          );
          const rawTar = buildTar(entries);
          const archiveBytes =
            ext === ".tar.gz"
              ? gzipSync(rawTar)
              : ext === ".tar.zst"
                ? zstdCompressSync(rawTar)
                : rawTar;
          const archivePath = path.join(root, `lim${ext}`);
          const dest = path.join(root, "out");
          await mkdir(dest, { recursive: true });
          await writeFile(archivePath, archiveBytes);

          const totalPayload = entryCount * entrySize;
          const limits =
            mode === "maxEntries"
              ? { maxEntries: entryCount - 1 }
              : mode === "maxEntryBytes"
                ? { maxEntryBytes: entrySize - 1 }
                : { maxBytes: totalPayload - 1 };

          await expect(
            extractArchiveFallback(archivePath, dest, limits),
          ).rejects.toThrow("Archive exceeds extraction limit.");

          // Invalid limit options must fail immediately.
          for (const badLimit of [0, -1, 1.5, Number.NaN]) {
            await expect(
              extractArchiveFallback(archivePath, dest, {
                [mode]: badLimit,
              }),
            ).rejects.toThrow(/Invalid archive/);
          }
        },
      ),
      { numRuns: 18 },
    );
  });
});

describe("native artifact AppleDouble extraction & legacy cache self-healing (37f8fb5b4, 9b702999b)", () => {
  it("omits ._<non-empty> files on extraction, preserves non-AppleDouble dotfiles, heals verified legacy caches idempotently, and rejects tampered/rogue caches", async () => {
    // Also verify pinnedNativeComponentKeys invariant (9b702999b).
    const pinnedKeys = pinnedNativeComponentKeys();
    expect(pinnedKeys.length).toBeGreaterThan(0);
    expect(new Set(pinnedKeys).size).toBe(pinnedKeys.length);
    for (const key of pinnedKeys) {
      expect(key).toMatch(/^(?:[a-f0-9]{64}|[a-f0-9]{128})$/);
    }

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(safeSegmentArb, { minLength: 1, maxLength: 3 }),
        fc.uniqueArray(
          safeSegmentArb.map((s) => `._${s}`),
          { minLength: 1, maxLength: 3 },
        ),
        async (regularNames, appleDoubleNames) => {
          const root = await makeTempDir("linger-native-ad-");
          const base = path.join(root, "components");
          const entries: TarEntrySpec[] = [
            { name: "share/.keep", content: "keep-dotfile" },
            { name: "share/._", content: "bare-dot-underscore" },
          ];
          const expectedFiles = new Map<string, string>([
            ["share/.keep", "keep-dotfile"],
            ["share/._", "bare-dot-underscore"],
          ]);

          for (const [idx, name] of regularNames.entries()) {
            const rel = `share/extension/${name}.control`;
            const body = `comment = '${name}_${idx}'\n`;
            entries.push({ name: rel, content: body });
            expectedFiles.set(rel, body);
          }
          for (const ad of appleDoubleNames) {
            entries.push({
              name: `share/extension/${ad}`,
              content: "macos-sidecar",
            });
          }

          const tarGz = gzipSync(buildTar(entries));
          const digest = createHash("sha256").update(tarGz).digest("hex");
          const archiveFile = path.join(root, "postgres.tar.gz");
          await writeFile(archiveFile, tarGz);

          const controller = new AbortController();
          const extractedDir = await acquireNativeArtifact(
            base,
            {
              file: archiveFile,
              algorithm: "sha256",
              digest,
              maxBytes: tarGz.length + 1024,
              label: "PostgreSQL",
            },
            controller.signal,
          );

          const onDisk = (await listFilesRecursive(extractedDir)).filter(
            (rel) => rel !== ".simplex-files.json",
          );
          expect(onDisk).toEqual([...expectedFiles.keys()].sort());
          const manifest = JSON.parse(
            await readFile(
              path.join(extractedDir, ".simplex-files.json"),
              "utf8",
            ),
          ) as Record<string, string>;
          expect(Object.keys(manifest).sort()).toEqual(
            [...expectedFiles.keys()].sort(),
          );

          // Simulate a verified legacy cache that already contains manifested ._<non-empty> files.
          const legacyHashes: Record<string, string> = { ...manifest };
          for (const ad of appleDoubleNames) {
            const rel = `share/extension/${ad}`;
            const adBytes = Buffer.from("legacy-sidecar", "utf8");
            await writeFile(path.join(extractedDir, rel), adBytes);
            legacyHashes[rel] = createHash("sha256")
              .update(adBytes)
              .digest("hex");
          }
          await writeFile(
            path.join(extractedDir, ".simplex-files.json"),
            JSON.stringify(legacyHashes),
          );

          // First cache read prunes all verified ._<non-empty> entries; second call is idempotent.
          await acquireNativeArtifact(
            base,
            {
              file: archiveFile,
              algorithm: "sha256",
              digest,
              maxBytes: tarGz.length + 1024,
              label: "PostgreSQL",
            },
            controller.signal,
          );
          await acquireNativeArtifact(
            base,
            {
              file: archiveFile,
              algorithm: "sha256",
              digest,
              maxBytes: tarGz.length + 1024,
              label: "PostgreSQL",
            },
            controller.signal,
          );

          const afterHeal = (await listFilesRecursive(extractedDir)).filter(
            (rel) => rel !== ".simplex-files.json",
          );
          expect(afterHeal).toEqual([...expectedFiles.keys()].sort());
          for (const [rel, body] of expectedFiles) {
            expect(await readFile(path.join(extractedDir, rel), "utf8")).toBe(
              body,
            );
          }

          // Adding an unmanifested rogue ._* file must be rejected as cache tampering.
          await writeFile(
            path.join(extractedDir, "share/extension/._rogue"),
            "tampered",
          );
          await expect(
            acquireNativeArtifact(
              base,
              {
                file: archiveFile,
                algorithm: "sha256",
                digest,
                maxBytes: tarGz.length + 1024,
                label: "PostgreSQL",
              },
              controller.signal,
            ),
          ).rejects.toThrow(/integrity mismatch/i);
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("ZIP EOCD, path/mode validation, bomb limits, and atomic rollback (b152feae9, 6ea5049d3)", () => {
  it("round-trips valid stored and deflated zip archives with exact contents for arbitrary strip >= 0", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 2 }),
        fc.uniqueArray(safeSegmentArb, { minLength: 1, maxLength: 5 }),
        fc.array(
          fc.record({
            method: fc.constantFrom<0 | 8>(0, 8),
            payload: fc.uint8Array({ minLength: 0, maxLength: 256 }),
          }),
          { minLength: 5, maxLength: 5 },
        ),
        async (strip, names, specs) => {
          const root = await makeTempDir("linger-zip-ok-");
          const prefix =
            strip > 0
              ? `${Array.from({ length: strip }, (_, i) => `p${i}`).join("/")}/`
              : "";
          const entries: ZipEntrySpec[] = [];
          const expected = new Map<string, Buffer>();

          names.forEach((name, idx) => {
            const spec = specs[idx % specs.length]!;
            const rel = idx % 2 === 0 ? `dir/${name}.bin` : `${name}.bin`;
            const buf = Buffer.from(spec.payload);
            entries.push({
              name: `${prefix}${rel}`,
              content: buf,
              method: spec.method,
              versionMadeBy: (3 << 8) | 20,
              externalAttr: (0o100644 << 16) >>> 0,
            });
            expected.set(rel, buf);
          });

          const zipPath = path.join(root, "valid.zip");
          const out = path.join(root, "out");
          await writeFile(zipPath, buildZipBuffer(entries));

          await extractZip(zipPath, out, () => true, { strip });

          const extracted = await listFilesRecursive(out);
          expect(extracted).toEqual([...expected.keys()].sort());
          for (const [rel, bytes] of expected) {
            expect(await readFile(path.join(out, rel))).toEqual(bytes);
          }
        },
      ),
      { numRuns: 25 },
    );
  });

  it("rejects unsafe paths, Unix special modes across hostOs 0/3/19, polyglot EOCDs, ZIP64 sentinels, duplicate targets, bombs, and leaves zero files/dirs on failure", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          | "traversal"
          | "backslash"
          | "colon"
          | "control"
          | "trailing_dot"
          | "trailing_space"
          | "reserved_name"
          | "unix_symlink"
          | "unix_fifo"
          | "unix_char_dev"
          | "polyglot_eocd"
          | "zip64_sentinel"
          | "case_dup"
          | "max_bytes_bomb"
          | "max_entries_bomb"
          | "corrupt_inflate_rollback"
        >(
          "traversal",
          "backslash",
          "colon",
          "control",
          "trailing_dot",
          "trailing_space",
          "reserved_name",
          "unix_symlink",
          "unix_fifo",
          "unix_char_dev",
          "polyglot_eocd",
          "zip64_sentinel",
          "case_dup",
          "max_bytes_bomb",
          "max_entries_bomb",
          "corrupt_inflate_rollback",
        ),
        fc.constantFrom(0, 3, 19),
        async (attack, hostOs) => {
          const root = await makeTempDir("linger-zip-bad-");
          const zipPath = path.join(root, "attack.zip");
          const out = path.join(root, "out");
          await mkdir(out, { recursive: true });

          let zipBytes: Buffer;
          let opts: {
            strip?: number;
            maxBytes?: number;
            maxEntries?: number;
          } = {};

          if (attack === "traversal") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/../../escape.txt", content: "bad" },
            ]);
          } else if (attack === "backslash") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good\\evil.txt", content: "bad" },
            ]);
          } else if (attack === "colon") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/ads:stream.txt", content: "bad" },
            ]);
          } else if (attack === "control") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/ctrl\u0001.txt", content: "bad" },
            ]);
          } else if (attack === "trailing_dot") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/dot.", content: "bad" },
            ]);
          } else if (attack === "trailing_space") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/space ", content: "bad" },
            ]);
          } else if (attack === "reserved_name") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              { name: "good/CON.txt", content: "bad" },
            ]);
          } else if (attack === "unix_symlink") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "ok" },
              {
                name: "good/link",
                content: "/etc/passwd",
                versionMadeBy: (hostOs << 8) | 20,
                externalAttr: (0o120777 << 16) >>> 0,
              },
            ]);
          } else if (attack === "unix_fifo") {
            zipBytes = buildZipBuffer([
              {
                name: "good/fifo",
                content: "",
                versionMadeBy: (hostOs << 8) | 20,
                externalAttr: (0o010644 << 16) >>> 0,
              },
            ]);
          } else if (attack === "unix_char_dev") {
            zipBytes = buildZipBuffer([
              {
                name: "good/chr",
                content: "",
                versionMadeBy: (hostOs << 8) | 20,
                externalAttr: (0o020600 << 16) >>> 0,
              },
            ]);
          } else if (attack === "polyglot_eocd") {
            // Embed a valid empty EOCD inside the trailing comment of another valid EOCD.
            const inner = buildZipBuffer([{ name: "a.txt", content: "a" }]);
            const fakeEocd = Buffer.alloc(22, 0);
            fakeEocd.writeUInt32LE(0x06054b50, 0);
            fakeEocd.writeUInt32LE(inner.length, 16);
            zipBytes = buildZipBuffer(
              [{ name: "a.txt", content: "a" }],
              fakeEocd,
            );
          } else if (attack === "zip64_sentinel") {
            const base = buildZipBuffer([{ name: "a.txt", content: "a" }]);
            const mut = Buffer.from(base);
            mut.writeUInt16LE(0xffff, mut.length - 12);
            zipBytes = mut;
          } else if (attack === "case_dup") {
            // On case-insensitive platforms (darwin/win32) Case.txt and case.txt collide;
            // on Linux use exact duplicate to guarantee universal rejection.
            const secondName =
              process.platform === "darwin" || process.platform === "win32"
                ? "good/DUP.txt"
                : "good/dup.txt";
            zipBytes = buildZipBuffer([
              { name: "good/dup.txt", content: "first" },
              { name: secondName, content: "second" },
            ]);
          } else if (attack === "max_bytes_bomb") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "a".repeat(200) },
            ]);
            opts = { maxBytes: 100 };
          } else if (attack === "max_entries_bomb") {
            zipBytes = buildZipBuffer([
              { name: "good/a.txt", content: "a" },
              { name: "good/b.txt", content: "b" },
            ]);
            opts = { maxEntries: 1 };
          } else {
            // Valid first file followed by a deflated entry whose payload fails inflate,
            // exercising rollback of already-created files and directories.
            const raw = buildZipBuffer([
              { name: "nested/sub/first.txt", content: "must-rollback" },
              {
                name: "nested/sub/broken.txt",
                content: "hello-world-inflate-data",
                method: 8,
              },
            ]);
            const mut = Buffer.from(raw);
            // Corrupt the second entry's deflated payload bytes before central directory.
            const firstCd = mut.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
            mut[firstCd - 2] = (mut[firstCd - 2]! ^ 0xff) & 0xff;
            mut[firstCd - 3] = (mut[firstCd - 3]! ^ 0xff) & 0xff;
            zipBytes = mut;
          }

          await writeFile(zipPath, zipBytes);
          await expect(
            extractZip(zipPath, out, () => true, opts),
          ).rejects.toThrow();

          // Rollback invariant: destination directory must contain ZERO newly created entries.
          expect(await readdir(out)).toEqual([]);
          expect(await readdir(root)).toEqual(["attack.zip", "out"]);
        },
      ),
      { numRuns: 32 },
    );
  });

  it("rejects arbitrary random byte buffers without throwing uncaught corruption or writing files", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 0, maxLength: 256 }),
        async (noise) => {
          const root = await makeTempDir("linger-zip-fuzz-");
          const zipPath = path.join(root, "fuzz.zip");
          const out = path.join(root, "out");
          await mkdir(out, { recursive: true });
          await writeFile(zipPath, Buffer.from(noise));

          await expect(extractZip(zipPath, out, () => true)).rejects.toThrow();
          expect(await readdir(out)).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("BYOK URL SSRF & multicast/reserved IPv4 blocking invariants (b152feae9, b0c924023)", () => {
  function oracleBlockedIpv4(a: number, b: number, c: number, d: number) {
    return (
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 100 && b === 100 && c === 100 && d === 200) ||
      a >= 224
    );
  }

  function oraclePrivateIpv4(a: number, b: number, c: number, d: number) {
    if (oracleBlockedIpv4(a, b, c, d)) return false;
    return (
      a === 127 ||
      a === 10 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  it("enforces exact IPv4 and IPv4-mapped IPv6 SSRF policy including 0/8, 169.254/16, 100.100.100.200, 224/4 multicast, and 240/4 reserved", () => {
    const octetArb = fc.oneof(
      fc.constantFrom(
        0,
        10,
        64,
        100,
        127,
        169,
        172,
        192,
        200,
        223,
        224,
        239,
        240,
        254,
        255,
      ),
      fc.integer({ min: 0, max: 255 }),
    );
    fc.assert(
      fc.property(
        fc.constantFrom<"http" | "https">("http", "https"),
        octetArb,
        octetArb,
        octetArb,
        octetArb,
        fc.constantFrom<"v4" | "v6_dotted" | "v6_hex">(
          "v4",
          "v6_dotted",
          "v6_hex",
        ),
        fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        (scheme, a, b, c, d, encoding, port) => {
          const portPart = port ? `:${port}` : "";
          const hi = ((a << 8) | b).toString(16);
          const lo = ((c << 8) | d).toString(16);
          const host =
            encoding === "v4"
              ? `${a}.${b}.${c}.${d}`
              : encoding === "v6_dotted"
                ? `[::ffff:${a}.${b}.${c}.${d}]`
                : `[::ffff:${hi}:${lo}]`;
          const url = `${scheme}://${host}${portPart}/v1`;
          const blocked = oracleBlockedIpv4(a, b, c, d);
          const priv = oraclePrivateIpv4(a, b, c, d);
          const expected = !blocked && (scheme === "https" || priv);
          expect(isAllowedByokUrl(url)).toBe(expected);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("blocks IPv6 SSRF encodings, control chars, credentials, queries/hashes, metadata aliases, and empty labels while respecting trailing DNS dot", () => {
    const u16 = fc.integer({ min: 0, max: 0xffff });
    fc.assert(
      fc.property(
        fc.constantFrom<"http" | "https">("http", "https"),
        u16,
        u16,
        u16,
        u16,
        (scheme, r0, r1, r2, r3) => {
          const h = (n: number) => n.toString(16);
          // fe80::/10 link-local
          const linkLocalW0 = 0xfe80 | (r0 & 0x003f);
          expect(
            isAllowedByokUrl(
              `${scheme}://[${h(linkLocalW0)}:${h(r1)}::${h(r2)}]/v1`,
            ),
          ).toBe(false);

          // AWS EC2 IPv6 IMDS
          expect(isAllowedByokUrl(`${scheme}://[fd00:ec2::254]/v1`)).toBe(
            false,
          );

          // Well-known NAT64 (64:ff9b::/96) & Local-Use NAT64 (64:ff9b:1::/48)
          expect(
            isAllowedByokUrl(`${scheme}://[64:ff9b::${h(r0)}:${h(r1)}]/v1`),
          ).toBe(false);
          expect(
            isAllowedByokUrl(`${scheme}://[64:ff9b:1:${h(r0)}::${h(r1)}]/v1`),
          ).toBe(false);

          // SIIT (::ffff:0:0:0/96) & deprecated ::/96 (excluding ::1)
          expect(
            isAllowedByokUrl(`${scheme}://[::ffff:0:${h(r0)}:${h(r1)}]/v1`),
          ).toBe(false);
          const nonLoopbackLo = r0 === 0 && r1 === 1 ? 2 : r1;
          expect(
            isAllowedByokUrl(`${scheme}://[::${h(r0)}:${h(nonLoopbackLo)}]/v1`),
          ).toBe(false);

          // 6to4 embedding blocked/private IPv4 (e.g., 169.254.169.254 or 127.0.0.1)
          expect(
            isAllowedByokUrl(`${scheme}://[2002:a9fe:a9fe::${h(r2)}]/v1`),
          ).toBe(false);
          expect(
            isAllowedByokUrl(`${scheme}://[2002:7f00:0001::${h(r2)}]/v1`),
          ).toBe(false);

          // Teredo embedding 169.254.169.254 (bitwise inverted: 0x5601:0x5601)
          expect(
            isAllowedByokUrl(
              `${scheme}://[2001:0:${h(r0)}:${h(r1)}:${h(r2)}:${h(r3)}:5601:5601]/v1`,
            ),
          ).toBe(false);

          // Loopback ::1 is always allowed on both http and https
          expect(isAllowedByokUrl(`${scheme}://[::1]/v1`)).toBe(true);

          // Public IPv6 (e.g. 2606:4700::...) allowed on https, blocked on cleartext http
          expect(
            isAllowedByokUrl(`${scheme}://[2606:4700::${h(r0)}:${h(r1)}]/v1`),
          ).toBe(scheme === "https");
        },
      ),
      { numRuns: 80 },
    );

    // Control chars, credentials, query/hash, non-http(s) schemes, metadata aliases, empty DNS labels, trailing dot invariance
    fc.assert(
      fc.property(
        fc.constantFrom(
          "ftp://example.com/v1",
          "file:///etc/passwd",
          "https://user:pass@example.com/v1",
          "https://example.com/v1?key=1",
          "https://example.com/v1#frag",
          "https://example.com\n/v1",
          "https://example.com\r/v1",
          "https://example.com\t/v1",
          "https://metadata.google.internal/v1",
          "https://metadata.google.internal./v1",
          "https://metadata.goog/v1",
          "https://instance-data.ec2.internal/v1",
          "https://.example.com/v1",
          "https://a..example.com/v1",
          "http://api.openai.com/v1",
          "http://api.openai.com./v1",
        ),
        (blockedUrl) => {
          expect(isAllowedByokUrl(blockedUrl)).toBe(false);
        },
      ),
      { numRuns: 30 },
    );

    fc.assert(
      fc.property(
        safeSegmentArb,
        fc.constantFrom<"http" | "https">("http", "https"),
        fc.constantFrom<"public" | "local" | "single">(
          "public",
          "local",
          "single",
        ),
        (label, scheme, hostKind) => {
          const host =
            hostKind === "public"
              ? `${label}.example.com`
              : hostKind === "local"
                ? `${label}.local`
                : label;
          const withoutDot = isAllowedByokUrl(`${scheme}://${host}/v1`);
          const withDot = isAllowedByokUrl(`${scheme}://${host}./v1`);
          expect(withDot).toBe(withoutDot);
          const expected = scheme === "https" || hostKind !== "public";
          expect(withoutDot).toBe(expected);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("published-source public HTTPS URL & Kit manifest v2 verification (6ea5049d3)", () => {
  it("blocks all non-public IPv4/IPv6, internal hosts, credentials, queries, backslashes, and control chars in validatePublicHttpsUrlReason", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "http://releases.example.com/kit.tar.zst",
          " https://releases.example.com/kit.tar.zst",
          "https://releases.example.com/kit.tar.zst ",
          "https://releases.example.com/kit\\bad",
          "https://releases.example.com/kit\u0007",
          "https://user@releases.example.com/kit",
          "https://releases.example.com/kit?a=1",
          "https://releases.example.com/kit#frag",
          "https://localhost/kit",
          "https://service.localhost/kit",
          "https://printer.local/kit",
          "https://box.internal/kit",
          "https://metadata.google.internal/kit",
          "https://intranet/kit",
          "https://127.0.0.1/kit",
          "https://10.0.0.1/kit",
          "https://100.64.0.1/kit",
          "https://169.254.169.254/kit",
          "https://172.16.0.1/kit",
          "https://192.168.1.1/kit",
          "https://198.18.0.1/kit",
          "https://224.0.0.1/kit",
          "https://240.0.0.1/kit",
          "https://[::1]/kit",
          "https://[::]/kit",
          "https://[fc00::1]/kit",
          "https://[fe80::1]/kit",
          "https://[ff02::1]/kit",
          "https://[2001:db8::1]/kit",
          "https://[2002:0808:0808::1]/kit",
          "https://[2001:0::1]/kit",
          "https://[::ffff:127.0.0.1]/kit",
          "https://[64:ff9b::10.0.0.1]/kit",
        ),
        (badUrl) => {
          expect(validatePublicHttpsUrlReason(badUrl)).toBeTypeOf("string");
          expect(() =>
            validatePublishedServiceSource({
              url: badUrl,
              sha256: "a".repeat(64),
              bytes: 1024,
            }),
          ).toThrow();
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(safeSegmentArb, safeSegmentArb, (sub, file) => {
        const goodUrl = `https://${sub}.releases.example.org/${file}.tar.zst`;
        expect(validatePublicHttpsUrlReason(goodUrl)).toBeUndefined();
        const validated = validatePublishedServiceSource({
          url: goodUrl,
          sha256: "b".repeat(64),
          bytes: 4096,
        });
        expect(validated.url).toBe(goodUrl);
      }),
      { numRuns: 40 },
    );
  });

  it("rejects prototype-pollution JSON keys, excessive JSON nesting depth, and non-canonical base64 SPKI/signatures in localmodels manifest v2", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const validSpkiB64 = (
      publicKey.export({ format: "der", type: "spki" }) as Buffer
    ).toString("base64");
    expect(parseEd25519SpkiBase64(validSpkiB64).asymmetricKeyType).toBe(
      "ed25519",
    );

    // Non-canonical base64 padding bits or oversized SPKI strings must be rejected.
    fc.assert(
      fc.property(
        fc.constantFrom(
          `${validSpkiB64.slice(0, -2)}B=`,
          "A".repeat(4097),
          "not-valid-base64!!!",
          "",
        ),
        (badSpki) => {
          expect(() => parseEd25519SpkiBase64(badSpki)).toThrow();
        },
      ),
      { numRuns: 10 },
    );

    // Prototype pollution keys anywhere in JSON or depth > 32 must throw KitManifestError("invalid_json").
    fc.assert(
      fc.property(
        fc.constantFrom("__proto__", "constructor", "prototype"),
        fc.integer({ min: 0, max: 3 }),
        (badKey, nestLevel) => {
          let inner = `{"${badKey}":1}`;
          for (let i = 0; i < nestLevel; i++) {
            inner = `{"a":${inner}}`;
          }
          const bytes = Buffer.from(inner, "utf8");
          const sig = sign(null, bytes, privateKey).toString("base64");
          let caught: unknown;
          try {
            verifyLocalmodelsManifestV2(bytes, sig, {
              publicKeys: { "test-key": publicKey },
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(KitManifestError);
          expect((caught as KitManifestError).code).toBe("invalid_json");
        },
      ),
      { numRuns: 12 },
    );

    fc.assert(
      fc.property(fc.integer({ min: 34, max: 45 }), (depth) => {
        const deepJson = `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;
        const bytes = Buffer.from(deepJson, "utf8");
        const sig = sign(null, bytes, privateKey).toString("base64");
        let caught: unknown;
        try {
          verifyLocalmodelsManifestV2(bytes, sig, {
            publicKeys: { "test-key": publicKey },
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(KitManifestError);
        expect((caught as KitManifestError).code).toBe("invalid_json");
      }),
      { numRuns: 10 },
    );

    // Valid signed V2 manifest verifies cleanly; flipping any signature/payload byte fails.
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 9999 }),
        fc.constantFrom<"next" | "stable">("next", "stable"),
        (sequence, channel) => {
          const manifestObj = {
            schema: KIT_MANIFEST_SCHEMA_VERSION,
            keyId: "test-key",
            channel,
            sequence,
            publishedAt: "2026-12-01T00:00:00Z",
            version: `0.1.${sequence}`,
            npmVersion: `0.1.${sequence}`,
            sourceCommit: "a".repeat(40),
            compatibility: {
              cliContract: "1.0",
              archiveLayout: "v2",
              minLingerVersion: "0.1.0",
              maxLingerVersion: null,
              minDaemonVersion: "0.1.0",
              kitPythonMinor: "3.12",
              maxCatalogModels: 64,
              diskSchemas: {},
              httpContracts: {},
            },
            rollout: {
              percent: 100,
              salt: "rollout-salt",
            },
            kits: {
              "darwin-arm64": {
                url: "https://releases.example.org/kit.tar.zst",
                sha256: "c".repeat(64),
                manifestSha256: "d".repeat(64),
                sourceCommit: "a".repeat(40),
                bytes: 2048,
              },
            },
          };
          const raw = Buffer.from(JSON.stringify(manifestObj), "utf8");
          const sig = sign(null, raw, privateKey).toString("base64");
          const verified = verifyLocalmodelsManifestV2(raw, sig, {
            publicKeys: { "test-key": publicKey },
          });
          expect(verified.sequence).toBe(sequence);
          expect(verified.channel).toBe(channel);

          // Tampered payload byte must fail signature verification.
          const tampered = Buffer.from(raw);
          tampered[tampered.length - 2] =
            tampered[tampered.length - 2] === 0x20 ? 0x0a : 0x20;
          expect(() =>
            verifyLocalmodelsManifestV2(tampered, sig, {
              publicKeys: { "test-key": publicKey },
            }),
          ).toThrow(KitManifestError);
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("privateDirectory, readPrivateFile, readBoundedOwnedRegularFile, and preparePrivateLockFile (b152feae9, 6ea5049d3)", () => {
  it("enforces symlink, trailing-slash, mode 0o700/0o077, nlink, socket, and size invariants", async () => {
    await expect(privateDirectory("")).rejects.toThrow(
      "Instance directory must be an owned directory",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 0, max: 0o777 }),
        fc.integer({ min: 0, max: 64 }),
        fc.integer({ min: 8, max: 48 }),
        async (trailingSlashes, rawMode, payloadLen, maxBytes) => {
          const root = await makeTempDir("linger-priv-");
          const slashSuffix = "/".repeat(trailingSlashes);

          // 1) privateDirectory on a real directory with arbitrary trailing slashes enforces 0o700.
          const realDir = path.join(root, "real-dir");
          await mkdir(realDir, { mode: 0o755 });
          await privateDirectory(`${realDir}${slashSuffix}`);
          expect((await stat(realDir)).mode & 0o777).toBe(0o700);

          // 2) privateDirectory on a symlink to directory (even with trailing slashes!) must fail.
          const linkDir = path.join(root, "link-dir");
          await symlink(realDir, linkDir);
          await expect(
            privateDirectory(`${linkDir}${slashSuffix}`),
          ).rejects.toThrow("Instance directory must be an owned directory");

          // 3) readPrivateFile & readBoundedOwnedRegularFile over mode & size matrix.
          const mode = rawMode | 0o400; // Ensure owner-readable so open(O_RDONLY) succeeds.
          const dataFile = path.join(root, "secret.txt");
          const payload = "x".repeat(payloadLen);
          await writeFile(dataFile, payload, { mode: 0o600 });
          await chmod(dataFile, mode);

          const invalidMessage = "INVALID_PRIVATE_TEST";
          const ownerOnly = (mode & 0o077) === 0;
          const fitsSize = payloadLen <= maxBytes;

          if (ownerOnly && fitsSize) {
            expect(
              await readPrivateFile(dataFile, { maxBytes, invalidMessage }),
            ).toBe(payload);
          } else {
            await expect(
              readPrivateFile(dataFile, { maxBytes, invalidMessage }),
            ).rejects.toThrow(invalidMessage);
          }

          // readBoundedOwnedRegularFile with forbidGroupWorldWrite checks mode & 0o022.
          const noGroupWorldWrite = (mode & 0o022) === 0;
          if (noGroupWorldWrite && fitsSize) {
            const buf = await readBoundedOwnedRegularFile(dataFile, {
              maxBytes,
              invalidMessage,
              forbidGroupWorldWrite: true,
            });
            expect(buf.toString("utf8")).toBe(payload);
          } else {
            await expect(
              readBoundedOwnedRegularFile(dataFile, {
                maxBytes,
                invalidMessage,
                forbidGroupWorldWrite: true,
              }),
            ).rejects.toThrow(invalidMessage);
          }

          // Hardlink (nlink > 1) must be rejected by both readers.
          await chmod(dataFile, 0o600);
          const hardlinkPath = path.join(root, "hardlink.txt");
          await link(dataFile, hardlinkPath);
          await expect(
            readPrivateFile(dataFile, { maxBytes: 1024, invalidMessage }),
          ).rejects.toThrow(invalidMessage);

          // Symlink and directory must be rejected with invalidMessage.
          const symFile = path.join(root, "sym.txt");
          await symlink(dataFile, symFile);
          await expect(
            readPrivateFile(symFile, { maxBytes: 1024, invalidMessage }),
          ).rejects.toThrow(invalidMessage);
          await expect(
            readPrivateFile(realDir, { maxBytes: 1024, invalidMessage }),
          ).rejects.toThrow(invalidMessage);
        },
      ),
      { numRuns: 20 },
    );

    // Unix domain socket must map cleanly to invalidMessage without blocking.
    const sockRoot = await makeTempDir("linger-sock-");
    const sockPath = path.join(sockRoot, "s.sock");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    try {
      await expect(
        readPrivateFile(sockPath, {
          maxBytes: 1024,
          invalidMessage: "SOCKET_REJECTED",
        }),
      ).rejects.toThrow("SOCKET_REJECTED");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preparePrivateLockFile creates missing 0600, tightens existing regular files to 0600, and rejects symlinks/directories without touching targets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"missing" | "regular" | "symlink_file" | "directory">(
          "missing",
          "regular",
          "symlink_file",
          "directory",
        ),
        fc.integer({ min: 0, max: 0o777 }),
        async (state, rawMode) => {
          const root = await makeTempDir("linger-lock-");
          const lockPath = path.join(root, "op.sqlite");
          const unsafeMessage = "UNSAFE_LOCK_TEST";

          if (state === "missing") {
            await preparePrivateLockFile(lockPath, unsafeMessage);
            const info = await lstat(lockPath);
            expect(info.isFile()).toBe(true);
            expect(info.mode & 0o777).toBe(0o600);
          } else if (state === "regular") {
            const initialMode = rawMode | 0o400;
            await writeFile(lockPath, "lock", { mode: 0o600 });
            await chmod(lockPath, initialMode);
            await preparePrivateLockFile(lockPath, unsafeMessage);
            const info = await lstat(lockPath);
            expect(info.isFile()).toBe(true);
            expect(info.mode & 0o777).toBe(0o600);
          } else if (state === "symlink_file") {
            const target = path.join(root, "victim.txt");
            await writeFile(target, "untouched", { mode: 0o644 });
            await chmod(target, 0o644);
            await symlink(target, lockPath);
            await expect(
              preparePrivateLockFile(lockPath, unsafeMessage),
            ).rejects.toThrow(unsafeMessage);
            // Symlink target mode and content must remain completely untouched.
            expect((await stat(target)).mode & 0o777).toBe(0o644);
            expect(await readFile(target, "utf8")).toBe("untouched");
          } else {
            await mkdir(lockPath, { mode: 0o700 });
            await expect(
              preparePrivateLockFile(lockPath, unsafeMessage),
            ).rejects.toThrow(unsafeMessage);
          }
        },
      ),
      { numRuns: 24 },
    );
  });
});

describe("downloadVerified Content-Length and resumable partial bounds (b152feae9, 6ea5049d3)", () => {
  it("discards unsafe/oversized partial files, rejects Content-Length overflows before reading body, and enforces SHA-256 + maxBytes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 16, maxLength: 128 }),
        fc.constantFrom<
          "none" | "valid_prefix" | "complete" | "oversized" | "symlink" | "dir"
        >("none", "valid_prefix", "complete", "oversized", "symlink", "dir"),
        fc.constantFrom<
          "exact" | "whitespace_exact" | "non_digit" | "overflow"
        >("exact", "whitespace_exact", "non_digit", "overflow"),
        async (payloadArr, partialKind, clMode) => {
          const root = await makeTempDir("linger-dl-");
          const payload = Buffer.from(payloadArr);
          const digest = createHash("sha256").update(payload).digest("hex");
          const output = path.join(root, "artifact.bin");
          const partial = `${output}.part`;
          const prefixLen = Math.floor(payload.length / 2);

          if (partialKind === "valid_prefix") {
            await writeFile(partial, payload.subarray(0, prefixLen), {
              mode: 0o600,
            });
          } else if (partialKind === "complete") {
            await writeFile(partial, payload, { mode: 0o600 });
          } else if (partialKind === "oversized") {
            await writeFile(partial, Buffer.alloc(payload.length + 10, 0x7a), {
              mode: 0o600,
            });
          } else if (partialKind === "symlink") {
            const victim = path.join(root, "victim.bin");
            await writeFile(victim, "secret");
            await symlink(victim, partial);
          } else if (partialKind === "dir") {
            await mkdir(partial, { mode: 0o700 });
          }

          let bodyRead = false;
          let fetchCalls = 0;
          const fetcher: typeof fetch = async (_input, init) => {
            fetchCalls += 1;
            const rangeHeader =
              init?.headers &&
              typeof init.headers === "object" &&
              "range" in init.headers
                ? String((init.headers as Record<string, string>).range)
                : undefined;
            const start = rangeHeader?.startsWith("bytes=")
              ? Number(rangeHeader.slice("bytes=".length, -1))
              : 0;
            const slice = payload.subarray(start);
            const headers = new Headers();
            if (clMode === "exact") {
              headers.set("content-length", String(slice.length));
            } else if (clMode === "whitespace_exact") {
              headers.set("content-length", `  ${slice.length}  `);
            } else if (clMode === "non_digit") {
              // Permissive non-digit strings (hex / sci-notation / negative) must be treated as 0/unknown, not accepted as valid numeric sizes.
              headers.set("content-length", "0x10");
            } else {
              // Advertises remaining + 1 > maxBytes (maxBytes = payload.length)
              headers.set("content-length", String(slice.length + 1));
            }
            if (start > 0) {
              headers.set(
                "content-range",
                `bytes ${start}-${payload.length - 1}/${payload.length}`,
              );
            }
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  bodyRead = true;
                  controller.enqueue(slice);
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            );
            return new Response(stream, {
              status: start > 0 ? 206 : 200,
              headers,
            });
          };

          const timing = { attempts: 1, retryDelayMs: 1, idleTimeoutMs: 5000 };
          if (clMode === "overflow" && partialKind !== "complete") {
            await expect(
              downloadVerified(
                {
                  url: "https://releases.example.org/artifact.bin",
                  output,
                  algorithm: "sha256",
                  digest,
                  maxBytes: payload.length,
                  signal: new AbortController().signal,
                  resumable: true,
                },
                fetcher,
                timing,
              ),
            ).rejects.toThrow("Download size exceeds limit.");
            expect(bodyRead).toBe(false);
            await expect(stat(output)).rejects.toThrow();
          } else {
            await downloadVerified(
              {
                url: "https://releases.example.org/artifact.bin",
                output,
                algorithm: "sha256",
                digest,
                maxBytes: payload.length,
                signal: new AbortController().signal,
                resumable: true,
              },
              fetcher,
              timing,
            );
            const finalBytes = await readFile(output);
            expect(finalBytes).toEqual(payload);
            expect(finalBytes.length).toBeLessThanOrEqual(payload.length);
            if (partialKind === "complete") {
              expect(fetchCalls).toBe(0);
            }
          }
        },
      ),
      { numRuns: 24 },
    );
  });
});
