import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { decodeColumnarCatalog, FALLBACK_SEED_STATIONS } from "./catalog";
import { civilClockAt, stationCivilClock, stationClock } from "./station-clock";

const december = new Date("2026-12-24T00:32:00Z");
const july = new Date("2026-07-24T00:32:00Z");

describe("World Radio civil clocks", () => {
  it.each([
    ["Canberra ACT", "11:32", "10:32"],
    ["  Canberra,  ACT ", "11:32", "10:32"],
    [", Canberra, ACT, ", "11:32", "10:32"],
    ["Sydney NSW", "11:32", "10:32"],
    ["Melbourne", "11:32", "10:32"],
    ["Brisbane", "10:32", "10:32"],
    ["Adelaide", "11:02", "10:02"],
    ["Darwin", "10:02", "10:02"],
    ["Perth WA", "08:32", "08:32"],
    ["Lord Howe Island", "11:32", "11:02"],
  ])("uses the rules for %s in both seasons", (city, summer, winter) => {
    const place = { countryCode: "AU", city };
    expect(stationCivilClock(place, december)?.hhmm).toBe(summer);
    expect(stationCivilClock(place, july)?.hhmm).toBe(winter);
  });

  it("handles both sides of the ACT spring clock change", () => {
    const place = { countryCode: "au", city: "canberra" };
    expect(stationCivilClock(place, new Date("2026-10-03T15:59Z"))?.hhmm).toBe(
      "01:59",
    );
    expect(stationCivilClock(place, new Date("2026-10-03T16:00Z"))?.hhmm).toBe(
      "03:00",
    );
  });

  it.each([
    ["MX", "Ciudad de México", "18:32", "18:32"],
    ["MX", "Ciudad de Mexico", "18:32", "18:32"],
    ["TR", "İstanbul", "03:32", "03:32"],
    ["PT", "Lisboa", "00:32", "01:32"],
    ["CH", "Zu\u0308rich", "01:32", "02:32"],
    ["AT", "Wien", "01:32", "02:32"],
    ["CA", "Toronto, ON", "19:32", "20:32"],
    ["BR", "São Paulo", "21:32", "21:32"],
    ["RU", "Moskva", "03:32", "03:32"],
    ["RU", "Novosibirsk", "07:32", "07:32"],
    ["DE", "Nordrhein-Westfalen", "01:32", "02:32"],
    ["US", "California", "16:32", "17:32"],
  ])(
    "uses the full local place name in %s for %s",
    (countryCode, city, winter, summer) => {
      expect(stationCivilClock({ countryCode, city }, december)?.hhmm).toBe(
        winter,
      );
      expect(stationCivilClock({ countryCode, city }, july)?.hhmm).toBe(summer);
    },
  );

  it.each([
    ["CA", "Sydney"],
    ["US", "Vienna"],
    ["CA", "London"],
    ["AU", "Western Australia"],
    ["CA", "Ontario"],
    ["US", "Florida"],
    ["MX", "México"],
    ["MX", "Ciudad de México relay"],
  ])(
    "omits ambiguous places and partial matches in %s for %s",
    (countryCode, city) => {
      expect(stationCivilClock({ countryCode, city }, december)).toBeNull();
    },
  );

  it("keeps the postcard date with the clock across midnight in either direction", () => {
    expect(
      stationCivilClock(
        { countryCode: "NP", city: "Kathmandu" },
        new Date("2026-12-31T18:15Z"),
      ),
    ).toEqual({
      hhmm: "00:00",
      dateStamp: "2027.01.01",
    });
    expect(
      stationCivilClock({ countryCode: "US", city: "New York" }, december),
    ).toEqual({
      hhmm: "19:32",
      dateStamp: "2026.12.23",
    });
  });

  it("resolves all offline seeds without using a country default", () => {
    for (const station of FALLBACK_SEED_STATIONS) {
      expect(stationCivilClock(station, december), station.city).not.toBeNull();
    }
    for (const city of [
      "",
      "AU",
      "Australia",
      "New South Wales",
      "Canberra relay",
    ]) {
      expect(
        stationCivilClock({ countryCode: "AU", city }, december),
      ).toBeNull();
    }
    expect(
      stationCivilClock({ countryCode: "US", city: "Sydney" }, december),
    ).toBeNull();
  });

  it("omits unavailable zones and invalid instants without using the device clock", () => {
    expect(civilClockAt("Invalid/Zone", december)).toBeNull();
    expect(civilClockAt("", december)).toBeNull();
    expect(civilClockAt("Australia/Sydney", new Date(NaN))).toBeNull();
  });

  it("retains marked estimates for geolocated rows in the offline directory", () => {
    const path = fileURLToPath(
      new URL(
        "../../../public/world-radio/catalog.v1.json.gz",
        import.meta.url,
      ),
    );
    const raw: unknown = JSON.parse(
      gunzipSync(readFileSync(path)).toString("utf8"),
    );
    const stations = decodeColumnarCatalog(raw)!.stations;
    const clocks = stations.map((station) => stationClock(station, december));
    expect(clocks.every(Boolean)).toBe(true);
    expect(
      clocks.filter((clock) => clock?.kind === "civil").length,
    ).toBeGreaterThan(500);
    expect(clocks.every((clock) => clock && clock.label.length <= 32)).toBe(
      true,
    );
    expect(clocks.every((clock) => clock && clock.text.length <= 6)).toBe(true);
    for (const httpsReady of [true, false]) {
      const group = stations.filter((s) => s.httpsReady === httpsReady);
      expect(
        group.some((s) => stationClock(s, december)?.kind === "estimated"),
      ).toBe(true);
      expect(
        group.some((s) => stationClock(s, december)?.kind === "civil"),
      ).toBe(true);
    }
    const trust = stations.find(
      (s) => s.name === "TrustFM" && s.city === "Canberra ACT",
    )!;
    expect(stationClock(trust, december)).toMatchObject({
      kind: "civil",
      text: "11:32",
    });
    const generic = stations.find((s) => s.city === "Australia")!;
    expect(stationClock(generic, december)).toMatchObject({
      kind: "estimated",
      text: expect.stringMatching(/^≈\d{2}:\d{2}$/u),
      dateStamp: null,
    });
  });

  it("uses a known place on a custom station but never guesses a custom clock", () => {
    const custom = {
      custom: true,
      countryCode: "AU",
      lat: -35.28,
      lon: 149.13,
    };
    expect(
      stationClock({ ...custom, city: "Canberra ACT" }, december),
    ).toMatchObject({
      kind: "civil",
      text: "11:32",
    });
    expect(
      stationClock({ ...custom, city: "My station" }, december),
    ).toBeNull();
  });

  it("keeps the equator and prime meridian distinct from the 0/0 placeholder", () => {
    const place = { countryCode: "XX", city: "" };
    expect(stationClock({ ...place, lat: 0, lon: 30 }, december)?.text).toBe(
      "≈02:32",
    );
    expect(stationClock({ ...place, lat: 50, lon: 0 }, december)?.text).toBe(
      "≈00:32",
    );
    expect(stationClock({ ...place, lat: 0, lon: 0 }, december)).toBeNull();
  });

  it("omits absent, placeholder or invalid coordinates even on a familiar name", () => {
    const place = { countryCode: "AU", city: "Canberra" };
    for (const [lat, lon] of [
      [0, 0],
      [NaN, 150],
      [-35, Infinity],
      [91, 149],
      [-35, -181],
    ] as const) {
      expect(
        stationClock({ ...place, lat, lon, custom: true }, december),
      ).toBeNull();
    }
    expect(
      stationClock({ ...place, lat: -35, lon: 149 }, new Date(NaN)),
    ).toBeNull();
  });
});
