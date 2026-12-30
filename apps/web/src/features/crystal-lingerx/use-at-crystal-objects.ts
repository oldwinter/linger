// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useEffect, useMemo, useState } from "react";
import {
  crystalNameKey,
  type CrystalApi,
  type Summary,
} from "@linger/service-kit/crystal-lingerx";
import type { MessageMentionQuery } from "@/features/rooms/chat/message-mentions";
import { getCrystalClient } from "./crystal-client";
const empty: Summary[] = [];
const tokenFor = (c: Summary) => "@{" + c.name + "}";

export function useAtCrystalObjects({
  query,
  tab,
  draft,
  close,
  client = getCrystalClient(),
  scope = "",
}: {
  query: MessageMentionQuery | null;
  tab: string;
  client?: CrystalApi | null;
  close: () => void;
  scope?: string;
  draft: {
    body?: string;
    bodyRef: { readonly current: string };
    pendingCaretRef: { current: number | null };
    updateBody: (value: string) => void;
  };
}) {
  const [selection, updateSelection] = useState<{
    scope: string;
    byId: Map<string, Summary>;
  }>(() => ({ scope, byId: new Map() }));
  const body = draft.body ?? draft.bodyRef.current;
  const enabled = Boolean(client);
  const selected =
    selection.scope === scope && enabled ? [...selection.byId.values()] : empty;
  const attached = selected.filter((c) => body.includes(tokenFor(c)));
  // Choosing a row may render this hook before the controlled editor commits
  // the insertion. Prune on editor changes, never on a selection-only render.
  useEffect(() => {
    updateSelection((previous) => {
      if (previous.scope !== scope || !enabled)
        return previous.scope === scope && !previous.byId.size
          ? previous
          : { scope, byId: new Map() };
      if (!previous.byId.size) return previous;
      const byId = new Map(
        [...previous.byId].filter(([, c]) => body.includes(tokenFor(c))),
      );
      return byId.size === previous.byId.size ? previous : { scope, byId };
    });
  }, [body, scope, enabled]);
  function resolvePointers(text: string) {
    // Do not guess an ID for ambiguous tokens from pre-deduplication stores.
    const unique = new Map<string, Summary | null>();
    for (const c of selected) {
      const key = crystalNameKey(c.name);
      unique.set(key, unique.has(key) ? null : c);
    }
    return text.replace(/@\{([^{}\n]+)\}/g, (token: string, name: string) => {
      const c = unique.get(crystalNameKey(name));
      return c && token === tokenFor(c)
        ? "@" + c.name + "[" + c.id + "]"
        : token;
    });
  }
  const term = query?.query ?? "";
  const key =
    client && query && (tab === "all" || tab === "objects")
      ? JSON.stringify([scope, term])
      : "";
  const request = useMemo(() => ({ key, client }), [key, client]);
  const [result, set] = useState<{
    request: typeof request;
    items: Summary[];
  }>();
  useEffect(() => {
    if (!client || !key) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void client
        .search({ query: term })
        .then((rows) => {
          if (active)
            set({
              request,
              items: rows
                .filter((c) => c.stage === "formal" || c.stage === "candidate")
                .sort(
                  (a, b) =>
                    Number(b.stage === "formal") - Number(a.stage === "formal"),
                ),
            });
        })
        .catch(() => {
          if (active) set({ request, items: empty });
        });
    }, 80);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [client, key, term, request]);
  const items = result?.request === request ? result.items : empty;
  function choose(c: Summary) {
    if (!query) return;
    const body = draft.bodyRef.current;
    const token = tokenFor(c) + " ";
    const byId = new Map(attached.map((item) => [item.id, item]));
    byId.set(c.id, c);
    updateSelection({ scope, byId });
    draft.pendingCaretRef.current = query.start + token.length;
    draft.updateBody(
      body.slice(0, query.start) + token + body.slice(query.end),
    );
    close();
  }
  return {
    attached,
    isLoading: Boolean(key && result?.request !== request),
    resolvePointers,
    items: attached.length >= 5 ? empty : items,
    choose,
    enabled,
  };
}
export interface CrystalPickerState {
  items: Summary[];
  choose: (c: Summary) => void;
  listId: string;
  offset: number;
  activeIndex: number;
  highlight: (index: number) => void;
}
