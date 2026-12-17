import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import {
  ContextRuntimeFileError,
  readExactHostFile,
} from "./files/host-file-reader.js";
import { writeProtectedFileNoFollow } from "./files/protected-output.js";

export const VAULT_MANIFEST_FILENAME = ".linger-wiki-sync.json";
export const VAULT_MANIFEST_SCHEMA_VERSION = 1 as const;
const MAX_VAULT_MANIFEST_BYTES = 10 * 1024 * 1024;
export const MAX_VAULT_MARKDOWN_BYTES = 10 * 1024 * 1024;

export type VaultLinkFormat = "markdown" | "obsidian";

export interface VaultFrontmatter {
  readonly title: string;
  readonly collection: string;
  readonly page_key: string;
  readonly document_id: string;
  readonly version_id: string;
  readonly sha256: string;
  readonly updated_at?: string;
  readonly tags?: readonly string[];
}

export interface VaultManifestEntry {
  readonly document_id: string;
  readonly page_key: string;
  readonly title: string;
  readonly collection: string;
  readonly remote_version_id: string;
  readonly remote_sha256: string;
  readonly local_file_sha256: string;
  readonly link_format: VaultLinkFormat;
  readonly synced_at: string;
}

export interface VaultManifest {
  readonly schema_version: typeof VAULT_MANIFEST_SCHEMA_VERSION;
  readonly wiki_revision_id: string;
  readonly link_format: VaultLinkFormat;
  readonly updated_at: string;
  readonly pages: Record<string, VaultManifestEntry>;
}

export interface LocalSecretFinding {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly rule: string;
  readonly severity: "high" | "critical";
  readonly masked_location: string;
}

export type ThreeWayStatus =
  | "unchanged"
  | "export_new"
  | "export_update"
  | "pull_update"
  | "pull_new"
  | "remote_deleted"
  | "local_deleted"
  | "conflict";

const VALID_PAGE_KEY_RE = /^[a-z0-9][a-z0-9._/-]*\.md$/u;
const MD_LINK_RE = /(!?)\[([^\]]+)\]\(([^)\s]+)\)/gu;
const OBSIDIAN_LINK_RE = /\[\[([^\]|#]+)(#[^\]|]+)?(?:\|([^\]]+))?\]\]/gu;

const CLIENT_SECRET_RULES: readonly {
  readonly name: string;
  readonly severity: "high" | "critical";
  readonly pattern: RegExp;
}[] = [
  {
    name: "private_key_pem",
    severity: "critical",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gu,
  },
  {
    name: "openai_or_sk_key",
    severity: "critical",
    pattern: /\bsk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{20,}\b/gu,
  },
  {
    name: "github_token",
    severity: "critical",
    pattern:
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/gu,
  },
  {
    name: "aws_access_key_id",
    severity: "critical",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
  },
  {
    name: "slack_token",
    severity: "critical",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu,
  },
  {
    name: "google_api_key",
    severity: "high",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  },
  {
    name: "linger_credential",
    severity: "critical",
    pattern: /\b(?:th_agent_|th_run_|th_sess_|th_svc_)[A-Za-z0-9._-]{16,}\b/gu,
  },
  {
    name: "jwt_token",
    severity: "critical",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/gu,
  },
  {
    name: "url_credentials",
    severity: "critical",
    pattern:
      /\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp|ssh):\/\/[^/\s:@"'`]+:[^/\s@"'`]+@/giu,
  },
  {
    name: "linger_context_token",
    severity: "critical",
    pattern: /\b(?:mcp|cli)_ctx_[A-Za-z0-9_-]{32,}\b/gu,
  },
  {
    name: "playwright_extension_token",
    severity: "critical",
    pattern:
      /\bPLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*["']?[A-Za-z0-9_-]{8,}["']?/giu,
  },
  {
    name: "bearer_token",
    severity: "high",
    pattern: /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{20,}\b/giu,
  },
  {
    name: "http_cookie_header",
    severity: "high",
    pattern: /(?:^|[\s;])(?:set-)?cookie\s*[:=]\s*[^\s"'`;]{12,}/giu,
  },
  {
    name: "proxy_authorization_header",
    severity: "high",
    pattern: /\bproxy-authorization\s*[:=]\s*[^\s"'`]{12,}/giu,
  },
  {
    name: "inline_data_uri_secret_blob",
    severity: "high",
    pattern: /data:[^\s,;]+;base64,[A-Za-z0-9+/=_-]{64,}/giu,
  },
];

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function validateVaultPageKey(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Invalid Wiki page key: ${JSON.stringify(raw)}`);
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Invalid Wiki page key: ${JSON.stringify(raw)}`);
    }
  }
  const normalized = path.posix.normalize(trimmed);
  if (!VALID_PAGE_KEY_RE.test(normalized)) {
    throw new Error(`Invalid Wiki page key: ${JSON.stringify(raw)}`);
  }
  return normalized;
}

export function resolveSafeVaultPath(rootDir: string, pageKey: string): string {
  const safeKey = validateVaultPageKey(pageKey);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...safeKey.split("/"));
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Wiki page key escapes vault directory: ${safeKey}`);
  }
  return resolvedTarget;
}

export function collectionFromPageKey(pageKey: string): string {
  const trimmed = pageKey.trim().replace(/^\/+/u, "");
  const slash = trimmed.indexOf("/");
  return slash > 0 ? trimmed.slice(0, slash) : "general";
}

function yamlQuote(value: string): string {
  let escaped = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    switch (ch) {
      case "\\":
        escaped += "\\\\";
        break;
      case '"':
        escaped += '\\"';
        break;
      case "\n":
        escaped += "\\n";
        break;
      case "\r":
        escaped += "\\r";
        break;
      case "\t":
        escaped += "\\t";
        break;
      default:
        escaped += ch;
        break;
    }
  }
  return `"${escaped}"`;
}

function yamlUnquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    let out = "";
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (ch === "\\" && i + 1 < inner.length) {
        i += 1;
        const next = inner[i]!;
        switch (next) {
          case "\\":
            out += "\\";
            break;
          case '"':
            out += '"';
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          default:
            out += `\\${next}`;
            break;
        }
        continue;
      }
      out += ch;
    }
    return out;
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  return value;
}

function parseInlineYamlList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(",")
    .map((part) => yamlUnquote(part.trim()))
    .filter((entry) => entry.length > 0);
}

export function parseVaultMarkdown(content: string): {
  readonly meta: Partial<VaultFrontmatter>;
  readonly body: string;
  readonly hasFrontmatter: boolean;
} {
  const normalized = content.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) {
    return { meta: {}, body: normalized, hasFrontmatter: false };
  }
  const rest = normalized.slice("---\n".length);
  let endIdx = rest.indexOf("\n---\n");
  let endLen = "\n---\n".length;
  if (endIdx < 0) {
    if (rest.endsWith("\n---")) {
      endIdx = rest.length - "\n---".length;
      endLen = "\n---".length;
    } else {
      return { meta: {}, body: normalized, hasFrontmatter: false };
    }
  }
  const header = rest.slice(0, endIdx);
  const body = rest.slice(endIdx + endLen).replace(/^\n+/u, "");
  const meta: {
    title?: string;
    collection?: string;
    page_key?: string;
    document_id?: string;
    version_id?: string;
    sha256?: string;
    updated_at?: string;
    tags?: string[];
  } = {};

  for (const rawLine of header.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const rawVal = line.slice(colon + 1).trim();
    const val = yamlUnquote(rawVal);
    switch (key) {
      case "title":
        meta.title = val;
        break;
      case "collection":
        meta.collection = val;
        break;
      case "linger_page_key":
        meta.page_key = val;
        break;
      case "linger_document_id":
        meta.document_id = val;
        break;
      case "linger_version_id":
        meta.version_id = val;
        break;
      case "linger_sha256":
        meta.sha256 = val;
        break;
      case "updated_at":
        meta.updated_at = val;
        break;
      case "tags":
        meta.tags = parseInlineYamlList(rawVal);
        break;
      default:
        break;
    }
  }
  return { meta, body, hasFrontmatter: true };
}

function replaceOutsideCodeFences(
  markdown: string,
  fn: (segment: string) => string,
): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let buf: string[] = [];
  let fenceChar: "`" | "~" | null = null;

  const flush = () => {
    if (buf.length === 0) return;
    out.push(...fn(buf.join("\n")).split("\n"));
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceChar === null) {
      if (trimmed.startsWith("```")) {
        flush();
        fenceChar = "`";
        out.push(line);
      } else if (trimmed.startsWith("~~~")) {
        flush();
        fenceChar = "~";
        out.push(line);
      } else {
        buf.push(line);
      }
    } else {
      out.push(line);
      if (
        (fenceChar === "`" && trimmed.startsWith("```")) ||
        (fenceChar === "~" && trimmed.startsWith("~~~"))
      ) {
        fenceChar = null;
      }
    }
  }
  flush();
  return out.join("\n");
}

function replaceOutsideInlineCode(
  text: string,
  fn: (chunk: string) => string,
): string {
  if (!text.includes("`")) return fn(text);
  let out = "";
  let i = 0;
  let last = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    if (i > last) {
      out += fn(text.slice(last, i));
    }
    const tickStart = i;
    while (i < text.length && text[i] === "`") {
      i += 1;
    }
    const delim = text.slice(tickStart, i);
    const closeIdx = text.indexOf(delim, i);
    if (closeIdx < 0) {
      out += text.slice(tickStart);
      return out;
    }
    const end = closeIdx + delim.length;
    out += text.slice(tickStart, end);
    i = end;
    last = end;
  }
  if (last < text.length) {
    out += fn(text.slice(last));
  }
  return out;
}

function resolveRelativePageKey(
  currentPageKey: string,
  rawHref: string,
): { readonly resolved: string; readonly anchor: string } | null {
  let href = rawHref.trim();
  if (
    !href ||
    href.startsWith("#") ||
    href.startsWith("/") ||
    href.includes("://") ||
    href.toLowerCase().startsWith("mailto:")
  ) {
    return null;
  }
  let anchor = "";
  const hashIdx = href.indexOf("#");
  if (hashIdx >= 0) {
    anchor = href.slice(hashIdx);
    href = href.slice(0, hashIdx);
  }
  if (!href.toLowerCase().endsWith(".md")) {
    return null;
  }
  const baseDir = path.posix.dirname(
    currentPageKey.trim().replace(/^\/+/u, ""),
  );
  const joined = path.posix.normalize(
    baseDir === "." ? href : path.posix.join(baseDir, href),
  );
  if (joined === "." || joined.startsWith("../") || joined.startsWith("/")) {
    return null;
  }
  return { resolved: joined, anchor };
}

function relativeMarkdownPath(fromPageKey: string, toPageKey: string): string {
  const fromDir = path.posix.dirname(fromPageKey.trim().replace(/^\/+/u, ""));
  const target = toPageKey.replace(/^\/+/u, "");
  if (fromDir === "." || fromDir === "") {
    return target;
  }
  return path.posix.relative(fromDir, target);
}

/**
 * Converts relative internal Wiki Markdown links into Obsidian `[[target|alias]]`
 * syntax while preserving code fences, inline code, images, external links, and anchors.
 */
export function markdownLinksToObsidian(
  markdown: string,
  currentPageKey: string,
): string {
  return replaceOutsideCodeFences(markdown, (segment) =>
    replaceOutsideInlineCode(segment, (chunk) =>
      chunk.replace(
        MD_LINK_RE,
        (match, bang: string, label: string, href: string) => {
          if (bang === "!") return match;
          const targetInfo = resolveRelativePageKey(currentPageKey, href);
          if (!targetInfo) return match;
          const target = targetInfo.resolved.replace(/\.md$/iu, "");
          const base = path.posix.basename(target);
          if (base.toLowerCase() === label.toLowerCase()) {
            return `[[${target}${targetInfo.anchor}]]`;
          }
          return `[[${target}${targetInfo.anchor}|${label}]]`;
        },
      ),
    ),
  );
}

/**
 * Converts Obsidian `[[target#anchor|alias]]` wikilinks back into canonical
 * relative Markdown links for Personal Wiki reconciliation.
 */
export function obsidianLinksToMarkdown(
  markdown: string,
  currentPageKey: string,
): string {
  return replaceOutsideCodeFences(markdown, (segment) =>
    replaceOutsideInlineCode(segment, (chunk) =>
      chunk.replace(
        OBSIDIAN_LINK_RE,
        (
          match,
          rawTarget: string,
          anchor: string | undefined,
          alias: string | undefined,
        ) => {
          const trimmedTarget = rawTarget.trim();
          if (!trimmedTarget || trimmedTarget.includes("://")) return match;
          let targetKey = trimmedTarget.replace(/^\/+/u, "");
          if (!targetKey.toLowerCase().endsWith(".md")) {
            targetKey += ".md";
          }
          const rel = relativeMarkdownPath(currentPageKey, targetKey);
          const label =
            alias?.trim() ||
            path.posix.basename(targetKey).replace(/\.md$/iu, "");
          return `[${label}](${rel}${anchor ?? ""})`;
        },
      ),
    ),
  );
}

export function renderVaultMarkdown(
  meta: VaultFrontmatter,
  markdown: string,
  obsidian: boolean,
): string {
  const normalized = markdown.replaceAll("\r\n", "\n");
  const parsed = parseVaultMarkdown(normalized);
  let body = parsed.hasFrontmatter ? parsed.body : normalized;
  if (obsidian) {
    body = markdownLinksToObsidian(body, meta.page_key);
  }
  const tags =
    meta.tags && meta.tags.length > 0
      ? meta.tags
      : meta.collection
        ? ["lingerx-wiki", meta.collection]
        : ["lingerx-wiki"];

  const headerLines = [
    "---",
    `title: ${yamlQuote(meta.title)}`,
    `collection: ${yamlQuote(meta.collection)}`,
    `linger_page_key: ${yamlQuote(meta.page_key)}`,
    `linger_document_id: ${yamlQuote(meta.document_id)}`,
    `linger_version_id: ${yamlQuote(meta.version_id)}`,
    `linger_sha256: ${yamlQuote(meta.sha256)}`,
  ];
  if (meta.updated_at) {
    headerLines.push(`updated_at: ${yamlQuote(meta.updated_at)}`);
  }
  headerLines.push(`tags: [${tags.map(yamlQuote).join(", ")}]`);
  headerLines.push("---");

  const trimmedBody = body.replace(/^\n+/u, "");
  const suffix = trimmedBody.endsWith("\n") ? "" : "\n";
  return `${headerLines.join("\n")}\n\n${trimmedBody}${suffix}`;
}

export function canonicalizeLocalVaultBody(
  rawFileContent: string,
  pageKey: string,
  convertObsidianLinks: boolean,
): {
  readonly meta: Partial<VaultFrontmatter>;
  readonly canonicalMarkdown: string;
  readonly canonicalSha256: string;
  readonly fileSha256: string;
} {
  const normalized = rawFileContent.replaceAll("\r\n", "\n");
  const parsed = parseVaultMarkdown(normalized);
  const body = convertObsidianLinks
    ? obsidianLinksToMarkdown(parsed.body, pageKey)
    : parsed.body;
  return {
    meta: parsed.meta,
    canonicalMarkdown: body,
    canonicalSha256: sha256Hex(body),
    fileSha256: sha256Hex(normalized),
  };
}

/**
 * Secondary client-side defense-in-depth secret scanner (never includes raw secret text).
 */
export function scanTextForPotentialSecrets(
  file: string,
  content: string,
): readonly LocalSecretFinding[] {
  const findings: LocalSecretFinding[] = [];
  const seen = new Set<string>();
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx]!;
    const lineNo = idx + 1;
    for (const rule of CLIENT_SECRET_RULES) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(lineText)) !== null) {
        const col = match.index + 1;
        const key = `${file}:${lineNo}:${col}:${rule.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          file,
          line: lineNo,
          column: col,
          rule: rule.name,
          severity: rule.severity,
          masked_location: `${file}:${lineNo}:${col} [redacted ${match[0].length} chars]`,
        });
      }
    }
  }
  return findings;
}

/**
 * Classifies one page's 3-way sync state across manifest baseline, remote page,
 * and local file without overwriting unmerged modifications.
 */
export function classifyVaultSyncPage(input: {
  readonly manifest?: VaultManifestEntry;
  readonly remote?: { readonly version_id: string; readonly sha256: string };
  readonly local?: {
    readonly fileSha256: string;
    readonly canonicalSha256: string;
  };
}): ThreeWayStatus {
  const { manifest, remote, local } = input;
  if (!manifest) {
    if (remote && !local) return "export_new";
    if (!remote && local) return "pull_new";
    if (remote && local) {
      return local.canonicalSha256 === remote.sha256 ? "unchanged" : "conflict";
    }
    return "unchanged";
  }

  const remoteChanged =
    remote !== undefined &&
    remote.sha256 !== manifest.remote_sha256 &&
    remote.version_id !== manifest.remote_version_id
      ? true
      : remote !== undefined && remote.sha256 !== manifest.remote_sha256;
  const localChanged =
    local !== undefined &&
    local.fileSha256 !== manifest.local_file_sha256 &&
    local.canonicalSha256 !== manifest.remote_sha256;

  if (!remote && !local) return "unchanged";
  if (!remote && local) {
    return localChanged ? "conflict" : "remote_deleted";
  }
  if (remote && !local) {
    return remoteChanged ? "conflict" : "local_deleted";
  }
  if (!remoteChanged && !localChanged) return "unchanged";
  if (remoteChanged && !localChanged) return "export_update";
  if (!remoteChanged && localChanged) return "pull_update";
  return local!.canonicalSha256 === remote!.sha256 ? "unchanged" : "conflict";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseVaultManifestEntry(
  key: string,
  value: unknown,
  manifestPath: string,
): VaultManifestEntry {
  if (
    key === "__proto__" ||
    key === "constructor" ||
    key === "prototype" ||
    !isPlainRecord(value)
  ) {
    throw new CliError(
      "invalid_input",
      `Unsupported vault manifest format in ${manifestPath}`,
    );
  }
  const safeKey = validateVaultPageKey(key);
  const {
    document_id,
    page_key,
    title,
    collection,
    remote_version_id,
    remote_sha256,
    local_file_sha256,
    link_format,
    synced_at,
  } = value;
  if (
    typeof document_id !== "string" ||
    typeof page_key !== "string" ||
    typeof title !== "string" ||
    typeof collection !== "string" ||
    typeof remote_version_id !== "string" ||
    typeof remote_sha256 !== "string" ||
    typeof local_file_sha256 !== "string" ||
    typeof synced_at !== "string"
  ) {
    throw new CliError(
      "invalid_input",
      `Unsupported vault manifest format in ${manifestPath}`,
    );
  }
  return {
    document_id,
    page_key: validateVaultPageKey(page_key || safeKey),
    title,
    collection,
    remote_version_id,
    remote_sha256,
    local_file_sha256,
    link_format: link_format === "obsidian" ? "obsidian" : "markdown",
    synced_at,
  };
}

export async function readVaultManifest(
  rootDir: string,
): Promise<VaultManifest | null> {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = path.join(resolvedRoot, VAULT_MANIFEST_FILENAME);
  let rootInfo;
  try {
    rootInfo = await lstat(resolvedRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new CliError(
      "invalid_input",
      `Refusing to read vault manifest from symbolic link or non-directory: ${resolvedRoot}.`,
    );
  }
  const canonicalRoot = await realpath(resolvedRoot);
  const canonicalManifest = path.join(canonicalRoot, VAULT_MANIFEST_FILENAME);
  let manifestInfo;
  try {
    manifestInfo = await lstat(canonicalManifest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    throw new CliError(
      "invalid_input",
      `Refusing to read symbolic link or special file at ${manifestPath}.`,
    );
  }
  let raw: string;
  try {
    const snapshot = await readExactHostFile(
      canonicalRoot,
      VAULT_MANIFEST_FILENAME,
      MAX_VAULT_MANIFEST_BYTES,
      new AbortController().signal,
    );
    raw = Buffer.from(snapshot.content).toString("utf8");
  } catch (error) {
    if (error instanceof ContextRuntimeFileError) {
      throw new CliError(
        "invalid_input",
        `Refusing to read invalid or oversized vault manifest at ${manifestPath}.`,
      );
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(
      "invalid_input",
      `Unsupported vault manifest format in ${manifestPath}`,
    );
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.schema_version !== VAULT_MANIFEST_SCHEMA_VERSION ||
    !isPlainRecord(parsed.pages)
  ) {
    throw new CliError(
      "invalid_input",
      `Unsupported vault manifest format in ${manifestPath}`,
    );
  }
  const pages: Record<string, VaultManifestEntry> = {};
  for (const [key, entry] of Object.entries(parsed.pages)) {
    const validated = parseVaultManifestEntry(key, entry, manifestPath);
    pages[validated.page_key] = validated;
  }
  return {
    schema_version: VAULT_MANIFEST_SCHEMA_VERSION,
    wiki_revision_id:
      typeof parsed.wiki_revision_id === "string"
        ? parsed.wiki_revision_id
        : "",
    link_format: parsed.link_format === "obsidian" ? "obsidian" : "markdown",
    updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
    pages,
  };
}

export async function readVaultMarkdownFile(
  rootDir: string,
  pageKey: string,
): Promise<string> {
  const safeKey = validateVaultPageKey(pageKey);
  const resolvedRoot = path.resolve(rootDir);
  const rootInfo = await lstat(resolvedRoot).catch(() => undefined);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new CliError(
      "invalid_input",
      `Refusing to read vault file from symbolic link or non-directory: ${resolvedRoot}.`,
    );
  }
  const canonicalRoot = await realpath(resolvedRoot);
  try {
    const snapshot = await readExactHostFile(
      canonicalRoot,
      safeKey,
      MAX_VAULT_MARKDOWN_BYTES,
      new AbortController().signal,
    );
    return Buffer.from(snapshot.content).toString("utf8");
  } catch (error) {
    if (error instanceof ContextRuntimeFileError) {
      throw new CliError(
        "invalid_input",
        `Refusing to read symbolic link, special, or oversized vault file: ${safeKey}.`,
      );
    }
    throw error;
  }
}

export async function writeFileAtomic(
  targetPath: string,
  content: string,
  options?: { readonly rootDir?: string; readonly cwd?: string },
): Promise<void> {
  const resolvedTarget = path.resolve(targetPath);
  const rootDir = options?.rootDir ?? path.dirname(resolvedTarget);
  await writeProtectedFileNoFollow({
    rootDir,
    targetPath: resolvedTarget,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
    content,
    force: true,
    rejectSymlinkAncestors: true,
    writeErrorMessage: (file) => `Could not write Wiki vault file to ${file}.`,
  });
}

export async function writeVaultManifest(
  rootDir: string,
  manifest: VaultManifest,
  options?: { readonly cwd?: string },
): Promise<void> {
  const resolvedRoot = path.resolve(rootDir);
  const manifestPath = path.join(resolvedRoot, VAULT_MANIFEST_FILENAME);
  const sortedPages: Record<string, VaultManifestEntry> = {};
  for (const key of Object.keys(manifest.pages).sort()) {
    sortedPages[key] = manifest.pages[key]!;
  }
  const ordered: VaultManifest = {
    schema_version: VAULT_MANIFEST_SCHEMA_VERSION,
    wiki_revision_id: manifest.wiki_revision_id,
    link_format: manifest.link_format,
    updated_at: manifest.updated_at,
    pages: sortedPages,
  };
  await writeFileAtomic(manifestPath, `${JSON.stringify(ordered, null, 2)}\n`, {
    rootDir: resolvedRoot,
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
}

/**
 * Recursively discovers regular `.md` files inside rootDir, skipping dot-entries
 * (`.git`, `.obsidian`, `.linger-wiki-sync.json`) and symlinks.
 */
export async function discoverLocalMarkdownFiles(
  rootDir: string,
): Promise<readonly string[]> {
  const resolvedRoot = path.resolve(rootDir);
  try {
    const info = await lstat(resolvedRoot);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
  } catch {
    return [];
  }
  const keys: string[] = [];
  const walk = async (relDir: string): Promise<void> => {
    const absDir = relDir ? path.join(resolvedRoot, relDir) : resolvedRoot;
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const relPosix = relDir
        ? path.posix.join(relDir, entry.name)
        : entry.name;
      if (entry.isDirectory()) {
        await walk(relPosix);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        if (VALID_PAGE_KEY_RE.test(relPosix)) {
          keys.push(relPosix);
        }
      }
    }
  };
  await walk("");
  return keys.sort();
}
