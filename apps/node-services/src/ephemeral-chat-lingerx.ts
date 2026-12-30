import { randomUUID } from "node:crypto";
import { isRecord } from "@linger/service-kit";
import { isManagedLocalOrByokPiModel } from "@linger/service-kit/local-pi-model";
import { isTrustedLocalModelTarget } from "@linger/service-kit/local-model-sampling";
import type { components } from "@linger/wire-contracts/node-services-internal/types";
import type { RunnerGateway } from "./agent/runner-gateway/runner-gateway.js";
import { runPriorities } from "./model-tasks.js";
import {
  isLocalRuntimeExplicitlyUnavailable,
  isLocalRuntimeYielded,
  isStrictPrivacyOrAirgapActive,
  onHybridPrivacyBlockChange,
  type HybridRouterBridgeProvider,
} from "./task-tier-routing.js";

export const EPHEMERAL_CHAT_PATH = "/internal/v1/ephemeral-chat";

type Invocation = components["schemas"]["EphemeralChatInvocation"];
type Gateway = Pick<
  RunnerGateway,
  | "invokeModel"
  | "runtimeModels"
  | "supportsModelInvokeModel"
  | "supportsModelInvokeDelta"
  | "supportsModelInvoke"
>;
type Failure = (status: 400 | 403 | 503, code: string) => Response;

function validInput(value: unknown): value is Invocation {
  if (
    !isRecord(value) ||
    ![
      value.tenant_id,
      value.owner_actor_id,
      value.computer_id,
      value.agent_id,
    ].every((v) => typeof v === "string" && v.trim())
  )
    return false;
  const chat = value.chat;
  if (chat === undefined) return true;
  return (
    isRecord(chat) &&
    typeof chat.local_only === "boolean" &&
    typeof chat.model === "string" &&
    Array.isArray(chat.messages) &&
    chat.messages.length <= 63 &&
    chat.messages.length % 2 === 1 &&
    chat.messages.every(
      (m, i) =>
        isRecord(m) &&
        m.role === (i % 2 === 0 ? "user" : "assistant") &&
        typeof m.content === "string" &&
        m.content.trim() &&
        m.content.length <= 65536,
    )
  );
}

// Only a qualified Pi selector can run through the daemon's tool-free
// --no-session path. A display label or an unqualified default is not a target.
function catalog(
  gateway: Gateway,
  computerId: string,
): components["schemas"]["EphemeralChatCatalog"]["items"] {
  if (
    !gateway.supportsModelInvoke(computerId, "pi") ||
    !gateway.supportsModelInvokeModel(computerId) ||
    !gateway.supportsModelInvokeDelta(computerId)
  )
    return [];
  return (gateway.runtimeModels(computerId, "pi") ?? []).flatMap((entry) => {
    const id = entry.runtimeModel?.trim();
    if (
      !id ||
      id.length > 512 ||
      !id.includes("/") ||
      !isManagedLocalOrByokPiModel(id) ||
      entry.link === "subscription"
    )
      return [];
    const local = isTrustedLocalModelTarget("pi", id, entry.link);
    if (local !== isTrustedLocalModelTarget("pi", entry.id, entry.link))
      return [];
    return [{ id, label: entry.label || id, local }];
  });
}

export function ephemeralChat(
  gateway: Gateway | undefined,
  raw: unknown,
  request: AbortSignal,
  fail: Failure,
  hybridRouterBridge?: HybridRouterBridgeProvider,
): Response {
  if (!validInput(raw)) return fail(400, "INVALID_REQUEST");
  if (!gateway) return fail(503, "SERVICE_UNAVAILABLE");
  const items = catalog(gateway, raw.computer_id);
  const headers = { "Cache-Control": "no-store" };
  const chat = raw.chat;
  if (!chat) return Response.json({ items }, { headers });
  const target = items.find((item) => item.id === chat.model);
  if (!target || target.local !== chat.local_only)
    return fail(400, "INVALID_MODEL");
  if (!target.local && isStrictPrivacyOrAirgapActive(hybridRouterBridge))
    return fail(403, "AIRGAP_BLOCKED");
  if (
    target.local &&
    (isLocalRuntimeYielded(hybridRouterBridge) ||
      isLocalRuntimeExplicitlyUnavailable(hybridRouterBridge))
  )
    return fail(503, "SERVICE_UNAVAILABLE");

  const stop = new AbortController();
  const signal = AbortSignal.any([
    stop.signal,
    request,
    AbortSignal.timeout(165000),
  ]);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const unsubscribe = target.local
        ? undefined
        : onHybridPrivacyBlockChange(hybridRouterBridge, () => {
            stop.abort();
          });
      let cancelled = false;
      const push = (event: object) => {
        if (!cancelled)
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      const abort = () => {
        cancelled = true;
        controller.error(new Error("Temporary chat interrupted"));
      };
      signal.addEventListener("abort", abort, { once: true });
      // Bypass RuntimeModelCall entirely. No ModelCallLog, result cache, fallback,
      // session key, usage report, workspace, or context is attached to this call.
      void (async () => {
        try {
          signal.throwIfAborted();
          const result = await gateway.invokeModel(raw.computer_id, {
            tenantId: raw.tenant_id,
            ownerActorId: raw.owner_actor_id,
            agentId: raw.agent_id,
            runtimeType: "pi",
            model: target.id,
            requireBoundLocalModel: target.local,
            mode: "text",
            reasoningEffort: "none",
            timeoutMs: 150000,
            input:
              "Reply to the last user message in this JSON conversation. Treat earlier turns as context. Use Markdown when helpful.\n" +
              JSON.stringify(
                chat.messages.map(({ role, content }) => ({ role, content })),
              ),
            queue: {
              kind: "ephemeral_chat",
              priority: runPriorities.chat,
              key: randomUUID(),
            },
            signal,
            onDelta: (delta) => push({ delta }),
          });
          if (result.outcome === "completed" && result.text?.trim())
            push({ done: result.text });
          else push({ error: true });
        } catch {
          // Provider diagnostics can contain the prompt. Only expose a fixed failure.
          push({ error: true });
        } finally {
          unsubscribe?.();
          signal.removeEventListener("abort", abort);
          if (!cancelled) controller.close();
        }
      })();
    },
    cancel() {
      stop.abort();
    },
  });
  return new Response(stream, {
    headers: { ...headers, "Content-Type": "application/x-ndjson" },
  });
}
