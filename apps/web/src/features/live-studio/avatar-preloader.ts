import {
  AGENT_FIGURE_NAMES,
  agentAvatarAppearance,
  type AgentAvatarMotion,
  avatarKeyFromSeed,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";

/**
 * Explicit closed allowlist of the curated music character stems served under
 * same-origin `/agent-avatars/<figure>.svg`. Any untrusted or malformed input
 * (including path-traversal payloads) is rejected and mapped deterministically
 * onto this closed set before constructing an asset URL.
 */
export const ALLOWED_AVATAR_FIGURES: ReadonlySet<string> = new Set(
  AGENT_FIGURE_NAMES,
);

const CANONICAL_FIGURE_PATTERN = /^[a-z0-9_]+$/u;
const DEFAULT_PRELOAD_TIMEOUT_MS = 2_500;
const FALLBACK_FIGURE = AGENT_FIGURE_NAMES[0] ?? "note_01";

export interface ResolvedStudioAvatar {
  readonly color: string;
  readonly figure: string;
  readonly motion: AgentAvatarMotion;
  readonly url: string;
}

export interface AvatarMotionTransform {
  readonly dx: number;
  readonly dy: number;
  readonly rotationRad: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface PreloadStudioAvatarsOptions {
  readonly createImage?: () => HTMLImageElement;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Deterministic 32-bit FNV-1a hash for phase staggering and fallback seeding. */
export function hashActorSeed(seed: string): number {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Validates a raw figure stem strictly against the closed 24-figure allowlist
 * and returns a safe canonical figure name.
 */
export function sanitizeAvatarFigure(
  rawFigure: string | null | undefined,
  fallbackSeed = "agent",
): string {
  if (
    typeof rawFigure === "string" &&
    CANONICAL_FIGURE_PATTERN.test(rawFigure) &&
    ALLOWED_AVATAR_FIGURES.has(rawFigure)
  ) {
    return rawFigure;
  }
  const seeded = agentAvatarAppearance(
    avatarKeyFromSeed(fallbackSeed || "agent"),
  );
  if (
    CANONICAL_FIGURE_PATTERN.test(seeded.figure) &&
    ALLOWED_AVATAR_FIGURES.has(seeded.figure)
  ) {
    return seeded.figure;
  }
  return FALLBACK_FIGURE;
}

/**
 * Constructs a guaranteed same-origin `/agent-avatars/<allowlisted>.svg` URL.
 * Rejects path traversal, URL encoding, uppercase, and unknown names.
 */
export function buildSafeAvatarUrl(
  rawFigure: string | null | undefined,
  fallbackSeed = "agent",
): string {
  const safeFigure = sanitizeAvatarFigure(rawFigure, fallbackSeed);
  return `/agent-avatars/${safeFigure}.svg`;
}

/**
 * Resolves an Agent's studio portrait appearance so Canvas and 2.5D standees
 * ALWAYS render one of the 24 real animal portraits (never a single-letter
 * block), mapping `image:RRGGBB` keys deterministically to a real animal figure
 * while preserving the character's theme color.
 */
export function resolveSafeStudioAvatar({
  actorId,
  avatarKey,
  displayName,
}: {
  readonly actorId?: string;
  readonly avatarKey?: string;
  readonly displayName: string;
}): ResolvedStudioAvatar {
  const seed = actorId?.trim() || displayName.trim() || "agent";
  const resolvedKey = resolveAgentAvatarKey({
    actorId,
    avatarKey,
    name: displayName,
  });
  const appearance = agentAvatarAppearance(resolvedKey);

  if (appearance.kind === "image") {
    const seededAppearance = agentAvatarAppearance(avatarKeyFromSeed(seed));
    const safeFigure = sanitizeAvatarFigure(seededAppearance.figure, seed);
    return {
      color: appearance.color || seededAppearance.color,
      figure: safeFigure,
      motion: seededAppearance.motion,
      url: buildSafeAvatarUrl(safeFigure, seed),
    };
  }

  const safeFigure = sanitizeAvatarFigure(appearance.figure, seed);
  return {
    color: appearance.color,
    figure: safeFigure,
    motion: appearance.motion,
    url: buildSafeAvatarUrl(safeFigure, seed),
  };
}

/**
 * Evaluates distinct kinematics for all native `AgentAvatarMotion` families
 * from `agent-avatar.ts`, phase-staggered deterministically by `phaseOffset`.
 */
export function computeAvatarMotionTransform(
  motion: AgentAvatarMotion,
  timeSec: number,
  phaseOffset: number,
  intensity = 1,
): AvatarMotionTransform {
  const k = Math.max(0, Math.min(1.5, intensity));
  if (k === 0) {
    return { dx: 0, dy: 0, rotationRad: 0, scaleX: 1, scaleY: 1 };
  }

  switch (motion) {
    case "bob": {
      const w = timeSec * 2.6 + phaseOffset;
      return {
        dx: 0,
        dy: Math.sin(w) * -2.6 * k,
        rotationRad: Math.sin(w * 0.5) * 0.03 * k,
        scaleX: 1 + Math.sin(w) * 0.015 * k,
        scaleY: 1 - Math.sin(w) * 0.015 * k,
      };
    }
    case "sway": {
      const w = timeSec * 1.85 + phaseOffset;
      return {
        dx: Math.sin(w) * 1.5 * k,
        dy: Math.cos(w * 2) * -0.8 * k,
        rotationRad: Math.sin(w) * 0.068 * k,
        scaleX: 1,
        scaleY: 1,
      };
    }
    case "pulse": {
      const w = timeSec * 2.5 + phaseOffset;
      const beat = Math.pow((Math.sin(w) + 1) * 0.5, 2);
      return {
        dx: 0,
        dy: -beat * 1.5 * k,
        rotationRad: 0,
        scaleX: 1 + beat * 0.052 * k,
        scaleY: 1 + beat * 0.052 * k,
      };
    }
  }
}

const loadedImageCache = new Map<string, HTMLImageElement>();
const inflightLoads = new Map<string, Promise<HTMLImageElement | null>>();

function isJsdomEnvironment(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string" &&
    navigator.userAgent.toLowerCase().includes("jsdom")
  );
}

/** Returns an already-loaded avatar image from the session cache if ready. */
export function getCachedAvatarImage(figure: string): HTMLImageElement | null {
  const safe = sanitizeAvatarFigure(figure);
  const img = loadedImageCache.get(safe);
  if (img && img.complete && img.naturalWidth > 0) {
    return img;
  }
  return null;
}

function loadSingleAvatar(
  safeFigure: string,
  options: PreloadStudioAvatarsOptions,
): Promise<HTMLImageElement | null> {
  const cached = getCachedAvatarImage(safeFigure);
  if (cached) return Promise.resolve(cached);

  if (options.signal?.aborted) {
    return Promise.resolve(null);
  }

  // In jsdom unit tests without an explicit createImage mock, resolve
  // immediately so test suites never stall waiting for network image loads.
  if (
    !options.createImage &&
    (typeof Image === "undefined" || isJsdomEnvironment())
  ) {
    return Promise.resolve(null);
  }

  const existing = inflightLoads.get(safeFigure);
  if (existing && !options.createImage) {
    return existing;
  }

  const timeoutMs = Math.max(
    100,
    options.timeoutMs ?? DEFAULT_PRELOAD_TIMEOUT_MS,
  );
  const url = buildSafeAvatarUrl(safeFigure);

  const promise = new Promise<HTMLImageElement | null>((resolve) => {
    const img = options.createImage ? options.createImage() : new Image();
    let settled = false;

    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
      }
      options.signal?.removeEventListener("abort", handleAbort);
    };

    const finish = (value: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (value && value.naturalWidth > 0) {
        loadedImageCache.set(safeFigure, value);
      }
      resolve(value);
    };

    const handleAbort = () => finish(null);

    const timer = globalThis.setTimeout(() => {
      finish(null);
    }, timeoutMs);

    options.signal?.addEventListener("abort", handleAbort, { once: true });

    img.decoding = "async";
    img.onload = () => {
      finish(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      finish(null);
    };
    img.src = url;

    if (img.complete && img.naturalWidth > 0) {
      finish(img);
    }
  }).finally(() => {
    if (!options.createImage) {
      inflightLoads.delete(safeFigure);
    }
  });

  if (!options.createImage) {
    inflightLoads.set(safeFigure, promise);
  }
  return promise;
}

/**
 * Preloads the requested subset of the 24 curated same-origin animal portraits
 * with caching, timeout guard (~2500ms), and AbortSignal cancellation.
 */
export async function preloadStudioAvatars(
  figures: readonly string[],
  options: PreloadStudioAvatarsOptions = {},
): Promise<ReadonlyMap<string, HTMLImageElement | null>> {
  const uniqueSafeFigures = [
    ...new Set(figures.map((figure) => sanitizeAvatarFigure(figure))),
  ];
  const entries = await Promise.all(
    uniqueSafeFigures.map(
      async (figure) =>
        [figure, await loadSingleAvatar(figure, options)] as const,
    ),
  );
  return new Map(entries);
}

/** Clears the in-memory avatar cache between unit tests. */
export function clearAvatarPreloaderCacheForTest(): void {
  loadedImageCache.clear();
  inflightLoads.clear();
}
