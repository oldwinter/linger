import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import type { LocalModel } from "../local-models-queries";
import { modelBaseName } from "../local-models-rules";

const DEFAULT_SIMPLE_MODEL_FALLBACK = "Local model";

/**
 * Extended Simple Mode jargon detector that covers structured quantization /
 * dtype tokens (including underscore-delimited forms like `Qwen3_IQ3_S`,
 * `UD-Q4_K_XL`, `Q4_K_M`, `Q8_0`, `BF16`, `FP16`, `FP8`, `4-bit`) and
 * inference engine/architecture terms (`oMLX`, `MLX`, `llama.cpp`,
 * `PolyStrata`, `Strata`, `GGUF`, `MoE`, `Dense`) alongside
 * `FORBIDDEN_SIMPLE_JARGON_RE`. Uses alphanumeric boundaries rather than `\b`
 * so underscore-delimited tokens like `Qwen3_IQ3_S` are always detected.
 */
export const SIMPLE_MODE_EXTRA_JARGON_RE =
  /(?:(?:^|[^A-Za-z0-9])(?:(?:GSQ-RCO[-_ ])?(?:UD[-_])?(?:I?Q\d+(?:[_-][A-Za-z0-9]+)+|I?Q\d+)|BF16|FP16|FP8|F16|F32|MXFP4|INT[48]|oMLX|MLX|llama\.cpp|llama-server|PolyStrata|Strata|GGUF|MoE|Dense|quant(?:ization)?|\d+(?:\.\d+)?-?bit)(?=$|[^A-Za-z0-9])|\u91cf\u5316)/iu;

const STRUCTURED_QUANT_CORE =
  "(?:GSQ-RCO[-_ ])?(?:UD[-_])?(?:I?Q\\d+(?:[_-](?:[01]|K|NL|XXS|XS|XL|[SML]))+|BF16|FP16|FP8|F16|F32|MXFP4|INT[48]|\\d+(?:\\.\\d+)?-?bit)";

const PAREN_QUANT_RE = new RegExp(
  `\\s*\\(\\s*(?:${STRUCTURED_QUANT_CORE}|(?:UD[-_])?I?Q\\d+)\\s*\\)`,
  "giu",
);

const DELIMITED_QUANT_RE = new RegExp(
  `(?:^|[\\s·•:/_-]+)${STRUCTURED_QUANT_CORE}(?=$|[\\s·•:/_)-])`,
  "giu",
);

const BARE_DELIMITED_QUANT_RE =
  /(?:[\s·•:/_-]+)(?:UD[-_])?I?Q\d+(?=$|[\s·•:/_)-])/giu;

const ENGINE_NAME_CORE =
  "(?:oMLX|MLX|llama\\.cpp|llama-server|PolyStrata|Strata)";

const PAREN_ENGINE_RE = new RegExp(
  `\\s*\\(\\s*${ENGINE_NAME_CORE}\\s*\\)`,
  "giu",
);

const DELIMITED_ENGINE_RE = new RegExp(
  `(?:^|[\\s·•:/_-]+)${ENGINE_NAME_CORE}(?=$|[\\s·•:/_)-])`,
  "giu",
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stripTokenWithDelimiters(input: string, rawToken: string): string {
  const token = rawToken.trim();
  if (!token) return input;
  const escaped = escapeRegExp(token);
  let next = input.replace(
    new RegExp(`\\s*\\(\\s*${escaped}\\s*\\)`, "giu"),
    "",
  );
  next = next.replace(
    new RegExp(`(?:^|[\\s·•:/_-]+)${escaped}(?=$|[\\s·•:/_)-])`, "giu"),
    "",
  );
  return next;
}

export function containsSimpleModeJargon(text: string | undefined): boolean {
  if (!text) return false;
  return (
    FORBIDDEN_SIMPLE_JARGON_RE.test(text) ||
    SIMPLE_MODE_EXTRA_JARGON_RE.test(text)
  );
}

/**
 * Strips structured quantization / dtype tokens (`-Q4_K_M`, `_IQ3_S`, `(Q8_0)`,
 * `-UD-Q4_K_XL`, `-BF16`, `_FP16`, `(4-bit)`) and engine suffixes (`· oMLX`,
 * `(oMLX)`, `_oMLX`, `llama.cpp`, `PolyStrata`, `MLX`) from a model title so
 * Simple Mode row titles, progress bar labels, and expanded details never leak
 * raw quantization or engine names in EN or zh-CN. Falls back to a safe
 * non-empty label when stripping leaves nothing usable.
 */
export function formatSimpleModelName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  >,
  fallback: string = DEFAULT_SIMPLE_MODEL_FALLBACK,
): string {
  const base = modelBaseName(model).trim();
  let cleaned = base;

  for (let pass = 0; pass < 3; pass += 1) {
    const before = cleaned;
    if (model.engine_display_name) {
      cleaned = stripTokenWithDelimiters(cleaned, model.engine_display_name);
    }
    cleaned = cleaned.replace(PAREN_ENGINE_RE, "");
    cleaned = cleaned.replace(DELIMITED_ENGINE_RE, "");

    if (model.quant) {
      cleaned = stripTokenWithDelimiters(cleaned, model.quant);
    }
    cleaned = cleaned.replace(PAREN_QUANT_RE, "");
    cleaned = cleaned.replace(DELIMITED_QUANT_RE, "");
    cleaned = cleaned.replace(BARE_DELIMITED_QUANT_RE, "");
    cleaned = cleaned.replace(/\(\s*\)/gu, "");
    cleaned = cleaned
      .replace(/^[\s·•:/_-]+|[\s·•:/_-]+$/gu, "")
      .replace(/\s{2,}/gu, " ")
      .trim();
    if (cleaned === before) break;
  }

  const safeFallback = fallback.trim() || DEFAULT_SIMPLE_MODEL_FALLBACK;
  if (!cleaned || containsSimpleModeJargon(cleaned)) {
    return safeFallback;
  }
  return cleaned;
}
