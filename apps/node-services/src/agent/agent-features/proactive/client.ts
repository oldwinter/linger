import type { components } from "@linger/wire-contracts/teamhub-internal/types";

export type ProactiveWindow = components["schemas"]["ProactiveWindow"];
export type ProactiveTrackRequest =
  components["schemas"]["ProactiveTrackRequest"];
export type ProactiveTrackResponse =
  components["schemas"]["ProactiveTrackResponse"];
export type ProactiveCrewCheckResponse =
  components["schemas"]["ProactiveCrewCheckResponse"];

/** The Room is not the Agent's AnotherMe direct Room; it never will be. */
export class NotAnotherMeRoomError extends Error {}

/** TeamHub keeps window progress and the quiet-wake queue of AnotherMe Rooms. */
export interface ProactiveClient {
  window(
    roomId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<ProactiveWindow | undefined>;
  /** False when another review judged the window first. */
  finish(
    roomId: string,
    agentId: string,
    judgedCount: number,
  ): Promise<boolean>;
  queueWake(roomId: string, agentId: string, body: string): Promise<void>;
  /**
   * Records a lightweight tracking item from Stage-1 triage without waking
   * AnotherMe. Returns undefined when an older TeamHub does not expose the
   * track endpoint (404), allowing the caller to fall back safely.
   */
  recordTrack?(
    roomId: string,
    agentId: string,
    request: ProactiveTrackRequest,
    signal?: AbortSignal,
  ): Promise<ProactiveTrackResponse | undefined>;
  /**
   * Triggers a bounded, deduplicated crew-diagnosis check based solely on
   * structured private usage records. Returns undefined when an older TeamHub
   * does not expose the endpoint (404).
   */
  checkCrew?(
    roomId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<ProactiveCrewCheckResponse | undefined>;
}

export const createTeamHubProactiveClient = (options: {
  readonly baseUrl: string;
  readonly serviceToken: string;
  readonly fetch?: typeof fetch;
}): ProactiveClient => {
  const post = (
    roomId: string,
    agentId: string,
    suffix: string,
    body: unknown,
    signal?: AbortSignal,
  ) =>
    (options.fetch ?? fetch)(
      new URL(
        ["v0", "rooms", roomId, "agents", agentId, "proactive"]
          .map(encodeURIComponent)
          .join("/") + suffix,
        options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`,
      ),
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(10_000),
          ...(signal ? [signal] : []),
        ]),
        headers: {
          authorization: `Bearer ${options.serviceToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
  return {
    async window(roomId, agentId, signal) {
      const response = await post(roomId, agentId, "/window", {}, signal);
      if (response.status === 404) throw new NotAnotherMeRoomError(roomId);
      if (!response.ok)
        throw new Error(`TeamHub proactive window failed: ${response.status}`);
      const body =
        (await response.json()) as components["schemas"]["ProactiveWindowResponse"];
      return body.window;
    },
    async finish(roomId, agentId, judgedCount) {
      const response = await post(roomId, agentId, "/window/finish", {
        judged_count: judgedCount,
      });
      if (response.status === 409) return false;
      if (!response.ok)
        throw new Error(`TeamHub proactive finish failed: ${response.status}`);
      return true;
    },
    async queueWake(roomId, agentId, body) {
      const response = await post(roomId, agentId, "/wakes", { body });
      if (!response.ok)
        throw new Error(`TeamHub proactive wake failed: ${response.status}`);
    },
    async recordTrack(roomId, agentId, request, signal) {
      const response = await post(roomId, agentId, "/track", request, signal);
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new Error(`TeamHub proactive track failed: ${response.status}`);
      return (await response.json()) as ProactiveTrackResponse;
    },
    async checkCrew(roomId, agentId, signal) {
      const response = await post(roomId, agentId, "/crew-check", {}, signal);
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new Error(
          `TeamHub proactive crew check failed: ${response.status}`,
        );
      return (await response.json()) as ProactiveCrewCheckResponse;
    },
  };
};
