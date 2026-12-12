import { useEffect, useEffectEvent, useRef, useState } from "react";

import type {
  LocalModelActionInput,
  LocalModelsView,
} from "./local-models-queries";
import { modelEntries } from "./local-models-rules";
import type { ModelSourceSwitcher } from "./model-source-panel";

// The Computer owns this intent across tab changes. Only an explicit Use
// request should take over the source when a model finishes starting.
export function useLocalModelHandoff(
  computerId: string,
  view: LocalModelsView | undefined,
  offline: boolean,
  source: ModelSourceSwitcher,
  prewarm: () => void,
) {
  const [pending, setPending] = useState<LocalModelActionInput | null>(null);
  const active = useRef<LocalModelActionInput | null>(null);
  function select(input: LocalModelActionInput | null) {
    active.current = input;
    setPending(input);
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
  const target =
    pending && view?.available && view.computer.computer_id === computerId
      ? modelEntries(view).find((entry) => entry.model.id === pending.modelId)
      : undefined;
  const finish = useEffectEvent(switchToLocal);
  useEffect(() => {
    if (
      !pending ||
      active.current !== pending ||
      offline ||
      !view ||
      view.computer.computer_id !== computerId
    )
      return;
    if (
      !view.viewer_is_owner ||
      !target ||
      target.status === "failed" ||
      target.status === "available" ||
      target.status === "unavailable"
    ) {
      select(null);
    } else if (target.status === "loaded") {
      finish(pending.modelId);
    }
  }, [computerId, offline, pending, target, view]);
  return {
    switcher,
    switchToLocal,
    pendingName: target?.model.name,
    select,
    cancel(input: LocalModelActionInput) {
      if (
        active.current === input ||
        (input.action !== "load" && active.current?.modelId === input.modelId)
      )
        select(null);
    },
  };
}
