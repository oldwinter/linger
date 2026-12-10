import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  discoverLocalOmlxBaseModelPath,
  validateTrainingBaseModelPath,
} from "./omlx-model-discovery.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "linger-omlx-disc-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("oMLX baseModelPath discovery and validation", () => {
  it("discovers downloaded MLX models from omlx-runtime.json and ~/.omlx/models by servedID or wireID", async () => {
    const root = await makeTempDir();
    const forgeRoot = path.join(root, "forge");
    const stateDir = path.join(root, "state");
    const homeDir = path.join(root, "home");
    const descriptorModelsDir = path.join(stateDir, "omlx", "models");
    const userModelsDir = path.join(homeDir, ".omlx", "models");

    const nestedModelDir = path.join(
      descriptorModelsDir,
      "mlx-community",
      "Qwen3-8B-4bit",
    );
    const flatUserModelDir = path.join(userModelsDir, "Gemma-3-12B-4bit");
    await fs.mkdir(forgeRoot, { recursive: true });
    await fs.mkdir(nestedModelDir, { recursive: true });
    await fs.mkdir(flatUserModelDir, { recursive: true });
    await fs.writeFile(
      path.join(nestedModelDir, "config.json"),
      JSON.stringify({ model_type: "qwen3" }),
      "utf8",
    );
    await fs.writeFile(
      path.join(flatUserModelDir, "config.json"),
      JSON.stringify({ model_type: "gemma3" }),
      "utf8",
    );

    const descriptorPath = path.join(stateDir, "omlx-runtime.json");
    await fs.writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8000",
        chat_model: "mlx-community/Qwen3-8B-4bit",
      }),
      { mode: 0o600 },
    );

    const realNestedModel = await fs.realpath(nestedModelDir);
    const realDescriptorRoot = await fs.realpath(descriptorModelsDir);
    const realFlatUserModel = await fs.realpath(flatUserModelDir);

    // Matches wireID -> servedID via omlx-runtime.json models directory.
    const byWireId = await discoverLocalOmlxBaseModelPath({
      baseModelId: "mlx-community--Qwen3-8B-4bit",
      forgeRootDir: forgeRoot,
      environment: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
      homeDir,
    });
    expect(byWireId).toEqual({
      baseModelPath: realNestedModel,
      matchedRootDir: realDescriptorRoot,
      source: "omlx_descriptor",
    });

    // Strips Pi provider prefix and resolves via MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE.
    const byPiPrefix = await discoverLocalOmlxBaseModelPath({
      baseModelId: "omlx-local/mlx-community--Qwen3-8B-4bit",
      forgeRootDir: forgeRoot,
      environment: { MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: descriptorPath },
      homeDir,
    });
    expect(byPiPrefix?.baseModelPath).toBe(realNestedModel);

    // Falls back to ~/.omlx/models when model is not in descriptor dir.
    const byHomeDir = await discoverLocalOmlxBaseModelPath({
      baseModelId: "Gemma-3-12B-4bit",
      forgeRootDir: forgeRoot,
      environment: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
      homeDir,
    });
    expect(byHomeDir?.baseModelPath).toBe(realFlatUserModel);
    expect(byHomeDir?.source).toBe("omlx_models_dir");

    // Explicit baseModelPath inside ~/.omlx/models validates cleanly.
    const validatedExplicit = await validateTrainingBaseModelPath({
      rawBaseModelPath: flatUserModelDir,
      forgeRootDir: forgeRoot,
      environment: {},
      homeDir,
    });
    expect(validatedExplicit.baseModelPath).toBe(realFlatUserModel);
  });

  it("ignores symlinked model directories and rejects traversal or escape attempts", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir("linger-omlx-outside-");
    const forgeRoot = path.join(root, "forge");
    const homeDir = path.join(root, "home");
    const userModelsDir = path.join(homeDir, ".omlx", "models");
    await fs.mkdir(forgeRoot, { recursive: true });
    await fs.mkdir(userModelsDir, { recursive: true });

    const outsideModel = path.join(outside, "evil-model");
    await fs.mkdir(outsideModel, { recursive: true });
    await fs.writeFile(path.join(outsideModel, "config.json"), "{}", "utf8");

    // Symlink inside ~/.omlx/models pointing outside must never be discovered.
    const symlinkModel = path.join(userModelsDir, "Qwen3-8B-4bit");
    await fs.symlink(outsideModel, symlinkModel);

    const discovered = await discoverLocalOmlxBaseModelPath({
      baseModelId: "Qwen3-8B-4bit",
      forgeRootDir: forgeRoot,
      environment: {},
      homeDir,
    });
    expect(discovered).toBeNull();

    // Explicit symlink path and traversal/outside paths must be rejected.
    await expect(
      validateTrainingBaseModelPath({
        rawBaseModelPath: symlinkModel,
        forgeRootDir: forgeRoot,
        environment: {},
        homeDir,
      }),
    ).rejects.toThrow(/symbolic link/i);

    await expect(
      validateTrainingBaseModelPath({
        rawBaseModelPath: outsideModel,
        forgeRootDir: forgeRoot,
        environment: {},
        homeDir,
      }),
    ).rejects.toThrow(/escapes/i);

    await expect(
      validateTrainingBaseModelPath({
        rawBaseModelPath: `${userModelsDir}/../outside`,
        forgeRootDir: forgeRoot,
        environment: {},
        homeDir,
      }),
    ).rejects.toThrow(/traversal/i);
  });
});
