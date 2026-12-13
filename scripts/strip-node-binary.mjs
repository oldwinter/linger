import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { machoSigned } from "./native-binary-helpers.mjs";

const MACHO_MAGICS = new Set([
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
]);

/**
 * Classifies an executable from its first 20 bytes so test fixtures (shell
 * scripts) and Windows PE binaries are cleanly skipped.
 */
export function detectExecutableFormat(header) {
  if (!header || header.length < 4) return { format: "unknown" };
  if (header[0] === 0x4d && header[1] === 0x5a) return { format: "pe" };
  if (
    header[0] === 0x7f &&
    header[1] === 0x45 &&
    header[2] === 0x4c &&
    header[3] === 0x46
  ) {
    let arch = "other";
    if (header.length >= 20) {
      const littleEndian = header[5] === 1;
      const machine = littleEndian
        ? header.readUInt16LE(18)
        : header.readUInt16BE(18);
      if (machine === 0x3e) arch = "x64";
      else if (machine === 0xb7) arch = "arm64";
    }
    return { format: "elf", arch };
  }
  const magic = header.readUInt32LE(0);
  if (MACHO_MAGICS.has(magic)) return { format: "macho" };
  return { format: "unknown" };
}

/** Whether a 64-bit Mach-O buffer carries an LC_CODE_SIGNATURE load command. */
export const hasMachoCodeSignature = machoSigned;

async function readHeader(filePath, length = 20) {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function defaultRunCommand(command, args, env) {
  return spawnSync(command, args, {
    windowsHide: true,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

function commandAvailable(command, runCommand, env) {
  const probe = runCommand(command, ["--version"], env);
  if (probe.error?.code === "ENOENT") return false;
  // Apple's /usr/bin/strip prints usage to stderr and exits non-zero on
  // --version, which still proves the executable exists.
  return !probe.error;
}

function elfStripCandidates(targetArch, hostPlatform, hostArch) {
  const candidates = [];
  if (hostPlatform === "linux") {
    if (targetArch === hostArch) candidates.push("strip");
    else if (targetArch === "arm64") candidates.push("aarch64-linux-gnu-strip");
    else if (targetArch === "x64") candidates.push("x86_64-linux-gnu-strip");
    candidates.push("llvm-strip");
  } else if (hostPlatform === "darwin") {
    candidates.push("llvm-strip");
  }
  return candidates;
}

/**
 * Strips local/unneeded symbols from an extracted Unix Node.js binary before
 * any outer packaging codesign step:
 * - macOS Mach-O on darwin hosts: `strip -x` followed by deterministic ad-hoc
 *   `codesign --force --sign - --identifier <basename>` so Apple silicon can
 *   execute the binary immediately and packaging's later `rcodesign` replaces
 *   the ad-hoc signature cleanly.
 * - macOS Mach-O on Linux hosts: strips only when both `llvm-strip` and
 *   `rcodesign` are available and verified to produce a smaller signed Mach-O;
 *   never leaves an invalidated code signature.
 * - Linux ELF: `strip --strip-unneeded` (preserving `.dynsym` for native
 *   `.node` N-API addons).
 * - Windows PE and non-native test fixtures: skipped untouched.
 */
export async function stripNodeBinary(
  binaryPath,
  {
    hostPlatform = process.platform,
    hostArch = process.arch,
    env = process.env,
    runCommand = defaultRunCommand,
  } = {},
) {
  if (env.LINGER_SKIP_NODE_STRIP === "1") {
    return { stripped: false, reason: "skipped-by-env" };
  }
  const detected = detectExecutableFormat(await readHeader(binaryPath));
  if (detected.format === "pe") {
    return { stripped: false, reason: "windows-pe" };
  }
  if (detected.format === "unknown") {
    return { stripped: false, reason: "not-native-binary" };
  }

  const beforeBytes = (await stat(binaryPath)).size;
  // Keep the exact basename (for example `node`) inside a temporary sibling
  // directory so ad-hoc code signers derive a deterministic identifier.
  const tempDir = await mkdtemp(path.join(path.dirname(binaryPath), ".strip-"));
  const tempPath = path.join(tempDir, path.basename(binaryPath));

  try {
    if (detected.format === "macho") {
      if (hostPlatform === "darwin") {
        const stripped = runCommand(
          "strip",
          ["-x", "-o", tempPath, binaryPath],
          env,
        );
        if (stripped.error || stripped.status !== 0) {
          throw new Error(
            `strip -x failed for ${binaryPath}: ${stripped.stderr || stripped.error?.message || String(stripped.status)}`,
          );
        }
        await chmod(tempPath, 0o755);
        await rename(tempPath, binaryPath);
        const signed = runCommand(
          "codesign",
          [
            "--force",
            "--sign",
            "-",
            "--identifier",
            path.basename(binaryPath),
            binaryPath,
          ],
          env,
        );
        if (signed.error || signed.status !== 0) {
          throw new Error(
            `codesign failed after stripping ${binaryPath}: ${signed.stderr || signed.error?.message || String(signed.status)}`,
          );
        }
        const afterBytes = (await stat(binaryPath)).size;
        return {
          stripped: true,
          format: "macho",
          tool: "strip",
          beforeBytes,
          afterBytes,
        };
      }
      if (hostPlatform === "linux") {
        const rcodesign = env.RCODESIGN?.trim() || "rcodesign";
        if (
          !commandAvailable("llvm-strip", runCommand, env) ||
          !commandAvailable(rcodesign, runCommand, env)
        ) {
          return { stripped: false, reason: "no-macho-strip-and-signer" };
        }
        const stripped = runCommand(
          "llvm-strip",
          ["-x", "-o", tempPath, binaryPath],
          env,
        );
        if (stripped.error || stripped.status !== 0) {
          return { stripped: false, reason: "cross-strip-unsupported" };
        }
        const signed = runCommand(rcodesign, ["sign", tempPath], env);
        if (signed.error || signed.status !== 0) {
          return { stripped: false, reason: "cross-resign-unsupported" };
        }
        const candidateBytes = await readFile(tempPath);
        if (
          candidateBytes.length >= beforeBytes ||
          !hasMachoCodeSignature(candidateBytes)
        ) {
          return { stripped: false, reason: "cross-strip-unverified" };
        }
        await chmod(tempPath, 0o755);
        await rename(tempPath, binaryPath);
        return {
          stripped: true,
          format: "macho",
          tool: "llvm-strip",
          beforeBytes,
          afterBytes: candidateBytes.length,
        };
      }
      return { stripped: false, reason: "unsupported-host" };
    }

    // ELF
    const candidates = elfStripCandidates(
      detected.arch,
      hostPlatform,
      hostArch,
    );
    const nativeElf = hostPlatform === "linux" && detected.arch === hostArch;
    for (const tool of candidates) {
      if (!commandAvailable(tool, runCommand, env)) continue;
      const result = runCommand(
        tool,
        ["--strip-unneeded", "-o", tempPath, binaryPath],
        env,
      );
      if (!result.error && result.status === 0) {
        await chmod(tempPath, 0o755);
        await rename(tempPath, binaryPath);
        const afterBytes = (await stat(binaryPath)).size;
        return {
          stripped: true,
          format: "elf",
          tool,
          beforeBytes,
          afterBytes,
        };
      }
      await rm(tempPath, { force: true });
      if (nativeElf && tool === "strip") {
        throw new Error(
          `strip --strip-unneeded failed for ${binaryPath}: ${result.stderr || result.error?.message || String(result.status)}`,
        );
      }
    }
    if (nativeElf) {
      throw new Error(
        `No ELF strip tool (strip or llvm-strip) available on Linux host for ${binaryPath}`,
      );
    }
    return { stripped: false, reason: "no-cross-strip-tool" };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
