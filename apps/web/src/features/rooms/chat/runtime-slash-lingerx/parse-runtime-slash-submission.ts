import type { ComposerSlashCommand } from "../message-composer-references";
import {
  LAYER2_NATIVE_ONLY_COMMANDS,
  LAYER3_UNSUPPORTED_COMMANDS,
  type Layer3GuidanceCategory,
} from "./runtime-slash-catalog";

/** Matches PR #2260 & PR #2292 cap on chained slash directives per message. */
export const MAX_CHAINED_RUNTIME_COMMANDS = 8;

/**
 * Strict slash-command token regex: leading `/` followed by an ASCII slug with
 * no interior `/`. Never matches filesystem paths like `/etc/hosts` or URLs.
 */
export const LEADING_SLASH_TOKEN_PATTERN = /^\/([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;

export type RuntimeSlashSubmissionResult =
  | {
      readonly kind: "layer2_action";
      readonly command: string;
      readonly remainder: string;
    }
  | {
      readonly kind: "layer3_unsupported";
      readonly command: string;
      readonly guidanceCategory: Layer3GuidanceCategory;
    }
  | {
      readonly kind: "layer1_passthrough";
      readonly runtime: string;
      readonly commands: readonly string[];
      readonly promptBody: string;
    }
  | {
      readonly kind: "plain_message";
    };

export interface ParseRuntimeSlashSubmissionInput {
  readonly body: string;
  /** Authoritative Layer 1 command names allowed for the resolved target runtime. */
  readonly allowedLayer1Commands: ReadonlySet<string>;
  /** Target runtime slug (e.g. `"antigravity"`), or undefined if none. */
  readonly targetRuntime?: string;
  /** Enabled Layer 2 room action names (e.g. `btw`, `jury`, `teach`, `skills`). */
  readonly enabledRoomActions?: ReadonlySet<string>;
}

function splitFirstToken(text: string): {
  readonly token: string;
  readonly rest: string;
} {
  const match = text.match(/^(\S+)([\s\S]*)$/);
  if (!match) return { token: "", rest: "" };
  return {
    token: match[1] ?? "",
    rest: (match[2] ?? "").trimStart(),
  };
}

/**
 * Parses a submitted composer draft into a structured routing decision:
 * - Layer 2 native LingerX actions (including bare `/compact` with no args)
 * - Layer 3 hidden CLI-only commands (gentle guidance, never sent to LLM)
 * - Layer 1 single or chained passthrough directives (up to 8 commands)
 * - Plain message (paths like `/etc/hosts`, mid-sentence `/goal`, or ordinary prose)
 */
export function parseRuntimeSlashSubmission(
  input: ParseRuntimeSlashSubmissionInput,
): RuntimeSlashSubmissionResult {
  const trimmed = input.body.trim();
  if (!trimmed.startsWith("/")) {
    return { kind: "plain_message" };
  }

  const first = splitFirstToken(trimmed);
  const firstMatch = first.token.match(LEADING_SLASH_TOKEN_PATTERN);
  if (!firstMatch) {
    return { kind: "plain_message" };
  }

  const firstCmd = firstMatch[1]!.toLowerCase();
  const remainder = first.rest.trim();

  // Special routing for `/compact`:
  // - Bare `/compact` (no args) always routes to Layer 2 unified LingerX compaction.
  // - `/compact <instructions>` (including chained commands like `/compact /plan ...`)
  //   falls through into the Layer 1 chained-command loop when the target runtime
  //   supports Layer 1 `compact` (e.g. Antigravity); otherwise routes to Layer 2.
  if (firstCmd === "compact") {
    const canPassthroughCompact =
      remainder.length > 0 &&
      Boolean(input.targetRuntime) &&
      input.allowedLayer1Commands.has("compact");
    if (!canPassthroughCompact) {
      return {
        kind: "layer2_action",
        command: "compact",
        remainder,
      };
    }
  }

  // Layer 2 native LingerX actions (never forwarded as Layer 1).
  if (LAYER2_NATIVE_ONLY_COMMANDS.has(firstCmd)) {
    const isConditionalRoomAction =
      firstCmd === "btw" || firstCmd === "jury" || firstCmd === "teach";
    if (
      isConditionalRoomAction &&
      input.enabledRoomActions &&
      !input.enabledRoomActions.has(firstCmd)
    ) {
      return { kind: "plain_message" };
    }
    return {
      kind: "layer2_action",
      command: firstCmd,
      remainder,
    };
  }

  // Layer 3 hidden CLI-only commands (intercept before sending to LLM).
  const layer3Category = LAYER3_UNSUPPORTED_COMMANDS.get(firstCmd);
  if (layer3Category) {
    return {
      kind: "layer3_unsupported",
      command: firstCmd,
      guidanceCategory: layer3Category,
    };
  }

  // Layer 1 passthrough (single or chained prefix commands up to 8).
  if (!input.targetRuntime || !input.allowedLayer1Commands.has(firstCmd)) {
    return { kind: "plain_message" };
  }

  const commands: string[] = [firstCmd];
  const seen = new Set<string>([firstCmd]);
  let cursor = first.rest;

  while (
    cursor.startsWith("/") &&
    commands.length < MAX_CHAINED_RUNTIME_COMMANDS
  ) {
    const next = splitFirstToken(cursor);
    const nextMatch = next.token.match(LEADING_SLASH_TOKEN_PATTERN);
    if (!nextMatch) break;
    const nextCmd = nextMatch[1]!.toLowerCase();
    if (!input.allowedLayer1Commands.has(nextCmd)) break;
    if (!seen.has(nextCmd)) {
      seen.add(nextCmd);
      commands.push(nextCmd);
    }
    cursor = next.rest;
  }

  return {
    kind: "layer1_passthrough",
    runtime: input.targetRuntime,
    commands,
    promptBody: cursor.trim(),
  };
}

/**
 * When a composer draft consists solely of one or more leading `"prefix"`
 * slash commands followed by whitespace (no prompt body typed yet, single line),
 * returns the subtle inline parameter hint for the most recently inserted
 * command so the user knows what to type next with zero layout shift.
 */
export function resolveActivePrefixInlineHint(
  body: string,
  commands: readonly ComposerSlashCommand[] | undefined,
): string | null {
  if (!commands?.length || !body || body.includes("\n")) return null;
  if (!/[ \t]$/.test(body)) return null;

  const trimmed = body.trim();
  if (!trimmed.startsWith("/")) return null;

  const prefixCommandsByToken = new Map<string, ComposerSlashCommand>();
  for (const cmd of commands) {
    if (cmd.mode !== "prefix") continue;
    prefixCommandsByToken.set(cmd.command.toLowerCase(), cmd);
  }
  if (prefixCommandsByToken.size === 0) return null;

  const tokens = trimmed.split(/[ \t]+/);
  if (tokens.length === 0 || tokens.length > MAX_CHAINED_RUNTIME_COMMANDS) {
    return null;
  }

  let lastMatched: ComposerSlashCommand | undefined;
  for (const token of tokens) {
    if (!LEADING_SLASH_TOKEN_PATTERN.test(token)) return null;
    const matched = prefixCommandsByToken.get(token.toLowerCase());
    if (!matched) return null;
    lastMatched = matched;
  }

  return lastMatched?.hint?.trim() || null;
}
