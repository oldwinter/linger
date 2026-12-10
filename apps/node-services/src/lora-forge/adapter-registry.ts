import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import { normalizeOmlxWireModelId } from "../local-arena/omlx-runtime.js";
import {
  assertSafeLocalForgePath,
  isDangerousKey,
  validateForgeIdentifier,
  validateLocalForgePath,
  type DatasetFormat,
  type LoraBackendKind,
} from "./types.js";

export type AdapterVersionStatus = "ready" | "archived";

export interface AdapterDatasetProvenance {
  readonly datasetId: string;
  readonly format: DatasetFormat;
  readonly trainCount: number;
  readonly evalCount: number;
  readonly totalRedactions: number;
  readonly manifestSha256: string;
}

export interface LoraAdapterVersion {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly backend: LoraBackendKind;
  readonly baseModelId: string;
  /** Optional validated local filesystem path to the base model weights directory. */
  readonly baseModelPath?: string;
  readonly weightsPath: string;
  /** Resolved local adapter artifact path confined inside forgeRootDir. */
  readonly adapterPath?: string;
  readonly datasetProvenance: AdapterDatasetProvenance;
  readonly finalTrainLoss: number;
  readonly finalEvalLoss?: number;
  readonly totalSteps: number;
  readonly createdAt: string;
  readonly status: AdapterVersionStatus;
  readonly active: boolean;
}

export interface RegisterAdapterInput {
  readonly id?: string;
  readonly name: string;
  readonly backend: LoraBackendKind;
  readonly baseModelId: string;
  readonly baseModelPath?: string;
  readonly weightsPath: string;
  readonly adapterPath?: string;
  readonly datasetProvenance: AdapterDatasetProvenance;
  readonly finalTrainLoss: number;
  readonly finalEvalLoss?: number;
  readonly totalSteps: number;
  readonly activateImmediately?: boolean;
}

export interface AdapterRegistryOptions {
  readonly registryPath?: string;
  readonly allowedRootDir?: string;
  /** Maximum adapters retained in the registry (default 500). */
  readonly maxAdapters?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

interface PersistedRegistryDocument {
  readonly version: 1;
  readonly adapters: readonly LoraAdapterVersion[];
  readonly previousActiveByBaseModel: Readonly<Record<string, string | null>>;
}

const DEFAULT_MAX_ADAPTERS = 500;
const MAX_REGISTRY_FILE_BYTES = 8 * 1024 * 1024;

function isBackendKind(value: unknown): value is LoraBackendKind {
  return value === "mlx" || value === "unsloth_peft";
}

function isDatasetFormat(value: unknown): value is DatasetFormat {
  return value === "sft" || value === "dpo";
}

function isAdapterStatus(value: unknown): value is AdapterVersionStatus {
  return value === "ready" || value === "archived";
}

function parseAdapterVersion(
  raw: unknown,
  allowedRootDir: string | undefined,
): LoraAdapterVersion | null {
  if (!isRecord(raw) || !isRecord(raw.datasetProvenance)) return null;
  const prov = raw.datasetProvenance;
  if (
    typeof raw.id !== "string" ||
    typeof raw.version !== "number" ||
    !Number.isInteger(raw.version) ||
    raw.version < 1 ||
    typeof raw.name !== "string" ||
    !isBackendKind(raw.backend) ||
    typeof raw.baseModelId !== "string" ||
    typeof raw.weightsPath !== "string" ||
    typeof raw.finalTrainLoss !== "number" ||
    !Number.isFinite(raw.finalTrainLoss) ||
    typeof raw.totalSteps !== "number" ||
    !Number.isFinite(raw.totalSteps) ||
    raw.totalSteps < 1 ||
    typeof raw.createdAt !== "string" ||
    !isAdapterStatus(raw.status) ||
    typeof raw.active !== "boolean" ||
    typeof prov.datasetId !== "string" ||
    !isDatasetFormat(prov.format) ||
    typeof prov.trainCount !== "number" ||
    !Number.isFinite(prov.trainCount) ||
    prov.trainCount < 0 ||
    typeof prov.evalCount !== "number" ||
    !Number.isFinite(prov.evalCount) ||
    prov.evalCount < 0 ||
    typeof prov.totalRedactions !== "number" ||
    !Number.isFinite(prov.totalRedactions) ||
    prov.totalRedactions < 0 ||
    typeof prov.manifestSha256 !== "string"
  ) {
    return null;
  }

  try {
    const id = validateForgeIdentifier(raw.id, "adapterId", { maxLength: 128 });
    const name = validateForgeIdentifier(raw.name, "adapterName", {
      maxLength: 120,
      allowSpaces: true,
      allowColon: true,
    });
    const baseModelId = validateForgeIdentifier(
      raw.baseModelId,
      "baseModelId",
      {
        maxLength: 200,
        allowColon: true,
        allowSlash: true,
      },
    );
    const weightsPath = validateLocalForgePath(
      raw.weightsPath,
      "weightsPath",
      allowedRootDir,
    );
    if (allowedRootDir !== undefined && weightsPath === allowedRootDir) {
      return null;
    }
    const adapterPath =
      typeof raw.adapterPath === "string" && raw.adapterPath.trim().length > 0
        ? validateLocalForgePath(raw.adapterPath, "adapterPath", allowedRootDir)
        : weightsPath;
    if (allowedRootDir !== undefined && adapterPath === allowedRootDir) {
      return null;
    }
    const baseModelPath =
      typeof raw.baseModelPath === "string" &&
      raw.baseModelPath.trim().length > 0
        ? validateLocalForgePath(raw.baseModelPath, "baseModelPath")
        : undefined;
    const finalEvalLoss =
      typeof raw.finalEvalLoss === "number" &&
      Number.isFinite(raw.finalEvalLoss)
        ? raw.finalEvalLoss
        : undefined;

    return {
      id,
      version: raw.version,
      name,
      backend: raw.backend,
      baseModelId,
      ...(baseModelPath ? { baseModelPath } : {}),
      weightsPath,
      adapterPath,
      datasetProvenance: {
        datasetId: prov.datasetId.slice(0, 128),
        format: prov.format,
        trainCount: Math.trunc(prov.trainCount),
        evalCount: Math.trunc(prov.evalCount),
        totalRedactions: Math.trunc(prov.totalRedactions),
        manifestSha256: prov.manifestSha256.slice(0, 128),
      },
      finalTrainLoss: raw.finalTrainLoss,
      ...(finalEvalLoss !== undefined ? { finalEvalLoss } : {}),
      totalSteps: Math.max(1, Math.trunc(raw.totalSteps)),
      createdAt: raw.createdAt,
      status: raw.status,
      active: raw.active,
    };
  } catch {
    return null;
  }
}

/**
 * Tracks versioned personal LoRA adapters with hot-swap activation and
 * one-step rollback per base model.
 */
export class LoraAdapterRegistry {
  readonly #registryPath: string | undefined;
  readonly #allowedRootDir: string | undefined;
  readonly #maxAdapters: number;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #adapters: LoraAdapterVersion[] = [];
  readonly #previousActiveByBaseModel = new Map<string, string | null>();
  #loaded = false;
  #loadPromise: Promise<void> | undefined;
  #persistQueue: Promise<void> = Promise.resolve();

  constructor(options: AdapterRegistryOptions = {}) {
    this.#allowedRootDir = options.allowedRootDir
      ? validateLocalForgePath(options.allowedRootDir, "allowedRootDir")
      : undefined;
    this.#registryPath = options.registryPath
      ? validateLocalForgePath(
          options.registryPath,
          "registryPath",
          this.#allowedRootDir,
        )
      : undefined;
    this.#maxAdapters =
      options.maxAdapters !== undefined && Number.isFinite(options.maxAdapters)
        ? Math.min(5_000, Math.max(1, Math.trunc(options.maxAdapters)))
        : DEFAULT_MAX_ADAPTERS;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "lora-forge",
        component: "adapter-registry",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    if (this.#loadPromise) {
      await this.#loadPromise;
      return;
    }
    this.#loadPromise = this.#performLoad();
    try {
      await this.#loadPromise;
      this.#loaded = true;
    } finally {
      this.#loadPromise = undefined;
    }
  }

  async #performLoad(): Promise<void> {
    if (!this.#registryPath) return;

    await assertSafeLocalForgePath(
      this.#registryPath,
      "registryPath",
      this.#allowedRootDir,
    );

    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(this.#registryPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Adapter registry path "${this.#registryPath}" must not be a symbolic link`,
      );
    }
    if (stat.size > MAX_REGISTRY_FILE_BYTES) {
      throw new Error(
        `Adapter registry exceeds maximum allowed file size of ${String(MAX_REGISTRY_FILE_BYTES)} bytes`,
      );
    }

    const raw = await fs.readFile(this.#registryPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.adapters)) {
      throw new Error(`Malformed adapter registry at ${this.#registryPath}`);
    }
    this.#adapters.length = 0;
    const seenIds = new Set<string>();
    for (const item of parsed.adapters) {
      if (this.#adapters.length >= this.#maxAdapters) break;
      const adapter = parseAdapterVersion(item, this.#allowedRootDir);
      if (adapter && !seenIds.has(adapter.id)) {
        seenIds.add(adapter.id);
        this.#adapters.push(adapter);
      }
    }
    this.#previousActiveByBaseModel.clear();
    if (isRecord(parsed.previousActiveByBaseModel)) {
      for (const [baseModelId, previousId] of Object.entries(
        parsed.previousActiveByBaseModel,
      )) {
        if (isDangerousKey(baseModelId)) continue;
        if (
          previousId === null ||
          (typeof previousId === "string" && !isDangerousKey(previousId))
        ) {
          this.#previousActiveByBaseModel.set(baseModelId, previousId);
        }
      }
    }
  }

  #persist(): Promise<void> {
    if (!this.#registryPath) return Promise.resolve();
    const registryPath = this.#registryPath;
    const next = this.#persistQueue.then(async () => {
      await assertSafeLocalForgePath(
        registryPath,
        "registryPath",
        this.#allowedRootDir,
      );
      await fs.mkdir(path.dirname(registryPath), {
        recursive: true,
        mode: 0o700,
      });
      const previousRecord = Object.create(null) as Record<
        string,
        string | null
      >;
      for (const [key, value] of this.#previousActiveByBaseModel.entries()) {
        if (isDangerousKey(key)) continue;
        previousRecord[key] = value;
      }
      const payload: PersistedRegistryDocument = {
        version: 1,
        adapters: [...this.#adapters],
        previousActiveByBaseModel: previousRecord,
      };
      const serialized = `${JSON.stringify(payload, null, 2)}\n`;
      if (Buffer.byteLength(serialized, "utf8") > MAX_REGISTRY_FILE_BYTES) {
        throw new Error(
          `Serialized adapter registry exceeds limit of ${String(MAX_REGISTRY_FILE_BYTES)} bytes`,
        );
      }
      const tempPath = `${registryPath}.${this.#createId()}.tmp`;
      try {
        await fs.writeFile(tempPath, serialized, {
          encoding: "utf8",
          mode: 0o600,
        });
        await fs.rename(tempPath, registryPath);
      } catch (error) {
        await fs.unlink(tempPath).catch(() => undefined);
        throw error;
      }
    });
    this.#persistQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Registers a trained personal LoRA adapter version. Adapters default to
   * inactive so users can evaluate them in the Base-vs-LoRA sandbox first.
   */
  async registerAdapter(
    input: RegisterAdapterInput,
  ): Promise<LoraAdapterVersion> {
    await this.load();
    if (!isBackendKind(input.backend)) {
      throw new Error(`Unsupported adapter backend "${String(input.backend)}"`);
    }
    if (!isDatasetFormat(input.datasetProvenance.format)) {
      throw new Error(
        `Unsupported dataset format "${String(input.datasetProvenance.format)}"`,
      );
    }
    const baseModelId = validateForgeIdentifier(
      input.baseModelId,
      "baseModelId",
      { maxLength: 200, allowColon: true, allowSlash: true },
    );
    const name = validateForgeIdentifier(input.name, "name", {
      maxLength: 120,
      allowSpaces: true,
      allowColon: true,
    });
    const weightsPath = await assertSafeLocalForgePath(
      input.weightsPath,
      "weightsPath",
      this.#allowedRootDir,
    );
    if (
      this.#allowedRootDir !== undefined &&
      weightsPath === this.#allowedRootDir
    ) {
      throw new Error(
        "weightsPath must be a subdirectory inside allowedRootDir",
      );
    }
    const adapterPath = input.adapterPath
      ? await assertSafeLocalForgePath(
          input.adapterPath,
          "adapterPath",
          this.#allowedRootDir,
        )
      : weightsPath;
    if (
      this.#allowedRootDir !== undefined &&
      adapterPath === this.#allowedRootDir
    ) {
      throw new Error(
        "adapterPath must be a subdirectory inside allowedRootDir",
      );
    }
    const baseModelPath = input.baseModelPath
      ? await assertSafeLocalForgePath(input.baseModelPath, "baseModelPath")
      : undefined;
    if (!Number.isFinite(input.finalTrainLoss)) {
      throw new Error("Adapter registration requires a finite finalTrainLoss");
    }
    if (
      input.finalEvalLoss !== undefined &&
      !Number.isFinite(input.finalEvalLoss)
    ) {
      throw new Error("Adapter registration requires a finite finalEvalLoss");
    }
    if (!Number.isFinite(input.totalSteps) || input.totalSteps < 1) {
      throw new Error("Adapter registration requires totalSteps >= 1");
    }
    if (this.#adapters.length >= this.#maxAdapters) {
      throw new Error(
        `Adapter registry capacity reached (${String(this.#maxAdapters)})`,
      );
    }

    const adapterId =
      input.id !== undefined && input.id.trim().length > 0
        ? validateForgeIdentifier(input.id, "adapterId", { maxLength: 128 })
        : `lora_${this.#createId().slice(0, 12)}`;
    if (this.#adapters.some((item) => item.id === adapterId)) {
      throw new Error(`LoRA adapter "${adapterId}" already exists`);
    }

    const maxExistingVersion = this.#adapters
      .filter((item) => item.baseModelId === baseModelId)
      .reduce((max, item) => Math.max(max, item.version), 0);

    const adapter: LoraAdapterVersion = {
      id: adapterId,
      version: maxExistingVersion + 1,
      name,
      backend: input.backend,
      baseModelId,
      ...(baseModelPath ? { baseModelPath } : {}),
      weightsPath,
      adapterPath,
      datasetProvenance: { ...input.datasetProvenance },
      finalTrainLoss: input.finalTrainLoss,
      ...(input.finalEvalLoss !== undefined
        ? { finalEvalLoss: input.finalEvalLoss }
        : {}),
      totalSteps: Math.max(1, Math.trunc(input.totalSteps)),
      createdAt: this.#now().toISOString(),
      status: "ready",
      active: false,
    };

    this.#adapters.push(adapter);
    await this.#persist();

    this.#logger.log("info", "lora_forge.adapter_registered", {
      adapter_id: adapter.id,
      version: adapter.version,
      base_model_id: adapter.baseModelId,
      backend: adapter.backend,
    });

    if (input.activateImmediately) {
      return this.activateAdapter(adapter.id);
    }
    return adapter;
  }

  /** Lists adapters newest version first, optionally filtered by base model or status. */
  async listAdapters(filter?: {
    readonly baseModelId?: string;
    readonly includeArchived?: boolean;
  }): Promise<readonly LoraAdapterVersion[]> {
    await this.load();
    return this.#adapters
      .filter((item) => {
        if (filter?.baseModelId && item.baseModelId !== filter.baseModelId) {
          return false;
        }
        if (!filter?.includeArchived && item.status === "archived") {
          return false;
        }
        return true;
      })
      .sort((left, right) => {
        if (right.version !== left.version) return right.version - left.version;
        return right.createdAt.localeCompare(left.createdAt);
      });
  }

  async getAdapter(adapterId: string): Promise<LoraAdapterVersion | null> {
    await this.load();
    if (typeof adapterId !== "string" || isDangerousKey(adapterId)) {
      return null;
    }
    return this.#adapters.find((item) => item.id === adapterId) ?? null;
  }

  async getActiveAdapter(
    baseModelId: string,
  ): Promise<LoraAdapterVersion | null> {
    await this.load();
    if (typeof baseModelId !== "string" || isDangerousKey(baseModelId)) {
      return null;
    }
    const trimmed = baseModelId.trim();
    if (!trimmed) return null;
    const exact = this.#adapters.find(
      (item) =>
        item.baseModelId === trimmed &&
        item.active &&
        item.status !== "archived",
    );
    if (exact) return exact;
    const normalizedWire = normalizeOmlxWireModelId(trimmed).toLowerCase();
    if (!normalizedWire) return null;
    return (
      this.#adapters.find(
        (item) =>
          item.active &&
          item.status !== "archived" &&
          normalizeOmlxWireModelId(item.baseModelId).toLowerCase() ===
            normalizedWire,
      ) ?? null
    );
  }

  /** Lists all currently active non-archived adapters newest first. */
  async listActiveAdapters(): Promise<readonly LoraAdapterVersion[]> {
    await this.load();
    return this.#adapters
      .filter((item) => item.active && item.status !== "archived")
      .sort((left, right) => {
        if (right.version !== left.version) return right.version - left.version;
        return right.createdAt.localeCompare(left.createdAt);
      });
  }

  /**
   * Hot-swaps the active LoRA adapter for its base model, remembering the prior
   * active adapter ID so rollback restores the previous state in one step.
   */
  async activateAdapter(adapterId: string): Promise<LoraAdapterVersion> {
    await this.load();
    const safeAdapterId = validateForgeIdentifier(adapterId, "adapterId", {
      maxLength: 128,
    });
    const targetIndex = this.#adapters.findIndex(
      (item) => item.id === safeAdapterId,
    );
    const target = targetIndex >= 0 ? this.#adapters[targetIndex] : undefined;
    if (!target) {
      throw new Error(`LoRA adapter "${safeAdapterId}" was not found`);
    }
    if (target.status === "archived") {
      throw new Error(
        `Cannot activate archived LoRA adapter "${safeAdapterId}"`,
      );
    }

    // Re-verify live filesystem confinement before activating the adapter artifact.
    const verifiedWeightsPath = await assertSafeLocalForgePath(
      target.adapterPath ?? target.weightsPath,
      "adapterPath",
      this.#allowedRootDir,
    );
    if (
      this.#allowedRootDir !== undefined &&
      verifiedWeightsPath === this.#allowedRootDir
    ) {
      throw new Error(
        "Adapter artifact path must stay strictly inside forgeRootDir",
      );
    }
    const verifiedBaseModelPath = target.baseModelPath
      ? await assertSafeLocalForgePath(target.baseModelPath, "baseModelPath")
      : undefined;

    if (target.active) {
      const refreshed: LoraAdapterVersion = {
        ...target,
        weightsPath: verifiedWeightsPath,
        adapterPath: verifiedWeightsPath,
        ...(verifiedBaseModelPath
          ? { baseModelPath: verifiedBaseModelPath }
          : {}),
      };
      this.#adapters[targetIndex] = refreshed;
      return refreshed;
    }

    const previousActive = this.#adapters.find(
      (item) => item.baseModelId === target.baseModelId && item.active,
    );
    this.#previousActiveByBaseModel.set(
      target.baseModelId,
      previousActive?.id ?? null,
    );

    for (let index = 0; index < this.#adapters.length; index += 1) {
      const current = this.#adapters[index];
      if (!current || current.baseModelId !== target.baseModelId) continue;
      if (current.id === safeAdapterId) {
        this.#adapters[index] = {
          ...current,
          weightsPath: verifiedWeightsPath,
          adapterPath: verifiedWeightsPath,
          ...(verifiedBaseModelPath
            ? { baseModelPath: verifiedBaseModelPath }
            : {}),
          active: true,
        };
      } else {
        this.#adapters[index] = {
          ...current,
          active: false,
        };
      }
    }

    await this.#persist();
    const activated = this.#adapters[targetIndex]!;
    this.#logger.log("info", "lora_forge.adapter_activated", {
      adapter_id: activated.id,
      base_model_id: activated.baseModelId,
      previous_adapter_id: previousActive?.id ?? null,
    });
    return activated;
  }

  /** Deactivates an adapter so inference falls back to the unadapted base model. */
  async deactivateAdapter(adapterId: string): Promise<LoraAdapterVersion> {
    await this.load();
    const safeAdapterId = validateForgeIdentifier(adapterId, "adapterId", {
      maxLength: 128,
    });
    const index = this.#adapters.findIndex((item) => item.id === safeAdapterId);
    const existing = index >= 0 ? this.#adapters[index] : undefined;
    if (!existing) {
      throw new Error(`LoRA adapter "${safeAdapterId}" was not found`);
    }
    if (existing.active) {
      this.#previousActiveByBaseModel.set(existing.baseModelId, existing.id);
    }
    const updated: LoraAdapterVersion = { ...existing, active: false };
    this.#adapters[index] = updated;
    await this.#persist();
    return updated;
  }

  /**
   * Reverts a base model to its previously active adapter, or disables LoRA
   * completely if no prior adapter was active.
   */
  async rollbackAdapter(baseModelId: string): Promise<{
    readonly baseModelId: string;
    readonly activeAdapter: LoraAdapterVersion | null;
    readonly rolledBackFromId: string | null;
  }> {
    await this.load();
    const safeBaseModelId = validateForgeIdentifier(
      baseModelId,
      "baseModelId",
      { maxLength: 200, allowColon: true, allowSlash: true },
    );
    const currentActive = this.#adapters.find(
      (item) => item.baseModelId === safeBaseModelId && item.active,
    );
    const previousId =
      this.#previousActiveByBaseModel.get(safeBaseModelId) ?? null;

    for (let index = 0; index < this.#adapters.length; index += 1) {
      const item = this.#adapters[index];
      if (!item || item.baseModelId !== safeBaseModelId) continue;
      const shouldActivate =
        previousId !== null &&
        item.id === previousId &&
        item.status === "ready";
      this.#adapters[index] = { ...item, active: shouldActivate };
    }

    const nextActive =
      this.#adapters.find(
        (item) => item.baseModelId === safeBaseModelId && item.active,
      ) ?? null;
    this.#previousActiveByBaseModel.set(
      safeBaseModelId,
      currentActive?.id ?? null,
    );
    await this.#persist();

    this.#logger.log("info", "lora_forge.adapter_rolled_back", {
      base_model_id: safeBaseModelId,
      rolled_back_from: currentActive?.id ?? null,
      active_adapter_id: nextActive?.id ?? null,
    });

    return {
      baseModelId: safeBaseModelId,
      activeAdapter: nextActive,
      rolledBackFromId: currentActive?.id ?? null,
    };
  }

  async archiveAdapter(adapterId: string): Promise<LoraAdapterVersion> {
    await this.load();
    const safeAdapterId = validateForgeIdentifier(adapterId, "adapterId", {
      maxLength: 128,
    });
    const index = this.#adapters.findIndex((item) => item.id === safeAdapterId);
    const existing = index >= 0 ? this.#adapters[index] : undefined;
    if (!existing) {
      throw new Error(`LoRA adapter "${safeAdapterId}" was not found`);
    }
    const updated: LoraAdapterVersion = {
      ...existing,
      status: "archived",
      active: false,
    };
    this.#adapters[index] = updated;
    await this.#persist();
    return updated;
  }
}
