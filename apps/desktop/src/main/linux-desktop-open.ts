import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { isBlockedExecutableFile } from "@linger/service-kit/executable-artifact";

import { isPathWithinRoot } from "./local-models-storage.js";
import { hasControlChars } from "./navigation.js";
import { sanitizeXdgEnv } from "./open-url.js";

const MAX_LINUX_OPEN_TARGET_LENGTH = 8192;
const DEFAULT_WAIT_MS = 5000;

const DANGEROUS_BUNDLE_EXTENSIONS = new Set([
  ".action",
  ".app",
  ".bundle",
  ".kext",
  ".mpkg",
  ".pkg",
  ".plugin",
  ".prefpane",
  ".service",
  ".sparsebundle",
  ".workflow",
  ".xpc",
]);

const EXTRA_DANGEROUS_LEAF_EXTENSIONS = new Set([
  ...DANGEROUS_BUNDLE_EXTENSIONS,
  ".dylib",
  ".htm",
  ".html",
  ".so",
  ".svg",
  ".xhtml",
]);

export interface LinuxXdgOpenOptions {
  readonly command?: string;
  readonly waitMs?: number;
  readonly allowedRoots?: readonly string[];
}

export interface SanitizedObsidianOpenPathUri {
  readonly uri: string;
  readonly statPath: string;
}

function stripTrailingPosixSlashes(normalizedPath: string): string {
  if (normalizedPath.length <= 1) return normalizedPath;
  return normalizedPath.replace(/\/+$/u, "") || "/";
}

function normalizedSegmentExtension(segment: string): string {
  const cleaned = segment.trim().replace(/[. ]+$/u, "");
  const dot = cleaned.lastIndexOf(".");
  if (dot <= 0) {
    return cleaned.startsWith(".") && cleaned.length > 1
      ? cleaned.toLowerCase()
      : "";
  }
  if (dot >= cleaned.length - 1) return "";
  return cleaned.slice(dot).toLowerCase();
}

function validateSafePosixPath(
  target: string,
  label: string,
): { readonly statPath: string; readonly segments: readonly string[] } {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.length > MAX_LINUX_OPEN_TARGET_LENGTH ||
    hasControlChars(target)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  if (target.startsWith("-")) {
    throw new Error(`Refusing option-like ${label}`);
  }
  if (target.startsWith("\\\\") || target.startsWith("//")) {
    throw new Error(`Refusing network UNC ${label}`);
  }
  if (!target.startsWith("/") || target.includes("\\")) {
    throw new Error(`Refusing non-POSIX or relative ${label}`);
  }
  const rawSegments = target.split("/").filter(Boolean);
  if (
    rawSegments.length === 0 ||
    rawSegments.includes("..") ||
    rawSegments.includes(".")
  ) {
    throw new Error(`Refusing unsafe ${label}`);
  }
  for (const segment of rawSegments) {
    const ext = normalizedSegmentExtension(segment);
    if (ext && DANGEROUS_BUNDLE_EXTENSIONS.has(ext)) {
      throw new Error(`Refusing dangerous bundle segment in ${label}`);
    }
  }
  const normalized = path.posix.normalize(target);
  const statPath = stripTrailingPosixSlashes(normalized);
  if (statPath === "/") {
    throw new Error(`Refusing root path for ${label}`);
  }
  return { statPath, segments: rawSegments };
}

async function assertWithinAllowedRoots(
  safeResolved: string,
  allowedRoots: readonly string[] | undefined,
  label: string,
): Promise<void> {
  if (allowedRoots === undefined) return;
  for (const rawRoot of allowedRoots) {
    let rootStatPath: string;
    try {
      ({ statPath: rootStatPath } = validateSafePosixPath(
        rawRoot,
        `allowed root for ${label}`,
      ));
    } catch {
      continue;
    }
    let canonicalRoot: string;
    try {
      const resolvedRoot = await realpath(rootStatPath);
      ({ statPath: canonicalRoot } = validateSafePosixPath(
        resolvedRoot,
        `allowed root for ${label}`,
      ));
      const rootInfo = await lstat(canonicalRoot);
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    if (isPathWithinRoot(canonicalRoot, safeResolved, "linux")) {
      return;
    }
  }
  throw new Error(`Refusing ${label} outside allowed roots`);
}

function assertSafeLeafNotDangerous(leaf: string, label: string): void {
  if (isBlockedExecutableFile(leaf, undefined, "linux")) {
    throw new Error(`Refusing executable ${label}`);
  }
  const ext = normalizedSegmentExtension(leaf);
  if (ext && EXTRA_DANGEROUS_LEAF_EXTENSIONS.has(ext)) {
    throw new Error(`Refusing dangerous file type for ${label}`);
  }
}

/**
 * Validates and normalizes an absolute POSIX path for launching a regular
 * non-executable artifact file on Linux via `xdg-open`.
 */
export function sanitizeLinuxArtifactFilePath(filePath: string): string {
  const { statPath, segments } = validateSafePosixPath(
    filePath,
    "Linux artifact file target",
  );
  const leaf = segments[segments.length - 1]!;
  assertSafeLeafNotDangerous(leaf, "Linux artifact file target");
  return statPath;
}

function sanitizeLinuxDirectoryPath(dirPath: string): string {
  const { statPath, segments } = validateSafePosixPath(
    dirPath,
    "Obsidian vault directory target",
  );
  const leaf = segments[segments.length - 1]!;
  assertSafeLeafNotDangerous(leaf, "Obsidian vault directory target");
  return statPath;
}

/**
 * Strictly validates an `obsidian://open?path=<absolute-posix-dir>` URI so
 * only canonical local directory launches for Obsidian are accepted on Linux.
 */
export function sanitizeObsidianOpenPathUri(
  rawUri: string,
): SanitizedObsidianOpenPathUri {
  if (
    typeof rawUri !== "string" ||
    rawUri.length === 0 ||
    rawUri.length > MAX_LINUX_OPEN_TARGET_LENGTH ||
    hasControlChars(rawUri) ||
    rawUri !== rawUri.trim()
  ) {
    throw new Error("Invalid Obsidian URI");
  }
  if (rawUri.startsWith("-")) {
    throw new Error("Refusing option-like Obsidian URI");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new Error("Invalid Obsidian URI");
  }
  if (
    parsed.protocol !== "obsidian:" ||
    parsed.hostname !== "open" ||
    parsed.host !== "open" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.pathname !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("Refusing unsupported Obsidian URI");
  }
  if (!parsed.search.startsWith("?path=") || parsed.search.includes("&")) {
    throw new Error("Refusing unsupported Obsidian URI query");
  }
  const entries = [...parsed.searchParams.entries()];
  if (entries.length !== 1 || entries[0]?.[0] !== "path") {
    throw new Error("Refusing unsupported Obsidian URI query");
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.search.slice("?path=".length));
  } catch {
    throw new Error("Invalid percent-encoding in Obsidian URI");
  }
  const statPath = sanitizeLinuxDirectoryPath(decodedPath);
  return {
    uri: `obsidian://open?path=${encodeURIComponent(statPath)}`,
    statPath,
  };
}

async function spawnXdgOpen(
  target: string,
  options: LinuxXdgOpenOptions = {},
): Promise<void> {
  const waitMs =
    typeof options.waitMs === "number" &&
    Number.isFinite(options.waitMs) &&
    options.waitMs >= 0
      ? options.waitMs
      : DEFAULT_WAIT_MS;
  // xdg-open rejects `--` as an unexpected option; callers guarantee `target`
  // begins with `/` or `obsidian://open?path=` so option parsing cannot trigger.
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const child = spawn(options.command ?? "xdg-open", [target], {
      detached: true,
      stdio: "ignore",
      shell: false,
      env: sanitizeXdgEnv(),
      windowsHide: true,
    });
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.unref();
      finish();
    }, waitMs);
    timer.unref?.();
    child.on("error", (error) => {
      finish(error);
    });
    child.once("exit", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(`xdg-open exited with ${code ?? signal}`));
    });
  });
}

/**
 * Opens a validated, non-symlink, non-executable regular artifact file on Linux
 * via `xdg-open` with a sanitized child environment.
 */
export async function openSafeArtifactFileWithXdg(
  filePath: string,
  options: LinuxXdgOpenOptions = {},
): Promise<void> {
  const statPath = sanitizeLinuxArtifactFilePath(filePath);
  const info = await lstat(statPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("Refusing non-regular-file Linux xdg-open target");
  }
  if ((info.mode & 0o111) !== 0) {
    throw new Error("Refusing executable Linux xdg-open target");
  }
  const resolved = await realpath(statPath);
  const safeResolved = sanitizeLinuxArtifactFilePath(resolved);
  if (safeResolved !== statPath) {
    throw new Error("Refusing symlinked ancestor in Linux xdg-open target");
  }
  await assertWithinAllowedRoots(
    safeResolved,
    options.allowedRoots,
    "Linux artifact file target",
  );
  const resolvedInfo = await lstat(safeResolved);
  if (resolvedInfo.isSymbolicLink() || !resolvedInfo.isFile()) {
    throw new Error("Refusing non-regular-file Linux xdg-open target");
  }
  if ((resolvedInfo.mode & 0o111) !== 0) {
    throw new Error("Refusing executable Linux xdg-open target");
  }
  await spawnXdgOpen(safeResolved, options);
}

/**
 * Opens a strictly allowlisted `obsidian://open?path=<dir>` URI on Linux via
 * `xdg-open` after verifying the target path is a real, non-symlink directory.
 */
export async function openObsidianPathWithXdg(
  rawUri: string,
  options: LinuxXdgOpenOptions = {},
): Promise<void> {
  const { statPath } = sanitizeObsidianOpenPathUri(rawUri);
  const info = await lstat(statPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Refusing non-directory Obsidian vault path");
  }
  const resolved = await realpath(statPath);
  const safeResolved = sanitizeLinuxDirectoryPath(resolved);
  if (safeResolved !== statPath) {
    throw new Error("Refusing symlinked ancestor in Obsidian vault path");
  }
  await assertWithinAllowedRoots(
    safeResolved,
    options.allowedRoots,
    "Obsidian vault path",
  );
  const resolvedInfo = await lstat(safeResolved);
  if (resolvedInfo.isSymbolicLink() || !resolvedInfo.isDirectory()) {
    throw new Error("Refusing non-directory Obsidian vault path");
  }
  const canonicalUri = `obsidian://open?path=${encodeURIComponent(safeResolved)}`;
  await spawnXdgOpen(canonicalUri, options);
}
