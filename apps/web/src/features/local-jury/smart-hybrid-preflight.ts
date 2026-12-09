import type { PrivacyHybridEscalationPolicy } from "@/features/privacy-router/api";

export type SmartHybridEscalationReason =
  | "user_requested"
  | "long_context"
  | "deep_coding"
  | "multi_document_synthesis";

export interface SmartHybridPreflightInput {
  readonly body: string;
  readonly policy?: PrivacyHybridEscalationPolicy;
  readonly isLocalRuntime: boolean;
  readonly attachmentCount?: number;
  readonly documentRefCount?: number;
  readonly forceEscalate?: boolean;
}

export interface SmartHybridPreflightVerdict {
  readonly shouldEscalate: boolean;
  readonly reason?: SmartHybridEscalationReason;
  readonly targetRuntime: string;
  readonly targetModel?: string;
  readonly cleanedBrief: string;
  readonly silentLevel1: boolean;
}

const EXPLICIT_CLOUD_PREFIX_RE = /^\/(?:cloud|escalate)(?:\s+|$)/i;
const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;
const LONG_CONTEXT_CHAR_THRESHOLD = 1200;
const DEEP_CODE_LINE_THRESHOLD = 18;

/**
 * Pure, zero-round-trip structural pre-flight classifier for Smart Hybrid
 * ("local-first") mode. Uses ONLY explicit command triggers and structural
 * payload shape (length, fenced code blocks, attachment/document counts) —
 * never natural-language prose or per-language keyword lists.
 */
export function evaluateSmartHybridPreflight(
  input: SmartHybridPreflightInput,
): SmartHybridPreflightVerdict {
  const targetRuntime = input.policy?.cloud_partner_runtime?.trim() || "claude";
  const targetModel = input.policy?.cloud_partner_model?.trim() || undefined;
  const silentLevel1 = input.policy?.silent_level1 ?? true;
  const trimmed = input.body.trim();

  // Explicit /cloud or /escalate prefix always works when Smart Hybrid is enabled
  // or when forceEscalate is requested.
  const prefixMatch = EXPLICIT_CLOUD_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    const stripped = trimmed.slice(prefixMatch[0].length).trim();
    if (stripped.length > 0 && (input.policy?.enabled || input.forceEscalate)) {
      return {
        shouldEscalate: true,
        reason: "user_requested",
        targetRuntime,
        targetModel,
        cleanedBrief: stripped,
        silentLevel1,
      };
    }
  }

  if (input.forceEscalate && trimmed.length > 0) {
    return {
      shouldEscalate: true,
      reason: "user_requested",
      targetRuntime,
      targetModel,
      cleanedBrief: trimmed,
      silentLevel1,
    };
  }

  if (
    !input.isLocalRuntime ||
    !input.policy?.enabled ||
    !input.policy.auto_escalate_complex ||
    trimmed.length === 0
  ) {
    return {
      shouldEscalate: false,
      targetRuntime,
      targetModel,
      cleanedBrief: trimmed,
      silentLevel1,
    };
  }

  // Structural signal 1: Multi-file / multi-document synthesis.
  const totalRefs =
    (input.attachmentCount ?? 0) + (input.documentRefCount ?? 0);
  if (totalRefs >= 2) {
    return {
      shouldEscalate: true,
      reason: "multi_document_synthesis",
      targetRuntime,
      targetModel,
      cleanedBrief: trimmed,
      silentLevel1,
    };
  }

  // Structural signal 2: Deep multi-block or lengthy fenced code payload.
  const codeBlocks = trimmed.match(FENCED_CODE_BLOCK_RE) ?? [];
  const totalCodeLines = codeBlocks.reduce(
    (sum, block) => sum + Math.max(0, block.split("\n").length - 2),
    0,
  );
  if (codeBlocks.length >= 2 || totalCodeLines >= DEEP_CODE_LINE_THRESHOLD) {
    return {
      shouldEscalate: true,
      reason: "deep_coding",
      targetRuntime,
      targetModel,
      cleanedBrief: trimmed,
      silentLevel1,
    };
  }

  // Structural signal 3: Long structured context exceeding lightweight local turn threshold.
  if (trimmed.length >= LONG_CONTEXT_CHAR_THRESHOLD) {
    return {
      shouldEscalate: true,
      reason: "long_context",
      targetRuntime,
      targetModel,
      cleanedBrief: trimmed,
      silentLevel1,
    };
  }

  return {
    shouldEscalate: false,
    targetRuntime,
    targetModel,
    cleanedBrief: trimmed,
    silentLevel1,
  };
}
