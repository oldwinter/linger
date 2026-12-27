import type {
  CommandApproval,
  CommandDefinition,
  CommandTier,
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
    readonly judge_flags?: readonly string[];
  }[];
}

/**
 * Minimal security-reviewed exception table for internal non-read-only TeamHub
 * commands that intentionally override the fail-closed `"judge"` default:
 * - `"confirm"`: TeamHub itself gates execution behind a sponsor confirmation card.
 * - `"allow"`: Core TeamHub Room/Document/Task/Tracking/Automation writes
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
  // TeamHub Rooms, Tasks, Tracking Items, Automations, and Look Around.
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
  // Low-risk automation writes (create/update escalate to "judge" when --precheck or external --results-to is present).
  "automation create": "allow",
  "automation update": "allow",
  "automation pause": "allow",
  "automation enable": "allow",
  "automation cancel-run": "allow",
  "automation delete": "allow",
  "automation watch-pr": "allow",
  "automation watch-pr stop": "allow",
  "routine create": "allow",
  "routine update": "allow",
  "routine pause": "allow",
  "routine enable": "allow",
  "routine cancel-run": "allow",
  "routine delete": "allow",
  "routine watch-pr": "allow",
  "routine watch-pr stop": "allow",
  "agent look-around set": "allow",
  "agent look-around run": "allow",
  "agent suggest": "allow",
  "memory tidy": "allow",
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

/**
 * Flags whose presence forces an otherwise `"allow"` command back to `"judge"`
 * at the manifest / runtime-prefix-rule layer:
 * - `--precheck`: attaches local command execution on automation/routine
 *   create/update.
 * - `-o` / `--output`: writes fetched or exported content to a caller-chosen
 *   local path, so hosts must never emit unconditional runtime prefix allow
 *   rules and must route every invocation through the Daemon Reviewer's
 *   workspace & protected-path checks.
 * - `--sample-file` / `--filters-file`: reads caller-chosen local files and
 *   uploads their contents to TeamHub for webhook rule checking.
 */
export const explicitCommandJudgeFlags: Readonly<
  Record<string, readonly string[]>
> = {
  "automation create": ["--precheck"],
  "automation update": ["--precheck"],
  "routine create": ["--precheck"],
  "routine update": ["--precheck"],
  "webhook check": ["--sample-file", "--filters-file"],
  "docs get": ["-o", "--output"],
  "docs image get": ["-o", "--output"],
  "docs file get": ["-o", "--output"],
  "gmail download": ["--output"],
  "outlook download": ["--output"],
  "feishu-mail download": ["--output"],
  "figma export": ["--output"],
  "gdrive download": ["--output"],
  "slack download": ["--output"],
  "web open": ["--output"],
  "agent package export": ["-o", "--output"],
  "wiki export-garden": ["-o", "--output"],
  "briefing tts speak": ["-o", "--output"],
  "briefing generate": ["-o", "--output"],
  "briefing audio": ["-o", "--output"],
  "briefing dj speak": ["-o", "--output"],
  "skills preflight": ["--manifest"],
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

export function resolveCommandTier(
  definition: Pick<
    CommandDefinition,
    "command" | "readOnly" | "approval" | "tier"
  >,
  approval: CommandApproval = resolveCommandApproval(definition),
): CommandTier {
  if (definition.tier) return definition.tier;
  if (definition.readOnly) return "A";
  if (approval === "confirm") return "C";
  return "B";
}

export function isPrecheckGuardedCommand(command: readonly string[]): boolean {
  if (command.length === 0) return false;
  const domain = command[0]?.toLowerCase();
  if (domain === "automation" || domain === "routine" || domain === "memory") {
    return true;
  }
  return domain === "agent" && command[1]?.toLowerCase() === "look-around";
}

export function hasPrecheckFlag(rawArgs: readonly string[]): boolean {
  for (const arg of rawArgs) {
    const lower = arg.toLowerCase();
    if (lower === "--precheck" || lower.startsWith("--precheck=")) {
      return true;
    }
  }
  return false;
}

const LOCAL_RESULTS_TO_VALUES = new Set(["room", "thread", "none"]);

function isLocalResultsToValue(raw: string): boolean {
  return LOCAL_RESULTS_TO_VALUES.has(raw.trim().toLowerCase());
}

/**
 * Reports whether `rawArgs` contains any `--results-to` flag whose target is
 * NOT one of the local modes (`room`, `thread`, `none`), or any direct
 * `--results-to-target` token. Handles `--results-to <val>`, `--results-to=<val>`,
 * quotes, mixed case, duplicate flags, and missing values (fail-closed).
 */
export function hasExternalResultsToFlag(rawArgs: readonly string[]): boolean {
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]!;
    const trimmed = arg.trim();
    const lower = trimmed.toLowerCase();
    if (lower === "--results-to") {
      const next = rawArgs[i + 1];
      if (next === undefined || !isLocalResultsToValue(next)) {
        return true;
      }
      continue;
    }
    if (lower.startsWith("--results-to=")) {
      const value = trimmed.slice("--results-to=".length);
      if (!isLocalResultsToValue(value)) {
        return true;
      }
      continue;
    }
    if (
      lower === "--results-to-target" ||
      lower.startsWith("--results-to-target=")
    ) {
      return true;
    }
  }
  return false;
}

export function resolveCommandJudgeFlags(
  definition: Pick<CommandDefinition, "command" | "judgeFlags">,
): readonly string[] {
  const key = definition.command.join(" ");
  const merged = new Set<string>();
  if (isPrecheckGuardedCommand(definition.command)) {
    merged.add("--precheck");
  }
  if (Object.hasOwn(explicitCommandJudgeFlags, key)) {
    for (const flag of explicitCommandJudgeFlags[key]!) {
      merged.add(flag.toLowerCase());
    }
  }
  for (const flag of definition.judgeFlags ?? []) {
    merged.add(flag.toLowerCase());
  }
  return [...merged];
}

/**
 * Evaluates effective approval for a concrete CLI invocation (command tokens +
 * argument tokens). Any `--precheck` token or external `--results-to` target
 * (anything other than `room`, `thread`, or `none`, in any position) globally
 * forces `"judge"` before any prefix allow rule applies; any other argument
 * matching a command's `judge_flags` likewise forces `"judge"`.
 */
export function resolveCommandApprovalForArgs(
  definition: Pick<
    CommandDefinition,
    "command" | "readOnly" | "approval" | "judgeFlags"
  >,
  rawArgs: readonly string[],
): CommandApproval {
  if (hasPrecheckFlag(rawArgs) || hasExternalResultsToFlag(rawArgs)) {
    return "judge";
  }
  const base = resolveCommandApproval(definition);
  if (base === "judge") {
    return "judge";
  }
  const judgeFlags = resolveCommandJudgeFlags(definition);
  if (judgeFlags.length === 0) {
    return base;
  }
  for (const arg of rawArgs) {
    const lower = arg.toLowerCase();
    for (const flag of judgeFlags) {
      if (lower === flag || lower.startsWith(`${flag}=`)) {
        return "judge";
      }
    }
  }
  return base;
}

export function commandManifest(): CommandManifest {
  return {
    schema_version: 2,
    commands: commandDefinitions.map((definition) => {
      const judgeFlags = resolveCommandJudgeFlags(definition);
      return {
        command: definition.command,
        approval: resolveCommandApproval(definition),
        ...(judgeFlags.length > 0 ? { judge_flags: judgeFlags } : {}),
      };
    }),
  };
}
