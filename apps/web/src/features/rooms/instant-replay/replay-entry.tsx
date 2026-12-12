import { lazy, Suspense, useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";

import { replayEntryMessages } from "./replay-entry.messages";
import type { ReplayAnchor } from "./replay";

const Panel = lazy(async () => ({
  default: (await import("./instant-replay")).ReplayPanel,
}));

export function ReplayEntry(scope: ReplayAnchor) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return open ? (
    <Suspense fallback={null}>
      <Panel scope={scope} onClose={close} />
    </Suspense>
  ) : (
    <Button tone="ghost" size="compact" onClick={() => setOpen(true)}>
      {t(replayEntryMessages.title)}
    </Button>
  );
}
