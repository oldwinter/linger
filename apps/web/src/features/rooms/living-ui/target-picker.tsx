import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { actorDisplayName } from "@/features/teamhub/starter-agent-text";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { ActorAvatar } from "../members/actor-avatar";
import { AgentHostTag } from "../agent-computer-badge";
import type { AgentRow } from "./layout";
import { layoutMessages as m } from "./living-ui.messages";

export function TargetPicker({
  rows,
  selected,
  onSelect,
  request,
  error,
  onRequest,
  onCompare,
}: {
  rows: readonly AgentRow[];
  selected: ReadonlySet<string>;
  onSelect: (next: ReadonlySet<string>) => void;
  request: string;
  error?: string;
  onRequest: (text: string) => void;
  onCompare: () => void;
}) {
  const t = useT();
  const start = useRef<{
    y: number;
    initial: ReadonlySet<string>;
    id: number;
  } | null>(null);
  const [drag, setDrag] = useState<ReadonlySet<string> | null>(null);
  const dragged = useRef(false);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 text-xs text-app-muted">
        <span role="status">{t(m.selection, { count: selected.size })}</span>
        <Button
          size="compact"
          tone="ghost"
          disabled={!selected.size}
          onClick={() => onSelect(new Set())}
        >
          {t(m.clear)}
        </Button>
      </div>
      <div
        className="max-h-[38dvh] space-y-1 overflow-y-auto rounded-xl border border-border bg-muted/40 p-2 select-none"
        onPointerDown={(e) => {
          if (
            e.button !== 0 ||
            !e.isPrimary ||
            !(e.target instanceof Element) ||
            !e.target.closest("[data-target]")
          )
            return;
          dragged.current = false;
          start.current = { y: e.clientY, initial: selected, id: e.pointerId };
        }}
        onPointerMove={(e) => {
          const origin = start.current;
          if (
            !origin ||
            e.pointerId !== origin.id ||
            Math.abs(e.clientY - origin.y) < 5
          )
            return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragged.current = true;
          const next = new Set(origin.initial);
          for (const item of e.currentTarget.querySelectorAll<HTMLElement>(
            "[data-target]",
          )) {
            const rect = item.getBoundingClientRect();
            if (
              rect.bottom >= Math.min(origin.y, e.clientY) &&
              rect.top <= Math.max(origin.y, e.clientY)
            )
              next.add(item.dataset.target!);
          }
          setDrag(next);
        }}
        onPointerUp={(e) => {
          if (start.current?.id !== e.pointerId) return;
          if (drag) onSelect(drag);
          start.current = null;
          setDrag(null);
        }}
        onPointerCancel={() => {
          start.current = null;
          setDrag(null);
        }}
        onPointerLeave={() => {
          if (!drag) start.current = null;
        }}
      >
        {!rows.length ? (
          <p className="p-3 text-sm text-app-muted">{t(m.empty)}</p>
        ) : null}
        {rows.map(({ actor, key, identity }) => {
          const checked = (drag ?? selected).has(key);
          const name = actorDisplayName(actor, t);
          return (
            <button
              key={key}
              data-target={key}
              type="button"
              aria-pressed={checked}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg border px-2 py-2 text-left text-sm focus-visible:ring-2 focus-visible:ring-ring",
                checked
                  ? "border-foreground/60 bg-card"
                  : "border-transparent hover:bg-app-hover",
              )}
              onClick={(event) => {
                if (event.detail && dragged.current) return;
                const next = new Set(selected);
                if (checked) next.delete(key);
                else next.add(key);
                onSelect(next);
              }}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-5 shrink-0 touch-none items-center justify-center rounded-full border",
                  checked
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border-hover",
                )}
              >
                {checked ? "✓" : ""}
              </span>
              <ActorAvatar
                kind="agent"
                name={name}
                actorId={actor.id}
                size="xs"
              />
              <span className="min-w-0 flex-1 truncate" title={name}>
                {name}
              </span>
              {identity ? (
                <AgentHostTag identity={identity} showLocalName />
              ) : null}
            </button>
          );
        })}
      </div>
      <Field
        data-autofocus
        label={t(m.request)}
        hint={t(m.restricted)}
        error={error}
        placeholder={t(m.prompt)}
        maxLength={320}
        value={request}
        onChange={(e) => onRequest(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onCompare();
          }
        }}
      />
    </div>
  );
}
