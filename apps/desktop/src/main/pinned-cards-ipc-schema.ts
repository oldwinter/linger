import { z } from "zod";

import {
  MAX_PINNED_CARD_HTML_BYTES,
  MAX_PINNED_CARD_OPACITY,
  MAX_PINNED_CARD_TITLE_CHARS,
  MIN_PINNED_CARD_OPACITY,
} from "../shared/pinned-cards.js";
import { hasControlChars } from "./navigation.js";

const noControlChars = (value: string): boolean => !hasControlChars(value);

export const pinnedCardIdInput = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/, "Invalid pinned card id");

const pinnedCardOptionalSourceIdInput = z.union([
  z.literal(""),
  pinnedCardIdInput,
]);

const pinnedCardSizePresetInput = z.enum(["compact", "medium", "wide"]);

const pinnedCardTitleInput = z
  .string()
  .trim()
  .min(1)
  .max(MAX_PINNED_CARD_TITLE_CHARS)
  .refine(noControlChars, "Invalid pinned card title");

const pinnedCardHtmlInput = z
  .string()
  .min(1)
  .refine((v) => !v.includes("\u0000"), "Invalid HTML fragment")
  .refine(
    (v) => Buffer.byteLength(v, "utf8") <= MAX_PINNED_CARD_HTML_BYTES,
    "HTML fragment exceeds 128 KiB",
  );

const pinnedCardOpacityInput = z
  .number()
  .finite()
  .min(MIN_PINNED_CARD_OPACITY)
  .max(MAX_PINNED_CARD_OPACITY);

export const pinnedCardOpenInput = z
  .object({
    widgetId: pinnedCardIdInput,
    sourceRoomId: pinnedCardOptionalSourceIdInput,
    sourceMessageId: pinnedCardOptionalSourceIdInput,
    title: pinnedCardTitleInput,
    htmlFragment: pinnedCardHtmlInput,
    sizePreset: pinnedCardSizePresetInput.optional(),
    opacity: pinnedCardOpacityInput.optional(),
    alwaysOnTop: z.boolean().optional(),
    replaceWidgetId: pinnedCardIdInput.optional(),
  })
  .strict()
  .refine(
    (data) =>
      (data.sourceRoomId === "" && data.sourceMessageId === "") ||
      (data.sourceRoomId !== "" && data.sourceMessageId !== ""),
    {
      message:
        "sourceRoomId and sourceMessageId must both be empty or both be valid pinned card ids",
      path: ["sourceRoomId"],
    },
  );

export const pinnedCardUpdateInput = z
  .object({
    title: pinnedCardTitleInput.optional(),
    htmlFragment: pinnedCardHtmlInput.optional(),
    sizePreset: pinnedCardSizePresetInput.optional(),
    opacity: pinnedCardOpacityInput.optional(),
    alwaysOnTop: z.boolean().optional(),
  })
  .strict();
