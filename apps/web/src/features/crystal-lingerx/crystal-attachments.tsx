// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useState } from "react";
import type { Summary } from "@linger/service-kit/crystal-lingerx";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { getCrystalClient } from "./crystal-client";
import { crystalMessages as m } from "./crystal.messages";

export function CrystalAttachments({
  roomId,
  messageIds,
  attached,
}: {
  roomId: string | undefined;
  messageIds: string[];
  attached: Summary[];
}) {
  const t = useT();
  const client = getCrystalClient();
  const [status, set] = useState<"saving" | "bundleCreated" | "error">();
  if (!client) return null;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      {attached.map((c) => (
        <span
          key={c.id}
          className="max-w-full truncate rounded-full bg-app-accent-surface px-3 py-1 text-xs text-app-accent-text"
        >
          @{c.name} {"\u00b7"} {t(m.cite)}
        </span>
      ))}
      {roomId && messageIds.length > 0 && (
        <Button
          size="compact"
          disabled={status === "saving" || status === "bundleCreated"}
          onClick={() => {
            set("saving");
            void client
              .createBundle({ roomId, messageIds })
              .then(() => set("bundleCreated"))
              .catch(() => set("error"));
          }}
        >
          {t(status === "bundleCreated" ? m.bundleCreated : m.bundle)}
        </Button>
      )}
      {status === "error" && (
        <span role="alert" className="text-xs">
          {t(m.error)}
        </span>
      )}
    </div>
  );
}
