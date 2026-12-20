import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  compare,
  digest,
  targetConflict,
  type Citation,
  type Delta,
  type Note,
  type Publication,
  type Scope,
  type Target,
} from "./model";
import { readNote, readPublication, ReadFailure, verifyScope } from "./read";
import { listCitations } from "./storage";

export interface Review {
  item: Citation;
  publication?: Publication;
  conflict?: boolean;
  error?: unknown;
  delta?: Delta;
  fingerprint?: string;
}

export async function scan(
  client: TeamHubClient,
  scope: Scope,
  target: Target | undefined,
  signal: AbortSignal,
): Promise<Review[]> {
  await verifyScope(client, scope, signal);
  const rows = await listCitations(scope);
  const notes = new Map<string, Promise<Note>>();
  const publications = new Map<string, Promise<Publication>>();
  const result: Review[] = [];
  // A check reads each selected file and destination once. Keep I/O bounded
  // even when the same passage supports a long series of reports.
  for (const item of rows) {
    if (
      target &&
      (target.id !== item.target.id || target.kind !== item.target.kind)
    )
      continue;
    signal.throwIfAborted();
    const sourceKey = JSON.stringify([
      item.source.vaultId,
      item.source.relativePath,
    ]);
    const targetKey = JSON.stringify([item.target.kind, item.target.id]);
    const review: Review = { item };
    try {
      const publication =
        publications.get(targetKey) ??
        readPublication(client, scope, item.target, signal);
      publications.set(targetKey, publication);
      review.publication = await publication;
      review.conflict = targetConflict(item, review.publication);
      const source =
        notes.get(sourceKey) ?? readNote(scope, item.source, signal);
      notes.set(sourceKey, source);
      const delta = compare(item.current, await source);
      review.delta = delta;
      if (delta.kind === "changed")
        review.fingerprint = digest(delta.passage.text);
      if (delta.kind === "unresolved")
        review.fingerprint = (await source).version;
    } catch (error) {
      signal.throwIfAborted();
      review.error = error;
      if (
        review.publication &&
        error instanceof ReadFailure &&
        error.reason === "missing"
      ) {
        review.fingerprint = "missing";
      }
    }
    result.push(review);
  }
  return result.sort((a, b) => priority(a) - priority(b));
}

function priority(row: Review) {
  if (row.conflict || (row.error && !row.fingerprint)) return 0;
  if (row.fingerprint) return row.item.deferred === row.fingerprint ? 3 : 1;
  return 2;
}
