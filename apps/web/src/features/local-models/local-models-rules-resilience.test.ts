import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  blockedReason,
  diskStorageSummary,
  hasMemoryFitShortfall,
  hostBlocker,
  loadCheck,
  memoryReclaimable,
  modelEntries,
  modelFitsCurrentMemory,
  modelStatus,
  poolHolderBytes,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
} from "./local-models-rules";
import { assignableLocalModelAgents } from "./local-model-agents";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  modelView,
} from "./local-models-test-support";

it.each([
  [76.3, false, false],
  [10, false, false],
  [9, false, true],
  [76.3, true, true],
] as const)(
  "reports disk pressure with %s GiB free and download failure %s",
  (free, failed, warning) => {
    const computer = labView().computer;
    const model = localModel({
      id: "large",
      name: "Large",
      state: failed ? "failed" : "absent",
      availability: {
        downloadable: false,
        reason: { code: "DISK_INSUFFICIENT", need_bytes: gb(120) },
      },
      ...(failed ? { error: { code: "DISK_INSUFFICIENT" } } : {}),
    });
    const view = labView({
      computer: {
        ...computer,
        host: { ...computer.host!, disk_free_bytes: gb(free) },
      },
      models: [modelView(model)],
    });
    expect(diskStorageSummary(view).lowDisk).toBe(warning);
  },
);

describe("local-models Go null slice resilience (#1196)", () => {
  it("handles null pool holders, external_holders, host gpus, pools, and models without throwing", () => {
    const nullPool = {
      ...gpuPool(0, 16, []),
      external_holders: null as never,
      holders: null as never,
      used_bytes: gb(6),
    };
    const emptyExternalPool = {
      ...gpuPool(0, 16, []),
      external_holders: [],
      holders: null as never,
      used_bytes: gb(6),
    };
    const fitModel = localModel({
      fit: "gpu",
      id: "null-safe-fit",
      memory_bytes: gb(8),
      name: "Null Safe Fit",
      pool: "gpu:0",
      recommended: true,
      state: "absent",
    });
    const unavailableModel = localModel({
      availability: {
        downloadable: false,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(10),
          need_bytes: gb(12),
        },
      },
      fit: "none",
      id: "null-safe-reclaimable",
      memory_bytes: gb(12),
      name: "Null Safe Reclaimable",
      state: "absent",
    });
    const idleModel = localModel({
      fit: "gpu",
      id: "null-safe-idle",
      memory_bytes: gb(12),
      name: "Null Safe Idle",
      pool: "gpu:0",
      state: "idle",
    });

    const base = labView();
    const viewWithNullSlices = {
      ...base,
      computer: {
        ...base.computer,
        host: {
          ...base.computer.host!,
          gpus: null as never,
        },
      },
      models: [
        modelView(fitModel),
        modelView(unavailableModel),
        modelView(idleModel),
      ],
      pools: [nullPool],
    };

    expect(poolHolderBytes(nullPool)).toBe(0);
    expect(poolOtherBytes(nullPool)).toBe(gb(6));
    expect(poolUnaccountedBytes(nullPool)).toBe(0);
    expect(poolOtherBytes(emptyExternalPool)).toBe(0);
    expect(poolUnaccountedBytes(emptyExternalPool)).toBe(gb(6));
    expect(poolLabel(viewWithNullSlices, nullPool, translate)).toBe("GPU 0");
    expect(modelFitsCurrentMemory(viewWithNullSlices, fitModel)).toBe(true);
    expect(modelEntries(viewWithNullSlices).map((e) => e.model.id)).toEqual([
      "null-safe-idle",
      "null-safe-fit",
      "null-safe-reclaimable",
    ]);
    expect(memoryReclaimable(viewWithNullSlices, unavailableModel)).toBe(true);
    expect(loadCheck(viewWithNullSlices, idleModel)?.kept).toEqual([]);
    expect(hostBlocker(viewWithNullSlices)).toBeNull();

    const viewWithNullPoolsAndModels = {
      ...viewWithNullSlices,
      models: null as never,
      pools: null as never,
    };
    expect(modelEntries(viewWithNullPoolsAndModels)).toEqual([]);
    expect(hostBlocker(viewWithNullPoolsAndModels)).toBeNull();
    expect(
      memoryReclaimable(viewWithNullPoolsAndModels, unavailableModel),
    ).toBe(false);
  });

  it("handles missing or null model.availability without throwing (#1305)", () => {
    const missingAvailability = {
      ...localModel({
        fit: "gpu",
        id: "missing-availability",
        memory_bytes: gb(4),
        name: "Missing Availability",
        pool: "gpu:0",
        state: "absent",
      }),
      availability: undefined as never,
    };
    const nullAvailability = {
      ...localModel({
        fit: "gpu",
        id: "null-availability",
        memory_bytes: gb(4),
        name: "Null Availability",
        pool: "gpu:0",
        state: "absent",
      }),
      availability: null as never,
    };

    const view = {
      ...labView(),
      models: [modelView(missingAvailability), modelView(nullAvailability)],
    };

    expect(modelStatus(missingAvailability)).toBe("unavailable");
    expect(modelStatus(nullAvailability)).toBe("unavailable");
    expect(hasMemoryFitShortfall(missingAvailability)).toBe(false);
    expect(hasMemoryFitShortfall(nullAvailability)).toBe(false);
    expect(blockedReason(missingAvailability)).toBe("unsupported");
    expect(blockedReason(nullAvailability)).toBe("unsupported");
    expect(memoryReclaimable(view, missingAvailability)).toBe(false);
    expect(hostBlocker(view)).toBeNull();
    const entries = modelEntries(view);
    expect(entries.map((entry) => entry.status)).toEqual([
      "unavailable",
      "unavailable",
    ]);
    expect(diskStorageSummary(view, entries).lowDisk).toBe(false);
    expect(
      assignableLocalModelAgents({
        agents: [],
        availability: [
          {
            actor_id: "agent-1",
            availability: null,
          } as never,
        ],
        computerId: "comp-1",
        currentActorId: "human-1",
      }),
    ).toEqual([]);
  });

  it("skips null model entries instead of throwing while listing host blockers", () => {
    const valid = localModel({
      id: "null-neighbor",
      name: "Null Neighbor",
      state: "loaded",
    });
    const view = {
      ...labView(),
      models: [null, modelView(valid)] as never,
    };

    expect(() => hostBlocker(view)).not.toThrow();
    expect(hostBlocker(view)).toBeNull();
    expect(modelEntries(view).map((entry) => entry.model.id)).toEqual([
      "null-neighbor",
    ]);
  });
});
