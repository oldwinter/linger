import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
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
  readonly weightsPath: string;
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
  readonly weightsPath: string;
  readonly datasetProvenance: AdapterDatasetProvenance;
  readonly finalTrainLoss: number;
  readonly finalEvalLoss?: number;
  readonly totalSteps: number;
  readonly activateImmediately?: boolean;
}

export interface AdapterRegistryOptions {
  readonly registryPath?: string;
  readonly allowedRootDir?: string;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

interface PersistedRegistryDocument {
  readonly version: 1;
  readonly adapters: readonly LoraAdapterVersion[];
  readonly previousActiveByBaseModel: Readonly<Record<string, string | null>>;
}

function isBackendKind(value: unknown): value is LoraBackendKind {
  return value === "mlx" || value === "unsloth_peft";
}

function isDatasetFormat(value: unknown): value is DatasetFormat {
  return value === "sft" || value === "dpo";
}

function isAdapterStatus(value: unknown): value is AdapterVersionStatus {
  return value === "ready" || value === "archived";
}

function parseAdapterVersion(raw: unknown): LoraAdapterVersion | null {
  if (!isRecord(raw) || !isRecord(raw.datasetProvenance)) return null;
  const prov = raw.datasetProvenance;
  if (
    typeof raw.id !== "string" ||
    typeof raw.version !== "number" ||
    typeof raw.name !== "string" ||
    !isBackendKind(raw.backend) ||
    typeof raw.baseModelId !== "string" ||
    typeof raw.weightsPath !== "string" ||
    typeof raw.finalTrainLoss !== "number" ||
    typeof raw.totalSteps !== "number" ||
    typeof raw.createdAt !== "string" ||
    !isAdapterStatus(raw.status) ||
    typeof raw.active !== "boolean" ||
    typeof prov.datasetId !== "string" ||
    !isDatasetFormat(prov.format) ||
    typeof prov.trainCount !== "number" ||
    typeof prov.evalCount !== "number" ||
    typeof prov.totalRedactions !== "number" ||
    typeof prov.manifestSha256 !== "string"
  ) {
    return null;
  }

  return {
    id: raw.id,
    version: raw.version,
    name: raw.name,
    backend: raw.backend,
    baseModelId: raw.baseModelId,
    weightsPath: raw.weightsPath,
    datasetProvenance: {
      datasetId: prov.datasetId,
      format: prov.format,
      trainCount: prov.trainCount,
      evalCount: prov.evalCount,
      totalRedactions: prov.totalRedactions,
      manifestSha256: prov.manifestSha256,
    },
    finalTrainLoss: raw.finalTrainLoss,
    ...(typeof raw.finalEvalLoss === "number"
      ? { finalEvalLoss: raw.finalEvalLoss }
      : {}),
    totalSteps: raw.totalSteps,
    createdAt: raw.createdAt,
    status: raw.status,
    active: raw.active,
  };
}

/**
 * Tracks versioned personal LoRA adapters with hot-swap activation and
 * one-step rollback per base model.
 */
export class LoraAdapterRegistry {
  readonly #registryPath: string | undefined;
  readonly #allowedRootDir: string | undefined;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #adapters: LoraAdapterVersion[] = [];
  readonly #previousActiveByBaseModel = new Map<string, string | null>();
  #loaded = false;

  constructor(options: AdapterRegistryOptions = {}) {
    this.#registryPath = options.registryPath;
    this.#allowedRootDir = options.allowedRootDir;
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
    this.#loaded = true;
    if (!this.#registryPath) return;

    let raw: string;
    try {
      raw = await fs.readFile(this.#registryPath, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.adapters)) {
      throw new Error(`Malformed adapter registry at ${this.#registryPath}`);
    }
    this.#adapters.length = 0;
    for (const item of parsed.adapters) {
      const adapter = parseAdapterVersion(item);
      if (adapter) this.#adapters.push(adapter);
    }
    this.#previousActiveByBaseModel.clear();
    if (isRecord(parsed.previousActiveByBaseModel)) {
      for (const [baseModelId, previousId] of Object.entries(
        parsed.previousActiveByBaseModel,
      )) {
        if (typeof previousId === "string" || previousId === null) {
          this.#previousActiveByBaseModel.set(baseModelId, previousId);
        }
      }
    }
  }

  async #persist(): Promise<void> {
    if (!this.#registryPath) return;
    await fs.mkdir(path.dirname(this.#registryPath), { recursive: true });
    const previousRecord: Record<string, string | null> = {};
    for (const [key, value] of this.#previousActiveByBaseModel.entries()) {
      previousRecord[key] = value;
    }
    const payload: PersistedRegistryDocument = {
      version: 1,
      adapters: this.#adapters,
      previousActiveByBaseModel: previousRecord,
    };
    const tempPath = `${this.#registryPath}.${this.#createId()}.tmp`;
    await fs.writeFile(
      tempPath,
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
    await fs.rename(tempPath, this.#registryPath);
  }

  /**
   * Registers a trained personal LoRA adapter version. Adapters default to
   * inactive so users can evaluate them in the Base-vs-LoRA sandbox first.
   */
  async registerAdapter(
    input: RegisterAdapterInput,
  ): Promise<LoraAdapterVersion> {
    await this.load();
    const baseModelId = input.baseModelId.trim();
    const name = input.name.trim();
    if (baseModelId.length === 0) {
      throw new Error("Adapter registration requires a non-empty baseModelId");
    }
    if (name.length === 0) {
      throw new Error("Adapter registration requires a non-empty name");
    }
    const weightsPath = validateLocalForgePath(
      input.weightsPath,
      "weightsPath",
      this.#allowedRootDir,
    );

    const maxExistingVersion = this.#adapters
      .filter((item) => item.baseModelId === baseModelId)
      .reduce((max, item) => Math.max(max, item.version), 0);

    const adapter: LoraAdapterVersion = {
      id: input.id?.trim() || `lora_${this.#createId().slice(0, 12)}`,
      version: maxExistingVersion + 1,
      name,
      backend: input.backend,
      baseModelId,
      weightsPath,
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
    return this.#adapters.find((item) => item.id === adapterId) ?? null;
  }

  async getActiveAdapter(
    baseModelId: string,
  ): Promise<LoraAdapterVersion | null> {
    await this.load();
    return (
      this.#adapters.find(
        (item) => item.baseModelId === baseModelId && item.active,
      ) ?? null
    );
  }

  /**
   * Hot-swaps the active LoRA adapter for its base model, remembering the prior
   * active adapter ID so rollback restores the previous state in one step.
   */
  async activateAdapter(adapterId: string): Promise<LoraAdapterVersion> {
    await this.load();
    const targetIndex = this.#adapters.findIndex(
      (item) => item.id === adapterId,
    );
    const target = targetIndex >= 0 ? this.#adapters[targetIndex] : undefined;
    if (!target) {
      throw new Error(`LoRA adapter "${adapterId}" was not found`);
    }
    if (target.status === "archived") {
      throw new Error(`Cannot activate archived LoRA adapter "${adapterId}"`);
    }
    if (target.active) {
      return target;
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
      this.#adapters[index] = {
        ...current,
        active: current.id === adapterId,
      };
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
    const index = this.#adapters.findIndex((item) => item.id === adapterId);
    const existing = index >= 0 ? this.#adapters[index] : undefined;
    if (!existing) {
      throw new Error(`LoRA adapter "${adapterId}" was not found`);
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
    const currentActive = this.#adapters.find(
      (item) => item.baseModelId === baseModelId && item.active,
    );
    const previousId = this.#previousActiveByBaseModel.get(baseModelId) ?? null;

    for (let index = 0; index < this.#adapters.length; index += 1) {
      const item = this.#adapters[index];
      if (!item || item.baseModelId !== baseModelId) continue;
      const shouldActivate =
        previousId !== null &&
        item.id === previousId &&
        item.status === "ready";
      this.#adapters[index] = { ...item, active: shouldActivate };
    }

    const nextActive =
      this.#adapters.find(
        (item) => item.baseModelId === baseModelId && item.active,
      ) ?? null;
    this.#previousActiveByBaseModel.set(baseModelId, currentActive?.id ?? null);
    await this.#persist();

    this.#logger.log("info", "lora_forge.adapter_rolled_back", {
      base_model_id: baseModelId,
      rolled_back_from: currentActive?.id ?? null,
      active_adapter_id: nextActive?.id ?? null,
    });

    return {
      baseModelId,
      activeAdapter: nextActive,
      rolledBackFromId: currentActive?.id ?? null,
    };
  }

  async archiveAdapter(adapterId: string): Promise<LoraAdapterVersion> {
    await this.load();
    const index = this.#adapters.findIndex((item) => item.id === adapterId);
    const existing = index >= 0 ? this.#adapters[index] : undefined;
    if (!existing) {
      throw new Error(`LoRA adapter "${adapterId}" was not found`);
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
