// Memory's business days follow the process time zone (set TZ to change it):
// the Daily window, Session dates, meeting folders and the scheduler calendar.

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** `YYYY-MM-DD` of the instant in the process time zone. */
export function localDate(instant: Date | string = new Date()): string {
  const value = new Date(instant);
  return `${padYear(value.getFullYear())}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

export function assertDateString(value: string): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(
      `Expected a valid calendar date in YYYY-MM-DD format, got ${value}`,
    );
  }
  return value;
}

export function previousDate(date: string): string {
  assertDateString(date);
  return shiftUtcDate(date, -1);
}

/** The instants a local date spans: 23 or 25 hours across a DST change. */
export function localDateWindow(date: string): {
  startIso: string;
  endIso: string;
} {
  assertDateString(date);
  // Parsing the ISO date as a string preserves years 0000–0099. The numeric
  // Date constructor treats those years as 1900–1999.
  const start = new Date(`${date}T00:00:00`);
  const nextDate = shiftUtcDate(date, 1);
  const end = new Date(`${nextDate}T00:00:00`);
  return {
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function padYear(value: number): string {
  return String(value).padStart(4, "0");
}

function shiftUtcDate(date: string, delta: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + delta);
  return value.toISOString().slice(0, 10);
}

/** The instant as ISO 8601 in the process time zone, with its UTC offset. */
export function localIsoString(instant: Date): string {
  const offset = -instant.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const minutes = Math.abs(offset);
  return `${localDate(instant)}T${[
    instant.getHours(),
    instant.getMinutes(),
    instant.getSeconds(),
  ]
    .map((value) => pad(value))
    .join(":")}${sign}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function localMeetingTime(start: Date): string {
  return [start.getHours(), start.getMinutes(), start.getSeconds()]
    .map((value) => pad(value))
    .join("-");
}
