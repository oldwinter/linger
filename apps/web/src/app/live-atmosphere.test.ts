// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATMOSPHERE_STORAGE_KEY,
  computeAtmospherePhaseForCoords,
  computeAtmospherePhaseForLocalClock,
  getLiveAtmosphereSnapshot,
  initLiveAtmosphere,
  publishWorldRadioAtmosphereStation,
  resetLiveAtmosphereForTest,
  setLiveAtmosphereCity,
  setLiveAtmosphereEnabled,
  setLiveAtmospherePhaseOverride,
  setLiveAtmosphereSyncWorldRadio,
} from "./live-atmosphere";
import {
  OFFLINE_ATMOSPHERE_CITIES,
  offlineAtmosphereCityLabel,
} from "./live-atmosphere-cities";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { resetThemeForTest, setThemePreference } from "./theme";

afterEach(() => {
  resetLiveAtmosphereForTest();
  resetThemeForTest();
  resetLanguageForTest();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Subtle Live Atmosphere (offline solar & World Radio sync)", () => {
  it("computes dawn, noon, dusk, and night cleanly from local wall-clock time without network or geolocation", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 6, 30)),
    ).toBe("dawn");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 13, 0)),
    ).toBe("noon");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 18, 15)),
    ).toBe("dusk");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 23, 0)),
    ).toBe("night");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("computes astronomical solar phase offline for selected city coordinates", () => {
    // 2026-06-21 03:00 UTC is noon in Tokyo (UTC+9, 12:00 local) and night in New York (23:00 EDT).
    const solsticeUtc = new Date("2026-06-21T03:00:00Z");
    expect(computeAtmospherePhaseForCoords(35.68, 139.69, solsticeUtc)).toBe(
      "noon",
    );
    expect(computeAtmospherePhaseForCoords(40.71, -74.01, solsticeUtc)).toBe(
      "night",
    );
  });

  it("applies DOM attributes, suppresses glow on Pure Black theme, and persists toggles", () => {
    initLiveAtmosphere();
    setLiveAtmospherePhaseOverride("dusk");
    expect(document.documentElement.dataset.atmosphere).toBe("on");
    expect(document.documentElement.dataset.atmospherePhase).toBe("dusk");
    expect(document.documentElement.dataset.atmosphereSource).toBe("manual");

    // Switching to Pure Black theme keeps OLED pure black with zero ambient glow.
    setThemePreference("black");
    expect(getLiveAtmosphereSnapshot().suppressedByBlackTheme).toBe(true);
    expect(getLiveAtmosphereSnapshot().effectiveEnabled).toBe(false);
    expect(document.documentElement.dataset.atmosphere).toBe("off");

    // Returning to dark restores atmosphere automatically.
    setThemePreference("dark");
    expect(getLiveAtmosphereSnapshot().effectiveEnabled).toBe(true);
    expect(document.documentElement.dataset.atmosphere).toBe("on");

    // One-click off toggle persists in storage.
    setLiveAtmosphereEnabled(false);
    expect(document.documentElement.dataset.atmosphere).toBe("off");
    expect(localStorage.getItem(ATMOSPHERE_STORAGE_KEY)).toContain(
      '"enabled":false',
    );
  });

  it("links naturally with World Radio playback and falls back to offline city/local clock when stopped", () => {
    initLiveAtmosphere();
    setLiveAtmosphereCity("tokyo");
    expect(getLiveAtmosphereSnapshot().source).toBe("city");
    expect(getLiveAtmosphereSnapshot().activeCity?.id).toBe("tokyo");

    publishWorldRadioAtmosphereStation({
      city: "Reykjavik",
      countryCode: "IS",
      lat: 64.15,
      lon: -21.94,
    });
    expect(getLiveAtmosphereSnapshot().source).toBe("world-radio");
    expect(getLiveAtmosphereSnapshot().worldRadioStation?.city).toBe(
      "Reykjavik",
    );

    // Turning off World Radio sync returns immediately to the chosen offline city.
    setLiveAtmosphereSyncWorldRadio(false);
    expect(getLiveAtmosphereSnapshot().source).toBe("city");

    // Re-enabling sync and clearing the station returns to city.
    setLiveAtmosphereSyncWorldRadio(true);
    expect(getLiveAtmosphereSnapshot().source).toBe("world-radio");
    publishWorldRadioAtmosphereStation(null);
    expect(getLiveAtmosphereSnapshot().source).toBe("city");
  });

  it("localizes offline atmosphere city names in zh-CN (#1528)", async () => {
    await setLanguage("zh-CN");
    const shanghai = OFFLINE_ATMOSPHERE_CITIES.find((c) => c.id === "shanghai");
    const tokyo = OFFLINE_ATMOSPHERE_CITIES.find((c) => c.id === "tokyo");
    expect(shanghai && offlineAtmosphereCityLabel(shanghai, translate)).toBe(
      zhCN.liveAtmosphere.cityShanghai,
    );
    expect(tokyo && offlineAtmosphereCityLabel(tokyo, translate)).toBe(
      zhCN.liveAtmosphere.cityTokyo,
    );
  });

  it("renders the glow as a non-blocking top overlay above work surfaces while suppressing World Radio and Pure Black", () => {
    const css = readFileSync(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "visual-theme.css",
      ),
      "utf8",
    );

    // Must render via .app-shell::after (not occluded .app-shell::before) at z-index 35.
    expect(css).not.toMatch(/\.app-shell::before\b/u);
    const afterBlock = css.match(/\.app-shell::after\s*\{([^}]*)\}/u)?.[1];
    expect(afterBlock).toBeDefined();
    expect(afterBlock).toMatch(/position:\s*fixed;/u);
    expect(afterBlock).toMatch(/inset:\s*0 0 auto 0;/u);
    expect(afterBlock).toMatch(/height:\s*240px;/u);
    expect(afterBlock).toMatch(/pointer-events:\s*none;/u);
    expect(afterBlock).toMatch(/z-index:\s*35;/u);

    // Gradient centers sit on the top viewport edge instead of clipped off-screen negative y.
    expect(css).toMatch(/at 22% 0%/u);
    expect(css).toMatch(/at 80% 0%/u);
    expect(css).not.toMatch(/at \d+% -\d+%/u);

    // World Radio full-screen stage and Pure Black OLED stay completely clean.
    expect(css).toMatch(
      /:root\[data-atmosphere="on"\]\s+\.app-shell:has\(\.wr-stage\)::after[\s\S]*?opacity:\s*0;/u,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\]\[data-theme-variant="black"\]\s+\.app-shell::after[\s\S]*?opacity:\s*0;/u,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\]\[data-theme-variant="black"\][\s\S]*--app-atmosphere-glow:\s*none;/u,
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.app-shell::after\s*\{\s*transition:\s*none;\s*\}\s*\}/u,
    );
  });
});
