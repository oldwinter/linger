import path from "node:path";
import { sanitizeSuggestedCommand } from "./command-errors.js";
import { readConnectorFile, saveConnectorBytes } from "./connector-files.js";
import { displayText } from "./display-text.js";
import { savedFiles, type GenerationProvider } from "./connector-media.js";
import {
  optionalFields,
  record,
  requiredString,
  type ConnectorRuntime,
  type Json,
} from "./connector-runtime.js";
import { array, id, rootSchema, str } from "./connector-schemas.js";
import { CliError } from "./errors.js";
import { readBounded } from "./http-client.js";

export const LOCAL_DEFAULT_IMAGE_MODEL = "flux2-klein-4b";
export const LOCAL_SUPPORTED_IMAGE_MODELS = [
  "flux2-klein-4b",
  "z-image-turbo",
] as const;

export const LOCAL_DEFAULT_VIDEO_MODEL = "wan2.1-t2v-1.3b";
export const LOCAL_SUPPORTED_VIDEO_MODELS = ["wan2.1-t2v-1.3b"] as const;

const HEAVY_VIDEO_MODEL_PATTERNS = [
  "14b",
  "wan2.2",
  "hunyuan",
  "skyreels",
  "mochi-1",
  "cogvideox-5b",
] as const;

const MAX_LOCAL_REFERENCE_BYTES = 16 * 1024 * 1024;
const MAX_LOCAL_IMAGE_ARTIFACT_BYTES = 20 * 1024 * 1024;
const MAX_LOCAL_VIDEO_ARTIFACT_BYTES = 64 * 1024 * 1024;

const ALLOWED_LOCAL_IMAGE_PARAMETER_KEYS = new Set([
  "prompt",
  "negative_prompt",
  "width",
  "height",
  "steps",
  "guidance",
  "seed",
  "disallow_soft_yield",
]);

const ALLOWED_LOCAL_VIDEO_PARAMETER_KEYS = new Set([
  "prompt",
  "negative_prompt",
  "width",
  "height",
  "fps",
  "duration_seconds",
  "num_frames",
  "steps",
  "guidance",
  "seed",
  "disallow_soft_yield",
]);

const localMediaOutput = rootSchema(
  {
    requestId: id,
    modality: { enum: ["image", "video"] },
    model: id,
    status: { enum: ["queued", "running", "completed", "failed"] },
    width: { type: "integer", minimum: 1 },
    height: { type: "integer", minimum: 1 },
    fps: { type: "integer", minimum: 1 },
    durationSeconds: { type: "integer", minimum: 1 },
    numFrames: { type: "integer", minimum: 1 },
    steps: { type: "integer", minimum: 1 },
    seed: { type: "integer", minimum: 0 },
    sizeBytes: { type: "integer", minimum: 0 },
    sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
    contentType: str,
    artifactPath: str,
    arbiterStrategy: { enum: ["coexist", "soft_yield", "exclusive_lease"] },
    yieldedModels: array(str),
    yieldReason: str,
    durationMs: { type: "integer", minimum: 0 },
    error: str,
    files: savedFiles,
    nextCommand: str,
    warning: str,
  },
  ["requestId", "model", "status"],
);

export const localGeneration: GenerationProvider = {
  outputSchema: localMediaOutput,
  bindings: () => [],
  execute: executeLocal,
};

const mimeExtensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

function extensionWarning(
  output: string,
  contentType: string,
): string | undefined {
  const actual = mimeExtensions[contentType.toLowerCase()];
  if (!actual) return undefined;
  const named = path
    .extname(output)
    .slice(1)
    .toLowerCase()
    .replace(/^jpeg$/u, "jpg");
  if (named === actual) return undefined;
  return `The file holds ${actual} data but ${named ? `is named .${named}` : "has no extension"}; rename it to end in .${actual} before opening or sharing it.`;
}

function quoteLocalResumeArg(value: unknown): string {
  const text = String(value);
  // Quote arguments containing whitespace with double quotes so cmd.exe,
  // PowerShell, POSIX shells, fish, and CommandLineToArgvW all keep them as
  // one literal token. Fall back to single quotes if the value contains `"`,
  // so sanitizeSuggestedCommand fails closed instead of allowing quote splits.
  if (/\s/u.test(text) && !text.includes('"')) {
    return `"${text}"`;
  }
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function localResumeCommand(input: Json, requestId: string): string {
  return [
    `teamhub ${input.type as string}-gen --provider local --model ${input.model as string}`,
    `--job ${quoteLocalResumeArg(requestId)}`,
    ...(input.output === undefined
      ? []
      : [`--output ${quoteLocalResumeArg(input.output)}`]),
  ].join(" ");
}

function safeLocalResumeCommand(
  input: Json,
  requestId: string,
): string | undefined {
  return (
    sanitizeSuggestedCommand(localResumeCommand(input, requestId)) ??
    sanitizeSuggestedCommand(
      localResumeCommand({ ...input, output: undefined }, requestId),
    )
  );
}

async function readJsonBody(response: Response): Promise<Json> {
  const text = await response.text();
  try {
    return record(JSON.parse(text), "local media response");
  } catch {
    throw new CliError(
      "incomplete_response",
      "The local media response was not valid JSON.",
    );
  }
}

async function listLocalModels(
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  const outputType = input.type === "video" ? "video" : "image";
  const body = optionalFields({
    output_type: outputType,
    model: input.model,
  });
  const response = await runtime.context.client.request(
    "/api/agent/v1/computer/local-media/models",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const data = await readJsonBody(response);
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const models = rawModels.map((item) => {
    const row = record(item, "local model preset");
    return optionalFields({
      modelId: requiredString(row.model_id, "local model ID"),
      name: typeof row.name === "string" ? row.name : undefined,
      outputType:
        row.output_type === "image" || row.output_type === "video"
          ? row.output_type
          : outputType,
      description:
        typeof row.description === "string" ? row.description : undefined,
      price: {
        unitPrice: typeof row.unit_price === "number" ? row.unit_price : 0,
        unit: typeof row.unit === "string" ? row.unit : outputType,
        currency: typeof row.currency === "string" ? row.currency : "USD",
      },
      parameters: Array.isArray(row.parameters) ? row.parameters : undefined,
      inputs: Array.isArray(row.inputs) ? row.inputs : undefined,
    });
  });
  return optionalFields({
    models,
    hasMore: false,
    pricingStatus:
      data.pricing_status === "available" ||
      data.pricing_status === "partial" ||
      data.pricing_status === "unavailable"
        ? data.pricing_status
        : "available",
    warning: typeof data.warning === "string" ? data.warning : undefined,
  });
}

async function saveLocalArtifact(
  artifactPath: string,
  output: string,
  maxBytes: number,
  runtime: ConnectorRuntime,
): Promise<Json[]> {
  if (
    !artifactPath.startsWith("/api/agent/v1/computer/local-media/artifacts/")
  ) {
    throw new CliError(
      "incomplete_response",
      "The local media artifact path is invalid.",
    );
  }
  const response = await runtime.context.client.request(artifactPath, {
    method: "GET",
  });
  const contentType =
    response.headers.get("content-type")?.split(";", 1)[0]?.trim() ?? "";
  const bytes = await readBounded(response, maxBytes);
  const saved = await saveConnectorBytes(bytes, output, runtime.context);
  return [
    optionalFields({
      url: artifactPath,
      ...saved,
      warning: extensionWarning(output, contentType),
    }),
  ];
}

async function formatLocalJobResult(
  data: Json,
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  const requestId = requiredString(data.request_id, "local media request ID");
  const model = requiredString(data.model, "local media model ID");
  const status = requiredString(data.status, "local media status");
  const artifactPath =
    typeof data.artifact_path === "string" ? data.artifact_path : undefined;
  const video = input.type === "video" || data.modality === "video";

  let files: Json[] | undefined;
  if (status === "completed" && typeof input.output === "string") {
    if (!artifactPath)
      throw new CliError(
        "incomplete_response",
        `The completed local ${input.type === "video" ? "video" : "image"} job did not return an artifact path.`,
      );
    try {
      files = await saveLocalArtifact(
        artifactPath,
        input.output,
        video ? MAX_LOCAL_VIDEO_ARTIFACT_BYTES : MAX_LOCAL_IMAGE_ARTIFACT_BYTES,
        runtime,
      );
    } catch (error) {
      if (!video || !isVideoTransportError(error)) throw error;
      throw resumableVideoError(
        input,
        requestId,
        `Video job ${requestId} completed, but the artifact download failed. Check this job again to download it without resubmitting.`,
      );
    }
  }

  const needsFollowUp =
    status === "queued" ||
    status === "running" ||
    (status === "completed" &&
      input.output === undefined &&
      artifactPath !== undefined);

  return optionalFields({
    requestId,
    modality:
      data.modality === "image" || data.modality === "video"
        ? data.modality
        : undefined,
    model,
    status,
    width: typeof data.width === "number" ? data.width : undefined,
    height: typeof data.height === "number" ? data.height : undefined,
    fps: typeof data.fps === "number" ? data.fps : undefined,
    durationSeconds:
      typeof data.duration_seconds === "number"
        ? data.duration_seconds
        : undefined,
    numFrames:
      typeof data.num_frames === "number" ? data.num_frames : undefined,
    steps: typeof data.steps === "number" ? data.steps : undefined,
    seed: typeof data.seed === "number" ? data.seed : undefined,
    sizeBytes:
      typeof data.size_bytes === "number" ? data.size_bytes : undefined,
    sha256: typeof data.sha256 === "string" ? data.sha256 : undefined,
    contentType:
      typeof data.content_type === "string" ? data.content_type : undefined,
    artifactPath,
    arbiterStrategy:
      typeof data.arbiter_strategy === "string"
        ? data.arbiter_strategy
        : undefined,
    yieldedModels: Array.isArray(data.yielded_models)
      ? data.yielded_models.filter(
          (item): item is string => typeof item === "string",
        )
      : undefined,
    yieldReason:
      typeof data.yield_reason === "string" ? data.yield_reason : undefined,
    durationMs:
      typeof data.duration_ms === "number" ? data.duration_ms : undefined,
    error: typeof data.error === "string" ? data.error : undefined,
    files,
    nextCommand: needsFollowUp
      ? safeLocalResumeCommand(input, requestId)
      : undefined,
  });
}

function isVideoTransportError(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  const status = error.details.http_status;
  return (
    error.code === "connection_failed" ||
    status === 408 ||
    (typeof status === "number" && status >= 500 && status < 600)
  );
}

// A failed status read can be repeated by ID. A lost submit response cannot
// be replayed safely, even when the transport reports a connection failure.
async function requestLocalVideo(
  runtime: ConnectorRuntime,
  input: Json,
  endpoint: string,
  body: string | Blob,
  jobId?: string,
): Promise<Json> {
  let response: Response;
  try {
    if (!jobId) runtime.writeAttempts++;
    response = await runtime.context.client.request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (
      !isVideoTransportError(error) &&
      !(
        error.code === "dependency_unavailable" &&
        error.details.http_status === undefined
      )
    )
      throw error;
    // TeamHub rejects a fenced submit or a missing engine before a job
    // can start. Older relays also use dependency_unavailable for timeouts.
    if (
      !jobId &&
      error.details.http_status === 503 &&
      (error.code === "service_upgrading" ||
        error.code === "provider_unavailable")
    )
      throw error;
    throw videoResponseLost(input, jobId);
  }
  try {
    const data = await readJsonBody(response);
    requiredString(data.request_id, "local media request ID");
    return data;
  } catch {
    throw videoResponseLost(input, jobId);
  }
}

function videoResponseLost(input: Json, jobId?: string): CliError {
  if (!jobId) {
    return new CliError(
      "outcome_unknown",
      "Local video submission outcome is unknown. Received no job ID. Do not resubmit. Check the Local Computer for an existing job.",
      { dispatched: true, retryable: false },
    );
  }
  return resumableVideoError(
    input,
    jobId,
    `The local status check for video job ${jobId} timed out or was interrupted. Completion is pending confirmation. Check this job again without resubmitting.`,
  );
}

function resumableVideoError(
  input: Json,
  jobId: string,
  message: string,
): CliError {
  const next = safeLocalResumeCommand(input, jobId);
  return new CliError("connection_failed", message, {
    request_id: jobId,
    next_command: next,
    retryable: true,
  });
}

async function checkLocalJob(
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  const jobId = (input.jobIds as string[])[0]!;
  const endpoint = `/api/agent/v1/computer/local-media/jobs/${encodeURIComponent(jobId)}`;
  const data =
    input.type === "video"
      ? await requestLocalVideo(runtime, input, endpoint, "{}", jobId)
      : await readJsonBody(
          await runtime.context.client.request(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
        );
  return formatLocalJobResult(data, input, runtime);
}

async function generateLocalImage(
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  const model =
    (input.model as string | undefined) ?? LOCAL_DEFAULT_IMAGE_MODEL;
  if (!(LOCAL_SUPPORTED_IMAGE_MODELS as readonly string[]).includes(model)) {
    throw new CliError(
      "invalid_input",
      `Unsupported local image model ${model}; run teamhub image-gen --provider local --price.`,
      {
        retryable: false,
        dispatched: false,
        next_command: "teamhub image-gen --provider local --price",
      },
    );
  }
  const parameters = record(input.parameters ?? {}, "parameters");
  for (const key of Object.keys(parameters)) {
    if (!ALLOWED_LOCAL_IMAGE_PARAMETER_KEYS.has(key)) {
      throw new CliError(
        "invalid_input",
        `Local image model ${model} has no parameter ${key}; run teamhub image-gen --provider local --price --model ${model}.`,
        {
          retryable: false,
          dispatched: false,
          next_command: `teamhub image-gen --provider local --price --model ${model}`,
        },
      );
    }
  }
  const files = (input.files ?? []) as { field: string; path: string }[];
  if (files.length > 1) {
    throw new CliError(
      "invalid_input",
      "Local image editing accepts at most one --file image=<path> reference.",
    );
  }
  const reference = files[0];
  if (reference) {
    if (reference.field !== "image") {
      throw new CliError(
        "invalid_input",
        `Local image editing uses --file image=<path>, not ${reference.field}.`,
      );
    }
    if (model !== LOCAL_DEFAULT_IMAGE_MODEL) {
      throw new CliError(
        "invalid_input",
        `Local model ${model} does not support reference image editing; use --model ${LOCAL_DEFAULT_IMAGE_MODEL}.`,
      );
    }
  }

  let response: Response;
  if (reference) {
    const snapshot = runtime.files.find(
      (item) => item.localPath === reference.path,
    );
    if (!snapshot) {
      throw new CliError(
        "incomplete_response",
        "An input file snapshot is missing.",
      );
    }
    if (snapshot.sizeBytes > MAX_LOCAL_REFERENCE_BYTES) {
      throw new CliError(
        "invalid_input",
        "Local reference image exceeds the 16 MiB limit.",
      );
    }
    const bytes = await readConnectorFile(snapshot);
    const form = new FormData();
    form.set("model", model);
    form.set("prompt", displayText(parameters.prompt ?? ""));
    if (parameters.negative_prompt !== undefined)
      form.set("negative_prompt", displayText(parameters.negative_prompt));
    if (parameters.width !== undefined)
      form.set("width", displayText(parameters.width));
    if (parameters.height !== undefined)
      form.set("height", displayText(parameters.height));
    if (parameters.steps !== undefined)
      form.set("steps", displayText(parameters.steps));
    if (parameters.guidance !== undefined)
      form.set("guidance", displayText(parameters.guidance));
    if (parameters.seed !== undefined)
      form.set("seed", displayText(parameters.seed));
    form.set(
      "image",
      new Blob([new Uint8Array(bytes)], {
        type: snapshot.mimetype || "application/octet-stream",
      }),
      snapshot.name,
    );
    response = await runtime.context.client.request(
      "/api/agent/v1/computer/local-media/images/generations",
      {
        method: "POST",
        body: form,
      },
    );
  } else {
    const body = optionalFields({
      model,
      prompt: parameters.prompt,
      negative_prompt: parameters.negative_prompt,
      width: parameters.width,
      height: parameters.height,
      steps: parameters.steps,
      guidance: parameters.guidance,
      seed: parameters.seed,
      disallow_soft_yield: parameters.disallow_soft_yield,
    });
    response = await runtime.context.client.request(
      "/api/agent/v1/computer/local-media/images/generations",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }

  const data = await readJsonBody(response);
  return formatLocalJobResult(data, { ...input, model }, runtime);
}

async function generateLocalVideo(
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  const model =
    (input.model as string | undefined) ?? LOCAL_DEFAULT_VIDEO_MODEL;
  const lower = model.toLowerCase();
  if (HEAVY_VIDEO_MODEL_PATTERNS.some((pattern) => lower.includes(pattern))) {
    throw new CliError(
      "invalid_input",
      `Local video model ${model} exceeds the 24 GB unified memory ceiling and causes Metal OOM; use --model ${LOCAL_DEFAULT_VIDEO_MODEL}.`,
    );
  }
  if (!(LOCAL_SUPPORTED_VIDEO_MODELS as readonly string[]).includes(model)) {
    throw new CliError(
      "invalid_input",
      `Unsupported local video model ${model}; run teamhub video-gen --provider local --price.`,
      {
        retryable: false,
        dispatched: false,
        next_command: "teamhub video-gen --provider local --price",
      },
    );
  }
  const parameters = record(input.parameters ?? {}, "parameters");
  for (const key of Object.keys(parameters)) {
    if (!ALLOWED_LOCAL_VIDEO_PARAMETER_KEYS.has(key)) {
      throw new CliError(
        "invalid_input",
        `Local video model ${model} has no parameter ${key}; run teamhub video-gen --provider local --price --model ${model}.`,
        {
          retryable: false,
          dispatched: false,
          next_command: `teamhub video-gen --provider local --price --model ${model}`,
        },
      );
    }
  }
  const files = (input.files ?? []) as { field: string; path: string }[];
  if (files.length > 0) {
    throw new CliError(
      "invalid_input",
      `Local text-to-video model ${model} does not accept --file reference inputs.`,
    );
  }

  const body = optionalFields({
    model,
    prompt: parameters.prompt,
    negative_prompt: parameters.negative_prompt,
    width: parameters.width,
    height: parameters.height,
    fps: parameters.fps,
    duration_seconds: parameters.duration_seconds,
    num_frames: parameters.num_frames,
    steps: parameters.steps,
    guidance: parameters.guidance,
    seed: parameters.seed,
    disallow_soft_yield: parameters.disallow_soft_yield,
  });

  const data = await requestLocalVideo(
    runtime,
    input,
    "/api/agent/v1/computer/local-media/videos/generations",
    // The HTTP client only retries repeatable bodies on an upgrade fence.
    // Keep even a fenced generation POST single-shot.
    new Blob([JSON.stringify(body)], { type: "application/json" }),
  );
  return formatLocalJobResult(data, { ...input, model }, runtime);
}

async function executeLocal(
  input: Json,
  runtime: ConnectorRuntime,
): Promise<Json> {
  if (input.mode === "price") return listLocalModels(input, runtime);
  if (input.mode === "job") return checkLocalJob(input, runtime);
  if (input.type === "video") return generateLocalVideo(input, runtime);
  return generateLocalImage(input, runtime);
}
