// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeEach, describe, expect, it } from "vitest";

import {
  applyImportedClientPreferences,
  collectClientPreferences,
} from "@/features/agents/package/client-preferences";

import {
  createDefaultWorldRadioPreferences,
  exportWorldRadioPreferences,
  exportWorldRadioPreferencesEnvelope,
  importWorldRadioPreferences,
  MAX_EXPORTED_WORLD_RADIO_BYTES,
  readWorldRadioPreferences,
  writeWorldRadioPreferences,
} from "./world-radio-storage";

interface GoldenVectors {
  readonly canonical_v2_envelope: Record<string, unknown>;
  readonly canonical_auto_theme_envelope: Record<string, unknown>;
  readonly legacy_web_v1_client_preferences: Record<string, unknown>;
  readonly legacy_mobile_v2_envelope: Record<string, unknown>;
  readonly invalid_payloads: readonly unknown[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(
  here,
  "../../../../../contracts/fixtures/world-radio-preferences-vectors.json",
);
const vectors = JSON.parse(readFileSync(fixturePath, "utf8")) as GoldenVectors;

describe("world-radio cross-platform contract (#1063)", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("imports Mobile Schema v2 envelope losslessly and preserves all preferences", () => {
    const accountId = "acc-from-mobile";
    const ok = importWorldRadioPreferences(
      accountId,
      JSON.stringify(vectors.legacy_mobile_v2_envelope),
    );
    expect(ok).toBe(true);

    const restored = readWorldRadioPreferences(accountId);
    expect(restored.favorites).toHaveLength(1);
    expect(restored.favorites[0]).toMatchObject({
      id: "st-iceland-1",
      name: "RUV Ras 2",
      url: "https://ruv-radio-live.akamaized.net/ras2.m3u8",
      countryCode: "IS",
      city: "Reykjavik",
      httpsReady: true,
    });
    expect(restored.exploredCountries).toEqual(["IS", "JP", "PT"]);
    expect(restored.skipKnownLanguages).toEqual(["zh", "en"]);
    expect(restored.languageFilterMode).toBe("learn");
    expect(restored.learnLanguages).toEqual(["is", "ja"]);
    expect(restored.globeTheme).toBe("porcelain-ink");
    expect(restored.autoRoamMinutes).toBe(15);
    expect(restored.totalMinutes).toBe(95);
    expect(restored.customStations).toHaveLength(1);
    expect(restored.customStations[0]).toMatchObject({
      id: "custom-byo",
      name: "My HTTPS Stream",
      url: "https://stream.srg-ssr.ch/m/rsj/mp3_128",
      countryCode: "CH",
      custom: true,
    });
  });

  it("imports canonical v2 envelope, auto globe theme, and legacy Web v1 camelCase payload", async () => {
    const accCanonical = "acc-canonical";
    expect(
      importWorldRadioPreferences(accCanonical, vectors.canonical_v2_envelope),
    ).toBe(true);
    const canonical = readWorldRadioPreferences(accCanonical);
    expect(canonical.favorites[0]?.id).toBe("st-fip-paris");
    expect(canonical.exploredCountries).toEqual(["FR", "JP"]);
    expect(canonical.skipKnownLanguages).toEqual(["zh", "en", "fr"]);
    expect(canonical.languageFilterMode).toBe("learn");
    expect(canonical.learnLanguages).toEqual(["ja", "is"]);
    expect(canonical.globeTheme).toBe("dotscape-glass");
    expect(canonical.autoRoamMinutes).toBe(30);
    expect(canonical.totalMinutes).toBe(42);
    expect(canonical.customStations[0]?.id).toBe("custom-zurich-jazz");

    // Re-export emits canonical snake_case Schema v2 envelope matching Mobile contract.
    const reExported = exportWorldRadioPreferencesEnvelope(accCanonical);
    expect(reExported).toBeDefined();
    expect(reExported?.schema_version).toBe(2);
    expect(reExported?.client_preferences.world_radio).toMatchObject({
      schema_version: 2,
      explored_countries: ["FR", "JP"],
      skip_known_languages: ["zh", "en", "fr"],
      language_filter_mode: "whitelist",
      whitelist_languages: ["ja", "is"],
      globe_theme: "dotscape_glass",
      auto_roam_minutes: 30,
      total_listen_minutes: 42,
    });
    expect(
      reExported?.client_preferences.world_radio.favorites[0]?.station_uuid,
    ).toBe("st-fip-paris");
    expect(
      reExported?.client_preferences.world_radio.custom_stations[0]
        ?.station_uuid,
    ).toBe("custom-zurich-jazz");
    expect(
      new TextEncoder().encode(JSON.stringify(reExported)).byteLength,
    ).toBeLessThanOrEqual(MAX_EXPORTED_WORLD_RADIO_BYTES);

    // Auto theme & "all" language filter mode round-trip cleanly.
    const accAuto = "acc-auto";
    expect(
      importWorldRadioPreferences(
        accAuto,
        vectors.canonical_auto_theme_envelope,
      ),
    ).toBe(true);
    const autoPrefs = readWorldRadioPreferences(accAuto);
    expect(autoPrefs.globeTheme).toBe("auto");
    expect(autoPrefs.languageFilterMode).toBe("all");
    expect(exportWorldRadioPreferences(accAuto)?.globe_theme).toBe("auto");

    // Legacy Web v1 camelCase + kebab-case client_preferences still restores losslessly.
    const accLegacy = "acc-legacy-v1";
    const applied = await applyImportedClientPreferences(
      vectors.legacy_web_v1_client_preferences,
      { accountId: accLegacy },
    );
    expect(applied).toContain("world_radio");
    const legacy = readWorldRadioPreferences(accLegacy);
    expect(legacy.favorites[0]?.id).toBe("st-fip-paris");
    expect(legacy.exploredCountries).toEqual(["FR", "JP"]);
    expect(legacy.languageFilterMode).toBe("learn");
    expect(legacy.learnLanguages).toEqual(["ja", "is"]);
    expect(legacy.globeTheme).toBe("dotscape-glass");
    expect(legacy.totalMinutes).toBe(42);
    expect(legacy.customStations[0]?.id).toBe("custom-zurich-jazz");

    // applyImportedClientPreferences also unwraps standalone Mobile Schema v2 envelopes.
    const accNested = "acc-mobile-nested";
    const appliedNested = await applyImportedClientPreferences(
      vectors.legacy_mobile_v2_envelope,
      { accountId: accNested },
    );
    expect(appliedNested).toContain("world_radio");
    expect(readWorldRadioPreferences(accNested).favorites[0]?.id).toBe(
      "st-iceland-1",
    );

    // collectClientPreferences exports canonical snake_case world_radio inside client_preferences.
    const collected = await collectClientPreferences({
      accountId: accCanonical,
    });
    expect(collected.world_radio?.schema_version).toBe(2);
    expect(collected.world_radio?.total_listen_minutes).toBe(42);
  });

  it("merges safely and rejects invalid or unrecognized payloads without wiping existing favorites", () => {
    const accountId = "acc-protected";
    const seeded = createDefaultWorldRadioPreferences("en-US");
    writeWorldRadioPreferences(accountId, {
      ...seeded,
      globeTheme: "nocturne-brass",
      exploredCountries: ["DE"],
      totalMinutes: 60,
      favorites: [
        {
          id: "st-berlin-local",
          name: "Berlin FluxFM",
          url: "https://streams.fluxfm.de/live/mp3-320/streams.fluxfm.de/",
          countryCode: "DE",
          city: "Berlin",
          lat: 52.52,
          lon: 13.405,
          languages: ["de"],
          tags: ["indie"],
          bitrate: 320,
          codec: "MP3",
          httpsReady: true,
          savedAtMs: 1_700_000_000_000,
        },
      ],
    });

    // Every invalid/unrecognized payload must return false and preserve existing state intact.
    for (const bad of [
      ...vectors.invalid_payloads,
      "{corrupt json",
      "",
      null,
      42,
      [],
    ]) {
      expect(importWorldRadioPreferences(accountId, bad)).toBe(false);
    }

    const afterInvalid = readWorldRadioPreferences(accountId);
    expect(afterInvalid.favorites).toHaveLength(1);
    expect(afterInvalid.favorites[0]?.id).toBe("st-berlin-local");
    expect(afterInvalid.exploredCountries).toEqual(["DE"]);
    expect(afterInvalid.totalMinutes).toBe(60);

    // Valid Mobile import merges alongside existing Berlin favorite instead of overwriting.
    expect(
      importWorldRadioPreferences(accountId, vectors.legacy_mobile_v2_envelope),
    ).toBe(true);
    const merged = readWorldRadioPreferences(accountId);
    expect(merged.favorites.map((f) => f.id)).toEqual([
      "st-berlin-local",
      "st-iceland-1",
    ]);
    expect(merged.exploredCountries).toEqual(["DE", "IS", "JP", "PT"]);
    expect(merged.totalMinutes).toBe(95);
    expect(merged.customStations.map((s) => s.id)).toEqual(["custom-byo"]);
  });
});
