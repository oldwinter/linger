import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import { agentOperationInvocationId } from "./business-routes.js";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import {
  ContextRuntimeFileError,
  readExactHostFile,
} from "./files/host-file-reader.js";
import { isExcludedPublicationEntry } from "./files/publication-filter.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag, usageError } from "./input-issues.js";

type Json = Record<string, unknown>;
type UpdateAvatarBody = components["schemas"]["AgentUpdateAgentAvatarRequest"];
type AvatarSummary = components["schemas"]["AgentAvatarSummary"];

const MAX_AVATAR_FILE_BYTES = 5 * 1024 * 1024;
const DARWIN_SYSTEM_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
const AVATAR_UNAVAILABLE_IN_TASK =
  "A Task cannot manage Agents. Run this from a Room or direct chat instead.";

const hasFlag = (
  args: { readonly options: Record<string, readonly string[] | undefined> },
  name: string,
) => args.options[name] !== undefined;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function detectAvatarImageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

function normalizeColorFlag(raw: string): string {
  const hex = raw.trim().replace(/^#/u, "").toUpperCase();
  if (!/^[0-9A-F]{6}$/u.test(hex)) {
    throw invalidFlag(
      "--color",
      "invalid_value",
      "must be a 6-digit hex color such as #356B70 or 356B70.",
    );
  }
  return `#${hex}`;
}

function resolveAvatarFilePath(
  cwd: string,
  raw: string,
  localPath?: (source: string, relativeTo?: string) => string,
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag("--file", "missing", "must be a non-empty file path.");
  }
  if (localPath) return localPath(trimmed, cwd);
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
  filePath: string,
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
      throw new CliError(
        "invalid_input",
        `Refusing to read avatar image through symbolic link: ${filePath}.`,
      );
    }
  }
}

async function readAvatarImageAsDataUrl(
  filePath: string,
  cwd: string,
): Promise<string> {
  if (filePath.split(/[\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to read protected avatar path: ${filePath}.`,
    );
  }
  const resolved = path.resolve(cwd, filePath);
  if (resolved.split(/[\\/]/u).some(isExcludedPublicationEntry)) {
    throw new CliError(
      "invalid_input",
      `Refusing to read protected avatar path: ${filePath}.`,
    );
  }
  let info;
  try {
    info = await lstat(resolved);
  } catch {
    throw new CliError(
      "invalid_input",
      `Avatar image file could not be read: ${filePath}.`,
    );
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size <= 0) {
    throw new CliError(
      "invalid_input",
      `Avatar image must be a non-empty regular file: ${filePath}.`,
    );
  }
  if (info.size > MAX_AVATAR_FILE_BYTES) {
    throw new CliError(
      "payload_too_large",
      `Avatar image exceeds the 5 MiB limit: ${filePath}.`,
    );
  }
  const resolvedCwd = path.resolve(cwd);
  const resolvedTmp = path.resolve(os.tmpdir());
  let sourceRoot: string;
  let relativePosix: string;
  if (isWithinBase(resolvedCwd, resolved)) {
    sourceRoot = await realpath(resolvedCwd).catch(() => {
      throw new CliError(
        "invalid_input",
        `Avatar image file could not be read: ${filePath}.`,
      );
    });
    relativePosix = path
      .relative(resolvedCwd, resolved)
      .split(path.sep)
      .join("/");
  } else if (isWithinBase(resolvedTmp, resolved)) {
    sourceRoot = await realpath(resolvedTmp).catch(() => {
      throw new CliError(
        "invalid_input",
        `Avatar image file could not be read: ${filePath}.`,
      );
    });
    relativePosix = path
      .relative(resolvedTmp, resolved)
      .split(path.sep)
      .join("/");
  } else {
    await assertNoSymlinkAncestors(resolved, filePath);
    sourceRoot = await realpath(path.dirname(resolved)).catch(() => {
      throw new CliError(
        "invalid_input",
        `Avatar image file could not be read: ${filePath}.`,
      );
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
      `Refusing to read protected avatar path: ${filePath}.`,
    );
  }

  let bytes: Buffer;
  try {
    const snapshot = await readExactHostFile(
      sourceRoot,
      relativePosix,
      MAX_AVATAR_FILE_BYTES,
      new AbortController().signal,
    );
    if (snapshot.sizeBytes <= 0) {
      throw new CliError(
        "invalid_input",
        `Avatar image must be a non-empty regular file: ${filePath}.`,
      );
    }
    bytes = Buffer.from(snapshot.content);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (
      error instanceof ContextRuntimeFileError &&
      error.code === "too_large"
    ) {
      throw new CliError(
        "payload_too_large",
        `Avatar image exceeds the 5 MiB limit: ${filePath}.`,
      );
    }
    throw new CliError(
      "invalid_input",
      `Avatar image must be a non-empty regular file: ${filePath}.`,
    );
  }
  const mime = detectAvatarImageMime(bytes);
  if (!mime) {
    throw new CliError(
      "invalid_input",
      `Unsupported avatar image format: ${filePath}. Use a PNG, JPEG, or WebP file.`,
    );
  }
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function renderAvatarSummaryLine(agent: Partial<AvatarSummary>): string {
  const imageState = agent.has_avatar_image ? "custom" : "none";
  return `${line(agent.actor_id)}  ${line(agent.name)}  [${line(agent.agent_type)}]  ${line(agent.avatar_key)}  color=${line(agent.color)}  image=${imageState}  fallback=${line(agent.figure)}`;
}

function renderAvatarListResult(result: Json): string {
  const agents = Array.isArray(result.agents)
    ? (result.agents as Partial<AvatarSummary>[])
    : [];
  const figures = Array.isArray(result.available_figures)
    ? (result.available_figures as { name?: string; default_color?: string }[])
    : [];
  const rows: string[] = [];
  if (agents.length === 0) {
    rows.push("No active Sponsor-owned Agents found.");
  } else {
    rows.push(`Sponsor Agents (${agents.length}):`);
    for (const agent of agents) {
      rows.push(`  ${renderAvatarSummaryLine(agent)}`);
    }
  }
  if (figures.length > 0) {
    const names = figures.map((f) => line(f.name)).filter(Boolean);
    rows.push(`Built-in figures (${names.length}): ${names.join(", ")}`);
  }
  return rows.join("\n");
}

function renderAvatarUpdateResult(result: Json): string {
  const agent = (result.agent ?? {}) as Partial<AvatarSummary>;
  const rows = [
    `Updated Agent avatar: ${line(agent.name)} (${line(agent.actor_id)}, ${line(agent.agent_type)})`,
    `Avatar: ${line(agent.avatar_key)}  Color: ${line(agent.color)}  Fallback: ${line(agent.figure)}  Custom image: ${agent.has_avatar_image ? "yes" : "no"}`,
  ];
  if (agent.avatar_image_url) {
    rows.push(`Image URL: ${line(agent.avatar_image_url)}`);
  }
  return rows.join("\n");
}

const agentAvatarListCommand: CommandDefinition = {
  command: ["agent", "avatar", "list"],
  toolName: "list_agent_avatars",
  operationId: false,
  readOnly: true,
  tier: "A",
  unavailableInTask: AVATAR_UNAVAILABLE_IN_TASK,
  description:
    "List avatars and primary colors of all active Sponsor-owned Agents (Another Me and General), plus built-in mascot figures.",
  discoveryTags: [
    "agent",
    "avatar",
    "icon",
    "photo",
    "picture",
    "color",
    "theme",
    "bubble",
    "mascot",
    "figure",
  ],
  discoveryAliases: [
    "list agent avatars",
    "show bot avatars and colors",
    "inspect agent primary colors",
  ],
  usage: ["teamhub agent avatar list [--json]"],
  options: {},
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["agents", "available_figures"],
    properties: {
      agents: { type: "array" },
      available_figures: { type: "array" },
    },
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/agents/avatars/query", {
        body: {},
      }),
    ),
  render: renderAvatarListResult,
};

const agentAvatarSetCommand: CommandDefinition = {
  command: ["agent", "avatar", "set"],
  toolName: "update_agent_avatar",
  operationId: true,
  readOnly: false,
  approval: "allow",
  tier: "B",
  unavailableInTask: AVATAR_UNAVAILABLE_IN_TASK,
  description:
    "Replace the avatar image, built-in mascot figure, or primary brand color of yourself or any active Sponsor-owned Agent (Another Me or General).",
  discoveryTags: [
    "agent",
    "avatar",
    "replace",
    "upload",
    "photo",
    "image",
    "picture",
    "icon",
    "color",
    "theme",
    "bubble",
    "mascot",
    "figure",
  ],
  discoveryAliases: [
    "replace agent avatar",
    "change bot avatar image",
    "set agent primary color",
    "upload agent profile picture",
  ],
  usage: [
    "teamhub agent avatar set [--agent-id <actor_id>] [--file <image-path>] [--figure <name>] [--color <#RRGGBB>] [--auto-color] [--avatar-key <key>] [--clear-image]",
  ],
  options: {
    "--agent-id": {
      description:
        "Target Agent Actor ID owned by your Sponsor (Another Me or General); omit to update yourself.",
    },
    "--file": {
      description:
        "Path to a local PNG, JPEG, or WebP avatar image file (up to 5 MiB; PNG/JPEG are auto center-cropped and optimized).",
    },
    "-f": {
      description: "Alias for --file.",
    },
    "--figure": {
      description:
        "Built-in curated mascot name (run teamhub agent avatar list for all 24 names).",
    },
    "--color": {
      description:
        "Primary brand color hex (#RRGGBB or RRGGBB) used for the avatar background and outgoing chat bubbles addressed to this Agent.",
    },
    "--auto-color": {
      description:
        "When uploading --file without --color, derive the Agent's primary brand color from the image.",
      boolean: true,
    },
    "--avatar-key": {
      description:
        "Explicit avatar key (figure:<name>:RRGGBB or image:RRGGBB).",
    },
    "--clear-image": {
      description:
        "Remove any custom uploaded image and fall back to the Agent's mascot figure.",
      boolean: true,
    },
  },
  examples: [
    "teamhub agent avatar set --agent-id actor_specialist --file ./avatar.png --auto-color",
    "teamhub agent avatar set --agent-id actor_anotherme --figure fox --color '#356B70'",
    "teamhub agent avatar set --color '#AC5E4F'",
  ],
  notes: [
    "Applies immediately to Web, Desktop, and Mobile clients without interrupting active tasks.",
    "Every Agent with a custom image keeps its deterministic built-in mascot fallback for older clients or offline renders.",
  ],
  inputSchema: {
    type: "object",
    properties: {
      actor_id: { type: "string", minLength: 1, maxLength: 128 },
      file: { type: "string", minLength: 1 },
      figure: { type: "string", minLength: 1, maxLength: 32 },
      color: { type: "string", pattern: "^#[0-9A-F]{6}$" },
      auto_color: { type: "boolean" },
      avatar_key: { type: "string", minLength: 1, maxLength: 64 },
      clear_image: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["status", "agent"],
    properties: {
      status: { type: "string" },
      agent: { type: "object" },
    },
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const fileLong = option(args, "--file");
    const fileShort = option(args, "-f");
    if (fileLong !== undefined && fileShort !== undefined) {
      throw usageError("Pass either --file or -f, not both.");
    }
    const file = (fileLong ?? fileShort)?.trim();
    const figure = option(args, "--figure")?.trim();
    const rawColor = option(args, "--color");
    const color =
      rawColor !== undefined ? normalizeColorFlag(rawColor) : undefined;
    const autoColor = hasFlag(args, "--auto-color");
    const avatarKey = option(args, "--avatar-key")?.trim();
    const clearImage = hasFlag(args, "--clear-image");
    const actorId = option(args, "--agent-id")?.trim();

    if (file && clearImage) {
      throw usageError("Pass either --file or --clear-image, not both.");
    }
    if (autoColor && !file) {
      throw usageError("--auto-color requires --file.");
    }
    if (!file && !figure && !color && !avatarKey && !clearImage) {
      throw usageError(
        "Specify at least one of --file, --figure, --color, --avatar-key, or --clear-image.",
      );
    }

    const input: Json = {};
    if (actorId) input.actor_id = actorId;
    if (file) input.file = file;
    if (figure) input.figure = figure;
    if (color) input.color = color;
    if (autoColor) input.auto_color = true;
    if (avatarKey) input.avatar_key = avatarKey;
    if (clearImage) input.clear_image = true;
    return { input };
  },
  execute: async (input, context) => {
    const body: UpdateAvatarBody = {
      invocation_id: agentOperationInvocationId(context.operationId ?? ""),
    };
    if (typeof input.actor_id === "string") body.actor_id = input.actor_id;
    if (typeof input.figure === "string") body.figure = input.figure;
    if (typeof input.color === "string") body.color = input.color;
    if (input.auto_color === true) body.auto_color = true;
    if (typeof input.avatar_key === "string")
      body.avatar_key = input.avatar_key;
    if (input.clear_image === true) {
      body.avatar_image = "";
    } else if (typeof input.file === "string") {
      const filePath = resolveAvatarFilePath(
        context.cwd,
        input.file,
        context.localPath,
      );
      body.avatar_image = await readAvatarImageAsDataUrl(filePath, context.cwd);
    }

    return await teamHubData(
      context.client.api.POST("/api/agent/v1/agents/avatar", {
        body,
      }),
    );
  },
  render: renderAvatarUpdateResult,
};

const agentAvatarResetCommand: CommandDefinition = {
  command: ["agent", "avatar", "reset"],
  toolName: "reset_agent_avatar",
  operationId: true,
  readOnly: false,
  approval: "allow",
  tier: "B",
  unavailableInTask: AVATAR_UNAVAILABLE_IN_TASK,
  description:
    "Reset an Agent's avatar and primary color back to its deterministic default mascot and remove any custom uploaded image.",
  discoveryTags: ["agent", "avatar", "reset", "default", "fallback", "clear"],
  discoveryAliases: [
    "reset agent avatar to default",
    "restore default bot avatar",
  ],
  usage: ["teamhub agent avatar reset [--agent-id <actor_id>]"],
  options: {
    "--agent-id": {
      description:
        "Target Agent Actor ID owned by your Sponsor (Another Me or General); omit to reset yourself.",
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      actor_id: { type: "string", minLength: 1, maxLength: 128 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["status", "agent"],
    properties: {
      status: { type: "string" },
      agent: { type: "object" },
    },
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const actorId = option(args, "--agent-id")?.trim();
    return { input: actorId ? { actor_id: actorId } : {} };
  },
  execute: async (input, context) => {
    const body: UpdateAvatarBody = {
      invocation_id: agentOperationInvocationId(context.operationId ?? ""),
      reset: true,
    };
    if (typeof input.actor_id === "string") body.actor_id = input.actor_id;
    return await teamHubData(
      context.client.api.POST("/api/agent/v1/agents/avatar", {
        body,
      }),
    );
  },
  render: renderAvatarUpdateResult,
};

export const agentAvatarCommandDefinitions: readonly CommandDefinition[] = [
  agentAvatarListCommand,
  agentAvatarSetCommand,
  agentAvatarResetCommand,
];
