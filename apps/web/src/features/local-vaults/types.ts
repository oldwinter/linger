export type LocalVaultAccessMode = "read_only" | "append_inbox";

export interface LocalVaultStatus {
  readonly vault_id: string;
  readonly tenant_id?: string;
  readonly owner_actor_id?: string;
  readonly root_path?: string;
  readonly label: string;
  readonly vault_name: string;
  readonly is_obsidian_vault: boolean;
  readonly access_mode: LocalVaultAccessMode;
  readonly writable_subpath?: string;
  readonly status: string;
  readonly note_count: number;
  readonly chunk_count: number;
  readonly link_count: number;
  readonly tag_count: number;
  readonly index_size_bytes: number;
  readonly indexed_at?: string;
  readonly last_error?: string;
  readonly watcher_mode: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export type LocalVaultSearchMode = "all" | "filename" | "content";

export interface LocalVaultSearchHit {
  readonly matchKind?: "filename" | "content" | "both";
  readonly vault_id: string;
  readonly vault_name: string;
  readonly is_obsidian_vault: boolean;
  readonly rel_path: string;
  readonly title: string;
  readonly heading_path?: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly snippet: string;
  readonly tags?: readonly string[];
  readonly score: number;
}

export interface LocalVaultSearchResult {
  readonly contentIndexState?:
    | "ready"
    | "disabled"
    | "unavailable"
    | "unindexed";
  readonly degraded?: boolean;
  readonly searchedScope?:
    | "all"
    | "content"
    | "filename_only"
    | "none"
    | "partial";
  readonly query: string;
  readonly total_hits: number;
  readonly duration_ms: number;
  readonly hits: readonly LocalVaultSearchHit[];
}

export interface LocalVaultReindexItem {
  readonly vault_id: string;
  readonly vault_name: string;
  readonly files_scanned: number;
  readonly files_indexed: number;
  readonly files_skipped: number;
  readonly files_removed: number;
  readonly note_count: number;
  readonly chunk_count: number;
  readonly link_count: number;
  readonly duration_ms: number;
  readonly indexed_at: string;
}

export interface LocalVaultCitation {
  readonly vaultId: string;
  readonly relativePath: string;
  readonly heading?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly rawMarker: string;
}

export interface LocalVaultCliStatus {
  readonly supported: boolean;
  readonly installed: boolean;
  readonly targetDir: string;
  readonly lingerPath: string;
  readonly lingerxPath: string;
  readonly daemonPath: string;
  readonly onPath: boolean;
  readonly shellSnippet: string;
}

export type DeepLinkSettingsSection =
  | "general"
  | "models"
  | "privacy-router"
  | "modules"
  | "airgap"
  | "recovery"
  | "knowledge-vaults"
  | "appearance"
  | "language"
  | "about"
  | "shortcuts"
  | "mobile"
  | "voice"
  | "computers"
  | "workspaces"
  | "mcp"
  | "tools";

export type DesktopDeepLinkEvent =
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "open";
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "agent";
      readonly agentRef: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "ask";
      readonly agentRef?: string;
      readonly prompt?: string;
      readonly vaultId?: string;
      readonly vaultName?: string;
      readonly vaultLabel?: string;
      readonly relativePath?: string;
      readonly isObsidianVault?: boolean;
      readonly prefillOnly: true;
      readonly ignoredAutoSend?: boolean;
      readonly blockedFileReason?: string;
      readonly blockedFileRaw?: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "vault";
      readonly vaultId: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "settings";
      readonly section: DeepLinkSettingsSection;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "airgap";
      readonly action: "status" | "on" | "off" | "toggle";
      readonly requiresConfirmation: boolean;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "room";
      readonly roomId: string;
      readonly messageId?: string;
      readonly receivedAt: string;
    }
  | {
      readonly id: string;
      readonly scheme: "linger" | "lingerx";
      readonly kind: "pair";
      readonly rawUri: string;
      readonly receivedAt: string;
    };

export interface DeepLinkAskPrefill {
  readonly id: string;
  readonly roomId?: string;
  readonly agentRef?: string;
  readonly prompt: string;
  readonly vaultId?: string;
  readonly vaultName?: string;
  readonly vaultLabel?: string;
  readonly relativePath?: string;
  readonly isObsidianVault?: boolean;
  readonly prefillOnly: true;
  readonly ignoredAutoSend?: boolean;
  readonly blockedFileReason?: string;
  readonly blockedFileRaw?: string;
  readonly receivedAt: string;
}

export interface DeepLinkAirgapConfirmation {
  readonly id: string;
  readonly action: "off" | "toggle";
  readonly receivedAt: string;
}

// Matches vault citation markers with vault id, relative path, optional heading, and line range.
const VAULT_CITATION_RE =
  /\[vault:(lvlt_[A-Za-z0-9_-]{8,64})\|([^|\r\n\]#]+?)(?:#([^|\r\n\]]+))?(?:\|L(\d+)(?:-L?(\d+))?)?\]/g;

/**
 * Extracts validated local vault citations emitted by Helpers in markdown replies.
 * Rejects traversal segments (`..`) or absolute paths fail-closed.
 */
export function parseVaultCitations(markdown: string): LocalVaultCitation[] {
  if (!markdown || !markdown.includes("[vault:lvlt_")) return [];
  const results: LocalVaultCitation[] = [];
  const seen = new Set<string>();
  VAULT_CITATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VAULT_CITATION_RE.exec(markdown)) !== null) {
    const vaultId = match[1]?.trim() ?? "";
    const rawRel = match[2]?.trim().replaceAll("\\", "/") ?? "";
    const heading = match[3]?.trim() || undefined;
    const startLine = match[4] ? Number.parseInt(match[4], 10) : undefined;
    const endLine = match[5] ? Number.parseInt(match[5], 10) : startLine;
    if (
      !vaultId ||
      !rawRel ||
      rawRel.startsWith("/") ||
      rawRel.split("/").includes("..")
    ) {
      continue;
    }
    const dedupeKey = `${vaultId}|${rawRel}|${heading ?? ""}|${String(startLine ?? "")}-${String(endLine ?? "")}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push({
      vaultId,
      relativePath: rawRel,
      ...(heading ? { heading } : {}),
      ...(Number.isFinite(startLine) ? { startLine } : {}),
      ...(Number.isFinite(endLine) ? { endLine } : {}),
      rawMarker: match[0],
    });
    if (results.length >= 20) break;
  }
  return results;
}

/** Builds a clean `linger://` URI for copying from UI surfaces. */
export function buildLingerVaultDeepLink(vaultId: string): string {
  return `linger://vault/${encodeURIComponent(vaultId)}`;
}

export function buildLingerAgentDeepLink(agentSlugOrId: string): string {
  return `linger://agent/${encodeURIComponent(agentSlugOrId)}`;
}

export function buildLingerAskDeepLink(options: {
  readonly agent?: string;
  readonly prompt?: string;
  readonly vault?: string;
  readonly file?: string;
}): string {
  const params = new URLSearchParams();
  if (options.agent?.trim()) params.set("agent", options.agent.trim());
  if (options.prompt?.trim()) params.set("q", options.prompt.trim());
  if (options.vault?.trim()) params.set("vault", options.vault.trim());
  if (options.file?.trim()) params.set("file", options.file.trim());
  const qs = params.toString();
  return qs ? `linger://ask?${qs}` : "linger://open";
}

/** Maps a validated `linger://settings/<section>` key to a tenant Settings route. */
export function resolveSettingsSectionPath(
  tenantId: string,
  section: DeepLinkSettingsSection,
): string {
  const base = `/t/${encodeURIComponent(tenantId)}/settings`;
  switch (section) {
    case "recovery":
      return `${base}/recovery`;
    case "modules":
      return `${base}/modules`;
    case "airgap":
      return `${base}/system?tab=network`;
    case "knowledge-vaults":
      return `${base}/knowledge-vaults`;
    case "appearance":
    case "language":
      return `${base}/general`;
    case "mobile":
      return `${base}/phones`;
    case "workspaces":
      return `${base}/computers`;
    case "mcp":
      return `${base}/mcp`;
    case "tools":
      return `${base}/tools`;
    default:
      return `${base}/${section}`;
  }
}

export const VAULT_LINE_CHIP_CLASS =
  "rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground";

export function vaultStatusBadgeClass(
  emphasized: boolean,
  mutedFallback = false,
): string {
  const base =
    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";
  if (emphasized) {
    return `${base} border-primary bg-secondary text-foreground`;
  }
  return mutedFallback
    ? `${base} border-border bg-muted text-muted-foreground`
    : `${base} border-border bg-background text-muted-foreground`;
}
