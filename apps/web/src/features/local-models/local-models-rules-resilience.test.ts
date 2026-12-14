import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  hostBlocker,
  loadCheck,
  memoryReclaimable,
  modelEntries,
  modelFitsCurrentMemory,
  poolHolderBytes,
  poolLabel,
  poolOtherBytes,
  poolUnaccountedBytes,
} from "./local-models-rules";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  modelView,
} from "./local-models-test-support";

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
});
