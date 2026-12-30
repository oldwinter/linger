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
  onlineComputers?: (scope: Scope) => readonly string[],
) {
  interface Binding {
    computerId: string;
    agentId: string;
  }
  // One entry per live context, including multiple rooms on the same Agent.
  const bindings = new Map<string, Set<Binding>>();
  const bind: NonNullable<CrystalDeps["bind"]> = (
    scope,
    computerId,
    agentId,
  ) => {
    const key = scopeKey(scope);
    const active = bindings.get(key) ?? new Set<Binding>();
    const entry = { computerId, agentId };
    active.add(entry);
    bindings.set(key, active);
    return () => {
      active.delete(entry);
      if (!active.size && bindings.get(key) === active) bindings.delete(key);
    };
  };
  function loaded(computerId: string) {
    const report = snapshot(computerId);
    return report?.available
      ? report.models.find((m) => m.state === "loaded" && m.pi_model)?.pi_model
      : undefined;
  }
  const clerk: CrystalDeps["clerk"] = (scope, computerId, agentId) => {
    const key = scopeKey(scope);
    return async (instructions, input) => {
      if (
        !model ||
        !computerId ||
        (onlineComputers && !onlineComputers(scope).includes(computerId))
      )
        return;
      const hot = loaded(computerId);
      if (!hot) return;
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
            model: hot,
            workloadOverrides: {},
          },
          callerPolicy: "force_local",
          requireLoadedPi: true,
          instructions,
          input,
          maxOutputChars: 4096,
          timeoutMs: 15000,
        })
      ).output;
    };
  };
  function manualClerk(scope: Scope): Clerk | undefined {
    const owned = onlineComputers?.(scope);
    for (const { computerId, agentId } of bindings.get(scopeKey(scope)) ?? []) {
      if ((!owned || owned.includes(computerId)) && loaded(computerId))
        return clerk(scope, computerId, agentId);
    }
    // A user can open Settings before any room or Agent context exists.
    const computerId = owned?.find(loaded);
    return computerId ? clerk(scope, computerId, "crystal-prefill") : undefined;
  }
  const deps: CrystalDeps = {
    root,
    clerk,
    bind,
    ...(embeddings ? { embeddings } : {}),
  };
  // This authenticated internal endpoint returns a suggestion only. It never
  // accepts a field update, confirmation, model target or a caller prompt.
  function mount(http: Pick<HttpHost, "mount">, token: string) {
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
          const model = manualClerk(scope);
          if (!model) return new Response(null, { status: 404 });
          const store = agentStore(root, scope);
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
