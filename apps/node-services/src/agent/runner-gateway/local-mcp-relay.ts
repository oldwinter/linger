import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import type { LocalMcpRelayDescriptor } from "@linger/wire-contracts/runner-gateway/types";
import { Agent, type Dispatcher } from "undici";

import type { LocalMcpRelayRunIdentity } from "./runner-gateway.js";
import {
  createAgentLogger,
  logAgentEvent,
  type AgentLogger,
} from "../observability/agent-log.js";
import { isRecord } from "@linger/service-kit";
import {
  isPublicIpAddress,
  validatePublicHostSyntax,
} from "@linger/service-kit/netaddr";
import {
  AIRGAP_ERROR_CODE,
  AirgapBlockedError,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import {
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
  recordNodeAirgapBlocked,
} from "../../airgap-runtime.js";
import {
  createAirgapGuardedLookup,
  createSsrfGuardedLookup,
  defaultRelayDnsLookup,
  isAirgapError,
  wrapDispatcherWithAirgapGuard,
  type LocalMcpRelayDnsLookup,
} from "./local-mcp-relay-network.js";

export { isPublicIpAddress };
export type { LocalMcpRelayDnsLookup };

export interface LocalMcpRelayServer {
  readonly mcpId?: string;
  readonly name: string;
  readonly transport?: "streamable_http" | "sse" | "stdio" | "relay";
  readonly url: string;
  readonly toolNames: readonly string[];
  readonly allowAllTools?: boolean;
  readonly enforceSsrf?: boolean;
  readonly httpHeaders?: Readonly<Record<string, string>>;
}

export interface LocalMcpRelayOperationAuthorizer {
  authorizeLocalMcpRelay(options: {
    run: LocalMcpRelayRunIdentity;
    operationId: string;
    executionLeaseId: string;
    descriptor: LocalMcpRelayDescriptor;
    methodClass: LocalMcpRelayMethodClass;
    signal?: AbortSignal;
  }): void | Promise<void>;
}

export interface LocalMcpRelayRegistrar {
  register(options: {
    run: LocalMcpRelayRunIdentity;
    expiresAt: string;
    servers: readonly LocalMcpRelayServer[];
    publicOrigin?: string;
    signal?: AbortSignal;
  }): readonly LocalMcpRelayDescriptor[];
  rebind(
    previous: LocalMcpRelayRunIdentity,
    next: LocalMcpRelayRunIdentity,
  ): void;
  revoke(run: LocalMcpRelayRunIdentity): void;
  revokeByMcpId?(mcpId: string): number;
}

interface RelayAuthority {
  readonly relayId: string;
  readonly mcpId?: string;
  readonly tokenHash: Buffer;
  readonly descriptor: LocalMcpRelayDescriptor;
  run: LocalMcpRelayRunIdentity;
  readonly target: URL;
  readonly enforceSsrf: boolean;
  readonly targetHeaders: Readonly<Record<string, string>>;
  readonly allowedTools: ReadonlySet<string>;
  readonly allowAllTools: boolean;
  readonly expiresAt: number;
  readonly activeControllers: Set<AbortController>;
  activeRequests: number;
}

interface AuditedToolCall {
  readonly auditId: string;
  readonly requestId: string | number;
  readonly toolName: string;
}

interface AuditedToolCallOutcome {
  readonly auditId: string;
  readonly outcome: "succeeded" | "failed" | "canceled";
  readonly httpStatus: number;
}

export type LocalMcpRelayMethodClass =
  | "initialize"
  | "initialized"
  | "tools_list"
  | "tools_call"
  | "other";

type LocalMcpRelayRequestOutcome =
  | "succeeded"
  | "rejected"
  | "failed"
  | "canceled";

interface InspectedRelayRequest {
  readonly methodClass: LocalMcpRelayMethodClass;
  readonly toolCalls: readonly Omit<AuditedToolCall, "auditId">[];
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_AUDIT_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_JSON_RPC_BATCH_ENTRIES = 32;
const MAX_TOOL_CALLS_PER_REQUEST = 8;
const MAX_ACTIVE_REQUESTS_PER_OPERATION = 8;
const MAX_ACTIVE_REQUESTS = 64;
const REQUEST_TIMEOUT_MS = 30_000;
const STREAMABLE_HTTP_METHODS = new Set(["GET", "POST", "DELETE"]);
const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;
const RELAY_IDENTITY_HEADERS = [
  "authorization",
  "host",
  "content-length",
  "cookie",
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-linger-operation-id",
  "x-linger-execution-lease-id",
] as const;

export class LocalMcpRelay implements LocalMcpRelayRegistrar {
  readonly #publicOrigin: URL;
  readonly #authorizer: LocalMcpRelayOperationAuthorizer;
  readonly #auditLog: AgentLogger;
  // Node 26.5.0's bundled Undici can queue POST bodies behind an open HTTP/2
  // subscription. Use the pinned, fixed client for this relay only, guarded at
  // both dispatch time and connect-time lookup for Air-Gapped Mode.
  readonly #upstreamAgent: Agent;
  // External MCP targets with enforceSsrf use a dedicated dispatcher whose
  // dial-time DNS lookup validates every resolved IP once and enforces Airgap,
  // closing DNS rebinding and dial-time TOCTOU windows.
  readonly #ssrfUpstreamAgent: Agent;
  readonly #upstreamDispatcher: Dispatcher;
  readonly #ssrfUpstreamDispatcher: Dispatcher;
  readonly #offAirgap: () => void;
  readonly #authorities = new Map<string, RelayAuthority>();
  readonly #runAuthorities = new Map<string, Set<string>>();
  readonly #operationActiveRequests = new Map<string, number>();
  readonly #maxActiveRequestsPerOperation: number;
  readonly #maxActiveRequests: number;
  #activeRequests = 0;
  #closed = false;
  #closePromise?: Promise<void>;

  constructor(options: {
    publicOrigin: string;
    authorizer: LocalMcpRelayOperationAuthorizer;
    auditLog?: AgentLogger;
    maxActiveRequestsPerOperation?: number;
    maxActiveRequests?: number;
    dnsLookup?: LocalMcpRelayDnsLookup;
  }) {
    this.#publicOrigin = parsePublicOrigin(options.publicOrigin);
    this.#authorizer = options.authorizer;
    this.#auditLog = options.auditLog ?? createAgentLogger();
    const dnsLookup = options.dnsLookup ?? defaultRelayDnsLookup;
    this.#upstreamAgent = new Agent({
      allowH2: true,
      connect: { lookup: createAirgapGuardedLookup(dnsLookup) },
    });
    this.#ssrfUpstreamAgent = new Agent({
      allowH2: true,
      connect: { lookup: createSsrfGuardedLookup(dnsLookup) },
    });
    this.#upstreamDispatcher = wrapDispatcherWithAirgapGuard(
      this.#upstreamAgent,
    );
    this.#ssrfUpstreamDispatcher = wrapDispatcherWithAirgapGuard(
      this.#ssrfUpstreamAgent,
    );
    this.#offAirgap = onNodeAirgapChange((blocking) => {
      if (!blocking) return;
      for (const authority of this.#authorities.values()) {
        if (!isAirgapPermittedUrl(authority.target.toString())) {
          for (const controller of authority.activeControllers) {
            controller.abort(
              new AirgapBlockedError(
                "Air-Gapped Mode is active: remote MCP relay stream aborted.",
              ),
            );
          }
        }
      }
    });
    this.#maxActiveRequestsPerOperation = positiveIntegerOrDefault(
      options.maxActiveRequestsPerOperation,
      MAX_ACTIVE_REQUESTS_PER_OPERATION,
      "maxActiveRequestsPerOperation",
    );
    this.#maxActiveRequests = positiveIntegerOrDefault(
      options.maxActiveRequests,
      MAX_ACTIVE_REQUESTS,
      "maxActiveRequests",
    );
  }

  register(options: {
    run: LocalMcpRelayRunIdentity;
    expiresAt: string;
    servers: readonly LocalMcpRelayServer[];
    publicOrigin?: string;
    signal?: AbortSignal;
  }): readonly LocalMcpRelayDescriptor[] {
    if (this.#closed) throw new Error("Local MCP Relay is closed");
    options.signal?.throwIfAborted();
    const relayOrigin = options.publicOrigin
      ? parsePublicOrigin(options.publicOrigin)
      : this.#publicOrigin;
    const expiresAt = Date.parse(options.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error("Local MCP Relay expiry is invalid");
    }
    const names = new Set<string>();
    const descriptors: LocalMcpRelayDescriptor[] = [];
    const pendingAuthorities: RelayAuthority[] = [];
    for (const server of options.servers) {
      options.signal?.throwIfAborted();
      if (names.has(server.name)) {
        throw new Error(`Local MCP Relay server is duplicated: ${server.name}`);
      }
      names.add(server.name);
      const target = parseRelayTarget(server.url, server.enforceSsrf === true);
      const toolNames = [...server.toolNames];
      if (new Set(toolNames).size !== toolNames.length) {
        throw new Error(`Local MCP Relay tool is duplicated: ${server.name}`);
      }
      const relayId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      const serverId = server.mcpId?.trim();
      const descriptor: LocalMcpRelayDescriptor = {
        name: server.name,
        ...(serverId ? { server_id: serverId } : {}),
        ...(server.transport ? { transport: server.transport } : {}),
        endpoint_fingerprint: computeRelayEndpointFingerprint(target),
        relay_url: new URL(
          `v1/local-mcp-relay/${relayId}`,
          relayOrigin,
        ).toString(),
        relay_token: token,
        tool_names: toolNames,
        expires_at: new Date(expiresAt).toISOString(),
      };
      pendingAuthorities.push({
        relayId,
        ...(server.mcpId !== undefined ? { mcpId: server.mcpId } : {}),
        tokenHash: tokenHash(token),
        descriptor,
        run: { ...options.run },
        target,
        enforceSsrf: server.enforceSsrf === true,
        targetHeaders: normalizeTargetHeaders(server.httpHeaders),
        allowedTools: new Set(descriptor.tool_names),
        allowAllTools: server.allowAllTools === true,
        expiresAt: Date.parse(descriptor.expires_at),
        activeControllers: new Set(),
        activeRequests: 0,
      });
      descriptors.push(structuredClone(descriptor));
    }
    this.#pruneExpiredAuthorities(Date.now());
    this.revoke(options.run);
    if (pendingAuthorities.length > 0) {
      const runKey = localRunKey(options.run);
      const owned = new Set<string>();
      for (const authority of pendingAuthorities) {
        this.#authorities.set(authority.relayId, authority);
        owned.add(authority.relayId);
      }
      this.#runAuthorities.set(runKey, owned);
    }
    return descriptors;
  }

  #pruneExpiredAuthorities(nowMs: number): void {
    for (const [relayId, authority] of [...this.#authorities.entries()]) {
      if (authority.expiresAt > nowMs) continue;
      for (const controller of authority.activeControllers) {
        controller.abort();
      }
      this.#authorities.delete(relayId);
      const runKey = localRunKey(authority.run);
      const owned = this.#runAuthorities.get(runKey);
      if (owned) {
        owned.delete(relayId);
        if (owned.size === 0) this.#runAuthorities.delete(runKey);
      }
    }
  }

  revoke(run: LocalMcpRelayRunIdentity): void {
    const runKey = localRunKey(run);
    const relayIds = this.#runAuthorities.get(runKey);
    if (!relayIds) return;
    this.#runAuthorities.delete(runKey);
    for (const relayId of relayIds) {
      const authority = this.#authorities.get(relayId);
      for (const controller of authority?.activeControllers ?? []) {
        controller.abort();
      }
      this.#authorities.delete(relayId);
    }
  }

  revokeByMcpId(mcpId: string): number {
    if (!mcpId) return 0;
    let revokedCount = 0;
    for (const [relayId, authority] of [...this.#authorities.entries()]) {
      if (authority.mcpId !== mcpId) continue;
      revokedCount += 1;
      for (const controller of authority.activeControllers) {
        controller.abort();
      }
      this.#authorities.delete(relayId);
      const runKey = localRunKey(authority.run);
      const owned = this.#runAuthorities.get(runKey);
      if (owned) {
        owned.delete(relayId);
        if (owned.size === 0) this.#runAuthorities.delete(runKey);
      }
    }
    return revokedCount;
  }

  rebind(
    previous: LocalMcpRelayRunIdentity,
    next: LocalMcpRelayRunIdentity,
  ): void {
    const previousKey = localRunKey(previous);
    const relayIds = this.#runAuthorities.get(previousKey);
    if (!relayIds) return;
    const nextKey = localRunKey(next);
    if (nextKey !== previousKey && this.#runAuthorities.has(nextKey)) {
      throw new Error("Local MCP Relay authority already exists for this Run");
    }
    this.#runAuthorities.delete(previousKey);
    this.#runAuthorities.set(nextKey, relayIds);
    for (const relayId of relayIds) {
      const authority = this.#authorities.get(relayId);
      if (authority) authority.run = { ...next };
    }
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#offAirgap();
    for (const authority of this.#authorities.values()) {
      for (const controller of authority.activeControllers) controller.abort();
    }
    this.#authorities.clear();
    this.#runAuthorities.clear();
    this.#closePromise = Promise.all([
      this.#upstreamAgent.destroy(),
      this.#ssrfUpstreamAgent.destroy(),
    ]).then(() => undefined);
    return this.#closePromise;
  }

  async handle(relayId: string, request: Request): Promise<Response> {
    const totalStartedAt = performance.now();
    if (this.#closed) {
      return relayError(503, "Local MCP Relay is closed", {
        "x-linger-relay-not-dispatched": "1",
      });
    }
    const authority = this.#authorities.get(relayId);
    if (!authority) {
      return relayError(404, "Local MCP Relay authority is unavailable");
    }
    if (authority.expiresAt <= Date.now()) {
      if (authority) this.revoke(authority.run);
      return relayError(404, "Local MCP Relay authority is unavailable");
    }
    if (!STREAMABLE_HTTP_METHODS.has(request.method)) {
      return relayError(405, "Local MCP Relay method is not allowed", {
        allow: "GET, POST, DELETE",
      });
    }
    if (!hasValidContentType(request)) {
      return relayError(415, "Local MCP Relay POST requires application/json");
    }
    const token = bearerToken(request.headers.get("authorization"));
    if (!token || !matchesToken(authority.tokenHash, token)) {
      return relayError(401, "Local MCP Relay token is invalid");
    }
    const operationId = request.headers.get("x-linger-operation-id");
    const executionLeaseId = request.headers.get("x-linger-execution-lease-id");
    if (!operationId || !executionLeaseId) {
      return relayError(401, "Local MCP Relay operation identity is missing");
    }
    const authorizedRun = { ...authority.run };
    let authorizationMs = 0;
    let upstreamMs = 0;
    let methodClass: LocalMcpRelayMethodClass = "other";
    let timingLogged = false;
    const logRequestTiming = (
      httpStatus: number,
      outcome: LocalMcpRelayRequestOutcome,
    ): void => {
      if (timingLogged) return;
      timingLogged = true;
      const totalMs = Math.max(
        Math.round(performance.now() - totalStartedAt),
        authorizationMs + upstreamMs,
      );
      logAgentEvent(
        methodClass === "initialize" ||
          methodClass === "initialized" ||
          methodClass === "tools_list"
          ? "info"
          : "debug",
        "local_mcp_relay.request_timing",
        {
          serverName: authority.descriptor.name,
          operationId,
          runId: authorizedRun.executionRunRef,
          methodClass,
          authorizationMs,
          upstreamMs,
          totalMs,
          httpStatus,
          outcome,
        },
      );
    };
    const operationKey = `${operationId}\0${executionLeaseId}`;
    let requestUnits = 0;
    const reserve = (units: number): boolean => {
      const operationUnits =
        this.#operationActiveRequests.get(operationKey) ?? 0;
      if (
        authority.activeRequests + units >
          this.#maxActiveRequestsPerOperation ||
        operationUnits + units > this.#maxActiveRequestsPerOperation ||
        this.#activeRequests + units > this.#maxActiveRequests
      )
        return false;
      requestUnits += units;
      authority.activeRequests += units;
      this.#activeRequests += units;
      this.#operationActiveRequests.set(operationKey, operationUnits + units);
      return true;
    };
    const rejectCapacity = () => {
      logRequestTiming(429, "rejected");
      return relayError(429, "Local MCP Relay concurrency limit reached");
    };
    if (!reserve(1)) return rejectCapacity();
    const requestController = new AbortController();
    authority.activeControllers.add(requestController);
    let released = false;
    const releaseRequest = (): void => {
      if (released) return;
      released = true;
      authority.activeControllers.delete(requestController);
      authority.activeRequests -= requestUnits;
      this.#activeRequests -= requestUnits;
      const remaining =
        (this.#operationActiveRequests.get(operationKey) ?? requestUnits) -
        requestUnits;
      if (remaining === 0) this.#operationActiveRequests.delete(operationKey);
      else this.#operationActiveRequests.set(operationKey, remaining);
    };
    const bodyReadTimeoutMs = Math.max(
      1,
      Math.min(REQUEST_TIMEOUT_MS, authority.expiresAt - Date.now()),
    );
    let body: Uint8Array | undefined;
    let toolCalls: readonly Omit<AuditedToolCall, "auditId">[];
    try {
      body = await readBoundedBody(
        request,
        AbortSignal.any([
          request.signal,
          requestController.signal,
          AbortSignal.timeout(bodyReadTimeoutMs),
        ]),
      );
      const inspected = inspectRelayRequestBody(
        body,
        authority.allowedTools,
        authority.allowAllTools,
      );
      methodClass = inspected.methodClass;
      toolCalls = inspected.toolCalls;
    } catch (error) {
      releaseRequest();
      const httpStatus =
        requestController.signal.aborted && !request.signal.aborted
          ? 403
          : error instanceof RelayRequestError
            ? error.status
            : 400;
      logRequestTiming(httpStatus, "rejected");
      return relayError(
        httpStatus,
        error instanceof Error
          ? error.message
          : "Local MCP Relay request is invalid",
      );
    }
    const authorizationSignal = AbortSignal.any([
      request.signal,
      requestController.signal,
      AbortSignal.timeout(
        Math.max(1, Math.min(10_000, authority.expiresAt - Date.now())),
      ),
    ]);
    const authorizationStartedAt = performance.now();
    let upstreamStartedAt: number | undefined;
    try {
      await this.#authorizer.authorizeLocalMcpRelay({
        run: authorizedRun,
        operationId,
        executionLeaseId,
        descriptor: authority.descriptor,
        methodClass,
        signal: authorizationSignal,
      });
      authorizationSignal.throwIfAborted();
    } catch {
      authorizationMs = Math.round(performance.now() - authorizationStartedAt);
      releaseRequest();
      logRequestTiming(403, "rejected");
      return relayError(403, "Local MCP Relay operation is not authorized");
    }
    authorizationMs = Math.round(performance.now() - authorizationStartedAt);
    const additionalUnits = Math.max(1, toolCalls.length) - requestUnits;
    if (additionalUnits > 0 && !reserve(additionalUnits)) {
      releaseRequest();
      return rejectCapacity();
    }
    const auditedToolCalls: AuditedToolCall[] = toolCalls.map((call) => ({
      ...call,
      auditId: randomUUID(),
    }));
    // The audit is a structured log line; it carries identities and outcomes
    // only, never tool arguments, results, or relay credentials.
    const auditFields = (call: AuditedToolCall) => ({
      auditId: call.auditId,
      runId: authorizedRun.executionRunRef,
      operationId,
      serverName: authority.descriptor.name,
      toolName: call.toolName,
    });
    for (const call of auditedToolCalls) {
      this.#auditLog.log(
        "info",
        "local_mcp_relay.tool_call_started",
        auditFields(call),
      );
    }
    let auditFinished = false;
    const finishAudit = (outcomes: readonly AuditedToolCallOutcome[]): void => {
      if (auditFinished) return;
      auditFinished = true;
      for (const [index, call] of auditedToolCalls.entries()) {
        const { outcome, httpStatus } = outcomes[index]!;
        this.#auditLog.log(
          outcome === "succeeded" ? "info" : "warn",
          "local_mcp_relay.tool_call_finished",
          { ...auditFields(call), outcome, httpStatus },
        );
      }
    };
    try {
      const targetUrl =
        typeof authority.target === "string"
          ? authority.target
          : authority.target.toString();
      if (isNodeAirgapBlockingOutbound() && !isAirgapPermittedUrl(targetUrl)) {
        let targetHost = "unknown";
        try {
          targetHost = new URL(targetUrl).hostname || "unknown";
        } catch {
          targetHost = "unknown";
        }
        recordNodeAirgapBlocked("mcp", "mcp", targetHost);
        logRequestTiming(503, "failed");
        finishAudit(
          auditedToolCalls.map((call) => ({
            auditId: call.auditId,
            outcome: "failed" as const,
            httpStatus: 503,
          })),
        );
        releaseRequest();
        return Response.json(
          {
            error: {
              code: AIRGAP_ERROR_CODE,
              message:
                "Air-Gapped Mode is active: remote MCP servers are blocked. Only strict loopback MCP servers are permitted.",
            },
          },
          { status: 503 },
        );
      }
      const headers = relayHeaders(request.headers, authority.targetHeaders);
      const remainingAuthorityMs = Math.max(
        1,
        authority.expiresAt - Date.now(),
      );
      upstreamStartedAt = performance.now();
      const upstreamRequest: RequestInit & { dispatcher: Dispatcher } = {
        dispatcher: authority.enforceSsrf
          ? this.#ssrfUpstreamDispatcher
          : this.#upstreamDispatcher,
        method: request.method,
        headers,
        body: body === undefined ? undefined : Uint8Array.from(body).buffer,
        redirect: "error",
        signal: AbortSignal.any([
          request.signal,
          requestController.signal,
          AbortSignal.timeout(
            Math.min(REQUEST_TIMEOUT_MS, remainingAuthorityMs),
          ),
        ]),
      };
      const response = await fetch(authority.target, upstreamRequest);
      upstreamMs = Math.round(performance.now() - upstreamStartedAt);
      logRequestTiming(response.status, response.ok ? "succeeded" : "failed");
      const responseHeaders = scrubUpstreamResponseHeaders(response.headers);
      if (!response.body) {
        finishAudit(
          auditOutcomes({
            calls: auditedToolCalls,
            body: new Uint8Array(),
            contentType: response.headers.get("content-type"),
            httpStatus: response.status,
          }),
        );
        releaseRequest();
        return new Response(null, {
          status: response.status,
          headers: responseHeaders,
        });
      }
      return new Response(
        retainActiveResponse({
          source: response.body,
          abort: () => requestController.abort(),
          canceled: () =>
            request.signal.aborted || requestController.signal.aborted,
          release: releaseRequest,
          complete: (responseBody) =>
            finishAudit(
              auditOutcomes({
                calls: auditedToolCalls,
                body: responseBody,
                contentType: response.headers.get("content-type"),
                httpStatus: response.status,
              }),
            ),
          fail: (canceled) =>
            finishAudit(
              uniformAuditOutcomes(
                auditedToolCalls,
                canceled ? "canceled" : "failed",
                canceled ? 499 : 502,
              ),
            ),
        }),
        {
          status: response.status,
          headers: responseHeaders,
        },
      );
    } catch (error) {
      if (upstreamStartedAt !== undefined) {
        upstreamMs = Math.round(performance.now() - upstreamStartedAt);
      }
      const airgapBlocked =
        isAirgapError(error) ||
        (isNodeAirgapBlockingOutbound() &&
          !isAirgapPermittedUrl(authority.target.toString()));
      const canceled =
        !airgapBlocked &&
        (request.signal.aborted || requestController.signal.aborted);
      finishAudit(
        uniformAuditOutcomes(
          auditedToolCalls,
          canceled ? "canceled" : "failed",
          airgapBlocked ? 503 : canceled ? 499 : 502,
        ),
      );
      releaseRequest();
      if (airgapBlocked) {
        logRequestTiming(503, "failed");
        return Response.json(
          {
            error: {
              code: AIRGAP_ERROR_CODE,
              message:
                "Air-Gapped Mode is active: remote MCP servers are blocked. Only strict loopback MCP servers are permitted.",
            },
          },
          { status: 503 },
        );
      }
      logRequestTiming(502, canceled ? "canceled" : "failed");
      return relayError(502, "Local MCP Relay upstream request failed");
    }
  }
}

class RelayRequestError extends Error {
  constructor(
    readonly status: 400 | 413 | 429,
    message: string,
  ) {
    super(message);
  }
}

const readBoundedBody = async (
  request: Request,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> => {
  if (request.method === "GET" || request.method === "HEAD") return undefined;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new RelayRequestError(413, "Local MCP Relay body is too large");
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const abort = (): void => void reader.cancel(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel("Local MCP Relay body is too large");
        throw new RelayRequestError(413, "Local MCP Relay body is too large");
      }
      chunks.push(Uint8Array.from(next.value));
    }
    return concatChunks(chunks, totalBytes);
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
};

const hasValidContentType = (request: Request): boolean =>
  request.method !== "POST" ||
  request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase() === "application/json";

const inspectRelayRequestBody = (
  body: Uint8Array | undefined,
  allowedTools: ReadonlySet<string>,
  allowAllTools = false,
): InspectedRelayRequest => {
  if (!body || body.byteLength === 0) {
    return { methodClass: "other", toolCalls: [] };
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body).toString("utf8")) as unknown;
  } catch {
    throw new RelayRequestError(
      400,
      "Local MCP Relay request body must be valid JSON",
    );
  }
  if (!Array.isArray(value) && !isRecord(value)) {
    throw new RelayRequestError(
      400,
      "Local MCP Relay request body must be a JSON-RPC object or batch",
    );
  }
  const requests = Array.isArray(value) ? value : [value];
  if (requests.length > MAX_JSON_RPC_BATCH_ENTRIES) {
    throw new RelayRequestError(413, "Local MCP Relay batch is too large");
  }
  const calls: Omit<AuditedToolCall, "auditId">[] = [];
  const requestIds = new Set<string>();
  for (const request of requests) {
    if (!isRecord(request) || request.method !== "tools/call") continue;
    const name = isRecord(request.params) ? request.params.name : undefined;
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      (!allowAllTools && !allowedTools.has(name))
    ) {
      throw new RelayRequestError(400, "Local MCP Relay tool is not allowed");
    }
    const requestId = request.id;
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      throw new RelayRequestError(
        400,
        "Local MCP Relay tool call identity is invalid",
      );
    }
    const key = jsonRpcIdKey(requestId);
    if (requestIds.has(key)) {
      throw new RelayRequestError(
        400,
        "Local MCP Relay tool call identity is duplicated",
      );
    }
    requestIds.add(key);
    calls.push({ requestId, toolName: name });
    if (calls.length > MAX_TOOL_CALLS_PER_REQUEST) {
      throw new RelayRequestError(
        429,
        "Local MCP Relay tool call limit reached",
      );
    }
  }
  return { methodClass: classifyRelayMethod(requests), toolCalls: calls };
};

const classifyRelayMethod = (
  requests: readonly unknown[],
): LocalMcpRelayMethodClass => {
  if (requests.length === 0) return "other";
  const methods = requests.map((request) =>
    isRecord(request) && typeof request.method === "string"
      ? request.method
      : undefined,
  );
  const method = methods[0];
  if (method === undefined || methods.some((candidate) => candidate !== method))
    return "other";
  switch (method) {
    case "tools/call":
      return "tools_call";
    case "initialize":
      return "initialize";
    case "notifications/initialized":
      return "initialized";
    case "tools/list":
      return "tools_list";
    default:
      return "other";
  }
};

const connectionNominatedHeaders = (source: Headers): string[] => {
  const raw = source.get("connection");
  if (!raw) return [];
  return raw
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
};

const relayHeaders = (
  source: Headers,
  target: Readonly<Record<string, string>>,
): Headers => {
  const headers = new Headers(source);
  const nominated = connectionNominatedHeaders(source);
  for (const name of [
    ...HOP_BY_HOP_HEADERS,
    ...RELAY_IDENTITY_HEADERS,
    ...nominated,
  ]) {
    headers.delete(name);
  }
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-linger-") || lower.startsWith("x-forwarded-")) {
      headers.delete(name);
    }
  }
  for (const [name, value] of Object.entries(target)) headers.set(name, value);
  return headers;
};

const scrubUpstreamResponseHeaders = (source: Headers): Headers => {
  const headers = new Headers(source);
  const nominated = connectionNominatedHeaders(source);
  for (const name of [...HOP_BY_HOP_HEADERS, ...nominated, "set-cookie"]) {
    headers.delete(name);
  }
  // Undici transparently decompresses encoded upstream bodies; forwarding the
  // compressed content-encoding/content-length headers would corrupt clients.
  if (headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  // Only this relay may attest non-dispatch. Never trust upstream internal headers.
  for (const name of [...headers.keys()]) {
    if (name.toLowerCase().startsWith("x-linger-")) {
      headers.delete(name);
    }
  }
  return headers;
};

const normalizeTargetHeaders = (
  input: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> => {
  const headers = new Headers(input);
  for (const name of [
    ...HOP_BY_HOP_HEADERS,
    ...RELAY_IDENTITY_HEADERS.filter((name) => name !== "authorization"),
  ]) {
    if (headers.has(name)) {
      throw new TypeError(
        `Local MCP Relay target header is forbidden: ${name}`,
      );
    }
  }
  return Object.freeze(Object.fromEntries(headers.entries()));
};

const retainActiveResponse = (options: {
  source: ReadableStream<Uint8Array>;
  abort: () => void;
  canceled: () => boolean;
  complete: (body: Uint8Array | undefined) => void;
  fail: (canceled: boolean) => void;
  release: () => void;
}): ReadableStream<Uint8Array> => {
  const reader = options.source.getReader();
  const chunks: Uint8Array[] = [];
  let capturedBytes = 0;
  let captureOverflow = false;
  let settled = false;
  const settle = (action: () => void): void => {
    if (settled) return;
    settled = true;
    try {
      action();
    } finally {
      options.release();
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          settle(() =>
            options.complete(
              captureOverflow ? undefined : concatChunks(chunks, capturedBytes),
            ),
          );
          controller.close();
        } else {
          capturedBytes += next.value.byteLength;
          if (capturedBytes <= MAX_AUDIT_RESPONSE_BYTES) {
            chunks.push(Uint8Array.from(next.value));
          } else {
            captureOverflow = true;
            chunks.length = 0;
          }
          controller.enqueue(next.value);
        }
      } catch (error) {
        settle(() => options.fail(options.canceled()));
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // Cancellation is represented by the audit outcome, not a second error.
      } finally {
        options.abort();
        settle(() => options.fail(true));
      }
    },
  });
};

const auditOutcomes = (options: {
  calls: readonly AuditedToolCall[];
  body: Uint8Array | undefined;
  contentType: string | null;
  httpStatus: number;
}): readonly AuditedToolCallOutcome[] => {
  if (options.calls.length === 0) return [];
  if (
    options.httpStatus < 200 ||
    options.httpStatus >= 300 ||
    options.body === undefined
  ) {
    return uniformAuditOutcomes(options.calls, "failed", options.httpStatus);
  }
  const responses = parseJsonRpcResponses(options.body, options.contentType);
  if (!responses) {
    return uniformAuditOutcomes(options.calls, "failed", options.httpStatus);
  }
  const byId = new Map<string, Record<string, unknown>>();
  const duplicateIds = new Set<string>();
  for (const response of responses) {
    const responseId = response.id;
    if (typeof responseId !== "string" && typeof responseId !== "number") {
      continue;
    }
    const key = jsonRpcIdKey(responseId);
    if (byId.has(key)) duplicateIds.add(key);
    byId.set(key, response);
  }
  return options.calls.map((call) => {
    const responseId = jsonRpcIdKey(call.requestId);
    const response = byId.get(responseId);
    const failed =
      !response ||
      duplicateIds.has(responseId) ||
      response.jsonrpc !== "2.0" ||
      Object.hasOwn(response, "error") ||
      !Object.hasOwn(response, "result") ||
      (isRecord(response.result) && response.result.isError === true);
    return {
      auditId: call.auditId,
      outcome: failed ? "failed" : "succeeded",
      httpStatus: options.httpStatus,
    };
  });
};

const uniformAuditOutcomes = (
  calls: readonly AuditedToolCall[],
  outcome: "failed" | "canceled",
  httpStatus: number,
): readonly AuditedToolCallOutcome[] =>
  calls.map(({ auditId }) => ({ auditId, outcome, httpStatus }));

const parseJsonRpcResponses = (
  body: Uint8Array,
  contentType: string | null,
): readonly Record<string, unknown>[] | undefined => {
  const text = Buffer.from(body).toString("utf8");
  const values: unknown[] = [];
  try {
    if (contentType?.toLowerCase().includes("text/event-stream")) {
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data && data !== "[DONE]") values.push(JSON.parse(data));
      }
    } else {
      values.push(JSON.parse(text));
    }
  } catch {
    return undefined;
  }
  const flattened = values.flatMap((value) =>
    Array.isArray(value) ? value : [value],
  );
  return flattened.filter(isRecord);
};

const jsonRpcIdKey = (value: string | number): string =>
  `${typeof value}:${String(value)}`;

const concatChunks = (
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array => {
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
};

const parsePublicOrigin = (value: string): URL => {
  const url = new URL(value);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError("Local MCP Relay public origin is invalid");
  }
  url.pathname = `${url.pathname.replace(/\/?$/, "/")}`;
  return url;
};

const parseRelayTarget = (value: string, enforceSsrf = false): URL => {
  const url = new URL(value);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("Local MCP Relay target is invalid");
  }
  if (enforceSsrf) {
    if (url.protocol !== "https:") {
      throw new Error("External MCP Relay target must use https");
    }
    const ssrfErr = validatePublicHostSyntax(url.hostname);
    if (ssrfErr !== undefined) {
      throw new Error(
        `External MCP Relay target host is blocked by SSRF policy: ${ssrfErr}`,
      );
    }
  }
  return url;
};

const bearerToken = (value: string | null): string | undefined => {
  const match = /^Bearer ([^\s]+)$/.exec(value ?? "");
  return match?.[1];
};

const tokenHash = (token: string): Buffer =>
  createHash("sha256").update(token, "utf8").digest();

const computeRelayEndpointFingerprint = (target: URL): string => {
  const scheme = target.protocol.replace(/:$/u, "").toLowerCase();
  const host = target.hostname.toLowerCase();
  let port = target.port;
  if (
    (scheme === "https" && port === "443") ||
    (scheme === "http" && port === "80")
  ) {
    port = "";
  }
  const authority = port
    ? host.includes(":")
      ? `[${host}]:${port}`
      : `${host}:${port}`
    : host;
  const cleanPath = target.pathname || "/";
  const canonical = `${scheme}://${authority}${cleanPath}`;
  const digest = createHash("sha256")
    .update(`endpoint:v1:${canonical}`, "utf8")
    .digest("hex");
  return `sha256:${digest}`;
};

const matchesToken = (expected: Buffer, actual: string): boolean =>
  timingSafeEqual(expected, tokenHash(actual));

const localRunKey = (run: LocalMcpRelayRunIdentity): string =>
  [
    "context",
    run.computerId,
    run.tenantId,
    run.agentId,
    run.executionRunRef,
    run.executionContextKey,
    run.runtimeInstanceId,
    run.viewDigest,
  ].join("\0");

const relayError = (
  status: number,
  message: string,
  headers?: Readonly<Record<string, string>>,
): Response =>
  Response.json(
    { error: { code: "local_mcp_relay_error", message } },
    { status, headers },
  );

const positiveIntegerOrDefault = (
  value: number | undefined,
  defaultValue: number,
  label: string,
): number => {
  const resolved = value ?? defaultValue;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`);
  }
  return resolved;
};
