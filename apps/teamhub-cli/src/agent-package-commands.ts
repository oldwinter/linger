import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag, usageError } from "./input-issues.js";

type Json = Record<string, unknown>;
type CliExportBody = components["schemas"]["AgentPackageCliExportRequest"];
type CliImportBody = components["schemas"]["AgentPackageCliImportRequest"];

const MAX_PACKAGE_ARCHIVE_BYTES = 16 * 1024 * 1024;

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

function resolveOutputPath(cwd: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag("--output", "missing", "must be a non-empty file path.");
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

function renderExportResult(result: Json): string {
  const output = line(result.output);
  const size = line(result.size_bytes ?? 0);
  const sha = line(result.sha256);
  return [
    `Exported Agent package: ${output}`,
    `Size: ${size} bytes  SHA-256: ${sha}`,
  ].join("\n");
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

  const rows: string[] = [];
  if (dryRun) {
    rows.push(
      `Dry-run preview: ${line(manifest.name)} (schema ${line(manifest.schema_version || "1.0")})`,
    );
  } else if (imported) {
    rows.push(
      `Imported General Agent: ${line(imported.name)} (${line(imported.actor_id)})`,
    );
    rows.push(
      `Assets: memory=${imported.memory_imported ? "yes" : "no"}, skills=${line(imported.skills_imported ?? 0)}, schedules=${line(imported.schedules_imported ?? 0)} (disabled), mcp_servers=${line(imported.mcp_servers_imported ?? 0)}`,
    );
  } else {
    rows.push(`Package validated: ${line(manifest.name)}`);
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
    "Export a Sponsor-owned Agent as a secret-scanned .linger-agent.zip archive.",
  usage: [
    "teamhub agent package export --output <file.linger-agent.zip> [--agent-id <actor_id>] [--no-memory] [--no-skills] [--no-schedules] [--no-mcp] [--force]",
  ],
  options: {
    "--output": {
      description: "Destination path for the exported .linger-agent.zip file.",
    },
    "-o": {
      description: "Alias for --output.",
    },
    "--agent-id": {
      description:
        "Optional General Agent Actor ID owned by your Sponsor (defaults to the calling Agent).",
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
      description: "Exclude Agent schedules from export.",
      boolean: true,
    },
    "--no-mcp": {
      description: "Exclude HTTP/SSE MCP server descriptors from export.",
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
      include_memory: { type: "boolean" },
      include_skills: { type: "boolean" },
      include_schedules: { type: "boolean" },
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
        "is required to save the .linger-agent.zip archive.",
      );
    }
    const actorId = option(args, "--agent-id")?.trim();
    const input: Json = {
      output,
      include_memory: !hasFlag(args, "--no-memory"),
      include_skills: !hasFlag(args, "--no-skills"),
      include_schedules: !hasFlag(args, "--no-schedules"),
      include_mcp_servers: !hasFlag(args, "--no-mcp"),
      force: hasFlag(args, "--force"),
    };
    if (actorId) input.actor_id = actorId;
    return { input };
  },
  execute: async (input, context) => {
    const outputPath = resolveOutputPath(context.cwd, String(input.output));
    const body: CliExportBody = {
      include_memory: input.include_memory !== false,
      include_skills: input.include_skills !== false,
      include_schedules: input.include_schedules !== false,
      include_mcp_servers: input.include_mcp_servers !== false,
    };
    if (typeof input.actor_id === "string" && input.actor_id.length > 0) {
      body.actor_id = input.actor_id;
    }

    const response = await context.client.request(
      "/api/agent/v1/agents/package/export",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/zip, application/json",
        },
        body: JSON.stringify(body),
      },
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    const filename = parseFilenameFromContentDisposition(
      response.headers.get("content-disposition"),
    );
    const sha256 =
      response.headers.get("x-linger-package-sha256") ??
      createHash("sha256").update(bytes).digest("hex");

    try {
      await writeFile(outputPath, bytes, {
        flag: input.force === true ? "w" : "wx",
      });
    } catch (error) {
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
    "Preview or import a declarative .linger-agent.zip package as a General Agent (schedules disabled by default).",
  usage: [
    "teamhub agent package import --file <file.linger-agent.zip> [--dry-run] [--name <display-name>] [--runtime-type <type>] [--model <model-id>] [--reasoning-effort <level>] [--no-memory] [--no-mcp]",
  ],
  options: {
    "--file": {
      description:
        "Path to the .linger-agent.zip archive to preview or import.",
    },
    "-f": {
      description: "Alias for --file.",
    },
    "--dry-run": {
      description:
        "Validate the archive and display the import plan without creating an Agent.",
      boolean: true,
    },
    "--name": {
      description: "Optional display name override for the imported Agent.",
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
    "--no-memory": {
      description: "Skip seeding MEMORY.md from the archive.",
      boolean: true,
    },
    "--no-mcp": {
      description: "Skip registering HTTP/SSE MCP servers from the archive.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      file: { type: "string", minLength: 1 },
      dry_run: { type: "boolean" },
      name: { type: "string", minLength: 1, maxLength: 120 },
      runtime_type: { type: "string", minLength: 1, maxLength: 64 },
      model: { type: "string", minLength: 1, maxLength: 120 },
      reasoning_effort: { type: "string", minLength: 1, maxLength: 32 },
      import_memory: { type: "boolean" },
      import_mcp_servers: { type: "boolean" },
    },
    required: ["file"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      dry_run: { type: "boolean" },
      blocked: { type: "boolean" },
      manifest: { type: "object" },
      plan: { type: "object" },
      findings: { type: "array" },
      imported_agent: { type: "object" },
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
        "is required to specify the .linger-agent.zip archive.",
      );
    }
    const input: Json = {
      file,
      dry_run: hasFlag(args, "--dry-run"),
      import_memory: !hasFlag(args, "--no-memory"),
      import_mcp_servers: !hasFlag(args, "--no-mcp"),
    };
    const name = option(args, "--name")?.trim();
    if (name) input.name = name;
    const runtimeType = option(args, "--runtime-type")?.trim();
    if (runtimeType) input.runtime_type = runtimeType;
    const model = option(args, "--model")?.trim();
    if (model) input.model = model;
    const effort = option(args, "--reasoning-effort")?.trim();
    if (effort) input.reasoning_effort = effort;
    return { input };
  },
  execute: async (input, context) => {
    const filePath = resolveOutputPath(context.cwd, String(input.file));
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw new CliError(
        "invalid_input",
        `Package file could not be read: ${filePath}.`,
      );
    }
    if (!info.isFile() || info.size <= 0) {
      throw new CliError(
        "invalid_input",
        `Package file must be a non-empty regular file: ${filePath}.`,
      );
    }
    if (info.size > MAX_PACKAGE_ARCHIVE_BYTES) {
      throw new CliError(
        "invalid_input",
        `Package archive exceeds the 16 MiB limit: ${filePath}.`,
      );
    }
    const bytes = await readFile(filePath);
    const body: CliImportBody = {
      archive_base64: bytes.toString("base64"),
      dry_run: input.dry_run === true,
      import_memory: input.import_memory !== false,
      import_mcp_servers: input.import_mcp_servers !== false,
    };
    if (typeof input.name === "string") body.name = input.name;
    if (typeof input.runtime_type === "string")
      body.runtime_type = input.runtime_type;
    if (typeof input.model === "string") body.model = input.model;
    if (typeof input.reasoning_effort === "string")
      body.reasoning_effort = input.reasoning_effort;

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
