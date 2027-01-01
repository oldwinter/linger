import type { CommandArguments, CommandOption } from "./command-definition.js";
import { option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { invalidFlag } from "./input-issues.js";

/** Valid syntax for optimistic-concurrency state version tokens (`roomupd1:...`, `roomarc1:...`, `roomv1:...`, `wannov1:...`, `pwidv1:...`). */
export const EXPECTED_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

/** CLI commands supporting unified Wave 3 `--dry-run` and `--expected-version` TOCTOU protection. */
export const DRY_RUN_SUPPORTED_COMMANDS: ReadonlySet<string> = new Set([
  "room update",
  "room archive",
  "room unarchive",
  "room delete",
  "wiki annotations update",
  "wiki annotations delete",
  "widgets delete",
  "gallery hide",
  "gallery restore",
  "gallery restore-all",
  "gallery clear",
  "docs trash move",
  "docs trash restore",
  "docs trash purge",
  "meetings memo set",
  "meetings transcript edit",
  "meetings speakers set",
  "meetings speakers delete",
  "meetings hide",
  "meetings preferences set",
  "meetings templates create",
  "meetings templates update",
  "meetings templates delete",
  "meetings templates favorite",
  "meetings series-defaults set",
  "meetings series-defaults delete",
]);

export const dryRunCommandOptions: Readonly<Record<string, CommandOption>> = {
  "--dry-run": {
    description:
      "Plan and verify the change without mutating data or creating a confirmation card.",
    boolean: true,
  },
  "--expected-version": {
    description:
      "Require live state to match the expected_state_version token from a prior --dry-run plan (fails with HTTP 409 version_conflict on drift).",
  },
};

export const dryRunInputSchemaProperties = {
  dry_run: {
    type: "boolean",
    description:
      "When true, authorize and return a canonical dry-run plan without mutating state or creating a confirmation card.",
  },
  expected_state_version: {
    type: "string",
    minLength: 1,
    maxLength: 256,
    description:
      "Optimistic-concurrency state version token from a prior --dry-run plan.",
  },
} as const;

export const dryRunPlanOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "dry_run",
    "action",
    "tier",
    "requires_confirmation",
    "affected_count",
    "expected_state_version",
    "risk_flags",
    "frozen_diff",
  ],
  properties: {
    dry_run: {
      const: true,
      description: "Always true on a canonical dry-run execution plan.",
    },
    action: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description:
        "Authoritative server_action key from TeamHub actionPolicyTable.",
    },
    tier: {
      enum: ["B", "C"],
      description:
        "Security tier of the planned write operation (Tier B bounded write or Tier C Sponsor-confirmed write).",
    },
    requires_confirmation: {
      type: "boolean",
      description:
        "True when applying this change opens a Sponsor cli_action_confirmation card.",
    },
    affected_count: {
      type: "integer",
      minimum: 0,
      description: "Number of records that would be mutated by real execution.",
    },
    expected_state_version: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "Deterministic state version token to pass via --expected-version on apply.",
    },
    risk_flags: {
      type: "array",
      maxItems: 16,
      items: {
        enum: [
          "destructive",
          "irreversible",
          "confirmation_required",
          "multi_item",
          "archive_state_change",
          "security_downgrade",
          "external_side_effect",
          "metadata_change",
        ],
      },
      description: "Sanitized machine-readable risk codes for this plan.",
    },
    frozen_diff: {
      type: "object",
      additionalProperties: false,
      required: ["resource_type", "target_id", "summary", "changes"],
      properties: {
        resource_type: { type: "string", minLength: 1, maxLength: 64 },
        target_id: { type: "string", minLength: 1, maxLength: 128 },
        target_name: { type: "string", maxLength: 200 },
        state_before: { type: "string", maxLength: 64 },
        state_after: { type: "string", maxLength: 64 },
        summary: { type: "string", minLength: 1, maxLength: 320 },
        changes: {
          type: "array",
          maxItems: 32,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["field"],
            properties: {
              field: { type: "string", minLength: 1, maxLength: 64 },
              before: { type: "string", maxLength: 240 },
              after: { type: "string", maxLength: 240 },
            },
          },
        },
      },
    },
  },
} as const;

export function withDryRunOutputSchema(primarySchema: object): object {
  return {
    oneOf: [primarySchema, dryRunPlanOutputSchema],
  };
}

export function parseDryRunFlags(args: CommandArguments): {
  readonly dry_run?: true;
  readonly expected_state_version?: string;
} {
  const dryRun = option(args, "--dry-run") !== undefined;
  const rawExpectedVersion = option(args, "--expected-version");
  let expectedStateVersion: string | undefined;
  if (rawExpectedVersion !== undefined) {
    const trimmed = rawExpectedVersion.trim();
    if (
      !rawExpectedVersion ||
      trimmed !== rawExpectedVersion ||
      trimmed.startsWith("-") ||
      !EXPECTED_VERSION_PATTERN.test(trimmed)
    ) {
      throw invalidFlag(
        "--expected-version",
        "invalid_value",
        "must be 1 to 256 ASCII token characters starting with a letter or digit (values starting with '-' are rejected).",
      );
    }
    expectedStateVersion = trimmed;
  }
  return {
    ...(dryRun ? { dry_run: true as const } : {}),
    ...(expectedStateVersion !== undefined
      ? { expected_state_version: expectedStateVersion }
      : {}),
  };
}

export function isDryRunPlanResult(result: Record<string, unknown>): boolean {
  return (
    result.dry_run === true &&
    typeof result.action === "string" &&
    typeof result.expected_state_version === "string"
  );
}

const cleanOneLine = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

export function renderDryRunPlan(
  result: Record<string, unknown>,
  context?: { readonly command?: readonly string[] },
): string {
  const action = cleanOneLine(result.action);
  const tier = cleanOneLine(result.tier);
  const requiresConfirmation = result.requires_confirmation === true;
  const affectedCount =
    typeof result.affected_count === "number" ? result.affected_count : 0;
  const expectedVersion = cleanOneLine(result.expected_state_version);
  const riskFlags = Array.isArray(result.risk_flags)
    ? result.risk_flags.map((flag) => cleanOneLine(flag)).filter(Boolean)
    : [];

  const lines: string[] = [
    "Dry-run plan (dry_run=true; no changes applied):",
    `Action: ${action}  tier=${tier}  affected_count=${affectedCount}  requires_confirmation=${requiresConfirmation}`,
    `Expected state version: ${expectedVersion}`,
    `Risk flags: ${riskFlags.length > 0 ? riskFlags.join(", ") : "none"}`,
  ];

  const diff =
    result.frozen_diff && typeof result.frozen_diff === "object"
      ? (result.frozen_diff as Record<string, unknown>)
      : undefined;
  if (diff) {
    const resourceType = cleanOneLine(diff.resource_type);
    const targetId = cleanOneLine(diff.target_id);
    const targetName =
      typeof diff.target_name === "string" && diff.target_name.trim()
        ? ` (${cleanOneLine(diff.target_name)})`
        : "";
    if (resourceType || targetId) {
      lines.push(`Target: ${resourceType} ${targetId}${targetName}`.trim());
    }
    if (
      typeof diff.state_before === "string" ||
      typeof diff.state_after === "string"
    ) {
      lines.push(
        `Transition: ${cleanOneLine(diff.state_before ?? "")} -> ${cleanOneLine(diff.state_after ?? "")}`,
      );
    }
    if (typeof diff.summary === "string" && diff.summary.trim()) {
      lines.push(`Summary: ${cleanOneLine(diff.summary)}`);
    }
    if (Array.isArray(diff.changes) && diff.changes.length > 0) {
      lines.push("Changes:");
      for (const rawChange of diff.changes) {
        if (!rawChange || typeof rawChange !== "object") continue;
        const change = rawChange as Record<string, unknown>;
        const field = cleanOneLine(change.field);
        const before =
          typeof change.before === "string" ? cleanOneLine(change.before) : "";
        const after =
          typeof change.after === "string" ? cleanOneLine(change.after) : "";
        lines.push(`  - ${field}: "${before}" -> "${after}"`);
      }
    }
  }

  if (EXPECTED_VERSION_PATTERN.test(expectedVersion)) {
    const cmdLabel =
      context?.command && context.command.length > 0
        ? `teamhub ${context.command.join(" ")}`
        : "this command";
    const confirmationSuffix = requiresConfirmation
      ? " (will open a Sponsor confirmation card)"
      : "";
    lines.push(
      `Next: re-run ${cmdLabel} without --dry-run and pass --expected-version ${expectedVersion} to apply${confirmationSuffix}.`,
    );
  }

  return lines.join("\n");
}
