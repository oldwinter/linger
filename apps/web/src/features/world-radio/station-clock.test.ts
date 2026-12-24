import { describe, expect, it } from "vitest";

import { FALLBACK_SEED_STATIONS } from "./catalog";
import { civilClockAt, stationClock } from "./station-clock";

const december = new Date("2026-12-24T00:32:00Z");
const july = new Date("2026-07-24T00:32:00Z");

describe("World Radio civil clocks", () => {
  it.each([
    ["Canberra ACT", "11:32", "10:32"],
    ["  Canberra,  ACT ", "11:32", "10:32"],
    ["Sydney NSW", "11:32", "10:32"],
    ["Melbourne", "11:32", "10:32"],
    ["Brisbane", "10:32", "10:32"],
    ["Adelaide", "11:02", "10:02"],
    ["Darwin", "10:02", "10:02"],
    ["Perth WA", "08:32", "08:32"],
    ["Lord Howe Island", "11:32", "11:02"],
  ])("uses the rules for %s in both seasons", (city, summer, winter) => {
    const place = { countryCode: "AU", city };
    expect(stationClock(place, december)?.hhmm).toBe(summer);
    expect(stationClock(place, july)?.hhmm).toBe(winter);
  });

  it("handles both sides of the ACT spring clock change", () => {
    const place = { countryCode: "au", city: "canberra" };
    expect(stationClock(place, new Date("2026-10-03T15:59Z"))?.hhmm).toBe(
      "01:59",
    );
    expect(stationClock(place, new Date("2026-10-03T16:00Z"))?.hhmm).toBe(
      "03:00",
    );
  });

  it("keeps the postcard date with the clock across midnight in either direction", () => {
    expect(
      stationClock(
        { countryCode: "NP", city: "Kathmandu" },
        new Date("2026-12-31T18:15Z"),
      ),
    ).toEqual({
      hhmm: "00:00",
      dateStamp: "2027.01.01",
    });
    expect(
      stationClock({ countryCode: "US", city: "New York" }, december),
    ).toEqual({
      hhmm: "19:32",
      dateStamp: "2026.12.23",
    });
  });

  it("resolves all offline seeds without using a country default", () => {
    for (const station of FALLBACK_SEED_STATIONS) {
      expect(stationClock(station, december), station.city).not.toBeNull();
    }
    for (const city of [
      "",
      "AU",
      "Australia",
      "New South Wales",
      "Canberra relay",
    ]) {
      expect(stationClock({ countryCode: "AU", city }, december)).toBeNull();
    }
    expect(
      stationClock({ countryCode: "US", city: "Sydney" }, december),
    ).toBeNull();
  });

  it("omits unavailable zones and invalid instants without using the device clock", () => {
    expect(civilClockAt("Invalid/Zone", december)).toBeNull();
    expect(civilClockAt("", december)).toBeNull();
    expect(civilClockAt("Australia/Sydney", new Date(NaN))).toBeNull();
  });
});
