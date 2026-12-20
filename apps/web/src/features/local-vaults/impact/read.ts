import { reportDate } from "@/features/memory/wiki-period-reports";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { wikiPageKey } from "@/features/wiki/wiki-display-state";
import { desktopLocalVaults } from "../desktop-bridge";
import {
  compare,
  digest,
  paragraphs,
  targetConflict,
  type Citation,
  type Note,
  type Publication,
  type Scope,
  type Source,
  type Target,
} from "./model";
import { CitationConflict, saveCitation } from "./storage";

export class ReadFailure extends Error {
  constructor(
    readonly reason: "denied" | "missing" | "tooLarge" | "unavailable",
  ) {
    super(reason);
  }
}

export async function verifyScope(
  client: TeamHubClient,
  scope: Scope,
  signal: AbortSignal,
) {
  const me = await teamHubData(client.api.GET("/v0/me", { signal }));
  if (
    me.account?.id !== scope.accountId ||
    !(
      Array.isArray(me.actors) &&
      me.actors.some(
        (actor) =>
          actor.tenant_id === scope.tenantId && actor.id === scope.actorId,
      )
    )
  ) {
    throw new ReadFailure("denied");
  }
}

export async function readNote(
  scope: Scope,
  source: Source,
  signal: AbortSignal,
): Promise<Note> {
  const desktop = desktopLocalVaults();
  if (!desktop?.readSource) throw new ReadFailure("denied");
  signal.throwIfAborted();
  const { tenantId, actorId } = scope;
  const note = await desktop.readSource({
    tenantId,
    actorId,
    vaultId: source.vaultId,
    relativePath: source.relativePath,
  });
  signal.throwIfAborted();
  if (note.status !== "ok") throw new ReadFailure(note.status);
  return {
    vaultId: source.vaultId,
    relativePath: source.relativePath,
    version: digest(note.content),
    passages: paragraphs(note.content),
  };
}

export async function readPublication(
  client: TeamHubClient,
  scope: Scope,
  target: Target,
  signal: AbortSignal,
): Promise<Publication> {
  const { tenantId } = scope;
  const { id, kind } = target;
  if (kind !== "wiki") {
    const entry = await teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/memory/{entryId}", {
        params: { path: { tenantId, entryId: id } },
        signal,
      }),
    );
    const day = reportDate(entry);
    if (!day || entry.id !== id || entry.kind !== kind)
      throw new ReadFailure("denied");
    const content = entry.content || entry.summary;
    return {
      id,
      kind,
      title: entry.title,
      day,
      version: digest(JSON.stringify([entry.updated_at, content])),
      locked: false,
      passages: paragraphs(content),
    };
  }
  const document = await teamHubData(
    client.api.GET("/v0/documents/{documentId}", {
      params: { path: { documentId: id } },
      signal,
    }),
  );
  const binding = (Array.isArray(document.from) ? document.from : []).find(
    (item) => item.binding_kind === "wiki_page",
  );
  const version = document.current_version;
  if (
    document.id !== id ||
    document.tenant_id !== tenantId ||
    document.status !== "active" ||
    !document.capabilities?.read ||
    !binding?.page_key ||
    !version
  )
    throw new ReadFailure("denied");
  const pageKey = wikiPageKey(binding.page_key).toLowerCase();
  const [annotations, display, content] = await Promise.all([
    teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/personal-wiki/annotations", {
        params: { path: { tenantId }, query: { page_key: pageKey } },
        signal,
      }),
    ),
    teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/personal-wiki/display-states", {
        params: { path: { tenantId } },
        signal,
      }),
    ),
    client.downloadDocumentVersion(version.id, { signal }),
  ]);
  if (!content.sha256 || content.sha256 !== version.sha256)
    throw new CitationConflict();
  if (
    (Array.isArray(display.states) ? display.states : []).some(
      (state) => state.page_key === pageKey && state.state !== "keep",
    )
  ) {
    throw new ReadFailure("denied");
  }
  if (content.blob.size > 1024 * 1024) throw new ReadFailure("tooLarge");
  return {
    id,
    kind,
    title: document.title,
    version: version.id,
    locked: Array.isArray(annotations.items) && annotations.items.length > 0,
    passages: paragraphs(await content.blob.text()),
  };
}

export type Decision =
  | { kind: "accept"; text: string; version: string }
  | { kind: "undo" }
  | { kind: "track" };

// No publication or vault writes. Validate the currently signed-in actor,
// publication and mount again before committing even a local revision.
export async function commitDecision(
  client: TeamHubClient,
  scope: Scope,
  item: Citation,
  decision: Decision,
  signal: AbortSignal,
) {
  await verifyScope(client, scope, signal);
  const [publication, note] = await Promise.all([
    readPublication(client, scope, item.target, signal),
    readNote(scope, item.source, signal),
  ]);
  if (targetConflict(item, publication)) throw new CitationConflict();
  const change = compare(item.current, note);
  if (decision.kind === "track") {
    if (
      note.version !== item.current.sourceVersion ||
      change.kind !== "unchanged"
    )
      throw new CitationConflict();
    return saveCitation(scope, undefined, item, signal);
  }
  if (item.locked || publication.locked) throw new CitationConflict();
  if (decision.kind === "undo") {
    if (!item.previous) throw new CitationConflict();
    return saveCitation(
      scope,
      item,
      {
        ...item,
        current: item.previous,
        previous: undefined,
        deferred: undefined,
      },
      signal,
    );
  }
  if (
    change.kind !== "changed" ||
    note.version !== decision.version ||
    !decision.text.trim() ||
    decision.text.length > 4000
  )
    throw new CitationConflict();
  return saveCitation(
    scope,
    item,
    {
      ...item,
      previous: item.current,
      deferred: undefined,
      current: { ...change.next, revision: decision.text.trim() },
    },
    signal,
  );
}

export type Action =
  | Decision
  | { kind: "forget" | "defer" | "lock" | "resume"; fingerprint?: string };
export type Submit = (item: Citation, action: Action) => void;
