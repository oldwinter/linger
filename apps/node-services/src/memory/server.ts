import {
  readBodyWithLimit,
  startHttpHost,
  type HttpHost,
} from "../http-host.js";
import { withTeamHubTrace } from "./teamhub-transport.js";
import { hasBearerToken } from "@linger/service-kit/node";
import path from "node:path";

import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  PERSONAL_KNOWLEDGE_EVIDENCE_ID_PATTERN,
  type PersonalKnowledgeEvidenceReadRequest,
  type PersonalKnowledgeGraphVisualizationRequest,
  type PersonalKnowledgeQueryRequest,
  type PublishedWikiGraphUpdateRequest,
} from "@linger/wire-contracts/node-services-internal/client";
import type { components as NodeServicesInternal } from "@linger/wire-contracts/node-services-internal/types";

import {
  getPersonalKnowledgeGraphVisualization,
  PersonalKnowledgeGraphNotFoundError,
} from "./graph-visualization.js";
import {
  getRelatedPersonalWikiPages,
  searchPersonalWiki,
  type PersonalWikiRelatedRequest,
  type PersonalWikiSearchRequest,
} from "./wiki-semantic-search.js";
import type { LocalRetrievalClient } from "./local-retrieval-client.js";
import {
  knowledgeOutputBudget,
  PersonalKnowledgeEvidenceNotFoundError,
  queryPersonalKnowledge,
  readPersonalKnowledgeEvidence,
} from "./knowledge-query.js";
import { memoryContextWindow } from "./llm.js";
import {
  MemoryRebuildUnavailableError,
  MemoryRebuildValidationError,
  type MemoryScheduler,
} from "./scheduler.js";
import { loadAnotherMeSubjects } from "./collector.js";
import {
  archiveMemorySubjectState,
  discoverRebuildSessionDates,
  type RebuildSubject,
} from "./rebuild.js";
import {
  getMemoryEntry,
  listMemoryEntries,
  MemoryBrowserNotFoundError,
} from "./memory-browser.js";
import {
  MeetingRegenerateNotFoundError,
  MeetingSummaryRegenerateUnavailableError,
} from "./meeting-browser.js";
import { SESSION_ID_PATTERN } from "./session-source.js";
import type { ChunkSearchProvider, MemoryChunkIndex } from "./chunk-index.js";
import type { SessionFactIndex } from "./session-fact-index.js";
import { writeMemoryLog } from "./run-telemetry.js";

class RequestValidationError extends TypeError {}

export interface MemoryServerOptions {
  /** The process listener shared with the other roles. */
  http?: HttpHost;
  /** Without `http`, the server starts its own listener here. */
  host?: string;
  dataRoot: string;
  port?: number;
  scheduler: MemoryScheduler;
  serviceToken: string;
  onPocketNoteChanged?: (
    change: PocketNoteTrackingRefreshRequest,
  ) => Promise<void>;
  onWikiPublished?: (
    publication: PublishedWikiGraphUpdateRequest,
  ) => Promise<void>;
  onProfilePublished?: (change: ProfileMemorySyncRequest) => Promise<void>;
  graphVisualization?: typeof getPersonalKnowledgeGraphVisualization;
  searchWiki?: typeof searchPersonalWiki;
  relatedWikiPages?: typeof getRelatedPersonalWikiPages;
  localRetrieval?: LocalRetrievalClient;
  query?: typeof queryPersonalKnowledge;
  evidenceRead?: typeof readPersonalKnowledgeEvidence;
  contextWindow?: typeof memoryContextWindow;
  listMemoryEntries?: typeof listMemoryEntries;
  getMemoryEntry?: typeof getMemoryEntry;
  regenerateMeetingSummary?: (input: {
    tenantId: string;
    ownerActorId: string;
    captureId: string;
    optionsExplicit?: boolean;
    templateId?: string;
    lengthMode?: "concise" | "standard" | "detailed";
    templateNameEn?: string;
    templateSections?: NodeServicesInternal["schemas"]["MeetingSummaryTemplateSection"][];
    templatePromptInstructions?: string;
    templateAllowedVariables?: string[];
    force?: boolean;
  }) => Promise<
    NodeServicesInternal["schemas"]["MeetingSummaryRegenerateResult"]
  >;
  chunkSearch?: ChunkSearchProvider;
  chunkFailures?: Pick<MemoryChunkIndex, "failedSources">;
  factFailures?: Pick<SessionFactIndex, "failures">;
  rebuildSubjects?: () => Promise<RebuildSubject[]>;
  rebuildSessionDates?: (subject: RebuildSubject) => Promise<string[]>;
  /** Drops the subject's indexed Wiki and reports when a rebuild starts. */
  clearRebuildIndexes?: (subject: RebuildSubject) => Promise<void>;
}

export function createMemoryApp(options: MemoryServerOptions): Hono {
  const app = new Hono();
  app.notFound((context) => context.body(null, 404));
  app.onError((error, context) => {
    if (
      error instanceof RequestValidationError ||
      error instanceof MemoryRebuildValidationError
    ) {
      return respondError(context, 400, "invalid_request", error.message);
    }
    return respondError(context, 503, "query_unavailable", "Query unavailable");
  });
  app.use((context, next) =>
    withTeamHubTrace(context.req.header("traceparent"), next),
  );
  const requireAuth: MiddlewareHandler = async (context, next) => {
    if (
      !hasBearerToken(context.req.header("authorization"), options.serviceToken)
    ) {
      return respondError(context, 401, "unauthenticated", "Unauthorized");
    }
    await next();
  };
  app.use("/internal/v1/*", requireAuth);

  app.get("/internal/v1/memory/entries", async (context) => {
    try {
      const input = parseMemoryEntryListRequest(
        new URL(context.req.url).searchParams,
      );
      return respondJson(
        context,
        200,
        await (options.listMemoryEntries ?? listMemoryEntries)({
          dataRoot: options.dataRoot,
          ...input,
        }),
      );
    } catch (error) {
      if (error instanceof MemoryBrowserNotFoundError) {
        return respondError(
          context,
          404,
          "memory_not_found",
          "Memory was not found",
        );
      }
      throw error;
    }
  });
  app.get(
    "/internal/v1/memory/entries/:entryId",
    async (context, next) => {
      if (!MEMORY_ENTRY_ID_PATTERN.test(context.req.param("entryId"))) {
        return context.body(null, 404);
      }
      await next();
    },
    async (context) => {
      try {
        const input = parseMemoryEntryDetailRequest(
          new URL(context.req.url).searchParams,
          context.req.param("entryId"),
        );
        return respondJson(
          context,
          200,
          await (options.getMemoryEntry ?? getMemoryEntry)({
            dataRoot: options.dataRoot,
            ...input,
          }),
        );
      } catch (error) {
        if (error instanceof MemoryBrowserNotFoundError) {
          return respondError(
            context,
            404,
            "memory_not_found",
            "Memory entry was not found",
          );
        }
        throw error;
      }
    },
  );
  app.post(
    "/internal/v1/memory/meetings/:captureSessionId/regenerate",
    requireAuth,
    async (context) => {
      const captureId = context.req.param("captureSessionId");
      if (!SESSION_ID_PATTERN.test(captureId)) {
        return respondError(
          context,
          400,
          "invalid_request",
          "Capture ID is invalid",
        );
      }
      const input = parseMeetingSummaryRegenerateRequest(
        await readJsonBody(context, 65_536),
      );
      if (!options.regenerateMeetingSummary) {
        return respondError(
          context,
          503,
          "query_unavailable",
          "Meeting summary regeneration is unavailable",
        );
      }
      try {
        return respondJson(
          context,
          200,
          await options.regenerateMeetingSummary({
            tenantId: input.tenant_id,
            ownerActorId: input.owner_actor_id,
            captureId,
            ...(input.options_explicit !== undefined
              ? { optionsExplicit: input.options_explicit }
              : {}),
            ...(input.template_id ? { templateId: input.template_id } : {}),
            ...(input.length_mode ? { lengthMode: input.length_mode } : {}),
            ...(input.template_name_en
              ? { templateNameEn: input.template_name_en }
              : {}),
            ...(input.template_sections
              ? { templateSections: input.template_sections }
              : {}),
            ...(input.template_prompt_instructions !== undefined
              ? {
                  templatePromptInstructions:
                    input.template_prompt_instructions,
                }
              : {}),
            ...(input.template_allowed_variables
              ? { templateAllowedVariables: input.template_allowed_variables }
              : {}),
            ...(input.force !== undefined ? { force: input.force } : {}),
          }),
        );
      } catch (error) {
        if (error instanceof MeetingRegenerateNotFoundError) {
          return respondError(
            context,
            404,
            "memory_not_found",
            "Meeting was not found",
          );
        }
        if (error instanceof MeetingSummaryRegenerateUnavailableError) {
          return respondError(
            context,
            409,
            "regeneration_unavailable",
            error.message,
          );
        }
        throw error;
      }
    },
  );
  app.post(
    "/internal/v1/personal-knowledge-graph-visualization",
    async (context) => {
      const input = parseGraphVisualizationRequest(await readJsonBody(context));
      try {
        const html = await (
          options.graphVisualization ?? getPersonalKnowledgeGraphVisualization
        )(input);
        context.header("x-content-type-options", "nosniff");
        return respondHtml(context, 200, html);
      } catch (error) {
        if (error instanceof PersonalKnowledgeGraphNotFoundError) {
          return respondError(
            context,
            404,
            "graph_not_found",
            "Personal knowledge graph was not found",
          );
        }
        return respondError(
          context,
          503,
          "graph_visualization_unavailable",
          "Personal knowledge graph visualization is unavailable",
        );
      }
    },
  );
  app.post("/internal/v1/wiki/search", async (context) => {
    const input = parseWikiSearchRequest(await readJsonBody(context));
    const result = await (options.searchWiki ?? searchPersonalWiki)(input, {
      localRetrieval: options.localRetrieval,
    });
    return respondJson(context, 200, result);
  });
  app.post("/internal/v1/wiki/related", async (context) => {
    const input = parseWikiRelatedRequest(await readJsonBody(context));
    const result = await (
      options.relatedWikiPages ?? getRelatedPersonalWikiPages
    )(input, {
      localRetrieval: options.localRetrieval,
    });
    return respondJson(context, 200, result);
  });
  app.post("/internal/v1/published-wiki-graph-updates", async (context) => {
    try {
      if (!options.onWikiPublished) {
        throw new Error("Published Wiki consumer is not configured");
      }
      const publication = parsePublishedWikiGraphUpdate(
        await readJsonBody(context),
      );
      await options.onWikiPublished(publication);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        throw error;
      }
      return respondError(
        context,
        503,
        "wiki_index_unavailable",
        "Wiki index unavailable",
      );
    }
    return context.body(null, 204);
  });
  app.post("/internal/v1/pocket-note-tracking-refreshes", async (context) => {
    const change = parsePocketNoteTrackingRefresh(await readJsonBody(context));
    try {
      if (!options.onPocketNoteChanged)
        throw new Error("Pocket Note tracking is not configured");
      await options.onPocketNoteChanged(change);
    } catch (error) {
      writeMemoryLog("memory_pocket_note_tracking_failed", {
        tenant_id: change.tenant_id,
        owner_actor_id: change.owner_actor_id,
        date: change.date,
        error,
      });
      return respondError(
        context,
        503,
        "tracking_unavailable",
        "Tracking Items could not follow the Pocket Note",
      );
    }
    return context.body(null, 204);
  });
  app.post("/internal/v1/profile-memory-syncs", async (context) => {
    const change = parseProfileMemorySync(await readJsonBody(context));
    try {
      if (!options.onProfilePublished)
        throw new Error("Profile memory sync is not configured");
      await options.onProfilePublished(change);
    } catch (error) {
      writeMemoryLog("memory_user_memory_profile_failed", {
        tenant_id: change.tenant_id,
        owner_actor_id: change.owner_actor_id,
        error,
      });
      return respondError(
        context,
        503,
        "user_memory_unavailable",
        "memory.md could not take in the Profile",
      );
    }
    return context.body(null, 204);
  });
  app.get("/internal/v1/health/failures", async (context) =>
    respondJson(context, 200, await failureSummary(options)),
  );
  app.post("/internal/v1/health/failures:retry", async (context) => {
    const input = parseFailureRetryRequest(await readJsonBody(context));
    const result: Record<string, unknown> = {};
    if (input.scheduler) {
      const keys = await options.scheduler.retryFailed(
        input.scheduler.task_keys,
      );
      result.scheduler = { revived: keys.length, task_keys: keys };
    }
    return respondJson(context, 200, result);
  });
  app.on(["GET", "POST"], "/internal/v1/rebuild", async (context) => {
    const post = context.req.method === "POST";
    const input = parseRebuildRequest(
      post
        ? await readJsonBody(context)
        : Object.fromEntries(new URL(context.req.url).searchParams),
      post,
    );
    // Only a subject the calendar itself would process can be rebuilt. A
    // Human has at most one Another Me, so at most one subject matches.
    const subject = (
      await (options.rebuildSubjects ?? loadAnotherMeSubjects)()
    ).find((subject) =>
      input.memory_subject_key
        ? subject.memorySubjectKey === input.memory_subject_key
        : subject.representedHumanActorId === input.owner_actor_id,
    );
    if (!subject) {
      return respondError(
        context,
        404,
        "subject_not_found",
        "No Another Me subject matched",
      );
    }
    const key = subject.memorySubjectKey;
    if (!post) {
      return respondJson(context, 200, options.scheduler.rebuildStatus(key));
    }
    try {
      const result = await options.scheduler.enqueueRebuild(
        {
          memorySubjectKey: key,
          sessionDates: await (
            options.rebuildSessionDates ?? discoverRebuildSessionDates
          )(subject),
          from: input.from,
          restart: input.restart,
        },
        async () => {
          const archive = await archiveMemorySubjectState(
            options.dataRoot,
            key,
          );
          await options.clearRebuildIndexes?.(subject);
          writeMemoryLog("memory_rebuild_state_archived", {
            memory_subject_key: key,
            archive: path.basename(archive),
          });
        },
      );
      return respondJson(context, 202, {
        memory_subject_key: key,
        count: result.task_keys.length,
        queued_count: result.queued.length,
        ...result,
      });
    } catch (error) {
      if (!(error instanceof MemoryRebuildUnavailableError)) throw error;
      return respondError(context, 409, "rebuild_unavailable", error.message);
    }
  });
  // Results are sized for the model the owner's calls run on, which the
  // owner's Computer reports; an unknown model or an offline Computer keeps
  // the default size, since a search needs no model.
  const outputBudgetChars = async (input: {
    tenant_id: string;
    user_artifact_owner_actor_id: string;
  }) =>
    knowledgeOutputBudget(
      await (options.contextWindow ?? memoryContextWindow)({
        tenantId: input.tenant_id,
        ownerActorId: input.user_artifact_owner_actor_id,
      }).catch(() => undefined),
    );
  app.post("/internal/v1/query", async (context) => {
    const input = parseQueryRequest(await readJsonBody(context));
    const modelBudget = await outputBudgetChars(input);
    const budget =
      input.output_budget_chars === undefined
        ? modelBudget
        : Math.min(modelBudget, input.output_budget_chars);
    return respondJson(
      context,
      200,
      await (options.query ?? queryPersonalKnowledge)(options.dataRoot, input, {
        chunkSearch: options.chunkSearch,
        outputBudgetChars: budget,
      }),
    );
  });
  app.post("/internal/v1/personal-knowledge/evidence", async (context) => {
    const input = parseEvidenceReadRequest(await readJsonBody(context));
    try {
      const result = await (
        options.evidenceRead ?? readPersonalKnowledgeEvidence
      )(options.dataRoot, input, {
        rawSourceProvider: options.chunkSearch,
        outputBudgetChars: await outputBudgetChars(input),
      });
      return respondJson(context, 200, result);
    } catch (error) {
      if (error instanceof PersonalKnowledgeEvidenceNotFoundError) {
        return respondError(
          context,
          404,
          "source_not_found",
          "Personal knowledge evidence was not found",
        );
      }
      throw error;
    }
  });
  return app;
}

export async function startMemoryServer(
  options: MemoryServerOptions,
): Promise<{ close(): Promise<void>; url: string }> {
  const app = createMemoryApp(options);
  const ownedHost = options.http
    ? undefined
    : await startHttpHost({
        host: options.host ?? "127.0.0.1",
        port: options.port ?? 0,
      });
  const http = options.http ?? ownedHost!;
  const unmount = http.mount({
    prefixes: ["/internal/v1/"],
    fetch: (request) => app.fetch(request),
  });
  ownedHost?.finishStartup();
  let closed = false;
  return {
    close: async () => {
      if (closed) return;
      closed = true;
      // The route must leave a shared host, or a replacement role cannot
      // mount the same prefix and the stopped indexes keep answering.
      unmount();
      await ownedHost?.close();
    },
    url: http.url,
  };
}

const MEMORY_ENTRY_ID_PATTERN = /^(?:memory|meeting)_[a-f0-9]{24}$/u;

const FAILURE_LIST_LIMIT = 200;

async function failureSummary(options: {
  scheduler: Pick<MemoryScheduler, "failures">;
  chunkFailures?: Pick<MemoryChunkIndex, "failedSources">;
  factFailures?: Pick<SessionFactIndex, "failures">;
}) {
  // Each store degrades alone so one broken database still shows the others.
  const section = async <T extends object>(
    name: string,
    read: (() => T | Promise<T>) | undefined,
  ) => {
    if (!read) return { configured: false };
    try {
      return { configured: true, ...(await read()) };
    } catch {
      writeMemoryLog(
        "memory_failure_summary_unavailable",
        { section: name },
        "ERROR",
      );
      return { error: "unavailable" };
    }
  };
  const { exhausted, pending_retries } = options.scheduler.failures();
  const rawChunkSources = await section(
    "raw_chunk_sources",
    options.chunkFailures &&
      (() => options.chunkFailures!.failedSources(FAILURE_LIST_LIMIT)),
  );
  const sessionFacts = await section(
    "session_facts",
    options.factFailures &&
      (() => options.factFailures!.failures(FAILURE_LIST_LIMIT)),
  );
  return {
    scheduler: {
      exhausted_total: exhausted.length,
      exhausted: exhausted.slice(0, FAILURE_LIST_LIMIT),
      pending_retries_total: pending_retries.length,
      pending_retries: pending_retries.slice(0, FAILURE_LIST_LIMIT),
    },
    raw_chunk_sources: rawChunkSources,
    session_facts: sessionFacts,
  };
}

function parseFailureRetryRequest(value: unknown): {
  scheduler?: { task_keys?: string[] };
} {
  const object = (item: unknown, keys: readonly string[]) =>
    !!item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    Object.keys(item).every((key) => keys.includes(key));
  const input = value as Record<string, Record<string, unknown> | undefined>;
  const taskKeys = input?.scheduler?.task_keys;
  if (
    !object(input, ["scheduler"]) ||
    (input.scheduler !== undefined &&
      (!object(input.scheduler, ["task_keys"]) ||
        (taskKeys !== undefined &&
          (!Array.isArray(taskKeys) ||
            taskKeys.length < 1 ||
            taskKeys.length > FAILURE_LIST_LIMIT ||
            !taskKeys.every(
              (key) =>
                typeof key === "string" &&
                /^(?:(?:wiki|sessionly|daily|weekly):[0-9T-]{10,13}|(?:wiki|daily|weekly):rebuild:[A-Za-z0-9][A-Za-z0-9_-]{0,63}:\d{4}-\d{2}-\d{2}|(?:init|index-initial|index-final):rebuild:[A-Za-z0-9][A-Za-z0-9_-]{0,63})$/u.test(
                  key,
                ),
            )))))
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input;
}

function parseRebuildRequest(
  value: unknown,
  start: boolean,
): {
  memory_subject_key?: string;
  owner_actor_id?: string;
  from?: string;
  restart?: boolean;
} {
  const input = value as Record<string, unknown>;
  const keys = start
    ? ["memory_subject_key", "owner_actor_id", "from", "restart"]
    : ["memory_subject_key", "owner_actor_id"];
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key)) ||
    (input.memory_subject_key === undefined) ===
      (input.owner_actor_id === undefined) ||
    (input.memory_subject_key !== undefined &&
      !isId(input.memory_subject_key)) ||
    (input.owner_actor_id !== undefined && !isId(input.owner_actor_id)) ||
    (input.from !== undefined &&
      (typeof input.from !== "string" || !isDate(input.from))) ||
    (input.restart !== undefined && typeof input.restart !== "boolean")
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input;
}

async function readJsonBody(
  context: Context,
  maxBytes = 16_384,
): Promise<unknown> {
  const body = await readBodyWithLimit(context.req.raw, maxBytes);
  if (!body) throw new RequestValidationError("Request body is too large");
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new RequestValidationError("Request body must be valid JSON");
  }
}

function parseQueryRequest(value: unknown): PersonalKnowledgeQueryRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const requiredKeys = [
    "agent_actor_id",
    "agent_id",
    "query",
    "tenant_id",
    "user_artifact_owner_actor_id",
  ];
  const allowedKeys = [
    ...requiredKeys,
    "alternates",
    "date_from",
    "date_to",
    "event_from",
    "event_to",
    "as_of",
    "scope",
    "page",
    "output_budget_chars",
  ];
  if (
    !requiredKeys.every((key) => Object.hasOwn(input, key)) ||
    !Object.keys(input).every((key) => allowedKeys.includes(key)) ||
    !isId(input.agent_id) ||
    !isId(input.agent_actor_id) ||
    !isId(input.user_artifact_owner_actor_id) ||
    !isId(input.tenant_id) ||
    typeof input.query !== "string" ||
    !input.query.trim() ||
    input.query.length > 10_000 ||
    !validOptionalAlternates(input.alternates) ||
    !validOptionalDate(input.date_from) ||
    !validOptionalDate(input.date_to) ||
    (typeof input.date_from === "string" &&
      typeof input.date_to === "string" &&
      input.date_from > input.date_to) ||
    !validOptionalDate(input.event_from) ||
    !validOptionalDate(input.event_to) ||
    (typeof input.event_from === "string" &&
      typeof input.event_to === "string" &&
      input.event_from > input.event_to) ||
    !validOptionalDate(input.as_of) ||
    (input.scope !== undefined &&
      input.scope !== "originals" &&
      input.scope !== "summaries") ||
    (input.page !== undefined &&
      !(
        Number.isInteger(input.page) &&
        (input.page as number) >= 1 &&
        (input.page as number) <= 10
      )) ||
    (input.output_budget_chars !== undefined &&
      !(
        Number.isInteger(input.output_budget_chars) &&
        (input.output_budget_chars as number) >= 1_200 &&
        (input.output_budget_chars as number) <= 30_000
      ))
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PersonalKnowledgeQueryRequest;
}

/** At most six short alternate wordings beside the query. */
function validOptionalAlternates(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= 6 &&
      value.every(
        (alternate) =>
          typeof alternate === "string" &&
          alternate.trim() !== "" &&
          alternate.length <= 200,
      ))
  );
}

function parseEvidenceReadRequest(
  value: unknown,
): PersonalKnowledgeEvidenceReadRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const keys = [
    "agent_actor_id",
    "agent_id",
    "evidence_id",
    "section_requests",
    "tenant_id",
    "user_artifact_owner_actor_id",
  ];
  const sectionRequests = input.section_requests;
  if (
    Object.keys(input).sort().join("\0") !== keys.sort().join("\0") ||
    !isId(input.agent_id) ||
    !isId(input.agent_actor_id) ||
    !isId(input.user_artifact_owner_actor_id) ||
    !isId(input.tenant_id) ||
    typeof input.evidence_id !== "string" ||
    !PERSONAL_KNOWLEDGE_EVIDENCE_ID_PATTERN.test(input.evidence_id) ||
    !Array.isArray(sectionRequests) ||
    sectionRequests.length < 1 ||
    sectionRequests.length > 8 ||
    !sectionRequests.every(validSectionReadRequest) ||
    new Set(
      sectionRequests.map(
        (request) => (request as Record<string, unknown>).section_id,
      ),
    ).size !== sectionRequests.length
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PersonalKnowledgeEvidenceReadRequest;
}

function validSectionReadRequest(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (
    !Object.keys(input).every(
      (key) => key === "section_id" || key === "offset",
    ) ||
    typeof input.section_id !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,127}$/u.test(input.section_id)
  ) {
    return false;
  }
  return (
    input.offset === undefined ||
    (Number.isInteger(input.offset) &&
      Number(input.offset) >= 0 &&
      Number(input.offset) <= 200_000)
  );
}

function validOptionalDate(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && isDate(value));
}

function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value
  );
}

function parseMemoryEntryListRequest(search: URLSearchParams): {
  tenantId: string;
  ownerActorId: string;
  kind?: string;
  cursor?: string;
  limit?: number;
} {
  const tenantId = search.get("tenant_id");
  const ownerActorId = search.get("owner_actor_id");
  const kind = search.get("kind") ?? undefined;
  const cursor = search.get("cursor") ?? undefined;
  const limitValue = search.get("limit");
  if (
    !isId(tenantId) ||
    !isId(ownerActorId) ||
    (kind !== undefined && !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(kind)) ||
    (cursor !== undefined && !/^[0-9]{1,9}$/u.test(cursor))
  ) {
    throw new RequestValidationError("Memory entry list request is invalid");
  }
  const limit = limitValue === null ? undefined : Number(limitValue);
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 1 || limit > 100)
  ) {
    throw new RequestValidationError("Memory entry limit is invalid");
  }
  return {
    tenantId,
    ownerActorId,
    ...(kind ? { kind } : {}),
    ...(cursor ? { cursor } : {}),
    ...(limit ? { limit } : {}),
  };
}

function parseMemoryEntryDetailRequest(
  search: URLSearchParams,
  entryId: string,
): { tenantId: string; ownerActorId: string; entryId: string } {
  const tenantId = search.get("tenant_id");
  const ownerActorId = search.get("owner_actor_id");
  if (
    !isId(tenantId) ||
    !isId(ownerActorId) ||
    !/^(?:memory|meeting)_[a-f0-9]{24}$/u.test(entryId)
  ) {
    throw new RequestValidationError("Memory entry request is invalid");
  }
  return { tenantId, ownerActorId, entryId };
}

function parsePublishedWikiGraphUpdate(
  value: unknown,
): PublishedWikiGraphUpdateRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const keys = ["owner_actor_id", "wiki_revision_id", "tenant_id"];
  if (
    Object.keys(input).some((key) => !keys.includes(key)) ||
    !isId(input.owner_actor_id) ||
    !isId(input.wiki_revision_id) ||
    !isId(input.tenant_id)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PublishedWikiGraphUpdateRequest;
}

type PocketNoteTrackingRefreshRequest =
  NodeServicesInternal["schemas"]["PocketNoteTrackingRefreshRequest"];
type ProfileMemorySyncRequest =
  NodeServicesInternal["schemas"]["ProfileMemorySyncRequest"];
type MeetingSummaryRegenerateRequest =
  NodeServicesInternal["schemas"]["MeetingSummaryRegenerateRequest"];

function parseMeetingSummaryRegenerateRequest(
  value: unknown,
): MeetingSummaryRegenerateRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const allowedKeys = new Set([
    "tenant_id",
    "owner_actor_id",
    "options_explicit",
    "template_id",
    "length_mode",
    "template_name_en",
    "template_sections",
    "template_prompt_instructions",
    "template_allowed_variables",
    "force",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new RequestValidationError("Request body is invalid");
    }
  }
  if (!isId(input.owner_actor_id) || !isId(input.tenant_id)) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (
    input.options_explicit !== undefined &&
    typeof input.options_explicit !== "boolean"
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (
    input.template_id !== undefined &&
    (typeof input.template_id !== "string" ||
      input.template_id.trim().length === 0 ||
      [...input.template_id].length > 128)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (
    input.length_mode !== undefined &&
    input.length_mode !== "concise" &&
    input.length_mode !== "standard" &&
    input.length_mode !== "detailed"
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (
    input.template_name_en !== undefined &&
    (typeof input.template_name_en !== "string" ||
      input.template_name_en.trim().length === 0 ||
      [...input.template_name_en].length > 120)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (input.template_sections !== undefined) {
    if (
      !Array.isArray(input.template_sections) ||
      input.template_sections.length > 12 ||
      !input.template_sections.every(validMeetingSummaryTemplateSection)
    ) {
      throw new RequestValidationError("Request body is invalid");
    }
  }
  if (
    input.template_prompt_instructions !== undefined &&
    (typeof input.template_prompt_instructions !== "string" ||
      [...input.template_prompt_instructions].length > 4000)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  if (input.template_allowed_variables !== undefined) {
    if (
      !Array.isArray(input.template_allowed_variables) ||
      input.template_allowed_variables.length > 16 ||
      !input.template_allowed_variables.every(
        (item) =>
          typeof item === "string" &&
          item.trim().length > 0 &&
          [...item].length <= 64,
      )
    ) {
      throw new RequestValidationError("Request body is invalid");
    }
  }
  if (input.force !== undefined && typeof input.force !== "boolean") {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as MeetingSummaryRegenerateRequest;
}

function validMeetingSummaryTemplateSection(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const section = value as Record<string, unknown>;
  const allowed = new Set(["key", "heading_en", "heading_zh_cn", "guidance"]);
  for (const key of Object.keys(section)) {
    if (!allowed.has(key)) return false;
  }
  if (
    typeof section.key !== "string" ||
    section.key.trim().length === 0 ||
    [...section.key].length > 64 ||
    typeof section.heading_en !== "string" ||
    section.heading_en.trim().length === 0 ||
    [...section.heading_en].length > 120
  ) {
    return false;
  }
  if (
    section.heading_zh_cn !== undefined &&
    (typeof section.heading_zh_cn !== "string" ||
      [...section.heading_zh_cn].length > 120)
  ) {
    return false;
  }
  if (
    section.guidance !== undefined &&
    (typeof section.guidance !== "string" || [...section.guidance].length > 500)
  ) {
    return false;
  }
  return true;
}

function parsePocketNoteTrackingRefresh(
  value: unknown,
): PocketNoteTrackingRefreshRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const keys = ["date", "owner_actor_id", "tenant_id"];
  if (
    Object.keys(input).sort().join("\0") !== keys.join("\0") ||
    !isId(input.owner_actor_id) ||
    !isId(input.tenant_id) ||
    typeof input.date !== "string" ||
    !isDate(input.date)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PocketNoteTrackingRefreshRequest;
}

function parseProfileMemorySync(value: unknown): ProfileMemorySyncRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).sort().join("\0") !== "owner_actor_id\0tenant_id" ||
    !isId(input.owner_actor_id) ||
    !isId(input.tenant_id)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as ProfileMemorySyncRequest;
}

function parseGraphVisualizationRequest(
  value: unknown,
): PersonalKnowledgeGraphVisualizationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const keys = ["owner_actor_id", "tenant_id"];
  if (
    Object.keys(input).sort().join("\0") !== keys.join("\0") ||
    !isId(input.owner_actor_id) ||
    !isId(input.tenant_id)
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PersonalKnowledgeGraphVisualizationRequest;
}

function parseWikiSearchRequest(value: unknown): PersonalWikiSearchRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const allowedKeys = [
    "owner_actor_id",
    "tenant_id",
    "query",
    "collection",
    "limit",
  ];
  if (
    !Object.keys(input).every((key) => allowedKeys.includes(key)) ||
    !isId(input.owner_actor_id) ||
    !isId(input.tenant_id) ||
    typeof input.query !== "string" ||
    !input.query.trim() ||
    input.query.length > 500 ||
    (input.collection !== undefined &&
      (typeof input.collection !== "string" ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(input.collection))) ||
    (input.limit !== undefined &&
      (!Number.isInteger(input.limit) ||
        (input.limit as number) < 1 ||
        (input.limit as number) > 50))
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PersonalWikiSearchRequest;
}

function parseWikiRelatedRequest(value: unknown): PersonalWikiRelatedRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestValidationError("Request body must be an object");
  }
  const input = value as Record<string, unknown>;
  const allowedKeys = [
    "owner_actor_id",
    "tenant_id",
    "document_id",
    "page_key",
    "exclude_page_keys",
    "limit",
  ];
  if (
    !Object.keys(input).every((key) => allowedKeys.includes(key)) ||
    !isId(input.owner_actor_id) ||
    !isId(input.tenant_id) ||
    (input.document_id === undefined && input.page_key === undefined) ||
    (input.document_id !== undefined && !isId(input.document_id)) ||
    (input.page_key !== undefined &&
      (typeof input.page_key !== "string" ||
        !input.page_key.trim() ||
        input.page_key.length > 512)) ||
    (input.exclude_page_keys !== undefined &&
      (!Array.isArray(input.exclude_page_keys) ||
        input.exclude_page_keys.length > 200 ||
        !input.exclude_page_keys.every(
          (key) =>
            typeof key === "string" && key.trim() !== "" && key.length <= 512,
        ))) ||
    (input.limit !== undefined &&
      (!Number.isInteger(input.limit) ||
        (input.limit as number) < 1 ||
        (input.limit as number) > 20))
  ) {
    throw new RequestValidationError("Request body is invalid");
  }
  return input as unknown as PersonalWikiRelatedRequest;
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(value)
  );
}

function respondJson(
  context: Context,
  status: ContentfulStatusCode,
  body: unknown,
): Response {
  return context.body(JSON.stringify(body), status, {
    "content-type": "application/json",
  });
}

function respondHtml(
  context: Context,
  status: ContentfulStatusCode,
  body: string,
): Response {
  return context.body(body, status, {
    "content-type": "text/html; charset=utf-8",
  });
}

function respondError(
  context: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return respondJson(context, status, { error: { code, message } });
}
