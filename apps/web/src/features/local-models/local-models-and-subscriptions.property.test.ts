import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";

import type {
  LocalModel,
  LocalModelPool,
  LocalModelsView,
} from "./local-models-queries";
import {
  featuredInklingEntry,
  modelEntries,
  modelFitsCurrentMemory,
  modelFitsPoolCapacity,
  poolFreeBytes,
} from "./local-models-rules";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import type {
  ModelSourceMode,
  ModelSourceRuntime,
  ModelSourceStatus,
} from "./model-source-queries";
import { resolveSubscriptionStatus } from "./subscription-panel";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];
type RuntimeStatus = InventoryComputer["runtimes"][number]["status"];

// Covers commits 8601eff0e (local-models-memory-capacity-and-live-fit-recommendations)
// and 372e538dd (subscription-runtime-inventory-resolution).

describe("local-models memory capacity and live fit recommendations [8601eff0e]", () => {
  const fitArb = fc.constantFrom<LocalModel["fit"]>(
    "gpu",
    "unified",
    "system",
    "none",
  );
  const stateArb = fc.constantFrom<LocalModel["state"]>(
    "absent",
    "idle",
    "loaded",
    "downloading",
    "failed",
  );

  const generatedViewArb = fc
    .record({
      gpuLoadedGb: fc.integer({ min: 0, max: 32 }),
      gpuOtherUsedGb: fc.integer({ min: 0, max: 32 }),
      gpuTotalGb: fc.integer({ min: 4, max: 64 }),
      models: fc.array(
        fc.record({
          downloadable: fc.boolean(),
          fit: fitArb,
          hostRamGb: fc.option(fc.integer({ min: 0, max: 96 }), {
            nil: undefined,
          }),
          isInkling: fc.boolean(),
          memoryGb: fc.integer({ min: 1, max: 96 }),
          pool: fc.constantFrom<string | undefined>(
            "gpu:0",
            "system",
            undefined,
          ),
          recommended: fc.boolean(),
          state: stateArb,
        }),
        { minLength: 1, maxLength: 10 },
      ),
      sysLoadedGb: fc.integer({ min: 0, max: 32 }),
      sysOtherUsedGb: fc.integer({ min: 0, max: 32 }),
      sysTotalGb: fc.integer({ min: 8, max: 128 }),
    })
    .map((spec): LocalModelsView => {
      const gpuLoaded = Math.min(spec.gpuLoadedGb, spec.gpuTotalGb);
      const gpuUsed = Math.min(
        spec.gpuTotalGb,
        gpuLoaded + spec.gpuOtherUsedGb,
      );
      const gpu: LocalModelPool = {
        ...gpuPool(
          0,
          spec.gpuTotalGb,
          gpuLoaded > 0
            ? [{ gb: gpuLoaded, id: "loaded-gpu", name: "Loaded GPU" }]
            : [],
        ),
        used_bytes: gb(gpuUsed),
      };

      const sysLoaded = Math.min(spec.sysLoadedGb, spec.sysTotalGb);
      const sysUsed = Math.min(
        spec.sysTotalGb,
        sysLoaded + spec.sysOtherUsedGb,
      );
      const sys: LocalModelPool = {
        ...memoryPool(
          "system",
          spec.sysTotalGb,
          sysLoaded > 0
            ? [{ gb: sysLoaded, id: "loaded-sys", name: "Loaded Sys" }]
            : [],
        ),
        used_bytes: gb(sysUsed),
      };

      const models = spec.models.map((item, index) => {
        const id = item.isInkling
          ? `inkling-2-mini:q${index}`
          : `model-${index}:q4`;
        return modelView(
          localModel({
            availability: { downloadable: item.downloadable },
            fit: item.fit,
            group_id: item.isInkling ? "inkling-2-mini" : undefined,
            host_ram_bytes:
              item.hostRamGb !== undefined ? gb(item.hostRamGb) : undefined,
            id,
            memory_bytes: gb(item.memoryGb),
            name: item.isInkling
              ? `Inkling 2 Mini (${index})`
              : `Model ${index}`,
            pool: item.pool,
            recommended: item.recommended,
            state: item.state,
          }),
        );
      });

      return labView({
        models,
        pools: [gpu, sys],
      });
    });

  it("never assigns a recommendation to a model exceeding pool capacity and enforces live-memory semantics", () => {
    fc.assert(
      fc.property(generatedViewArb, (view) => {
        const entries = modelEntries(view);

        for (const entry of entries) {
          const fitsCap = modelFitsPoolCapacity(view, entry.model);
          const fitsNow = modelFitsCurrentMemory(view, entry.model);

          // Live memory fit implies capacity fit
          if (fitsNow) {
            expect(fitsCap).toBe(true);
          }

          // Verify exact pool capacity & live memory arithmetic against view pools
          if (entry.model.pool === undefined) {
            expect(fitsCap).toBe(view.pools.length === 0);
            expect(fitsNow).toBe(view.pools.length === 0);
          } else {
            const pool = view.pools.find((p) => p.id === entry.model.pool);
            if (pool) {
              const loadedByModels = pool.holders.reduce(
                (sum, holder) =>
                  holder.kind === "model" ? sum + holder.bytes : sum,
                0,
              );
              const roomNow = Math.min(
                pool.total_bytes,
                poolFreeBytes(pool) + loadedByModels,
              );
              if (entry.model.memory_bytes > pool.total_bytes) {
                expect(fitsCap).toBe(false);
                expect(fitsNow).toBe(false);
              }
              if (entry.model.memory_bytes > roomNow) {
                expect(fitsNow).toBe(false);
              }
            }
          }

          // Positive recommendations must always respect hardware capacity,
          // and immediate recommendations must fit live memory now.
          if (entry.recommendation !== undefined) {
            expect(fitsCap).toBe(true);
            expect(entry.status).toBe("available");
          }
          if (
            entry.recommendation === "recommended" ||
            entry.recommendation === "fits_now"
          ) {
            expect(fitsNow).toBe(true);
          }
        }

        const featured = featuredInklingEntry(entries);
        if (featured && featured.recommendation !== undefined) {
          expect(modelFitsPoolCapacity(view, featured.model)).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("resolveSubscriptionStatus inventory resolution [372e538dd]", () => {
  const SUBSCRIPTION_PRIORITY: readonly Exclude<
    TeamHubLocalRuntimeType,
    "pi"
  >[] = [
    "claude",
    "codex",
    "antigravity",
    "gemini",
    "cursor",
    "opencode",
    "hermes",
    "dsh",
  ];

  const allRuntimes: readonly ModelSourceRuntime[] = [
    "pi",
    ...SUBSCRIPTION_PRIORITY,
  ];
  const runtimeStatuses: readonly RuntimeStatus[] = [
    "ready",
    "not_installed",
    "authentication_required",
    "incompatible",
    "error",
  ];
  const modes: readonly ModelSourceMode[] = ["subscription", "local", "byok"];

  const computerArb = fc
    .array(
      fc.record({
        status: fc.constantFrom<RuntimeStatus>(...runtimeStatuses),
        type: fc.constantFrom<TeamHubLocalRuntimeType>(...allRuntimes),
      }),
      { maxLength: 10 },
    )
    .map((items): InventoryComputer => {
      // Deduplicate by runtime type to match real inventory snapshots.
      const seen = new Set<string>();
      const runtimes = items
        .filter((item) => {
          if (seen.has(item.type)) return false;
          seen.add(item.type);
          return true;
        })
        .map((item) => ({
          models: [],
          status: item.status,
          type: item.type,
        }));
      return {
        active_operations: 0,
        computer_id: "comp-1",
        display_name: "Dev Mac",
        last_seen_at: "2026-06-01T00:00:00Z",
        platform: "darwin",
        runtimes,
        status: "online",
        upgrade_required: false,
        workspace_grants: [],
      };
    });

  const statusArb: fc.Arbitrary<ModelSourceStatus> = fc.record({
    byok: fc.constant({
      configured: false,
      key_saved: false,
    }),
    mode: fc.constantFrom<ModelSourceMode>(...modes),
    runtime: fc.constantFrom<ModelSourceRuntime>(...allRuntimes),
    runtime_model: fc.oneof(
      fc.constant(""),
      fc.constant("   "),
      fc.constantFrom("claude-sonnet-4-5", "gpt-5.3-codex", "gemini-2.5-pro"),
    ),
  });

  it("never shows an uninstalled runtime as active/ready, preserves explicit runtime_model, and is idempotent", () => {
    fc.assert(
      fc.property(
        statusArb,
        fc.option(computerArb, { nil: undefined }),
        (status, computer) => {
          const resolved = resolveSubscriptionStatus(status, computer);

          // Idempotence: resolving the returned status yields the exact same resolution.
          const resolvedAgain = resolveSubscriptionStatus(
            resolved.status,
            computer,
          );
          expect(resolvedAgain).toEqual(resolved);

          if (status.mode !== "subscription") {
            expect(resolved.activeRuntime).toBeUndefined();
            expect(resolved.activeRuntimeReady).toBe(true);
            expect(resolved.status).toEqual(status);
            return;
          }

          if (!computer || computer.runtimes.length === 0) {
            expect(resolved.activeRuntime).toBe(status.runtime);
            expect(resolved.activeRuntimeReady).toBe(true);
            return;
          }

          const isReadyInInventory = (rt: ModelSourceRuntime) =>
            computer.runtimes.some(
              (entry) => entry.type === rt && entry.status === "ready",
            );

          if (resolved.activeRuntimeReady) {
            expect(resolved.activeRuntime).toBeDefined();
            expect(resolved.activeRuntime).not.toBe("pi");
            expect(isReadyInInventory(resolved.activeRuntime!)).toBe(true);
          } else {
            expect(resolved.activeRuntime).toBeUndefined();
          }

          const hasExplicitModel = (status.runtime_model ?? "").trim() !== "";
          if (hasExplicitModel) {
            // Non-empty trimmed runtime_model must never silently rewrite status.runtime
            expect(resolved.status.runtime).toBe(status.runtime);
            const expectedReady =
              status.runtime !== "pi" && isReadyInInventory(status.runtime);
            expect(resolved.activeRuntimeReady).toBe(expectedReady);
            expect(resolved.activeRuntime).toBe(
              expectedReady ? status.runtime : undefined,
            );
          } else {
            const reportedReady =
              status.runtime !== "pi" && isReadyInInventory(status.runtime);
            if (reportedReady) {
              expect(resolved.activeRuntime).toBe(status.runtime);
              expect(resolved.activeRuntimeReady).toBe(true);
            } else {
              const firstReady = SUBSCRIPTION_PRIORITY.find((rt) =>
                isReadyInInventory(rt),
              );
              if (firstReady) {
                expect(resolved.activeRuntime).toBe(firstReady);
                expect(resolved.activeRuntimeReady).toBe(true);
                expect(resolved.status.runtime).toBe(firstReady);
              } else {
                expect(resolved.activeRuntime).toBeUndefined();
                expect(resolved.activeRuntimeReady).toBe(false);
              }
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
