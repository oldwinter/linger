import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import {
  localModelsQueryKey,
  type LocalModelActionInput,
  type LocalModelsView,
} from "./local-models-queries";
import { modelEntries } from "./local-models-rules";
import type { ModelSourceSwitcher } from "./model-source-panel";

// The Computer owns this intent across tab changes. Only an explicit Use
// request should take over the source when a model finishes starting.
export function useLocalModelHandoff(
  tenantId: string,
  computerId: string,
  view: LocalModelsView | undefined,
  offline: boolean,
  source: ModelSourceSwitcher,
  prewarm: () => void,
) {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<{
    input: LocalModelActionInput;
    name: string;
    revision?: number;
  } | null>(null);
  const active = useRef<LocalModelActionInput | null>(null);
  function select(input: LocalModelActionInput | null, name?: string) {
    active.current = input;
    setPending(input ? { input, name: name ?? input.modelId } : null);
  }
  const switcher: ModelSourceSwitcher = {
    ...source,
    request(body) {
      select(null);
      source.request(body);
    },
  };
  function switchToLocal(modelId: string) {
    prewarm();
    switcher.request({ local_model_id: modelId, mode: "local" });
  }
  const finish = useEffectEvent(switchToLocal);
  useEffect(() => {
    if (
      pending?.revision === undefined ||
      active.current !== pending.input ||
      offline ||
      !view?.available ||
      view.computer.computer_id !== computerId
    )
      return;
    // The load must be accepted and a subsequent cache write must match
    // this render. A GET that completed before acceptance cannot take over.
    const current = queryClient.getQueryState(
      localModelsQueryKey(tenantId, computerId),
    );
    if (current?.data !== view || current.dataUpdateCount <= pending.revision)
      return;
    const target = modelEntries(view).find(
      (entry) => entry.model.id === pending.input.modelId,
    );
    if (
      !view.viewer_is_owner ||
      !target ||
      target.status === "failed" ||
      target.status === "available" ||
      target.status === "unavailable"
    ) {
      select(null);
    } else if (target.status === "loaded") {
      finish(pending.input.modelId);
    }
  }, [computerId, offline, pending, queryClient, tenantId, view]);
  return {
    switcher,
    switchToLocal,
    pendingName: pending?.name,
    select,
    confirm(input: LocalModelActionInput, revision: number) {
      if (active.current !== input) return;
      setPending((current) =>
        current?.input === input ? { ...current, revision } : current,
      );
    },
    cancel(input: LocalModelActionInput) {
      if (
        active.current === input ||
        (input.action !== "load" && active.current?.modelId === input.modelId)
      )
        select(null);
    },
  };
}
