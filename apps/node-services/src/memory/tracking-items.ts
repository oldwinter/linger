import { localDateWindow, localTimeZone } from "./date.js";
// Memory reconciles authorized raw Sessions; TeamHub owns item mutations.
import { createHash } from "node:crypto";
import path from "node:path";
import { isRecord } from "@linger/service-kit";
import { createTeamHubTrackingItemClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";
import {
  normalizeNullableStringField,
  sanitizeStructuredOutput,
  sanitizeToolCallLeakText,
} from "../structured-output-sanitize.js";
import { loadAnotherMeSubjects } from "./collector.js";
import { readSafeTextFile } from "./fs-utils.js";
import { requestMemoryStructuredOutput } from "./llm.js";
import { promptRoot } from "./paths.js";
import { memoryLogger, writeMemoryLog } from "./run-telemetry.js";
import {
  loadPocketNote,
  pocketNoteSessionContent,
} from "./pocket-note-source.js";
import {
  SESSION_PATH_PATTERN,
  pocketNoteSessionPath,
} from "./session-source.js";
import {
  teamHubContentAccess,
  type TeamHubContentAccess,
} from "./teamhub-content.js";
import { teamHubFetch } from "./teamhub-transport.js";
import { sessionParts } from "./session-parts.js";

type S = components["schemas"];
export type TrackingItem = S["TrackingItem"];
export type TrackingItemCreate = S["TrackingItemCreate"];
export interface TrackingOwner {
  tenantId: string;
  ownerActorId: string;
}
export interface TrackingSession {
  path: string;
  content: string;
}
export interface TrackingItemStore {
  list(owner: TrackingOwner): Promise<TrackingItem[]>;
  apply(
    owner: TrackingOwner,
    changes: S["TrackingItemChanges"],
  ): Promise<S["TrackingItemResult"]>;
  /** Asks the Human's AnotherMe to plan Routines for these open items. */
  plan(owner: TrackingOwner, itemIds: readonly string[]): Promise<void>;
}
type Evidence = Pick<
  TrackingItem,
  "kind" | "content" | "due_at" | "due_text" | "source_ref"
>;
const fields = {
  kind: { type: "string", enum: ["todo", "question", "meeting"] },
  content: { type: "string", minLength: 1, maxLength: 200 },
  due_at: { type: ["string", "null"] },
  due_text: { type: ["string", "null"] },
  source_ref: { type: "string" },
};
const objectSchema = (properties: Record<string, object>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const arrayOf = (items: object) => ({ type: "array", maxItems: 200, items });
const TRACKING_EXTRACT_SCHEMA = objectSchema({
  create: arrayOf(objectSchema(fields)),
});
// Static schemas keep the prompt/tool prefix cacheable across pages and days;
// per-page ID and source_ref membership is enforced in validate callbacks.
const TRACKING_RECONCILE_SCHEMA = objectSchema({
  matched: arrayOf({ type: "string", minLength: 1 }),
  update: arrayOf(
    objectSchema({
      ...fields,
      source_ref: { type: "string", minLength: 1 },
      id: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["open", "done"] },
      deadline_changed: { type: "boolean" },
    }),
  ),
});
const TRACKING_RETRACT_SCHEMA = objectSchema({
  retract: arrayOf({ type: "string", minLength: 1 }),
});
function normalizeTrackingEntry(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const dueAt = normalizeNullableStringField(raw.due_at);
  const dueText = normalizeNullableStringField(raw.due_text);
  if (dueAt === raw.due_at && dueText === raw.due_text) return raw;
  return { ...raw, due_at: dueAt, due_text: dueText };
}

const TRACKING_DISPLAY_FIELD_PATTERN: Readonly<
  Record<"tracking_extract" | "tracking_reconcile", RegExp>
> = {
  tracking_extract: /^create\[\d+\]\.(?:content|due_text)$/u,
  tracking_reconcile: /^update\[\d+\]\.(?:content|due_text)$/u,
};

/** Strips leaked XML tool tags ONLY from display fields (`content`,
 * `due_text`) and coerces nullable placeholder strings on `due_at`/`due_text`
 * before schema checks. Control/ID/deletion fields (`id`, `status`, `kind`,
 * `source_ref`, `matched`, `retract`) are never sanitized. */
export function normalizeTrackingOutput(
  output: Record<string, unknown>,
  schemaName: "tracking_extract" | "tracking_reconcile" | "tracking_retract",
): Record<string, unknown> {
  if (schemaName === "tracking_retract") {
    return output;
  }
  const allowField = TRACKING_DISPLAY_FIELD_PATTERN[schemaName];
  const sanitized = sanitizeStructuredOutput(output, {
    shouldSanitize: ({ fieldPath }) => allowField.test(fieldPath),
  });
  if (sanitized.strippedCount > 0) {
    memoryLogger().log("warn", "memory.tool_call_leak_sanitized", {
      schemaName,
      strippedCount: sanitized.strippedCount,
      removedBytes: sanitized.removedBytes,
      affectedFields: sanitized.affectedFields,
      matchedTags: sanitized.matchedTags,
      matchedTagCounts: sanitized.matchedTagCounts,
    });
  }
  const cleaned = sanitized.value;
  if (schemaName === "tracking_extract" && Array.isArray(cleaned.create)) {
    return { ...cleaned, create: cleaned.create.map(normalizeTrackingEntry) };
  }
  if (schemaName === "tracking_reconcile" && Array.isArray(cleaned.update)) {
    return { ...cleaned, update: cleaned.update.map(normalizeTrackingEntry) };
  }
  return cleaned;
}

function evidence(
  value: Evidence,
  refs: Map<string, string>,
  date: string,
): S["TrackingItemFields"] {
  const source = refs.get(value.source_ref);
  if (!source) throw new Error("Unknown Tracking Item source");
  const content =
    typeof value.content === "string"
      ? sanitizeToolCallLeakText(value.content).text.trim()
      : "";
  if (
    !["todo", "question", "meeting"].includes(value.kind) ||
    !content ||
    [...content].length > 200
  )
    throw new Error(
      "Tracking Item content must be 1-200 characters with a valid kind",
    );
  const rawDueText = normalizeNullableStringField(
    typeof value.due_text === "string"
      ? sanitizeToolCallLeakText(value.due_text).text
      : value.due_text,
  );
  if (
    rawDueText !== null &&
    (typeof rawDueText !== "string" ||
      !rawDueText.trim() ||
      // Counted in characters like content, not UTF-16 code units.
      [...rawDueText].length > 500)
  )
    throw new Error("Invalid due_text");
  let due = normalizeNullableStringField(value.due_at);
  if (due !== null) {
    if (
      typeof due !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(due) ||
      !Number.isFinite(Date.parse(due)) ||
      // Date.parse rolls a day the month does not have into the next month.
      new Date(`${due.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !==
        due.slice(0, 10)
    )
      throw new Error("Tracking Item due_at is not an ISO time");
    due = new Date(due).toISOString();
  }
  return {
    kind: value.kind,
    content,
    due_at: due,
    due_text: rawDueText,
    source_ref: source,
    source_date: date,
    source_timezone: localTimeZone(),
  };
}
// Sends are evidence for the Agent to look up, never evidence of an outcome.
function promptItems(items: readonly TrackingItem[]) {
  return items.map(({ notified_message_ids: _ids, ...item }) => item);
}

// Revisit on the local monthly anniversary from month three onwards.
// Clamp the day for shorter months without treating a review as progress.
function dueForReview(item: TrackingItem, day: Date): boolean {
  if (
    item.status !== "open" ||
    item.routines.length ||
    (item.due_at && Date.parse(item.due_at) > day.getTime())
  )
    return false;
  const updated = new Date(item.updated_at);
  const months =
    12 * (day.getFullYear() - updated.getFullYear()) +
    day.getMonth() -
    updated.getMonth();
  const lastDay = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
  return months >= 3 && day.getDate() === Math.min(updated.getDate(), lastDay);
}

export async function updateTrackingItems(
  input: {
    owner: TrackingOwner;
    humanName: string;
    date: string;
    sessions: readonly TrackingSession[];
    /** Open items to delete with their Routines, left out of the comparison. */
    retract?: readonly TrackingItem[];
    /** Nightly maintenance reviews stale open items and prunes old completions. */
    prune?: boolean;
  },
  store: TrackingItemStore,
  request: typeof requestMemoryStructuredOutput = requestMemoryStructuredOutput,
): Promise<{
  created: number;
  updated: number;
  deleted: number;
  planned: number;
}> {
  // Retained completions prevent re-creation during reconciliation.
  const retracted = new Set(input.retract?.map((item) => item.id));
  const items = new Map(
    (await store.list(input.owner))
      .filter((item) => !retracted.has(item.id))
      .map((item) => [item.id, item]),
  );
  const creates = new Map<string, TrackingItemCreate>();
  const updates = new Map<string, S["TrackingItemUpdate"]>();
  const system = await readSafeTextFile(
    path.join(promptRoot, "tracking", "tracking-items.md"),
    { rootDir: promptRoot },
  );
  for (const part of sessionParts(input.sessions)) {
    const refs = new Map(part.map((s, i) => [`S${i + 1}`, s.path]));
    const context = {
      human: input.humanName,
      date: input.date,
      timezone: localTimeZone(),
      sessions: part.map((s, i) => ({
        source_ref: `S${i + 1}`,
        content: s.content,
      })),
    };
    const extracted = (await request({
      owner: input.owner,
      system,
      user: JSON.stringify({ ...context, phase: "extract" }),
      schemaName: "tracking_extract",
      schema: TRACKING_EXTRACT_SCHEMA,
      reasoningEffort: "low",
      normalize: (raw) => normalizeTrackingOutput(raw, "tracking_extract"),
      validate: (output) => {
        const create = output.create;
        if (!Array.isArray(create) || create.length > 200)
          return "create must be an array of at most 200 items";
        for (const entry of create as Evidence[]) {
          try {
            evidence(entry, refs, input.date);
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        }
        return undefined;
      },
    })) as { create: Evidence[] };
    if (!Array.isArray(extracted.create) || extracted.create.length > 200)
      throw new Error("Invalid Tracking Item extraction");
    const candidates = new Map(
      extracted.create.map((v, i) => [
        `C${i + 1}`,
        evidence(v, refs, input.date),
      ]),
    );
    // Order open items before done items. When there are no candidates, done
    // items cannot change status and are skipped completely. Every returned
    // done item participates when candidates remain so recovery after delayed
    // pruning does not recreate closed items, while trailing done-only pages
    // omit raw Sessions and stop once all candidates match.
    const openItems: TrackingItem[] = [];
    const doneItems: TrackingItem[] = [];
    for (const item of items.values()) {
      if (item.status === "done") doneItems.push(item);
      else openItems.push(item);
    }
    const existing =
      candidates.size > 0 ? [...openItems, ...doneItems] : openItems;
    for (let offset = 0; offset < existing.length; offset += 100) {
      const page = existing.slice(offset, offset + 100);
      const openIds = page
        .filter((item) => item.status !== "done")
        .map((item) => item.id);
      const doneOnlyPage = openIds.length === 0;
      if (doneOnlyPage && candidates.size === 0) break;
      const sessionRefs = new Set(refs.keys());
      const openIdSet = new Set(openIds);
      const candidateIds = new Set(candidates.keys());
      const pathRefs = new Map([...refs].map(([ref, path]) => [path, ref]));
      const reconcileContext = doneOnlyPage
        ? {
            human: context.human,
            date: context.date,
            timezone: context.timezone,
          }
        : context;
      const result = (await request({
        owner: input.owner,
        system,
        user: JSON.stringify({
          ...reconcileContext,
          phase: "reconcile",
          current_items: promptItems(page),
          candidates: [...candidates].map(([candidate_id, item]) => ({
            candidate_id,
            ...item,
            source_ref: pathRefs.get(item.source_ref) ?? item.source_ref,
          })),
        }),
        schemaName: "tracking_reconcile",
        schema: TRACKING_RECONCILE_SCHEMA,
        reasoningEffort: "low",
        normalize: (raw) => normalizeTrackingOutput(raw, "tracking_reconcile"),
        validate: (output) => {
          const matched = output.matched;
          const update = output.update;
          if (!Array.isArray(matched) || !Array.isArray(update))
            return "matched and update must be arrays";
          if (candidateIds.size === 0 && matched.length > 0)
            return "matched must be empty when there are no candidates";
          for (const id of matched) {
            if (typeof id !== "string" || !candidateIds.has(id))
              return `unknown matched candidate_id: ${String(id)}`;
          }
          if (update.length > 100) return "update exceeds page limit of 100";
          if (openIdSet.size === 0 && update.length > 0)
            return "update must be empty on a page with no open items";
          for (const entry of update as Array<
            Evidence & {
              id?: unknown;
              status?: unknown;
              deadline_changed?: unknown;
            }
          >) {
            if (typeof entry.id !== "string" || !openIdSet.has(entry.id))
              return `unknown or closed update id: ${String(entry.id)}`;
            if (entry.status !== "open" && entry.status !== "done")
              return `invalid status for ${entry.id}: ${String(entry.status)}`;
            if (
              typeof entry.source_ref !== "string" ||
              !sessionRefs.has(entry.source_ref)
            )
              return `unknown source_ref for ${entry.id}: ${String(entry.source_ref)}`;
            if (typeof entry.deadline_changed !== "boolean")
              return "deadline_changed must be a boolean";
            try {
              evidence(entry, refs, input.date);
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          }
          return undefined;
        },
      })) as {
        matched: string[];
        update: (Evidence & {
          id: string;
          status: "open" | "done";
          deadline_changed: boolean;
        })[];
      };
      if (
        !Array.isArray(result.matched) ||
        !Array.isArray(result.update) ||
        result.update.length > 100
      )
        throw new Error("Invalid Tracking Item reconciliation");
      for (const id of new Set(result.matched)) candidates.delete(id);
      const changed = new Set<string>();
      for (const update of result.update) {
        const original = page.find((item) => item.id === update.id);
        if (!original) throw new Error("Unknown Tracking Item update");
        if (update.status !== "open" && update.status !== "done")
          throw new Error("Invalid Tracking Item status");
        // A repeated update or a done item edit is ignored: done items are
        // never reopened or modified, and one reply must not fail the night.
        if (changed.has(update.id) || original.status === "done") continue;
        changed.add(update.id);
        const next = evidence(update, refs, input.date);
        const due = original.due_at
          ? new Date(original.due_at).toISOString()
          : null;
        // New evidence can advance progress without moving the promised date.
        // A vague period keeps the date and zone that give it meaning.
        if (!update.deadline_changed) {
          next.due_at = due;
          next.due_text = original.due_text;
          if (original.due_text && !original.due_at) {
            next.source_date = original.source_date;
            next.source_timezone = original.source_timezone;
          }
        }
        const samePeriod =
          next.due_text === null ||
          next.due_at !== null ||
          (original.source_date === next.source_date &&
            original.source_timezone === next.source_timezone);
        if (
          update.status === "open" &&
          original.content === next.content &&
          original.kind === next.kind &&
          original.due_text === next.due_text &&
          samePeriod &&
          due === next.due_at
        )
          continue;
        items.set(update.id, { ...original, ...next, status: update.status });
        const pending = creates.get(update.id);
        if (pending) {
          if (update.status === "done") creates.delete(update.id);
          else
            creates.set(update.id, {
              ...next,
              idempotency_key: pending.idempotency_key,
            });
        } else if (!update.id.startsWith("new_"))
          updates.set(update.id, {
            ...next,
            id: update.id,
            status: update.status,
            expected_revision: original.revision,
          });
      }
    }
    for (const item of candidates.values()) {
      const key = createHash("sha256")
        .update(JSON.stringify([item.source_ref, item.kind, item.content]))
        .digest("hex");
      const id = `new_${key}`;
      if (items.has(id)) continue;
      creates.set(id, { ...item, idempotency_key: key });
      items.set(id, {
        ...item,
        id,
        status: "open",
        revision: 1,
        created_at: localDateWindow(input.date).startIso,
        updated_at: localDateWindow(input.date).startIso,
        routines: [],
      });
    }
  }
  const commands: Array<{
    create?: TrackingItemCreate;
    update?: S["TrackingItemUpdate"];
    retract?: S["TrackingItemVersion"];
  }> = [
    ...(input.retract ?? []).map(({ id, revision }) => ({
      retract: { id, expected_revision: revision },
    })),
    ...[...creates.values()].map((create) => ({ create })),
    ...[...updates.values()].map((update) => ({ update })),
  ];
  let deleted = 0;
  const changed = new Set<string>();
  async function planCommitted() {
    const ids = [...changed];
    for (let offset = 0; offset < ids.length; offset += 200)
      await store.plan(input.owner, ids.slice(offset, offset + 200));
  }

  // Each apply commits independently. Finish the writes before planning so a
  // planning outage cannot block a cancellation in a later batch.
  try {
    for (let offset = 0; offset < Math.max(1, commands.length); offset += 200) {
      const batch = commands.slice(offset, offset + 200);
      const result = await store.apply(input.owner, {
        create: batch.flatMap((c) => (c.create ? [c.create] : [])),
        update: batch.flatMap((c) => (c.update ? [c.update] : [])),
        delete: batch.flatMap((c) => (c.retract ? [c.retract] : [])),
        prune: (input.prune ?? true) && offset + 200 >= commands.length,
      });
      deleted += result.deleted.length;
      for (const item of result.items) {
        if (item.status === "open") changed.add(item.id);
        else changed.delete(item.id);
      }
      for (const id of result.deleted) changed.delete(id);
    }
  } catch (error) {
    // A retry reconciles against the committed items and can skip them.
    // Preserve the original conflict so the caller refreshes its snapshot.
    await planCommitted().catch((cause) =>
      writeMemoryLog("memory.tracking_plan_failed", { error: cause }, "ERROR"),
    );
    throw error;
  }
  await planCommitted();

  let closedByReview = 0;
  if (input.prune ?? true) {
    const day = new Date(Date.parse(localDateWindow(input.date).endIso) - 1);
    const review = [...items.values()].filter(
      (item) =>
        !creates.has(item.id) &&
        !updates.has(item.id) &&
        // Older servers cannot guard review decisions against a new Routine.
        Array.isArray(item.notified_message_ids) &&
        dueForReview(item, day),
    );
    for (let offset = 0; offset < review.length; offset += 100) {
      const page = review.slice(offset, offset + 100);
      const result = (await request({
        owner: input.owner,
        system,
        user: JSON.stringify({
          phase: "review",
          human: input.humanName,
          date: input.date,
          timezone: localTimeZone(),
          current_items: promptItems(page),
        }),
        schemaName: "tracking_review",
        schema: objectSchema({
          close: arrayOf({ type: "string", enum: page.map((item) => item.id) }),
        }),
        reasoningEffort: "medium",
      })) as { close: string[] };
      if (!Array.isArray(result.close))
        throw new Error("Invalid Tracking Item review");
      const idle = [...new Set(result.close)].map((id) => {
        const item = page.find((entry) => entry.id === id);
        if (!item) throw new Error("Unknown Tracking Item review target");
        return { id, expected_revision: item.revision };
      });
      if (!idle.length) continue;
      // A different replica can handle each request. Only idle review needs
      // the new conditional operation, never mix it with ordinary writes.
      const closed = await store.apply(input.owner, {
        create: [],
        update: [],
        delete: [],
        prune: false,
        close_if_idle: idle,
      });
      closedByReview += closed.items.length;
    }
  }
  return {
    created: creates.size,
    updated: updates.size + closedByReview,
    deleted,
    planned: changed.size,
  };
}
/**
 * The daytime refresh after the Human changed today's Pocket Note. Only the
 * note is read: open items it gave that it no longer mentions are deleted with
 * their Routines, and the rest is the nightly comparison against every item.
 * The midnight Daily still reads the whole day.
 */
export async function refreshPocketNoteTrackingItems(
  input: {
    owner: TrackingOwner;
    humanName: string;
    date: string;
    /** The note as it is now; undefined when the page is empty or deleted. */
    note: string | undefined;
  },
  store: TrackingItemStore,
  request: typeof requestMemoryStructuredOutput = requestMemoryStructuredOutput,
): ReturnType<typeof updateTrackingItems> {
  const notePath = pocketNoteSessionPath(input.date);
  const fromNote = (await store.list(input.owner)).filter(
    (item) => item.status === "open" && item.source_ref === notePath,
  );
  const text = input.note?.trim();
  const base = {
    owner: input.owner,
    humanName: input.humanName,
    date: input.date,
    prune: false,
  };
  if (!text)
    return updateTrackingItems(
      { ...base, sessions: [], retract: fromNote },
      store,
      request,
    );
  const session = {
    path: notePath,
    content: pocketNoteSessionContent(input.date, text),
  };
  let retract: TrackingItem[] = [];
  if (fromNote.length) {
    const fromNoteIds = new Set(fromNote.map((item) => item.id));
    const result = (await request({
      owner: input.owner,
      system: await readSafeTextFile(
        path.join(promptRoot, "tracking", "tracking-items.md"),
        { rootDir: promptRoot },
      ),
      user: JSON.stringify({
        human: input.humanName,
        date: input.date,
        timezone: localTimeZone(),
        // In the order the extract call that follows sends them, so the
        // model does not read the note a second time.
        sessions: [{ source_ref: "S1", content: session.content }],
        phase: "retract",
        current_items: promptItems(fromNote),
      }),
      schemaName: "tracking_retract",
      schema: TRACKING_RETRACT_SCHEMA,
      reasoningEffort: "low",
      normalize: (raw) => normalizeTrackingOutput(raw, "tracking_retract"),
      validate: (output) => {
        const ids = output.retract;
        if (!Array.isArray(ids)) return "retract must be an array";
        for (const id of ids) {
          if (typeof id !== "string" || !fromNoteIds.has(id))
            return `unknown retract item id: ${String(id)}`;
        }
        return undefined;
      },
    })) as { retract: string[] };
    if (!Array.isArray(result.retract))
      throw new Error("Invalid Tracking Item retraction");
    const ids = new Set(result.retract);
    retract = fromNote.filter((item) => ids.has(item.id));
  }
  return updateTrackingItems(
    { ...base, sessions: [session], retract },
    store,
    request,
  );
}

/** Runs the daytime Pocket Note refresh for the Human's AnotherMe, if any. */
export async function updatePocketNoteTrackingItems(
  tenantId: string,
  ownerActorId: string,
  date: string,
): Promise<void> {
  const subject = (await loadAnotherMeSubjects()).find(
    (candidate) =>
      candidate.tenantId === tenantId &&
      candidate.representedHumanActorId === ownerActorId,
  );
  if (!subject) {
    writeMemoryLog("memory_pocket_note_tracking_skipped", {
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      date,
      reason: "no_another_me",
    });
    return;
  }
  const result = await refreshPocketNoteTrackingItems(
    {
      owner: { tenantId, ownerActorId },
      humanName: subject.representedHumanDisplayName,
      date,
      note: await loadPocketNote(subject, date),
    },
    teamHubTrackingItemStore(),
  );
  writeMemoryLog("memory_pocket_note_tracking_updated", {
    memory_subject_key: subject.memorySubjectKey,
    date,
    ...result,
  });
}

export function trackingSessionPath(logicalPath: string): string {
  const relative = logicalPath.slice(logicalPath.indexOf("/") + 1);
  if (!SESSION_PATH_PATTERN.test(relative))
    throw new Error(`Not a Session path: ${logicalPath}`);
  return relative;
}
export class TrackingRevisionConflict extends Error {}
const MAX_TRACKING_LIST_PAGES = 500;

function trackingRequestSignal(signal?: AbortSignal): AbortSignal {
  return signal
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
}

export function teamHubTrackingItemStore(
  options: { signal?: AbortSignal } & (
    | TeamHubContentAccess
    | { baseUrl?: never }
  ) = {},
): TrackingItemStore {
  const access =
    options.baseUrl !== undefined ? options : teamHubContentAccess();
  const send = teamHubFetch(access.fetch);
  const client = (prune = false) =>
    createTeamHubTrackingItemClient({
      baseUrl: access.baseUrl,
      serviceToken: access.token,
      fetch: prune
        ? (url, init) => {
            const headers = new Headers(init?.headers);
            headers.set("X-TeamHub-Prune-Closed", "true");
            return send(url, { ...init, headers });
          }
        : send,
    });
  return {
    async list(owner) {
      const items: TrackingItem[] = [];
      const seenCursors = new Set<string>();
      let cursor = "";
      for (
        let pageIndex = 0;
        pageIndex < MAX_TRACKING_LIST_PAGES;
        pageIndex += 1
      ) {
        const response = await client().list(
          owner.ownerActorId,
          { limit: 200, cursor, include_closed: true },
          trackingRequestSignal(options.signal),
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Tracking Item list failed: ${response.status}`);
        }
        const page = (await response.json()) as Partial<S["TrackingItemPage"]>;
        if (!Array.isArray(page.items)) {
          throw new Error("Tracking Item list returned an invalid page");
        }
        items.push(...page.items);
        const nextCursor =
          typeof page.next_cursor === "string" ? page.next_cursor : "";
        if (!nextCursor) return items;
        if (nextCursor === cursor || seenCursors.has(nextCursor)) {
          throw new Error("Tracking Item list pagination cursor repeated");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      throw new Error("Tracking Item list exceeded maximum pagination pages");
    },
    async apply(owner, changes) {
      // Legacy servers delete overdue open items for prune=true. They
      // ignore the new header and still commit the rest of this batch.
      const response = await client(changes.prune).apply(
        owner.ownerActorId,
        { ...changes, prune: false },
        trackingRequestSignal(options.signal),
      );
      if (
        response.status === 400 &&
        changes.close_if_idle?.length &&
        !changes.create.length &&
        !changes.update.length &&
        !changes.delete.length &&
        !changes.prune &&
        (await response.json()).error === "invalid_tracking_command"
      ) {
        // Legacy TeamHub rejects unknown fields. Leave the items open for
        // the next review rather than closing without the Routine check.
        writeMemoryLog("memory.tracking_idle_review_deferred", {
          count: changes.close_if_idle.length,
        });
        return { items: [], deleted: [] };
      }
      if (response.status === 409)
        throw new TrackingRevisionConflict("Tracking Item command failed: 409");
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Tracking Item command failed: ${response.status}`);
      }
      return (await response.json()) as S["TrackingItemResult"];
    },
    async plan(owner, itemIds) {
      const response = await client().plan(
        owner.ownerActorId,
        { item_ids: [...itemIds] },
        trackingRequestSignal(options.signal),
      );
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok)
        throw new Error(`Tracking Item plan failed: ${response.status}`);
    },
  };
}
/** The nightly step after the day read: Tracking Items from the day's
 * Sessions, reconciled against the Human's open items. A meeting's own
 * update reads only its transcript and leaves the cleanup to the night. */
export async function updateDailyTrackingItems(
  memorySubjectKey: string,
  date: string,
  sessionFiles: readonly { path: string; content: string }[],
  scope: "day" | "meeting" = "day",
): Promise<void> {
  const subject = (await loadAnotherMeSubjects()).find(
    (candidate) => candidate.memorySubjectKey === memorySubjectKey,
  );
  if (!subject)
    throw new Error(
      `No AnotherMe subject for Tracking Items: ${memorySubjectKey}`,
    );
  const sessions = sessionFiles.map((file) => ({
    path: trackingSessionPath(file.path),
    content: file.content,
  }));
  const result = await updateTrackingItems(
    {
      owner: {
        tenantId: subject.tenantId,
        ownerActorId: subject.representedHumanActorId,
      },
      humanName: subject.representedHumanDisplayName,
      date,
      sessions,
      prune: scope === "day",
    },
    teamHubTrackingItemStore(),
  );
  writeMemoryLog("memory_tracking_items_updated", {
    memory_subject_key: memorySubjectKey,
    date,
    scope,
    ...result,
  });
}
