import type { TeamHubActor } from "@/features/teamhub/teamhub-types";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  removePreferenceKeys,
  storedPreferenceKeys,
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import type { Batch } from "./batch";

const prefix = ACCOUNT_PREFERENCE_KEY_PREFIXES.batchRows;
const change = "linger-batch-rows-change";

type Owners = readonly Pick<TeamHubActor, "kind" | "account_id">[] | undefined;

function ownerPrefixes(actors: Owners) {
  return (actors ?? []).flatMap((actor) =>
    actor?.kind === "human" && actor.account_id
      ? [prefix + encodeURIComponent(actor.account_id) + ":"]
      : [],
  );
}

export function hasBatchRows(actors: Owners) {
  return storedPreferenceKeys(ownerPrefixes(actors)).length > 0;
}
export function clearBatchRows(actors: Owners) {
  removePreferenceKeys(ownerPrefixes(actors));
  notifyPreferenceChange(change);
}
export const subscribeBatchRows = (fn: () => void) =>
  subscribePreferenceChange(change, fn);

export function batchStorageKey(
  accountId: string,
  tenantId: string,
  agentId: string,
) {
  return (
    prefix + [accountId, tenantId, agentId].map(encodeURIComponent).join(":")
  );
}

// Refuse stale writers, including sign-out/clear while a request is in flight.
export function openBatchStorage(key: string) {
  let saved = window.localStorage.getItem(key);
  function isCurrent() {
    try {
      return window.localStorage.getItem(key) === saved;
    } catch {
      return false;
    }
  }
  return {
    raw: saved,
    isCurrent,
    write(batch: Batch | null) {
      if (!isCurrent()) throw new Error("Saved table changed");
      const raw = batch ? JSON.stringify(batch) : null;
      if (raw === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, raw);
      saved = raw;
      notifyPreferenceChange(change);
    },
  };
}
