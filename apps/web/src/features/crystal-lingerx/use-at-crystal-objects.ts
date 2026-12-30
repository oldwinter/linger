// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useEffect, useState } from "react";
import type { CrystalApi, Summary } from "@linger/service-kit/crystal-lingerx";
import type { MessageMentionQuery } from "@/features/rooms/chat/message-mentions";
import { getCrystalClient } from "./crystal-client";
const empty: Summary[] = [];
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
  const [result, set] = useState<{ key: string; items: Summary[] }>();
  const [selection, updateSelection] = useState<{
    scope: string;
    values: Summary[];
  }>({ scope, values: [] });
  const selected =
    selection.scope === scope && client ? selection.values : empty;
  function attach(values: Summary[]) {
    updateSelection({ scope, values });
  }
  const tokenFor = (c: Summary) => "@{" + c.name + "}";
  const attached = selected.filter((c) =>
    (draft.body ?? draft.bodyRef.current).includes(tokenFor(c)),
  );
  if (selection.scope !== scope || attached.length !== selection.values.length)
    attach(attached);
  function resolvePointers(body: string) {
    for (const c of attached)
      body = body.replaceAll(
        tokenFor(c),
        () => "@" + c.name + "[" + c.id + "]",
      );
    return body;
  }
  const term = query?.query ?? "";
  const key =
    client && query && (tab === "all" || tab === "objects")
      ? JSON.stringify([scope, term])
      : "";
  if (result && result.key !== key) set(undefined);
  useEffect(() => {
    if (!client || !key) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void client
        .search({ query: term })
        .then((rows) => {
          if (active)
            set({
              key,
              items: rows
                .filter((c) => c.stage === "formal" || c.stage === "candidate")
                .sort(
                  (a, b) =>
                    Number(b.stage === "formal") - Number(a.stage === "formal"),
                ),
            });
        })
        .catch(() => {
          if (active) set({ key, items: empty });
        });
    }, 80);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [client, key, term]);
  const items = result?.key === key ? result.items : empty;
  function choose(c: Summary) {
    if (!query) return;
    const body = draft.bodyRef.current;
    const token = tokenFor(c) + " ";
    attach([...attached.filter((a) => a.name !== c.name), c]);
    draft.pendingCaretRef.current = query.start + token.length;
    draft.updateBody(
      body.slice(0, query.start) + token + body.slice(query.end),
    );
    close();
  }
  return {
    attached,
    resolvePointers,
    items: attached.length >= 5 ? empty : items,
    choose,
    enabled: Boolean(client),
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
