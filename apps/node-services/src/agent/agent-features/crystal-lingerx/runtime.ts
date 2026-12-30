// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { isRecord } from "@linger/service-kit";
import { hasBearerToken } from "@linger/service-kit/node";
import {
  scopeKey,
  CrystalObjects,
  type Scope,
} from "@linger/service-kit/crystal-store";
import type { LocalModelsSnapshot } from "@linger/wire-contracts/runner-gateway/types";
import { readBodyWithLimit, type HttpHost } from "../../../http-host.js";
import type { ModelCall } from "../../../runtime-model-call.js";
import type { CrystalDeps } from "./feature.js";
import type { Clerk } from "./extractor.js";
import { prefill } from "./prefill.js";
import { agentStore } from "./store.js";

export function crystalRuntime(
  root: string,
  model: Pick<ModelCall, "text"> | undefined,
  snapshot: (computerId: string) => LocalModelsSnapshot | undefined,
  embeddings?: CrystalDeps["embeddings"],
) {
  const clerks = new Map<string, Clerk>();
  const clerk: CrystalDeps["clerk"] = (scope, computerId, agentId) => {
    const key = scopeKey(scope);
    const call: Clerk = async (instructions, input) => {
      if (!model || !computerId) return;
      const report = snapshot(computerId);
      const hot =
        report?.available &&
        report.models.find((m) => m.state === "loaded" && m.pi_model);
      if (!hot || !hot.pi_model) return;
      // triage owns FAST_BACKGROUND_PRIORITY and does not wake standby models.
      // Pin a live local target, without a per-workload cloud override.
      return (
        await model.text({
          kind: "triage",
          key: "crystal:" + key + ":" + agentId,
          effort: "low",
          placement: {
            agentId,
            computerId,
            ownerActorId: scope.accountId,
            tenantId: scope.tenantId,
            runtimeType: "pi",
            model: hot.pi_model,
          },
          preferHeterogeneousFrom: { localOnly: true },
          instructions,
          input,
          maxOutputChars: 4096,
          timeoutMs: 15000,
        })
      ).output;
    };
    if (computerId) clerks.set(key, call);
    return call;
  };
  const deps: CrystalDeps = {
    root,
    clerk,
    ...(embeddings ? { embeddings } : {}),
  };
  // This authenticated internal endpoint returns a suggestion only. It never
  // accepts a field update, confirmation, model target or a caller prompt.
  function mount(http: HttpHost, token: string) {
    const path = "/internal/v1/crystal/prefill";
    return http.mount({
      prefixes: [path],
      async fetch(request) {
        if (
          !token ||
          !hasBearerToken(
            request.headers.get("authorization") ?? undefined,
            token,
          )
        )
          return new Response(null, { status: 401 });
        if (request.method !== "POST" || new URL(request.url).pathname !== path)
          return new Response(null, { status: 404 });
        try {
          const body = await readBodyWithLimit(request, 1024);
          const data: unknown = body && JSON.parse(body.toString());
          if (
            !isRecord(data) ||
            typeof data.accountId !== "string" ||
            typeof data.tenantId !== "string" ||
            typeof data.id !== "string"
          )
            return new Response(null, { status: 400 });
          const scope: Scope = {
            accountId: data.accountId,
            tenantId: data.tenantId,
          };
          const model = clerks.get(scopeKey(scope));
          if (!model) return new Response(null, { status: 404 });
          const store = agentStore(root, scope);
          if (!store.config().passiveEnabled)
            return new Response(null, { status: 404 });
          const detail = await store.locked(() =>
            new CrystalObjects(store).get(data.id as string),
          );
          return Response.json(await prefill(detail, model));
        } catch {
          return new Response(null, { status: 400 });
        }
      },
    });
  }
  return { deps, mount };
}
