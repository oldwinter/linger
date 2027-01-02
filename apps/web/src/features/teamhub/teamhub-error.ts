import { translate } from "@/i18n/language";

import { teamHubErrorMessages } from "./teamhub-error.messages";
import type { TeamHubErrorResponse } from "./teamhub-types";

export class TeamHubError extends Error {
  readonly code: string;
  readonly details?: TeamHubErrorResponse["error"]["details"];
  readonly driftedKeys?: readonly string[];
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;
  readonly retryable: boolean;
  /** TeamHub's own English message, for diagnostics; `message` is worded. */
  readonly serverMessage?: string;
  readonly status: number;

  constructor(input: {
    code: string;
    details?: TeamHubErrorResponse["error"]["details"];
    driftedKeys?: readonly string[];
    message: string;
    requestId?: string;
    retryAfterSeconds?: number;
    retryable?: boolean;
    serverMessage?: string;
    status: number;
  }) {
    super(input.message);
    this.name = "TeamHubError";
    this.code = input.code;
    this.serverMessage = input.serverMessage;
    this.details = input.details;
    this.driftedKeys = input.driftedKeys;
    this.requestId = input.requestId;
    this.retryAfterSeconds = input.retryAfterSeconds;
    this.retryable = input.retryable ?? false;
    this.status = input.status;
  }
}

/** A request that never got a response; it reads as a connection problem. */
export class TeamHubTransportError extends Error {
  constructor(message: string = translate(teamHubErrorMessages.unreachable)) {
    super(message);
    this.name = "TeamHubTransportError";
  }
}

export async function readTeamHubError(response: Response) {
  let parseTeamHubErrorFields:
    | (typeof import("./teamhub-error-reader"))["parseTeamHubErrorFields"]
    | undefined;
  try {
    ({ parseTeamHubErrorFields } = await import("./teamhub-error-reader"));
  } catch {
    const status = response.status;
    const fallbackMessage =
      status === 401 || status === 403
        ? translate(teamHubErrorMessages.refused)
        : status === 429
          ? translate(teamHubErrorMessages.rateLimited)
          : status >= 500
            ? translate(teamHubErrorMessages.unavailable)
            : translate(teamHubErrorMessages.notCompleted, {
                status: String(status),
              });
    return new TeamHubError({
      code: `HTTP_${status}`,
      message: fallbackMessage,
      status,
    });
  }
  return new TeamHubError(await parseTeamHubErrorFields(response));
}
