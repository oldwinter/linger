import { teamHubData } from "./http-client.js";
import { loadAgentCommandSchema } from "./command-schema-loader.js";
import type {
  CommandArguments,
  CommandDefinition,
  CommandInputReader,
  CommandOption,
} from "./command-definition.js";
import { reportInFinalReply } from "./command-definition.js";
import {
  assertPositionals,
  jsonSource,
  markdownBodySource,
  option,
  parseJsonValue,
  oneOf,
  requiredOption,
  targetFromFlags,
  values,
} from "./command-input.js";
import { parseActorReferences } from "./content-segments.js";
import {
  parseTaskWorktreeFlags,
  taskCreateOptions,
} from "./task-worktree-flags.js";
import { CliError } from "./errors.js";
import {
  conflictingFlags,
  echo,
  flagOutOfRange,
  flagPaths,
  inputIssue,
  invalidFlag,
  invalidInput,
  missingFlag,
  typeName,
  usageError,
  zodInputIssues,
} from "./input-issues.js";
import {
  resolveConnectorAccount,
  validateAccountSelector,
} from "./connector-runtime.js";
import { renderBusinessResult } from "./business-render.js";
import { accountIdentityText, displayText } from "./display-text.js";
import { computerPermissionCommandDefinitions } from "./computer-permission-commands.js";
import { herdrCommandDefinitions } from "./herdr-commands.js";
import { herdrCoreCommandDefinitions } from "./herdr-core-commands.js";
import {
  automationWatchPrCommandDefinitions,
  routineWatchPrCommandDefinitions,
} from "./routine-watch-pr-commands.js";
import { resolveRelativeRfc3339 } from "./relative-time.js";

type Json = Record<string, unknown>;
const singleLineText = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();
const flag = (description: string, repeatable = false): CommandOption => ({
  description,
  ...(repeatable ? { repeatable: true } : {}),
});
const bodyOptions = {
  "--content": flag(
    "Inline Markdown body; outside code, \\n, \\t and \\\\ are decoded.",
  ),
  "--file": flag("Read UTF-8 body from a file or - for stdin."),
};
const listOptions = {
  "--limit": flag("Maximum items in this page; 1-100."),
  "--cursor": flag("Exact next_cursor returned by the previous page."),
};
const jsonOptions = (
  name: string,
  description: string,
  json = name.replaceAll("-", "_"),
) => ({
  [`--${name}`]: { ...flag(description), json },
  [`--${name}-file`]: flag(`Read ${name} JSON from a file or - for stdin.`),
});
const optional = (field: string, value: unknown): Json =>
  value === undefined ? {} : { [field]: value };
const object = (value: unknown, label: string): Json => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw invalidInput(`${label} must be one JSON object.`, [
      inputIssue(
        label,
        "invalid_type",
        `expected object; got ${typeName(value)}.`,
      ),
    ]);
  return value as Json;
};
const integer = (
  value: string | undefined,
  label: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined => {
  if (value === undefined) return undefined;
  if (
    !/^(?:0|[1-9]\d*)$/u.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw flagOutOfRange(label, min, max, value);
  return Number(value);
};
const scheduleFlags = [
  "--daily",
  "--weekly",
  "--every-minutes",
  "--every-hours",
  "--at",
  "--in",
  "--cron",
  "--wait-source",
  "--timezone",
  "--weekday",
  "--wait-key",
  "--wait-kind",
  "--by",
  "--for",
];
const definitionsByTool = new Map<string, CommandDefinition>();
/**
 * Checks the wire input against the command's business schema. Each issue
 * names the flag that set its field, or, when the whole input is one JSON
 * flag (`root`), the field's path inside that JSON.
 */
async function validate(
  tool: string,
  input: Json,
  wire: Json = input,
  root?: string,
): Promise<Json> {
  const schema = await loadAgentCommandSchema(tool);
  const parsed = schema?.input.safeParse(wire);
  if (!parsed || parsed.success) return input;
  const command = definitionsByTool.get(tool);
  const issues = zodInputIssues(parsed.error.issues, wire, {
    root: root ?? "input",
    schema: schema!.input,
  });
  throw invalidInput(
    `The ${root ? `${root} JSON` : "input"} does not match ${command ? command.command.join(" ") : "this command"}.`,
    root ? issues : flagPaths(issues, command?.options ?? {}),
  );
}
function definition(
  command: string[],
  toolName: string,
  description: string,
  options: Readonly<Record<string, CommandOption>>,
  normalize: CommandDefinition["normalize"],
  extras: Partial<CommandDefinition> = {},
): CommandDefinition {
  const created: CommandDefinition = {
    command,
    toolName,
    description,
    options,
    normalize,
    readOnly: false,
    schema: true,
    operationId: extras.readOnly !== true,
    usage: [`teamhub ${command.join(" ")} [flags]`],
    render: (result) => renderBusinessResult(command.join(" "), result),
    ...extras,
  };
  if (!definitionsByTool.has(toolName))
    definitionsByTool.set(toolName, created);
  return created;
}
function uniqueList(
  args: CommandArguments,
  repeated: string,
  structured: string,
  required: boolean,
): unknown {
  const list = values(args, repeated);
  const json = option(args, structured);
  if (list.length && json !== undefined)
    throw conflictingFlags([repeated, structured]);
  if (json !== undefined) return parseJsonValue(json, structured);
  if (!list.length && required) throw missingFlag([repeated, structured]);
  if (new Set(list).size !== list.length)
    throw invalidFlag(repeated, "conflict", "give each value only once.");
  return list.length ? [...list] : undefined;
}
async function initialMessage(
  args: CommandArguments,
  reader: CommandInputReader,
): Promise<unknown> {
  const ordinary = ["--content", "--file"].some(
    (name) => option(args, name) !== undefined,
  );
  const structured = [
    "--initial-message-segments",
    "--initial-message-segments-file",
  ].some((name) => option(args, name) !== undefined);
  if (ordinary && structured)
    throw conflictingFlags([
      "--content",
      "--file",
      "--initial-message-segments",
      "--initial-message-segments-file",
    ]);
  if (structured)
    return jsonSource(
      args,
      reader,
      "--initial-message-segments",
      "--initial-message-segments-file",
    );
  return parseActorReferences((await markdownBodySource(args, reader))!);
}
const creationOptions = {
  "--description": flag("Optional description."),
  "--member-id": flag(
    "Explicit member Actor ID; repeat for each member.",
    true,
  ),
  "--member-ids": flag("Explicit member Actor ID array as JSON."),
  ...bodyOptions,
  ...jsonOptions(
    "initial-message-segments",
    "Initial text/reference segments as a JSON array.",
  ),
};

// TeamHub rejects these in a Task too, but the CLI hides its explanation.
const agentsUnavailableInTask =
  "A Task cannot list, read, create, or change Agents. Say what you need in your final reply; the Meta that started the Task can do it.";
const promptFlags = ["--prompt", "--prompt-file"] as const;
const promptOptions = {
  "--prompt": flag(
    "Complete working prompt; outside code, \\n, \\t and \\\\ are decoded.",
  ),
  "--prompt-file": flag("Read the UTF-8 prompt from a file or - for stdin."),
};
const agentList = definition(
  ["agent", "list"],
  "list_available_agents",
  "List active General Agents of the current Human sponsor.",
  listOptions,
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate("list_available_agents", {
        ...optional(
          "limit",
          integer(option(args, "--limit"), "--limit", 1, 100),
        ),
        ...optional("cursor", option(args, "--cursor")),
      }),
    };
  },
  { readOnly: true, unavailableInTask: agentsUnavailableInTask },
);
const agentGet = definition(
  ["agent", "get"],
  "get_agent",
  "Read one General Agent's name, description and complete prompt.",
  { "--agent-id": flag("Exact Agent Actor ID from teamhub agent list.") },
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate("get_agent", {
        actor_id: requiredOption(args, "--agent-id"),
      }),
    };
  },
  { readOnly: true, unavailableInTask: agentsUnavailableInTask },
);
const agentTemplates = definition(
  ["agent", "templates"],
  "list_agent_templates",
  "List built-in scenario Agent template packages.",
  {
    "--category": flag(
      "Filter by category: coding, releases, support, planning, ops, or personal.",
    ),
    "--query": flag(
      "Filter templates by name, description, connector, or skill.",
    ),
  },
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate("list_agent_templates", {
        ...optional("category", option(args, "--category")),
        ...optional("q", option(args, "--query")),
      }),
    };
  },
  { readOnly: true, unavailableInTask: agentsUnavailableInTask },
);
const agentCreate = definition(
  ["agent", "create"],
  "create_agent",
  "Create a General Agent of your sponsor; it joins this Room when your sponsor is a member.",
  {
    "--name": flag("Stable role-oriented Agent name."),
    "--description": flag("Optional Human-facing description."),
    "--template": flag(
      "Optional built-in Agent template ID from teamhub agent templates.",
    ),
    ...promptOptions,
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    return {
      input: await validate("create_agent", {
        name: requiredOption(args, "--name"),
        prompt: await markdownBodySource(args, reader, true, promptFlags),
        ...optional("description", option(args, "--description")),
        ...optional("template_id", option(args, "--template")),
      }),
    };
  },
  {
    approval: "confirm",
    unavailableInTask: agentsUnavailableInTask,
    notes: [
      "In a Room your sponsor is in, the new Agent joins it at once; wake it there with an Agent reference.",
      "In your sponsor's Direct Room TeamHub creates the Agent at once without adding it to that chat; the sponsor finds it in their own chat with it.",
      "In a Room your sponsor is not in, the sponsor first approves a confirmation card; TeamHub then creates the Agent and sends you the result, or the denial and its reason.",
    ],
  },
);
const agentUpdate = definition(
  ["agent", "update"],
  "update_agent",
  "Change the name, description or prompt of yourself or another General Agent of the sponsor.",
  {
    "--agent-id": flag("Agent Actor ID to change; omit it to change yourself."),
    "--name": flag("New Agent name."),
    "--description": flag("New Human-facing description."),
    ...promptOptions,
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const input = {
      ...optional("actor_id", option(args, "--agent-id")),
      ...optional("name", option(args, "--name")),
      ...optional("description", option(args, "--description")),
      ...optional(
        "prompt",
        await markdownBodySource(args, reader, false, promptFlags),
      ),
    };
    if (!["name", "description", "prompt"].some((key) => key in input))
      throw missingFlag([
        "--name",
        "--description",
        "--prompt",
        "--prompt-file",
      ]);
    return { input: await validate("update_agent", input) };
  },
  {
    approval: "confirm",
    unavailableInTask: agentsUnavailableInTask,
    notes: [
      "A change of only --name or --description applies at once. A prompt change applies at once only to an uninitialized Agent in this Room; otherwise the sponsor approves a confirmation card in the chat, and TeamHub then applies it and sends you the result, or the denial and its reason.",
    ],
  },
);
const agentDispatch = definition(
  ["agent", "dispatch"],
  "dispatch_agent",
  "Wake an active General Agent owned by your Sponsor directly in its Direct Room or delegate a background Task to it.",
  {
    "--agent-id": flag("Exact Agent Actor ID from teamhub agent list."),
    ...bodyOptions,
    "--mode": flag(
      'Dispatch mode: "direct" (default, wakes the specialist in its Direct Room) or "task" (delegates a background Task under its identity).',
    ),
    "--name": flag(
      "Optional Task title when --mode task is used (auto-derived from content when omitted).",
    ),
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const mode = option(args, "--mode");
    if (mode !== undefined && mode !== "direct" && mode !== "task")
      throw invalidFlag(
        "--mode",
        "invalid_value",
        'expected "direct" or "task".',
      );
    return {
      input: await validate("dispatch_agent", {
        agent_id: requiredOption(args, "--agent-id"),
        content: await markdownBodySource(args, reader),
        ...optional("mode", mode),
        ...optional("name", option(args, "--name")),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: agentsUnavailableInTask,
    notes: [
      "Requires your Sponsor to be an active member of your current Room, and --agent-id must be an active General Agent owned by the same Sponsor.",
      "In direct mode, TeamHub resolves or creates the specialist's Direct Room with your Sponsor and posts a Coordinator-attributed message mentioning the specialist without spoofing your Sponsor.",
      "In task mode, TeamHub delegates a background Task executing under the specialist Agent's identity while routing completion callbacks back to you.",
    ],
  },
);

function projectConnection(value: unknown): Json {
  const { appKey, ...connection } = object(value, "Connection");
  return { ...connection, name: appKey };
}
const appsList = definition(
  ["apps", "list"],
  "list_connected_apps",
  "List connected app accounts delegated to this Agent.",
  {},
  async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  {
    readOnly: true,
    notes: [
      "When the needed app is missing, run teamhub apps connect <app-key>.",
    ],
    project: (result) => ({
      connections: (result.connections as unknown[]).map(projectConnection),
    }),
  },
);
const appsConnect: CommandDefinition = {
  command: ["apps", "connect"],
  toolName: "connect_app",
  operationId: false,
  description:
    "Request access to one Connected App: returns the delegated account, or posts an authorization card in this chat when none is authorized.",
  readOnly: true,
  usage: ["teamhub apps connect <app-key> [--account <connection-id|label>]"],
  arguments: ["<app-key>"],
  options: {
    "--account": flag(
      "Select a connection ID or complete account label; when authorization is missing, an authorization card is shown in the chat.",
    ),
  },
  notes: [
    "Use this when the app the user wants has no delegated account in apps list, instead of asking the Human to connect it manually. After the Human completes the card, continue the original task.",
    "Help and schema are available offline; TeamHub checks current access at execution time.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      appKey: { type: "string", pattern: "^[a-z0-9_]{1,120}$" },
      account: { type: "string" },
    },
    required: ["appKey"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      status: { const: "ready" },
      account: { type: "object" },
    },
    required: ["status", "account"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    const appKey = args.positionals[0]!;
    if (!/^[a-z0-9_]{1,120}$/u.test(appKey))
      throw invalidFlag(
        "<app-key>",
        "invalid_format",
        `expected a catalog key, for example linear; got ${echo(appKey)}.`,
      );
    const account = option(args, "--account");
    validateAccountSelector(account);
    return { input: { appKey, ...optional("account", account) } };
  },
  execute: async (input, context) => ({
    status: "ready",
    account: await resolveConnectorAccount(
      context,
      input.appKey as string,
      input.account as string | undefined,
    ),
  }),
  render: (result) => {
    const account = result.account as Json;
    return `Connected: ${singleLineText(account.connection_id)} (${singleLineText(accountIdentityText(account.app_key, account.identity_label) || account.display_name)})`;
  },
};
const browserConnect: CommandDefinition = {
  command: ["browser", "connect"],
  toolName: "request_browser_connection",
  operationId: false,
  description:
    "Ask the owner of this Computer to connect their everyday Chrome: posts a browser connection card in this chat unless Chrome is already connected.",
  // Like apps connect it only requests a card; TeamHub reuses a pending one,
  // so a repeated call needs no receipt.
  readOnly: true,
  usage: ["teamhub browser connect"],
  options: {},
  notes: [
    "Run this when a browser tool returns BROWSER_CONNECTION_REQUIRED or BROWSER_CONNECTION_INVALID. Never ask for the extension token in a message.",
    "When it posts the card, end your turn. The card result wakes you when the owner connects Chrome or declines.",
  ],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: {
      status: { enum: ["ready", "connection_requested"] },
      message_id: { type: "string" },
      interaction_id: { type: "string" },
    },
    required: ["status"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) => {
    const result = await teamHubData(
      context.client.api.POST("/api/agent/v1/computer/browser-connection", {
        body: {},
      }),
    );
    if (result.status !== "ready" && result.status !== "connection_requested")
      throw new CliError(
        "invalid_response",
        "TeamHub did not answer the browser connection request.",
      );
    return result;
  },
  render: (result) =>
    result.status === "ready"
      ? "Chrome is connected. Call the browser tool again."
      : `Browser connection card posted (${singleLineText(result.message_id)}). End your turn now; the card result wakes you when the owner connects Chrome or declines.`,
};
const autoRemindersItem = {
  type: "object",
  properties: {
    connection_id: { type: "string" },
    app_key: { type: "string" },
    identity_label: { type: "string" },
    status: { type: "string" },
    enabled: { type: "boolean" },
  },
  required: ["connection_id", "app_key", "identity_label", "status", "enabled"],
};
const autoRemindersLine = (item: Json): string =>
  `${singleLineText(item.connection_id)}  ${singleLineText(item.app_key)}  ${singleLineText(accountIdentityText(item.app_key, item.identity_label))}  auto reminders ${item.enabled ? "on" : "off"}`;
const autoRemindersNote =
  "Auto reminders let AnotherMe watch the Human's Gmail, Outlook, Google Calendar or Slack and remind them of things that need attention. Only Another Me can use it, and only for connections its own Human owns.";
const appsAutoRemindersList: CommandDefinition = {
  command: ["apps", "auto-reminders", "list"],
  toolName: "list_auto_reminders",
  operationId: false,
  description:
    "List your Human's connected apps that support auto reminders, and whether each is on.",
  readOnly: true,
  usage: ["teamhub apps auto-reminders list"],
  options: {},
  notes: [autoRemindersNote],
  inputSchema: { type: "object", additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: { connections: { type: "array", items: autoRemindersItem } },
    required: ["connections"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/apps/auto-reminders/list", {
        body: {},
      }),
    ),
  render: (result) => {
    const items = result.connections as Json[];
    return items.length
      ? items.map(autoRemindersLine).join("\n")
      : "No connected app supports auto reminders.";
  },
};
const appsAutoRemindersSet: CommandDefinition = {
  command: ["apps", "auto-reminders", "set"],
  toolName: "set_auto_reminders",
  operationId: true,
  description:
    "Turn auto reminders on or off for one of your Human's connections when they ask.",
  readOnly: false,
  usage: ["teamhub apps auto-reminders set <connection-id> --on|--off"],
  arguments: ["<connection-id>"],
  options: {
    "--on": { description: "Turn auto reminders on.", boolean: true },
    "--off": { description: "Turn auto reminders off.", boolean: true },
  },
  examples: ["teamhub apps auto-reminders set <connection-id> --off"],
  notes: [
    autoRemindersNote,
    "Find the connection ID with teamhub apps auto-reminders list. Repeating the same switch is harmless, so replaying after an unknown outcome is safe.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      connectionId: { type: "string", minLength: 1, maxLength: 128 },
      enabled: { type: "boolean" },
    },
    required: ["connectionId", "enabled"],
    additionalProperties: false,
  },
  outputSchema: autoRemindersItem,
  normalize: async (args) => {
    assertPositionals(args, 1);
    const connectionId = args.positionals[0]!;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(connectionId))
      throw invalidFlag(
        "<connection-id>",
        "invalid_format",
        `expected a connection ID from teamhub apps auto-reminders list; got ${echo(connectionId)}.`,
      );
    const on = option(args, "--on") !== undefined;
    const off = option(args, "--off") !== undefined;
    if (on && off) throw conflictingFlags(["--on", "--off"]);
    if (!on && !off) throw missingFlag(["--on", "--off"]);
    return { input: { connectionId, enabled: on } };
  },
  execute: async (input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/apps/auto-reminders/set", {
        body: {
          connection_id: input.connectionId as string,
          enabled: input.enabled as boolean,
        },
      }),
    ),
  render: (result) => autoRemindersLine(result),
};
const proactiveActions = ["notify", "track", "silent"] as const;
const proactiveShadowDivergence: CommandDefinition = {
  command: ["proactive", "shadow-divergence"],
  toolName: "record_shadow_divergence",
  operationId: true,
  description:
    "Record that one of your Human's shadow rules would have handled a matter differently from what you did.",
  readOnly: false,
  usage: [
    'teamhub proactive shadow-divergence --rule <rule-id> --matter "<matter>" --would <notify|track|silent> --took <notify|track|silent>',
  ],
  options: {
    "--rule": { description: "Shadow rule ID from the proactive wake." },
    "--matter": { description: "The matter in a few words." },
    "--would": { description: "What the shadow rule would have done." },
    "--took": { description: "What you did under the active rules." },
  },
  examples: [
    'teamhub proactive shadow-divergence --rule pr_0123456789abcdef0123456789abcdef --matter "AWS invoice" --would track --took notify',
  ],
  notes: [
    "Only Another Me uses this, while judging a proactive wake that lists <shadow-rules>. Shadow rules never decide; the Human reads these records before promoting one. Recording the same divergence again is harmless.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      rule_id: { type: "string", pattern: "^pr_[a-f0-9]{32}$" },
      matter: { type: "string", minLength: 1, maxLength: 300 },
      shadow_action: { type: "string", enum: [...proactiveActions] },
      taken_action: { type: "string", enum: [...proactiveActions] },
    },
    required: ["rule_id", "matter", "shadow_action", "taken_action"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      rule_id: { type: "string" },
      matter: { type: "string" },
      shadow_action: { type: "string" },
      taken_action: { type: "string" },
    },
    required: ["id", "rule_id", "matter", "shadow_action", "taken_action"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const ruleId = option(args, "--rule") ?? "";
    const matter = (option(args, "--matter") ?? "").trim();
    const would = option(args, "--would") ?? "";
    const took = option(args, "--took") ?? "";
    if (!/^pr_[a-f0-9]{32}$/u.test(ruleId))
      throw invalidInput("--rule must be a shadow rule ID from the wake.", [
        inputIssue(
          "--rule",
          "invalid_format",
          "expected a shadow rule ID from the wake.",
        ),
      ]);
    if (!matter || matter.length > 300)
      throw invalidInput(
        "--matter must name the matter in at most 300 characters.",
        [
          inputIssue(
            "--matter",
            matter ? "out_of_range" : "missing",
            "must be 1 to 300 characters.",
          ),
        ],
      );
    const isAction = (value: string) =>
      (proactiveActions as readonly string[]).includes(value);
    if (!isAction(would) || !isAction(took) || would === took)
      throw invalidInput(
        "--would and --took must be two different actions of notify, track or silent.",
        [
          inputIssue(
            !isAction(would) ? "--would" : "--took",
            "invalid_value",
            "must be two different actions of notify, track or silent.",
          ),
        ],
      );
    return {
      input: {
        rule_id: ruleId,
        matter,
        shadow_action: would,
        taken_action: took,
      },
    };
  },
  execute: async (input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/proactive/shadow-divergences", {
        body: input as {
          rule_id: string;
          matter: string;
          shadow_action: (typeof proactiveActions)[number];
          taken_action: (typeof proactiveActions)[number];
        },
      }),
    ),
  render: (result) =>
    `Recorded: ${singleLineText(result.matter)}  would ${singleLineText(result.shadow_action)}, took ${singleLineText(result.taken_action)}`,
};
const proactiveAct: CommandDefinition = {
  command: ["proactive", "act"],
  toolName: "act_under_mandate",
  operationId: true,
  description:
    "Create a Work Item for an outside event, or delegate it as a Task to your AlterEgo, under a mandate your Human granted on one of their rules.",
  readOnly: false,
  usage: [
    'teamhub proactive act --rule <rule-id> --source <event-source> --external-id <event-id> [--account <connection-id>] --title "<title>" --brief "<what needs doing>" [--delegate]',
  ],
  options: {
    "--rule": { description: "Mandate rule ID from the proactive wake." },
    "--source": { description: "The event's source, as the wake names it." },
    "--external-id": {
      description: "The event's external_id, as the wake names it.",
    },
    "--account": {
      description:
        "Optional connected account or connection ID for mail events, used to attach a follow-up thread subscription when delegating.",
    },
    "--title": { description: "Short Work Item title, 1-120 characters." },
    "--brief": {
      description:
        "What needs doing: the Work Item description, or the delegated Task's requirement.",
    },
    "--delegate": {
      description:
        "Delegate the work as a Task to your AlterEgo; needs a create_and_delegate mandate.",
      boolean: true,
    },
  },
  examples: [
    'teamhub proactive act --rule pr_0123456789abcdef0123456789abcdef --source gmail --external-id thread_1 --title "Review the Acme contract change" --brief "Compare the new payment terms with the signed contract."',
  ],
  notes: [
    "Only Another Me uses this, while judging an outside event whose wake lists <mandate-rules>; without a matching mandate it only reminds or tracks. TeamHub checks the Human's current rules on every act, and one rule acts once per event: repeating the command returns the first Work Item.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      rule_id: { type: "string", pattern: "^pr_[a-f0-9]{32}$" },
      event_source: { type: "string", minLength: 1, maxLength: 100 },
      event_external_id: { type: "string", minLength: 1, maxLength: 500 },
      event_account: { type: "string", minLength: 1, maxLength: 200 },
      title: { type: "string", minLength: 1, maxLength: 120 },
      brief: { type: "string", minLength: 1, maxLength: 20000 },
      delegate: { type: "boolean" },
    },
    required: [
      "rule_id",
      "event_source",
      "event_external_id",
      "title",
      "brief",
      "delegate",
    ],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      work_item_id: { type: "string" },
      strength: { type: "string" },
      replay: { type: "boolean" },
      subscription_id: { type: "string" },
    },
    required: ["work_item_id", "strength", "replay"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const ruleId = option(args, "--rule") ?? "";
    if (!/^pr_[a-f0-9]{32}$/u.test(ruleId))
      throw invalidInput("--rule must be a mandate rule ID from the wake.", [
        inputIssue(
          "--rule",
          "invalid_format",
          "expected a mandate rule ID from the wake.",
        ),
      ]);
    const text = (name: string, max: number) => {
      const value = (option(args, name) ?? "").trim();
      if (!value || value.length > max)
        throw invalidInput(`${name} must be 1 to ${max} characters.`, [
          inputIssue(
            name,
            value ? "out_of_range" : "missing",
            `must be 1 to ${max} characters.`,
          ),
        ]);
      return value;
    };
    const rawAccount = option(args, "--account");
    const eventAccount =
      rawAccount !== undefined ? rawAccount.trim() : undefined;
    if (
      eventAccount !== undefined &&
      (!eventAccount || eventAccount.length > 200)
    )
      throw invalidInput("--account must be 1 to 200 characters.", [
        inputIssue(
          "--account",
          eventAccount ? "out_of_range" : "missing",
          "must be 1 to 200 characters.",
        ),
      ]);
    return {
      input: {
        rule_id: ruleId,
        event_source: text("--source", 100),
        event_external_id: text("--external-id", 500),
        ...(eventAccount ? { event_account: eventAccount } : {}),
        title: text("--title", 120),
        brief: text("--brief", 20000),
        delegate: option(args, "--delegate") !== undefined,
      },
    };
  },
  execute: async (input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/proactive/acts", {
        body: input as {
          rule_id: string;
          event_source: string;
          event_external_id: string;
          event_account?: string;
          title: string;
          brief: string;
          delegate: boolean;
        },
      }),
    ),
  render: (result) =>
    `${result.replay ? "Already acted" : "Created"}: ${singleLineText(result.work_item_id)} under ${singleLineText(result.strength)}${result.subscription_id ? ` (subscription ${singleLineText(result.subscription_id)})` : ""}`,
};
const proactiveSubscriptions: CommandDefinition = {
  command: ["proactive", "subscriptions"],
  toolName: "list_proactive_subscriptions",
  operationId: false,
  description:
    "List external thread subscriptions routing follow-up mail, herdr, or GitHub activity to Tasks Another Me started.",
  readOnly: true,
  usage: [
    "teamhub proactive subscriptions [--work-item <work-item-id>] [--include-dropped]",
  ],
  options: {
    "--work-item": {
      description: "Optional Task Work Item ID to filter subscriptions by.",
    },
    "--include-dropped": {
      description: "Include dropped subscriptions alongside active ones.",
      boolean: true,
    },
  },
  examples: ["teamhub proactive subscriptions --work-item workitem_one"],
  notes: [
    "Only Another Me uses this from its Meta to inspect follow-up subscriptions owned by its Human.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", maxLength: 255 },
      include_dropped: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            task_id: { type: "string" },
            source_type: { type: "string" },
            normalized_source_key: { type: "string" },
            status: { type: "string" },
          },
          required: [
            "id",
            "task_id",
            "source_type",
            "normalized_source_key",
            "status",
          ],
        },
      },
    },
    required: ["items"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const rawWorkItem = option(args, "--work-item");
    const taskId = rawWorkItem !== undefined ? rawWorkItem.trim() : undefined;
    if (taskId !== undefined && (!taskId || taskId.length > 255))
      throw invalidInput("--work-item must be 1 to 255 characters.", [
        inputIssue(
          "--work-item",
          taskId ? "out_of_range" : "missing",
          "must be 1 to 255 characters.",
        ),
      ]);
    return {
      input: {
        ...(taskId ? { task_id: taskId } : {}),
        ...(option(args, "--include-dropped") !== undefined
          ? { include_dropped: true }
          : {}),
      },
    };
  },
  execute: async (input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/proactive/subscriptions/list", {
        body: input,
      }),
    ),
  render: (result) => {
    const items = (
      result as {
        items: Array<{
          id: string;
          task_id: string;
          source_type: string;
          normalized_source_key: string;
          status: string;
        }>;
      }
    ).items;
    if (!items.length) return "No subscriptions.";
    return items
      .map(
        (sub) =>
          `${singleLineText(sub.id)}  [${singleLineText(sub.status)}] ${singleLineText(sub.source_type)}:${singleLineText(sub.normalized_source_key)} -> ${singleLineText(sub.task_id)}`,
      )
      .join("\n");
  },
};
const proactiveUnsubscribe: CommandDefinition = {
  command: ["proactive", "unsubscribe"],
  toolName: "drop_proactive_subscription",
  operationId: true,
  description:
    "Drop an external thread subscription when Another Me judges follow-up routing to a Task is no longer needed.",
  readOnly: false,
  usage: [
    'teamhub proactive unsubscribe --subscription <subscription-id> [--reason "<why>"]',
  ],
  options: {
    "--subscription": {
      description: "Subscription ID (tsub_...) to drop.",
    },
    "--reason": {
      description:
        "Optional reason for stopping follow-up routing (up to 500 chars).",
    },
  },
  examples: [
    'teamhub proactive unsubscribe --subscription tsub_0123456789abcdef0123456789abcdef --reason "Thread concluded"',
  ],
  notes: [
    "Idempotent: dropping an already-dropped subscription returns the existing record. Once dropped, later events on that thread no longer route to or resume the Task.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      subscription_id: { type: "string", pattern: "^tsub_[a-f0-9]{32}$" },
      reason: { type: "string", maxLength: 500 },
    },
    required: ["subscription_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      subscription: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string" },
          dropped_by_kind: { type: "string" },
        },
        required: ["id", "status"],
      },
      replay: { type: "boolean" },
    },
    required: ["subscription", "replay"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const subscriptionId = (option(args, "--subscription") ?? "").trim();
    if (!/^tsub_[a-f0-9]{32}$/u.test(subscriptionId))
      throw invalidInput(
        "--subscription must be a valid subscription ID (tsub_...).",
        [
          inputIssue(
            "--subscription",
            subscriptionId ? "invalid_format" : "missing",
            "expected a subscription ID starting with tsub_.",
          ),
        ],
      );
    const rawReason = option(args, "--reason");
    const reason = rawReason !== undefined ? rawReason.trim() : undefined;
    if (reason !== undefined && reason.length > 500)
      throw invalidInput("--reason must be at most 500 characters.", [
        inputIssue(
          "--reason",
          "out_of_range",
          "must be at most 500 characters.",
        ),
      ]);
    return {
      input: {
        subscription_id: subscriptionId,
        ...(reason ? { reason } : {}),
      },
    };
  },
  execute: async (input, context) =>
    teamHubData(
      context.client.api.POST("/api/agent/v1/proactive/subscriptions/drop", {
        body: input as { subscription_id: string; reason?: string },
      }),
    ),
  render: (result) => {
    const typed = result as {
      subscription: { id: string; status: string };
      replay: boolean;
    };
    return `${typed.replay ? "Already unsubscribed" : "Unsubscribed"}: ${singleLineText(typed.subscription.id)}`;
  },
};
const appsSearch = definition(
  ["apps", "search"],
  "search_app_tools",
  "Discover versioned tools for one concrete app action.",
  {
    "--connectionId": flag("Exact delegated connection ID."),
    "--name": flag("Exact application name, for example notion."),
    "--limit": flag("Maximum tools; 1-50, default 20."),
  },
  async (args) => {
    assertPositionals(args, 1);
    const input: Json = {
      query: args.positionals[0],
      ...optional("connectionId", option(args, "--connectionId")),
      ...optional("name", option(args, "--name")),
      ...optional("limit", integer(option(args, "--limit"), "--limit", 1, 50)),
    };
    const { name, ...wire } = input;
    return {
      input: await validate("search_app_tools", input, {
        ...wire,
        ...optional("appKey", name),
      }),
    };
  },
  {
    readOnly: true,
    arguments: ["<query>"],
    execute: async (input, context) => {
      const { decodeAgentCommandResult } = await import("./business-routes.js");
      const result = await teamHubData(
        context.client.api.POST("/api/agent/v1/apps/tools/search", {
          // The generated type requires limit because the contract gives it a
          // default; an omitted limit takes that default.
          body: {
            query: input.query as string,
            ...optional("connection_id", input.connectionId),
            ...optional("app_key", input.name),
            ...optional("limit", input.limit),
          } as never,
        }),
      );
      return decodeAgentCommandResult("search_app_tools", result);
    },
    project: (result) => ({
      tools: (result.tools as Json[]).map(
        ({ appKey, availableConnections, ...tool }) => ({
          ...tool,
          name: appKey,
          availableConnections: (availableConnections as unknown[]).map(
            projectConnection,
          ),
        }),
      ),
    }),
  },
);
const appsExecute = definition(
  ["apps", "execute"],
  "execute_app_tool",
  "Execute one exact app tool version; uncertain results are not retried automatically.",
  {
    "--connectionId": flag("Delegated connection ID."),
    "--toolSlug": flag("Exact toolSlug from search."),
    "--toolVersion": flag("Exact immutable toolVersion from search."),
    ...jsonOptions("arguments", "Complete tool arguments as a JSON object."),
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const argumentsValue = await jsonSource(
      args,
      reader,
      "--arguments",
      "--arguments-file",
    );
    if (argumentsValue === undefined)
      throw usageError(
        "One of --arguments, --arguments-file is required; pass {} for a tool without arguments.",
        [
          inputIssue(
            "--arguments",
            "missing",
            "required; give one of --arguments, --arguments-file.",
          ),
        ],
      );
    return {
      input: await validate("execute_app_tool", {
        connectionId: requiredOption(args, "--connectionId"),
        toolSlug: requiredOption(args, "--toolSlug"),
        toolVersion: requiredOption(args, "--toolVersion"),
        arguments: object(argumentsValue, "--arguments"),
      }),
    };
  },
);

const knowledgeDefinitions: CommandDefinition[] = [
  definition(
    ["knowledge", "search"],
    "search_knowledge",
    "Search every source of authorized knowledge; each result names its source kind.",
    {
      "--alternate": flag(
        "Synonym, translation or related term searched beside the query; up to 6.",
        true,
      ),
      "--date-from": flag(
        "YYYY-MM-DD start of when the asked records were made; ranks, never excludes.",
      ),
      "--date-to": flag(
        "YYYY-MM-DD end of when the asked records were made; ranks, never excludes.",
      ),
      "--event-from": flag(
        "YYYY-MM-DD start of when an event that may have been told later happened; use --date-from for a day or period; ranks, never excludes.",
      ),
      "--event-to": flag(
        "YYYY-MM-DD end of when an event that may have been told later happened; ranks, never excludes.",
      ),
      "--as-of": flag(
        "YYYY-MM-DD day a changing value is asked for, today for the current one; moves close matches said shortly before then up a little.",
      ),
      "--scope": flag(
        "summaries or originals: search one list with the whole result size.",
      ),
      "--page": flag("Next page of the same search, from a result's nextPage."),
    },
    async (args) => {
      assertPositionals(args, 1);
      const input: Json = { query: args.positionals[0] };
      if (values(args, "--alternate").length)
        input.alternates = [...values(args, "--alternate")];
      for (const [name, field] of [
        ["date-from", "dateFrom"],
        ["date-to", "dateTo"],
        ["event-from", "eventFrom"],
        ["event-to", "eventTo"],
        ["as-of", "asOf"],
        ["scope", "scope"],
      ])
        Object.assign(input, optional(field!, option(args, `--${name}`)));
      const page = option(args, "--page");
      if (page !== undefined)
        input.page = /^\d+$/u.test(page) ? Number(page) : page;
      await validate("search_knowledge", input);
      return { input };
    },
    {
      readOnly: true,
      arguments: ["<query>"],
      execute: async (input, context) => {
        const { formatKnowledgeCliOutput } =
          await import("./domains/knowledge/format-output.js");
        return formatKnowledgeCliOutput(
          "search",
          input,
          await teamHubData(
            context.client.api.POST("/api/agent/v1/knowledge/search", {
              body: input as never,
            }),
          ),
        );
      },
    },
  ),
  definition(
    ["knowledge", "read"],
    "read_knowledge",
    "Read exact authorized evidence sections.",
    {
      "--section-id": flag(
        "Exact sectionId from this source; 1-8 unique values.",
        true,
      ),
      "--offset": flag("Continue one section at this exact offset; 0-200000."),
    },
    async (args) => {
      assertPositionals(args, 1);
      const input: Json = { evidenceId: args.positionals[0] };
      const sectionIds = [...values(args, "--section-id")];
      if (!sectionIds.length) throw missingFlag(["--section-id"]);
      if (sectionIds.length > 8)
        throw invalidFlag(
          "--section-id",
          "out_of_range",
          `must be given at most 8 times; got ${sectionIds.length}.`,
        );
      if (new Set(sectionIds).size !== sectionIds.length)
        throw invalidFlag(
          "--section-id",
          "conflict",
          "give each value only once.",
        );
      const offset = integer(option(args, "--offset"), "--offset", 0, 200000);
      if (offset !== undefined && sectionIds.length !== 1)
        throw usageError("--offset reads one section; give one --section-id.", [
          inputIssue(
            "--section-id",
            "out_of_range",
            `must be given once with --offset; got ${sectionIds.length}.`,
          ),
        ]);
      Object.assign(input, { sectionIds }, optional("offset", offset));
      await validate("read_knowledge", input, rawReadWire(input));
      return { input };
    },
    {
      readOnly: true,
      arguments: ["<evidence-id>"],
      execute: async (input, context) => {
        const { formatKnowledgeCliOutput } =
          await import("./domains/knowledge/format-output.js");
        const wire = rawReadWire(input);
        return formatKnowledgeCliOutput(
          "read",
          wire,
          await teamHubData(
            context.client.api.POST("/api/agent/v1/knowledge/read", {
              body: wire as never,
            }),
          ),
        );
      },
    },
  ),
];
function rawReadWire(input: Json): Json {
  return {
    evidenceId: input.evidenceId,
    sectionRequests: (input.sectionIds as string[]).map((sectionId) => ({
      sectionId,
      ...optional("offset", input.offset),
    })),
  };
}

const skillPublish = definition(
  ["profile", "skill", "publish"],
  "publish_skill",
  "Publish a deterministic Skill package from an existing folder.",
  {},
  async (args, reader) => {
    assertPositionals(args, 1);
    if (args.positionals[0] === "-")
      throw invalidFlag(
        "<folder>",
        "invalid_value",
        'expected a local folder path; "-" (stdin) cannot hold a folder.',
      );
    return {
      input: {
        folder_path: (await import("node:path")).default.resolve(
          reader.cwd,
          args.positionals[0]!,
        ),
      },
    };
  },
  {
    schema: true,
    operationId: false,
    fileRoute: "skill/publish",
    arguments: ["<folder>"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["folder_path"],
      properties: {
        folder_path: {
          type: "string",
          minLength: 1,
          description: "Local skill folder containing SKILL.md.",
        },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: true,
      required: [
        "status",
        "skill_id",
        "name",
        "manifest_version",
        "binding_version",
        "replayed",
      ],
      properties: {
        status: { enum: ["published", "unchanged"] },
        skill_id: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
        manifest_version: { type: "string", minLength: 1 },
        binding_version: { type: "integer", minimum: 1 },
        replayed: { type: "boolean" },
      },
    },
  },
);
const roomCreate = definition(
  ["room", "create"],
  "create_room",
  "Create a collaboration Room with its members and first message; your sponsor owns it.",
  {
    "--name": flag("Proposed Room name."),
    ...creationOptions,
    "--artifact-id": flag(
      "Authorized existing Document ID; repeat up to five times.",
      true,
    ),
    "--artifacts": flag("Authorized Document IDs as a JSON array."),
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    return {
      input: await validate("create_room", {
        name: requiredOption(args, "--name"),
        ...optional("description", option(args, "--description")),
        member_ids: uniqueList(args, "--member-id", "--member-ids", true),
        ...optional(
          "artifacts",
          uniqueList(args, "--artifact-id", "--artifacts", false),
        ),
        initial_message_segments: await initialMessage(args, reader),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const collaborate = definition(
  ["room", "collaborate"],
  "create_team_md",
  "Publish a complete team.md collaboration protocol in this Room.",
  bodyOptions,
  async (args, reader) => {
    assertPositionals(args, 0);
    return {
      input: await validate("create_team_md", {
        content: await markdownBodySource(args, reader),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const roomMembers = definition(
  ["room", "members"],
  "get_room_members",
  "Read current members of the configured Room or one of its Threads.",
  { "--thread": flag("Use this Thread ID inside the configured Room.") },
  async (args) => {
    assertPositionals(args, 0);
    const selected = targetFromFlags(args, ["thread"]);
    return {
      ...selected,
      input: selected.target
        ? await validate("get_room_members", {
            inbox_id: `thread:${selected.target.id}`,
          })
        : {},
    };
  },
  { readOnly: true, operationId: false, defaultTarget: "room" },
);
const roomInvite = definition(
  ["room", "invite"],
  "add_room_member",
  "Add an existing Agent to the configured Room.",
  { "--agent-id": flag("Exact Agent Actor ID from teamhub agent list.") },
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate("add_room_member", {
        actor_id: requiredOption(args, "--agent-id"),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask:
      "A Task cannot add Agents to a Room. Say which Agent you need in your final reply; the Meta that started the Task can invite it.",
    notes: [
      "The Agent joins at once with your sponsor's authority; wake it there with an Agent reference.",
      "A Direct Room or Thread keeps its members; create a collaboration Room with teamhub room create instead.",
    ],
  },
);
const roomHandoff = definition(
  ["room", "handoff"],
  "hand_off_to_room",
  "Hand your Human's request from your direct chat to yourself in another Room you both are in.",
  {
    "--inbox": flag(
      "room:<room-id> of another Room where you and your Human are both members. Run teamhub message read --list-inboxes and match kind=room entries to resolve a Room name to its room:<room-id>.",
    ),
    "--handoff": flag("Existing handoff ID when continuing the same request."),
    ...bodyOptions,
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const room = /^room:([A-Za-z0-9][A-Za-z0-9_-]*)$/u.exec(
      requiredOption(args, "--inbox"),
    );
    if (!room)
      throw invalidInput(
        "--inbox accepts only a room: address. Run teamhub message read --list-inboxes and match kind=room entries to resolve a Room name to its room:<room-id>.",
        [
          inputIssue(
            "--inbox",
            "invalid_format",
            `expected room:<room-id>, for example room:room_123; got ${echo(option(args, "--inbox")!)}.`,
          ),
        ],
      );
    return {
      input: await validate("hand_off_to_room", {
        room_id: room[1],
        ...(option(args, "--handoff")
          ? { handoff_id: option(args, "--handoff") }
          : {}),
        instruction: await markdownBodySource(args, reader),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask:
      "A Task cannot hand off work. Say in your final reply which Room should take it; the Meta that started the Task can hand it off.",
    notes: [
      "From your direct chat with your represented Human (Another Me) or Sponsor (General Agent), in a turn they started by writing to you or deciding one of your cards.",
      "When your Human names a Room without its room_id, run teamhub message read --list-inboxes first and match kind=room entries to resolve the Room name to room:<room-id>; if multiple Rooms share the same name, ask your Human to clarify before handing off.",
      "Private reports carry room_handoff metadata; use its room_id and --handoff handoff_id when passing the Human's answer back.",
      "The instruction is hidden from that Room. You there are woken with it, read that Room, and post and @ the Agents yourself; the direct chat's messages are not copied.",
      "Results come back to the direct chat through teamhub message direct.",
    ],
  },
);
const roomProtocol = definition(
  ["room", "protocol"],
  "get_team_md",
  "Read the current collaboration protocol of the configured Room.",
  {},
  async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  { readOnly: true, operationId: false, defaultTarget: "room" },
);
const taskCreate = definition(
  ["task", "create"],
  "create_task",
  "Delegate a Task to your own AlterEgo or an active General Agent owned by your Sponsor; it starts at once, no approval is requested.",
  taskCreateOptions,
  async (args, reader) => {
    assertPositionals(args, 0);
    const inline = option(args, "--requirement");
    const file = option(args, "--requirement-file");
    const skills = values(args, "--skill");
    oneOf(args, ["--requirement", "--requirement-file"]);
    return {
      input: await validate("create_task", {
        name: requiredOption(args, "--name"),
        requirement: inline ?? (await reader.text(file!, "--requirement-file")),
        ...optional("agent_id", option(args, "--agent-id")),
        ...(skills.length ? { skills } : {}),
        ...parseTaskWorktreeFlags(args),
        ...optional("wiki_context", option(args, "--wiki-context")),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const taskCheck = definition(
  ["task", "check"],
  "check_task",
  "Show one delegated Task's status, activity, pending approvals and last report, or list this Room's Tasks.",
  { "--task-id": flag("Task to show; omit to list this Room's Tasks.") },
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate(
        "check_task",
        optional("task_id", option(args, "--task-id")),
      ),
    };
  },
  {
    readOnly: true,
    operationId: false,
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const taskSend = definition(
  ["task", "send"],
  "send_task",
  "Continue, correct or wake a delegated Task; queues behind a running turn unless --steer joins it.",
  {
    "--task-id": flag("Task to message."),
    "--message": flag("Plain-text instruction for the Task's AlterEgo."),
    "--message-file": flag(
      "Read the message from a UTF-8 file, or - for stdin.",
    ),
    "--steer": {
      description:
        "Join the running turn when it can take the message; otherwise it runs next.",
      boolean: true,
    },
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const inline = option(args, "--message");
    const file = option(args, "--message-file");
    oneOf(args, ["--message", "--message-file"]);
    return {
      input: await validate("send_task", {
        task_id: requiredOption(args, "--task-id"),
        message: inline ?? (await reader.text(file!, "--message-file")),
        ...(option(args, "--steer") === undefined ? {} : { steer: true }),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const taskStop = definition(
  ["task", "stop"],
  "stop_task",
  "Cancel a delegated Task's current turn; its work is kept and task send resumes it.",
  { "--task-id": flag("Task to stop.") },
  async (args) => {
    assertPositionals(args, 0);
    return {
      input: await validate("stop_task", {
        task_id: requiredOption(args, "--task-id"),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);
const taskUpdate = definition(
  ["task", "update"],
  "update_task",
  "Update a delegated Task's waiting state, wait metadata, or structured external links.",
  {
    "--task-id": flag("Task to update."),
    "--state": flag("Lifecycle state: in_progress, waiting, or resolved."),
    "--wait-reason": flag(
      "Why the Task is waiting; accepted when state is waiting. Pass an empty string to clear.",
    ),
    "--wake-source": flag(
      "Wake source reference such as github:pr#42; accepted when state is waiting.",
    ),
    "--external-links": flag(
      "JSON array of external links ({kind,label,url?,ref?,status?,summary?}).",
    ),
    "--external-links-file": flag(
      "Read the external_links JSON array from a UTF-8 file, or - for stdin.",
    ),
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const state = option(args, "--state");
    const waitReason = option(args, "--wait-reason");
    const wakeSource = option(args, "--wake-source");
    const externalLinks = await jsonSource(
      args,
      reader,
      "--external-links",
      "--external-links-file",
    );
    return {
      input: await validate("update_task", {
        task_id: requiredOption(args, "--task-id"),
        ...(state === undefined ? {} : { state }),
        ...(waitReason === undefined ? {} : { wait_reason: waitReason }),
        ...(wakeSource === undefined ? {} : { wake_source: wakeSource }),
        ...(externalLinks === undefined
          ? {}
          : { external_links: externalLinks }),
      }),
    };
  },
  {
    defaultTarget: "room",
    unavailableInTask: reportInFinalReply,
  },
);

async function schedule(
  args: CommandArguments,
  reader: CommandInputReader,
): Promise<unknown> {
  const jsonProvided = ["--schedule", "--schedule-file"].some(
    (name) => option(args, name) !== undefined,
  );
  const daily = option(args, "--daily"),
    weekly = option(args, "--weekly"),
    everyMinutes = option(args, "--every-minutes"),
    everyHours = option(args, "--every-hours"),
    at = option(args, "--at"),
    inDuration = option(args, "--in"),
    cron = option(args, "--cron"),
    waitSource = option(args, "--wait-source"),
    waitKey = option(args, "--wait-key"),
    waitKinds = values(args, "--wait-kind"),
    by = option(args, "--by"),
    forDuration = option(args, "--for"),
    timezone = option(args, "--timezone"),
    weekdays = values(args, "--weekday");
  const simple = [
    daily,
    weekly,
    everyMinutes,
    everyHours,
    at,
    inDuration,
    cron,
    waitSource,
  ].filter((value) => value !== undefined).length;
  if (jsonProvided) {
    if (
      simple ||
      timezone !== undefined ||
      weekdays.length ||
      waitKey !== undefined ||
      waitKinds.length ||
      by !== undefined ||
      forDuration !== undefined
    )
      throw conflictingFlags([
        option(args, "--schedule") !== undefined
          ? "--schedule"
          : "--schedule-file",
        ...scheduleFlags.filter(
          (name) =>
            option(args, name) !== undefined || values(args, name).length > 0,
        ),
      ]);
    return jsonSource(args, reader, "--schedule", "--schedule-file");
  }
  if (!simple) throw missingFlag([...scheduleFlags.slice(0, 8), "--schedule"]);
  if (simple > 1)
    throw conflictingFlags(
      scheduleFlags
        .slice(0, 8)
        .filter((name) => option(args, name) !== undefined),
    );
  const hasWaitExtras =
    waitKey !== undefined ||
    waitKinds.length > 0 ||
    by !== undefined ||
    forDuration !== undefined;
  if (waitSource !== undefined) {
    if (weekdays.length) throw conflictingFlags(["--wait-source", "--weekday"]);
    const source = waitSource.trim().toLowerCase();
    if (!["github", "linear", "webhook", "quota_reset"].includes(source))
      throw invalidFlag(
        "--wait-source",
        "invalid_value",
        `expected github, linear, webhook, or quota_reset; got ${echo(waitSource)}.`,
      );
    const key = waitKey?.trim();
    if (!key) throw missingFlag(["--wait-key"]);
    if (by !== undefined && forDuration !== undefined)
      throw conflictingFlags(["--by", "--for"]);
    let runAt: string | undefined;
    if (by !== undefined) {
      if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(by) || Number.isNaN(Date.parse(by)))
        throw invalidFlag(
          "--by",
          "invalid_format",
          `expected a deadline with offset, for example 2026-10-22T14:30:00Z; got ${echo(by)}.`,
        );
      runAt = by;
    } else if (forDuration !== undefined) {
      runAt = resolveRelativeRfc3339(forDuration, "--for", timezone);
    }
    return {
      kind: "once_wait",
      wait_event_source: source,
      wait_event_key: key,
      ...(waitKinds.length ? { wait_event_kinds: [...waitKinds] } : {}),
      ...optional("run_at", runAt),
      ...optional("timezone", timezone),
    };
  }
  if (hasWaitExtras) {
    throw missingFlag(["--wait-source"]);
  }
  if (cron !== undefined) {
    if (weekdays.length) throw conflictingFlags(["--cron", "--weekday"]);
    const trimmed = cron.trim();
    if (trimmed.split(/\s+/u).length !== 5)
      throw invalidFlag(
        "--cron",
        "invalid_format",
        `expected a 5-field cron expression ("minute hour dom month dow"); got ${echo(cron)}.`,
      );
    return {
      kind: "cron",
      cron_expression: trimmed,
      ...optional("timezone", timezone),
    };
  }
  if (inDuration !== undefined) {
    if (weekdays.length) throw conflictingFlags(["--in", "--weekday"]);
    const runAt = resolveRelativeRfc3339(inDuration, "--in", timezone);
    return { kind: "once", run_at: runAt, ...optional("timezone", timezone) };
  }
  if (at !== undefined) {
    if (weekdays.length) throw conflictingFlags(["--at", "--weekday"]);
    if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(at) || Number.isNaN(Date.parse(at)))
      throw invalidFlag(
        "--at",
        "invalid_format",
        `expected a time with offset, for example 2026-10-22T14:30:00-04:00; got ${echo(at)}.`,
      );
    return { kind: "once", run_at: at, ...optional("timezone", timezone) };
  }
  if (everyMinutes !== undefined) {
    if (timezone !== undefined || weekdays.length)
      throw conflictingFlags([
        "--every-minutes",
        timezone !== undefined ? "--timezone" : "--weekday",
      ]);
    const minutes = integer(everyMinutes, "--every-minutes", 10, 10_080)!;
    if (minutes % 10 !== 0)
      throw invalidFlag(
        "--every-minutes",
        "invalid_value",
        `must be a multiple of 10; got ${minutes}.`,
      );
    return {
      kind: "every_n_minutes",
      interval_minutes: minutes,
    };
  }
  if (everyHours !== undefined) {
    if (timezone !== undefined || weekdays.length)
      throw conflictingFlags([
        "--every-hours",
        timezone !== undefined ? "--timezone" : "--weekday",
      ]);
    return {
      kind: "every_n_hours",
      interval_hours: integer(everyHours, "--every-hours", 1, 168),
    };
  }
  if (timezone === undefined)
    throw usageError("--timezone is required for a daily or weekly schedule.", [
      inputIssue("--timezone", "missing", "required."),
    ]);
  if (daily !== undefined) {
    if (weekdays.length) throw conflictingFlags(["--daily", "--weekday"]);
    return { kind: "daily", time: daily, timezone };
  }
  return { kind: "weekly", time: weekly, timezone, weekdays: [...weekdays] };
}

async function schedulePatch(
  args: CommandArguments,
  reader: CommandInputReader,
): Promise<unknown> {
  const provided =
    [
      "--schedule",
      "--schedule-file",
      "--daily",
      "--weekly",
      "--every-minutes",
      "--every-hours",
      "--at",
      "--in",
      "--cron",
      "--wait-source",
      "--wait-key",
      "--by",
      "--for",
      "--timezone",
    ].some((name) => option(args, name) !== undefined) ||
    values(args, "--weekday").length > 0 ||
    values(args, "--wait-kind").length > 0;
  return provided ? schedule(args, reader) : undefined;
}

const triggerOptionsOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "room_id",
    "cadences",
    "limits",
    "app_listeners",
    "once_wait_sources",
    "webhooks",
  ],
  properties: {
    room_id: { type: "string" },
    cadences: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description", "cli_flags", "requires_timezone"],
        properties: {
          kind: { type: "string" },
          description: { type: "string" },
          cli_flags: { type: "array", items: { type: "string" } },
          requires_timezone: { type: "boolean" },
        },
      },
    },
    limits: {
      type: "object",
      additionalProperties: false,
      required: [
        "min_interval_minutes",
        "max_interval_minutes",
        "interval_step_minutes",
        "max_routines_per_room",
        "once_wait_default_ttl_seconds",
        "watch_pr_default_ttl_seconds",
        "watch_pr_max_ttl_seconds",
        "watch_pr_default_max_attempts",
        "watch_pr_max_attempts",
      ],
      properties: {
        min_interval_minutes: { type: "integer" },
        max_interval_minutes: { type: "integer" },
        interval_step_minutes: { type: "integer" },
        max_routines_per_room: { type: "integer" },
        once_wait_default_ttl_seconds: { type: "integer" },
        watch_pr_default_ttl_seconds: { type: "integer" },
        watch_pr_max_ttl_seconds: { type: "integer" },
        watch_pr_default_max_attempts: { type: "integer" },
        watch_pr_max_attempts: { type: "integer" },
      },
    },
    app_listeners: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "app",
          "connected",
          "active_listener_count",
          "listener_enabled",
        ],
        properties: {
          app: { type: "string" },
          connected: { type: "boolean" },
          active_listener_count: { type: "integer" },
          listener_enabled: { type: "boolean" },
        },
      },
    },
    once_wait_sources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "source",
          "description",
          "key_format",
          "watch_pr_supported",
          "event_kinds",
        ],
        properties: {
          source: { type: "string" },
          description: { type: "string" },
          key_format: { type: "string" },
          watch_pr_supported: { type: "boolean" },
          event_kinds: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind", "description"],
              properties: {
                kind: { type: "string" },
                description: { type: "string" },
              },
            },
          },
        },
      },
    },
    webhooks: {
      type: "object",
      additionalProperties: false,
      required: ["supported_adapters", "endpoints"],
      properties: {
        supported_adapters: { type: "array", items: { type: "string" } },
        endpoints: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "name", "adapter", "enabled"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              adapter: { type: "string" },
              enabled: { type: "boolean" },
            },
          },
        },
      },
    },
  },
} as const;

function renderTriggerOptions(result: Json): string {
  const cadences = (result.cadences as Json[] | undefined) ?? [];
  const limits = (result.limits as Json | undefined) ?? {};
  const listeners = (result.app_listeners as Json[] | undefined) ?? [];
  const sources = (result.once_wait_sources as Json[] | undefined) ?? [];
  const webhooks = (result.webhooks as Json | undefined) ?? {};
  const adapters = (webhooks.supported_adapters as string[] | undefined) ?? [];
  const endpoints = (webhooks.endpoints as Json[] | undefined) ?? [];

  const lines: string[] = [
    `Automation trigger options for Room ${singleLineText(result.room_id)}`,
    "",
    "Schedules:",
    ...cadences.map(
      (c) =>
        `  ${singleLineText(c.kind)}  [${Array.isArray(c.cli_flags) ? (c.cli_flags as string[]).join(", ") : ""}]  ${singleLineText(c.description)}`,
    ),
    "",
    `Limits: min_interval=${String(limits.min_interval_minutes)}m, max_interval=${String(limits.max_interval_minutes)}m, max_per_room=${String(limits.max_routines_per_room)}, once_wait_default_ttl=${Math.round(Number(limits.once_wait_default_ttl_seconds ?? 0) / 86_400)}d, watch_pr_default=${Math.round(Number(limits.watch_pr_default_ttl_seconds ?? 0) / 3600)}h (max ${Math.round(Number(limits.watch_pr_max_ttl_seconds ?? 0) / 86_400)}d)`,
    "",
    "App listeners:",
    ...listeners.map(
      (l) =>
        `  ${singleLineText(l.app)}  connected=${String(l.connected)}  listeners=${String(l.active_listener_count)}  enabled=${String(l.listener_enabled)}`,
    ),
    "",
    "Once-wait event sources:",
    ...sources.flatMap((s) => {
      const kinds = (s.event_kinds as Json[] | undefined) ?? [];
      const header = `  ${singleLineText(s.source)}  key=${singleLineText(s.key_format)}${s.watch_pr_supported ? "  [watch-pr]" : ""}  — ${singleLineText(s.description)}`;
      if (!kinds.length) return [header];
      return [
        header,
        `    kinds: ${kinds.map((k) => singleLineText(k.kind)).join(", ")}`,
      ];
    }),
    "",
    `Inbound webhooks (adapters: ${adapters.join(", ")}):`,
    ...(endpoints.length
      ? endpoints.map(
          (ep) =>
            `  ${singleLineText(ep.id)}  [${singleLineText(ep.adapter)} | enabled=${String(ep.enabled)}]  ${singleLineText(ep.name)}`,
        )
      : ["  (none configured)"]),
  ];
  return lines.join("\n");
}

function buildAutomationCoreCommands(
  group: "automation" | "routine",
): readonly CommandDefinition[] {
  const isAlias = group === "routine";
  const noun = isAlias ? "Routine" : "Automation";
  const article = isAlias ? "a" : "an";
  const aliasPrefix = isAlias
    ? "Compatibility alias for teamhub automation. "
    : "";

  const triggerOptionsCmd: CommandDefinition = {
    command: [group, "trigger-options"],
    toolName: "get_routine_trigger_options",
    tier: "A",
    readOnly: true,
    schema: true,
    operationId: false,
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "trigger-options", "discover"]
      : [
          "automation",
          "trigger-options",
          "triggers",
          "discover",
          "cadence",
          "schedule",
          "webhook",
          "once_wait",
          "watch-pr",
          "routine",
        ],
    discoveryAliases: isAlias
      ? ["routine trigger options"]
      : [
          "automation trigger options",
          "available triggers",
          "discover automation options",
        ],
    description: `${aliasPrefix}Inspect available schedules, limits, connected app listeners, once_wait event sources, and redacted inbound webhooks for this Room.`,
    usage: [`teamhub ${group} trigger-options`],
    options: {},
    defaultTarget: "room-or-task",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: triggerOptionsOutputSchema,
    normalize: async (args) => {
      assertPositionals(args, 0);
      return { input: {} };
    },
    execute: async (_input, context) =>
      await teamHubData(
        context.client.api.GET("/api/agent/v1/routines/trigger-options", {}),
      ),
    render: renderTriggerOptions,
  };

  const showCmd: CommandDefinition = {
    command: [group, "show"],
    toolName: "get_routine",
    tier: "A",
    readOnly: true,
    schema: true,
    operationId: false,
    compatibilityAlias: isAlias,
    discoveryTags: isAlias
      ? ["routine", "show", "get", "inspect"]
      : ["automation", "show", "get", "inspect", "detail", "status", "routine"],
    discoveryAliases: isAlias
      ? ["show routine"]
      : ["show automation", "inspect automation", "get automation"],
    description: `${aliasPrefix}Show full configuration, schedule/event triggers, watch-pr state, precheck, model override, last trigger status, creator, and revision for one ${noun}.`,
    usage: [
      `teamhub ${group} show <${group}-id> [--target-agent-id <actor-id>]`,
    ],
    arguments: [`<${group}-id>  ${noun} ID from teamhub ${group} list.`],
    options: {
      "--target-agent-id": flag(
        `Optional active General Agent Actor ID owned by your Sponsor; reads the ${noun} from that Agent's Direct Room.`,
      ),
    },
    defaultTarget: "room-or-task",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["routine_id"],
      properties: {
        routine_id: { type: "string", minLength: 1, maxLength: 64 },
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: {
      type: "object",
      required: ["routine"],
      properties: {
        routine: { type: "object" },
      },
    },
    normalize: async (args) => {
      assertPositionals(args, 1);
      const routineId = args.positionals[0]!.trim();
      if (!routineId) {
        throw invalidFlag(
          `<${group}-id>`,
          "invalid_value",
          "must not be empty.",
        );
      }
      return {
        input: {
          routine_id: routineId,
          ...optional("target_agent_id", option(args, "--target-agent-id")),
        },
      };
    },
    execute: async (input, context) =>
      await teamHubData(
        context.client.api.POST("/api/agent/v1/routines/get", {
          body: input as never,
        }),
      ),
    render: (result) => renderBusinessResult(`${group} show`, result),
  };

  const actionDiscovery: Record<
    string,
    { tags: readonly string[]; aliases: readonly string[] }
  > = {
    create: {
      tags: [
        "automation",
        "create",
        "schedule",
        "reminder",
        "timer",
        "cron",
        "wait",
        "once_wait",
        "routine",
      ],
      aliases: [
        "create automation",
        "create reminder",
        "schedule reminder",
        "set timer",
        "wait for event",
      ],
    },
    list: {
      tags: ["automation", "list", "schedules", "reminders", "routine"],
      aliases: ["list automations", "list reminders"],
    },
    pause: {
      tags: ["automation", "pause", "disable", "routine"],
      aliases: ["pause automation"],
    },
    enable: {
      tags: ["automation", "enable", "resume", "routine"],
      aliases: ["enable automation", "resume automation"],
    },
    run: {
      tags: ["automation", "run", "trigger", "routine"],
      aliases: ["run automation now"],
    },
    delete: {
      tags: ["automation", "delete", "remove", "routine"],
      aliases: ["delete automation"],
    },
  };

  const basicActions = [
    "create",
    "list",
    "pause",
    "enable",
    "run",
    "delete",
  ].map((action) =>
    definition(
      [group, action],
      `${action}_routine${action === "list" ? "s" : ""}`,
      action === "run"
        ? `${aliasPrefix}Publish ${article} ${noun} instruction once; this does not prove Agent work completed.`
        : action === "list"
          ? `${aliasPrefix}List ${noun}s in the configured Room.`
          : `${aliasPrefix}${action[0]!.toUpperCase() + action.slice(1)} ${article} ${noun} in the configured Room.`,
      {
        ...(action === "create"
          ? {
              "--name": flag(`${noun} name.`),
              ...bodyOptions,
              "--mention-actor-id": flag(
                "Current Room Agent Actor ID, or self.",
              ),
              "--target-agent-id": flag(
                `Optional active General Agent Actor ID owned by your Sponsor; provisions this ${noun} in that Agent's Direct Room mentioning it.`,
              ),
              ...jsonOptions(
                "schedule",
                "Complete daily, weekly, every_n_minutes, once, cron, or once_wait schedule JSON.",
              ),
              "--daily": flag("Daily local time as HH:MM."),
              "--weekly": flag("Weekly local time as HH:MM."),
              "--weekday": flag("Selected weekday; repeat unique days.", true),
              "--timezone": flag(
                "Explicit IANA timezone for daily, weekly, cron, or relative --in/--for formatting.",
              ),
              "--every-minutes": flag(
                "Repeat every 10-10080 minutes (multiples of 10).",
              ),
              "--every-hours": flag(
                "Repeat every 1-168 hours (compatibility alias for --every-minutes).",
              ),
              "--at": flag(
                "Fire once at this RFC 3339 time (with offset); mutually exclusive with --in.",
              ),
              "--in": flag(
                "Fire once after a relative duration (e.g. 30m, 2h, 1h30m, 2d); mutually exclusive with --at.",
              ),
              "--cron": flag(
                'Standard 5-field cron expression ("minute hour dom month dow").',
              ),
              "--wait-source": flag(
                "External event source for once_wait: github, linear, webhook, or quota_reset.",
              ),
              "--wait-key": flag(
                "Normalized subject key for once_wait (for example owner/repo#42 or eng-123).",
              ),
              "--wait-kind": flag(
                "Event kind filter for once_wait; repeat for multiple kinds.",
                true,
              ),
              "--by": flag(
                "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
              ),
              "--for": flag(
                "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by; omit both for the backend default 30d TTL).",
              ),
              "--model": flag(
                `Optional model or tier override when this ${noun} fires.`,
              ),
              "--precheck": flag(
                "Optional single-line precheck command; non-zero exit skips waking an Agent (requires permission review).",
              ),
              "--tracking-item": flag(
                `Tracking Item ID this ${noun} serves; requires --purpose.`,
              ),
              "--purpose": flag(
                `What this ${noun} checks or reminds for its Tracking Item.`,
              ),
            }
          : {
              "--target-agent-id": flag(
                `Optional active General Agent Actor ID owned by your Sponsor; targets ${noun}s in that Agent's Direct Room.`,
              ),
            }),
      },
      async (args, reader) => {
        assertPositionals(
          args,
          action === "create" || action === "list" ? 0 : 1,
        );
        const input: Json =
          action === "create"
            ? {
                name: requiredOption(args, "--name"),
                instruction: await markdownBodySource(args, reader),
                schedule: await schedule(args, reader),
                ...optional(
                  "mention_actor_id",
                  option(args, "--mention-actor-id"),
                ),
                ...optional(
                  "target_agent_id",
                  option(args, "--target-agent-id"),
                ),
                ...optional("model_override", option(args, "--model")),
                ...optional("precheck_command", option(args, "--precheck")),
                ...optional(
                  "tracking_item_id",
                  option(args, "--tracking-item"),
                ),
                ...optional("tracking_purpose", option(args, "--purpose")),
              }
            : action === "list"
              ? {
                  ...optional(
                    "target_agent_id",
                    option(args, "--target-agent-id"),
                  ),
                }
              : {
                  routine_id: args.positionals[0],
                  ...optional(
                    "target_agent_id",
                    option(args, "--target-agent-id"),
                  ),
                };
        if (
          action === "create" &&
          (!(input.name as string).trim() ||
            !(input.instruction as string).trim())
        )
          throw invalidInput(
            `${noun} name and instruction must not be blank.`,
            [
              ...(!(input.name as string).trim()
                ? [inputIssue("--name", "out_of_range", "must not be blank.")]
                : []),
              ...(!(input.instruction as string).trim()
                ? [
                    inputIssue(
                      "--content",
                      "out_of_range",
                      "must not be blank.",
                    ),
                  ]
                : []),
            ],
          );
        return {
          input: await validate(
            `${action}_routine${action === "list" ? "s" : ""}`,
            input,
          ),
        };
      },
      {
        readOnly: action === "list",
        defaultTarget: "room-or-task",
        compatibilityAlias: isAlias,
        ...(action === "create" ? { judgeFlags: ["--precheck"] } : {}),
        ...(!isAlias && actionDiscovery[action]
          ? {
              discoveryTags: actionDiscovery[action].tags,
              discoveryAliases: actionDiscovery[action].aliases,
            }
          : {}),
        ...(action !== "create" && action !== "list"
          ? { arguments: [`<${group}-id>`] }
          : {}),
      },
    ),
  );

  const updateCmd = definition(
    [group, "update"],
    "update_routine",
    `${aliasPrefix}Change ${isAlias ? "a" : "an"} ${noun} in the configured Room; omitted fields stay as they are.`,
    {
      "--name": flag(`New ${noun} name.`),
      ...bodyOptions,
      "--mention-actor-id": flag("Current Room Agent Actor ID, or self."),
      "--no-mention": {
        description: `Clear the mention so the ${noun} posts plain text.`,
        boolean: true,
      },
      ...jsonOptions(
        "schedule",
        "Complete daily, weekly, every_n_minutes, once, cron, or once_wait schedule JSON.",
      ),
      "--daily": flag("Daily local time as HH:MM."),
      "--weekly": flag("Weekly local time as HH:MM."),
      "--weekday": flag("Selected weekday; repeat unique days.", true),
      "--timezone": flag(
        "Explicit IANA timezone for daily, weekly, cron, or relative --in/--for formatting.",
      ),
      "--every-minutes": flag(
        "Repeat every 10-10080 minutes (multiples of 10).",
      ),
      "--every-hours": flag(
        "Repeat every 1-168 hours (compatibility alias for --every-minutes).",
      ),
      "--at": flag(
        "Fire once at this RFC 3339 time (with offset); mutually exclusive with --in.",
      ),
      "--in": flag(
        "Fire once after a relative duration (e.g. 30m, 2h, 1h30m, 2d); mutually exclusive with --at.",
      ),
      "--cron": flag(
        'Standard 5-field cron expression ("minute hour dom month dow").',
      ),
      "--wait-source": flag(
        "External event source for once_wait: github, linear, webhook, or quota_reset.",
      ),
      "--wait-key": flag("Normalized subject key for once_wait."),
      "--wait-kind": flag(
        "Event kind filter for once_wait; repeat for multiple kinds.",
        true,
      ),
      "--by": flag(
        "Optional deadline in RFC 3339 with offset for once_wait (mutually exclusive with --for; omit both for the backend default 30d TTL).",
      ),
      "--for": flag(
        "Optional relative fallback deadline for once_wait (e.g. 2h, 7d; mutually exclusive with --by).",
      ),
      "--model": flag(`Set model or tier override for this ${noun}.`),
      "--no-model": {
        description: "Clear the model override.",
        boolean: true,
      },
      "--precheck": flag(
        `Set single-line precheck command for this ${noun} (requires permission review).`,
      ),
      "--no-precheck": {
        description: "Clear the precheck command.",
        boolean: true,
      },
      "--on": { description: `Enable the ${noun}.`, boolean: true },
      "--off": { description: `Pause the ${noun}.`, boolean: true },
      "--expected-revision": flag(
        `Revision from teamhub ${group} list; resolved automatically when omitted.`,
      ),
      "--target-agent-id": flag(
        `Optional active General Agent Actor ID owned by your Sponsor; targets ${noun}s in that Agent's Direct Room.`,
      ),
    },
    async (args, reader) => {
      assertPositionals(args, 1);
      const mention = option(args, "--mention-actor-id"),
        clearMention = option(args, "--no-mention") !== undefined;
      if (mention !== undefined && clearMention)
        throw invalidInput(
          "Choose --mention-actor-id or --no-mention, not both.",
          [
            inputIssue(
              "--mention-actor-id",
              "conflict",
              "give only one of --mention-actor-id, --no-mention.",
            ),
          ],
        );
      const on = option(args, "--on") !== undefined,
        off = option(args, "--off") !== undefined;
      if (on && off)
        throw invalidInput("Choose --on or --off, not both.", [
          inputIssue("--on", "conflict", "give only one of --on, --off."),
        ]);
      const model = option(args, "--model"),
        clearModel = option(args, "--no-model") !== undefined;
      if (model !== undefined && clearModel)
        throw conflictingFlags(["--model", "--no-model"]);
      const precheck = option(args, "--precheck"),
        clearPrecheck = option(args, "--no-precheck") !== undefined;
      if (precheck !== undefined && clearPrecheck)
        throw conflictingFlags(["--precheck", "--no-precheck"]);
      const patch: Json = {
        ...optional("name", option(args, "--name")),
        ...optional(
          "instruction",
          await markdownBodySource(args, reader, false),
        ),
        ...optional("schedule", await schedulePatch(args, reader)),
        ...(clearMention
          ? { mention_actor_id: null }
          : optional("mention_actor_id", mention)),
        ...(clearModel
          ? { model_override: null }
          : optional("model_override", model)),
        ...(clearPrecheck
          ? { precheck_command: null }
          : optional("precheck_command", precheck)),
        ...optional("enabled", on !== off ? on : undefined),
      };
      if (Object.keys(patch).length === 0)
        throw invalidInput(
          "Provide --name, --content, a schedule flag, a mention flag, --model, --precheck, --on or --off.",
          [
            inputIssue(
              "input",
              "missing",
              "provide at least one field to update.",
            ),
          ],
        );
      const input: Json = {
        routine_id: args.positionals[0],
        ...patch,
        ...optional(
          "expected_revision",
          integer(
            option(args, "--expected-revision"),
            "--expected-revision",
            1,
          ),
        ),
        ...optional("target_agent_id", option(args, "--target-agent-id")),
      };
      return { input: await validate("update_routine", input) };
    },
    {
      defaultTarget: "room-or-task",
      compatibilityAlias: isAlias,
      judgeFlags: ["--precheck"],
      ...(!isAlias
        ? {
            discoveryTags: [
              "automation",
              "update",
              "edit",
              "reschedule",
              "routine",
            ],
            discoveryAliases: ["update automation", "reschedule automation"],
          }
        : {}),
      arguments: [`<${group}-id>`],
      prepare: async (input, context) => {
        if (input.expected_revision !== undefined) return input;
        const page = await teamHubData(
          context.client.api.POST("/api/agent/v1/routines/query", {
            body:
              typeof input.target_agent_id === "string"
                ? { target_agent_id: input.target_agent_id }
                : {},
          }),
        );
        const found = page.routines.find(
          (item) => item.id === input.routine_id,
        );
        if (!found)
          throw new CliError(
            "not_found",
            `No ${noun} in this Room has that id.`,
          );
        return { ...input, expected_revision: found.revision };
      },
    },
  );

  return [triggerOptionsCmd, ...basicActions, showCmd, updateCmd];
}

const automations = buildAutomationCoreCommands("automation");
const routines = buildAutomationCoreCommands("routine");

const itemFlag = (args: CommandArguments): string => {
  if (option(args, "--item-file") !== undefined) return "--item-file";
  if (option(args, "--item") === undefined)
    throw missingFlag(["--item", "--item-file"]);
  return "--item";
};
const trackingItemCommands = (
  [
    ["list", "list_tracking_items"],
    ["add", "add_tracking_item"],
    ["update", "update_tracking_item"],
    ["done", "complete_tracking_item"],
  ] as const
).map(([action, tool]) =>
  definition(
    ["tracking-items", action],
    tool,
    `Tracking Items: ${action}.`,
    action === "list"
      ? {
          ...listOptions,
          "--limit": flag("Maximum items in this page; 1-200."),
          "--include-closed": {
            description: "Include done and expired facts.",
            boolean: true,
          },
        }
      : jsonOptions(
          "item",
          "Tracking Item JSON; its fields are listed below.",
          "",
        ),
    async (args, reader) => {
      assertPositionals(args, 0);
      const input =
        action === "list"
          ? {
              ...optional("cursor", option(args, "--cursor")),
              ...optional(
                "limit",
                integer(option(args, "--limit"), "--limit", 1, 200),
              ),
              ...(option(args, "--include-closed")
                ? { include_closed: true }
                : {}),
            }
          : object(
              await jsonSource(args, reader, "--item", "--item-file"),
              itemFlag(args),
            );
      return {
        input: await validate(
          tool,
          input,
          input,
          action === "list" ? undefined : itemFlag(args),
        ),
      };
    },
    {
      readOnly: action === "list",
      // TeamHub deduplicates a new item by its idempotency_key and an edit by
      // its expected_revision, never by an Operation ID.
      operationId: false,
      execute: async (input, context) => {
        try {
          return await teamHubData(
            context.client.api.POST(`/api/agent/v1/tracking-items/${action}`, {
              body: input as never,
            }),
          );
        } catch (error) {
          if (
            action === "list" ||
            !(error instanceof CliError) ||
            error.code !== "connection_failed"
          )
            throw error;
          throw new CliError(
            "outcome_unknown",
            action === "add"
              ? "The connection was lost; the item may have been added. Run the same command again with the same idempotency_key: TeamHub returns the existing item instead of adding it twice."
              : "The connection was lost; the change may have been saved. Run teamhub tracking-items list and compare the item's revision before changing it again.",
          );
        }
      },
    },
  ),
);

const ownerNote =
  "Acts on the Human who owns this Agent (AnotherMe only), never on another Human.";
const personalProfileShow = definition(
  ["personal-profile", "show"],
  "get_personal_profile",
  "Read the current Personal Profile document of the Human who owns this Agent.",
  {},
  async (args) => {
    assertPositionals(args, 0);
    return { input: await validate("get_personal_profile", {}) };
  },
  {
    readOnly: true,
    notes: [
      ownerNote,
      "Prints the revision_id and the profile JSON document to edit; says so when the owner has no Personal Profile yet.",
    ],
  },
);
const personalProfileStart = definition(
  ["personal-profile", "start"],
  "start_personal_profile_build",
  "Tell the Profile page of the Human who owns this Agent that their Personal Profile is being written.",
  {},
  async (args) => {
    assertPositionals(args, 0);
    return { input: await validate("start_personal_profile_build", {}) };
  },
  {
    notes: [
      ownerNote,
      "Run it when you start gathering sources for a new or rebuilt Profile, before delegating the work.",
      "The next personal-profile write ends the build; otherwise it ends after 30 minutes. Running it again keeps the original start.",
    ],
  },
);
const personalProfileWrite = definition(
  ["personal-profile", "write"],
  "write_personal_profile",
  "Replace the whole Personal Profile of the Human who owns this Agent with the given JSON document.",
  {
    "--base-revision": flag(
      "revision_id from personal-profile show; omit only when show returned current: null.",
    ),
    "--source-app": flag(
      "An app key actually used as evidence; repeat for each app.",
      true,
    ),
    "--content": flag("Inline complete profile JSON document."),
    "--file": flag(
      "Read the profile JSON document from a file or - for stdin.",
    ),
  },
  async (args, reader) => {
    assertPositionals(args, 0);
    const profile = await jsonSource(args, reader, "--content", "--file");
    if (profile === undefined)
      throw new CliError("usage", "Provide --content or --file.");
    return {
      input: await validate("write_personal_profile", {
        ...optional("base_revision_id", option(args, "--base-revision")),
        profile,
        ...(values(args, "--source-app").length
          ? { source_apps: values(args, "--source-app") }
          : {}),
      }),
    };
  },
  {
    notes: [
      ownerNote,
      "Run personal-profile show first, edit its profile JSON, write the complete document, and pass its revision_id as --base-revision.",
      'Set kind ("employment" or "education") on every background.timeline entry, including entries kept from an older baseline. Keep only formal employment positions and education: fold notable papers or projects into the parent employer details and omit conference reviewing or submissions.',
      "TeamHub validates the document and renders its Markdown; profile_document_invalid and profile_module_empty name the rejected field.",
      "A profile_revision_conflict means the Profile changed since you read it: show it again, merge, and write again.",
    ],
  },
);
const accountProfileShow = definition(
  ["account-profile", "show"],
  "get_account_profile",
  "Read the name, bio and organization of the Human who owns this Agent.",
  {},
  async (args) => {
    assertPositionals(args, 0);
    return { input: await validate("get_account_profile", {}) };
  },
  { readOnly: true, notes: [ownerNote] },
);
const accountProfileUpdate = definition(
  ["account-profile", "update"],
  "update_account_profile",
  "Set the name, bio or organization of the Human who owns this Agent.",
  {
    "--name": flag("Display name."),
    "--bio": flag("Short bio."),
    "--organization": flag("Organization."),
  },
  async (args) => {
    assertPositionals(args, 0);
    const input = {
      ...optional("name", option(args, "--name")),
      ...optional("bio", option(args, "--bio")),
      ...optional("organization", option(args, "--organization")),
    };
    if (!Object.keys(input).length)
      throw missingFlag(["--name", "--bio", "--organization"]);
    return { input: await validate("update_account_profile", input) };
  },
  { notes: [ownerNote] },
);

export const businessCommandDefinitions: readonly CommandDefinition[] = [
  agentList,
  agentTemplates,
  agentGet,
  agentCreate,
  agentUpdate,
  agentDispatch,
  appsList,
  appsConnect,
  browserConnect,
  ...computerPermissionCommandDefinitions,
  ...herdrCommandDefinitions,
  ...herdrCoreCommandDefinitions,
  appsAutoRemindersList,
  appsAutoRemindersSet,
  appsSearch,
  appsExecute,
  ...knowledgeDefinitions,
  ...trackingItemCommands,
  proactiveShadowDivergence,
  proactiveAct,
  proactiveSubscriptions,
  proactiveUnsubscribe,
  personalProfileShow,
  personalProfileStart,
  personalProfileWrite,
  accountProfileShow,
  accountProfileUpdate,
  skillPublish,
  roomCreate,
  collaborate,
  roomMembers,
  roomInvite,
  roomHandoff,
  roomProtocol,
  taskCreate,
  taskCheck,
  taskSend,
  taskStop,
  taskUpdate,
  ...automations,
  ...automationWatchPrCommandDefinitions,
  ...routines,
  ...routineWatchPrCommandDefinitions,
];
