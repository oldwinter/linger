import path from "node:path";

import { packageRoot } from "../paths.js";

export const promptRoot = path.join(packageRoot, "prompts", "memory");

const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const ALLOWED_MEMORY_OUTPUT_ROOTS = new Set([
  "me",
  "timeline",
  "knowledge",
  "evidence",
]);

export interface ParsedMemoryOutputPath {
  readonly agentId: string;
  readonly segments: readonly string[];
  readonly subjectRelativePath: string;
  readonly normalizedPath: string;
}

export function agentWorkspaceRoot(dataRoot: string, agentId: string): string {
  assertSafeAgentId(agentId);
  return path.join(path.resolve(dataRoot), agentId);
}

export function agentMemoryRoot(dataRoot: string, agentId: string): string {
  return path.join(agentWorkspaceRoot(dataRoot, agentId), "memory");
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertValidRelativePathFragment(
  value: string,
  kind: "output" | "file",
): void {
  if (!value) {
    throw new Error(
      kind === "output"
        ? `Memory output path is empty: ${value}`
        : `Memory file path segment is invalid: ${value}`,
    );
  }
  if (hasControlCharacters(value)) {
    throw new Error(
      kind === "output"
        ? `Memory output path contains control characters: ${value}`
        : `Memory file path segment contains control characters: ${value}`,
    );
  }
  if (
    path.isAbsolute(value) ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(value)
  ) {
    throw new Error(
      kind === "output"
        ? `Memory output path must be relative: ${value}`
        : `Memory file path segment must be relative: ${value}`,
    );
  }
  if (value.includes("\\")) {
    throw new Error(
      kind === "output"
        ? `Memory output path must use "/" separators: ${value}`
        : `Memory file path segment must use "/" separators: ${value}`,
    );
  }
}

export function memoryFilePath(
  dataRoot: string,
  agentId: string,
  ...segments: string[]
): string {
  const parts = segments.flatMap((segment) => {
    assertValidRelativePathFragment(segment, "file");
    const split = segment.split("/");
    if (split.some((part) => !part || part === "." || part === "..")) {
      throw new Error(`Memory file path segment is invalid: ${segment}`);
    }
    return split;
  });
  if (parts.length === 0) {
    throw new Error("Memory file path requires at least one segment");
  }
  const root =
    parts[0] === "evidence"
      ? path.join(agentWorkspaceRoot(dataRoot, agentId), "memory-state")
      : agentMemoryRoot(dataRoot, agentId);
  return path.join(root, ...parts);
}

export function parseMemoryOutputPath(
  relativePath: string,
): ParsedMemoryOutputPath {
  assertValidRelativePathFragment(relativePath, "output");
  const [agentId, ...segments] = relativePath.split("/");
  if (!agentId) {
    throw new Error(`Memory output path is empty: ${relativePath}`);
  }
  assertSafeAgentId(agentId);
  if (
    segments.length === 0 ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Memory output path is invalid: ${relativePath}`);
  }
  const subjectRelativePath = segments.join("/");
  if (
    !ALLOWED_MEMORY_OUTPUT_ROOTS.has(segments[0]!) &&
    subjectRelativePath !== "README.md"
  ) {
    throw new Error(`Memory output path is invalid: ${relativePath}`);
  }
  return {
    agentId,
    segments,
    subjectRelativePath,
    normalizedPath: `${agentId}/${subjectRelativePath}`,
  };
}

export function resolveMemoryOutputPath(
  dataRoot: string,
  relativePath: string,
): string {
  const { agentId, segments } = parseMemoryOutputPath(relativePath);
  return memoryFilePath(dataRoot, agentId, ...segments);
}

export function logicalMemoryPath(
  dataRoot: string,
  agentId: string,
  filePath: string,
): string {
  const state = path.join(
    agentWorkspaceRoot(dataRoot, agentId),
    "memory-state",
  );
  const memoryRoot = filePath.startsWith(
    path.join(state, "evidence") + path.sep,
  )
    ? state
    : agentMemoryRoot(dataRoot, agentId);
  const relative = path.relative(memoryRoot, filePath);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`File is outside Agent memory: ${filePath}`);
  }
  return `${agentId}/${relative.split(path.sep).join("/")}`;
}

export function assertSafeAgentId(agentId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(agentId)) {
    throw new Error(`Unsafe Agent ID: ${agentId}`);
  }
  return agentId;
}
