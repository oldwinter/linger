import { displayText } from "./display-text.js";
import { isDryRunPlanResult, renderDryRunPlan } from "./dry-run-contract.js";

export type LibraryJson = Record<string, unknown>;

export const cleanLine = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

export function isRecord(value: unknown): value is LibraryJson {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatBytes(bytes: unknown): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 10 ? 1 : 2)} ${units[idx]!}`;
}

export function renderLibrarySearch(result: LibraryJson): string {
  const items = Array.isArray(result.items)
    ? result.items.filter(isRecord)
    : [];
  const lines = [`Library search results: shown=${items.length}`];
  if (items.length === 0) {
    lines.push("No accessible Library Documents matched your query.");
  } else {
    for (const item of items) {
      const owner = isRecord(item.owner)
        ? cleanLine(item.owner.display_name)
        : "";
      lines.push(
        `- ${cleanLine(item.id)}  ${cleanLine(item.title)}  [${cleanLine(item.format)}]  ${formatBytes(item.size_bytes)}  owner=${owner}  updated=${cleanLine(item.updated_at)}`,
      );
      if (
        isRecord(item.search_match) &&
        typeof item.search_match.body_snippet === "string" &&
        item.search_match.body_snippet.trim()
      ) {
        lines.push(`  snippet: ${cleanLine(item.search_match.body_snippet)}`);
      }
    }
  }
  if (
    result.has_more === true &&
    typeof result.next_cursor === "string" &&
    result.next_cursor
  ) {
    lines.push(`Next cursor: ${cleanLine(result.next_cursor)}`);
  }
  return lines.join("\n");
}

export function renderLibraryStorage(result: LibraryJson): string {
  const owned = isRecord(result.owned) ? result.owned : {};
  const shared = isRecord(result.shared) ? result.shared : {};
  const topDocs = Array.isArray(result.top_large_documents)
    ? result.top_large_documents.filter(isRecord)
    : [];
  const byOwner = Array.isArray(result.by_owner)
    ? result.by_owner.filter(isRecord)
    : [];
  const lines = [
    `Library Storage Summary:`,
    `Active: docs=${cleanLine(result.active_documents_count)}  logical=${formatBytes(result.active_logical_bytes)}  unique=${formatBytes(result.active_unique_bytes)}`,
    `Owned: docs=${cleanLine(owned.documents_count)}  logical=${formatBytes(owned.logical_bytes)}  unique=${formatBytes(owned.unique_bytes)}`,
    `Shared: docs=${cleanLine(shared.documents_count)}  logical=${formatBytes(shared.logical_bytes)}  unique=${formatBytes(shared.unique_bytes)}`,
    `Trash: docs=${cleanLine(result.trash_documents_count)}  reclaimable=${formatBytes(result.trash_reclaimable_bytes)}  logical=${formatBytes(result.trash_logical_bytes)}  snapshot=${cleanLine(result.trash_snapshot_token)}`,
  ];
  if (topDocs.length > 0) {
    lines.push("Top large documents:");
    for (const doc of topDocs) {
      lines.push(
        `- ${cleanLine(doc.id)}  ${cleanLine(doc.title)}  [${cleanLine(doc.scope)}]  ${formatBytes(doc.size_bytes)}`,
      );
    }
  }
  if (byOwner.length > 0) {
    lines.push("By owner:");
    for (const entry of byOwner) {
      const owner = isRecord(entry.owner) ? entry.owner : {};
      lines.push(
        `- ${cleanLine(owner.display_name)} (${cleanLine(entry.scope)}): docs=${cleanLine(entry.documents_count)}  unique=${formatBytes(entry.unique_bytes)}`,
      );
    }
  }
  return lines.join("\n");
}

export function renderLibraryTrashList(result: LibraryJson): string {
  const items = Array.isArray(result.items)
    ? result.items.filter(isRecord)
    : [];
  const totalCount =
    typeof result.total_count === "number" &&
    Number.isFinite(result.total_count)
      ? Math.max(0, Math.trunc(result.total_count))
      : 0;
  const lines = [
    `Library Trash: total=${cleanLine(result.total_count)}  reclaimable=${formatBytes(result.reclaimable_bytes)}  logical=${formatBytes(result.logical_bytes)}  snapshot=${cleanLine(result.snapshot_token)}`,
  ];
  if (items.length === 0) {
    if (totalCount === 0) {
      lines.push("Library Trash is empty.");
    } else {
      lines.push(
        `No trashed Documents on this page (total in Library Trash: ${totalCount}).`,
      );
    }
  } else {
    for (const item of items) {
      const owner = isRecord(item.owner)
        ? cleanLine(item.owner.display_name)
        : "";
      lines.push(
        `- ${cleanLine(item.id)}  ${cleanLine(item.title)}  [${cleanLine(item.format)}]  ${formatBytes(item.size_bytes)}  owner=${owner}  trashed=${cleanLine(item.trashed_at)}`,
      );
    }
  }
  if (
    result.has_more === true &&
    typeof result.next_cursor === "string" &&
    result.next_cursor
  ) {
    lines.push(`Next cursor: ${cleanLine(result.next_cursor)}`);
  }
  return lines.join("\n");
}

export function renderLibraryTrashMove(result: LibraryJson): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, { command: ["docs", "trash", "move"] });
  }
  const succeeded = Array.isArray(result.succeeded)
    ? result.succeeded.length
    : 0;
  const alreadyTrashed = Array.isArray(result.already_trashed)
    ? result.already_trashed.length
    : 0;
  const failed = Array.isArray(result.failed) ? result.failed.length : 0;
  if (succeeded === 0 && alreadyTrashed > 0) {
    return `No active Documents moved (${alreadyTrashed} already in Library Trash, ${failed} failed; no-op). State version: ${cleanLine(result.state_version)}`;
  }
  if (alreadyTrashed > 0) {
    return `Moved ${succeeded} Document(s) to Library Trash (${alreadyTrashed} already trashed, ${failed} failed). State version: ${cleanLine(result.state_version)}`;
  }
  return `Moved ${succeeded} Document(s) to Library Trash (${failed} failed). State version: ${cleanLine(result.state_version)}`;
}

export function renderLibraryTrashRestore(result: LibraryJson): string {
  if (isDryRunPlanResult(result)) {
    return renderDryRunPlan(result, {
      command: ["docs", "trash", "restore"],
    });
  }
  return result.restored === true
    ? `Restored Library Document ${cleanLine(result.document_id)} to active status. State version: ${cleanLine(result.state_version)}`
    : `Library Document ${cleanLine(result.document_id)} was already active. State version: ${cleanLine(result.state_version)}`;
}
