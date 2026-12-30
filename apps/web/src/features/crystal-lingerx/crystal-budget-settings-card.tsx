// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { useEffect, useState } from "react";
import {
  normalizeConfig,
  type Budget,
  type CrystalApi,
} from "@linger/service-kit/crystal-lingerx";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/use-translation";
import { getCrystalClient } from "./crystal-client";
import { CrystalOverviewDrawer } from "./crystal-overview-drawer";
import { crystalMessages as m } from "./crystal.messages";

export function CrystalBudgetSettingsCard({
  client = getCrystalClient(),
}: {
  client?: CrystalApi | null;
}) {
  const t = useT();
  const [config, set] = useState<Budget>();
  const [open, show] = useState(false);
  const [busy, pending] = useState(false);
  const [error, fail] = useState(false);
  useEffect(() => {
    let active = true;
    if (client)
      void client
        .getConfig()
        .then((c) => {
          if (active) set(c);
        })
        .catch(() => {
          if (active) fail(true);
        });
    return () => {
      active = false;
    };
  }, [client]);
  if (!client) return null;
  if (!config) return error ? <p role="alert">{t(m.error)}</p> : null;
  async function save(next: Partial<Budget>) {
    if (!client || busy) return;
    pending(true);
    fail(false);
    try {
      set(await client.putConfig(normalizeConfig({ ...config, ...next })));
    } catch {
      fail(true);
    } finally {
      pending(false);
    }
  }
  const card = (compact: boolean) => (
    <section
      className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4 text-sm text-foreground"
      data-testid="crystal-budget"
    >
      {!compact && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{t(m.title)}</h2>
          <Button size="compact" tone="primary" onClick={() => show(true)}>
            {t(m.open)}
          </Button>
        </div>
      )}
      {!compact && (
        <p className="text-xs text-muted-foreground">{t(m.intro)}</p>
      )}
      {(["passiveEnabled", "semanticScanEnabled"] as const).map((key, i) => (
        <label key={key} className="flex items-center justify-between gap-3">
          {t(i ? m.semantic : m.passive)}
          <input
            className="agent-connector-switch"
            role="switch"
            type="checkbox"
            checked={config[key]}
            disabled={busy}
            onChange={(e) => void save({ [key]: e.target.checked })}
          />
        </label>
      ))}
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {t(m.advanced)}
        </summary>
        <p className="my-2 text-xs text-muted-foreground">{t(m.local)}</p>
        {(["contour", "nucleus"] as const).map((stage) => (
          <fieldset
            key={stage}
            disabled={busy}
            className="my-2 grid grid-cols-3 gap-2"
          >
            <legend className="mb-1 text-xs font-semibold">
              {t(m[stage])}
            </legend>
            {(["count", "turns", "spread"] as const).map((k) => (
              <label key={k} className="text-xs">
                {t(m[k])}
                <input
                  type="number"
                  className="w-full rounded-md border border-border bg-background px-2 py-1"
                  min={stage === "nucleus" ? config.contour[k] : 2}
                  max={500}
                  key={config[stage][k]}
                  defaultValue={config[stage][k]}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    const c = normalizeConfig({
                      ...config,
                      [stage]: { ...config[stage], [k]: v },
                    });
                    e.target.value = String(c[stage][k]);
                    void save(c);
                  }}
                />
              </label>
            ))}
          </fieldset>
        ))}
        <label className="flex items-center justify-between text-xs">
          {t(m.dormantDays)}
          <input
            type="number"
            className="w-20 rounded-md border border-border bg-background px-2 py-1"
            min={1}
            max={365}
            disabled={busy}
            key={config.dormantDays}
            defaultValue={config.dormantDays}
            onBlur={(e) => {
              const days = normalizeConfig({
                dormantDays: Number(e.target.value),
              }).dormantDays;
              e.target.value = String(days);
              void save({ dormantDays: days });
            }}
          />
        </label>
        <p className="mt-2 text-xs text-muted-foreground">{t(m.fixed)}</p>
      </details>
      {error && <p role="alert">{t(m.error)}</p>}
    </section>
  );
  return (
    <>
      {card(false)}
      {open && (
        <CrystalOverviewDrawer
          client={client}
          onClose={() => show(false)}
          budget={card(true)}
        />
      )}
    </>
  );
}
