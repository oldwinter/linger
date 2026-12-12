import { useSyncExternalStore } from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

export type Briefing = components["schemas"]["CommuteBriefing"];

export type TearOffSource = { tenantId: string } & (
  | { widgetId: string }
  | { roomId: string; messageId: string; settings: Briefing | null }
);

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

interface Panel {
  source: TearOffSource;
  popup: Window | null;
}
let panel: Panel | null = null;
const listeners = new Set<() => void>();
function publish(next: Panel | null) {
  panel = next;
  for (const fn of listeners) fn();
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function useTearOff() {
  return useSyncExternalStore(subscribe, () => panel);
}

export function openTearOff(source: TearOffSource) {
  if (panel?.popup && !panel.popup.closed) panel.popup.close();
  let popup: Window | null = null;
  if (!window.matchMedia("(pointer: coarse)").matches) {
    try {
      popup = window.open(
        "",
        "linger-commute-card",
        "popup,width=430,height=670",
      );
    } catch {
      /* The in-page card also works when popups are unavailable. */
    }
  }
  const next = { source, popup };
  publish(next);
  popup?.addEventListener(
    "pagehide",
    () => {
      if (panel === next) publish(null);
    },
    { once: true },
  );
}
export function closeTearOff() {
  const popup = panel?.popup;
  publish(null);
  popup?.close();
}
