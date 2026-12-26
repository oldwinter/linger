import fs from "node:fs/promises";
import { isNodeError } from "@linger/service-kit";
import { markMemoryChanged, writeTextFile } from "./fs-utils.js";
import { normalizeValidMemoryMarkdown } from "./okf-validation.js";
import {
  parseMemoryOutputPath,
  resolveMemoryOutputPath,
  type ParsedMemoryOutputPath,
} from "./paths.js";
import type { MemoryUpdateOutput } from "./types.js";
import { validateAll } from "./validation.js";

export interface ApplyOptions {
  allowedSubjectKeys?: string[];
  allowedPathPrefixes?: string[];
  allowedDeletePathPrefixes?: string[];
}

export async function validateMemoryUpdate(
  memoryRoot: string,
  output: MemoryUpdateOutput,
  options: ApplyOptions = {},
): Promise<MemoryUpdateOutput> {
  if (output.schema_version !== 1) {
    throw new Error(
      `Unsupported daily update schema: ${JSON.stringify(output.schema_version)}`,
    );
  }
  const allowedSubjectKeys = new Set(options.allowedSubjectKeys ?? []);
  const normalizedFiles: MemoryUpdateOutput["files"] = [];
  const fileTargets = new Set<string>();
  const checks = output.files.map((file) => () => {
    const parsed = assertMemoryOutputPath(file.path, allowedSubjectKeys);
    assertAllowedPathPrefix(parsed, file.path, options.allowedPathPrefixes);
    const targetPath = safeMemoryPath(memoryRoot, parsed.normalizedPath);
    if (fileTargets.has(targetPath)) {
      throw new Error(
        `Memory output writes the same path more than once: ${file.path}`,
      );
    }
    fileTargets.add(targetPath);
    if (shouldSkipMemoryPath(parsed)) {
      normalizedFiles.push({ ...file, path: parsed.normalizedPath });
      return;
    }
    normalizedFiles.push({
      ...file,
      path: parsed.normalizedPath,
      content: normalizeValidMemoryMarkdown(
        parsed.subjectRelativePath,
        file.content,
      ),
    });
  });
  const deletedPaths = output.deleted_paths ?? [];
  const deletedTargets = new Set<string>();
  for (const relativePath of deletedPaths)
    checks.push(() => {
      const parsed = assertMemoryOutputPath(relativePath, allowedSubjectKeys);
      if (shouldSkipMemoryPath(parsed)) {
        throw new Error(
          `Memory output cannot delete immutable path: ${relativePath}`,
        );
      }
      assertAllowedDeletePathPrefix(
        parsed,
        relativePath,
        options.allowedDeletePathPrefixes,
      );
      const targetPath = safeMemoryPath(memoryRoot, parsed.normalizedPath);
      if (deletedTargets.has(targetPath)) {
        throw new Error(
          `Memory output deletes the same path more than once: ${relativePath}`,
        );
      }
      if (fileTargets.has(targetPath)) {
        throw new Error(
          `Memory output cannot write and delete the same path: ${relativePath}`,
        );
      }
      deletedTargets.add(targetPath);
    });
  checks.push(() => {
    for (const entry of output.memory_log_entries) {
      if (typeof entry.memory_path === "string") {
        const parsed = assertMemoryOutputPath(
          entry.memory_path,
          allowedSubjectKeys,
        );
        assertAllowedPathPrefix(
          parsed,
          entry.memory_path,
          options.allowedPathPrefixes,
        );
      }
    }
    groupLogEntriesBySubject(output, allowedSubjectKeys);
  });
  await validateAll(checks);
  return { ...output, files: normalizedFiles };
}

export async function applyMemoryUpdate(
  memoryRoot: string,
  output: MemoryUpdateOutput,
  options: ApplyOptions = {},
): Promise<void> {
  output = await validateMemoryUpdate(memoryRoot, output, options);
  const allowedSubjectKeys = new Set(options.allowedSubjectKeys ?? []);
  const snapshots = await captureApplySnapshots(memoryRoot, output);
  const changedSubjects = new Set<string>();
  try {
    for (const file of output.files) {
      const parsed = assertMemoryOutputPath(file.path, allowedSubjectKeys);
      assertAllowedPathPrefix(parsed, file.path, options.allowedPathPrefixes);
      if (shouldSkipMemoryPath(parsed)) continue;
      changedSubjects.add(parsed.agentId);
      await writeTextFile(
        safeMemoryPath(memoryRoot, parsed.normalizedPath),
        file.content,
      );
    }

    for (const relativePath of output.deleted_paths ?? []) {
      const parsed = assertMemoryOutputPath(relativePath, allowedSubjectKeys);
      if (shouldSkipMemoryPath(parsed)) continue;
      changedSubjects.add(parsed.agentId);
      assertAllowedDeletePathPrefix(
        parsed,
        relativePath,
        options.allowedDeletePathPrefixes,
      );
      await fs.rm(safeMemoryPath(memoryRoot, parsed.normalizedPath), {
        force: true,
      });
    }
  } catch (error) {
    try {
      await restoreApplySnapshots(snapshots);
    } catch {
      // Preserve the original apply failure; the snapshot remains diagnostic.
    }
    throw error;
  } finally {
    // Runs after any restore, so the bump follows every content change.
    for (const subjectKey of changedSubjects)
      await markMemoryChanged(memoryRoot, subjectKey);
  }
}

export const applyDailyUpdate = applyMemoryUpdate;

export function safeMemoryPath(
  memoryRoot: string,
  relativePath: string,
): string {
  return resolveMemoryOutputPath(memoryRoot, relativePath);
}

function assertSubjectPath(
  relativePath: string,
  allowedSubjectKeys: Set<string>,
): ParsedMemoryOutputPath {
  const parsed = parseMemoryOutputPath(relativePath);
  if (!allowedSubjectKeys.has(parsed.agentId)) {
    throw new Error(
      `Memory output path must start with a memory subject key: ${relativePath}. Expected subject: ${[...allowedSubjectKeys].join(", ")}`,
    );
  }
  return parsed;
}

function assertMemoryOutputPath(
  relativePath: string,
  allowedSubjectKeys: Set<string>,
): ParsedMemoryOutputPath {
  if (allowedSubjectKeys.size > 0) {
    return assertSubjectPath(relativePath, allowedSubjectKeys);
  }
  return parseMemoryOutputPath(relativePath);
}

function matchesAllowedPathPrefix(
  subjectRelativePath: string,
  prefix: string,
): boolean {
  if (prefix.endsWith("/")) {
    return subjectRelativePath.startsWith(prefix);
  }
  return (
    subjectRelativePath === prefix ||
    subjectRelativePath.startsWith(`${prefix}/`)
  );
}

function assertAllowedPathPrefix(
  parsed: ParsedMemoryOutputPath,
  relativePath: string,
  allowedPathPrefixes: readonly string[] | undefined,
): void {
  if (!allowedPathPrefixes || allowedPathPrefixes.length === 0) {
    return;
  }
  if (
    !allowedPathPrefixes.some((prefix) =>
      matchesAllowedPathPrefix(parsed.subjectRelativePath, prefix),
    )
  ) {
    throw new Error(
      `Memory output path is outside the allowed scope: ${relativePath}`,
    );
  }
}

function assertAllowedDeletePathPrefix(
  parsed: ParsedMemoryOutputPath,
  relativePath: string,
  allowedDeletePathPrefixes: readonly string[] | undefined,
): void {
  if (allowedDeletePathPrefixes === undefined) return;
  if (
    !allowedDeletePathPrefixes.some((prefix) =>
      matchesAllowedPathPrefix(parsed.subjectRelativePath, prefix),
    )
  ) {
    throw new Error(
      `Memory deletion is outside the allowed scope: ${relativePath}`,
    );
  }
}

function groupLogEntriesBySubject(
  output: MemoryUpdateOutput,
  allowedSubjectKeys: Set<string>,
): Map<string, Array<Record<string, unknown>>> {
  const result = new Map<string, Array<Record<string, unknown>>>();
  for (const entry of output.memory_log_entries) {
    const parsedPath =
      typeof entry.memory_path === "string"
        ? parseMemoryOutputPath(entry.memory_path)
        : undefined;
    if (parsedPath && shouldSkipMemoryPath(parsedPath)) {
      continue;
    }
    const subjectKey =
      typeof entry.memory_subject_key === "string"
        ? entry.memory_subject_key
        : parsedPath?.agentId;
    if (!subjectKey) {
      throw new Error("Memory log entry is missing memory_subject_key");
    }
    if (parsedPath && parsedPath.agentId !== subjectKey) {
      throw new Error(
        `Memory log entry subject key does not match memory_path: ${parsedPath.normalizedPath}`,
      );
    }
    if (allowedSubjectKeys.size > 0 && !allowedSubjectKeys.has(subjectKey)) {
      throw new Error(
        `Memory log entry uses an unknown subject key: ${subjectKey}`,
      );
    }
    const entries = result.get(subjectKey) ?? [];
    entries.push(entry);
    result.set(subjectKey, entries);
  }
  return result;
}

export function parseMemoryUpdateOutput(
  raw: string,
  allowedSubjectKeys: readonly string[] = [],
): MemoryUpdateOutput {
  const parsed = JSON.parse(raw) as Partial<MemoryUpdateOutput>;
  if (
    parsed.schema_version !== 1 ||
    typeof parsed.date !== "string" ||
    !Array.isArray(parsed.files) ||
    !Array.isArray(parsed.memory_log_entries)
  ) {
    throw new Error("LLM output does not match the daily update shape");
  }
  for (const file of parsed.files) {
    if (
      typeof file !== "object" ||
      file === null ||
      typeof file.path !== "string" ||
      typeof file.content !== "string" ||
      (file.source_refs !== undefined &&
        (!Array.isArray(file.source_refs) ||
          file.source_refs.some((entry) => typeof entry !== "string")))
    ) {
      throw new Error("LLM output contains an invalid file entry");
    }
  }
  if (
    parsed.deleted_paths !== undefined &&
    (!Array.isArray(parsed.deleted_paths) ||
      parsed.deleted_paths.some((entry) => typeof entry !== "string"))
  ) {
    throw new Error("LLM output contains invalid deleted paths");
  }
  const output = parsed as MemoryUpdateOutput;
  const subjects = new Set(allowedSubjectKeys);
  for (const file of output.files) assertMemoryOutputPath(file.path, subjects);
  for (const filePath of output.deleted_paths ?? []) {
    assertMemoryOutputPath(filePath, subjects);
  }
  for (const entry of output.memory_log_entries) {
    if (typeof entry.memory_path === "string") {
      assertMemoryOutputPath(entry.memory_path, subjects);
    }
  }
  if (subjects.size > 0) {
    groupLogEntriesBySubject(output, subjects);
  }
  return output;
}

async function captureApplySnapshots(
  memoryRoot: string,
  output: MemoryUpdateOutput,
): Promise<Map<string, string | null>> {
  const paths = new Set<string>();
  for (const file of output.files) {
    const parsed = parseMemoryOutputPath(file.path);
    if (shouldSkipMemoryPath(parsed)) continue;
    paths.add(safeMemoryPath(memoryRoot, parsed.normalizedPath));
  }
  for (const relativePath of output.deleted_paths ?? []) {
    const parsed = parseMemoryOutputPath(relativePath);
    if (shouldSkipMemoryPath(parsed)) continue;
    paths.add(safeMemoryPath(memoryRoot, parsed.normalizedPath));
  }
  const snapshots = new Map<string, string | null>();
  for (const targetPath of paths) {
    snapshots.set(targetPath, await readOptionalTextFile(targetPath));
  }
  return snapshots;
}

async function restoreApplySnapshots(
  snapshots: Map<string, string | null>,
): Promise<void> {
  for (const [targetPath, content] of snapshots) {
    if (content === null) {
      await fs.rm(targetPath, { force: true });
    } else {
      await writeTextFile(targetPath, content);
    }
  }
}

async function readOptionalTextFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

function shouldSkipMemoryPath(parsed: ParsedMemoryOutputPath): boolean {
  if (parsed.segments.length < 3 || parsed.segments[0] !== "evidence") {
    return false;
  }
  return parsed.segments[2]!.toLowerCase() === "events";
}
