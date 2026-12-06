import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync, zstdCompressSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import { extractArchiveFallback, tarCommand } from "./archive.js";
import { extractZip } from "./zip.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "linger-archive-"));
  roots.push(dir);
  return dir;
}

/** Builds a minimal stored or deflated zip archive without external tools. */
function buildZip(
  entries: Array<{
    name: string;
    content: string | Buffer;
    method?: 0 | 8;
    declaredSize?: number;
    versionMadeBy?: number;
    externalAttr?: number;
  }>,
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
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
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

function buildStoredZip(
  entries: Array<{
    name: string;
    content: string;
    versionMadeBy?: number;
    externalAttr?: number;
  }>,
): Buffer {
  return buildZip(entries);
}

describe("extractArchiveFallback", () => {
  it("extracts stored and deflated zip archives with strip=1 and rejects traversal", async () => {
    const root = await scratch();
    const zipPath = path.join(root, "node-win.zip");
    await writeFile(
      zipPath,
      buildStoredZip([
        { name: "node-v26-win-x64/", content: "" },
        { name: "node-v26-win-x64/node.exe", content: "fake-node" },
        { name: "node-v26-win-x64/lib/index.js", content: "export {};\n" },
      ]),
    );
    const out = path.join(root, "out");
    await mkdir(out, { recursive: true });
    await extractArchiveFallback(zipPath, out, { strip: 1 });
    expect(await readFile(path.join(out, "node.exe"), "utf8")).toBe(
      "fake-node",
    );
    expect(await readFile(path.join(out, "lib", "index.js"), "utf8")).toBe(
      "export {};\n",
    );

    const deflatedOut = path.join(root, "deflated-out");
    await mkdir(deflatedOut, { recursive: true });
    const fixture = fileURLToPath(
      new URL("../test/fixtures/deflated.zip", import.meta.url),
    );
    await extractArchiveFallback(fixture, deflatedOut, { strip: 1 });
    expect(
      await readFile(path.join(deflatedOut, "bin", "go.exe"), "utf8"),
    ).toBe("binary".repeat(100));

    const badZip = path.join(root, "bad.zip");
    await writeFile(
      badZip,
      buildStoredZip([{ name: "top/../escape.txt", content: "nope" }]),
    );
    const badOut = path.join(root, "bad-out");
    await mkdir(badOut, { recursive: true });
    await expect(
      extractArchiveFallback(badZip, badOut, { strip: 1 }),
    ).rejects.toThrow("Unsafe zip entry.");
  });

  it("extracts .tar.gz and .tar.zst archives with strip=1", async () => {
    const root = await scratch();
    const src = path.join(root, "src", "linger-source");
    await mkdir(path.join(src, "nested"), { recursive: true });
    await writeFile(path.join(src, "package.json"), '{"name":"linger"}\n');
    await writeFile(path.join(src, "nested", "marker.txt"), "ok\n");

    const tarPath = path.join(root, "source.tar");
    const tgzPath = path.join(root, "source.tar.gz");
    execFileSync(tarCommand(), [
      "-cf",
      tarPath,
      "-C",
      path.join(root, "src"),
      "linger-source",
    ]);
    execFileSync(tarCommand(), [
      "-czf",
      tgzPath,
      "-C",
      path.join(root, "src"),
      "linger-source",
    ]);
    const zstPath = path.join(root, "source.tar.zst");
    await writeFile(zstPath, zstdCompressSync(await readFile(tarPath)));

    const tgzOut = path.join(root, "tgz-out");
    await mkdir(tgzOut, { recursive: true });
    await extractArchiveFallback(tgzPath, tgzOut, { strip: 1 });
    expect(await readFile(path.join(tgzOut, "package.json"), "utf8")).toBe(
      '{"name":"linger"}\n',
    );
    expect(
      await readFile(path.join(tgzOut, "nested", "marker.txt"), "utf8"),
    ).toBe("ok\n");

    const zstOut = path.join(root, "zst-out");
    await mkdir(zstOut, { recursive: true });
    await extractArchiveFallback(zstPath, zstOut, { strip: 1 });
    expect(await readFile(path.join(zstOut, "package.json"), "utf8")).toBe(
      '{"name":"linger"}\n',
    );
    expect(
      await readFile(path.join(zstOut, "nested", "marker.txt"), "utf8"),
    ).toBe("ok\n");
  });

  it("rejects unsafe zip paths, symlinks, and malformed bounds regardless of strip", async () => {
    const root = await scratch();
    for (const fixtureName of [
      "parent-path.zip",
      "absolute-path.zip",
      "backslash-parent-path.zip",
    ]) {
      const fixture = fileURLToPath(
        new URL(`../test/fixtures/${fixtureName}`, import.meta.url),
      );
      const out = path.join(root, fixtureName.replace(".zip", "-out"));
      await mkdir(out, { recursive: true });
      await expect(extractArchiveFallback(fixture, out)).rejects.toThrow(
        "Unsafe zip entry.",
      );
    }
    await expect(access(path.join(root, "escape"))).rejects.toThrow();

    const unsafeEntries = [
      { name: "top/a\\..\\..\\escape.txt", strip: 1 },
      { name: "top/C:/evil.txt", strip: 1 },
      { name: "/etc/passwd", strip: 0 },
      { name: "dir/bad\x00name.txt", strip: 0 },
    ];
    for (const [index, entry] of unsafeEntries.entries()) {
      const zipPath = path.join(root, `unsafe-${index}.zip`);
      const out = path.join(root, `unsafe-out-${index}`);
      await mkdir(out, { recursive: true });
      await writeFile(
        zipPath,
        buildStoredZip([{ name: entry.name, content: "nope" }]),
      );
      await expect(
        extractArchiveFallback(zipPath, out, { strip: entry.strip }),
      ).rejects.toThrow("Unsafe zip entry.");
    }

    const symlinkZip = path.join(root, "symlink.zip");
    await writeFile(
      symlinkZip,
      buildStoredZip([
        {
          name: "top/link",
          content: "/etc/passwd",
          versionMadeBy: (3 << 8) | 20,
          externalAttr: (0o120777 << 16) >>> 0,
        },
      ]),
    );
    const symlinkOut = path.join(root, "symlink-out");
    await mkdir(symlinkOut, { recursive: true });
    await expect(
      extractArchiveFallback(symlinkZip, symlinkOut, { strip: 1 }),
    ).rejects.toThrow("Unsafe zip entry.");

    const validZip = buildStoredZip([{ name: "a.txt", content: "hello" }]);
    const badBounds = Buffer.from(validZip);
    // Point the central directory entry's local header offset past EOF.
    const centralOffset = badBounds.readUInt32LE(badBounds.length - 6);
    badBounds.writeUInt32LE(badBounds.length + 100, centralOffset + 42);
    const malformedZip = path.join(root, "malformed.zip");
    await writeFile(malformedZip, badBounds);
    const malformedOut = path.join(root, "malformed-out");
    await mkdir(malformedOut, { recursive: true });
    await expect(
      extractZip(malformedZip, malformedOut, () => true),
    ).rejects.toThrow("Invalid zip archive.");

    await expect(
      extractZip(symlinkZip, symlinkOut, () => true, { strip: -1 }),
    ).rejects.toThrow("Invalid zip strip option.");

    // Symlink POSIX mode bits carried under MS-DOS hostOs (0) must also be rejected.
    const dosSymlinkZip = path.join(root, "dos-symlink.zip");
    await writeFile(
      dosSymlinkZip,
      buildStoredZip([
        {
          name: "link",
          content: "/etc/passwd",
          versionMadeBy: 20,
          externalAttr: (0o120777 << 16) >>> 0,
        },
      ]),
    );
    const dosSymlinkOut = path.join(root, "dos-symlink-out");
    await mkdir(dosSymlinkOut, { recursive: true });
    await expect(
      extractZip(dosSymlinkZip, dosSymlinkOut, () => true),
    ).rejects.toThrow("Unsafe zip entry.");
  });

  it("defeats EOCD comment spoofing, cleans up partial writes, maps deflate overflow, and enforces extraction limits", async () => {
    const root = await scratch();

    // 1. Archive comment containing a fake 22-byte EOCD (PK\x05\x06 + 18 zero bytes)
    // must not hide the real entries.
    const fakeEocd = Buffer.alloc(22);
    fakeEocd.writeUInt32LE(0x06054b50, 0);
    const spoofedCommentZip = path.join(root, "spoofed-comment.zip");
    await writeFile(
      spoofedCommentZip,
      buildZip([{ name: "real.txt", content: "real-content" }], fakeEocd),
    );
    const spoofedOut = path.join(root, "spoofed-out");
    await mkdir(spoofedOut, { recursive: true });
    await extractZip(spoofedCommentZip, spoofedOut, () => true);
    expect(await readFile(path.join(spoofedOut, "real.txt"), "utf8")).toBe(
      "real-content",
    );

    // 2. Polyglot comment embedding a complete spoofed central directory + EOCD
    // matching EOF must be rejected as ambiguous.
    const innerPolyglot = buildZip([{ name: "fake.txt", content: "fake" }]);
    const baseArchive = buildZip([{ name: "real.txt", content: "real" }]);
    // Adjust innerPolyglot's cdOffset so it is self-consistent relative to the
    // outer file's start when appended as the outer archive's comment.
    const polyglotComment = Buffer.from(innerPolyglot);
    const innerCdOffset = polyglotComment.readUInt32LE(
      polyglotComment.length - 6,
    );
    polyglotComment.writeUInt32LE(
      baseArchive.length + innerCdOffset,
      polyglotComment.length - 6,
    );
    const polyglotBuf = Buffer.concat([baseArchive, polyglotComment]);
    polyglotBuf.writeUInt16LE(polyglotComment.length, baseArchive.length - 2);
    const polyglotZip = path.join(root, "polyglot.zip");
    await writeFile(polyglotZip, polyglotBuf);
    const polyglotOut = path.join(root, "polyglot-out");
    await mkdir(polyglotOut, { recursive: true });
    await expect(
      extractZip(polyglotZip, polyglotOut, () => true),
    ).rejects.toThrow("Invalid zip archive.");
    expect(await readdir(polyglotOut)).toEqual([]);

    // 3. Deflated zip bomb (tiny compressed payload expanding to 50 MiB) is
    // rejected by both extractZip and extractArchiveFallback with zero leftovers.
    const bombZip = path.join(root, "bomb.zip");
    await writeFile(
      bombZip,
      buildZip([
        {
          name: "bomb.bin",
          content: Buffer.alloc(50 * 1024 * 1024),
          method: 8,
        },
      ]),
    );
    const bombOut = path.join(root, "bomb-out");
    await mkdir(bombOut, { recursive: true });
    await expect(extractArchiveFallback(bombZip, bombOut)).rejects.toThrow(
      "Zip archive exceeds extraction limit.",
    );
    expect(await readdir(bombOut)).toEqual([]);

    // 4. Explicit byte cap enforced for both zip and tar.gz/tar.zst fallback.
    const cappedZip = path.join(root, "capped.zip");
    await writeFile(
      cappedZip,
      buildZip([{ name: "payload.bin", content: "x".repeat(4096), method: 8 }]),
    );
    const cappedZipOut = path.join(root, "capped-zip-out");
    await mkdir(cappedZipOut, { recursive: true });
    await expect(
      extractArchiveFallback(cappedZip, cappedZipOut, { maxBytes: 1024 }),
    ).rejects.toThrow("Zip archive exceeds extraction limit.");
    expect(await readdir(cappedZipOut)).toEqual([]);

    const tarSrc = path.join(root, "tar-src", "pkg");
    await mkdir(tarSrc, { recursive: true });
    await writeFile(path.join(tarSrc, "big.bin"), "y".repeat(8192));
    const tarPath = path.join(root, "capped.tar");
    const tgzPath = path.join(root, "capped.tar.gz");
    execFileSync(tarCommand(), [
      "-cf",
      tarPath,
      "-C",
      path.join(root, "tar-src"),
      "pkg",
    ]);
    execFileSync(tarCommand(), [
      "-czf",
      tgzPath,
      "-C",
      path.join(root, "tar-src"),
      "pkg",
    ]);
    const zstPath = path.join(root, "capped.tar.zst");
    await writeFile(zstPath, zstdCompressSync(await readFile(tarPath)));
    const cappedTgzOut = path.join(root, "capped-tgz-out");
    await mkdir(cappedTgzOut, { recursive: true });
    await expect(
      extractArchiveFallback(tgzPath, cappedTgzOut, {
        strip: 1,
        maxBytes: 1024,
      }),
    ).rejects.toThrow("Archive exceeds extraction limit.");
    const cappedZstOut = path.join(root, "capped-zst-out");
    await mkdir(cappedZstOut, { recursive: true });
    await expect(
      extractArchiveFallback(zstPath, cappedZstOut, {
        strip: 1,
        maxBytes: 1024,
      }),
    ).rejects.toThrow("Archive exceeds extraction limit.");

    // 5. Partial extraction cleanup: entry #1 must not remain on disk when
    // entry #2 fails in Pass 1 (unsafe path) or Pass 2 (inflate size mismatch).
    const partialPass1Zip = path.join(root, "partial-pass1.zip");
    await writeFile(
      partialPass1Zip,
      buildStoredZip([
        { name: "nested/good.txt", content: "ok" },
        { name: "../bad.txt", content: "evil" },
      ]),
    );
    const partialPass1Out = path.join(root, "partial-pass1-out");
    await mkdir(partialPass1Out, { recursive: true });
    await expect(
      extractZip(partialPass1Zip, partialPass1Out, () => true),
    ).rejects.toThrow("Unsafe zip entry.");
    expect(await readdir(partialPass1Out)).toEqual([]);

    // Entry #2 claims size=0 while its deflated stream expands to >= 2 bytes:
    // ERR_BUFFER_TOO_LARGE maps to "Invalid zip archive." and entry #1 is cleaned up.
    const partialPass2Zip = path.join(root, "partial-pass2.zip");
    await writeFile(
      partialPass2Zip,
      buildZip([
        { name: "nested/good.txt", content: "ok" },
        {
          name: "size-lie.txt",
          content: "inflates past zero",
          method: 8,
          declaredSize: 0,
        },
      ]),
    );
    const partialPass2Out = path.join(root, "partial-pass2-out");
    await mkdir(partialPass2Out, { recursive: true });
    await expect(
      extractZip(partialPass2Zip, partialPass2Out, () => true),
    ).rejects.toThrow("Invalid zip archive.");
    expect(await readdir(partialPass2Out)).toEqual([]);
  });

  it("skips macOS AppleDouble tar metadata entries like ._. while still rejecting unsafe names and symlinks", async () => {
    const buildTar = (
      entries: Array<{
        name: string;
        content?: string;
        typeflag?: string;
        linkname?: string;
      }>,
    ): Buffer => {
      const blocks: Buffer[] = [];
      for (const entry of entries) {
        const body = Buffer.from(entry.content ?? "", "utf8");
        const header = Buffer.alloc(512, 0);
        header.write(entry.name, 0, 100, "utf8");
        header.write("0000644\0", 100, 8, "ascii");
        header.write("0000000\0", 108, 8, "ascii");
        header.write("0000000\0", 116, 8, "ascii");
        header.write(
          `${body.length.toString(8).padStart(11, "0")}\0`,
          124,
          12,
          "ascii",
        );
        header.write("00000000000\0", 136, 12, "ascii");
        header.fill(0x20, 148, 156);
        header.write(entry.typeflag ?? "0", 156, 1, "ascii");
        if (entry.linkname) {
          header.write(entry.linkname, 157, 100, "utf8");
        }
        header.write("ustar\0", 257, 6, "ascii");
        header.write("00", 263, 2, "ascii");
        let sum = 0;
        for (let i = 0; i < 512; i++) sum += header[i]!;
        header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
        blocks.push(header);
        if (body.length > 0) {
          blocks.push(body);
          const rem = body.length % 512;
          if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
        }
      }
      blocks.push(Buffer.alloc(1024, 0));
      return Buffer.concat(blocks);
    };

    const root = await scratch();

    // 1. BSD tar on macOS emits regular AppleDouble entries `._.` and `nested/._ok.txt`.
    // They must be skipped safely without failing extraction or writing metadata to disk.
    const macTarZst = path.join(root, "macos-bundle.tar.zst");
    await writeFile(
      macTarZst,
      zstdCompressSync(
        buildTar([
          { name: "._.", content: "appledouble-root" },
          { name: "./nested/._ok.txt", content: "appledouble-file" },
          { name: "./nested/ok.txt", content: "clean-payload" },
        ]),
      ),
    );
    const out = path.join(root, "out");
    await mkdir(out, { recursive: true });
    await extractArchiveFallback(macTarZst, out, { strip: 0 });
    expect(await readFile(path.join(out, "nested", "ok.txt"), "utf8")).toBe(
      "clean-payload",
    );
    expect(await readdir(out)).toEqual(["nested"]);
    expect(await readdir(path.join(out, "nested"))).toEqual(["ok.txt"]);

    // 2. Non-AppleDouble trailing-dot files and AppleDouble-named symlinks must still be rejected.
    for (const [label, entry] of [
      ["trailing-dot", { name: "evil.", content: "bad" }],
      ["appledouble-symlink", { name: "._.", typeflag: "2", linkname: "ok" }],
      ["windows-reserved", { name: "CON.txt", content: "bad" }],
    ] as const) {
      const badPath = path.join(root, `${label}.tar.zst`);
      await writeFile(badPath, zstdCompressSync(buildTar([entry])));
      const badOut = path.join(root, `out-${label}`);
      await mkdir(badOut, { recursive: true });
      await expect(extractArchiveFallback(badPath, badOut)).rejects.toThrow(
        /Unsafe tar archive entry rejected/,
      );
    }
  });

  it("rejects unsupported archive extensions", async () => {
    const root = await scratch();
    const file = path.join(root, "bundle.7z");
    await writeFile(file, "bytes");
    await expect(
      extractArchiveFallback(file, root, { strip: 1 }),
    ).rejects.toThrow(/Unsupported archive format: bundle\.7z/);
  });
});
