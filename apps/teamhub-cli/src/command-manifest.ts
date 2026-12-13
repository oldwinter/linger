import type {
  CommandApproval,
  CommandDefinition,
} from "./command-definition.js";
import { commandDefinitions } from "./domain-commands.js";

export {
  EXIT_CODE_PENDING_CONFIRMATION,
  LEGACY_CONFIRM_STATUSES,
  PENDING_CONFIRMATION_STATUS,
  legacyConfirmExitZeroCommands,
  pendingConfirmationOutputSchema,
} from "./confirmation-contract.js";

/**
 * Machine-readable command metadata written next to the built CLI, not a CLI
 * command, so Agents never read it. Hosts use it to decide which TeamHub
 * commands skip their own permission review; it grants nothing, and TeamHub
 * still authorizes every request.
 */
export interface CommandManifest {
  readonly schema_version: 2;
  readonly commands: readonly {
    readonly command: readonly string[];
    readonly approval: CommandApproval;
  }[];
}

/**
 * Minimal security-reviewed exception table for internal non-read-only TeamHub
 * commands that intentionally override the fail-closed `"judge"` default:
 * - `"confirm"`: TeamHub itself gates execution behind a sponsor confirmation card.
 * - `"allow"`: Core TeamHub Room/Document/Task/Tracking collaboration writes
 *   authorized server-side by TeamHub that never execute host processes,
 *   modify host files/credentials/ACLs, or mutate external systems.
 *
 * Every other non-read-only command without an explicit `definition.approval`
 * fails closed to `"judge"`.
 */
export const explicitNonReadOnlyCommandApprovals: Readonly<
  Record<string, CommandApproval>
> = {
  // Generic app tool execution opens its own sponsor confirmation card in TeamHub.
  "apps execute": "confirm",
  // TeamHub Room messaging and question cards.
  "message send": "allow",
  "message card": "allow",
  "message sequence": "allow",
  "message emoji": "allow",
  "message ask-user": "allow",
  "message direct": "allow",
  // Native TeamHub Documents and comments.
  "docs create": "allow",
  "docs update": "allow",
  "docs replace": "allow",
  "docs comment reply": "allow",
  "docs comment replace": "allow",
  "docs image put": "allow",
  "docs file put": "allow",
  // TeamHub Rooms, Tasks, Tracking Items, and Look Around suggestions.
  "room create": "allow",
  "room collaborate": "allow",
  "room handoff": "allow",
  "task create": "allow",
  "task send": "allow",
  "task stop": "allow",
  "task update": "allow",
  "tracking-items add": "allow",
  "tracking-items update": "allow",
  "tracking-items done": "allow",
  "agent suggest": "allow",
  "agent avatar set": "allow",
  "agent avatar reset": "allow",
  "proactive shadow-divergence": "allow",
  "proactive unsubscribe": "allow",
  "wiki propose": "allow",
  "work-item create": "allow",
  "work-item update": "allow",
  "work-item close": "allow",
  "crew diagnose": "allow",
};

export function resolveCommandApproval(
  definition: Pick<CommandDefinition, "command" | "readOnly" | "approval">,
): CommandApproval {
  if (definition.approval !== undefined) {
    return definition.approval;
  }
  const key = definition.command.join(" ");
  if (Object.hasOwn(explicitNonReadOnlyCommandApprovals, key)) {
    return explicitNonReadOnlyCommandApprovals[key]!;
  }
  return definition.readOnly ? "allow" : "judge";
}

export function commandManifest(): CommandManifest {
  return {
    schema_version: 2,
    commands: commandDefinitions.map((definition) => ({
      command: definition.command,
      approval: resolveCommandApproval(definition),
    })),
  };
}
