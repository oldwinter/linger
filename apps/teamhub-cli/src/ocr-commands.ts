import path from "node:path";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { validateLocalFiles } from "./connector-files.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { readExactHostFile } from "./files/host-file-reader.js";
import { invalidFlag, invalidInput, inputIssue } from "./input-issues.js";

const MAX_LOCAL_OCR_FILE_BYTES = 12 * 1024 * 1024;
const OCR_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const ocrLineSchema = {
  type: "object",
  additionalProperties: false,
  required: ["text", "confidence", "box"],
  properties: {
    text: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    box: {
      type: "array",
      items: {
        type: "array",
        minItems: 2,
        maxItems: 2,
        items: { type: "number" },
      },
    },
  },
} as const;

const ocrOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["text", "lines", "latency_ms", "provider", "model"],
  properties: {
    text: { type: "string" },
    lines: { type: "array", items: ocrLineSchema },
    latency_ms: { type: "number", minimum: 0 },
    provider: { type: "string" },
    model: { type: "string" },
  },
} as const;

function detectImageMime(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return undefined;
}

function parseOptionalModel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!OCR_MODEL_ID_RE.test(trimmed)) {
    throw invalidFlag(
      "--model",
      "invalid_format",
      "OCR model ID must be 1 to 128 alphanumeric/._- characters.",
    );
  }
  return trimmed;
}

export const ocrCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["ocr"],
    toolName: "run_local_ocr",
    description:
      "Recognize text from a local image using the on-device PP-OCRv6 ONNX model.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "ocr",
      "image",
      "text",
      "scan",
      "screenshot",
      "local-models",
      "pp-ocrv6",
      "onnx",
    ],
    discoveryAliases: [
      "extract text from image",
      "local ocr",
      "read screenshot text",
    ],
    usage: ["<image> [flags]"],
    arguments: [
      "<image>  Path to a local PNG, JPEG, WebP, BMP, or TIFF image (up to 12 MiB).",
    ],
    options: {
      "--model": {
        description:
          "Optional local OCR model ID (defaults to pp-ocrv6-medium).",
      },
    },
    examples: [
      "teamhub ocr ./screenshot.png",
      "teamhub ocr ./invoice.jpg --json",
    ],
    notes: [
      "Runs 100% offline on the placed Local Computer using ONNX Runtime and PP-OCRv6.",
      "Requires ONNX Runtime and PP-OCRv6 Medium to be installed in Settings > Models > Local model.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["image_path"],
      properties: {
        image_path: { type: "string", minLength: 1 },
        model: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: ocrOutputSchema,
    async normalize(args, context) {
      assertPositionals(args, 1, 1);
      const rawPath = args.positionals[0] ?? "";
      const [validatedPath] = await validateLocalFiles(
        [rawPath],
        context.cwd,
        MAX_LOCAL_OCR_FILE_BYTES,
        "image",
      );
      if (!validatedPath) {
        throw invalidInput("An image file path is required.", [
          inputIssue("image", "missing", "provide a local image file path."),
        ]);
      }
      const model = parseOptionalModel(option(args, "--model"));
      return {
        input: {
          image_path: validatedPath,
          ...(model ? { model } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const imagePath =
        typeof input.image_path === "string" ? input.image_path : "";
      const model =
        typeof input.model === "string" && input.model.trim() !== ""
          ? input.model.trim()
          : undefined;

      const snapshot = await readExactHostFile(
        path.dirname(imagePath),
        path.basename(imagePath),
        MAX_LOCAL_OCR_FILE_BYTES,
        new AbortController().signal,
      );
      const mimeType = detectImageMime(snapshot.content);
      if (!mimeType) {
        throw invalidInput(
          "The input file must be a valid PNG, JPEG, WebP, BMP, or TIFF image.",
          [
            inputIssue(
              "image",
              "invalid_format",
              "unsupported or corrupted raster image signature.",
            ),
          ],
        );
      }

      const form = new FormData();
      form.set(
        "image",
        new Blob([new Uint8Array(snapshot.content)], { type: mimeType }),
        path.basename(imagePath),
      );
      form.set("mime_type", mimeType);
      if (model) {
        form.set("model", model);
      }

      const response = await client.request(
        "/api/agent/v1/computer/local-ocr",
        {
          method: "POST",
          body: form,
        },
      );
      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new CliError(
          "incomplete_response",
          "The local OCR response was not valid JSON.",
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new CliError(
          "incomplete_response",
          "The local OCR response must be a JSON object.",
        );
      }
      const rec = parsed as Record<string, unknown>;
      const lines = Array.isArray(rec.lines) ? rec.lines : [];
      return {
        text: typeof rec.text === "string" ? rec.text : "",
        lines,
        latency_ms:
          typeof rec.latency_ms === "number" && Number.isFinite(rec.latency_ms)
            ? rec.latency_ms
            : 0,
        provider:
          typeof rec.provider === "string" && rec.provider.trim() !== ""
            ? rec.provider
            : "CPUExecutionProvider",
        model:
          typeof rec.model === "string" && rec.model.trim() !== ""
            ? rec.model
            : (model ?? "pp-ocrv6-medium"),
      };
    },
    render(result) {
      const text = displayText(result.text ?? "").trim();
      const lines = Array.isArray(result.lines) ? result.lines : [];
      const latency =
        typeof result.latency_ms === "number"
          ? Math.round(result.latency_ms)
          : 0;
      const meta = `[model=${displayText(result.model ?? "pp-ocrv6-medium")} provider=${displayText(result.provider ?? "CPUExecutionProvider")} lines=${lines.length} latency=${latency}ms]`;
      if (!text) {
        return `(no text detected)\n${meta}`;
      }
      return `${text}\n${meta}`;
    },
  },
];
