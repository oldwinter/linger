import { Temporal } from "@js-temporal/polyfill";
import ICAL from "ical.js";
import { merged, type Interval } from "./schedule";

type CalendarProperty = InstanceType<typeof ICAL.Property>;
type CalendarTime = InstanceType<typeof ICAL.Time>;

function timestamp(
  value: CalendarTime,
  property: CalendarProperty | null,
  localZone: string,
  days = 0,
) {
  if (value.zone === ICAL.Timezone.utcTimezone)
    return value.toUnixTime() * 1000 + days * 86400000;
  const zone = property?.getParameter("tzid") ?? localZone;
  if (typeof zone !== "string") throw new Error("Invalid time zone");
  const { year, month, day, hour, minute, second } = value;
  const time = Temporal.ZonedDateTime.from(
    { year, month, day, hour, minute, second, timeZone: zone },
    { overflow: "reject" },
  );
  if (time.hour !== hour || time.minute !== minute)
    throw new Error("Nonexistent local time");
  return days ? time.add({ days }).epochMilliseconds : time.epochMilliseconds;
}

// Resolve each occurrence in its own zone, including files with IANA TZID
// references but no embedded VTIMEZONE. Never retain titles or attendees.
export function importBusy(text: string, date: string, localZone: string) {
  const calendar = new ICAL.Component(ICAL.parse(text.trim()));
  if (calendar.name !== "vcalendar") throw new Error("Expected a calendar");
  if (
    String(calendar.getFirstPropertyValue("method")).toUpperCase() === "CANCEL"
  )
    throw new Error("Expected a complete calendar");
  const midnight = Temporal.PlainDate.from(date).toZonedDateTime(localZone);
  const end = midnight.add({ days: 1 }).epochMilliseconds;
  const busy: Interval[] = [];
  const exceptions = new Map<string, Set<number>>();
  const entries = calendar.getAllSubcomponents("vevent");
  for (const component of entries) {
    const recurrence = component.getFirstPropertyValue("recurrence-id");
    if (recurrence instanceof ICAL.Time) {
      if (component.getFirstProperty("recurrence-id")?.getParameter("range"))
        throw new Error("Unsupported recurrence range");
      const id = String(component.getFirstPropertyValue("uid"));
      const dates = exceptions.get(id) ?? new Set<number>();
      dates.add(
        timestamp(
          recurrence,
          component.getFirstProperty("recurrence-id"),
          localZone,
        ),
      );
      exceptions.set(id, dates);
    }
  }
  let budget = 50_000;
  for (const component of entries) {
    if (
      String(component.getFirstPropertyValue("status")).toUpperCase() ===
        "CANCELLED" ||
      String(component.getFirstPropertyValue("transp")).toUpperCase() ===
        "TRANSPARENT"
    )
      continue;
    const event = new ICAL.Event(component, { exceptions: [] });
    const startProperty = component.getFirstProperty("dtstart");
    const start = timestamp(event.startDate, startProperty, localZone);
    // A DTEND gives every recurrence the same exact elapsed duration.
    // DURATION days are wall days and its smaller units are elapsed time.
    const nominal = component.hasProperty("duration") || event.startDate.isDate;
    const days = nominal ? event.duration.days + event.duration.weeks * 7 : 0;
    const duration = nominal
      ? (event.duration.toSeconds() - days * 86400) * 1000
      : timestamp(
          event.endDate,
          component.getFirstProperty("dtend") ?? startProperty,
          localZone,
        ) - start;
    if (days < 0 || duration < 0) throw new Error("Invalid interval");
    const skipped = new Set(
      event.isRecurrenceException() ? undefined : exceptions.get(event.uid),
    );
    for (const property of component.getAllProperties("exdate")) {
      for (const value of property.getValues()) {
        if (!(value instanceof ICAL.Time)) throw new Error("Invalid exception");
        skipped.add(timestamp(value, property, localZone));
      }
    }
    // Compare absolute instants ourselves when a UTC EXDATE excludes an
    // IANA local occurrence in a file without VTIMEZONE definitions.
    component.removeAllProperties("exdate");
    const iterator = event.isRecurring() ? event.iterator() : undefined;
    let occurrence: CalendarTime | undefined = iterator
      ? iterator.next()
      : event.startDate;
    while (occurrence) {
      if (--budget < 0) throw new Error("Too many occurrences");
      const from = timestamp(occurrence, startProperty, localZone);
      if (from >= end) break;
      const to =
        (days ? timestamp(occurrence, startProperty, localZone, days) : from) +
        duration;
      if (to > midnight.epochMilliseconds && to > from && !skipped.has(from)) {
        busy.push({
          start: Math.max(from, midnight.epochMilliseconds),
          end: Math.min(to, end),
        });
      }
      occurrence = iterator?.next();
    }
  }
  for (const component of calendar.getAllSubcomponents("vfreebusy")) {
    for (const property of component.getAllProperties("freebusy")) {
      if (property.getParameter("fbtype") === "FREE") continue;
      for (const period of property.getValues()) {
        if (!(period instanceof ICAL.Period))
          throw new Error("Invalid free/busy period");
        const start = period.start.toUnixTime() * 1000;
        const until = period.getEnd().toUnixTime() * 1000;
        if (!(start < until)) throw new Error("Invalid free/busy interval");
        if (start < end && until > midnight.epochMilliseconds)
          busy.push({
            start: Math.max(start, midnight.epochMilliseconds),
            end: Math.min(until, end),
          });
      }
    }
  }
  const result = merged(busy);
  if (result.length > 1500) throw new Error("Too many separate intervals");
  return result;
}
