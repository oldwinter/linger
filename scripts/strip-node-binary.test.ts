import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectExecutableFormat,
  hasMachoCodeSignature,
  stripNodeBinary,
} from "./strip-node-binary.mjs";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix = "strip-node-test-") {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

function makeMachoBuffer(signed: boolean, extraBytes = 64): Buffer {
  const buf = Buffer.alloc(48 + extraBytes, 0);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(1, 16);
  buf.writeUInt32LE(signed ? 0x1d : 0x19, 32);
  buf.writeUInt32LE(16, 36);
  return buf;
}

function makeElfHeader(machine: number, extraBytes = 64): Buffer {
  const buf = Buffer.alloc(24 + extraBytes, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(machine, 18);
  return buf;
}

describe("stripNodeBinary", () => {
  it("classifies Mach-O, ELF, PE, and script headers", () => {
    expect(detectExecutableFormat(makeMachoBuffer(true))).toEqual({
      format: "macho",
    });
    expect(detectExecutableFormat(makeElfHeader(0x3e))).toEqual({
      format: "elf",
      arch: "x64",
    });
    expect(detectExecutableFormat(makeElfHeader(0xb7))).toEqual({
      format: "elf",
      arch: "arm64",
    });
    expect(detectExecutableFormat(Buffer.from("MZ\x90\x00"))).toEqual({
      format: "pe",
    });
    expect(detectExecutableFormat(Buffer.from("#!/bin/sh\n"))).toEqual({
      format: "unknown",
    });
    expect(hasMachoCodeSignature(makeMachoBuffer(true))).toBe(true);
    expect(hasMachoCodeSignature(makeMachoBuffer(false))).toBe(false);
  });

  it("skips Windows PE binaries, shell script fixtures, and env opt-out", async () => {
    const dir = await makeTempDir();
    const pe = path.join(dir, "node.exe");
    const sh = path.join(dir, "node");
    await writeFile(pe, Buffer.from("MZ\x90\x00windows-binary"));
    await writeFile(sh, '#!/bin/sh\nexec node "$@"\n');

    expect(await stripNodeBinary(pe)).toEqual({
      stripped: false,
      reason: "windows-pe",
    });
    expect(await stripNodeBinary(sh)).toEqual({
      stripped: false,
      reason: "not-native-binary",
    });
    const macho = path.join(dir, "node-macho");
    await writeFile(macho, makeMachoBuffer(true));
    expect(
      await stripNodeBinary(macho, { env: { LINGER_SKIP_NODE_STRIP: "1" } }),
    ).toEqual({
      stripped: false,
      reason: "skipped-by-env",
    });
  });

  it("runs strip -x before ad-hoc codesign on macOS Mach-O binaries", async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, "node");
    await writeFile(binary, makeMachoBuffer(true, 200));

    const calls: string[][] = [];
    const result = await stripNodeBinary(binary, {
      hostPlatform: "darwin",
      hostArch: "arm64",
      env: {},
      runCommand: (command, args) => {
        calls.push([command, ...args]);
        if (command === "strip") {
          const outIndex = args.indexOf("-o");
          writeFileSync(args[outIndex + 1]!, makeMachoBuffer(false, 40));
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "codesign") {
          writeFileSync(args.at(-1)!, makeMachoBuffer(true, 48));
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
    });

    expect(result).toMatchObject({
      stripped: true,
      format: "macho",
      tool: "strip",
      beforeBytes: 248,
      afterBytes: 96,
    });
    expect(calls.map((c) => c[0])).toEqual(["strip", "codesign"]);
    expect(calls[0]!.slice(0, 3)).toEqual(["strip", "-x", "-o"]);
    expect(calls[1]).toEqual([
      "codesign",
      "--force",
      "--sign",
      "-",
      "--identifier",
      "node",
      binary,
    ]);
    expect(hasMachoCodeSignature(await readFile(binary))).toBe(true);
  });

  it("runs strip --strip-unneeded on native Linux ELF binaries", async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, "node");
    await writeFile(binary, makeElfHeader(0x3e, 300));

    const calls: string[][] = [];
    const result = await stripNodeBinary(binary, {
      hostPlatform: "linux",
      hostArch: "x64",
      env: {},
      runCommand: (command, args) => {
        calls.push([command, ...args]);
        if (args[0] === "--version")
          return { status: 0, stdout: "", stderr: "" };
        const outIndex = args.indexOf("-o");
        writeFileSync(args[outIndex + 1]!, makeElfHeader(0x3e, 60));
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(result).toMatchObject({
      stripped: true,
      format: "elf",
      tool: "strip",
      beforeBytes: 324,
      afterBytes: 84,
    });
    expect(
      calls.some(
        (c) => c[0] === "strip" && c[1] === "--strip-unneeded" && c[2] === "-o",
      ),
    ).toBe(true);
  });

  it("never leaves a Mach-O binary unsigned when cross-stripping on Linux", async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, "node");
    const original = makeMachoBuffer(true, 200);
    await writeFile(binary, original);

    // Without llvm-strip / rcodesign, binary stays untouched.
    const skipped = await stripNodeBinary(binary, {
      hostPlatform: "linux",
      hostArch: "x64",
      env: {},
      runCommand: () => ({
        error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
        status: null,
        stdout: "",
        stderr: "",
      }),
    });
    expect(skipped).toEqual({
      stripped: false,
      reason: "no-macho-strip-and-signer",
    });
    expect((await readFile(binary)).equals(original)).toBe(true);

    // With both llvm-strip and rcodesign producing a smaller signed Mach-O,
    // atomic replacement succeeds.
    const stripped = await stripNodeBinary(binary, {
      hostPlatform: "linux",
      hostArch: "x64",
      env: { RCODESIGN: "/opt/rcodesign" },
      runCommand: (command, args) => {
        if (args[0] === "--version")
          return { status: 0, stdout: "", stderr: "" };
        if (command === "llvm-strip") {
          const outIndex = args.indexOf("-o");
          writeFileSync(args[outIndex + 1]!, makeMachoBuffer(false, 40));
          return { status: 0, stdout: "", stderr: "" };
        }
        if (command === "/opt/rcodesign" && args[0] === "sign") {
          writeFileSync(args[1]!, makeMachoBuffer(true, 48));
          return { status: 0, stdout: "", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
    });
    expect(stripped).toMatchObject({
      stripped: true,
      format: "macho",
      tool: "llvm-strip",
    });
    expect(hasMachoCodeSignature(await readFile(binary))).toBe(true);
  });

  it("strips a real compiled native executable and keeps it runnable", async ({
    skip,
  }) => {
    if (process.platform === "win32") skip();
    const compiler = spawnSync("cc", ["--version"], { encoding: "utf8" });
    if (compiler.error || compiler.status !== 0) skip();

    const dir = await makeTempDir("strip-real-");
    const source = path.join(dir, "hello.c");
    const binary = path.join(dir, "hello");
    await writeFile(
      source,
      '#include <stdio.h>\nstatic int local_helper(void) { return 42; }\nint main(void) { printf("ok:%d\\n", local_helper()); return 0; }\n',
    );
    const compiled = spawnSync("cc", ["-g", "-O0", source, "-o", binary], {
      encoding: "utf8",
    });
    expect(compiled.status).toBe(0);
    const before = (await stat(binary)).size;

    const result = await stripNodeBinary(binary);
    expect(result.stripped).toBe(true);
    expect((await stat(binary)).size).toBeLessThan(before);

    const executed = spawnSync(binary, [], { encoding: "utf8" });
    expect(executed.status).toBe(0);
    expect(executed.stdout.trim()).toBe("ok:42");
  });
});
