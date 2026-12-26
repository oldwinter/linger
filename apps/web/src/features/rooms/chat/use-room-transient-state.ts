import { useCallback, useState } from "react";

/** A new visit to the same Room must not revive its dialogs or accept a
 * delayed close from a previous visit. Keep persisted drafts separate. */
export function useRoomTransientState<T>(
  tenantId: string,
  roomId: string,
  initial: T,
) {
  const [{ visit, value }, setState] = useState({
    visit: { tenantId, roomId },
    value: initial,
  });
  const changed = visit.tenantId !== tenantId || visit.roomId !== roomId;
  if (changed) {
    setState({ visit: { tenantId, roomId }, value: initial });
  }
  const update = useCallback(
    (next: T) => {
      setState((current) =>
        current.visit === visit && !Object.is(current.value, next)
          ? { visit, value: next }
          : current,
      );
    },
    [visit],
  );
  return [changed ? initial : value, update] as const;
}
