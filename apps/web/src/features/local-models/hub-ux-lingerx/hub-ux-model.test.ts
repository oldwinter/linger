import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/local-models-hub-ux.zh-CN.json";

import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import type { LocalModel, LocalModelsView } from "../local-models-queries";
import {
  buildModelGroups,
  modelEntries,
  modelStatus,
  type ModelEntry,
} from "../local-models-rules";
import {
  gb,
  gpuPool,
  localModel,
  memoryPool,
  modelView,
} from "../local-models-test-support";
import { localModelsHubUxMessages as m } from "./hub-ux.messages";
import {
  assessModelFluency,
  clearSessionFitFilter,
  countMatchingFitGroups,
  evaluateVariantFit,
  findBestFittingVariant,
  fluencyTierLabel,
  formatQuantDisplay,
  groupHasFittingVariant,
  isEntryFitsNow,
  quantTierLabel,
  readSessionFitFilter,
  resolveActiveVariant,
  resolveQuantTier,
  resolveVariantInstallBadge,
  writeSessionFitFilter,
} from "./hub-ux-model";

afterEach(() => {
  resetLanguageForTest();
  clearSessionFitFilter();
});

function makeView(
  models: readonly LocalModel[],
  pools = [gpuPool(0, 16), memoryPool("system", 32)],
): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Dev Mac",
      host: {
        arch: "arm64",
        disk_free_bytes: gb(200),
        engine_label: "llama.cpp · Metal",
        gpus: [],
        os_label: "macOS 26",
        platform: "darwin",
        ram_total_bytes: gb(24),
      },
      status: "online",
    },
    models: models.map((model) => modelView(model)),
    observed_at: "2026-12-22T07:00:00Z",
    pools,
    viewer_is_owner: true,
  };
}

function toEntry(model: LocalModel): ModelEntry {
  return {
    model,
    status: modelStatus(model),
    used_by: [],
  };
}

describe("hub-ux-model hardware fit classification and group linkage", () => {
  it("classifies fits_now, tight, and exceeds deterministically across structured and legacy snapshots", () => {
    const fitsExplicit = localModel({
      fit: "gpu",
      fits_now: true,
      id: "m-fits",
      memory_bytes: gb(8),
      name: "Fits Model",
      pool: "gpu:0",
    });
    const tightExplicit = localModel({
      fit: "gpu",
      fits_now: false,
      id: "m-tight",
      memory_bytes: gb(14),
      name: "Tight Model",
      pool: "gpu:0",
    });
    const exceedsNone = localModel({
      availability: { downloadable: false },
      fit: "none",
      fits_now: false,
      id: "m-exceeds",
      memory_bytes: gb(40),
      name: "Exceeds Model",
      pool: undefined,
    });
    const diskShort = localModel({
      availability: {
        downloadable: false,
        reason: { code: "DISK_INSUFFICIENT" },
      },
      fit: "gpu",
      id: "m-disk",
      memory_bytes: gb(6),
      name: "Disk Short",
      pool: "gpu:0",
    });
    const standbyNoRoom = localModel({
      fit: "gpu",
      id: "m-standby",
      memory_bytes: gb(12),
      name: "Standby Model",
      note: { code: "NO_ROOM_TO_LOAD" },
      pool: "gpu:0",
      state: "idle",
    });
    const legacyFits = localModel({
      fit: "gpu",
      id: "m-legacy-fits",
      memory_bytes: gb(8),
      name: "Legacy Fits",
      pool: "gpu:0",
    });
    const legacyBusy = localModel({
      availability: {
        downloadable: true,
        reason: {
          code: "MEMORY_INSUFFICIENT",
          have_bytes: gb(4),
          memory_kind: "vram",
          need_bytes: gb(10),
        },
      },
      fit: "gpu",
      id: "m-legacy-busy",
      memory_bytes: gb(10),
      name: "Legacy Busy",
      pool: "gpu:0",
    });
    const legacyExceedsCapacity = localModel({
      fit: "gpu",
      id: "m-legacy-cap",
      memory_bytes: gb(20),
      name: "Legacy Exceeds",
      pool: "gpu:0",
    });

    const view = makeView([
      fitsExplicit,
      tightExplicit,
      exceedsNone,
      diskShort,
      standbyNoRoom,
      legacyFits,
      legacyBusy,
      legacyExceedsCapacity,
    ]);

    expect(evaluateVariantFit(view, toEntry(fitsExplicit))).toBe("fits_now");
    expect(isEntryFitsNow(view, toEntry(fitsExplicit))).toBe(true);
    expect(evaluateVariantFit(view, toEntry(tightExplicit))).toBe("tight");
    expect(isEntryFitsNow(view, toEntry(tightExplicit))).toBe(false);
    expect(evaluateVariantFit(view, toEntry(exceedsNone))).toBe("exceeds");
    expect(evaluateVariantFit(view, toEntry(diskShort))).toBe("tight");
    expect(evaluateVariantFit(view, toEntry(standbyNoRoom))).toBe("tight");
    expect(evaluateVariantFit(view, toEntry(legacyFits))).toBe("fits_now");
    expect(evaluateVariantFit(view, toEntry(legacyBusy))).toBe("tight");
    expect(evaluateVariantFit(view, toEntry(legacyExceedsCapacity))).toBe(
      "exceeds",
    );
  });

  it("auto-switches a multi-variant group to its best fitting variant when fitsOnly is enabled", () => {
    const tightDefault = localModel({
      best_for_tier: true,
      display_name: "Qwen3 14B",
      download_bytes: gb(11.8),
      fit: "unified",
      fits_now: false,
      group_id: "qwen3-14b",
      id: "qwen3-14b:Q6_K",
      memory_bytes: gb(16.8),
      name: "Qwen3 14B (Q6_K)",
      pool: "unified",
      quant: "Q6_K",
      suitability_rank: 1,
    });
    const fittingQ4 = localModel({
      display_name: "Qwen3 14B",
      download_bytes: gb(8.4),
      fit: "unified",
      fits_now: true,
      group_id: "qwen3-14b",
      id: "qwen3-14b:Q4_K_M",
      memory_bytes: gb(10.2),
      name: "Qwen3 14B (Q4_K_M)",
      pool: "unified",
      quant: "Q4_K_M",
      suitability_rank: 2,
    });
    const fittingIq3 = localModel({
      display_name: "Qwen3 14B",
      download_bytes: gb(6.2),
      fit: "unified",
      fits_now: true,
      group_id: "qwen3-14b",
      id: "qwen3-14b:IQ3_S",
      memory_bytes: gb(7.5),
      name: "Qwen3 14B (IQ3_S)",
      pool: "unified",
      quant: "IQ3_S",
      suitability_rank: 3,
    });
    const tooLargeOnly = localModel({
      availability: { downloadable: false },
      fit: "none",
      fits_now: false,
      group_id: "llama-70b",
      id: "llama-70b:Q4_K_M",
      memory_bytes: gb(46),
      name: "Llama 70B",
      pool: undefined,
    });

    const view = makeView(
      [tightDefault, fittingQ4, fittingIq3, tooLargeOnly],
      [memoryPool("unified", 19.2)],
    );
    const sections = buildModelGroups(modelEntries(view));
    const qwenGroup = sections.market[0]!;
    const blockedGroup = sections.blocked[0]!;

    expect(qwenGroup.defaultEntry.model.id).toBe("qwen3-14b:Q6_K");
    expect(groupHasFittingVariant(view, qwenGroup)).toBe(true);
    expect(groupHasFittingVariant(view, blockedGroup)).toBe(false);
    expect(countMatchingFitGroups(view, [qwenGroup, blockedGroup])).toBe(1);
    expect(findBestFittingVariant(view, qwenGroup)?.model.id).toBe(
      "qwen3-14b:Q4_K_M",
    );

    // Without fitsOnly, group uses its default entry.
    expect(
      resolveActiveVariant(qwenGroup, undefined, { fitsOnly: false, view }),
    ).toMatchObject({
      autoSwitchedForFit: false,
      entry: { model: { id: "qwen3-14b:Q6_K" } },
    });

    // With fitsOnly enabled, group auto-switches to the best fitting variant.
    expect(
      resolveActiveVariant(qwenGroup, undefined, { fitsOnly: true, view }),
    ).toMatchObject({
      autoSwitchedForFit: true,
      entry: { model: { id: "qwen3-14b:Q4_K_M" } },
    });

    // Explicit user selection is preserved without auto-switch flag.
    expect(
      resolveActiveVariant(qwenGroup, "qwen3-14b:IQ3_S", {
        fitsOnly: true,
        view,
      }),
    ).toMatchObject({
      autoSwitchedForFit: false,
      entry: { model: { id: "qwen3-14b:IQ3_S" } },
    });
  });
});

describe("hub-ux-model quantization tier mapping and install badges", () => {
  it("resolves quant tiers from structured fidelity, bpw, and quant tags cleanly", () => {
    expect(
      resolveQuantTier({ quant: "Q4_K_M", quant_fidelity: "ultra_compact" }),
    ).toBe("ultra_light");
    expect(
      resolveQuantTier({ quant: "Q4_K_M", quant_fidelity: "compact" }),
    ).toBe("light");
    expect(
      resolveQuantTier({ quant: "Q4_K_M", quant_fidelity: "balanced" }),
    ).toBe("balanced");
    expect(
      resolveQuantTier({
        quant: "GSQ-RCO-IQ3_S",
        quant_fidelity: "high_fidelity_compact",
      }),
    ).toBe("high_quality");
    expect(
      resolveQuantTier({ quant: "Q8_0", quant_fidelity: "near_lossless" }),
    ).toBe("near_lossless");

    // BPW fallback when fidelity is absent.
    expect(resolveQuantTier({ bits_per_weight: 2.3, quant: "custom" })).toBe(
      "ultra_light",
    );
    expect(resolveQuantTier({ bits_per_weight: 3.4, quant: "custom" })).toBe(
      "light",
    );
    expect(resolveQuantTier({ bits_per_weight: 4.5, quant: "custom" })).toBe(
      "balanced",
    );
    expect(resolveQuantTier({ bits_per_weight: 6.5, quant: "custom" })).toBe(
      "high_quality",
    );
    expect(resolveQuantTier({ bits_per_weight: 8.0, quant: "custom" })).toBe(
      "near_lossless",
    );

    // Quant tag fallback when both fidelity and bpw are absent.
    expect(resolveQuantTier({ quant: "IQ2_XXS" })).toBe("ultra_light");
    expect(resolveQuantTier({ quant: "UD-IQ3_S" })).toBe("light");
    expect(resolveQuantTier({ quant: "MLX 4-bit" })).toBe("balanced");
    expect(resolveQuantTier({ quant: "Q6_K" })).toBe("high_quality");
    expect(resolveQuantTier({ quant: "Q8_0" })).toBe("near_lossless");
  });

  it("hides technical quant tags and bpw in Simple Mode while exposing them in Expert Mode", () => {
    const model = {
      bits_per_weight: 4.85,
      quant: "Q4_K_M",
      quant_fidelity: "balanced" as const,
    };

    const simpleDisplay = formatQuantDisplay(model, true, translate);
    expect(simpleDisplay.primaryLabel).toBe("Balanced");
    expect(simpleDisplay.technicalTag).toBeUndefined();
    expect(simpleDisplay.bpwLabel).toBeUndefined();
    expect(simpleDisplay.primaryLabel).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);

    const expertDisplay = formatQuantDisplay(model, false, translate);
    expect(expertDisplay.primaryLabel).toBe("Balanced");
    expect(expertDisplay.technicalTag).toBe("Q4_K_M");
    expect(expertDisplay.bpwLabel).toBe("4.85 bpw");
  });

  it("maps entry status to install badges while omitting stopped partial downloads", () => {
    expect(
      resolveVariantInstallBadge(
        toEntry(localModel({ id: "a", name: "A", state: "loaded" })),
      ),
    ).toBe("loaded");
    expect(
      resolveVariantInstallBadge(
        toEntry(localModel({ id: "b", name: "B", state: "idle" })),
      ),
    ).toBe("downloaded");
    expect(
      resolveVariantInstallBadge(
        toEntry(localModel({ id: "c", name: "C", state: "downloading" })),
      ),
    ).toBe("downloading");
    expect(
      resolveVariantInstallBadge(
        toEntry(
          localModel({
            error: { code: "DOWNLOAD_FAILED" },
            id: "d",
            name: "D",
            state: "failed",
          }),
        ),
      ),
    ).toBeNull();
    expect(
      resolveVariantInstallBadge(
        toEntry(
          localModel({
            error: { code: "LOAD_NO_ROOM" },
            id: "e",
            name: "E",
            state: "failed",
          }),
        ),
      ),
    ).toBe("failed");
    expect(
      resolveVariantInstallBadge(
        toEntry(localModel({ id: "f", name: "F", state: "absent" })),
      ),
    ).toBeNull();
  });
});

describe("hub-ux-model measured-speed-first fluency assessment", () => {
  it("evaluates exact 4-tier thresholds at every boundary", () => {
    expect(assessModelFluency({ tokens_per_second: 40 })).toEqual({
      bars: 4,
      formattedSpeed: "40.0",
      source: "measured",
      tier: "silky",
      tokensPerSecond: 40,
    });
    expect(assessModelFluency({ tokens_per_second: 112.6 })).toMatchObject({
      bars: 4,
      formattedSpeed: "113",
      source: "measured",
      tier: "silky",
    });
    expect(assessModelFluency({ tokens_per_second: 39.9 })).toMatchObject({
      bars: 3,
      source: "measured",
      tier: "smooth",
    });
    expect(assessModelFluency({ tokens_per_second: 18 })).toMatchObject({
      bars: 3,
      source: "measured",
      tier: "smooth",
    });
    expect(assessModelFluency({ tokens_per_second: 17.9 })).toMatchObject({
      bars: 2,
      source: "measured",
      tier: "moderate",
    });
    expect(assessModelFluency({ tokens_per_second: 8 })).toMatchObject({
      bars: 2,
      source: "measured",
      tier: "moderate",
    });
    expect(assessModelFluency({ tokens_per_second: 7.9 })).toMatchObject({
      bars: 1,
      source: "measured",
      tier: "strained",
    });
    expect(assessModelFluency({ tokens_per_second: 0.4 })).toMatchObject({
      bars: 1,
      source: "measured",
      tier: "strained",
    });
  });

  it("prioritizes measured speed over static estimates and quietly omits missing/invalid speeds", () => {
    expect(
      assessModelFluency({
        estimated_tokens_per_second: 65.0,
        tokens_per_second: 12.4,
      }),
    ).toEqual({
      bars: 2,
      formattedSpeed: "12.4",
      source: "measured",
      tier: "moderate",
      tokensPerSecond: 12.4,
    });

    expect(
      assessModelFluency({
        estimated_tokens_per_second: 31.8,
        tokens_per_second: undefined,
      }),
    ).toEqual({
      bars: 3,
      formattedSpeed: "31.8",
      source: "estimated",
      tier: "smooth",
      tokensPerSecond: 31.8,
    });

    // Zero or non-finite measured falls back cleanly to valid estimate; neither -> null.
    expect(
      assessModelFluency({
        estimated_tokens_per_second: 22.0,
        tokens_per_second: 0,
      }),
    ).toMatchObject({ source: "estimated", tier: "smooth" });
    expect(assessModelFluency({})).toBeNull();
    expect(
      assessModelFluency({
        estimated_tokens_per_second: 0,
        tokens_per_second: 0,
      }),
    ).toBeNull();
    expect(
      assessModelFluency({
        estimated_tokens_per_second: Number.NaN,
        tokens_per_second: -3,
      }),
    ).toBeNull();
  });

  it("persists fit filter state per computer within sessionStorage and degrades gracefully without storage", () => {
    // In Node without webstorage, reads/writes degrade safely to false without throwing.
    expect(readSessionFitFilter("comp-a")).toBe(false);

    const store = new Map<string, string>();
    const fakeSessionStorage: Storage = {
      clear: () => store.clear(),
      getItem: (key) => store.get(key) ?? null,
      key: (index) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
      removeItem: (key) => {
        store.delete(key);
      },
      setItem: (key, value) => {
        store.set(key, value);
      },
    };
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "sessionStorage",
    );
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: fakeSessionStorage,
    });
    try {
      expect(readSessionFitFilter("comp-a")).toBe(false);
      writeSessionFitFilter("comp-a", true);
      expect(readSessionFitFilter("comp-a")).toBe(true);
      expect(readSessionFitFilter("comp-b")).toBe(false);
      writeSessionFitFilter("comp-a", false);
      expect(readSessionFitFilter("comp-a")).toBe(false);
      writeSessionFitFilter("comp-a", true);
      clearSessionFitFilter();
      expect(readSessionFitFilter("comp-a")).toBe(false);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "sessionStorage", originalDescriptor);
      } else {
        delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
      }
    }
  });
});

describe("hub-ux Simple Mode zero-jargon contract (en & zh-CN)", () => {
  const SIMPLE_MESSAGE_KEYS = [
    "fitFilterGroupAria",
    "fitFilterToggleLabel",
    "fitFilterToggleWithCount",
    "fitFilterActiveHint",
    "fitFilterAutoSwitchedBadge",
    "fitFilterAutoSwitchedHint",
    "fitFilterEmptyTitle",
    "fitFilterEmptyCombinedTitle",
    "fitFilterEmptyBody",
    "fitFilterEmptyCombinedBody",
    "fitFilterClearButton",
    "quantSelectorAria",
    "quantSelectorListboxAria",
    "quantSelectorHeader",
    "quantTriggerCompact",
    "quantTierUltraLight",
    "quantTierLight",
    "quantTierBalanced",
    "quantTierHighQuality",
    "quantTierNearLossless",
    "quantFitFitsNow",
    "quantFitTight",
    "quantFitExceeds",
    "quantStatusLoaded",
    "quantStatusLoading",
    "quantStatusDownloading",
    "quantStatusDownloaded",
    "quantStatusFailed",
    "quantBadgeRecommended",
    "quantVariantSelectAction",
    "quantVariantSelectedBadge",
    "fluencyTierSilky",
    "fluencyTierSmooth",
    "fluencyTierModerate",
    "fluencyTierStrained",
    "fluencyMeasuredSimple",
    "fluencyEstimatedShort",
    "fluencyMeasuredTooltipSimple",
    "fluencyEstimatedTooltipSimple",
    "fluencyAriaMeasuredSimple",
    "fluencyAriaEstimatedSimple",
  ] as const;

  it("enforces zero FORBIDDEN_SIMPLE_JARGON_RE leaks across every Simple Mode message in English and zh-CN", async () => {
    const zhCatalog = zhShard.localModelsHubUx;
    for (const key of SIMPLE_MESSAGE_KEYS) {
      const enText = m[key].source;
      expect(typeof enText).toBe("string");
      expect(enText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);

      const zhText = zhCatalog[key];
      expect(typeof zhText).toBe("string");
      expect(zhText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
    }

    // Verify helper labels in zh-CN too.
    await setLanguage("zh-CN");
    for (const tier of [
      "ultra_light",
      "light",
      "balanced",
      "high_quality",
      "near_lossless",
    ] as const) {
      expect(quantTierLabel(tier, translate)).not.toMatch(
        FORBIDDEN_SIMPLE_JARGON_RE,
      );
    }
    for (const fTier of ["silky", "smooth", "moderate", "strained"] as const) {
      expect(fluencyTierLabel(fTier, translate)).not.toMatch(
        FORBIDDEN_SIMPLE_JARGON_RE,
      );
    }
  });
});
