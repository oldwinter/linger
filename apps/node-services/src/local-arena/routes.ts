import { errorMessage, isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import {
  type BattleCategory,
  type BattleVote,
  type BlindBattleManager,
} from "./blind-battle.js";
import {
  createBuiltInPersona,
  createCustomPersona,
  listBuiltInPersonaPresets,
  type BuiltInPersonaPresetId,
  type CyberDebateOrchestrator,
  type DebatePersona,
} from "./cyber-debate.js";
import {
  type SelfRefineDocument,
  type SelfRefineProposalStatus,
  type SelfRefineRunner,
} from "./self-refine.js";

export interface LocalArenaRouteServices {
  readonly debateOrchestrator: CyberDebateOrchestrator;
  readonly blindBattle: BlindBattleManager;
  readonly selfRefine: SelfRefineRunner;
  readonly loadSelfRefineDocuments?: () => Promise<
    readonly SelfRefineDocument[]
  >;
  readonly applySelfRefineRewrite?: (params: {
    readonly documentId: string;
    readonly documentKind: "wiki" | "draft_note";
    readonly rewrittenContent: string;
  }) => Promise<void> | void;
}

const VALID_PRESETS = new Set<BuiltInPersonaPresetId>([
  "sharp_pm",
  "paranoid_security",
  "pragmatic_architect",
  "cost_controller",
]);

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

function jsonError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
): Response {
  return Response.json({ error: { code, message } }, { status });
}

function parsePersonasInput(raw: unknown): DebatePersona[] {
  if (!Array.isArray(raw)) {
    throw new Error("personas must be an array");
  }
  const personas: DebatePersona[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new Error("Each persona entry must be an object");
    }
    const modelId = typeof item.modelId === "string" ? item.modelId : "";
    const presetId = typeof item.presetId === "string" ? item.presetId : "";
    if (presetId && VALID_PRESETS.has(presetId as BuiltInPersonaPresetId)) {
      personas.push(
        createBuiltInPersona(presetId as BuiltInPersonaPresetId, modelId),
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

  app.get(`${prefix}/personas`, (context) => {
    return context.json({ presets: listBuiltInPersonaPresets() });
  });

  app.post(`${prefix}/debates`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!isRecord(body)) {
      return jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      );
    }

    try {
      const personas = parsePersonasInput(body.personas);
      const result = await services.debateOrchestrator.runDebate({
        topic: typeof body.topic === "string" ? body.topic : "",
        context: typeof body.context === "string" ? body.context : undefined,
        personas,
        rounds: typeof body.rounds === "number" ? body.rounds : undefined,
        moderatorModelId:
          typeof body.moderatorModelId === "string"
            ? body.moderatorModelId
            : undefined,
        maxConcurrency:
          typeof body.maxConcurrency === "number"
            ? body.maxConcurrency
            : undefined,
        maxTokensPerTurn:
          typeof body.maxTokensPerTurn === "number"
            ? body.maxTokensPerTurn
            : undefined,
        maxTotalTokens:
          typeof body.maxTotalTokens === "number"
            ? body.maxTotalTokens
            : undefined,
        signal: context.req.raw.signal,
      });
      return context.json(result, 200);
    } catch (error) {
      return jsonError(400, "debate_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/battles`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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

    try {
      const battle = await services.blindBattle.startBattle({
        prompt: typeof body.prompt === "string" ? body.prompt : "",
        systemPrompt:
          typeof body.systemPrompt === "string" ? body.systemPrompt : undefined,
        category: rawCategory as BattleCategory,
        modelIds: [rawModels[0], rawModels[1]],
        maxTokens:
          typeof body.maxTokens === "number" ? body.maxTokens : undefined,
        signal: context.req.raw.signal,
      });
      return context.json(battle, 201);
    } catch (error) {
      return jsonError(400, "battle_start_failed", errorMessage(error));
    }
  });

  app.post(`${prefix}/battles/:battleId/vote`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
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
      return jsonError(400, "battle_vote_failed", errorMessage(error));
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
    const scoreboard = await services.blindBattle.getScoreboard(category);
    return context.json(scoreboard);
  });

  app.get(`${prefix}/preference-pairs`, async (context) => {
    const rawCategory = context.req.query("category");
    if (rawCategory && !VALID_CATEGORIES.has(rawCategory as BattleCategory)) {
      return jsonError(400, "invalid_category", "Unsupported category filter");
    }
    const pairs = await services.blindBattle.exportPreferencePairs(
      rawCategory ? { category: rawCategory as BattleCategory } : undefined,
    );
    return context.json({ pairs });
  });

  app.get(`${prefix}/self-refine/proposals`, async (context) => {
    const rawStatus = context.req.query("status");
    const status: SelfRefineProposalStatus | undefined =
      rawStatus === "pending" ||
      rawStatus === "accepted" ||
      rawStatus === "dismissed"
        ? rawStatus
        : undefined;
    const proposals = await services.selfRefine.listProposals(status);
    return context.json({ proposals });
  });

  app.post(`${prefix}/self-refine/run`, async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return jsonError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!isRecord(body) || typeof body.modelId !== "string") {
      return jsonError(400, "invalid_request", "modelId is required");
    }
    const documents = services.loadSelfRefineDocuments
      ? await services.loadSelfRefineDocuments()
      : [];
    try {
      const summary = await services.selfRefine.runReviewPass({
        documents,
        modelId: body.modelId,
        signal: context.req.raw.signal,
      });
      return context.json(summary, 200);
    } catch (error) {
      return jsonError(400, "self_refine_failed", errorMessage(error));
    }
  });

  app.post(
    `${prefix}/self-refine/proposals/:proposalId/accept`,
    async (context) => {
      let body: unknown;
      try {
        body = await context.req.json();
      } catch {
        return jsonError(
          400,
          "invalid_json",
          "Request body must be valid JSON",
        );
      }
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
        return jsonError(400, "self_refine_accept_failed", errorMessage(error));
      }
    },
  );

  app.post(
    `${prefix}/self-refine/proposals/:proposalId/dismiss`,
    async (context) => {
      let body: unknown = {};
      try {
        const text = await context.req.text();
        if (text.trim().length > 0) {
          body = JSON.parse(text);
        }
      } catch {
        return jsonError(
          400,
          "invalid_json",
          "Request body must be valid JSON",
        );
      }
      const reason =
        isRecord(body) && typeof body.reason === "string"
          ? body.reason
          : undefined;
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
          errorMessage(error),
        );
      }
    },
  );

  return app;
}
