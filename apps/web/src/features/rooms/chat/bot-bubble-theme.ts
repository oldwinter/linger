import type { CSSProperties } from "react";

import { useTheme } from "@/app/theme";
import { useAgentAvatarRecord } from "@/features/rooms/members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import type {
  TeamHubActorRef,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";

export interface BotBubbleTarget {
  readonly id: string;
  readonly displayName: string;
}

export type BotBubbleTone = "dark" | "light";

export interface BotBubblePalette {
  readonly background: string;
  readonly border: string;
  readonly codeBg: string;
  readonly color: string;
  readonly text: string;
  readonly tone: BotBubbleTone;
}

export interface BotBubblePresentation {
  readonly palette: BotBubblePalette;
  readonly style: CSSProperties;
  readonly tone: BotBubbleTone;
}

const DARK_SURFACE_RGB: readonly [number, number, number] = [24, 24, 21];
const DARK_NEON_MIX_RGB: readonly [number, number, number] = [30, 30, 27];
const DARK_LIFT_RGB: readonly [number, number, number] = [58, 58, 53];

/**
 * Resolves the primary Agent recipient for an outgoing Human message:
 * - Direct Rooms / Side Chats (and their Threads) always target the direct Agent peer.
 * - Group Rooms / Threads target the first mentioned Agent in the message.
 * - Messages not addressed to an Agent return undefined and keep the neutral own bubble.
 */
export function resolveTargetBotForMessage({
  actorDisplayNames,
  directAgentPeer,
  mentions,
  segments,
}: {
  readonly actorDisplayNames?: Readonly<Record<string, string>>;
  readonly directAgentPeer?: Pick<
    TeamHubActorRef,
    "id" | "kind" | "display_name"
  >;
  readonly mentions?: readonly Pick<
    TeamHubActorRef,
    "id" | "kind" | "display_name"
  >[];
  readonly segments?: readonly TeamHubMessageSegment[];
}): BotBubbleTarget | undefined {
  if (directAgentPeer?.kind === "agent" && directAgentPeer.id) {
    return {
      id: directAgentPeer.id,
      displayName:
        actorDisplayNames?.[directAgentPeer.id] ?? directAgentPeer.display_name,
    };
  }
  const mentionedAgent = mentions?.find(
    (actor) => actor.kind === "agent" && Boolean(actor.id),
  );
  if (mentionedAgent) {
    return {
      id: mentionedAgent.id,
      displayName:
        actorDisplayNames?.[mentionedAgent.id] ?? mentionedAgent.display_name,
    };
  }
  if (segments) {
    for (const segment of segments) {
      if (
        segment.type === "reference" &&
        segment.target_type === "agent" &&
        segment.target
      ) {
        return {
          id: segment.target,
          displayName:
            actorDisplayNames?.[segment.target] ?? segment.content ?? "Agent",
        };
      }
    }
  }
  return undefined;
}

function parseHexRgb(hex: string): [number, number, number] | undefined {
  const clean = hex.trim().replace(/^#/u, "");
  if (!/^[0-9a-fA-F]{6}$/u.test(clean)) return undefined;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function formatHexRgb(r: number, g: number, b: number): string {
  const toHex = (value: number) =>
    Math.max(0, Math.min(255, Math.round(value)))
      .toString(16)
      .padStart(2, "0")
      .toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function relativeLuminance(r: number, g: number, b: number): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function mixRgb(
  base: readonly [number, number, number],
  target: readonly [number, number, number],
  baseWeight: number,
): [number, number, number] {
  const targetWeight = 1 - baseWeight;
  return [
    base[0] * baseWeight + target[0] * targetWeight,
    base[1] * baseWeight + target[1] * targetWeight,
    base[2] * baseWeight + target[2] * targetWeight,
  ];
}

const LIGHT_DARK_INK = "#1A1A16";
const LIGHT_DARK_INK_RGB: readonly [number, number, number] = [26, 26, 22];
const LIGHT_WHITE_INK = "#FFFFFF";
const LIGHT_WHITE_INK_RGB: readonly [number, number, number] = [255, 255, 255];
const DARK_WHITE_INK = "#F7F7F3";
const DARK_WHITE_INK_RGB: readonly [number, number, number] = [247, 247, 243];
const DARK_DARK_INK = "#161614";
const DARK_DARK_INK_RGB: readonly [number, number, number] = [22, 22, 20];
const MIN_AA_CONTRAST = 4.5;

function contrastRatio(bgLum: number, fgLum: number): number {
  const lighter = Math.max(bgLum, fgLum);
  const darker = Math.min(bgLum, fgLum);
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeOver(
  bg: readonly [number, number, number],
  fg: readonly [number, number, number],
  alpha: number,
): [number, number, number] {
  return [
    bg[0] * (1 - alpha) + fg[0] * alpha,
    bg[1] * (1 - alpha) + fg[1] * alpha,
    bg[2] * (1 - alpha) + fg[2] * alpha,
  ];
}

function computeAccessibleCodeBg(
  bgRgb: readonly [number, number, number],
  inkRgb: readonly [number, number, number],
  tone: BotBubbleTone,
): string {
  const bgLum = relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]);
  const inkLum = relativeLuminance(inkRgb[0], inkRgb[1], inkRgb[2]);

  if (tone === "dark") {
    // On near-black bubbles a light scrim keeps the chip boundary visible while
    // staying AAA-readable; on mid and saturated dark hues a dark scrim deepens
    // the bubble hue and strictly increases ink contrast above WCAG AA.
    if (bgLum < 0.03) {
      const lifted = compositeOver(bgRgb, [255, 255, 255], 0.16);
      if (
        contrastRatio(
          relativeLuminance(lifted[0], lifted[1], lifted[2]),
          inkLum,
        ) >= MIN_AA_CONTRAST
      ) {
        return "rgba(255, 255, 255, 0.16)";
      }
    }
    return "rgba(0, 0, 0, 0.22)";
  }

  // On light bubbles prefer a subtle dark tint when it maintains WCAG AA; near
  // the mid-luminance boundary use a light scrim so ink contrast increases.
  const darkened = compositeOver(bgRgb, LIGHT_DARK_INK_RGB, 0.1);
  if (
    contrastRatio(
      relativeLuminance(darkened[0], darkened[1], darkened[2]),
      inkLum,
    ) >= MIN_AA_CONTRAST
  ) {
    return "rgba(26, 26, 22, 0.10)";
  }
  return "rgba(255, 255, 255, 0.28)";
}

/**
 * Calibrates a bot's primary hex color into an accessible outgoing message
 * bubble palette for Light or Dark mode, preserving the bot's signature hue
 * while guaranteeing WCAG AA (>= 4.5:1) ink contrast across arbitrary colors.
 */
export function computeBotBubblePalette(
  hexColor: string,
  theme: "light" | "dark",
): BotBubblePalette | undefined {
  const rgb = parseHexRgb(hexColor);
  if (!rgb) return undefined;
  const normalizedHex = formatHexRgb(rgb[0], rgb[1], rgb[2]);
  const lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);

  if (theme === "light") {
    const darkInkLum = relativeLuminance(26, 26, 22);
    const whiteInkLum = 1;
    const tone: BotBubbleTone =
      contrastRatio(lum, darkInkLum) >= contrastRatio(lum, whiteInkLum)
        ? "light"
        : "dark";
    let finalRgb: [number, number, number] = rgb;
    let finalLum = lum;
    const targetInkLum = tone === "light" ? darkInkLum : whiteInkLum;
    const nudgeTarget: readonly [number, number, number] =
      tone === "light" ? [255, 255, 255] : [26, 26, 22];
    // Preserve exact hex whenever it already meets AA; only nudge the narrow
    // mid-luminance dead-zone (~0.18..0.22) slightly so text stays AA readable.
    for (
      let step = 0;
      step < 8 && contrastRatio(finalLum, targetInkLum) < MIN_AA_CONTRAST;
      step += 1
    ) {
      finalRgb = mixRgb(finalRgb, nudgeTarget, 0.92);
      finalLum = relativeLuminance(finalRgb[0], finalRgb[1], finalRgb[2]);
    }
    const finalHex = formatHexRgb(finalRgb[0], finalRgb[1], finalRgb[2]);
    const finalInkRgb =
      tone === "light" ? LIGHT_DARK_INK_RGB : LIGHT_WHITE_INK_RGB;
    return {
      background: finalHex,
      border:
        finalLum > 0.78 ? "inset 0 0 0 1px rgba(26, 26, 22, 0.12)" : "none",
      codeBg: computeAccessibleCodeBg(finalRgb, finalInkRgb, tone),
      color: normalizedHex,
      text: tone === "light" ? LIGHT_DARK_INK : LIGHT_WHITE_INK,
      tone,
    };
  }

  // Dark mode: calibrate bright hues into rich jewel tones and gently lift
  // near-black hues so every bot's signature color stays vivid and AA readable
  // with crisp light ink on Town Dark's obsidian canvas.
  let calibrated: [number, number, number];
  if (lum > 0.25) {
    calibrated = mixRgb(rgb, DARK_NEON_MIX_RGB, 0.56);
  } else if (lum < 0.04) {
    calibrated = mixRgb(rgb, DARK_LIFT_RGB, 0.82);
  } else {
    calibrated = mixRgb(rgb, DARK_SURFACE_RGB, 0.78);
  }

  const lightInkLum = relativeLuminance(247, 247, 243);
  let darkLum = relativeLuminance(calibrated[0], calibrated[1], calibrated[2]);
  for (
    let step = 0;
    step < 12 && contrastRatio(darkLum, lightInkLum) < MIN_AA_CONTRAST;
    step += 1
  ) {
    calibrated = mixRgb(calibrated, DARK_SURFACE_RGB, 0.86);
    darkLum = relativeLuminance(calibrated[0], calibrated[1], calibrated[2]);
  }

  const darkHex = formatHexRgb(calibrated[0], calibrated[1], calibrated[2]);
  const tone: BotBubbleTone =
    contrastRatio(darkLum, lightInkLum) >=
    contrastRatio(darkLum, relativeLuminance(22, 22, 20))
      ? "dark"
      : "light";

  const darkInkRgb = tone === "light" ? DARK_DARK_INK_RGB : DARK_WHITE_INK_RGB;

  return {
    background: darkHex,
    border: "inset 0 0 0 1px rgba(255, 255, 255, 0.10)",
    codeBg: computeAccessibleCodeBg(calibrated, darkInkRgb, tone),
    color: normalizedHex,
    text: tone === "light" ? DARK_DARK_INK : DARK_WHITE_INK,
    tone,
  };
}

/**
 * React hook returning the outgoing own-bubble CSS custom properties and tone
 * for messages directed to `targetBot`. Returns undefined when the message is
 * not addressed to a specific Agent.
 */
export function useOwnBotBubblePresentation(
  targetBot?: BotBubbleTarget,
): BotBubblePresentation | undefined {
  const { resolved } = useTheme();
  const record = useAgentAvatarRecord(targetBot?.id);
  if (!targetBot) return undefined;
  const primaryColor = agentAvatarAppearance(
    resolveAgentAvatarKey({
      actorId: targetBot.id,
      name: targetBot.displayName,
      storedKey: record?.avatarKey,
    }),
    targetBot.id || targetBot.displayName,
  ).color;
  const palette = computeBotBubblePalette(primaryColor, resolved);
  if (!palette) return undefined;
  return {
    palette,
    tone: palette.tone,
    style: {
      "--bot-bubble-bg": palette.background,
      "--bot-bubble-text": palette.text,
      "--bot-bubble-border": palette.border,
      "--bot-bubble-code-bg": palette.codeBg,
    } as CSSProperties,
  };
}
