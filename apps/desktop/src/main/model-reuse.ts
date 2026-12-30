import { z } from "zod";

import type { ModelReuseApi, ModelReuseData } from "../shared/model-reuse.js";
import {
  LOCAL_MODELS_UX_IPC,
  type LocalModelStorageResult,
} from "../shared/local-models-ux-api.js";

const id = z.string().regex(/^ref\/[a-f0-9]{32}$/);
const token = z.string().min(16).max(128);

const reuseRequest = z.union([
  z.object({ action: z.enum(["add", "list", "pending"]) }).strict(),
  z.object({ action: z.literal("remove"), id }).strict(),
  z.object({ action: z.enum(["confirm", "cancel"]), token }).strict(),
]);

const view = z.object({
  directories: z
    .array(
      z.object({ id, name: z.string(), unavailable: z.boolean().optional() }),
    )
    .nullable()
    .transform((v) => v ?? []),
  models: z
    .array(
      z.object({
        id,
        name: z.string(),
        source: id,
        format: z.string(),
        bytes: z.number().int().positive(),
      }),
    )
    .nullable()
    .transform((v) => v ?? []),
  duplicates: z.number().int().nonnegative(),
  pending: z
    .array(
      z.object({
        code: z.enum(["vision_memory", "vision_projector"]),
        model: z.string(),
        token,
        released: z.literal(true),
      }),
    )
    .optional(),
});

// An untrusted renderer can ask to open a native picker, never name a path.
// Validate the response too, dropping any unexpected daemon-only fields.
export function modelReuseApi(
  bridge: { pickModelsDir(): Promise<{ path: string | null }> },
  call: (
    method: "POST",
    route: string,
    body: Record<string, unknown>,
    map: (data: Record<string, unknown>) => ModelReuseData,
    code: string,
    timeout: number,
  ) => Promise<LocalModelStorageResult<ModelReuseData>>,
): ModelReuseApi {
  return async (request) => {
    const body: Record<string, unknown> = { ...request };
    if (request.action === "add") {
      const { path } = await bridge.pickModelsDir();
      if (!path)
        return {
          ok: false,
          code: "PICK_CANCELLED",
          message: "Folder selection cancelled.",
        };
      body.path = path;
    }
    return call(
      "POST",
      "/v1/local-models/storage/reuse",
      body,
      (data) => view.parse(data),
      "MODEL_REUSE_FAILED",
      request.action === "confirm" ? 130_000 : 25_000,
    );
  };
}

export function registerModelReuse(
  register: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  validate: (value: unknown) => unknown,
  bridge: { reuseModels: ModelReuseApi },
) {
  register(LOCAL_MODELS_UX_IPC.reuseModels, (req) =>
    bridge.reuseModels(reuseRequest.parse(validate(req))),
  );
}
