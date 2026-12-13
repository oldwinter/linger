// Frozen IPC contracts and strict validators for Labs World Radio between
// the renderer SPA (through preload) and the Desktop main process.

import { z } from "zod";

export const WORLD_RADIO_STAGE_NAVIGATE_PATH = "/__world-radio";

export const WORLD_RADIO_LIMITS = {
  baseUrl: 512,
  token: 512,
  stationId: 128,
  stationName: 160,
  city: 120,
  countryCode: 8,
  localTime: 32,
  icyTitle: 240,
  weatherLabel: 80,
  recallReason: 240,
  recallTitle: 160,
  recallBody: 400,
  roomId: 128,
  watchingCountMax: 999,
  maxInspectDepth: 6,
} as const;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const noControlChars = (value: string): boolean => !hasControlChars(value);

export function hasForbiddenWorldRadioKeys(value: unknown, depth = 0): boolean {
  if (depth > WORLD_RADIO_LIMITS.maxInspectDepth) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenWorldRadioKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (
      hasForbiddenWorldRadioKeys(
        (value as Record<string, unknown>)[key],
        depth + 1,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function rejectForbiddenKeys<T>(value: T): T {
  if (hasForbiddenWorldRadioKeys(value)) {
    throw new Error("Invalid World Radio IPC payload");
  }
  return value;
}

export type WorldRadioSourceMode = "world-radio" | "local-ambient";

export interface WorldRadioBridgeInfo {
  readonly baseUrl: string;
  readonly token: string;
  readonly airGapped: boolean;
}

export interface WorldRadioBreakMode {
  readonly active: boolean;
  readonly watchingCount: number;
  readonly recalled: boolean;
  readonly recallReason?: string;
}

export interface WorldRadioDesktopState {
  readonly labEnabled: boolean;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly muted: boolean;
  readonly sourceMode: WorldRadioSourceMode;
  readonly airGapped: boolean;
  readonly stationId: string;
  readonly stationName: string;
  readonly city: string;
  readonly countryCode: string;
  readonly localTime: string;
  readonly bitrateKbps?: number;
  readonly icyTitle?: string;
  readonly weatherLabel?: string;
  readonly breakMode?: WorldRadioBreakMode;
}

export type WorldRadioCommandAction =
  | "toggle"
  | "next"
  | "mute"
  | "open_stage"
  | "break_recall"
  | "dismiss_recall";

export interface WorldRadioCommand {
  readonly action: WorldRadioCommandAction;
}

export type WorldRadioPowerEvent = "suspend" | "resume" | "lock" | "unlock";

export type WorldRadioRecallReason =
  | "agent_completed"
  | "needs_you"
  | "break_timer_complete";

export interface WorldRadioRecallPayload {
  readonly title: string;
  readonly body: string;
  readonly reason: WorldRadioRecallReason;
  readonly roomId?: string;
}

export interface WorldRadioDesktopApi {
  getBridge(): Promise<WorldRadioBridgeInfo | null>;
  syncState(state: WorldRadioDesktopState): Promise<void>;
  notifyBreakRecall(payload: WorldRadioRecallPayload): Promise<void>;
  onCommand(callback: (command: WorldRadioCommand) => void): () => void;
  onPowerEvent(callback: (event: WorldRadioPowerEvent) => void): () => void;
}

export const DEFAULT_WORLD_RADIO_STATE: WorldRadioDesktopState = {
  labEnabled: false,
  playing: false,
  buffering: false,
  muted: false,
  sourceMode: "world-radio",
  airGapped: false,
  stationId: "",
  stationName: "",
  city: "",
  countryCode: "",
  localTime: "",
};

const boundedString = (max: number, label: string) =>
  z.string().max(max).refine(noControlChars, `Invalid ${label}`);

const boundedNonEmptyString = (max: number, label: string) =>
  z.string().trim().min(1).max(max).refine(noControlChars, `Invalid ${label}`);

export const worldRadioBridgeInfoSchema = z
  .object({
    baseUrl: boundedNonEmptyString(
      WORLD_RADIO_LIMITS.baseUrl,
      "World Radio bridge baseUrl",
    ),
    token: boundedNonEmptyString(
      WORLD_RADIO_LIMITS.token,
      "World Radio bridge token",
    ),
    airGapped: z.boolean(),
  })
  .strict();

export const worldRadioBreakModeSchema = z
  .object({
    active: z.boolean(),
    watchingCount: z
      .number()
      .int()
      .min(0)
      .max(WORLD_RADIO_LIMITS.watchingCountMax),
    recalled: z.boolean(),
    recallReason: boundedString(
      WORLD_RADIO_LIMITS.recallReason,
      "World Radio recallReason",
    ).optional(),
  })
  .strict();

export const worldRadioDesktopStateSchema = z
  .object({
    labEnabled: z.boolean(),
    playing: z.boolean(),
    buffering: z.boolean(),
    muted: z.boolean(),
    sourceMode: z.enum(["world-radio", "local-ambient"]),
    airGapped: z.boolean(),
    stationId: boundedString(WORLD_RADIO_LIMITS.stationId, "stationId"),
    stationName: boundedString(WORLD_RADIO_LIMITS.stationName, "stationName"),
    city: boundedString(WORLD_RADIO_LIMITS.city, "city"),
    countryCode: boundedString(WORLD_RADIO_LIMITS.countryCode, "countryCode"),
    localTime: boundedString(WORLD_RADIO_LIMITS.localTime, "localTime"),
    bitrateKbps: z.number().int().min(0).max(2048).optional(),
    icyTitle: boundedString(WORLD_RADIO_LIMITS.icyTitle, "icyTitle").optional(),
    weatherLabel: boundedString(
      WORLD_RADIO_LIMITS.weatherLabel,
      "weatherLabel",
    ).optional(),
    breakMode: worldRadioBreakModeSchema.optional(),
  })
  .strict();

export const worldRadioCommandSchema = z
  .object({
    action: z.enum([
      "toggle",
      "next",
      "mute",
      "open_stage",
      "break_recall",
      "dismiss_recall",
    ]),
  })
  .strict();

export const worldRadioPowerEventSchema = z.enum([
  "suspend",
  "resume",
  "lock",
  "unlock",
]);

export const worldRadioRecallPayloadSchema = z
  .object({
    title: boundedNonEmptyString(
      WORLD_RADIO_LIMITS.recallTitle,
      "World Radio recall title",
    ),
    body: boundedNonEmptyString(
      WORLD_RADIO_LIMITS.recallBody,
      "World Radio recall body",
    ),
    reason: z.enum(["agent_completed", "needs_you", "break_timer_complete"]),
    roomId: boundedNonEmptyString(
      WORLD_RADIO_LIMITS.roomId,
      "World Radio roomId",
    ).optional(),
  })
  .strict();

export function parseWorldRadioDesktopState(
  raw: unknown,
): WorldRadioDesktopState {
  const parsed = worldRadioDesktopStateSchema.parse(rejectForbiddenKeys(raw));
  return {
    labEnabled: parsed.labEnabled,
    playing: parsed.playing,
    buffering: parsed.buffering,
    muted: parsed.muted,
    sourceMode: parsed.sourceMode,
    airGapped: parsed.airGapped,
    stationId: parsed.stationId,
    stationName: parsed.stationName,
    city: parsed.city,
    countryCode: parsed.countryCode,
    localTime: parsed.localTime,
    ...(parsed.bitrateKbps !== undefined
      ? { bitrateKbps: parsed.bitrateKbps }
      : {}),
    ...(parsed.icyTitle !== undefined ? { icyTitle: parsed.icyTitle } : {}),
    ...(parsed.weatherLabel !== undefined
      ? { weatherLabel: parsed.weatherLabel }
      : {}),
    ...(parsed.breakMode !== undefined
      ? {
          breakMode: {
            active: parsed.breakMode.active,
            watchingCount: parsed.breakMode.watchingCount,
            recalled: parsed.breakMode.recalled,
            ...(parsed.breakMode.recallReason !== undefined
              ? { recallReason: parsed.breakMode.recallReason }
              : {}),
          },
        }
      : {}),
  };
}

export function parseWorldRadioCommand(raw: unknown): WorldRadioCommand {
  return worldRadioCommandSchema.parse(rejectForbiddenKeys(raw));
}

export function parseWorldRadioRecallPayload(
  raw: unknown,
): WorldRadioRecallPayload {
  const parsed = worldRadioRecallPayloadSchema.parse(rejectForbiddenKeys(raw));
  return {
    title: parsed.title,
    body: parsed.body,
    reason: parsed.reason,
    ...(parsed.roomId !== undefined ? { roomId: parsed.roomId } : {}),
  };
}

export const WORLD_RADIO_IPC = {
  worldRadioGetBridge: "world-radio.get-bridge",
  worldRadioSyncState: "world-radio.sync-state",
  worldRadioCommandEvent: "world-radio.command.event",
  worldRadioPowerEvent: "world-radio.power.event",
  worldRadioNotifyRecall: "world-radio.notify-recall",
} as const;
