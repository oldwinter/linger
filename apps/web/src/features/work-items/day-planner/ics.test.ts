import { describe, it, expect } from "vitest";
import ICAL from "ical.js";
import { importBusy } from "./ics";
import { exportCalendar } from "./saved-plan";

function calendar(...events: string[]) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...events.map((body, i) =>
      ["BEGIN:VEVENT", `UID:${i}`, body, "END:VEVENT"].join("\r\n"),
    ),
    "END:VCALENDAR",
  ].join("\r\n");
}
const daily =
  "DTSTART;TZID=America/New_York:20260307T090000\r\nDTEND;TZID=America/New_York:20260307T100000\r\nRRULE:FREQ=DAILY;COUNT=4\r\nEXDATE;TZID=America/New_York:20260309T090000";
describe("local calendar files", () => {
  it("expands across the DST transition and merges repeated events, skipping exceptions, free and cancelled time", () => {
    const file = calendar(
      daily,
      daily,
      "DTSTART:20260308T090000Z\r\nDURATION:PT2H\r\nSTATUS:CANCELLED",
      "DTSTART;VALUE=DATE:20260308\r\nTRANSP:TRANSPARENT",
    );
    expect(importBusy(file, "2026-03-07", "UTC")).toEqual([
      {
        start: Date.parse("2026-03-07T14:00Z"),
        end: Date.parse("2026-03-07T15:00Z"),
      },
    ]);
    expect(importBusy(file, "2026-03-08", "UTC")).toEqual([
      {
        start: Date.parse("2026-03-08T13:00Z"),
        end: Date.parse("2026-03-08T14:00Z"),
      },
    ]);
    expect(importBusy(file, "2026-03-09", "UTC")).toEqual([]);
    const changed = calendar(
      daily,
      "RECURRENCE-ID;TZID=America/New_York:20260308T090000\r\nDTSTART:20260308T170000Z\r\nDURATION:PT30M",
    ).replace("UID:1", "UID:0");
    expect(importBusy(changed, "2026-03-08", "UTC")).toEqual([
      {
        start: Date.parse("2026-03-08T17:00Z"),
        end: Date.parse("2026-03-08T17:30Z"),
      },
    ]);
  });
  it("handles all-day fall-back and rejects nonexistent and unknown zoned times", () => {
    expect(
      importBusy(
        calendar("DTSTART;VALUE=DATE:20261101"),
        "2026-11-01",
        "America/New_York",
      ),
    ).toEqual([
      {
        start: Date.parse("2026-11-01T04:00Z"),
        end: Date.parse("2026-11-02T05:00Z"),
      },
    ]);
    for (const zone of ["America/New_York", "Unknown/Zone"]) {
      expect(() =>
        importBusy(
          calendar(`DTSTART;TZID=${zone}:20260308T023000\r\nDURATION:PT1H`),
          "2026-03-08",
          "UTC",
        ),
      ).toThrow();
    }
  });
  it("distinguishes wall days from elapsed hours and compares UTC exclusions in the event zone", () => {
    const oneHour =
      "DTSTART;TZID=America/New_York:20260308T013000\r\nDURATION:PT1H";
    expect(importBusy(calendar(oneHour), "2026-03-08", "UTC")).toEqual([
      {
        start: Date.parse("2026-03-08T06:30Z"),
        end: Date.parse("2026-03-08T07:30Z"),
      },
    ]);
    expect(
      importBusy(
        calendar(daily + "\r\nEXDATE:20260308T130000Z"),
        "2026-03-08",
        "UTC",
      ),
    ).toEqual([]);
  });
  it("accepts free/busy without event details", () => {
    expect(
      importBusy(
        "BEGIN:VCALENDAR\nBEGIN:VFREEBUSY\nFREEBUSY:20260308T100000Z/20260308T110000Z\nFREEBUSY;FBTYPE=FREE:20260308T120000Z/PT1H\nEND:VFREEBUSY\nEND:VCALENDAR",
        "2026-03-08",
        "UTC",
      ),
    ).toEqual([
      {
        start: Date.parse("2026-03-08T10:00Z"),
        end: Date.parse("2026-03-08T11:00Z"),
      },
    ]);
  });
  it("round-trips only scheduled blocks, escapes titles and keeps export UIDs stable", async () => {
    const start = Date.parse("2026-11-01T06:15Z");
    const day = {
      date: "2026-11-01",
      from: "00:00",
      until: "18:00",
      lunch: false,
      pause: "12:00",
      resume: "13:00",
    };
    const task = {
      id: "private-id",
      minutes: 45,
      deadline: "",
      locked: true,
      start,
    };
    const plan = {
      day,
      uid: crypto.randomUUID(),
      zone: "America/New_York",
      tasks: [
        task,
        { ...task, id: "skipped", start: undefined, locked: false },
      ],
    };
    const title = "Review, notes; \\ section\r\nEND:VEVENT\r\nBEGIN:VEVENT";
    const file = await exportCalendar(plan, new Map([[task.id, title]]));
    expect(file).not.toContain(task.id);
    expect(file).toContain(plan.uid);
    const events = new ICAL.Component(ICAL.parse(file)).getAllSubcomponents(
      "vevent",
    );
    expect(events).toHaveLength(1);
    expect(new ICAL.Event(events[0]).summary).toBe(title.replaceAll("\r", ""));
    expect(importBusy(file, day.date, plan.zone)).toEqual([
      { start, end: start + 45 * 60000 },
    ]);
  });
});
