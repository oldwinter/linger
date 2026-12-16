import path from "node:path";

import { serviceCredential } from "@linger/service-kit/node";

import { mirrorHome } from "../paths.js";
import { teamHubBaseUrl } from "../teamhub-base-url.js";

export interface ChannelsConfig {
  readonly teamHubBaseUrl: string;
  /** Calls TeamHub internal channel routes; undefined without LINGER_SECRET_SEED. */
  readonly teamHubCredential: string | undefined;
  /** Authenticates TeamHub's reconcile, wake, and pairing calls into Node Services. */
  readonly managementCredential: string | undefined;
  /** Optional local credential-free atomic handoff file for unsettled outbound intents. */
  readonly intentLedgerPath?: string | undefined;
}

export function defaultOutboundIntentLedgerPath(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(
    mirrorHome(environment),
    "channels",
    "outbound-intent-ledger.json",
  );
}

export function readChannelsConfig(
  environment: NodeJS.ProcessEnv,
): ChannelsConfig {
  return Object.freeze({
    teamHubBaseUrl: teamHubBaseUrl(environment),
    teamHubCredential: serviceCredential("teamhub-internal", environment),
    managementCredential: serviceCredential(
      "node-services-internal",
      environment,
    ),
    intentLedgerPath: defaultOutboundIntentLedgerPath(environment),
  });
}
