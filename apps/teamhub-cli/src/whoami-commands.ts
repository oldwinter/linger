import pkg from "../package.json" with { type: "json" };
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import {
  classifyErrorRecovery,
  type ErrorNextAction,
} from "./command-errors.js";
import { assertPositionals, option } from "./command-input.js";
import { isRunToken, loadConfig, type TeamHubConfig } from "./config.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { createTeamHubClient, teamHubData } from "./http-client.js";

const CLI_VERSION = typeof pkg.version === "string" ? pkg.version : "0.0.0";
const DOCTOR_PROBE_TIMEOUT_MS = 5_000;

type WhoamiCapabilitiesResponse =
  components["schemas"]["AgentWhoamiCapabilitiesResponse"];

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const whoamiInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    capabilities: {
      type: "boolean",
      description:
        "Show detailed policy tiers, restriction reasons, SandboxPassport, and supported output controls.",
    },
  },
} as const;

const whoamiOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["actor", "policy", "sandbox_passport", "output_controls"],
  properties: {
    actor: {
      type: "object",
      additionalProperties: false,
      required: [
        "kind",
        "agent_id",
        "tenant_id",
        "task_context",
        "sponsor_bound",
      ],
      properties: {
        kind: { enum: ["anotherme", "general"] },
        agent_id: { type: "string", minLength: 1, maxLength: 128 },
        tenant_id: { type: "string", minLength: 1, maxLength: 128 },
        room_id: { type: "string", minLength: 1, maxLength: 128 },
        task_context: { type: "boolean" },
        sponsor_bound: { type: "boolean" },
      },
    },
    policy: {
      type: "object",
      additionalProperties: false,
      required: [
        "mode",
        "read_only_sweep",
        "external_taint",
        "allowed_tiers",
        "allowed_action_count",
        "restricted_reasons",
      ],
      properties: {
        mode: { enum: ["default", "read_only_sweep"] },
        read_only_sweep: { type: "boolean" },
        external_taint: { type: "boolean" },
        allowed_tiers: {
          type: "array",
          items: { enum: ["tier_a", "tier_b", "tier_c", "legacy"] },
        },
        allowed_action_count: { type: "integer", minimum: 0 },
        restricted_reasons: {
          type: "array",
          items: {
            enum: [
              "read_only_sweep",
              "external_taint",
              "task_context",
              "general_agent",
              "unbound_sponsor",
              "unbound_human_owner",
              "document_context",
            ],
          },
        },
      },
    },
    sandbox_passport: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          additionalProperties: false,
          required: [
            "backend",
            "enforced",
            "read_only_sweep",
            "network_mode",
            "writable_scope_labels",
            "denied_categories",
            "git_gateway_repos",
          ],
          properties: {
            backend: {
              enum: [
                "none",
                "seatbelt",
                "landlock",
                "bubblewrap",
                "windows-dacl-job",
              ],
            },
            enforced: { type: "boolean" },
            read_only_sweep: { type: "boolean" },
            network_mode: {
              enum: ["outbound_allowed", "loopback_only", "airgap_blocked"],
            },
            writable_scope_labels: { type: "array", items: { type: "string" } },
            denied_categories: { type: "array", items: { type: "string" } },
            git_gateway_repos: { type: "array", items: { type: "string" } },
            degraded_reason: {
              enum: [
                "enforcement_unverified",
                "sandbox_unavailable",
                "nested_sandbox",
                "helper_missing",
                "unsupported_kernel",
                "unsupported_os",
              ],
            },
          },
        },
      ],
    },
    output_controls: {
      type: "object",
      additionalProperties: false,
      required: ["supported_flags"],
      properties: {
        supported_flags: {
          type: "array",
          items: { enum: ["fields", "compact", "max_tokens"] },
        },
      },
    },
  },
} as const;

const doctorInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    offline: {
      type: "boolean",
      description:
        "Skip live TeamHub API probing and run local diagnostics only.",
    },
  },
} as const;

const doctorOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "cli_version",
    "node_version",
    "offline_mode",
    "config",
    "capabilities_index",
    "live_probe",
    "api_reachable",
    "policy_mode",
    "read_only_sweep",
    "sandbox_passport_enforced",
    "checks",
  ],
  properties: {
    status: { enum: ["ok", "warn", "fail"] },
    cli_version: { type: "string", minLength: 1 },
    node_version: { type: "string", minLength: 1 },
    offline_mode: { type: "boolean" },
    config: {
      type: "object",
      additionalProperties: false,
      required: [
        "configured",
        "source",
        "auth_present",
        "token_kind",
        "base_url_configured",
        "base_url_origin",
        "scope_kind",
      ],
      properties: {
        configured: { type: "boolean" },
        source: { enum: ["env", "file", "none"] },
        auth_present: { type: "boolean" },
        token_kind: { enum: ["run_token", "agent_token", "none"] },
        base_url_configured: { type: "boolean" },
        base_url_origin: { anyOf: [{ type: "string" }, { type: "null" }] },
        scope_kind: {
          anyOf: [
            { enum: ["room", "task", "document", "thread", "look_around"] },
            { type: "null" },
          ],
        },
      },
    },
    capabilities_index: {
      type: "object",
      additionalProperties: false,
      required: ["healthy", "command_count"],
      properties: {
        healthy: { type: "boolean" },
        command_count: { type: "integer", minimum: 0 },
      },
    },
    live_probe: {
      type: "object",
      additionalProperties: false,
      required: [
        "attempted",
        "api_reachable",
        "policy_mode",
        "read_only_sweep",
        "external_taint",
        "sandbox_passport_enforced",
        "actor_kind",
        "allowed_action_count",
        "error_code",
      ],
      properties: {
        attempted: { type: "boolean" },
        api_reachable: { type: "boolean" },
        policy_mode: {
          anyOf: [{ enum: ["default", "read_only_sweep"] }, { type: "null" }],
        },
        read_only_sweep: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        external_taint: { anyOf: [{ type: "boolean" }, { type: "null" }] },
        sandbox_passport_enforced: {
          anyOf: [{ type: "boolean" }, { type: "null" }],
        },
        actor_kind: {
          anyOf: [{ enum: ["anotherme", "general"] }, { type: "null" }],
        },
        allowed_action_count: {
          anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }],
        },
        error_code: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    },
    api_reachable: { type: "boolean" },
    policy_mode: {
      anyOf: [{ enum: ["default", "read_only_sweep"] }, { type: "null" }],
    },
    read_only_sweep: { anyOf: [{ type: "boolean" }, { type: "null" }] },
    sandbox_passport_enforced: {
      anyOf: [{ type: "boolean" }, { type: "null" }],
    },
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "status", "summary"],
        properties: {
          name: { type: "string", minLength: 1 },
          status: { enum: ["ok", "warn", "fail"] },
          summary: { type: "string", minLength: 1 },
          next_action: {
            enum: [
              "wait_for_approval",
              "retry_with_operation_id",
              "check_capabilities",
              "narrow_scope",
              "switch_context",
              "reauthenticate",
              "fix_arguments",
              "retry_later",
              "inspect_error",
            ],
          },
          suggested_command: { type: "string" },
        },
      },
    },
  },
} as const;

interface DoctorCheck {
  readonly name: string;
  readonly status: "ok" | "warn" | "fail";
  readonly summary: string;
  readonly next_action?: ErrorNextAction;
  readonly suggested_command?: string;
}

function safeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      !parsed.host
    ) {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function renderWhoami(
  result: Record<string, unknown>,
  input?: Record<string, unknown>,
): string {
  const data = result as unknown as WhoamiCapabilitiesResponse;
  const actor = data.actor;
  const policy = data.policy;
  const passport = data.sandbox_passport;
  const detailed = input?.capabilities === true;

  const lines: string[] = [
    `Actor: ${line(actor.kind)}  agent=${line(actor.agent_id)}  tenant=${line(actor.tenant_id)}${actor.room_id ? `  room=${line(actor.room_id)}` : ""}`,
    `Context: task_context=${line(actor.task_context)}  sponsor_bound=${line(actor.sponsor_bound)}`,
    `Policy: mode=${line(policy.mode)}  read_only_sweep=${line(policy.read_only_sweep)}  external_taint=${line(policy.external_taint)}`,
    `Capabilities: tiers=[${policy.allowed_tiers.map(line).join(", ")}]  allowed_actions=${line(policy.allowed_action_count)}`,
  ];

  if (policy.restricted_reasons.length > 0) {
    lines.push(
      `Restrictions: ${policy.restricted_reasons.map(line).join(", ")}`,
    );
  }

  if (passport) {
    const status = passport.enforced ? "enforced" : "degraded";
    lines.push(
      `SandboxPassport: ${status}  backend=${line(passport.backend)}  network=${line(passport.network_mode)}  read_only_sweep=${line(passport.read_only_sweep)}${passport.degraded_reason ? `  degraded_reason=${line(passport.degraded_reason)}` : ""}`,
    );
    if (detailed) {
      lines.push(
        `  writable_scopes=[${passport.writable_scope_labels.map(line).join(", ")}]  denied=[${passport.denied_categories.map(line).join(", ")}]  git_repos=[${passport.git_gateway_repos.map(line).join(", ")}]`,
      );
    }
  } else {
    lines.push("SandboxPassport: none (fail-closed)");
  }

  if (detailed) {
    lines.push(
      `Output controls: ${data.output_controls.supported_flags.map((f) => `--${line(f).replaceAll("_", "-")}`).join(", ")}`,
    );
  }

  return lines.join("\n");
}

function renderDoctor(result: Record<string, unknown>): string {
  const checks = (result.checks ?? []) as readonly DoctorCheck[];
  const config = (result.config ?? {}) as Record<string, unknown>;
  const lines = [
    `Doctor status: ${line(result.status)}  cli=${line(result.cli_version)}  node=${line(result.node_version)}  offline=${line(result.offline_mode)}`,
    `Config: configured=${line(config.configured)}  source=${line(config.source)}  auth=${line(config.auth_present)} (${line(config.token_kind)})  base_url=${line(config.base_url_origin ?? "unconfigured")}`,
    `Live probe: api_reachable=${line(result.api_reachable)}  policy_mode=${line(result.policy_mode ?? "unknown")}  read_only_sweep=${line(result.read_only_sweep ?? "unknown")}  sandbox_enforced=${line(result.sandbox_passport_enforced ?? "unknown")}`,
  ];
  for (const check of checks) {
    lines.push(
      `  [${check.status.toUpperCase()}] ${line(check.name)}: ${line(check.summary)}${check.next_action ? ` (next_action=${line(check.next_action)})` : ""}`,
    );
  }
  return lines.join("\n");
}

export const whoamiCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["whoami"],
    toolName: "whoami_capabilities",
    description:
      "Introspect the authenticated Agent identity, effective policy tiers, SandboxPassport, and supported output controls.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "whoami",
      "identity",
      "capabilities",
      "policy",
      "sandbox",
      "passport",
      "permissions",
      "introspection",
      "self",
    ],
    discoveryAliases: [
      "who am i",
      "check capabilities",
      "sandbox passport",
      "policy mode",
      "agent identity",
    ],
    usage: ["[--capabilities] [flags]"],
    arguments: [],
    options: {
      "--capabilities": {
        description:
          "Show detailed policy tiers, restriction reasons, SandboxPassport, and output controls.",
        boolean: true,
      },
    },
    examples: [
      "teamhub whoami --json",
      "teamhub whoami --capabilities --json",
      "teamhub whoami --capabilities --fields actor.kind,policy.mode --compact --json",
    ],
    notes: [
      "Strictly scoped to the caller's own authenticated Agent credential; never accepts tenant or account overrides.",
      "Always responds with Cache-Control: no-store and fails closed to sandbox_passport: null when local enforcement cannot be verified.",
    ],
    inputSchema: whoamiInputSchema,
    outputSchema: whoamiOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const capabilities = option(args, "--capabilities") !== undefined;
      return {
        input: capabilities ? { capabilities: true } : {},
      };
    },
    async execute(_input, { client }) {
      return await teamHubData(
        client.api.GET("/api/agent/v1/whoami/capabilities"),
      );
    },
    render(result, input) {
      return renderWhoami(result, input);
    },
  },
  {
    command: ["doctor"],
    toolName: "doctor_diagnostics",
    description:
      "Run safe offline environment diagnostics and optional live TeamHub capability probing without exposing secrets.",
    readOnly: true,
    tier: "A",
    offline: true,
    schema: true,
    operationId: false,
    discoveryTags: [
      "doctor",
      "diagnostics",
      "health",
      "check",
      "troubleshoot",
      "self-check",
      "offline",
      "config",
      "connectivity",
    ],
    discoveryAliases: [
      "health check",
      "self check",
      "diagnose cli",
      "check connection",
      "verify credentials",
    ],
    usage: ["[--offline] [flags]"],
    arguments: [],
    options: {
      "--offline": {
        description:
          "Run local offline diagnostics only without probing TeamHub.",
        boolean: true,
      },
    },
    examples: [
      "teamhub doctor --json",
      "teamhub doctor --offline --json",
      "teamhub doctor --compact --json",
    ],
    notes: [
      "Always works offline with zero credentials and never prints token values or secret file paths.",
      "When credentials and base URL are configured (unless --offline is passed), probes GET /api/agent/v1/whoami/capabilities with a short timeout.",
    ],
    inputSchema: doctorInputSchema,
    outputSchema: doctorOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const offline = option(args, "--offline") !== undefined;
      return {
        input: offline ? { offline: true } : {},
      };
    },
    async offlineExecute(input, context) {
      const env = context.env ?? {};
      const offlineMode = input.offline === true;
      const checks: DoctorCheck[] = [];

      // 1. Node runtime check.
      const nodeVersion = process.version;
      const majorMatch = /^v(\d+)/u.exec(nodeVersion);
      const major = majorMatch ? Number(majorMatch[1]) : 0;
      checks.push({
        name: "node_runtime",
        status: major >= 20 ? "ok" : "warn",
        summary:
          major >= 20
            ? `Node runtime ${nodeVersion} is supported.`
            : `Node runtime ${nodeVersion} is below the recommended baseline.`,
      });

      // 2. Configuration and credential presence check (zero secret/path leakage).
      const hasDirectEnv = [
        env.TEAMHUB_URL,
        env.TEAMHUB_TOKEN,
        env.TEAMHUB_TOKEN_FILE,
      ].some((value) => value !== undefined);

      let loadedConfig: TeamHubConfig | undefined;
      try {
        loadedConfig = await loadConfig(env, context.timing);
      } catch {
        loadedConfig = undefined;
      }

      const configSource: "env" | "file" | "none" = loadedConfig
        ? hasDirectEnv
          ? "env"
          : "file"
        : hasDirectEnv
          ? "env"
          : env.TEAMHUB_CONFIG
            ? "file"
            : "none";
      const envToken = env.TEAMHUB_TOKEN?.trim() ?? "";
      const authPresent = Boolean(loadedConfig || envToken);
      const tokenKind: "run_token" | "agent_token" | "none" = loadedConfig
        ? isRunToken(loadedConfig.token)
          ? "run_token"
          : "agent_token"
        : envToken
          ? isRunToken(envToken)
            ? "run_token"
            : "agent_token"
          : "none";
      const baseUrlOrigin = loadedConfig
        ? safeOrigin(loadedConfig.url)
        : safeOrigin(env.TEAMHUB_URL);
      const baseUrlConfigured = baseUrlOrigin !== null;
      const scopeKind = loadedConfig?.scope?.kind ?? null;

      if (loadedConfig) {
        checks.push({
          name: "config",
          status: "ok",
          summary: `TeamHub configuration loaded from ${configSource}.`,
        });
        checks.push({
          name: "auth",
          status: "ok",
          summary: `Agent credential present (${tokenKind}).`,
        });
      } else {
        checks.push({
          name: "config",
          status: "warn",
          summary:
            "TeamHub configuration or credentials are not configured in this environment.",
          next_action: "reauthenticate",
        });
        checks.push({
          name: "auth",
          status: authPresent ? "warn" : "warn",
          summary: authPresent
            ? "Credential token is set, but full TeamHub configuration is incomplete."
            : "No Agent credential is configured.",
          next_action: "reauthenticate",
        });
      }

      // 3. Offline capability index health check (lazy chunk preserved).
      let indexHealthy: boolean;
      let commandCount = 0;
      try {
        const [
          { searchCapabilities },
          { commandDefinitions },
          { resolveCommandApproval },
        ] = await Promise.all([
          import("./capabilities-index.js"),
          import("./domain-commands.js"),
          import("./command-manifest.js"),
        ]);
        commandCount = commandDefinitions.length;
        const probe = searchCapabilities("whoami", commandDefinitions, {
          limit: 1,
          resolveApproval: resolveCommandApproval,
        });
        indexHealthy = commandCount > 0 && probe.total_matches > 0;
      } catch {
        indexHealthy = false;
      }
      checks.push({
        name: "capabilities_index",
        status: indexHealthy ? "ok" : "fail",
        summary: indexHealthy
          ? `Offline capability index healthy (${commandCount} commands indexed).`
          : "Offline capability index could not be loaded.",
        ...(indexHealthy ? {} : { next_action: "inspect_error" as const }),
      });

      // 4. Optional live capability probe when configured and not --offline.
      let probeAttempted = false;
      let apiReachable = false;
      let policyMode: "default" | "read_only_sweep" | null = null;
      let readOnlySweep: boolean | null = null;
      let externalTaint: boolean | null = null;
      let sandboxPassportEnforced: boolean | null = null;
      let actorKind: "anotherme" | "general" | null = null;
      let allowedActionCount: number | null = null;
      let probeErrorCode: string | null = null;

      if (!offlineMode && loadedConfig && context.fetch) {
        probeAttempted = true;
        const client = createTeamHubClient(loadedConfig, {
          fetch: context.fetch,
          timing: context.timing,
          timeoutMs: DOCTOR_PROBE_TIMEOUT_MS,
          maxUpgradeRetries: 0,
        });
        try {
          const whoami = await teamHubData(
            client.api.GET("/api/agent/v1/whoami/capabilities"),
          );
          apiReachable = true;
          policyMode = whoami.policy.mode;
          readOnlySweep = whoami.policy.read_only_sweep;
          externalTaint = whoami.policy.external_taint;
          sandboxPassportEnforced = whoami.sandbox_passport
            ? whoami.sandbox_passport.enforced
            : null;
          actorKind = whoami.actor.kind;
          allowedActionCount = whoami.policy.allowed_action_count;

          checks.push({
            name: "api_probe",
            status: "ok",
            summary: `TeamHub API reachable as ${whoami.actor.kind} (policy=${whoami.policy.mode}, allowed_actions=${whoami.policy.allowed_action_count}).`,
          });

          if (whoami.sandbox_passport === null) {
            checks.push({
              name: "sandbox_passport",
              status: "warn",
              summary:
                "No active local SandboxPassport reported (cloud placement or unverified local runtime).",
              next_action: "check_capabilities",
              suggested_command: "teamhub whoami --capabilities --json",
            });
          } else if (!whoami.sandbox_passport.enforced) {
            checks.push({
              name: "sandbox_passport",
              status: "warn",
              summary: `Local SandboxPassport is degraded (${whoami.sandbox_passport.degraded_reason ?? "unverified"}).`,
              next_action: "check_capabilities",
              suggested_command: "teamhub whoami --capabilities --json",
            });
          } else {
            checks.push({
              name: "sandbox_passport",
              status: "ok",
              summary: `Local SandboxPassport enforced via ${whoami.sandbox_passport.backend} (${whoami.sandbox_passport.network_mode}).`,
            });
          }
        } catch (error) {
          const cliErr =
            error instanceof CliError
              ? error
              : new CliError("connection_failed", "Could not reach TeamHub.", {
                  retryable: true,
                });
          probeErrorCode = cliErr.code;
          const recovery = classifyErrorRecovery(cliErr);
          checks.push({
            name: "api_probe",
            status: "fail",
            summary: `TeamHub capability probe failed (${cliErr.code}).`,
            next_action: recovery.next_action,
            ...(recovery.suggested_command
              ? { suggested_command: recovery.suggested_command }
              : {}),
          });
        }
      } else {
        checks.push({
          name: "api_probe",
          status: "ok",
          summary: offlineMode
            ? "Live API probe skipped (--offline)."
            : "Live API probe skipped (no configured credentials).",
        });
      }

      const overallStatus: "ok" | "warn" | "fail" = checks.some(
        (c) => c.status === "fail",
      )
        ? "fail"
        : checks.some((c) => c.status === "warn")
          ? "warn"
          : "ok";

      return {
        status: overallStatus,
        cli_version: CLI_VERSION,
        node_version: nodeVersion,
        offline_mode: offlineMode,
        config: {
          configured: Boolean(loadedConfig),
          source: configSource,
          auth_present: authPresent,
          token_kind: tokenKind,
          base_url_configured: baseUrlConfigured,
          base_url_origin: baseUrlOrigin,
          scope_kind: scopeKind,
        },
        capabilities_index: {
          healthy: indexHealthy,
          command_count: commandCount,
        },
        live_probe: {
          attempted: probeAttempted,
          api_reachable: apiReachable,
          policy_mode: policyMode,
          read_only_sweep: readOnlySweep,
          external_taint: externalTaint,
          sandbox_passport_enforced: sandboxPassportEnforced,
          actor_kind: actorKind,
          allowed_action_count: allowedActionCount,
          error_code: probeErrorCode,
        },
        api_reachable: apiReachable,
        policy_mode: policyMode,
        read_only_sweep: readOnlySweep,
        sandbox_passport_enforced: sandboxPassportEnforced,
        checks,
      };
    },
    render(result) {
      return renderDoctor(result);
    },
  },
];
