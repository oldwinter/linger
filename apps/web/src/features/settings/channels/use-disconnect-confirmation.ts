import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useState } from "react";

type Binding = components["schemas"]["IMChannelBinding"];

// Disconnect addresses the provider. Never carry a confirmation over to a
// different binding or paired owner when the channel list refreshes.
export function useDisconnectConfirmation(binding: Binding | undefined) {
  const [target, setTarget] = useState<Binding>();
  if (
    target &&
    (!binding ||
      target.id !== binding.id ||
      target.provider !== binding.provider ||
      target.remote_user_id !== binding.remote_user_id)
  ) {
    setTarget(undefined);
  }
  return [
    Boolean(target),
    (open: boolean) => setTarget(open ? binding : undefined),
  ] as const;
}
