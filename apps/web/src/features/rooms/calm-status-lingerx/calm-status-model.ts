import { cn } from "@/lib/cn";

export type CalmStatusTone =
  | "running"
  | "attention"
  | "queued"
  | "online"
  | "idle"
  | "success"
  | "error";

export type CalmStatusSize = "xs" | "sm" | "md";

export interface CalmStatusTokenSpec {
  readonly dotClass: string;
  readonly haloClass: string;
  readonly defaultHalo: boolean;
  readonly sizeClass: string;
}

const SIZE_CLASSES: Readonly<Record<CalmStatusSize, string>> = {
  xs: "size-1.5",
  sm: "size-2",
  md: "size-2.5",
};

const SUCCESS_RING = [
  "bg-app-success",
  "ring-(--app-status-success-border)",
] as const;

const TONE_DOT_AND_RING: Readonly<
  Record<CalmStatusTone, readonly [dot: string, ring: string]>
> = {
  running: SUCCESS_RING,
  attention: ["bg-app-warning", "ring-(--app-status-warning-border)"],
  queued: ["bg-app-info", "ring-(--app-info)/25"],
  online: SUCCESS_RING,
  idle: ["bg-app-border-strong", ""],
  success: ["bg-app-success", ""],
  error: ["bg-app-danger", "ring-(--app-status-danger-border)"],
};

export function resolveCalmStatusTokens(
  tone: CalmStatusTone,
  size: CalmStatusSize = "xs",
): CalmStatusTokenSpec {
  const [dotClass, ring] = TONE_DOT_AND_RING[tone];
  return {
    dotClass,
    haloClass: ring ? `ring-2 ${ring}` : "",
    defaultHalo: ring.length > 0,
    sizeClass: SIZE_CLASSES[size],
  };
}

export function resolveCalmStatusClassName(
  tone: CalmStatusTone,
  size: CalmStatusSize = "xs",
  halo?: boolean,
  className?: string,
): string {
  const [dotClass, ring] = TONE_DOT_AND_RING[tone];
  return cn(
    "inline-block shrink-0 rounded-full",
    SIZE_CLASSES[size],
    dotClass,
    (halo ?? ring.length > 0) && ring && `ring-2 ${ring}`,
    className,
  );
}

/**
 * Single-pass O(n) accessible label sanitizer with zero regexes and strict
 * UTF-16 surrogate-pair safety. Iterates Unicode code points via `for..of`,
 * collapses whitespace via a boolean flag, skips ASCII/zero-width control
 * characters and lone surrogates, and truncates cleanly at `maxCodePoints`
 * with a Unicode ellipsis.
 */
export function sanitizeCalmStatusLabel(
  raw: string | null | undefined,
  maxCodePoints = 48,
): string {
  if (typeof raw !== "string" || !raw || maxCodePoints <= 0) return "";
  let out = "";
  let count = 0;
  let space = false;

  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x20 || ch.trim() === "") {
      if (
        count > 0 &&
        cp !== 0xfeff &&
        (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d) || cp > 0x7f)
      ) {
        space = true;
      }
      continue;
    }
    if (
      (cp >= 0x7f && cp <= 0x9f) ||
      (cp >= 0xd800 && cp <= 0xdfff) ||
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x2060
    ) {
      continue;
    }
    if (space) {
      if (count + 1 >= maxCodePoints) return `${out}\u2026`;
      out += " ";
      count += 1;
      space = false;
    }
    if (count >= maxCodePoints) return `${out}\u2026`;
    out += ch;
    count += 1;
  }

  return out;
}
