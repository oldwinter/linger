import crypto from "node:crypto";
import { teamHubBaseUrl } from "../teamhub-base-url.js";
import { teamHubFetch } from "./teamhub-transport.js";
import {
  fetchTeamHubEffectiveMeetingTranscript,
  fetchTeamHubSession,
  type TeamHubAgentCallbackFetch,
} from "@linger/wire-contracts/teamhub-internal/client";
import { serviceCredential } from "@linger/service-kit/node";

export interface TeamHubContentAccess {
  baseUrl: string;
  fetch?: TeamHubAgentCallbackFetch;
  token: string;
}

/** Non-2xx HTTP status returned by TeamHub document version content fetch. */
export class TeamHubContentHttpError extends Error {
  override readonly name = "TeamHubContentHttpError";

  constructor(readonly status: number) {
    super(`TeamHub content read failed with HTTP ${status}`);
  }
}

export function teamHubContentAccess(
  environment: NodeJS.ProcessEnv = process.env,
): TeamHubContentAccess {
  const baseUrl = teamHubBaseUrl(environment);
  const token = memoryTeamHubToken(environment);
  if (!token) throw new Error("LINGER_SECRET_SEED is required");
  return { baseUrl, token };
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new TeamHubContentHttpError(response.status);
  }
  if (!response.body) throw new Error("TeamHub content response has no body");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes)
        throw new Error("TeamHub content exceeds the supported byte limit");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new Uint8Array(Buffer.concat(chunks, size));
}

export async function fetchTeamHubDocumentVersionContent(
  access: TeamHubContentAccess,
  tenantId: string,
  documentVersionId: string,
  maxBytes = 1_000_000,
  signal?: AbortSignal,
  subjectActorId?: string,
): Promise<Uint8Array> {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000);
  let response: Response;
  try {
    response = await fetchTeamHubSession({
      baseUrl: access.baseUrl,
      documentVersionId,
      fetch: teamHubFetch(access.fetch),
      serviceToken: access.token,
      signal: requestSignal,
      ...(subjectActorId ? { subjectActorId } : {}),
      tenantId,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new Error("TeamHub content read was interrupted", { cause: error });
  }
  return readBoundedResponseBytes(response, maxBytes);
}

export interface EffectiveMeetingTranscriptContent {
  bytes: Uint8Array;
  sha256: string;
}

/**
 * Fetches the owner's effective meeting transcript (including resumed capture
 * continuations, one-click re-transcriptions, transcript edits, and speaker
 * bindings) from TeamHub and verifies its X-Content-SHA256 digest.
 */
export async function fetchTeamHubEffectiveMeetingTranscriptContent(
  access: TeamHubContentAccess,
  tenantId: string,
  captureSessionId: string,
  ownerActorId: string,
  maxBytes = 1_000_000,
  signal?: AbortSignal,
): Promise<EffectiveMeetingTranscriptContent> {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000);
  let response: Response;
  try {
    response = await fetchTeamHubEffectiveMeetingTranscript({
      baseUrl: access.baseUrl,
      captureSessionId,
      ownerActorId,
      fetch: teamHubFetch(access.fetch),
      serviceToken: access.token,
      signal: requestSignal,
      tenantId,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new Error("TeamHub effective transcript read was interrupted", {
      cause: error,
    });
  }
  const bytes = await readBoundedResponseBytes(response, maxBytes);
  const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
  const expectedSha = response.headers
    .get("x-content-sha256")
    ?.trim()
    .toLowerCase();
  if (!expectedSha || !/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error(
      "Effective meeting transcript integrity header is missing or malformed",
    );
  }
  if (actualSha !== expectedSha) {
    throw new Error("Effective meeting transcript integrity check failed");
  }
  return { bytes, sha256: actualSha };
}

/** Memory→TeamHub credential, derived from the secret seed. */
export function memoryTeamHubToken(
  environment: NodeJS.ProcessEnv,
): string | undefined {
  return serviceCredential("teamhub-internal", environment);
}
