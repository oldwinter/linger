import { isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  type BattleCategory,
  type BattleVote,
  type BlindBattleManager,
} from "./blind-battle.js";
import {
  BUILT_IN_PERSONA_PRESETS,
  createBuiltInPersona,
  createCustomPersona,
  createMagiReadingPersonas,
  isMagiReadingPresetId,
  isMagiReadingPresetSet,
  JuryMemoryGuardError,
  listBuiltInPersonaPresets,
  MAGI_MAX_ROUNDS,
  type BuiltInPersonaPresetId,
  type CyberDebateOrchestrator,
  type DebatePersona,
  type JuryPersonaProvider,
} from "./cyber-debate.js";
import {
  type SelfRefineDocument,
  type SelfRefineProposalStatus,
  type SelfRefineRunner,
} from "./self-refine.js";
import {
  ArenaPayloadTooLargeError,
  MAX_ARENA_HTTP_BODY_BYTES,
  readBoundedArenaJson,
  readBoundedArenaText,
  sanitizeArenaErrorMessage,
} from "./types.js";

export interface LocalArenaRouteServices {
  readonly debateOrchestrator: CyberDebateOrchestrator;
  readonly blindBattle: BlindBattleManager;
  readonly selfRefine: SelfRefineRunner;
  readonly shutdownSignal?: AbortSignal;
  readonly loadSelfRefineDocuments?: () => Promise<
    readonly SelfRefineDocument[]
  >;
  readonly applySelfRefineRewrite?: (params: {
    readonly documentId: string;
    readonly documentKind: "wiki" | "draft_note";
    readonly rewrittenContent: string;
  }) => Promise<void> | void;
}

const VALID_PRESETS = new Set<BuiltInPersonaPresetId>(
  Object.keys(BUILT_IN_PERSONA_PRESETS) as BuiltInPersonaPresetId[],
);

const VALID_CATEGORIES = new Set<BattleCategory>([
  "coding",
  "writing",
  "reasoning",
  "general",
]);

const VALID_VOTES = new Set<BattleVote>([
  "a_better",
  "b_better",
  "tie",
  "both_bad",
]);

const VALID_PROPOSAL_STATUSES = new Set<SelfRefineProposalStatus>([
  "pending",
  "accepted",
  "dismissed",
]);

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message: sanitizeArenaErrorMessage(message) } },
    { status },
  );
}

async function parseJsonBody(
  request: Request,
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly response: Response }
> {
  try {
    const data = await readBoundedArenaJson(request, MAX_ARENA_HTTP_BODY_BYTES);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof ArenaPayloadTooLargeError) {
      return {
        ok: false,
        response: jsonError(413, "payload_too_large", error.message),
      };
    }
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_json",
        "Request body must be valid JSON",
      ),
    };
  }
}

function readOptionalFiniteNumber(
  value: unknown,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function parseOptionalProvider(
  raw: unknown,
  label: string,
): JuryPersonaProvider | undefined {
  if (raw === undefined) return undefined;
  if (raw === "local" || raw === "cloud") return raw;
  throw new Error(`${label} must be "local" or "cloud"`);
}

function parsePersonasInput(raw: unknown): DebatePersona[] {
  if (!Array.isArray(raw)) {
    throw new Error("personas must be an array");
  }
  if (raw.length > 8) {
    throw new Error("personas accepts at most 8 participants");
  }
  const personas: DebatePersona[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new Error("Each persona entry must be an object");
    }
    const modelId = typeof item.modelId === "string" ? item.modelId : "";
    const presetId = typeof item.presetId === "string" ? item.presetId : "";
    const provider = parseOptionalProvider(item.provider, "persona.provider");
    if (presetId && VALID_PRESETS.has(presetId as BuiltInPersonaPresetId)) {
      if (
        isMagiReadingPresetId(presetId) &&
        typeof item.systemPrompt === "string" &&
        item.systemPrompt.trim().length > 0
      ) {
        throw new Error(
          "MAGI Reading Club sage personas do not allow custom systemPrompt overrides",
        );
      }
      personas.push(
        createBuiltInPersona(
          presetId as BuiltInPersonaPresetId,
          modelId,
          provider,
        ),
      );
      continue;
    }
    personas.push(
      createCustomPersona({
        id: typeof item.id === "string" ? item.id : undefined,
        name: typeof item.name === "string" ? item.name : "",
        roleLabel: typeof item.roleLabel === "string" ? item.roleLabel : "",
        systemPrompt:
          typeof item.systemPrompt === "string" ? item.systemPrompt : "",
        modelId,
        ...(provider ? { provider } : {}),
        focusTags: Array.isArray(item.focusTags)
          ? item.focusTags.filter(
              (tag): tag is string => typeof tag === "string",
            )
          : undefined,
      }),
    );
  }
  return personas;
}

/**
 * Creates a standalone Hono HTTP app exposing Feature #9 endpoints under a
 * caller-chosen prefix (default `/internal/v1/local-arena`) for Wave-2 wiring.
 */
export function createLocalArenaApp(
  services: LocalArenaRouteServices,
  basePrefix = "/internal/v1/local-arena",
): Hono {
  const prefix = basePrefix.replace(/\/+$/u, "");
  const app = new Hono();
  const requestSignal = (request: Request): AbortSignal =>
    services.shutdownSignal
      ? AbortSignal.any([request.signal, services.shutdownSignal])
      : request.signal;

  app.get(`${prefix}/personas`, (context) => {
    return context.json({ presets: listBuiltInPersonaPresets() });
  });

  app.get(`${prefix}/guard`, (context) => {
    return context.json(services.debateOrchestrator.getGuardStatus());
  });

  app.post(`${prefix}/debates`, async (context) => {
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local Arena is shutting down",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body)) {
      return jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      );
    }

    try {
      const presetPack =
        typeof body.presetPack === "string"
          ? body.presetPack.trim()
          : typeof body.preset_pack === "string"
            ? body.preset_pack.trim()
            : "";
      let personas: DebatePersona[];
      if (presetPack === "magi_reading_club") {
        if (body.personas !== undefined) {
          return jsonError(
            400,
            "invalid_request",
            'presetPack "magi_reading_club" cannot be combined with custom personas',
          );
        }
        const rawModelId =
          typeof body.modelId === "string" && body.modelId.trim().length > 0
            ? body.modelId
            : typeof body.model_id === "string" &&
                body.model_id.trim().length > 0
              ? body.model_id
              : "local-default";
        personas = createMagiReadingPersonas(rawModelId, "local");
      } else if (presetPack !== "") {
        return jsonError(
          400,
          "invalid_request",
          'presetPack must be "magi_reading_club"',
        );
      } else {
        personas = parsePersonasInput(body.personas);
      }
      if (body.context !== undefined && typeof body.context !== "string") {
        return jsonError(400, "invalid_request", "context must be a string");
      }
      if (
        body.moderatorModelId !== undefined &&
        typeof body.moderatorModelId !== "string"
      ) {
        return jsonError(
          400,
          "invalid_request",
          "moderatorModelId must be a string",
        );
      }
      const moderatorProvider = parseOptionalProvider(
        body.moderatorProvider,
        "moderatorProvider",
      );
      const isMagiMode =
        presetPack === "magi_reading_club" || isMagiReadingPresetSet(personas);
      if (isMagiMode) {
        if (moderatorProvider === "cloud") {
          return jsonError(
            400,
            "invalid_request",
            "MAGI Reading Club is strictly local-only and cannot use cloud moderatorProvider",
          );
        }
        if (personas.some((p) => p.provider === "cloud")) {
          return jsonError(
            400,
            "invalid_request",
            "MAGI Reading Club is strictly local-only and cannot use cloud personas",
          );
        }
      }
      const rawRounds = readOptionalFiniteNumber(body.rounds, "rounds");
      const rounds =
        rawRounds !== undefined && isMagiMode
          ? Math.min(MAGI_MAX_ROUNDS, rawRounds)
          : rawRounds;
      const maxConcurrency = readOptionalFiniteNumber(
        body.maxConcurrency,
        "maxConcurrency",
      );
      const maxTokensPerTurn = readOptionalFiniteNumber(
        body.maxTokensPerTurn,
        "maxTokensPerTurn",
      );
      const maxTotalTokens = readOptionalFiniteNumber(
        body.maxTotalTokens,
        "maxTotalTokens",
      );
      const result = await services.debateOrchestrator.runDebate({
        topic: typeof body.topic === "string" ? body.topic : "",
        context: typeof body.context === "string" ? body.context : undefined,
        ...(presetPack === "magi_reading_club"
          ? { presetPack: "magi_reading_club" as const }
          : {}),
        personas,
        rounds,
        moderatorModelId:
          typeof body.moderatorModelId === "string"
            ? body.moderatorModelId
            : undefined,
        ...(moderatorProvider ? { moderatorProvider } : {}),
        maxConcurrency,
        maxTokensPerTurn,
        maxTotalTokens,
        signal: requestSignal(context.req.raw),
      });
      return context.json(result, 200);
    } catch (error) {
      if (error instanceof JuryMemoryGuardError) {
        return jsonError(
          error.statusCode,
          error.code,
          sanitizeArenaErrorMessage(error),
        );
      }
      return jsonError(400, "debate_failed", sanitizeArenaErrorMessage(error));
    }
  });

  app.post(`${prefix}/battles`, async (context) => {
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local Arena is shutting down",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body)) {
      return jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      );
    }
    const rawModels = body.modelIds;
    const rawCategory = body.category;
    if (
      !Array.isArray(rawModels) ||
      rawModels.length !== 2 ||
      typeof rawModels[0] !== "string" ||
      typeof rawModels[1] !== "string"
    ) {
      return jsonError(
        400,
        "invalid_models",
        "modelIds must contain exactly two local model IDs",
      );
    }
    if (
      typeof rawCategory !== "string" ||
      !VALID_CATEGORIES.has(rawCategory as BattleCategory)
    ) {
      return jsonError(
        400,
        "invalid_category",
        "category must be one of coding, writing, reasoning, general",
      );
    }
    if (
      body.systemPrompt !== undefined &&
      typeof body.systemPrompt !== "string"
    ) {
      return jsonError(400, "invalid_request", "systemPrompt must be a string");
    }

    try {
      const maxTokens = readOptionalFiniteNumber(body.maxTokens, "maxTokens");
      const battle = await services.blindBattle.startBattle({
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        systemPrompt:
          typeof body.systemPrompt === "string" ? body.systemPrompt : undefined,
        category: rawCategory as BattleCategory,
        modelIds: [rawModels[0], rawModels[1]],
        maxTokens,
        signal: requestSignal(context.req.raw),
      });
      return context.json(battle, 201);
    } catch (error) {
      return jsonError(
        400,
        "battle_start_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/battles/:battleId/vote`, async (context) => {
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (
      !isRecord(body) ||
      typeof body.vote !== "string" ||
      !VALID_VOTES.has(body.vote as BattleVote)
    ) {
      return jsonError(
        400,
        "invalid_vote",
        "vote must be one of a_better, b_better, tie, both_bad",
      );
    }
    try {
      const revealed = await services.blindBattle.submitVote(
        context.req.param("battleId"),
        body.vote as BattleVote,
      );
      return context.json(revealed, 200);
    } catch (error) {
      return jsonError(
        400,
        "battle_vote_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/scoreboard`, async (context) => {
    const rawCategory = context.req.query("category");
    if (
      rawCategory &&
      rawCategory !== "overall" &&
      !VALID_CATEGORIES.has(rawCategory as BattleCategory)
    ) {
      return jsonError(
        400,
        "invalid_category",
        "Unsupported scoreboard category",
      );
    }
    const category = (rawCategory ?? "overall") as BattleCategory | "overall";
    try {
      const scoreboard = await services.blindBattle.getScoreboard(category);
      return context.json(scoreboard);
    } catch (error) {
      return jsonError(
        500,
        "scoreboard_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/preference-pairs`, async (context) => {
    const rawCategory = context.req.query("category");
    if (rawCategory && !VALID_CATEGORIES.has(rawCategory as BattleCategory)) {
      return jsonError(400, "invalid_category", "Unsupported category filter");
    }
    try {
      const pairs = await services.blindBattle.exportPreferencePairs(
        rawCategory ? { category: rawCategory as BattleCategory } : undefined,
      );
      return context.json({ pairs });
    } catch (error) {
      return jsonError(
        500,
        "preference_pairs_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.get(`${prefix}/self-refine/proposals`, async (context) => {
    const rawStatus = context.req.query("status");
    if (
      rawStatus !== undefined &&
      rawStatus !== "" &&
      !VALID_PROPOSAL_STATUSES.has(rawStatus as SelfRefineProposalStatus)
    ) {
      return jsonError(
        400,
        "invalid_status",
        "status must be pending, accepted, or dismissed",
      );
    }
    const status =
      rawStatus &&
      VALID_PROPOSAL_STATUSES.has(rawStatus as SelfRefineProposalStatus)
        ? (rawStatus as SelfRefineProposalStatus)
        : undefined;
    try {
      const proposals = await services.selfRefine.listProposals(status);
      return context.json({ proposals });
    } catch (error) {
      return jsonError(
        500,
        "self_refine_list_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.post(`${prefix}/self-refine/run`, async (context) => {
    if (services.shutdownSignal?.aborted) {
      return jsonError(
        503,
        "service_shutting_down",
        "Local Arena is shutting down",
      );
    }
    const parsed = await parseJsonBody(context.req.raw);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (!isRecord(body) || typeof body.modelId !== "string") {
      return jsonError(400, "invalid_request", "modelId is required");
    }
    try {
      const documents = services.loadSelfRefineDocuments
        ? await services.loadSelfRefineDocuments()
        : [];
      const summary = await services.selfRefine.runReviewPass({
        documents,
        modelId: body.modelId,
        signal: requestSignal(context.req.raw),
      });
      return context.json(summary, 200);
    } catch (error) {
      return jsonError(
        400,
        "self_refine_failed",
        sanitizeArenaErrorMessage(error),
      );
    }
  });

  app.post(
    `${prefix}/self-refine/proposals/:proposalId/accept`,
    async (context) => {
      const parsed = await parseJsonBody(context.req.raw);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;
      if (!isRecord(body) || typeof body.variantId !== "string") {
        return jsonError(400, "invalid_request", "variantId is required");
      }
      try {
        const proposal = await services.selfRefine.acceptProposal(
          context.req.param("proposalId"),
          body.variantId,
          services.applySelfRefineRewrite,
        );
        return context.json(proposal, 200);
      } catch (error) {
        return jsonError(
          400,
          "self_refine_accept_failed",
          sanitizeArenaErrorMessage(error),
        );
      }
    },
  );

  app.post(
    `${prefix}/self-refine/proposals/:proposalId/dismiss`,
    async (context) => {
      let body: unknown = {};
      try {
        const text = await readBoundedArenaText(
          context.req.raw,
          MAX_ARENA_HTTP_BODY_BYTES,
        );
        if (text.trim().length > 0) {
          body = JSON.parse(text);
        }
      } catch (error) {
        if (error instanceof ArenaPayloadTooLargeError) {
          return jsonError(413, "payload_too_large", error.message);
        }
        return jsonError(
          400,
          "invalid_json",
          "Request body must be valid JSON",
        );
      }
      if (!isRecord(body)) {
        return jsonError(
          400,
          "invalid_request",
          "Request body must be an object",
        );
      }
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      try {
        const proposal = await services.selfRefine.dismissProposal(
          context.req.param("proposalId"),
          reason,
        );
        return context.json(proposal, 200);
      } catch (error) {
        return jsonError(
          400,
          "self_refine_dismiss_failed",
          sanitizeArenaErrorMessage(error),
        );
      }
    },
  );

  return app;
}
