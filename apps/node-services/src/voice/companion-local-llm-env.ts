import {
  inspectLocalArenaOmlxDescriptor,
  resolveArenaOmlxDescriptorPath,
} from "../local-arena/omlx-runtime.js";
import {
  assertLoopbackUrl,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
} from "../local-arena/types.js";

/**
 * Resolves loopback-only local LLM environment variables for the offline Voice
 * Companion worker without placing plaintext API keys in logs or activation
 * digests. Explicit env overrides win; otherwise the daemon-written
 * `omlx-runtime.json` descriptor path and loopback base URL are forwarded so
 * the worker reads Bearer credentials directly from disk and handles key
 * rotation automatically.
 */
export function resolveCompanionLocalLlmEnv(
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  const result: Record<string, string> = {};
  const descriptorFile =
    resolveArenaOmlxDescriptorPath({ environment: env }) ?? "";
  if (descriptorFile) {
    result.LINGER_OMLX_DESCRIPTOR_FILE = descriptorFile;
  }

  const explicitCandidates = [
    env.VOICE_LOCAL_LLM_URL?.trim(),
    env.LOCAL_AI_LAB_LLM_URL?.trim(),
    env.LINGER_LOCAL_INFERENCE_URL?.trim(),
    env.OMLX_BASE_URL?.trim(),
  ];
  for (const candidate of explicitCandidates) {
    if (!candidate) continue;
    try {
      const normalized =
        normalizeLoopbackChatCompletionsUrl(candidate).toString();
      result.VOICE_LOCAL_LLM_URL = normalized;
      if (env.LOCAL_AI_LAB_LLM_URL !== undefined) {
        result.LOCAL_AI_LAB_LLM_URL = "";
      }
      if (env.LINGER_LOCAL_INFERENCE_URL !== undefined) {
        result.LINGER_LOCAL_INFERENCE_URL = "";
      }
      if (env.OMLX_BASE_URL !== undefined) {
        result.OMLX_BASE_URL = "";
      }
      return result;
    } catch {
      // Ignore non-loopback or malformed overrides and continue fallback chain.
    }
  }

  if (descriptorFile) {
    if (env.LOCAL_AI_LAB_LLM_URL !== undefined) {
      result.LOCAL_AI_LAB_LLM_URL = "";
    }
    if (env.LINGER_LOCAL_INFERENCE_URL !== undefined) {
      result.LINGER_LOCAL_INFERENCE_URL = "";
    }
    const descriptorState = inspectLocalArenaOmlxDescriptor(
      descriptorFile,
      assertLoopbackUrl,
    );
    if (descriptorState.kind === "omlx") {
      try {
        assertLoopbackUrl(descriptorState.descriptor.baseUrl);
        const managedUrl = normalizeLoopbackChatCompletionsUrl(
          descriptorState.descriptor.baseUrl,
        ).toString();
        result.VOICE_LOCAL_LLM_URL = managedUrl;
        result.OMLX_BASE_URL = managedUrl;
        return result;
      } catch {
        // Ignore invalid descriptor URL and fall back to default loopback oMLX.
      }
    }
    // Forward default loopback URL when the daemon has not written an oMLX
    // descriptor yet or while a retrieval-only fallback owns omlx-runtime.json,
    // so HttpLoopbackLlmClient stays wired without hitting the retrieval proxy.
    result.VOICE_LOCAL_LLM_URL = DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL;
    result.OMLX_BASE_URL = DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL;
    return result;
  }

  for (const invalidInheritedKey of [
    "VOICE_LOCAL_LLM_URL",
    "LOCAL_AI_LAB_LLM_URL",
    "LINGER_LOCAL_INFERENCE_URL",
    "OMLX_BASE_URL",
  ] as const) {
    if (env[invalidInheritedKey]?.trim()) {
      result[invalidInheritedKey] = "";
    }
  }

  return result;
}
