import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import {
  isPlainRecord,
  nonEmptyString,
  safeString,
  safeStringArray,
} from "@/lib/payload-records";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type PairedPhone = components["schemas"]["PairedPhone"];
export type PhonePairingCode = components["schemas"]["PhonePairingCode"];
export type RelayNode = components["schemas"]["MobileRelayNode"];

export class PhonePairingPayloadError extends Error {
  constructor() {
    super("Phone pairing response was not a usable record.");
    this.name = "PhonePairingPayloadError";
  }
}

export function normalizePhonePairingCode(raw: unknown): PhonePairingCode {
  if (!isPlainRecord(raw)) {
    throw new PhonePairingPayloadError();
  }
  return {
    computer_name: safeString(raw.computer_name),
    expires_at: safeString(raw.expires_at),
    host_id: safeString(raw.host_id),
    lan_urls: safeStringArray(raw.lan_urls),
    pairing_uri: safeString(raw.pairing_uri),
    ...(nonEmptyString(raw.relay_url)
      ? { relay_url: nonEmptyString(raw.relay_url)! }
      : {}),
    ...(Array.isArray(raw.relays)
      ? {
          relays: raw.relays.filter(
            isPlainRecord,
          ) as unknown as PhonePairingCode["relays"],
        }
      : {}),
    ...(raw.vpn_urls !== undefined
      ? { vpn_urls: safeStringArray(raw.vpn_urls) }
      : {}),
  };
}

export function pairedPhonesQueryKey() {
  return ["teamhub", "me", "phones"] as const;
}

export function pairedPhonesQueryOptions(client: TeamHubClient) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET("/v0/me/phones", { signal }),
      );
      const safeData: Record<string, unknown> = isPlainRecord(data) ? data : {};
      const rawItems = Array.isArray(safeData.items) ? safeData.items : [];
      return {
        ...safeData,
        items: rawItems.flatMap((item) => {
          if (!isPlainRecord(item)) return [];
          const id = nonEmptyString(item.id);
          if (!id) return [];
          return [
            {
              ...item,
              confirmation_code: safeString(item.confirmation_code),
              connected: item.connected === true,
              id,
              last_seen_at: safeString(item.last_seen_at),
              name: safeString(item.name),
              paired_at: safeString(item.paired_at),
              platform: safeString(item.platform),
              push_enabled: item.push_enabled === true,
              status: item.status === "pending" ? "pending" : "approved",
            } as PairedPhone,
          ];
        }),
      };
    },
    queryKey: pairedPhonesQueryKey(),
    retry: false,
    staleTime: 2_000,
  });
}

/**
 * One pairing code per `attempt`: creating a code is a write, so it is never
 * refetched in the background, and a new attempt asks for a new code.
 */
export function phonePairingCodeQueryOptions(
  client: TeamHubClient,
  attempt: number,
) {
  return queryOptions({
    gcTime: 0,
    queryFn: async () =>
      normalizePhonePairingCode(
        await teamHubData(client.api.POST("/v0/me/phone-pairings")),
      ),
    queryKey: ["teamhub", "me", "phone-pairing", attempt],
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: Infinity,
  });
}

export function removePairedPhone(client: TeamHubClient, phoneId: string) {
  return teamHubDone(
    client.api.DELETE("/v0/me/phones/{phoneId}", {
      params: { path: { phoneId } },
    }),
  );
}

export function approvePairedPhone(client: TeamHubClient, phoneId: string) {
  return teamHubDone(
    client.api.POST("/v0/me/phones/{phoneId}/approve", {
      params: { path: { phoneId } },
    }),
  );
}

export function relayNodesQueryKey() {
  return ["teamhub", "mobile", "relays"] as const;
}

/** The Relay endpoints; refreshed while open so a link coming up shows. */
export function relayNodesQueryOptions(client: TeamHubClient) {
  return queryOptions({
    queryFn: ({ signal }) =>
      teamHubData(client.api.GET("/v0/mobile/relays", { signal })),
    queryKey: relayNodesQueryKey(),
    refetchInterval: 10_000,
    retry: false,
    staleTime: 2_000,
  });
}

export function setRelaysEnabled(client: TeamHubClient, enabled: boolean) {
  return teamHubData(
    client.api.PATCH("/v0/mobile/relays", {
      body: { enabled },
    }),
  );
}

export function updateManualVirtualNetHosts(
  client: TeamHubClient,
  hosts: readonly string[],
) {
  return teamHubData(
    client.api.PATCH("/v0/mobile/relays", {
      body: { manual_virtual_net_hosts: [...hosts] },
    }),
  );
}
