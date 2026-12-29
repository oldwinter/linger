import type { TeamHubLocalSkillImportRequest } from "@/features/teamhub/teamhub-types";
import { iterateGraphemes } from "@/lib/unicode-slice";

export type LocalSkillRuntimeType =
  TeamHubLocalSkillImportRequest["runtime_type"];

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LENGTH = 64;

/** TeamHub counts Unicode code points, but the cut must fall between graphemes. */
export function limitSkillDescription(value: string): string {
  let remaining = 1024;
  let description = "";
  for (const cluster of iterateGraphemes(value)) {
    remaining -= Array.from(cluster).length;
    if (remaining < 0) break;
    description += cluster;
  }
  return description;
}

export interface LocalSkillRuntimeMeta {
  readonly id: LocalSkillRuntimeType;
  readonly label: string;
  readonly pathsHint: string;
}

/** Ordered with primary harnesses first (Codex, Claude Code, Pi, Antigravity). */
export const LOCAL_SKILL_RUNTIMES: readonly LocalSkillRuntimeMeta[] = [
  {
    id: "codex",
    label: "Codex",
    pathsHint: "~/.codex/skills, ~/.agents/skills",
  },
  {
    id: "claude",
    label: "Claude Code",
    pathsHint: "~/.claude/skills, plugins",
  },
  {
    id: "pi",
    label: "Pi",
    pathsHint: "~/.pi/agent/skills, ~/.agents/skills",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    pathsHint: "~/.gemini/config/skills, ~/.agents/skills",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    pathsHint: "~/.gemini/skills, ~/.agents/skills",
  },
  {
    id: "cursor",
    label: "Cursor",
    pathsHint: "~/.cursor/skills, ~/.agents/skills",
  },
  {
    id: "opencode",
    label: "OpenCode",
    pathsHint: "~/.config/opencode/skills, ~/.agents/skills",
  },
  {
    id: "hermes",
    label: "Hermes",
    pathsHint: "~/.hermes/skills, ~/.agents/skills",
  },
  {
    id: "dsh",
    label: "DeepSeek Harness",
    pathsHint: "~/.dsh/skills, ~/.agents/skills",
  },
];

const runtimeLabelMap = new Map<string, string>(
  LOCAL_SKILL_RUNTIMES.map((runtime) => [runtime.id, runtime.label]),
);

export function formatLocalSkillRuntimeLabel(runtimeType: string): string {
  return runtimeLabelMap.get(runtimeType) ?? runtimeType;
}

export function isLocalSkillRuntime(
  value: string,
): value is LocalSkillRuntimeType {
  return runtimeLabelMap.has(value);
}

export function normalizeSkillSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SKILL_NAME_LENGTH);
}

export function isValidSkillName(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_PATTERN.test(trimmed)
  );
}

export function buildSkillMarkdown(input: {
  readonly name: string;
  readonly description: string;
  readonly body: string;
}): string {
  const safeName = input.name.trim();
  const safeDescription = limitSkillDescription(
    input.description.trim().replace(/\r?\n/g, " "),
  );
  const quotedDescription = JSON.stringify(safeDescription);
  const trimmedBody = input.body.trim();
  const bodySection = trimmedBody
    ? `\n${trimmedBody}\n`
    : `\n# ${safeName}\n\nDescribe the workflow and constraints for this Skill.\n`;
  return `---\nname: ${safeName}\ndescription: ${quotedDescription}\n---\n${bodySection}`;
}

export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly hasFrontmatter: boolean;
}

/** Lightweight client-side frontmatter preview for editor feedback; TeamHub performs authoritative YAML parsing. */
export function parseSkillFrontmatterPreview(
  markdown: string,
): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { hasFrontmatter: false };
  }
  const endIndex = normalized.indexOf("\n---", 4);
  if (endIndex < 0) {
    return { hasFrontmatter: false };
  }
  const block = normalized.slice(4, endIndex);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of block.split("\n")) {
    const nameMatch = /^name:\s*(.+)$/.exec(line);
    if (nameMatch?.[1]) {
      name = unquoteYamlScalar(nameMatch[1]);
    }
    const descMatch = /^description:\s*(.+)$/.exec(line);
    if (descMatch?.[1]) {
      description = unquoteYamlScalar(descMatch[1]);
    }
  }
  return { description, hasFrontmatter: true, name };
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function formatSkillBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
