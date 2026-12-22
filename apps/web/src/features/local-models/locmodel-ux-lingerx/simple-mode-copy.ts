import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import type { LocalModel } from "../local-models-queries";
import { modelBaseName } from "../local-models-rules";

/**
 * Extended Simple Mode jargon detector that covers structured quantization /
 * dtype tokens (including IQ3_S, UD-Q4_K_XL, Q4_K_M, Q8_0, BF16, FP16, FP8,
 * 4-bit) and engine/architecture terms alongside FORBIDDEN_SIMPLE_JARGON_RE.
 */
export const SIMPLE_MODE_EXTRA_JARGON_RE =
  /(?:\b(?:UD-)?(?:I?Q\d+(?:[_-][A-Za-z0-9]+)+|I?Q\d+|BF16|FP16|FP8|F16|F32|MXFP4|INT[48]|MLX|llama\.cpp|llama-server|PolyStrata|MoE|Dense|quant(?:ization)?)\b|\b\d+(?:\.\d+)?-?bit\b|\u91cf\u5316)/iu;

const TRAILING_QUANT_SUFFIX_RE =
  /(?:\s*\((?:(?:GSQ-RCO[- ])?(?:UD-)?(?:I?Q\d+(?:[_-][A-Za-z0-9]+)*|BF16|FP16|FP8|F16|F32|MXFP4|INT[48])|\d+(?:\.\d+)?-?bit)\)|(?:[\s:/_-]+)(?:GSQ-RCO[- ])?(?:UD-)?(?:I?Q\d+(?:[_-][A-Za-z0-9]+)+|BF16|FP16|FP8|F16|F32|MXFP4|INT[48]))+$/iu;

const INLINE_QUANT_TOKEN_RE =
  /(?:^|[\s:/_-]+)(?:GSQ-RCO[- ])?(?:UD-)?(?:I?Q\d+(?:[_-][A-Za-z0-9]+)+|BF16|FP16|FP8|F16|F32|MXFP4|INT[48])(?=$|[\s:/_)-])/giu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function containsSimpleModeJargon(text: string | undefined): boolean {
  if (!text) return false;
  return (
    FORBIDDEN_SIMPLE_JARGON_RE.test(text) ||
    SIMPLE_MODE_EXTRA_JARGON_RE.test(text)
  );
}

/**
 * Strips structured quantization and dtype tokens (such as `-Q4_K_M`, `_IQ3_S`,
 * `(Q8_0)`, `-UD-Q4_K_XL`, `-BF16`, `(4-bit)`) from a model title so Simple Mode
 * row titles, progress bar aria-labels, and details headings never leak raw
 * quantization names in EN or zh-CN.
 */
export function formatSimpleModelName(
  model: Pick<
    LocalModel,
    "display_name" | "engine" | "engine_display_name" | "id" | "name" | "quant"
  >,
): string {
  const base = modelBaseName(model).trim();
  let cleaned = base;

  const quant = model.quant?.trim();
  if (quant) {
    const escapedQuant = escapeRegExp(quant);
    cleaned = cleaned.replace(
      new RegExp(
        `(?:\\s*\\(${escapedQuant}\\)|[\\s:/_-]+${escapedQuant})$`,
        "iu",
      ),
      "",
    );
    cleaned = cleaned.replace(
      new RegExp(`(?:^|[\\s:/_-]+)${escapedQuant}(?=$|[\\s:/_)-])`, "giu"),
      "",
    );
  }

  cleaned = cleaned.replace(TRAILING_QUANT_SUFFIX_RE, "");
  cleaned = cleaned.replace(INLINE_QUANT_TOKEN_RE, "");
  cleaned = cleaned
    .replace(/[\s:/_-]+$/gu, "")
    .replace(/\s{2,}/gu, " ")
    .trim();

  return cleaned || base;
}
