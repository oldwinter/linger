import { isRecord } from "@linger/service-kit";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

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
  type CyberDebateRequest,
  type DebatePersona,
  type DebateProgressEvent,
  type JuryPersonaProvider,
} from "./cyber-debate.js";
import {
  ArenaPayloadTooLargeError,
  MAX_ARENA_HTTP_BODY_BYTES,
  readBoundedArenaJson,
  sanitizeArenaErrorMessage,
} from "./types.js";

export interface LocalArenaRouteServices {
  readonly debateOrchestrator: CyberDebateOrchestrator;
  readonly shutdownSignal?: AbortSignal;
}

const VALID_PRESETS = new Set<BuiltInPersonaPresetId>(
  Object.keys(BUILT_IN_PERSONA_PRESETS) as BuiltInPersonaPresetId[],
);

const SSE_ENCODER = new TextEncoder();

function encodeSseFrame(event: string, data: unknown): Uint8Array {
  return SSE_ENCODER.encode(
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
  );
}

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

type ParsedDebateInput = Omit<CyberDebateRequest, "signal" | "onEvent">;

async function parseDebateRequest(
  request: Request,
  shutdownSignal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly debateRequest: ParsedDebateInput }
  | { readonly ok: false; readonly response: Response }
> {
  if (shutdownSignal?.aborted) {
    return {
      ok: false,
      response: jsonError(
        503,
        "service_shutting_down",
        "Local Arena is shutting down",
      ),
    };
  }
  const parsed = await parseJsonBody(request);
  if (!parsed.ok) return parsed;
  const body = parsed.data;
  if (!isRecord(body)) {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "Request body must be an object",
      ),
    };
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
        return {
          ok: false,
          response: jsonError(
            400,
            "invalid_request",
            'presetPack "magi_reading_club" cannot be combined with custom personas',
          ),
        };
      }
      const rawModelId =
        typeof body.modelId === "string" && body.modelId.trim().length > 0
          ? body.modelId
          : typeof body.model_id === "string" && body.model_id.trim().length > 0
            ? body.model_id
            : "local-default";
      personas = createMagiReadingPersonas(rawModelId, "local");
    } else if (presetPack !== "") {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_request",
          'presetPack must be "magi_reading_club"',
        ),
      };
    } else {
      personas = parsePersonasInput(body.personas);
    }
    if (body.context !== undefined && typeof body.context !== "string") {
      return {
        ok: false,
        response: jsonError(400, "invalid_request", "context must be a string"),
      };
    }
    if (
      body.moderatorModelId !== undefined &&
      typeof body.moderatorModelId !== "string"
    ) {
      return {
        ok: false,
        response: jsonError(
          400,
          "invalid_request",
          "moderatorModelId must be a string",
        ),
      };
    }
    const moderatorProvider = parseOptionalProvider(
      body.moderatorProvider,
      "moderatorProvider",
    );
    const isMagiMode =
      presetPack === "magi_reading_club" || isMagiReadingPresetSet(personas);
    if (isMagiMode) {
      if (moderatorProvider === "cloud") {
        return {
          ok: false,
          response: jsonError(
            400,
            "invalid_request",
            "MAGI Reading Club is strictly local-only and cannot use cloud moderatorProvider",
          ),
        };
      }
      if (personas.some((p) => p.provider === "cloud")) {
        return {
          ok: false,
          response: jsonError(
            400,
            "invalid_request",
            "MAGI Reading Club is strictly local-only and cannot use cloud personas",
          ),
        };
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

    return {
      ok: true,
      debateRequest: {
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
      },
    };
  } catch (error) {
    return {
      ok: false,
      response: jsonError(
        400,
        "debate_failed",
        sanitizeArenaErrorMessage(error),
      ),
    };
  }
}

/**
 * Creates a standalone Hono HTTP app exposing `/jury` debate endpoints under a
 * caller-chosen prefix (default `/internal/v1/local-arena`).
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
    const parsed = await parseDebateRequest(
      context.req.raw,
      services.shutdownSignal,
    );
    if (!parsed.ok) return parsed.response;

    try {
      const result = await services.debateOrchestrator.runDebate({
        ...parsed.debateRequest,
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

  app.post(`${prefix}/debates/stream`, async (context) => {
    const parsed = await parseDebateRequest(
      context.req.raw,
      services.shutdownSignal,
    );
    if (!parsed.ok) return parsed.response;

    const reqSignal = context.req.raw.signal;
    const shutdownSignal = services.shutdownSignal;
    const streamAbort = new AbortController();

    const abortFromParent = (source: AbortSignal): void => {
      if (!streamAbort.signal.aborted) {
        streamAbort.abort(
          source.reason ?? new Error("Debate SSE stream aborted"),
        );
      }
    };
    const onReqAbort = (): void => abortFromParent(reqSignal);
    const onShutdownAbort = (): void => {
      if (shutdownSignal) abortFromParent(shutdownSignal);
    };

    if (reqSignal.aborted) {
      onReqAbort();
    } else {
      reqSignal.addEventListener("abort", onReqAbort, { once: true });
    }
    if (shutdownSignal) {
      if (shutdownSignal.aborted) {
        onShutdownAbort();
      } else {
        shutdownSignal.addEventListener("abort", onShutdownAbort, {
          once: true,
        });
      }
    }

    const cleanupListeners = (): void => {
      reqSignal.removeEventListener("abort", onReqAbort);
      shutdownSignal?.removeEventListener("abort", onShutdownAbort);
    };

    // Validate request parameters and 24 GB memory guard synchronously before
    // committing to an SSE response so client/guard rejections return JSON.
    try {
      services.debateOrchestrator.preflightDebate({
        ...parsed.debateRequest,
        signal: streamAbort.signal,
      });
    } catch (error) {
      cleanupListeners();
      if (error instanceof JuryMemoryGuardError) {
        return jsonError(
          error.statusCode,
          error.code,
          sanitizeArenaErrorMessage(error),
        );
      }
      return jsonError(400, "debate_failed", sanitizeArenaErrorMessage(error));
    }

    let closed = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enqueue = (event: string, data: unknown): void => {
          if (closed || streamAbort.signal.aborted) return;
          try {
            controller.enqueue(encodeSseFrame(event, data));
          } catch {
            closed = true;
          }
        };
        const closeStream = (): void => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream already closed or cancelled by client disconnect.
          }
        };

        void services.debateOrchestrator
          .runDebate({
            ...parsed.debateRequest,
            signal: streamAbort.signal,
            onEvent: (event: DebateProgressEvent) => {
              enqueue("progress", event);
            },
          })
          .then((result) => {
            enqueue("result", result);
            closeStream();
          })
          .catch((error: unknown) => {
            if (!streamAbort.signal.aborted) {
              const code =
                error instanceof JuryMemoryGuardError
                  ? error.code
                  : "debate_failed";
              enqueue("error", {
                code,
                message: sanitizeArenaErrorMessage(error),
              });
            }
            closeStream();
          })
          .finally(() => {
            cleanupListeners();
          });
      },
      cancel() {
        closed = true;
        if (!streamAbort.signal.aborted) {
          streamAbort.abort(new Error("Debate SSE client disconnected"));
        }
        cleanupListeners();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  });

  return app;
}
