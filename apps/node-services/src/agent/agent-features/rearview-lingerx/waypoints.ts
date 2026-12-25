/**
 * Closed waypoint vocabulary and fail-closed tool-to-waypoint mapper for
 * LingerX Rearview (zero-privacy local execution trail ledger).
 *
 * Adapted from Alma (yetone/alma, MIT License) closed-vocabulary waypoint
 * classification and prototype-key defenses.
 */

export const LINGER_ROOT_WAYPOINTS = ["turn", "agent", "support"] as const;

export const LINGER_BOUNDARY_WAYPOINTS = [
  "provider",
  "reference",
  "airlock",
] as const;

export const LINGER_BUILTIN_TOOL_WAYPOINTS = [
  "bash",
  "read",
  "edit",
  "write",
  "glob",
  "grep",
  "task",
  "skill",
  "websearch",
  "webfetch",
  "browser",
  "computer_use",
  "local_vault",
  "wiki",
  "memory",
  "send_file",
  "image",
  "todo",
  "mail",
] as const;

export const LINGER_FOLDED_WAYPOINTS = ["mcp", "plugin_tool", "tool"] as const;

export const LINGER_WAYPOINTS = [
  ...LINGER_ROOT_WAYPOINTS,
  ...LINGER_BOUNDARY_WAYPOINTS,
  ...LINGER_BUILTIN_TOOL_WAYPOINTS,
  ...LINGER_FOLDED_WAYPOINTS,
] as const;

export type RearviewRootWaypoint = (typeof LINGER_ROOT_WAYPOINTS)[number];
export type LingerWaypoint = (typeof LINGER_WAYPOINTS)[number];

/**
 * Honest receipt marks with strict monotonic downgrade severity:
 *   ✓ (0) < ? (1) < ! (2)
 */
export type RearviewMark = "\u2713" | "?" | "!";

export const MARK_OK: RearviewMark = "\u2713";
export const MARK_UNKNOWN: RearviewMark = "?";
export const MARK_ERROR: RearviewMark = "!";

export const MARK_RANK: Readonly<Record<RearviewMark, number>> = Object.freeze({
  "\u2713": 0,
  "?": 1,
  "!": 2,
});

export const ROOT_WAYPOINT_SET: ReadonlySet<string> = new Set<string>(
  LINGER_ROOT_WAYPOINTS,
);

export const WAYPOINT_SET: ReadonlySet<string> = new Set<string>(
  LINGER_WAYPOINTS,
);

/**
 * JavaScript Object.prototype and dangerous keys that must never match any
 * lookup table or enter the ledger.
 */
const OBJECT_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
]);

const TOOL_ALIAS_MAP: Record<string, LingerWaypoint> = Object.assign(
  Object.create(null) as Record<string, LingerWaypoint>,
  {
    // Shell / terminal execution
    bash: "bash",
    shell: "bash",
    exec: "bash",
    exec_command: "bash",
    run_command: "bash",
    run_shell: "bash",
    run_script: "bash",
    terminal: "bash",
    herdr: "bash",
    hc: "bash",

    // File reading
    read: "read",
    read_file: "read",
    view_file: "read",
    cat: "read",
    get_file: "read",
    open_file: "read",
    read_document: "read",

    // File editing
    edit: "edit",
    edit_file: "edit",
    patch: "edit",
    apply_patch: "edit",
    replace_in_file: "edit",
    str_replace: "edit",
    str_replace_editor: "edit",
    update_file: "edit",
    multi_edit: "edit",

    // File writing
    write: "write",
    write_file: "write",
    create_file: "write",
    save_file: "write",
    write_to_file: "write",

    // Directory / pattern listing
    glob: "glob",
    find_files: "glob",
    find_by_name: "glob",
    list_files: "glob",
    list_dir: "glob",
    ls: "glob",

    // Content search
    grep: "grep",
    grep_search: "grep",
    ripgrep: "grep",
    rg: "grep",
    search_files: "grep",
    search_code: "grep",

    // Delegation / sub-tasks
    task: "task",
    subagent: "task",
    invoke_subagent: "task",
    delegate: "task",
    spawn_agent: "task",
    agent_task: "task",
    work_item: "task",
    create_task: "task",

    // Skills
    skill: "skill",
    use_skill: "skill",
    run_skill: "skill",
    load_skill: "skill",

    // Web search
    websearch: "websearch",
    web_search: "websearch",
    search_web: "websearch",
    internet_search: "websearch",
    rustxng_search: "websearch",

    // Web fetch
    webfetch: "webfetch",
    web_fetch: "webfetch",
    fetch_url: "webfetch",
    fetch_webpage: "webfetch",
    read_url: "webfetch",

    // Browser automation
    browser: "browser",
    browser_use: "browser",
    playwright: "browser",
    open_browser: "browser",
    navigate_browser: "browser",
    chrome_extension: "browser",

    // Desktop computer use
    computer_use: "computer_use",
    cua: "computer_use",
    ui_exec: "computer_use",
    desktop_control: "computer_use",
    screen_capture: "computer_use",
    gui_action: "computer_use",

    // Local vault
    local_vault: "local_vault",
    vault: "local_vault",
    vault_search: "local_vault",
    vault_read: "local_vault",

    // Wiki
    wiki: "wiki",
    personal_wiki: "wiki",
    llm_wiki: "wiki",
    wiki_read: "wiki",
    wiki_write: "wiki",
    wiki_search: "wiki",

    // Memory
    memory: "memory",
    agent_memory: "memory",
    user_memory: "memory",
    memory_search: "memory",
    memory_read: "memory",
    memory_write: "memory",
    flashback: "memory",
    recall: "memory",

    // File delivery
    send_file: "send_file",
    upload_file: "send_file",
    attach_file: "send_file",
    share_file: "send_file",

    // Image tools
    image: "image",
    generate_image: "image",
    edit_image: "image",
    view_image: "image",
    analyze_image: "image",
    ocr_image: "image",

    // Todo / checklist
    todo: "todo",
    todo_read: "todo",
    todo_write: "todo",
    checklist: "todo",
    update_todos: "todo",

    // Mail
    mail: "mail",
    email: "mail",
    send_mail: "mail",
    read_mail: "mail",
    gmail: "mail",
    outlook_mail: "mail",

    // Boundaries
    airlock: "airlock",
    privacy_airlock: "airlock",
    privacy_router: "airlock",
    reference: "reference",
    provider: "provider",
  },
);

const PREFIX_FAMILY_RULES: readonly (readonly [string, LingerWaypoint])[] = [
  ["browser_", "browser"],
  ["browser.", "browser"],
  ["cua_", "computer_use"],
  ["computer_use_", "computer_use"],
  ["local_vault_", "local_vault"],
  ["vault_", "local_vault"],
  ["wiki_", "wiki"],
  ["memory_", "memory"],
  ["image_", "image"],
  ["todo_", "todo"],
  ["mail_", "mail"],
  ["email_", "mail"],
  ["websearch_", "websearch"],
  ["webfetch_", "webfetch"],
];

export function isValidWaypoint(name: unknown): name is LingerWaypoint {
  if (typeof name !== "string" || name.length === 0) return false;
  if (OBJECT_PROTO_KEYS.has(name.toLowerCase())) return false;
  return WAYPOINT_SET.has(name);
}

export function isRootWaypoint(name: unknown): name is RearviewRootWaypoint {
  return typeof name === "string" && ROOT_WAYPOINT_SET.has(name);
}

export function isValidMark(value: unknown): value is RearviewMark {
  return value === MARK_OK || value === MARK_UNKNOWN || value === MARK_ERROR;
}

/**
 * Collapses any arbitrary runtime tool name onto the closed LingerX Rearview
 * vocabulary. Private MCP server names, custom plugin names, file paths, and
 * prototype keys are never preserved.
 */
export function toolToWaypoint(toolName: unknown): LingerWaypoint {
  if (typeof toolName !== "string") return "tool";
  const trimmed = toolName.trim();
  if (trimmed.length === 0) return "tool";

  const lowered = trimmed.toLowerCase();
  if (OBJECT_PROTO_KEYS.has(lowered)) return "tool";

  // Collapse all MCP variants before any alias/prefix matching so private
  // server/tool names (e.g. mcp__corp_secret__read) never leak or masquerade.
  if (
    lowered.startsWith("mcp__") ||
    lowered.endsWith("__mcp") ||
    lowered.startsWith("mcp_") ||
    lowered.includes("__mcp__") ||
    lowered.startsWith("mcp:")
  ) {
    return "mcp";
  }

  // Collapse plugin tools before alias matching.
  if (
    lowered.startsWith("plugin__") ||
    lowered.startsWith("plugin_") ||
    lowered.startsWith("plugin:") ||
    lowered.includes(":plugin:")
  ) {
    return "plugin_tool";
  }

  // Strip benign namespace prefix like "functions." or "tools." if present,
  // while refusing path separators or arbitrary nested namespaces.
  const normalized = lowered.replace(/^(?:functions|tools)\./, "");
  if (OBJECT_PROTO_KEYS.has(normalized)) return "tool";

  const mapped = TOOL_ALIAS_MAP[normalized];
  if (mapped !== undefined) return mapped;

  // Normalize dashes to underscores for kebab-case tool names (e.g. web-search).
  const underscored = normalized.replaceAll("-", "_");
  if (OBJECT_PROTO_KEYS.has(underscored)) return "tool";

  const mappedUnderscored = TOOL_ALIAS_MAP[underscored];
  if (mappedUnderscored !== undefined) return mappedUnderscored;

  for (const [prefix, family] of PREFIX_FAMILY_RULES) {
    if (underscored.startsWith(prefix)) return family;
  }

  // Allow direct non-root built-in waypoint names only.
  if (WAYPOINT_SET.has(underscored) && !ROOT_WAYPOINT_SET.has(underscored)) {
    return underscored as LingerWaypoint;
  }

  return "tool";
}
