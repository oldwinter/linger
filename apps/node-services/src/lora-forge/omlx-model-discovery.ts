import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";

import { normalizeOmlxWireModelId } from "../local-arena/omlx-runtime.js";
import {
  assertSafeLocalForgePath,
  hasAsciiControlChars,
  toSafeForgeDirSlug,
  validateLocalForgePath,
} from "./types.js";

const MAX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_SCAN_ENTRIES_PER_DIR = 256;

export interface OmlxModelDescriptorInfo {
  readonly descriptorPath: string;
  readonly modelDirs: readonly string[];
  readonly chatModel?: string;
  readonly decisionModel?: string;
}

export interface DiscoveredBaseModelPath {
  readonly baseModelPath: string;
  readonly matchedRootDir: string;
  readonly source: "omlx_descriptor" | "omlx_models_dir" | "forge_models";
}

export interface ResolveBaseModelPathOptions {
  readonly baseModelId: string;
  readonly forgeRootDir: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly descriptorFile?: string;
}

function isConfinedWithin(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !path.isAbsolute(rel)
  );
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || hasAsciiControlChars(trimmed)) return undefined;
  return trimmed;
}

function stripPiProviderPrefix(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) return trimmed;
  const prefix = trimmed.slice(0, slashIndex).toLowerCase();
  if (prefix.startsWith("omlx-") || prefix.startsWith("localmodels-lib-")) {
    const rest = trimmed.slice(slashIndex + 1).trim();
    if (rest) return rest;
  }
  return trimmed;
}

function resolveDescriptorPath(options: {
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicit = normalizeOptionalString(options.descriptorFile);
  if (explicit) return explicit;
  const env = options.environment ?? process.env;
  for (const key of [
    "LINGER_OMLX_DESCRIPTOR_FILE",
    "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE",
    "OMLX_RUNTIME_DESCRIPTOR_FILE",
  ] as const) {
    const candidate = normalizeOptionalString(env[key]);
    if (candidate) return candidate;
  }
  const stateDir = normalizeOptionalString(env.LINGER_COMPUTER_STATE_DIR);
  if (stateDir) {
    return path.join(
      path.resolve(stateDir),
      "local-models",
      "omlx-runtime.json",
    );
  }
  return undefined;
}

async function readOmlxModelDescriptor(options: {
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): Promise<OmlxModelDescriptorInfo | null> {
  const descriptorPath = resolveDescriptorPath(options);
  if (!descriptorPath) return null;

  let validatedPath: string;
  try {
    validatedPath = validateLocalForgePath(descriptorPath, "descriptorFile");
  } catch {
    return null;
  }

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(validatedPath);
  } catch {
    return null;
  }
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size <= 0 ||
    stat.size > MAX_DESCRIPTOR_BYTES
  ) {
    return null;
  }

  let parsed: unknown;
  try {
    const raw = await fs.readFile(validatedPath, "utf8");
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;

  const modelDirs: string[] = [];
  const pushValidDir = (rawDir: string | undefined): void => {
    if (!rawDir) return;
    try {
      const validated = validateLocalForgePath(rawDir, "omlxModelDir");
      if (!modelDirs.includes(validated)) {
        modelDirs.push(validated);
      }
    } catch {
      // Ignore unsafe or malformed descriptor model directory entries.
    }
  };

  pushValidDir(normalizeOptionalString(parsed.models_dir));
  pushValidDir(normalizeOptionalString(parsed.model_dir));
  const basePath = normalizeOptionalString(parsed.base_path);
  if (basePath) {
    pushValidDir(path.join(basePath, "models"));
  }
  // Managed headless oMLX keeps models alongside omlx-runtime.json at <stateDir>/omlx/models.
  pushValidDir(path.join(path.dirname(validatedPath), "omlx", "models"));

  const chatModel = normalizeOptionalString(parsed.chat_model);
  const decisionModel = normalizeOptionalString(parsed.decision_model);

  return {
    descriptorPath: validatedPath,
    modelDirs,
    ...(chatModel ? { chatModel } : {}),
    ...(decisionModel ? { decisionModel } : {}),
  };
}

interface TrustedModelRoot {
  readonly dir: string;
  readonly source: "omlx_descriptor" | "omlx_models_dir" | "forge_models";
}

async function resolveExistingConfinedRoot(
  rawDir: string,
): Promise<string | null> {
  let validated: string;
  try {
    validated = validateLocalForgePath(rawDir, "modelRootDir");
  } catch {
    return null;
  }
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(validated);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  try {
    return await fs.realpath(validated);
  } catch {
    return null;
  }
}

async function collectTrustedModelRoots(options: {
  readonly forgeRootDir: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly descriptorFile?: string;
}): Promise<{
  readonly descriptor: OmlxModelDescriptorInfo | null;
  readonly roots: readonly TrustedModelRoot[];
}> {
  const env = options.environment ?? process.env;
  const descriptor = await readOmlxModelDescriptor({
    descriptorFile: options.descriptorFile,
    environment: env,
  });

  const candidates: TrustedModelRoot[] = [];
  const seenResolved = new Set<string>();
  const addCandidate = async (
    rawDir: string | undefined,
    source: TrustedModelRoot["source"],
  ): Promise<void> => {
    if (!rawDir) return;
    const real = await resolveExistingConfinedRoot(rawDir);
    if (!real || seenResolved.has(real)) return;
    seenResolved.add(real);
    candidates.push({ dir: real, source });
  };

  if (descriptor) {
    for (const dir of descriptor.modelDirs) {
      await addCandidate(dir, "omlx_descriptor");
    }
  }
  for (const key of [
    "LINGER_OMLX_MODELS_DIR",
    "OMLX_MODELS_DIR",
    "OMLX_MODEL_DIR",
  ] as const) {
    const envDir = normalizeOptionalString(env[key]);
    if (envDir) {
      await addCandidate(envDir, "omlx_models_dir");
    }
  }
  const homeDir =
    normalizeOptionalString(options.homeDir) ??
    normalizeOptionalString(env.HOME) ??
    normalizeOptionalString(os.homedir());
  if (homeDir) {
    await addCandidate(
      path.join(homeDir, ".omlx", "models"),
      "omlx_models_dir",
    );
  }
  const validatedForgeRoot = validateLocalForgePath(
    options.forgeRootDir,
    "forgeRootDir",
  );
  await addCandidate(path.join(validatedForgeRoot, "models"), "forge_models");

  return { descriptor, roots: candidates };
}

async function hasMlxModelWeightsMarker(dirPath: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dirPath);
    for (const entry of entries) {
      if (
        entry === "config.json" ||
        entry === "weights.npz" ||
        entry.endsWith(".safetensors")
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function readSafeChildDirectory(
  realRoot: string,
  parentDir: string,
  entryName: string,
): Promise<string | null> {
  if (
    !entryName ||
    entryName.startsWith(".") ||
    entryName === ".." ||
    entryName.includes("/") ||
    entryName.includes("\\")
  ) {
    return null;
  }
  const childPath = path.join(parentDir, entryName);
  if (!isConfinedWithin(realRoot, childPath)) return null;
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(childPath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  let realChild: string;
  try {
    realChild = await fs.realpath(childPath);
  } catch {
    return null;
  }
  if (!isConfinedWithin(realRoot, realChild)) return null;
  return realChild;
}

function buildModelMatchKeys(
  rawBaseModelId: string,
  descriptor: OmlxModelDescriptorInfo | null,
): {
  readonly exactIds: ReadonlySet<string>;
  readonly wireIds: ReadonlySet<string>;
  readonly leafIds: ReadonlySet<string>;
} {
  const exactIds = new Set<string>();
  const wireIds = new Set<string>();
  const leafIds = new Set<string>();

  const addModelId = (id: string): void => {
    const stripped = stripPiProviderPrefix(id);
    if (!stripped) return;
    const lower = stripped.toLowerCase();
    exactIds.add(lower);
    const wire = normalizeOmlxWireModelId(stripped).toLowerCase();
    if (wire) {
      wireIds.add(wire);
      wireIds.add(`models--${wire}`);
    }
    const slug = toSafeForgeDirSlug(stripped, "model").toLowerCase();
    if (slug) {
      wireIds.add(slug);
    }
    const slashParts = stripped.split("/").filter(Boolean);
    const slashLeaf = slashParts.at(-1)?.toLowerCase();
    if (slashLeaf) leafIds.add(slashLeaf);
    const dashParts = stripped.split("--").filter(Boolean);
    const dashLeaf = dashParts.at(-1)?.toLowerCase();
    if (dashLeaf) leafIds.add(dashLeaf);
  };

  const strippedInput = stripPiProviderPrefix(rawBaseModelId);
  const lowerInput = strippedInput.toLowerCase();
  const isSentinel =
    lowerInput === "" ||
    lowerInput === "auto" ||
    lowerInput === "default" ||
    lowerInput === "local-default";

  if (!isSentinel) {
    addModelId(strippedInput);
  }

  for (const descriptorModel of [
    descriptor?.chatModel,
    descriptor?.decisionModel,
  ]) {
    if (!descriptorModel) continue;
    if (isSentinel) {
      addModelId(descriptorModel);
      continue;
    }
    const wireDescriptor = normalizeOmlxWireModelId(descriptorModel);
    if (
      descriptorModel.toLowerCase() === lowerInput ||
      wireDescriptor.toLowerCase() === lowerInput
    ) {
      addModelId(descriptorModel);
    }
  }

  return { exactIds, wireIds, leafIds };
}

function scoreDirectoryMatch(
  relativePosixPath: string,
  keys: {
    readonly exactIds: ReadonlySet<string>;
    readonly wireIds: ReadonlySet<string>;
    readonly leafIds: ReadonlySet<string>;
  },
): number {
  const lowerRel = relativePosixPath.toLowerCase();
  if (keys.exactIds.has(lowerRel)) return 100;
  const wireRel = normalizeOmlxWireModelId(relativePosixPath).toLowerCase();
  if (wireRel && keys.wireIds.has(wireRel)) return 90;
  if (keys.wireIds.has(lowerRel)) return 90;
  const segments = lowerRel.split("/").filter(Boolean);
  const leaf = segments.at(-1);
  if (leaf && keys.leafIds.has(leaf)) return 70;
  return 0;
}

/**
 * Discovers a downloaded local oMLX model directory matching `baseModelId`
 * (by servedID, wireID, or leaf directory name) across `omlx-runtime.json`
 * model roots, `~/.omlx/models`, and `<forgeRootDir>/models`, enforcing strict
 * realpath containment and rejecting symlink escapes.
 */
export async function discoverLocalOmlxBaseModelPath(
  options: ResolveBaseModelPathOptions,
): Promise<DiscoveredBaseModelPath | null> {
  const { descriptor, roots } = await collectTrustedModelRoots(options);
  if (roots.length === 0) return null;

  const keys = buildModelMatchKeys(options.baseModelId, descriptor);
  if (keys.exactIds.size === 0 && keys.wireIds.size === 0) return null;

  let best:
    | {
        readonly match: DiscoveredBaseModelPath;
        readonly score: number;
        readonly hasMarker: boolean;
      }
    | undefined;

  for (const root of roots) {
    let topEntries: string[];
    try {
      topEntries = (await fs.readdir(root.dir))
        .sort((a, b) => a.localeCompare(b, "en"))
        .slice(0, MAX_SCAN_ENTRIES_PER_DIR);
    } catch {
      continue;
    }

    for (const topName of topEntries) {
      const topReal = await readSafeChildDirectory(root.dir, root.dir, topName);
      if (!topReal) continue;

      const consider = async (
        relPosix: string,
        realDir: string,
      ): Promise<void> => {
        const score = scoreDirectoryMatch(relPosix, keys);
        if (score <= 0) return;
        const hasMarker = await hasMlxModelWeightsMarker(realDir);
        const rank = score + (hasMarker ? 5 : 0);
        const bestRank = best ? best.score + (best.hasMarker ? 5 : 0) : -1;
        if (rank > bestRank) {
          best = {
            match: {
              baseModelPath: realDir,
              matchedRootDir: root.dir,
              source: root.source,
            },
            score,
            hasMarker,
          };
        }
      };

      await consider(topName, topReal);

      // Inspect depth-2 `<org>/<repo>` model directories (e.g. mlx-community/Qwen3-8B-4bit).
      let nestedEntries: string[];
      try {
        nestedEntries = (await fs.readdir(topReal))
          .sort((a, b) => a.localeCompare(b, "en"))
          .slice(0, MAX_SCAN_ENTRIES_PER_DIR);
      } catch {
        continue;
      }
      for (const nestedName of nestedEntries) {
        const nestedReal = await readSafeChildDirectory(
          root.dir,
          topReal,
          nestedName,
        );
        if (!nestedReal) continue;
        await consider(`${topName}/${nestedName}`, nestedReal);
      }
    }
  }

  return best?.match ?? null;
}

/**
 * Validates an explicit `baseModelPath` supplied in a training request. Paths
 * inside `forgeRootDir` follow standard forge confinement; paths outside
 * `forgeRootDir` are permitted ONLY when they resolve to an existing,
 * non-symlink directory strictly confined inside a trusted local oMLX model
 * root (`omlx-runtime.json`, `OMLX_MODELS_DIR`, or `~/.omlx/models`).
 */
export async function validateTrainingBaseModelPath(options: {
  readonly rawBaseModelPath: string;
  readonly forgeRootDir: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly descriptorFile?: string;
}): Promise<{
  readonly baseModelPath: string;
  readonly allowedRootDir: string;
}> {
  const resolvedForgeRoot = validateLocalForgePath(
    options.forgeRootDir,
    "forgeRootDir",
  );
  const candidate = validateLocalForgePath(
    options.rawBaseModelPath,
    "baseModelPath",
  );

  // Check confinement inside forgeRootDir first (keeps existing mock-trainer tests intact).
  if (
    candidate !== resolvedForgeRoot &&
    isConfinedWithin(resolvedForgeRoot, candidate)
  ) {
    const safePath = await assertSafeLocalForgePath(
      candidate,
      "baseModelPath",
      resolvedForgeRoot,
    );
    return { baseModelPath: safePath, allowedRootDir: resolvedForgeRoot };
  }

  const { roots } = await collectTrustedModelRoots(options);
  for (const root of roots) {
    let realCandidate: string;
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `baseModelPath ("${candidate}") must not traverse symbolic links`,
        );
      }
      if (!stat.isDirectory()) {
        continue;
      }
      realCandidate = await fs.realpath(candidate);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        continue;
      }
      throw error;
    }

    if (isConfinedWithin(root.dir, realCandidate)) {
      const relSegments = path
        .relative(root.dir, realCandidate)
        .split(path.sep)
        .filter(Boolean);
      let cursor = candidate;
      for (let i = 0; i < relSegments.length; i += 1) {
        const segmentStat = await fs.lstat(cursor);
        if (segmentStat.isSymbolicLink()) {
          throw new Error(
            `baseModelPath ("${candidate}") must not traverse symbolic links`,
          );
        }
        cursor = path.dirname(cursor);
      }
      const safePath = await assertSafeLocalForgePath(
        realCandidate,
        "baseModelPath",
        root.dir,
      );
      return { baseModelPath: safePath, allowedRootDir: root.dir };
    }
  }

  throw new Error(
    `baseModelPath ("${candidate}") escapes allowed forgeRootDir and trusted oMLX model roots`,
  );
}
