import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import {
  ContextRuntimeFileError,
  readExactHostFile,
} from "./files/host-file-reader.js";
import { assertPublicPath } from "./files/protected-output.js";
import { isExcludedPublicationEntry } from "./files/publication-filter.js";
import { readBounded, teamHubData } from "./http-client.js";
import { invalidFlag, usageError } from "./input-issues.js";

type Json = Record<string, unknown>;
type CliExportBody = components["schemas"]["AgentPackageCliExportRequest"];
type CliImportBody = components["schemas"]["AgentPackageCliImportRequest"];
type ConflictPolicy = components["schemas"]["AgentPackageConflictPolicy"];
type WorkspaceMergePolicy =
  components["schemas"]["AgentPackageWorkspaceMergePolicy"];

const MAX_PACKAGE_ARCHIVE_BYTES = 48 * 1024 * 1024;
const MAX_PASSPHRASE_FILE_BYTES = 4096;
const DARWIN_SYSTEM_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
const VALID_CONFLICT_POLICIES = new Set<string>([
  "rename",
  "skip",
  "overwrite",
  "merge_into_another_me",
]);
const VALID_WORKSPACE_MERGE_POLICIES = new Set<string>([
  "keep_existing",
  "merge",
  "replace",
]);

const hasFlag = (
  args: { readonly options: Record<string, readonly string[] | undefined> },
  name: string,
) => args.options[name] !== undefined;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseFilenameFromContentDisposition(header: string | null): string {
  if (!header) return "agent.linger-agent.zip";
  const match = /filename="([^"]+)"/u.exec(header);
  return match?.[1] ? path.basename(match[1]) : "agent.linger-agent.zip";
}

function resolvePath(cwd: string, flag: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(flag, "missing", "must be a non-empty file path.");
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

function isWithinBase(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

async function assertNoSymlinkAncestors(
  resolvedPath: string,
  errorMessage: string,
): Promise<void> {
  const root = path.parse(resolvedPath).root;
  const rel = path.relative(root, resolvedPath);
  if (!rel || rel === ".") return;
  let cursor = root;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === ".") continue;
    cursor = path.join(cursor, segment);
    if (process.platform === "darwin" && DARWIN_SYSTEM_SYMLINKS.has(cursor)) {
      continue;
    }
    const entry = await lstat(cursor).catch(() => undefined);
    if (!entry || entry.isSymbolicLink()) {
      throw new CliError("invalid_input", errorMessage);
    }
  }
}

async function readRegularLocalBytes(
  filePath: string,
  cwd: string,
  maxBytes: number,
  messages: {
    readonly unreadable: string;
    readonly nonRegular: string;
    readonly tooLarge: string;
  },
): Promise<Buffer> {
  if (filePath.split(/[\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to read protected path: ${filePath}.`,
    );
  }
  const resolved = path.resolve(cwd, filePath);
  if (resolved.split(/[\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to read protected path: ${filePath}.`,
    );
  }
  let info;
  try {
    info = await lstat(resolved);
  } catch {
    throw new CliError("invalid_input", messages.unreadable);
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
    throw new CliError("invalid_input", messages.nonRegular);
  }
  if (info.size > maxBytes) {
    throw new CliError("invalid_input", messages.tooLarge);
  }
  const resolvedCwd = path.resolve(cwd);
  const resolvedTmp = path.resolve(os.tmpdir());
  let sourceRoot: string;
  let relativePosix: string;
  if (isWithinBase(resolvedCwd, resolved)) {
    sourceRoot = await realpath(resolvedCwd).catch(() => {
      throw new CliError("invalid_input", messages.unreadable);
    });
    relativePosix = path
      .relative(resolvedCwd, resolved)
      .split(path.sep)
      .join("/");
  } else if (isWithinBase(resolvedTmp, resolved)) {
    sourceRoot = await realpath(resolvedTmp).catch(() => {
      throw new CliError("invalid_input", messages.unreadable);
    });
    relativePosix = path
      .relative(resolvedTmp, resolved)
      .split(path.sep)
      .join("/");
  } else {
    await assertNoSymlinkAncestors(resolved, messages.nonRegular);
    sourceRoot = await realpath(path.dirname(resolved)).catch(() => {
      throw new CliError("invalid_input", messages.unreadable);
    });
    relativePosix = path.basename(resolved);
  }
  if (
    !relativePosix ||
    relativePosix === "." ||
    path
      .join(sourceRoot, relativePosix)
      .split(/[\\/]/u)
      .some(isExcludedPublicationEntry)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to read protected path: ${filePath}.`,
    );
  }
  try {
    const snapshot = await readExactHostFile(
      sourceRoot,
      relativePosix,
      maxBytes,
      new AbortController().signal,
    );
    if (snapshot.sizeBytes <= 0) {
      throw new CliError("invalid_input", messages.nonRegular);
    }
    return Buffer.from(snapshot.content);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (
      error instanceof ContextRuntimeFileError &&
      error.code === "too_large"
    ) {
      throw new CliError("invalid_input", messages.tooLarge);
    }
    throw new CliError("invalid_input", messages.nonRegular);
  }
}

async function readPassphraseFile(
  cwd: string,
  rawPath: string,
): Promise<string> {
  const filePath = resolvePath(cwd, "--passphrase-file", rawPath);
  const bytes = await readRegularLocalBytes(
    filePath,
    cwd,
    MAX_PASSPHRASE_FILE_BYTES,
    {
      unreadable: `Passphrase file could not be read: ${filePath}.`,
      nonRegular: `Passphrase file must be a non-empty regular file: ${filePath}.`,
      tooLarge: `Passphrase file exceeds the ${MAX_PASSPHRASE_FILE_BYTES}-byte limit: ${filePath}.`,
    },
  );
  const raw = bytes.toString("utf8");
  const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    throw new CliError(
      "invalid_input",
      "Passphrase file must contain a non-empty passphrase on the first line.",
    );
  }
  if (firstLine.length > 256) {
    throw new CliError(
      "invalid_input",
      "Passphrase must be at most 256 characters.",
    );
  }
  return firstLine;
}

function renderExportResult(result: Json): string {
  const output = line(result.output);
  const size = line(result.size_bytes ?? 0);
  const sha = line(result.sha256);
  const rows = [
    `Exported Agent package: ${output}`,
    `Size: ${size} bytes  SHA-256: ${sha}`,
  ];
  if (result.encrypted === true) {
    rows.push("Protection: encrypted (Argon2id + AES-256-GCM)");
  }
  const redactionsCount =
    typeof result.redactions_count === "number" ? result.redactions_count : 0;
  if (redactionsCount > 0) {
    rows.push(`Auto-redacted secrets: ${redactionsCount} location(s)`);
  }
  return rows.join("\n");
}

function renderImportResult(result: Json): string {
  const dryRun = result.dry_run === true;
  const manifest = (result.manifest ?? {}) as Json;
  const plan = (result.plan ?? {}) as Json;
  const comes = Array.isArray(plan.comes) ? (plan.comes as Json[]) : [];
  const stripped = Array.isArray(plan.stripped)
    ? (plan.stripped as Json[])
    : [];
  const warnings = Array.isArray(plan.warnings)
    ? (plan.warnings as unknown[])
    : [];
  const connectors = Array.isArray(plan.required_connectors)
    ? (plan.required_connectors as unknown[])
    : [];
  const imported = (result.imported_agent ?? null) as Json | null;
  const agents = Array.isArray(result.agents) ? (result.agents as Json[]) : [];
  const checklist = Array.isArray(result.post_import_checklist)
    ? (result.post_import_checklist as Json[])
    : [];
  const workspaceImport = (result.workspace_import ?? null) as Json | null;
  const workspacePreview = (result.workspace_preview ?? null) as Json | null;

  const rows: string[] = [];
  const schemaVersion = line(
    result.schema_version || manifest.schema_version || "1.0",
  );
  if (result.package_kind === "linger-agent-bundle") {
    rows.push(
      `${dryRun ? "Dry-run bundle preview" : "Imported migration bundle"}: ${agents.length} Agent(s) (schema ${schemaVersion}${result.encrypted === true ? ", encrypted" : ""})`,
    );
    for (const ag of agents) {
      const agManifest = (ag.manifest ?? {}) as Json;
      const agImported = (ag.imported_agent ?? null) as Json | null;
      const res = (ag.runtime_resolution ?? {}) as Json;
      const rtSummary =
        res.status === "resolved"
          ? `${line(res.runtime_type)}/${line(res.model)} (${line(res.match_kind)})`
          : `needs_setup (${line(res.reason || "select computer/runtime")})`;
      if (dryRun) {
        rows.push(
          `  - ${line(agManifest.name)} [${line(ag.agent_type)}] policy=${line(ag.effective_conflict_policy)} runtime=${rtSummary}`,
        );
      } else if (agImported) {
        rows.push(
          `  - ${line(agImported.name)} (${line(agImported.actor_id)}) action=${line(agImported.action || "created")} room=${line(agImported.direct_room_id || "none")}`,
        );
      }
    }
  } else if (dryRun) {
    rows.push(
      `Dry-run preview: ${line(manifest.name)} (schema ${schemaVersion})`,
    );
  } else if (imported) {
    const label =
      imported.agent_type === "anotherme" ? "Another Me" : "General Agent";
    rows.push(
      `Imported ${label}: ${line(imported.name)} (${line(imported.actor_id)})`,
    );
    rows.push(
      `Assets: memory=${imported.memory_imported ? "yes" : "no"}, skills=${line(imported.skills_imported ?? 0)}, schedules=${line(imported.schedules_imported ?? 0)} (disabled), mcp_servers=${line(imported.mcp_servers_imported ?? 0)}`,
    );
  } else {
    rows.push(`Package validated: ${line(manifest.name)}`);
  }

  if (workspacePreview && dryRun) {
    const mods: string[] = [];
    if (workspacePreview.has_personal_profile) mods.push("personal_profile");
    if (workspacePreview.has_user_memory) mods.push("user_memory");
    if (workspacePreview.has_my_rules)
      mods.push(`my_rules(${line(workspacePreview.my_rules_count ?? 0)})`);
    if (workspacePreview.has_account_profile) mods.push("account_profile");
    if (workspacePreview.has_voice_settings) mods.push("voice_settings");
    if (
      typeof workspacePreview.system_model_routes_count === "number" &&
      workspacePreview.system_model_routes_count > 0
    ) {
      mods.push(
        `system_model_routes(${workspacePreview.system_model_routes_count})`,
      );
    }
    if (workspacePreview.has_privacy_router) mods.push("privacy_router");
    if (workspacePreview.has_client_preferences)
      mods.push("client_preferences");
    if (mods.length > 0) {
      rows.push(`Workspace modules: ${mods.join(", ")}`);
    }
  }

  if (workspaceImport && !dryRun) {
    const applied: string[] = [];
    for (const [k, v] of Object.entries(workspaceImport)) {
      if (k.endsWith("_action") && typeof v === "string" && v.length > 0) {
        applied.push(`${k.replace(/_action$/u, "")}=${v}`);
      }
    }
    if (applied.length > 0) {
      rows.push(`Workspace restore: ${applied.join(", ")}`);
    }
  }

  if (comes.length > 0) {
    rows.push("Comes:");
    for (const item of comes) {
      rows.push(
        `  - [${line(item.kind)}] ${line(item.name)}${item.detail ? `: ${line(item.detail)}` : ""}`,
      );
    }
  }
  if (stripped.length > 0) {
    rows.push("Stripped for safety:");
    for (const item of stripped) {
      rows.push(
        `  - [${line(item.kind)}] ${line(item.name)}: ${line(item.reason)}`,
      );
    }
  }
  if (connectors.length > 0) {
    rows.push(`Required connectors: ${connectors.map(line).join(", ")}`);
  }
  if (checklist.length > 0) {
    rows.push("Post-import checklist:");
    for (const item of checklist) {
      rows.push(
        `  - [${line(item.severity)}/${line(item.category)}] ${line(item.title)}: ${line(item.detail)}`,
      );
    }
  }
  if (warnings.length > 0) {
    rows.push("Warnings:");
    for (const w of warnings) {
      rows.push(`  - ${line(w)}`);
    }
  }
  return rows.join("\n");
}

const packageExportCommand: CommandDefinition = {
  command: ["agent", "package", "export"],
  toolName: "export_agent_package",
  operationId: false,
  readOnly: true,
  description:
    "Export a Sponsor-owned Agent (or full-machine bundle) as a secret-scanned Schema v2.0 archive.",
  usage: [
    "teamhub agent package export --output <file.linger-agent.zip> [--agent-id <actor_id>] [--bundle] [--redact-secrets] [--passphrase-file <path>] [--include-profile] [--include-rules] [--include-settings] [--no-memory] [--no-skills] [--no-schedules] [--no-look-around] [--no-mcp] [--force]",
  ],
  options: {
    "--output": {
      description: "Destination path for the exported archive file.",
    },
    "-o": {
      description: "Alias for --output.",
    },
    "--agent-id": {
      description:
        "Optional Agent Actor ID owned by your Sponsor (defaults to the calling Agent).",
    },
    "--bundle": {
      description:
        "Export a full-machine migration bundle covering Sponsor-owned Agents (requires Another Me authority).",
      boolean: true,
    },
    "--redact-secrets": {
      description:
        "Automatically replace detected secrets in the exported copy with [REDACTED:<rule>] placeholders instead of blocking.",
      boolean: true,
    },
    "--passphrase-file": {
      description:
        "Path to a UTF-8 file whose first line contains the backup passphrase (Argon2id + AES-256-GCM encryption).",
    },
    "--include-profile": {
      description:
        "Include L1 Personal Profile and User Memory in the bundle (requires --bundle and Another Me authority).",
      boolean: true,
    },
    "--include-rules": {
      description:
        "Include My Rules (proactive guidelines) in the bundle (requires --bundle and Another Me authority).",
      boolean: true,
    },
    "--include-settings": {
      description:
        "Include non-secret Account global settings in the bundle (requires --bundle and Another Me authority).",
      boolean: true,
    },
    "--no-memory": {
      description: "Exclude curated working memory (MEMORY.md) from export.",
      boolean: true,
    },
    "--no-skills": {
      description: "Exclude bound Skill packages from export.",
      boolean: true,
    },
    "--no-schedules": {
      description: "Exclude Agent routines from export.",
      boolean: true,
    },
    "--no-look-around": {
      description: "Exclude Look Around proactive sweep settings from export.",
      boolean: true,
    },
    "--no-mcp": {
      description: "Exclude MCP server descriptors from export.",
      boolean: true,
    },
    "--force": {
      description: "Overwrite the destination file if it already exists.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      output: { type: "string", minLength: 1 },
      actor_id: { type: "string", minLength: 1 },
      bundle: { type: "boolean" },
      redact_secrets: { type: "boolean" },
      passphrase_file: { type: "string", minLength: 1 },
      include_personal_profile: { type: "boolean" },
      include_my_rules: { type: "boolean" },
      include_account_settings: { type: "boolean" },
      include_memory: { type: "boolean" },
      include_skills: { type: "boolean" },
      include_schedules: { type: "boolean" },
      include_look_around: { type: "boolean" },
      include_mcp_servers: { type: "boolean" },
      force: { type: "boolean" },
    },
    required: ["output"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      output: { type: "string" },
      filename: { type: "string" },
      size_bytes: { type: "integer", minimum: 0 },
      sha256: { type: "string" },
      encrypted: { type: "boolean" },
      redactions_count: { type: "integer", minimum: 0 },
    },
    required: ["output", "filename", "size_bytes", "sha256"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const outLong = option(args, "--output");
    const outShort = option(args, "-o");
    if (outLong !== undefined && outShort !== undefined) {
      throw usageError("Pass either --output or -o, not both.");
    }
    const output = (outLong ?? outShort ?? "").trim();
    if (!output) {
      throw invalidFlag(
        "--output",
        "missing",
        "is required to save the exported archive.",
      );
    }
    const actorId = option(args, "--agent-id")?.trim();
    const passphraseFile = option(args, "--passphrase-file")?.trim();
    const bundle = hasFlag(args, "--bundle");
    const includeProfile = hasFlag(args, "--include-profile");
    const includeRules = hasFlag(args, "--include-rules");
    const includeSettings = hasFlag(args, "--include-settings");
    if (!bundle && (includeProfile || includeRules || includeSettings)) {
      throw usageError(
        "--include-profile, --include-rules, and --include-settings require --bundle.",
      );
    }
    const input: Json = {
      output,
      bundle,
      redact_secrets: hasFlag(args, "--redact-secrets"),
      include_personal_profile: includeProfile,
      include_my_rules: includeRules,
      include_account_settings: includeSettings,
      include_memory: !hasFlag(args, "--no-memory"),
      include_skills: !hasFlag(args, "--no-skills"),
      include_schedules: !hasFlag(args, "--no-schedules"),
      include_look_around: !hasFlag(args, "--no-look-around"),
      include_mcp_servers: !hasFlag(args, "--no-mcp"),
      force: hasFlag(args, "--force"),
    };
    if (actorId) input.actor_id = actorId;
    if (passphraseFile) input.passphrase_file = passphraseFile;
    return { input };
  },
  execute: async (input, context) => {
    const output = await assertPublicPath(String(input.output), context.cwd);
    const outputPath = output.path;
    const body: CliExportBody = {
      include_memory: input.include_memory !== false,
      include_skills: input.include_skills !== false,
      include_schedules: input.include_schedules !== false,
      include_look_around: input.include_look_around !== false,
      include_mcp_servers: input.include_mcp_servers !== false,
    };
    if (typeof input.actor_id === "string" && input.actor_id.length > 0) {
      body.actor_id = input.actor_id;
    }
    if (input.redact_secrets === true) {
      body.redact_secrets = true;
    }
    if (input.bundle === true) {
      body.bundle = true;
      if (input.include_personal_profile === true) {
        body.include_personal_profile = true;
      }
      if (input.include_my_rules === true) {
        body.include_my_rules = true;
      }
      if (input.include_account_settings === true) {
        body.include_account_settings = true;
      }
    }
    if (
      typeof input.passphrase_file === "string" &&
      input.passphrase_file.length > 0
    ) {
      body.passphrase = await readPassphraseFile(
        context.cwd,
        input.passphrase_file,
      );
    }

    const response = await context.client.request(
      "/api/agent/v1/agents/package/export",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/zip, application/octet-stream, application/json",
        },
        body: JSON.stringify(body),
      },
    );
    const bytes = await readBounded(response, MAX_PACKAGE_ARCHIVE_BYTES);
    const filename = parseFilenameFromContentDisposition(
      response.headers.get("content-disposition"),
    );
    const sha256 =
      response.headers.get("x-linger-package-sha256") ??
      createHash("sha256").update(bytes).digest("hex");
    const encrypted =
      response.headers.get("x-linger-package-encrypted") === "true";
    const redactionsRaw = response.headers.get(
      "x-linger-package-redactions-count",
    );
    const redactionsCount = redactionsRaw
      ? Number.parseInt(redactionsRaw, 10) || 0
      : 0;

    try {
      await output.writeFile(bytes, { force: input.force === true });
    } catch (error) {
      if (error instanceof CliError) throw error;
      const errCode = (error as NodeJS.ErrnoException | null)?.code;
      if (errCode === "EEXIST") {
        throw new CliError(
          "invalid_input",
          `Destination file already exists: ${outputPath}. Pass --force to overwrite.`,
        );
      }
      throw new CliError(
        "invalid_input",
        `Could not write exported package to ${outputPath}.`,
      );
    }

    return {
      output: outputPath,
      filename,
      size_bytes: bytes.byteLength,
      sha256,
      encrypted,
      redactions_count: redactionsCount,
    };
  },
  render: renderExportResult,
};

const packageImportCommand: CommandDefinition = {
  command: ["agent", "package", "import"],
  toolName: "import_agent_package",
  operationId: false,
  readOnly: false,
  description:
    "Preview or import a v1.0/v1.1/v2.0 single-Agent archive, migration bundle, or encrypted backup (routines/stdio MCP/Look Around disabled by default).",
  usage: [
    "teamhub agent package import --file <archive> [--dry-run] [--name <display-name>] [--computer-id <id>] [--workspace-grant-id <id>] [--runtime-type <type>] [--model <model-id>] [--reasoning-effort <level>] [--conflict <rename|skip|overwrite|merge_into_another_me>] [--workspace-merge <keep_existing|merge|replace>] [--passphrase-file <path>] [--include-profile] [--include-rules] [--include-settings] [--no-memory] [--no-skills] [--no-schedules] [--no-look-around] [--no-mcp]",
  ],
  options: {
    "--file": {
      description:
        "Path to the .linger-agent.zip, migration bundle, or .linger-backup.enc file to preview or import.",
    },
    "-f": {
      description: "Alias for --file.",
    },
    "--dry-run": {
      description:
        "Validate the archive and display the import plan, runtime resolution, and Post-import Checklist without mutating state.",
      boolean: true,
    },
    "--name": {
      description: "Optional display name override for a single-Agent import.",
    },
    "--computer-id": {
      description: "Optional target Computer ID override for imported Agents.",
    },
    "--workspace-grant-id": {
      description: "Optional target workspace grant ID override.",
    },
    "--runtime-type": {
      description:
        "Optional Local Runtime type override (claude, codex, pi, antigravity).",
    },
    "--model": {
      description: "Optional Runtime model ID override.",
    },
    "--reasoning-effort": {
      description: "Optional reasoning effort override.",
    },
    "--conflict": {
      description:
        "Conflict policy when an imported Agent matches an existing name (rename, skip, overwrite, merge_into_another_me).",
    },
    "--workspace-merge": {
      description:
        "Merge policy for workspace-level profile, rules, and global settings (keep_existing, merge, replace).",
    },
    "--passphrase-file": {
      description:
        "Path to a UTF-8 file whose first line contains the decryption passphrase for an encrypted backup.",
    },
    "--include-profile": {
      description:
        "Include L1 Personal Profile and User Memory when importing a migration bundle.",
      boolean: true,
    },
    "--include-rules": {
      description:
        "Include My Rules (proactive guidelines) when importing a migration bundle.",
      boolean: true,
    },
    "--include-settings": {
      description:
        "Include non-secret Account global settings when importing a migration bundle.",
      boolean: true,
    },
    "--no-memory": {
      description: "Skip restoring Agent working memory from the archive.",
      boolean: true,
    },
    "--no-skills": {
      description: "Skip importing packaged Skills from the archive.",
      boolean: true,
    },
    "--no-schedules": {
      description: "Skip importing Agent routines from the archive.",
      boolean: true,
    },
    "--no-look-around": {
      description: "Skip importing Look Around settings from the archive.",
      boolean: true,
    },
    "--no-mcp": {
      description: "Skip registering MCP servers from the archive.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      file: { type: "string", minLength: 1 },
      dry_run: { type: "boolean" },
      name: { type: "string", minLength: 1, maxLength: 120 },
      computer_id: { type: "string", minLength: 1, maxLength: 128 },
      workspace_grant_id: { type: "string", minLength: 1, maxLength: 128 },
      runtime_type: { type: "string", minLength: 1, maxLength: 64 },
      model: { type: "string", minLength: 1, maxLength: 120 },
      reasoning_effort: { type: "string", minLength: 1, maxLength: 32 },
      conflict_policy: {
        type: "string",
        enum: ["rename", "skip", "overwrite", "merge_into_another_me"],
      },
      workspace_merge_policy: {
        type: "string",
        enum: ["keep_existing", "merge", "replace"],
      },
      passphrase_file: { type: "string", minLength: 1 },
      import_memory: { type: "boolean" },
      import_skills: { type: "boolean" },
      import_schedules: { type: "boolean" },
      import_look_around: { type: "boolean" },
      import_mcp_servers: { type: "boolean" },
      import_personal_profile: { type: "boolean" },
      import_my_rules: { type: "boolean" },
      import_account_settings: { type: "boolean" },
    },
    required: ["file"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      dry_run: { type: "boolean" },
      blocked: { type: "boolean" },
      encrypted: { type: "boolean" },
      package_kind: { type: "string" },
      schema_version: { type: "string" },
      manifest: { type: "object" },
      plan: { type: "object" },
      findings: { type: "array" },
      imported_agent: { type: "object" },
      agents: { type: "array" },
      available_computers: { type: "array" },
      workspace_preview: { type: "object" },
      workspace_import: { type: "object" },
      post_import_checklist: { type: "array" },
      redactions: { type: "array" },
    },
    required: ["dry_run", "blocked", "manifest", "plan", "findings"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const fileLong = option(args, "--file");
    const fileShort = option(args, "-f");
    if (fileLong !== undefined && fileShort !== undefined) {
      throw usageError("Pass either --file or -f, not both.");
    }
    const file = (fileLong ?? fileShort ?? "").trim();
    if (!file) {
      throw invalidFlag(
        "--file",
        "missing",
        "is required to specify the package archive.",
      );
    }

    const incProfile = hasFlag(args, "--include-profile");
    const incRules = hasFlag(args, "--include-rules");
    const incSettings = hasFlag(args, "--include-settings");
    const selectiveWorkspace = incProfile || incRules || incSettings;

    const input: Json = {
      file,
      dry_run: hasFlag(args, "--dry-run"),
      import_memory: !hasFlag(args, "--no-memory"),
      import_skills: !hasFlag(args, "--no-skills"),
      import_schedules: !hasFlag(args, "--no-schedules"),
      import_look_around: !hasFlag(args, "--no-look-around"),
      import_mcp_servers: !hasFlag(args, "--no-mcp"),
      import_personal_profile: selectiveWorkspace ? incProfile : true,
      import_my_rules: selectiveWorkspace ? incRules : true,
      import_account_settings: selectiveWorkspace ? incSettings : true,
    };

    const name = option(args, "--name")?.trim();
    if (name) input.name = name;
    const computerId = option(args, "--computer-id")?.trim();
    if (computerId) input.computer_id = computerId;
    const grantId = option(args, "--workspace-grant-id")?.trim();
    if (grantId) input.workspace_grant_id = grantId;
    const runtimeType = option(args, "--runtime-type")?.trim();
    if (runtimeType) input.runtime_type = runtimeType;
    const model = option(args, "--model")?.trim();
    if (model) input.model = model;
    const effort = option(args, "--reasoning-effort")?.trim();
    if (effort) input.reasoning_effort = effort;

    const conflict = option(args, "--conflict")?.trim();
    if (conflict) {
      if (!VALID_CONFLICT_POLICIES.has(conflict)) {
        throw invalidFlag(
          "--conflict",
          "invalid_value",
          "must be one of: rename, skip, overwrite, merge_into_another_me.",
        );
      }
      input.conflict_policy = conflict;
    }

    const workspaceMerge = option(args, "--workspace-merge")?.trim();
    if (workspaceMerge) {
      if (!VALID_WORKSPACE_MERGE_POLICIES.has(workspaceMerge)) {
        throw invalidFlag(
          "--workspace-merge",
          "invalid_value",
          "must be one of: keep_existing, merge, replace.",
        );
      }
      input.workspace_merge_policy = workspaceMerge;
    }

    const passphraseFile = option(args, "--passphrase-file")?.trim();
    if (passphraseFile) input.passphrase_file = passphraseFile;
    return { input };
  },
  execute: async (input, context) => {
    const filePath = resolvePath(context.cwd, "--file", String(input.file));
    const bytes = await readRegularLocalBytes(
      filePath,
      context.cwd,
      MAX_PACKAGE_ARCHIVE_BYTES,
      {
        unreadable: `Package file could not be read: ${filePath}.`,
        nonRegular: `Package file must be a non-empty regular file: ${filePath}.`,
        tooLarge: `Package archive exceeds the 48 MiB limit: ${filePath}.`,
      },
    );
    const body: CliImportBody = {
      archive_base64: bytes.toString("base64"),
      dry_run: input.dry_run === true,
      import_memory: input.import_memory !== false,
      import_skills: input.import_skills !== false,
      import_schedules: input.import_schedules !== false,
      import_look_around: input.import_look_around !== false,
      import_mcp_servers: input.import_mcp_servers !== false,
      import_personal_profile: input.import_personal_profile !== false,
      import_my_rules: input.import_my_rules !== false,
      import_account_settings: input.import_account_settings !== false,
    };
    if (typeof input.name === "string") body.name = input.name;
    if (typeof input.computer_id === "string")
      body.computer_id = input.computer_id;
    if (typeof input.workspace_grant_id === "string")
      body.workspace_grant_id = input.workspace_grant_id;
    if (typeof input.runtime_type === "string")
      body.runtime_type = input.runtime_type;
    if (typeof input.model === "string") body.model = input.model;
    if (typeof input.reasoning_effort === "string")
      body.reasoning_effort = input.reasoning_effort;
    if (typeof input.conflict_policy === "string")
      body.conflict_policy = input.conflict_policy as ConflictPolicy;
    if (typeof input.workspace_merge_policy === "string")
      body.workspace_merge_policy =
        input.workspace_merge_policy as WorkspaceMergePolicy;
    if (
      typeof input.passphrase_file === "string" &&
      input.passphrase_file.length > 0
    ) {
      body.passphrase = await readPassphraseFile(
        context.cwd,
        input.passphrase_file,
      );
    }

    return await teamHubData(
      context.client.api.POST("/api/agent/v1/agents/package/import", {
        body,
      }),
    );
  },
  render: renderImportResult,
};

export const agentPackageCommandDefinitions: readonly CommandDefinition[] = [
  packageExportCommand,
  packageImportCommand,
];
