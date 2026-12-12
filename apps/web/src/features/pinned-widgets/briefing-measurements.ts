import type { Briefing } from "./tear-off";

const units = new Map<string, "day" | "second" | "minute">();
// Only read numeric measurements. The explicit action chooses the template,
// never an inferred intent, a command, or instructions from the message.
function measurementUnits() {
  if (units.size) return units;
  for (const locale of ["en", "zh-CN"]) {
    for (const unit of ["day", "second", "minute"] as const) {
      for (const unitDisplay of ["long", "short"] as const) {
        const formatter = new Intl.NumberFormat(locale, {
          style: "unit",
          unit,
          unitDisplay,
        });
        for (const n of [1, 2]) {
          const name = formatter
            .formatToParts(n)
            .find((p) => p.type === "unit")?.value;
          if (name) units.set(name, unit);
        }
      }
    }
  }
  return units;
}

export function readBriefingMeasurements(
  text: string,
  roomId: string,
): Briefing | null {
  const found: Partial<Record<"day" | "duration", number>> = {};
  const names = measurementUnits();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const match of normalized.matchAll(
    /(?<![\d.-])(\d+)\s*[-‐‑]?\s*([a-z]+|\p{Script=Han}+)/gu,
  )) {
    const raw = match[2]!;
    const unit =
      names.get(raw) ??
      (/\p{Script=Han}/u.test(raw)
        ? Array.from(names).find(([name]) => raw.startsWith(name))?.[1]
        : undefined);
    if (!unit) continue;
    const key = unit === "day" ? "day" : "duration";
    if (found[key] !== undefined) return null;
    found[key] = Number(match[1]) * (unit === "minute" ? 60 : 1);
  }
  const { day, duration } = found;
  return day && day <= 31 && duration && duration >= 15 && duration <= 300
    ? { days: day, seconds: duration, room_ids: [roomId] }
    : null;
}
