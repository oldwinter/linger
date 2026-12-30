// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useState } from "react";
import type { CrystalApi, Summary } from "@linger/service-kit/crystal-lingerx";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { crystalMessages as m } from "./crystal.messages";

export function CrystalSeedSlotsBar({
  all,
  client,
  select,
  run,
}: {
  all: Summary[];
  client: CrystalApi;
  select: (id: string) => void;
  run: (action: () => Promise<unknown>) => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const seeds = all.filter(
    (c) => c.stage === "candidate" && c.origin === "seed",
  );
  const active = seeds.filter((c) => c.slot);
  const packed = seeds.filter((c) => !c.slot);
  const full = active.length >= 3;
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold">
        {t(m.slots, { count: String(active.length) })}
      </h3>
      <div className="grid grid-cols-3 gap-2">
        {[1, 2, 3].map((n) => {
          const c = active.find((c) => c.slot === n);
          return (
            <div
              key={n}
              className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-app-surface-soft p-2"
            >
              <span className="text-xs font-semibold text-app-success">
                {String(n).padStart(2, "0")}
              </span>
              {c ? (
                <>
                  <button
                    type="button"
                    className="truncate text-left text-sm font-semibold hover:underline"
                    onClick={() => select(c.id)}
                  >
                    {c.name}
                  </button>
                  <button
                    type="button"
                    className="text-left text-xs text-muted-foreground hover:underline"
                    onClick={() =>
                      run(() => client.setSlot({ id: c.id, slot: null }))
                    }
                  >
                    {t(m.pack)}
                  </button>
                </>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {t(m.empty)}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {full ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t(m.full)}
        </p>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim())
              run(async () => {
                const c = await client.createSeed({ name: name.trim() });
                setName("");
                select(c.id);
              });
          }}
        >
          <input
            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm"
            aria-label={t(m.seedName)}
            placeholder={t(m.seedName)}
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Button type="submit" disabled={!name.trim()} size="compact">
            {t(m.plant)}
          </Button>
        </form>
      )}
      {packed.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            {t(m.backpack)} ({packed.length})
          </summary>
          {packed.map((c) => (
            <div
              key={c.id}
              className="mt-2 flex items-center justify-between gap-2"
            >
              <button
                type="button"
                className="truncate text-sm"
                onClick={() => select(c.id)}
              >
                {c.name}
              </button>
              <Button
                disabled={full}
                size="compact"
                onClick={() =>
                  run(() => client.setDormant({ id: c.id, dormant: false }))
                }
              >
                {t(m.unpack)}
              </Button>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}
