import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  isNonRetryableVoiceWorkerError,
  nonRetryableVoiceWorkerErrorCode,
  resolveVoiceRuntime,
} from "../../src/voice/runtime-probe.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function moduleNotFoundError(pkg = "@linger/voice-runtime"): Error {
  return Object.assign(new Error(`Cannot find package '${pkg}'`), {
    code: "ERR_MODULE_NOT_FOUND",
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveVoiceRuntime", () => {
  it("resolves standard @linger/voice-runtime/worker when present", () => {
    const dir = makeTempDir("linger-voice-pkg-");
    const entry = path.join(dir, "dist", "main.js");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, "// voice worker\n");

    const resolved = resolveVoiceRuntime(
      {},
      {
        resolveSpecifier: () => pathToFileURL(entry).href,
        homeDir: dir,
      },
    );
    expect(resolved).toEqual({
      workerEntry: entry,
      source: "package",
    });
  });

  it("returns undefined on Slim installs when package and optional voice pack are absent", () => {
    const dir = makeTempDir("linger-voice-absent-");
    const resolved = resolveVoiceRuntime(
      { LINGER_HOME: path.join(dir, ".lingerx") },
      {
        resolveSpecifier: () => {
          throw moduleNotFoundError();
        },
        homeDir: dir,
      },
    );
    expect(resolved).toBeUndefined();
  });

  it("resolves explicit LINGER_VOICE_RUNTIME_DIR when package resolution misses", () => {
    const dir = makeTempDir("linger-voice-envdir-");
    const runtimeDir = path.join(dir, "voice-runtime");
    const entry = path.join(runtimeDir, "dist", "main.js");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, "// v2 voice runtime\n");

    const resolved = resolveVoiceRuntime(
      { LINGER_VOICE_RUNTIME_DIR: runtimeDir },
      {
        resolveSpecifier: () => {
          throw moduleNotFoundError();
        },
        homeDir: dir,
      },
    );
    expect(resolved).toEqual({
      workerEntry: entry,
      source: "env_dir",
      voiceRuntimeDir: runtimeDir,
    });
  });

  it("resolves Wave 2B optional voice pack under LINGER_OPTIONAL_PACKS_DIR with extraNodePath", () => {
    const dir = makeTempDir("linger-voice-optpack-");
    const packsDir = path.join(dir, "optional-packs");
    const packNodeModules = path.join(packsDir, "voice", "node_modules");
    const pkgDir = path.join(packNodeModules, "@linger", "voice-runtime");
    const entry = path.join(pkgDir, "dist", "main.js");
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, "// optional voice pack\n");

    const resolved = resolveVoiceRuntime(
      { LINGER_OPTIONAL_PACKS_DIR: packsDir },
      {
        resolveSpecifier: () => {
          throw moduleNotFoundError();
        },
        homeDir: dir,
      },
    );
    expect(resolved).toEqual({
      workerEntry: entry,
      source: "optional_pack",
      voiceRuntimeDir: pkgDir,
      extraNodePath: packNodeModules,
    });
  });

  it("resolves optional voice pack under LINGER_HOME/optional-packs, LINGER_HOME/extensions, and default ~/.lingerx", () => {
    const dir = makeTempDir("linger-voice-homes-");
    const customHome = path.join(dir, "custom-home");
    const extNodeModules = path.join(
      customHome,
      "extensions",
      "voice",
      "node_modules",
    );
    const extPkgDir = path.join(extNodeModules, "@linger", "voice-runtime");
    const extEntry = path.join(extPkgDir, "dist", "main.js");
    mkdirSync(path.dirname(extEntry), { recursive: true });
    writeFileSync(extEntry, "// extensions voice pack\n");

    const fromExtensions = resolveVoiceRuntime(
      { LINGER_HOME: customHome },
      {
        resolveSpecifier: () => {
          throw moduleNotFoundError();
        },
        homeDir: dir,
      },
    );
    expect(fromExtensions).toEqual({
      workerEntry: extEntry,
      source: "optional_pack",
      voiceRuntimeDir: extPkgDir,
      extraNodePath: extNodeModules,
    });

    const defaultNodeModules = path.join(
      dir,
      ".lingerx",
      "optional-packs",
      "voice",
      "node_modules",
    );
    const defaultPkgDir = path.join(
      defaultNodeModules,
      "@linger",
      "voice-runtime",
    );
    const defaultEntry = path.join(defaultPkgDir, "dist", "main.js");
    mkdirSync(path.dirname(defaultEntry), { recursive: true });
    writeFileSync(defaultEntry, "// default home voice pack\n");

    const fromDefaultHome = resolveVoiceRuntime(
      {},
      {
        resolveSpecifier: () => {
          throw moduleNotFoundError();
        },
        homeDir: dir,
      },
    );
    expect(fromDefaultHome).toEqual({
      workerEntry: defaultEntry,
      source: "optional_pack",
      voiceRuntimeDir: defaultPkgDir,
      extraNodePath: defaultNodeModules,
    });
  });
});

describe("nonRetryableVoiceWorkerErrorCode", () => {
  it("classifies missing-module error codes directly and through cause chains", () => {
    for (const code of [
      "ERR_MODULE_NOT_FOUND",
      "MODULE_NOT_FOUND",
      "ERR_PACKAGE_PATH_NOT_EXPORTED",
    ]) {
      const direct = Object.assign(new Error("missing"), { code });
      expect(nonRetryableVoiceWorkerErrorCode(direct)).toBe(code);
      expect(isNonRetryableVoiceWorkerError(direct)).toBe(true);

      const wrapped = new Error("spawn failed", { cause: direct });
      expect(nonRetryableVoiceWorkerErrorCode(wrapped)).toBe(code);
      expect(isNonRetryableVoiceWorkerError(wrapped)).toBe(true);

      expect(nonRetryableVoiceWorkerErrorCode({ code })).toBe(code);
    }
  });

  it("treats transient exits and non-module errors as retryable", () => {
    for (const err of [
      { code: 1, signal: null },
      { code: null, signal: "SIGKILL" },
      Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }),
      Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
      new Error("registry unreachable"),
      "unexpected string",
      undefined,
      null,
    ]) {
      expect(nonRetryableVoiceWorkerErrorCode(err)).toBeUndefined();
      expect(isNonRetryableVoiceWorkerError(err)).toBe(false);
    }
  });
});
