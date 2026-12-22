import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  bootstrapAgentManager,
  type AgentManagerApplication,
} from "../../../src/agent/bootstrap/bootstrap-agent-manager.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import { createTeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubAgentCliCredentialIssuer } from "../../../src/agent/runner-gateway/agent-cli-credential-issuer.js";
import { createComputerDaemonIdentityVerifier } from "../../../src/agent/runner-gateway/daemon-identity-verifier.js";
import { createTeamHubLocalComputerRegistry } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import { TeamHubRunnerCredentialAuthority } from "../../../src/agent/runner-gateway/runner-credential-authority.js";
import { RunnerGateway } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  cleanupP0DaemonBuild,
  ensureP0DaemonBinaries,
} from "./p0-daemon-build.js";

type LiveRuntimeType = "antigravity" | "codex";

interface LiveRunnerSpec {
  readonly runRoot: string;
  readonly isolatedHome: string;
  readonly resultFile: string;
  readonly timeoutMs: number;
  readonly runtimes: ReadonlyArray<{
    readonly type: LiveRuntimeType;
    readonly executablePath: string;
    readonly version: string;
  }>;
}

interface LiveRuntimeExecutionReport {
  readonly status: "passed" | "failed";
  readonly model_used?: string;
  readonly duration_ms: number;
  readonly phase1_status: string;
  readonly phase2_status: string;
  readonly adopted_instance_id?: string;
  readonly session_id_preserved: boolean;
  readonly legacy_file_preserved: boolean;
  readonly context_conflict_count: number;
  readonly reply_undelivered_count: number;
  readonly phase1_reply_received: boolean;
  readonly phase2_reply_received: boolean;
  readonly error?: string;
}

interface CommittedRoomMessage {
  readonly messageId: string;
  readonly roomId: string;
  readonly inboxId: string;
  readonly agentId: string;
  readonly runId?: string;
  readonly text: string;
  readonly continuing: boolean;
  readonly createdAtMs: number;
}

interface DurableRunRecord {
  readonly run_id: string;
  readonly context_key: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  attempt_count: number;
  readonly initial_input_ids: string[];
  readonly steer_input_ids: string[];
  readonly input_ids: string[];
  cancellation_requested?: boolean;
  claim_id?: string;
  epoch?: string;
  startedAtMs: number;
  terminal?: Record<string, unknown>;
}

const SERVICE_TOKEN = "live-upgrade-e2e-teamhub-token";
const INBOUND_SERVICE_TOKEN = "live-upgrade-e2e-inbound-token";
const RUNNER_SIGNING_KEY = "live-upgrade-e2e-runner-signing-key-32bytes";
const CONTENT_SIGNING_KEY = "live-upgrade-e2e-content-signing-key-32bytes";

const incrementBigInt = (value: string): string =>
  (BigInt(value) + 1n).toString();

const makeWritableTree = async (root: string): Promise<void> => {
  const walk = async (current: string): Promise<void> => {
    await chmod(current, 0o700).catch(() => undefined);
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
      } else if (entry.isFile()) {
        await chmod(child, 0o600).catch(() => undefined);
      }
    }
  };
  await walk(root);
};

const allocateLoopbackPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

const signRunnerToken = (params: {
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
}): string => {
  const now = Math.floor(Date.now() / 1_000);
  const payload = Buffer.from(
    JSON.stringify({
      credential_generation: 0,
      exp: now + 3_600,
      iat: now - 5,
      runner_id: params.computerId,
      tenant_owners: [
        { owner_actor_id: params.ownerActorId, tenant_id: params.tenantId },
      ],
      v: 1,
    }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", Buffer.from(RUNNER_SIGNING_KEY, "utf8"))
    .update(`sr1.${payload}`)
    .digest("base64url");
  return `sr1.${payload}.${sig}`;
};

const readRequestBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
};

const writeJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const parseMultipartMetadata = (
  rawBody: string,
  contentType: string,
): Record<string, unknown> => {
  const boundaryMatch = /boundary=([^;\s]+)/i.exec(contentType);
  if (!boundaryMatch?.[1]) {
    throw new Error(`Missing multipart boundary in ${contentType}`);
  }
  const boundary = boundaryMatch[1].replace(/^"|"$/g, "");
  for (const part of rawBody.split(`--${boundary}`)) {
    if (!part.includes('name="metadata"')) continue;
    const sepIndex = part.indexOf("\r\n\r\n");
    if (sepIndex < 0) continue;
    const payload = part.slice(sepIndex + 4).replace(/\r\n$/, "");
    return JSON.parse(payload) as Record<string, unknown>;
  }
  throw new Error("Multipart body did not contain a metadata part");
};

const extractReplyText = (metadata: Record<string, unknown>): string => {
  const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
  return segments
    .map((segment) =>
      segment &&
      typeof segment === "object" &&
      "content" in segment &&
      typeof segment.content === "string"
        ? segment.content
        : "",
    )
    .join("");
};

const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  options: {
    readonly timeoutMs: number;
    readonly label: () => string;
  },
): Promise<void> => {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out after ${options.timeoutMs}ms: ${options.label()}`);
};

const startIsolatedTeamHub = async (options: {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
}) => {
  let currentEpoch: string | null = null;
  let runSeq = 0;
  let messageSeq = 0;
  let receiptOrder = 0;

  const wakeClients = new Set<ServerResponse>();
  const computers = new Map<string, Record<string, unknown>>();
  const configs = new Map<string, Record<string, unknown>>();
  const contexts = new Map<string, Record<string, unknown>>();
  const contextStates = new Map<
    string,
    {
      readonly inputs: Map<string, Record<string, unknown>>;
      readonly runs: Map<string, DurableRunRecord>;
      session: Record<string, unknown> | null;
    }
  >();
  const daemonIdentities = new Map<string, Record<string, unknown>>();
  const runtimeRegistrations = new Map<string, Record<string, unknown>>();
  const runtimeAssignments = new Map<string, Record<string, unknown>>();
  const reconciliations = new Map<string, Record<string, unknown>>();
  const receipts: Array<{
    readonly kind: string;
    readonly receipt: Record<string, unknown>;
    readonly recorded_order: number;
  }> = [];
  const committedMessages: CommittedRoomMessage[] = [];
  const runTokenOwners = new Map<
    string,
    { readonly agentId: string; readonly runId?: string }
  >();

  computers.set(options.computerId, {
    computer_id: options.computerId,
    display_name: "Live Upgrade Smoke Computer",
    owner: {
      tenant_id: options.tenantId,
      owner_actor_id: options.ownerActorId,
    },
    status: "offline",
    credential_generation: "0",
    runtimes: [],
    runtime_diagnostics: [],
    workspace_grants: [],
  });

  const emitWake = (event: string, data: unknown): void => {
    for (const client of wakeClients) {
      if (!client.writableEnded) {
        client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    }
  };

  const ensureState = (key: string) => {
    let state = contextStates.get(key);
    if (!state) {
      state = { inputs: new Map(), runs: new Map(), session: null };
      contextStates.set(key, state);
    }
    return state;
  };

  const registerAgent = (params: {
    readonly agentId: string;
    readonly runtimeType: LiveRuntimeType;
    readonly model: string;
    readonly grantId: string;
  }): void => {
    const canonical = {
      agent_id: params.agentId,
      actor_id: `actor-${params.agentId}`,
      tenant_id: options.tenantId,
      configuration_revision: "1",
      runtime_configuration_revision: "1",
      agent: {
        name: `Live Smoke ${params.runtimeType}`,
        instructions:
          'Always deliver every reply to the Room using `teamhub message send --content "..."`. Keep answers concise.',
      },
      runtime: {
        type: "local",
        model: params.model,
        placement: {
          tenant_id: options.tenantId,
          owner_actor_id: options.ownerActorId,
          computer_id: options.computerId,
          runtime_type: params.runtimeType,
          workspace_grant_id: params.grantId,
          assignment_revision: "1",
        },
      },
      resources: { skills: [], mcp_servers: [] },
    };
    configs.set(params.agentId, {
      ...canonical,
      permission_review: false,
      content_hash: createHash("sha256")
        .update(JSON.stringify(canonical))
        .digest("hex"),
    });
  };

  const enqueueRoomMessage = (params: {
    readonly agentId: string;
    readonly roomId: string;
    readonly text: string;
  }): { readonly contextKey: string; readonly runId: string } => {
    const config = configs.get(params.agentId);
    if (!config) throw new Error(`Agent ${params.agentId} not registered`);
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: params.agentId,
      roomId: params.roomId,
    };
    const key = encodeExecutionContextRef(ref);
    let ctx = contexts.get(key);
    if (!ctx) {
      ctx = {
        context_key: key,
        ref: { kind: "meta", agent_id: params.agentId, room_id: params.roomId },
        room_kind: "direct",
        tenant_id: options.tenantId,
        agent_actor_id: config.actor_id,
        target_residency: "active",
        state_revision: "1",
        next_input_sequence: "0",
      };
      contexts.set(key, ctx);
    }
    const state = ensureState(key);
    ctx.next_input_sequence = incrementBigInt(String(ctx.next_input_sequence));
    const msgId = `live-msg-${randomUUID()}`;
    const inputId = `live-input-${String(ctx.next_input_sequence)}-${msgId}`;
    const inboxId = `room:${params.roomId}`;
    const input: Record<string, unknown> = {
      input_id: inputId,
      sequence: ctx.next_input_sequence,
      status: "handled",
      source_kind: "inbox",
      source_message_id: msgId,
      source_inbox_id: inboxId,
      selection_result: {
        selected: "trusted_inbox_notification",
        effective: "enqueue",
      },
      payload: {
        messageId: inputId,
        rawMessage: params.text,
        segments: [{ type: "text", content: params.text }],
        sourceInboxIds: [inboxId],
        invocationMessageIds: [msgId],
        notificationRender: {
          agentName: (config.agent as { name: string }).name,
          triggeredAt: new Date().toISOString(),
        },
        acceptedNotification: {
          inboxId,
          cursorEncoding: "room_event_v1",
          after: String(BigInt(String(ctx.next_input_sequence)) - 1n),
          through: ctx.next_input_sequence,
          targeted: true,
          messages: [
            {
              id: msgId,
              body: params.text,
              author: "Owner",
              authorActorId: options.ownerActorId,
              authorType: "user",
              mentioned: true,
              messageKind: "conversation",
            },
          ],
        },
      },
    };
    state.inputs.set(inputId, input);
    const runId = `live-run-${++runSeq}`;
    const run: DurableRunRecord = {
      run_id: runId,
      context_key: key,
      status: "queued",
      attempt_count: 0,
      initial_input_ids: [inputId],
      steer_input_ids: [],
      input_ids: [inputId],
      startedAtMs: Date.now(),
    };
    input.local_run_id = runId;
    state.runs.set(runId, run);
    ctx.state_revision = incrementBigInt(String(ctx.state_revision));
    emitWake("run.queued", { context_key: key });
    return { contextKey: key, runId };
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (
        request.method === "GET" &&
        (url.pathname === "/healthz" || url.pathname === "/health")
      ) {
        writeJson(response, 200, { status: "ok" });
        return;
      }

      const credMatch =
        /^\/internal\/agents\/([^/]+)\/access-credentials$/.exec(url.pathname);
      if (request.method === "POST" && credMatch?.[1]) {
        const agentId = decodeURIComponent(credMatch[1]);
        const accessToken = `th_agent_${randomBytes(32).toString("base64url")}`;
        runTokenOwners.set(accessToken, { agentId });
        writeJson(response, 201, {
          credential_id: `cred_${agentId}_${randomUUID().slice(0, 8)}`,
          agent_id: agentId,
          tenant_id: options.tenantId,
          access_token: accessToken,
          expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
        });
        return;
      }

      const runTokenIssueMatch =
        /^\/internal\/agents\/([^/]+)\/run-tokens$/.exec(url.pathname);
      if (request.method === "POST" && runTokenIssueMatch?.[1]) {
        const agentId = decodeURIComponent(runTokenIssueMatch[1]);
        const body = JSON.parse(await readRequestBody(request)) as {
          run_id?: string;
          context_kind?: string;
          context_id?: string;
        };
        const runId = body.run_id ?? `run-${randomUUID().slice(0, 8)}`;
        const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, "_");
        const accessToken = `th_run_eyJqdGkiOiJsaXZlIn0.sig_${safeRun}_${randomUUID().slice(0, 8)}`;
        runTokenOwners.set(accessToken, { agentId, runId });
        writeJson(response, 201, {
          jti: `rtok_${safeRun}`,
          access_token: accessToken,
          run_id: runId,
          tenant_id: options.tenantId,
          agent_id: agentId,
          context_kind: body.context_kind ?? "room",
          context_id: body.context_id ?? "room",
          policy_mode: "default",
          external_non_owner: false,
          assignment_revision: 1,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/internal/v1/agent-run-tokens/exchange"
      ) {
        const body = JSON.parse(await readRequestBody(request)) as {
          agent_id?: string;
          run_id?: string;
          context_kind?: string;
          context_id?: string;
        };
        const agentId =
          typeof request.headers["x-teamhub-expected-agent-id"] === "string"
            ? request.headers["x-teamhub-expected-agent-id"]
            : (body.agent_id ?? "agent");
        const runId = body.run_id ?? `run-${randomUUID().slice(0, 8)}`;
        const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, "_");
        const accessToken = `th_run_eyJqdGkiOiJsaXZlIn0.sig_${safeRun}_${randomUUID().slice(0, 8)}`;
        runTokenOwners.set(accessToken, { agentId, runId });
        writeJson(response, 201, {
          jti: `rtok_${safeRun}`,
          access_token: accessToken,
          run_id: runId,
          tenant_id: options.tenantId,
          agent_id: agentId,
          context_kind: body.context_kind ?? "room",
          context_id: body.context_id ?? "room",
          policy_mode: "default",
          external_non_owner: false,
          assignment_revision: 1,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/internal\/agents\/[^/]+\/run-tokens\/revoke$/.test(url.pathname)
      ) {
        response.writeHead(204).end();
        return;
      }

      const resolveCtxMatch =
        /^\/internal\/agents\/([^/]+)\/mcp-context\/actions\/resolve$/.exec(
          url.pathname,
        );
      if (request.method === "POST" && resolveCtxMatch?.[1]) {
        const body = JSON.parse(await readRequestBody(request)) as {
          context?: unknown;
        };
        writeJson(response, 200, {
          agent_id: decodeURIComponent(resolveCtxMatch[1]),
          context: body.context,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/internal\/agents\/[^/]+\/mcp-servers\/resolve-credentials$/.test(
          url.pathname,
        )
      ) {
        writeJson(response, 200, { mcp_servers: [] });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/api/agent/v1/messages/commit"
      ) {
        const rawBody = await readRequestBody(request);
        const metadata = parseMultipartMetadata(
          rawBody,
          request.headers["content-type"] ?? "",
        );
        const bearer = request.headers.authorization?.replace(
          /^Bearer\s+/i,
          "",
        );
        const tokenInfo = bearer ? runTokenOwners.get(bearer) : undefined;
        const inboxId =
          typeof metadata.inbox_id === "string" ? metadata.inbox_id : "";
        const roomId = inboxId.startsWith("room:") ? inboxId.slice(5) : inboxId;
        const text = extractReplyText(metadata);
        const continuing = metadata.continuing === true;
        const runId =
          typeof metadata.run_id === "string"
            ? metadata.run_id
            : typeof request.headers["x-teamhub-run-id"] === "string"
              ? request.headers["x-teamhub-run-id"]
              : tokenInfo?.runId;
        const messageId = `live_msg_${++messageSeq}`;
        committedMessages.push({
          messageId,
          roomId,
          inboxId,
          agentId: tokenInfo?.agentId ?? "unknown-agent",
          ...(runId ? { runId } : {}),
          text,
          continuing,
          createdAtMs: Date.now(),
        });
        writeJson(response, 200, {
          accepted: true,
          target: { type: "room", id: roomId },
          inbox_id: inboxId,
          message_id: messageId,
          resources: [],
          duplicate_request: false,
        });
        return;
      }

      const identityMatch = /^\/v0\/agents\/([^/]+)\/identity$/.exec(
        url.pathname,
      );
      if (request.method === "GET" && identityMatch?.[1]) {
        const agentId = decodeURIComponent(identityMatch[1]);
        const cfg = configs.get(agentId);
        if (!cfg) {
          writeJson(response, 404, { error: "not_found" });
          return;
        }
        writeJson(response, 200, {
          agent_id: agentId,
          agent_type: "general",
          actor: {
            id: cfg.actor_id,
            kind: "agent",
            tenant_id: options.tenantId,
            display_name: (cfg.agent as { name: string }).name,
          },
          sponsor: { id: options.ownerActorId, display_name: "Owner" },
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v0\/agents\/[^/]+\/effective-resources$/.test(url.pathname)
      ) {
        writeJson(response, 200, {
          effective_sha256: createHash("sha256")
            .update("empty-skills")
            .digest("hex"),
          connected_apps: false,
          connected_app_keys: [],
          connectable_app_keys: [],
          skills: [],
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v0\/agents\/[^/]+\/work-items$/.test(url.pathname)
      ) {
        writeJson(response, 200, { items: [], page: { has_more: false } });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v0/task-execution-claims"
      ) {
        response.writeHead(204).end();
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v0\/agent-runtime\/agents\/[^/]+\/memory$/.test(url.pathname)
      ) {
        writeJson(response, 200, {
          revision: 1,
          summary: "Live upgrade smoke memory.",
          memory: "Live upgrade smoke memory.\n",
          sessions: {},
          cursors: {},
        });
        return;
      }

      if (url.pathname.startsWith("/v0/agent-runtime/")) {
        const route = url.pathname.slice("/v0/agent-runtime/".length);
        const fenced = (body: { epoch?: string }): boolean => {
          if (body.epoch === currentEpoch) return false;
          writeJson(response, 409, { error: { code: "CONTEXT_FENCED" } });
          return true;
        };

        if (request.method === "GET" && route === "wakes") {
          response.writeHead(200, {
            "cache-control": "no-cache",
            connection: "keep-alive",
            "content-type": "text/event-stream",
          });
          response.write("event: reconcile\ndata: {}\n\n");
          wakeClients.add(response);
          const keepalive = setInterval(() => {
            if (!response.writableEnded) response.write(": keepalive\n\n");
          }, 10_000);
          keepalive.unref();
          response.once("close", () => {
            clearInterval(keepalive);
            wakeClients.delete(response);
          });
          return;
        }

        if (request.method === "POST" && route === "epochs") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch: string;
          };
          currentEpoch = body.epoch;
          writeJson(response, 200, {
            interrupted_run_ids: [],
            waiting_context_keys: [],
          });
          return;
        }

        if (request.method === "GET" && route === "config") {
          const cfg = configs.get(url.searchParams.get("agent_id") ?? "");
          writeJson(response, cfg ? 200 : 404, cfg ?? { error: "not_found" });
          return;
        }

        if (request.method === "GET" && route === "another-me-placements") {
          writeJson(response, 200, { items: [] });
          return;
        }
        if (
          request.method === "POST" &&
          route === "another-me/background-calls"
        ) {
          response.writeHead(204).end();
          return;
        }

        if (request.method === "GET" && route === "contexts") {
          writeJson(response, 200, { contexts: [...contexts.values()] });
          return;
        }
        if (request.method === "POST" && route === "contexts/recently-used") {
          writeJson(response, 200, {
            contexts: [...contexts.keys()].map((context_key) => ({
              context_key,
            })),
          });
          return;
        }
        if (request.method === "GET" && route === "context") {
          const ctx = contexts.get(url.searchParams.get("context_key") ?? "");
          writeJson(response, ctx ? 200 : 404, ctx ?? { error: "not_found" });
          return;
        }
        if (request.method === "POST" && route === "contexts/reconcile") {
          writeJson(response, 200, {
            examined_count: contexts.size,
            existing_count: contexts.size,
            created_count: 0,
            created_context_keys: [],
          });
          return;
        }
        if (request.method === "POST" && route === "contexts/residency") {
          const body = JSON.parse(await readRequestBody(request)) as {
            context_key: string;
            target_residency: string;
          };
          const ctx = contexts.get(body.context_key);
          if (!ctx) {
            writeJson(response, 404, { error: "context_not_found" });
            return;
          }
          ctx.target_residency = body.target_residency;
          ctx.state_revision = incrementBigInt(String(ctx.state_revision));
          writeJson(response, 200, ctx);
          return;
        }
        if (request.method === "GET" && route === "work-state") {
          const state = ensureState(url.searchParams.get("context_key") ?? "");
          const runs = [...state.runs.values()];
          const hasQueued = runs.some((r) => r.status === "queued");
          const hasRunning = runs.some((r) => r.status === "running");
          writeJson(response, 200, {
            has_queued_runs: hasQueued,
            has_pending_work: hasQueued || hasRunning,
            has_running_run: hasRunning,
            has_pending_steers: false,
            message_steers: [],
          });
          return;
        }
        if (request.method === "GET" && route === "session") {
          const state = ensureState(url.searchParams.get("context_key") ?? "");
          writeJson(
            response,
            200,
            state.session
              ? { available: true, session: state.session }
              : { available: false },
          );
          return;
        }
        if (request.method === "POST" && route === "sessions/checkpoint") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            checkpoint: Record<string, unknown>;
          };
          if (fenced(body)) return;
          const state = ensureState(body.context_key);
          const prev = (state.session?.revision as string | undefined) ?? "0";
          state.session = {
            ...body.checkpoint,
            revision: incrementBigInt(prev),
            updated_at: new Date().toISOString(),
          };
          writeJson(response, 200, state.session);
          return;
        }
        if (request.method === "GET" && route === "runs/waiting") {
          const waiting = [...contextStates.entries()]
            .filter(([, s]) =>
              [...s.runs.values()].some((r) => r.status === "queued"),
            )
            .map(([k]) => k);
          writeJson(response, 200, { context_keys: waiting });
          return;
        }
        if (request.method === "POST" && route === "runs/claim") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            claim_id?: string;
          };
          if (fenced(body)) return;
          const ctx = contexts.get(body.context_key);
          const state = ensureState(body.context_key);
          const running = [...state.runs.values()].find(
            (r) => r.status === "running",
          );
          const run = running
            ? running.claim_id === body.claim_id
              ? running
              : undefined
            : [...state.runs.values()].find((r) => r.status === "queued");
          if (!run || !ctx) {
            writeJson(response, 200, { claimed: false });
            return;
          }
          if (run.status === "queued") {
            run.attempt_count += 1;
            run.status = "running";
            run.epoch = body.epoch;
            run.claim_id = body.claim_id;
            run.startedAtMs = Date.now();
            ctx.state_revision = incrementBigInt(String(ctx.state_revision));
          }
          const inputs = run.input_ids
            .map((id) => state.inputs.get(id))
            .filter((x): x is Record<string, unknown> => Boolean(x));
          writeJson(response, 200, {
            claimed: true,
            run: {
              run_id: run.run_id,
              attempt_count: run.attempt_count,
              cancellation_requested: false,
              inputs,
              continues_context: state.session !== null,
            },
          });
          return;
        }
        if (request.method === "GET" && route === "runs/reply-status") {
          const key = url.searchParams.get("context_key") ?? "";
          const runId = url.searchParams.get("local_run_id") ?? "";
          const ctx = contexts.get(key) as
            | { ref?: { agent_id: string; room_id: string } }
            | undefined;
          const run = contextStates.get(key)?.runs.get(runId);
          if (!ctx?.ref || !run) {
            writeJson(response, 404, { error: "run_not_found" });
            return;
          }
          const matching = committedMessages.filter(
            (m) =>
              m.roomId === ctx.ref!.room_id &&
              !m.continuing &&
              m.text.length > 0 &&
              (m.runId === runId ||
                (m.agentId === ctx.ref!.agent_id &&
                  m.createdAtMs >= run.startedAtMs)),
          );
          writeJson(response, 200, {
            replied: matching.length > 0,
            replied_inbox_ids: [...new Set(matching.map((m) => m.inboxId))],
          });
          return;
        }
        if (request.method === "POST" && route === "runs/operations") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
          };
          if (fenced(body)) return;
          writeJson(response, 200, { success: true });
          return;
        }
        if (request.method === "POST" && route === "runs/finish") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            run_id: string;
            terminal: { type: DurableRunRecord["status"] } & Record<
              string,
              unknown
            >;
            session?: Record<string, unknown>;
          };
          if (fenced(body)) return;
          const state = ensureState(body.context_key);
          const run = state.runs.get(body.run_id);
          if (!run) {
            writeJson(response, 404, { error: "run_not_found" });
            return;
          }
          run.status = body.terminal.type;
          run.terminal = body.terminal;
          if (body.session) {
            const prev = (state.session?.revision as string | undefined) ?? "0";
            state.session = {
              ...body.session,
              revision: incrementBigInt(prev),
              updated_at: new Date().toISOString(),
            };
          }
          writeJson(response, 200, {
            run,
            ...(state.session ? { session: state.session } : {}),
          });
          return;
        }
        if (request.method === "POST" && route === "statuses/open") {
          writeJson(response, 200, { opened: false });
          return;
        }
        if (
          request.method === "POST" &&
          route === "presentation-events/offer"
        ) {
          writeJson(response, 200, { accepted: true, event_ordinal: "1" });
          return;
        }
        if (
          request.method === "POST" &&
          route === "computer-daemon-identity/bind"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          daemonIdentities.set(String(body.computer_id), body);
          writeJson(response, 200, {
            computer_id: body.computer_id,
            daemon_id: body.daemon_id,
          });
          return;
        }
        if (
          request.method === "GET" &&
          route === "local-runtime-registrations"
        ) {
          writeJson(response, 200, {
            registrations: [...runtimeRegistrations.values()],
          });
          return;
        }
        if (
          request.method === "POST" &&
          route === "local-runtime-registrations/observe"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          const key = [
            body.daemon_id,
            body.tenant_id,
            body.owner_actor_id,
            body.provider_type,
          ].join("\0");
          const reg = {
            registration_id: `reg-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
            ...body,
          };
          runtimeRegistrations.set(key, reg);
          writeJson(response, 200, reg);
          return;
        }
        if (request.method === "GET" && route === "assignments") {
          writeJson(response, 200, {
            assignments: [...runtimeAssignments.values()],
          });
          return;
        }
        if (request.method === "POST" && route === "assignments/set") {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          const assignment = { ...body, assignment_revision: "1" };
          runtimeAssignments.set(String(body.agent_management_id), assignment);
          writeJson(response, 200, assignment);
          return;
        }
        if (request.method === "GET" && route === "local-computer") {
          const comp = computers.get(url.searchParams.get("computer_id") ?? "");
          writeJson(response, comp ? 200 : 404, comp ?? { error: "not_found" });
          return;
        }
        if (request.method === "GET" && route === "local-computers") {
          writeJson(response, 200, { computers: [...computers.values()] });
          return;
        }
        if (request.method === "POST" && route === "local-computers/connect") {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          const id = String(body.computer_id);
          const current = computers.get(id);
          if (!current) {
            writeJson(response, 404, { error: "not_found" });
            return;
          }
          const updated = {
            ...current,
            status: body.status,
            runtimes: body.runtimes ?? [],
            runtime_diagnostics: body.runtime_diagnostics ?? [],
            workspace_grants: body.workspace_grants ?? [],
            last_seen_at: body.seen_at ?? new Date().toISOString(),
          };
          computers.set(id, updated);
          const placements: Record<string, unknown>[] = [];
          for (const cfg of configs.values()) {
            const rt = cfg.runtime as {
              model: string;
              placement: {
                computer_id: string;
                tenant_id: string;
                owner_actor_id: string;
                runtime_type: string;
                workspace_grant_id: string;
                assignment_revision: string;
              };
            };
            if (rt.placement.computer_id !== id) continue;
            placements.push({
              agent_id: cfg.agent_id,
              actor_id: cfg.actor_id,
              tenant_id: cfg.tenant_id,
              owner_actor_id: rt.placement.owner_actor_id,
              runtime_type: rt.placement.runtime_type,
              model: rt.model,
              workspace_grant_id: rt.placement.workspace_grant_id,
              assignment_revision: rt.placement.assignment_revision,
            });
          }
          writeJson(response, 200, { computer: updated, placements });
          return;
        }
        if (request.method === "POST" && route === "local-computers/touch") {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          const id = String(body.computer_id);
          const current = computers.get(id);
          if (!current) {
            writeJson(response, 404, { error: "not_found" });
            return;
          }
          const updated = { ...current, ...body };
          computers.set(id, updated);
          writeJson(response, 200, updated);
          return;
        }
        if (
          request.method === "POST" &&
          route === "local-computers/mark-offline"
        ) {
          for (const [id, comp] of computers) {
            computers.set(id, { ...comp, status: "offline" });
          }
          writeJson(response, 200, { success: true });
          return;
        }
        if (
          request.method === "POST" &&
          route.startsWith("local-computers/local-")
        ) {
          response.writeHead(204).end();
          return;
        }
        if (request.method === "GET" && route === "runner-reconciliations") {
          writeJson(response, 200, { records: [...reconciliations.values()] });
          return;
        }
        if (
          request.method === "POST" &&
          route === "runner-reconciliations/put"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as {
            state: { computerId: string; tenantId: string; agentId: string };
          };
          const k = [
            body.state.computerId,
            body.state.tenantId,
            body.state.agentId,
          ].join("\0");
          reconciliations.set(k, { state: body.state });
          writeJson(response, 200, { state: body.state });
          return;
        }
        if (
          request.method === "POST" &&
          route === "runner-reconciliations/purge"
        ) {
          writeJson(response, 200, { success: true });
          return;
        }
        if (
          (request.method === "GET" && route === "runner-receipts") ||
          (request.method === "POST" && route === "runner-receipts/query")
        ) {
          writeJson(response, 200, { records: receipts });
          return;
        }
        if (request.method === "POST" && route === "runner-receipts/put") {
          const body = JSON.parse(await readRequestBody(request)) as {
            kind: string;
            receipt: Record<string, unknown>;
          };
          const rec = {
            kind: body.kind,
            receipt: body.receipt,
            recorded_order: ++receiptOrder,
          };
          receipts.push(rec);
          writeJson(response, 200, rec);
          return;
        }
        if (request.method === "POST" && route === "runner-receipts/purge") {
          writeJson(response, 200, { success: true });
          return;
        }
      }
      writeJson(response, 404, { error: "not_found", path: url.pathname });
    })().catch((err: unknown) => {
      if (!response.headersSent) {
        writeJson(response, 500, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    committedMessages,
    registerAgent,
    enqueueRoomMessage,
    getRun: (key: string, runId: string) =>
      contextStates.get(key)?.runs.get(runId),
    getSession: (key: string) => contextStates.get(key)?.session ?? null,
    close: async () => {
      for (const client of wakeClients) {
        if (!client.writableEnded) client.end();
      }
      wakeClients.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const bootNodeServices = async (params: {
  readonly teamHubBaseUrl: string;
  readonly contextHostRoot: string;
  readonly port: number;
}): Promise<{
  readonly gateway: RunnerGateway;
  readonly app: AgentManagerApplication;
  readonly gatewayWsUrl: string;
  readonly close: () => Promise<void>;
}> => {
  const publicOrigin = `http://127.0.0.1:${params.port}`;
  const runtimeStateClient = createTeamHubRuntimeStateClient({
    baseUrl: params.teamHubBaseUrl,
    serviceToken: SERVICE_TOKEN,
    requestTimeoutMs: 15_000,
  });
  const localComputerRegistry =
    createTeamHubLocalComputerRegistry(runtimeStateClient);
  const runnerCredentialAuthority = new TeamHubRunnerCredentialAuthority({
    signingKey: RUNNER_SIGNING_KEY,
    registry: localComputerRegistry,
  });
  const gateway = new RunnerGateway({
    openConnectionsLater: true,
    contextContent: {
      publicOrigin,
      signingKey: CONTENT_SIGNING_KEY,
    },
    computerRegistry: localComputerRegistry,
    computerDaemonIdentityVerifier: createComputerDaemonIdentityVerifier(),
    agentCliCredentialIssuer: createTeamHubAgentCliCredentialIssuer({
      baseUrl: params.teamHubBaseUrl,
      cliBaseUrl: params.teamHubBaseUrl,
      serviceToken: SERVICE_TOKEN,
    }),
  });
  const app = await bootstrapAgentManager({
    contextHostRoot: params.contextHostRoot,
    roomBaseUrl: params.teamHubBaseUrl,
    serviceToken: SERVICE_TOKEN,
    inboundServiceToken: INBOUND_SERVICE_TOKEN,
    runnerCredentialAuthority,
    runnerGateway: gateway,
    localContextRuntime: { publicOrigin },
    runtimeStateClient,
    disableMemoryMaintenance: true,
    host: "127.0.0.1",
    port: params.port,
  });
  return {
    gateway,
    app,
    gatewayWsUrl: `ws://127.0.0.1:${params.port}/v1/runner-gateway`,
    close: async () => {
      await app.close();
      gateway.close();
    },
  };
};

const spawnLiveDaemon = async (params: {
  readonly runDir: string;
  readonly subdir: string;
  readonly stateDir: string;
  readonly isolatedHome: string;
  readonly workspaceDir: string;
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly grantId: string;
  readonly gatewayWsUrl: string;
  readonly runtimeType: LiveRuntimeType;
  readonly executablePath: string;
  readonly instanceId?: string;
  readonly visibleRoot?: string;
}): Promise<{
  readonly child: ChildProcess;
  readonly getStderr: () => string;
  readonly stop: () => Promise<void>;
}> => {
  const { daemon: builtDaemon, cli: builtCli } = await ensureP0DaemonBinaries();
  const installDir = path.join(params.runDir, params.subdir);
  const binaryPath = path.join(installDir, "bin", "linger-computer-daemon");
  const cliDir = path.join(installDir, "cli");
  const runtimeBinDir = path.join(installDir, "runtime", "bin");
  await Promise.all([
    mkdir(path.dirname(binaryPath), { recursive: true }),
    mkdir(runtimeBinDir, { recursive: true }),
    mkdir(params.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(params.workspaceDir, { recursive: true, mode: 0o700 }),
  ]);
  await Promise.all([
    copyFile(builtDaemon, binaryPath),
    cp(builtCli, cliDir, { recursive: true }),
    symlink(process.execPath, path.join(runtimeBinDir, "node")).catch(
      () => undefined,
    ),
  ]);
  await chmod(binaryPath, 0o755);
  await writeFile(
    path.join(cliDir, "teamhub"),
    '#!/bin/sh\ncli_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$cli_dir/../runtime/bin/node" --use-env-proxy "$cli_dir/teamhub.js" "$@"\n',
    { mode: 0o700 },
  );

  const token = signRunnerToken({
    computerId: params.computerId,
    tenantId: params.tenantId,
    ownerActorId: params.ownerActorId,
  });
  const credentialFile = path.join(installDir, "runner-token");
  const configFile = path.join(installDir, "computer.json");
  const config: Record<string, unknown> = {
    runner_id: params.computerId,
    display_name: "Live Upgrade Smoke Computer",
    gateway: {
      url: params.gatewayWsUrl,
      token_file: credentialFile,
    },
    state_directory: params.stateDir,
    enabled_runtimes: [params.runtimeType],
    runtime_paths: { [params.runtimeType]: params.executablePath },
    workspace_grants: [
      {
        grant_id: params.grantId,
        tenant_id: params.tenantId,
        root_path: params.workspaceDir,
        mode: "workspace-write",
        scope: "owner",
      },
    ],
    ...(params.instanceId
      ? { assistant_workspaces_instance_id: params.instanceId }
      : {}),
    ...(params.visibleRoot
      ? { default_assistant_workspace_root: params.visibleRoot }
      : {}),
  };
  await Promise.all([
    writeFile(credentialFile, token, { mode: 0o600 }),
    writeFile(configFile, JSON.stringify(config, null, 2), { mode: 0o600 }),
  ]);

  let stderr = "";
  const child = spawn(binaryPath, ["--config", configFile], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: [
        path.dirname(params.executablePath),
        path.dirname(process.execPath),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
      HOME: params.isolatedHome,
      LINGER_CLI_NODE_PATH: process.execPath,
      ...(process.env.OPENAI_API_KEY
        ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY }
        : {}),
      ...(process.env.GEMINI_API_KEY
        ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY }
        : {}),
    },
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        resolve();
      }, 6_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  return { child, getStderr: () => stderr, stop };
};

const readContextRow = (
  stateDir: string,
  contextKey: string,
): { readonly instanceId: string; readonly workspacePath: string } | null => {
  const db = new DatabaseSync(path.join(stateDir, "context-views.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare(
        "SELECT instance_id, workspace_path FROM context_views_v3 WHERE execution_context_key = ?",
      )
      .get(contextKey) as
      | { instance_id: string; workspace_path: string }
      | undefined;
    return row
      ? { instanceId: row.instance_id, workspacePath: row.workspace_path }
      : null;
  } finally {
    db.close();
  }
};

const runLiveUpgradeForRuntime = async (
  spec: LiveRunnerSpec,
  target: LiveRunnerSpec["runtimes"][number],
): Promise<LiveRuntimeExecutionReport> => {
  const startedAt = Date.now();
  const runDir = path.join(spec.runRoot, `live-${target.type}`);
  const stateDir = path.join(runDir, "state");
  const workspaceDir = path.join(runDir, "workspace-grant");
  const visibleRoot = path.join(runDir, "visible-assistants");
  const contextHostRoot = path.join(runDir, "node-services-contexts");
  await Promise.all([
    mkdir(stateDir, { recursive: true, mode: 0o700 }),
    mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(visibleRoot, { recursive: true, mode: 0o700 }),
    mkdir(contextHostRoot, { recursive: true, mode: 0o700 }),
  ]);

  const computerId = `computer-live-${target.type}`;
  const tenantId = `tenant-live-${target.type}`;
  const ownerActorId = `owner-live-${target.type}`;
  const grantId = `grant-live-${target.type}`;
  const agentId = `agent-live-${target.type}`;
  const roomId = `room-live-${target.type}`;
  const upgradedInstanceId = `default-live${target.type}01`;
  const smokeToken = `LIVE_UPGRADE_TOKEN_${randomBytes(4).toString("hex")}`;
  const legacyNote = `legacy-note-${randomBytes(4).toString("hex")}`;

  const teamHub = await startIsolatedTeamHub({
    tenantId,
    ownerActorId,
    computerId,
  });
  const nodeServicesPort = await allocateLoopbackPort();
  let activeDaemon: Awaited<ReturnType<typeof spawnLiveDaemon>> | undefined;
  let activeStack: Awaited<ReturnType<typeof bootNodeServices>> | undefined;

  let phase1Status = "not_started";
  let phase2Status = "not_started";
  let modelUsed = "";
  let adoptedInstanceId: string | undefined;
  let sessionIdPreserved = false;
  let legacyFilePreserved = false;
  let contextConflictCount = 0;
  let replyUndeliveredCount = 0;
  let phase1ReplyReceived = false;
  let phase2ReplyReceived = false;

  try {
    // Phase 1: Boot pre-v0.12.0 daemon (no assistant_workspaces_instance_id).
    activeStack = await bootNodeServices({
      teamHubBaseUrl: teamHub.baseUrl,
      contextHostRoot,
      port: nodeServicesPort,
    });
    activeDaemon = await spawnLiveDaemon({
      runDir,
      subdir: "daemon-phase1-legacy",
      stateDir,
      isolatedHome: spec.isolatedHome,
      workspaceDir,
      computerId,
      tenantId,
      ownerActorId,
      grantId,
      gatewayWsUrl: activeStack.gatewayWsUrl,
      runtimeType: target.type,
      executablePath: target.executablePath,
    });

    await waitUntil(
      () => {
        if (activeDaemon!.child.exitCode !== null) {
          throw new Error(
            `Phase 1 daemon exited (${String(activeDaemon!.child.exitCode)}): ${activeDaemon!.getStderr()}`,
          );
        }
        if (!activeStack!.gateway.isLocalComputerExecutionReady(computerId)) {
          return false;
        }
        const models = activeStack!.gateway.runtimeModels(
          computerId,
          target.type,
        );
        return (models?.length ?? 0) > 0;
      },
      {
        timeoutMs: 45_000,
        label: () =>
          `Phase 1 daemon ready for ${target.type}; stderr=${activeDaemon!.getStderr()}`,
      },
    );

    const offeredModels = activeStack.gateway.runtimeModels(
      computerId,
      target.type,
    );
    modelUsed = offeredModels?.[0]?.id ?? "";
    if (!modelUsed) {
      throw new Error(`No models offered by real ${target.type} binary`);
    }
    teamHub.registerAgent({
      agentId,
      runtimeType: target.type,
      model: modelUsed,
      grantId,
    });

    const turn1 = teamHub.enqueueRoomMessage({
      agentId,
      roomId,
      text: `Remember this exact token: ${smokeToken}. Reply immediately by running: teamhub message send --content "PHASE1_OK ${smokeToken}"`,
    });
    await waitUntil(
      () => {
        const run = teamHub.getRun(turn1.contextKey, turn1.runId);
        return (
          run !== undefined &&
          run.status !== "queued" &&
          run.status !== "running"
        );
      },
      {
        timeoutMs: spec.timeoutMs,
        label: () => `Phase 1 turn terminal for ${target.type}`,
      },
    );
    const res1 = teamHub.getRun(turn1.contextKey, turn1.runId)!;
    phase1Status = res1.status;
    phase1ReplyReceived = teamHub.committedMessages.some(
      (m) => m.roomId === roomId && !m.continuing && m.text.length > 0,
    );
    const term1Str = JSON.stringify(res1.terminal ?? {});
    if (/CONTEXT_VIEW_FAILED|context_conflict/i.test(term1Str)) {
      contextConflictCount += 1;
    }
    if (/reply_undelivered|reply_not_sent/i.test(term1Str)) {
      replyUndeliveredCount += 1;
    }
    if (res1.status !== "succeeded") {
      throw new Error(`Phase 1 turn failed: ${term1Str}`);
    }

    const sessionAfterPhase1 = teamHub.getSession(turn1.contextKey);
    const phase1ThreadId =
      typeof sessionAfterPhase1?.thread_id === "string"
        ? sessionAfterPhase1.thread_id
        : "";
    if (!phase1ThreadId) {
      throw new Error("Phase 1 did not persist a native session thread_id");
    }

    const rowAfterPhase1 = readContextRow(stateDir, turn1.contextKey);
    if (!rowAfterPhase1 || rowAfterPhase1.instanceId !== "") {
      throw new Error(
        `Expected empty legacy instance_id after Phase 1, got ${JSON.stringify(rowAfterPhase1)}`,
      );
    }
    const legacyNotePath = path.join(
      rowAfterPhase1.workspacePath,
      "playground",
      "legacy-note.txt",
    );
    await mkdir(path.dirname(legacyNotePath), { recursive: true });
    await writeFile(legacyNotePath, `${legacyNote}\n`, { mode: 0o600 });

    // Shut down Phase 1 daemon and node-services cleanly.
    await activeDaemon.stop();
    activeDaemon = undefined;
    await activeStack.close();
    activeStack = undefined;

    // Phase 2: Boot upgraded v0.12.x daemon WITH assistant_workspaces_instance_id.
    activeStack = await bootNodeServices({
      teamHubBaseUrl: teamHub.baseUrl,
      contextHostRoot,
      port: nodeServicesPort,
    });
    activeDaemon = await spawnLiveDaemon({
      runDir,
      subdir: "daemon-phase2-upgraded",
      stateDir,
      isolatedHome: spec.isolatedHome,
      workspaceDir,
      computerId,
      tenantId,
      ownerActorId,
      grantId,
      gatewayWsUrl: activeStack.gatewayWsUrl,
      runtimeType: target.type,
      executablePath: target.executablePath,
      instanceId: upgradedInstanceId,
      visibleRoot,
    });

    await waitUntil(
      () => {
        if (activeDaemon!.child.exitCode !== null) {
          throw new Error(
            `Phase 2 daemon exited (${String(activeDaemon!.child.exitCode)}): ${activeDaemon!.getStderr()}`,
          );
        }
        return (
          activeStack!.gateway.isLocalComputerExecutionReady(computerId) &&
          (activeStack!.gateway.runtimeModels(computerId, target.type)
            ?.length ?? 0) > 0
        );
      },
      {
        timeoutMs: 45_000,
        label: () =>
          `Phase 2 daemon ready for ${target.type}; stderr=${activeDaemon!.getStderr()}`,
      },
    );

    const rowAfterUpgrade = readContextRow(stateDir, turn1.contextKey);
    adoptedInstanceId = rowAfterUpgrade?.instanceId;

    const repliesBeforePhase2 = teamHub.committedMessages.filter(
      (m) => m.roomId === roomId && !m.continuing && m.text.length > 0,
    ).length;

    const turn2 = teamHub.enqueueRoomMessage({
      agentId,
      roomId,
      text: `Continue our previous conversation. Read playground/legacy-note.txt and reply using: teamhub message send --content "PHASE2_OK <remembered-token> <legacy-note-value>"`,
    });
    await waitUntil(
      () => {
        const run = teamHub.getRun(turn2.contextKey, turn2.runId);
        return (
          run !== undefined &&
          run.status !== "queued" &&
          run.status !== "running"
        );
      },
      {
        timeoutMs: spec.timeoutMs,
        label: () => `Phase 2 resume turn terminal for ${target.type}`,
      },
    );
    const res2 = teamHub.getRun(turn2.contextKey, turn2.runId)!;
    phase2Status = res2.status;
    const term2Str = JSON.stringify(res2.terminal ?? {});
    const daemon2Stderr = activeDaemon.getStderr();
    if (
      /CONTEXT_VIEW_FAILED|context_conflict/i.test(term2Str) ||
      /CONTEXT_VIEW_FAILED|context_conflict/i.test(daemon2Stderr)
    ) {
      contextConflictCount += 1;
    }
    if (/reply_undelivered|reply_not_sent/i.test(term2Str)) {
      replyUndeliveredCount += 1;
    }

    const repliesAfterPhase2 = teamHub.committedMessages.filter(
      (m) => m.roomId === roomId && !m.continuing && m.text.length > 0,
    ).length;
    phase2ReplyReceived = repliesAfterPhase2 > repliesBeforePhase2;

    const sessionAfterPhase2 = teamHub.getSession(turn2.contextKey);
    const phase2ThreadId =
      typeof sessionAfterPhase2?.thread_id === "string"
        ? sessionAfterPhase2.thread_id
        : "";
    sessionIdPreserved = phase2ThreadId === phase1ThreadId;
    legacyFilePreserved =
      (await readFile(legacyNotePath, "utf8").catch(() => "")).trim() ===
      legacyNote;

    const passed =
      res2.status === "succeeded" &&
      adoptedInstanceId === upgradedInstanceId &&
      contextConflictCount === 0 &&
      replyUndeliveredCount === 0 &&
      phase1ReplyReceived &&
      phase2ReplyReceived &&
      sessionIdPreserved &&
      legacyFilePreserved;

    return {
      status: passed ? "passed" : "failed",
      model_used: modelUsed,
      duration_ms: Date.now() - startedAt,
      phase1_status: phase1Status,
      phase2_status: phase2Status,
      ...(adoptedInstanceId ? { adopted_instance_id: adoptedInstanceId } : {}),
      session_id_preserved: sessionIdPreserved,
      legacy_file_preserved: legacyFilePreserved,
      context_conflict_count: contextConflictCount,
      reply_undelivered_count: replyUndeliveredCount,
      phase1_reply_received: phase1ReplyReceived,
      phase2_reply_received: phase2ReplyReceived,
      ...(passed ? {} : { error: `Phase 2 verification failed: ${term2Str}` }),
    };
  } catch (error) {
    return {
      status: "failed",
      ...(modelUsed ? { model_used: modelUsed } : {}),
      duration_ms: Date.now() - startedAt,
      phase1_status: phase1Status,
      phase2_status: phase2Status,
      ...(adoptedInstanceId ? { adopted_instance_id: adoptedInstanceId } : {}),
      session_id_preserved: sessionIdPreserved,
      legacy_file_preserved: legacyFilePreserved,
      context_conflict_count: contextConflictCount,
      reply_undelivered_count: replyUndeliveredCount,
      phase1_reply_received: phase1ReplyReceived,
      phase2_reply_received: phase2ReplyReceived,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await activeDaemon?.stop().catch(() => undefined);
    await activeStack?.close().catch(() => undefined);
    await teamHub.close().catch(() => undefined);
    await makeWritableTree(runDir).catch(() => undefined);
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

const run = async (): Promise<void> => {
  const specPath = process.argv[2];
  if (!specPath) {
    throw new Error("Usage: upgrade-resume-live-runner.ts <spec.json>");
  }
  const spec = JSON.parse(await readFile(specPath, "utf8")) as LiveRunnerSpec;
  const results: Record<string, LiveRuntimeExecutionReport> = {};
  try {
    for (const target of spec.runtimes) {
      results[target.type] = await runLiveUpgradeForRuntime(spec, target);
    }
    await writeFile(spec.resultFile, JSON.stringify(results, null, 2), "utf8");
    const allPassed = spec.runtimes.every(
      (target) => results[target.type]?.status === "passed",
    );
    process.exitCode = allPassed ? 0 : 1;
  } finally {
    await cleanupP0DaemonBuild();
  }
};

void run().catch((error: unknown) => {
  process.stderr.write(
    `upgrade-resume-live-runner failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
