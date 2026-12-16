import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  channelCardDecisionTag,
  parseInteractiveCardPayload,
  type ChannelPendingReplayCardHint,
  type ChannelPersistedCardRef,
  type ParsedInteractiveCardAction,
} from "../../card-ref.js";
import { graphemeSafeCut } from "./markdown.js";
import {
  DISCORD_MAX_ACTION_ROWS,
  DISCORD_MAX_BUTTON_LABEL_CHARS,
  DISCORD_MAX_BUTTONS_PER_ROW,
  DISCORD_MAX_CUSTOM_ID_BYTES,
  type DiscordActionRowComponent,
  type DiscordButtonComponent,
} from "./protocol.js";

export type DiscordPersistedCardRef = ChannelPersistedCardRef<string>;
export type DiscordPendingReplayHint = ChannelPendingReplayCardHint<string>;
export type ParsedDiscordCustomId = ParsedInteractiveCardAction;

const MAX_RADIO_BUTTONS = DISCORD_MAX_ACTION_ROWS * DISCORD_MAX_BUTTONS_PER_ROW;
const MAX_CHECKBOX_TOGGLE_BUTTONS =
  (DISCORD_MAX_ACTION_ROWS - 1) * DISCORD_MAX_BUTTONS_PER_ROW;

export function discordCardDecisionTag(decisionId: string): string {
  return channelCardDecisionTag(decisionId);
}

function truncateDiscordButtonLabel(label: string): string {
  const clean = label.trim() || "Option";
  if (clean.length <= DISCORD_MAX_BUTTON_LABEL_CHARS) return clean;
  const cut = graphemeSafeCut(clean, DISCORD_MAX_BUTTON_LABEL_CHARS - 1);
  return `${clean.slice(0, cut)}…`;
}

function makeDiscordCustomId(parts: readonly string[]): string {
  const customId = parts.join(":");
  if (Buffer.byteLength(customId, "utf8") > DISCORD_MAX_CUSTOM_ID_BYTES) {
    throw new Error("Discord custom_id exceeded 100-byte limit");
  }
  return customId;
}

function chunkIntoActionRows(
  buttons: readonly DiscordButtonComponent[],
): DiscordActionRowComponent[] {
  const rows: DiscordActionRowComponent[] = [];
  for (let i = 0; i < buttons.length; i += DISCORD_MAX_BUTTONS_PER_ROW) {
    rows.push({
      type: 1,
      components: buttons.slice(i, i + DISCORD_MAX_BUTTONS_PER_ROW),
    });
  }
  return rows;
}

/**
 * Builds Discord Message Components (ActionRow + Button) for a pending approval
 * or question card. Enforces Discord's <= 5 buttons/row, <= 5 rows, <= 100 byte
 * custom_id, and <= 80 char label constraints, gracefully falling back to
 * numbered plain-text replies when option counts exceed Discord's row limits.
 */
export function buildDiscordCardComponents(
  state: PendingCardState,
  selectedOptionIndices?: ReadonlySet<number>,
  selectionRevision = 0,
): readonly DiscordActionRowComponent[] | undefined {
  const tag = discordCardDecisionTag(state.decisionId);
  if (state.kind === "approval") {
    return [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: "Approve",
            custom_id: makeDiscordCustomId([
              "ap",
              tag,
              String(state.version),
              "1",
            ]),
          },
          {
            type: 2,
            style: 4,
            label: "Deny",
            custom_id: makeDiscordCustomId([
              "ap",
              tag,
              String(state.version),
              "0",
            ]),
          },
        ],
      },
    ];
  }

  const question = state.questions[state.currentIndex];
  if (!question || question.options.length === 0) return undefined;

  if (question.input === "radio") {
    if (question.options.length > MAX_RADIO_BUTTONS) return undefined;
    const buttons: DiscordButtonComponent[] = question.options.map(
      (opt, idx) => ({
        type: 2,
        style: 2,
        label: truncateDiscordButtonLabel(`${String(idx + 1)}. ${opt.label}`),
        custom_id: makeDiscordCustomId([
          "qr",
          tag,
          String(state.version),
          String(state.currentIndex),
          String(idx),
        ]),
      }),
    );
    return chunkIntoActionRows(buttons);
  }

  if (question.options.length > MAX_CHECKBOX_TOGGLE_BUTTONS) return undefined;
  const selected = selectedOptionIndices ?? new Set<number>();
  const normalizedRevision =
    Number.isSafeInteger(selectionRevision) && selectionRevision >= 0
      ? selectionRevision
      : 0;
  const toggleButtons: DiscordButtonComponent[] = question.options.map(
    (opt, idx) => {
      const isSelected = selected.has(idx);
      const prefix = isSelected ? "✓ " : "";
      return {
        type: 2,
        style: isSelected ? 1 : 2,
        label: truncateDiscordButtonLabel(
          `${prefix}${String(idx + 1)}. ${opt.label}`,
        ),
        custom_id: makeDiscordCustomId([
          "qt",
          tag,
          String(state.version),
          String(state.currentIndex),
          String(idx),
          String(normalizedRevision),
        ]),
      };
    },
  );
  const rows = chunkIntoActionRows(toggleButtons);
  const count = selected.size;
  rows.push({
    type: 1,
    components: [
      {
        type: 2,
        style: 1,
        label: count > 0 ? `Submit (${String(count)} selected)` : "Submit",
        custom_id: makeDiscordCustomId([
          "qs",
          tag,
          String(state.version),
          String(state.currentIndex),
          String(normalizedRevision),
        ]),
      },
    ],
  });
  return rows;
}

/** Parses and validates a Discord button custom_id produced by buildDiscordCardComponents. */
export function parseDiscordCustomId(
  raw: string | undefined,
): ParsedDiscordCustomId | undefined {
  return parseInteractiveCardPayload(raw, DISCORD_MAX_CUSTOM_ID_BYTES);
}
