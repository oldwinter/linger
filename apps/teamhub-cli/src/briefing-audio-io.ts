import type { components as BriefingWireComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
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
  return reader.localPath(trimmed);
}

function assertNoProtectedPathSegments(
  candidatePath: string,
  displayLabel: string,
): void {
  const segments = path.resolve(candidatePath).split(/[\\/]/u);
  if (segments.some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to write protected path ${displayLabel}; choose another path with -o.`,
    );
  }
}

async function ensureSafeAudioDirectory(dirPath: string): Promise<string> {
  const resolvedDir = path.resolve(dirPath);
  assertNoProtectedPathSegments(resolvedDir, dirPath);

  const missingSegments: string[] = [];
  let probe = resolvedDir;
  while (true) {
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
      break;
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

  let cursor = probe;
  for (const seg of missingSegments) {
    if (isExcludedPublicationEntry(seg)) {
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
  return canonicalDir;
}

export async function ensureBriefingOutputDirectory(
  requestedDir: string,
): Promise<string> {
  await ensureSafeAudioDirectory(requestedDir);
  return path.resolve(requestedDir);
}

/**
 * Saves synthesized or downloaded audio bytes without traversing symbolic links,
 * targeting protected dotfiles, or overwriting existing files.
 */
export async function saveBriefingAudioFile(
  requestedPath: string,
  bytes: Uint8Array,
): Promise<{ readonly outputPath: string; readonly bytesWritten: number }> {
  const resolvedTarget = path.resolve(requestedPath);
  assertNoProtectedPathSegments(resolvedTarget, requestedPath);

  const baseName = path.basename(resolvedTarget);
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    isExcludedPublicationEntry(baseName)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write protected filename ${baseName || requestedPath}; choose another path with -o.`,
    );
  }

  const canonicalParent = await ensureSafeAudioDirectory(
    path.dirname(resolvedTarget),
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

export async function readBriefingWavClip(
  resolvedPath: string,
): Promise<{ readonly base64: string; readonly byteLength: number }> {
  let info;
  try {
    info = await lstat(resolvedPath);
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
  const bytes = await readFile(resolvedPath);
  if (
    bytes.byteLength < MIN_TRANSCRIBE_WAV_BYTES ||
    bytes.byteLength > MAX_TRANSCRIBE_WAV_BYTES
  ) {
    throw new CliError(
      "invalid_input",
      `Audio clip must be between ${MIN_TRANSCRIBE_WAV_BYTES} bytes and 10 MiB.`,
    );
  }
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
