import type { components as BriefingWireComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  CommandArguments,
  CommandInputReader,
} from "./command-definition.js";
import { option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { isExcludedPublicationEntry } from "./files/publication-filter.js";
import { operationHeaders, type TeamHubHttpClient } from "./http-client.js";
import { invalidFlag, usageError } from "./input-issues.js";

export type BriefingSchemas = BriefingWireComponents["schemas"];

export const BRIEFING_MUTATION_UNAVAILABLE_IN_TASK =
  "Voice Briefing and Local Speech write actions are unavailable inside a Task context; ask your Sponsor's AnotherMe in its Meta chat instead.";

const MAX_TRANSCRIBE_WAV_BYTES = 10 * 1024 * 1024;
const MIN_TRANSCRIBE_WAV_BYTES = 44;

export const briefingLine = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

export function parseBriefingInt(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/u.test(trimmed)) {
    throw invalidFlag(flag, "invalid_type", "Expected an integer.");
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `Expected an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

export function parseBriefingFloat(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!trimmed || !Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `Expected a number between ${min} and ${max}.`,
    );
  }
  return parsed;
}

export function parseBooleanFlagPair(
  args: CommandArguments,
  trueFlag: string,
  falseFlag: string,
): boolean | undefined {
  const hasTrue = args.options[trueFlag] !== undefined;
  const hasFalse = args.options[falseFlag] !== undefined;
  if (hasTrue && hasFalse) {
    throw usageError(`Pass either ${trueFlag} or ${falseFlag}, not both.`);
  }
  if (hasTrue) return true;
  if (hasFalse) return false;
  return undefined;
}

export function parseBriefingRationale(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || [...trimmed].length > 240) {
    throw invalidFlag(
      "--rationale",
      "out_of_range",
      "Rationale must be 1 to 240 characters.",
    );
  }
  return trimmed;
}

export function parseBriefingOutputOption(
  args: CommandArguments,
  reader: CommandInputReader,
  required: boolean,
): string | undefined {
  const shortOut = option(args, "-o");
  const longOut = option(args, "--output");
  if (shortOut !== undefined && longOut !== undefined) {
    throw usageError("Pass either -o or --output, not both.");
  }
  const raw = longOut ?? shortOut;
  const flag = longOut !== undefined ? "--output" : "-o";
  if (raw === undefined) {
    if (required) {
      throw invalidFlag(
        "--output",
        "missing",
        "Specify a destination path with -o or --output.",
      );
    }
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(flag, "missing", "Output path must not be empty.");
  }
  const resolved = reader.localPath(trimmed);
  assertNoProtectedPathSegments(resolved, trimmed);
  assertInsideWorkspace(resolved, reader.cwd, trimmed);
  return resolved;
}

const EXTRA_PROTECTED_BRIEFING_SEGMENTS = new Set([
  ".aws",
  ".kube",
  ".docker",
  ".azure",
  ".lingerx",
]);

function isProtectedBriefingSegment(segment: string): boolean {
  if (isExcludedPublicationEntry(segment)) {
    return true;
  }
  const normalized = segment
    .trim()
    .toLowerCase()
    .replace(/[ .]+$/u, "");
  return EXTRA_PROTECTED_BRIEFING_SEGMENTS.has(normalized);
}

function assertNoProtectedPathSegments(
  candidatePath: string,
  displayLabel: string,
): void {
  if (candidatePath.includes("\0")) {
    throw new CliError(
      "invalid_input",
      `Refusing to access path containing NUL byte: ${displayLabel}.`,
    );
  }
  const segments = path.resolve(candidatePath).split(/[\\/]/u);
  if (segments.some(isProtectedBriefingSegment)) {
    throw new CliError(
      "invalid_input",
      `Refusing to access protected path ${displayLabel}; choose another path inside the workspace.`,
    );
  }
}

function assertInsideWorkspace(
  candidatePath: string,
  workspaceRoot: string | undefined,
  displayLabel: string,
): void {
  if (!workspaceRoot) return;
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new CliError(
      "invalid_input",
      `Refusing to access path outside workspace: ${displayLabel}.`,
    );
  }
}

async function isDarwinSystemRootSymlink(candidate: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const normalized = path.resolve(candidate);
  if (normalized !== "/var" && normalized !== "/tmp" && normalized !== "/etc") {
    return false;
  }
  try {
    const target = await readlink(normalized);
    return (
      target === `private${normalized}` || target === `/private${normalized}`
    );
  } catch {
    return false;
  }
}

/**
 * Walks every existing ancestor directory from workspaceRoot (or filesystem
 * root when workspaceRoot is omitted) down to dirPath with lstat and refuses
 * any symbolic link ancestor.
 */
async function assertNoSymlinkAncestors(
  dirPath: string,
  workspaceRoot?: string,
): Promise<void> {
  const resolvedDir = path.resolve(dirPath);
  let startRoot: string;
  if (workspaceRoot) {
    const resolvedRoot = path.resolve(workspaceRoot);
    assertInsideWorkspace(resolvedDir, resolvedRoot, dirPath);
    startRoot = resolvedRoot;
  } else {
    startRoot = path.parse(resolvedDir).root;
  }

  const rel = path.relative(startRoot, resolvedDir);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = startRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const info = await lstat(cursor);
    if (info.isSymbolicLink()) {
      if (!workspaceRoot && (await isDarwinSystemRootSymlink(cursor))) {
        continue;
      }
      throw new CliError(
        "invalid_input",
        `Refusing to traverse symbolic link directory: ${cursor}.`,
      );
    }
    if (!info.isDirectory()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along path: ${cursor}.`,
      );
    }
  }
}

async function ensureSafeAudioDirectory(
  dirPath: string,
  workspaceRoot?: string,
): Promise<string> {
  const resolvedDir = path.resolve(dirPath);
  assertNoProtectedPathSegments(resolvedDir, dirPath);
  assertInsideWorkspace(resolvedDir, workspaceRoot, dirPath);

  const missingSegments: string[] = [];
  let probe = resolvedDir;
  let existingAncestor: string | undefined;
  while (existingAncestor === undefined) {
    try {
      const info = await lstat(probe);
      if (info.isSymbolicLink()) {
        throw new CliError(
          "invalid_input",
          `Refusing to write through symbolic link directory: ${probe}.`,
        );
      }
      if (!info.isDirectory()) {
        throw new CliError(
          "invalid_input",
          `Expected directory along destination path: ${probe}.`,
        );
      }
      existingAncestor = probe;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        throw error;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new CliError(
          "invalid_input",
          `Destination parent directory does not exist: ${resolvedDir}.`,
        );
      }
      missingSegments.unshift(path.basename(probe));
      probe = parent;
    }
  }

  // Verify every ancestor directory from workspace/filesystem root down to
  // existingAncestor so a nested directory under a symlinked parent cannot escape.
  await assertNoSymlinkAncestors(existingAncestor, workspaceRoot);

  let cursor = existingAncestor;
  for (const seg of missingSegments) {
    if (isProtectedBriefingSegment(seg)) {
      throw new CliError(
        "invalid_input",
        `Refusing to create protected directory segment ${seg}.`,
      );
    }
    cursor = path.join(cursor, seg);
    try {
      await mkdir(cursor, { recursive: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
        throw error;
      }
    }
    const created = await lstat(cursor);
    if (created.isSymbolicLink()) {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link directory: ${cursor}.`,
      );
    }
    if (!created.isDirectory()) {
      throw new CliError(
        "invalid_input",
        `Expected directory along destination path: ${cursor}.`,
      );
    }
  }

  const canonicalDir = await realpath(resolvedDir);
  assertNoProtectedPathSegments(canonicalDir, dirPath);
  if (workspaceRoot) {
    const canonicalRoot = await realpath(path.resolve(workspaceRoot));
    assertInsideWorkspace(canonicalDir, canonicalRoot, dirPath);
  }
  return canonicalDir;
}

export async function ensureBriefingOutputDirectory(
  requestedDir: string,
  workspaceRoot?: string,
): Promise<string> {
  await ensureSafeAudioDirectory(requestedDir, workspaceRoot);
  return path.resolve(requestedDir);
}

/**
 * Validates that a briefing CLI input file path stays strictly inside the
 * workspace, never targets protected dotfiles, and traverses zero symbolic links.
 */
export async function assertSafeBriefingInputPath(
  rawSource: string,
  reader: CommandInputReader,
  flag: string,
): Promise<string> {
  const trimmed = rawSource.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw invalidFlag(flag, "invalid_value", "Input file path is invalid.");
  }
  if (trimmed === "-") {
    return "-";
  }
  const resolved = reader.localPath(trimmed);
  assertNoProtectedPathSegments(resolved, trimmed);
  assertInsideWorkspace(resolved, reader.cwd, trimmed);
  await assertNoSymlinkAncestors(path.dirname(resolved), reader.cwd);
  let info;
  try {
    info = await lstat(resolved);
  } catch {
    throw new CliError(
      "invalid_input",
      `Input file was not found: ${trimmed}.`,
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError(
      "invalid_input",
      `Input path must be a regular local file without symlinks: ${trimmed}.`,
    );
  }
  const canonical = await realpath(resolved);
  assertNoProtectedPathSegments(canonical, trimmed);
  const canonicalRoot = await realpath(path.resolve(reader.cwd));
  assertInsideWorkspace(canonical, canonicalRoot, trimmed);
  return resolved;
}

/**
 * Saves synthesized or downloaded audio bytes without traversing symbolic links,
 * targeting protected dotfiles, or overwriting existing files.
 */
export async function saveBriefingAudioFile(
  requestedPath: string,
  bytes: Uint8Array,
  workspaceRoot?: string,
): Promise<{ readonly outputPath: string; readonly bytesWritten: number }> {
  const resolvedTarget = path.resolve(requestedPath);
  assertNoProtectedPathSegments(resolvedTarget, requestedPath);
  assertInsideWorkspace(resolvedTarget, workspaceRoot, requestedPath);

  const baseName = path.basename(resolvedTarget);
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    isProtectedBriefingSegment(baseName)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write protected filename ${baseName || requestedPath}; choose another path with -o.`,
    );
  }

  const canonicalParent = await ensureSafeAudioDirectory(
    path.dirname(resolvedTarget),
    workspaceRoot,
  );
  const canonicalTarget = path.join(canonicalParent, baseName);
  assertNoProtectedPathSegments(canonicalTarget, requestedPath);

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);

  let handle;
  try {
    handle = await open(canonicalTarget, openFlags, 0o644);
    await handle.writeFile(bytes);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      throw new CliError(
        "invalid_input",
        `${resolvedTarget} already exists; choose a new path with -o.`,
      );
    }
    if (code === "ELOOP") {
      throw new CliError(
        "invalid_input",
        `Refusing to write through symbolic link: ${resolvedTarget}.`,
      );
    }
    throw new CliError(
      "invalid_input",
      `Could not write audio file to ${resolvedTarget}.`,
    );
  } finally {
    await handle?.close();
  }
  return { outputPath: resolvedTarget, bytesWritten: bytes.byteLength };
}

function assertWavHeader(bytes: Uint8Array, displayPath: string): void {
  if (
    bytes.byteLength < 12 ||
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "RIFF" ||
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") !== "WAVE"
  ) {
    throw new CliError(
      "invalid_input",
      `Audio clip is not a valid WAV file (missing RIFF/WAVE header): ${displayPath}.`,
    );
  }
}

export async function readBriefingWavClip(
  resolvedPath: string,
  workspaceRoot?: string,
): Promise<{ readonly base64: string; readonly byteLength: number }> {
  const normalizedPath = path.resolve(resolvedPath);
  assertNoProtectedPathSegments(normalizedPath, resolvedPath);
  assertInsideWorkspace(normalizedPath, workspaceRoot, resolvedPath);
  await assertNoSymlinkAncestors(path.dirname(normalizedPath), workspaceRoot);

  let info;
  try {
    info = await lstat(normalizedPath);
  } catch {
    throw new CliError(
      "invalid_input",
      `Audio clip file was not found: ${resolvedPath}.`,
    );
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError(
      "invalid_input",
      `Audio clip must be a regular local file: ${resolvedPath}.`,
    );
  }
  if (
    info.size < MIN_TRANSCRIBE_WAV_BYTES ||
    info.size > MAX_TRANSCRIBE_WAV_BYTES
  ) {
    throw new CliError(
      "invalid_input",
      `Audio clip must be between ${MIN_TRANSCRIBE_WAV_BYTES} bytes and 10 MiB.`,
    );
  }
  const canonicalPath = await realpath(normalizedPath);
  assertNoProtectedPathSegments(canonicalPath, resolvedPath);
  if (workspaceRoot) {
    const canonicalRoot = await realpath(path.resolve(workspaceRoot));
    assertInsideWorkspace(canonicalPath, canonicalRoot, resolvedPath);
  }

  let handle;
  let bytes: Buffer;
  try {
    handle = await open(
      canonicalPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    bytes = await handle.readFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      throw new CliError(
        "invalid_input",
        `Refusing to read audio clip through symbolic link: ${resolvedPath}.`,
      );
    }
    throw new CliError(
      "invalid_input",
      `Could not read audio clip file: ${resolvedPath}.`,
    );
  } finally {
    await handle?.close();
  }
  if (
    bytes.byteLength < MIN_TRANSCRIBE_WAV_BYTES ||
    bytes.byteLength > MAX_TRANSCRIBE_WAV_BYTES
  ) {
    throw new CliError(
      "invalid_input",
      `Audio clip must be between ${MIN_TRANSCRIBE_WAV_BYTES} bytes and 10 MiB.`,
    );
  }
  assertWavHeader(bytes, resolvedPath);
  return {
    base64: bytes.toString("base64"),
    byteLength: bytes.byteLength,
  };
}

export function parseHeaderInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export function parseHeaderFloat(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function decodeBase64UrlHeader(raw: string | null): string {
  if (!raw) return "";
  try {
    return Buffer.from(raw.trim(), "base64url").toString("utf8");
  } catch {
    return "";
  }
}

export async function downloadBriefingChapterWav(
  client: TeamHubHttpClient,
  briefingId: string,
  chapterIndex: number,
  outputPath: string,
): Promise<{
  readonly outputPath: string;
  readonly bytesWritten: number;
  readonly contentType: string;
}> {
  const query = new URLSearchParams({
    briefing_id: briefingId,
    chapter_index: String(chapterIndex),
  }).toString();
  const response = await client.request(
    `/api/agent/v1/briefing/audio?${query}`,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  const saved = await saveBriefingAudioFile(outputPath, bytes);
  const contentType =
    (response.headers.get("content-type") ?? "audio/wav")
      .split(";")[0]!
      .trim() || "audio/wav";
  return {
    outputPath: saved.outputPath,
    bytesWritten: saved.bytesWritten,
    contentType,
  };
}

export async function postBriefingAudioDownload(
  client: TeamHubHttpClient,
  endpoint:
    | "/api/agent/v1/briefing/tts/speak?download=true"
    | "/api/agent/v1/briefing/dj/speak?download=true",
  body: Record<string, unknown>,
  operationId: string | undefined,
): Promise<Response> {
  return await client.request(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...operationHeaders(operationId),
    },
    body: JSON.stringify(body),
  });
}
