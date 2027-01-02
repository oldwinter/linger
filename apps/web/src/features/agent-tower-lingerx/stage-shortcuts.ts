import { hasOpenModalDialog } from "@/lib/modal-presence";

import type { Day } from "./environment";
import type { Plan } from "./plan";

function editable(el: EventTarget | null) {
  return (
    el instanceof HTMLElement &&
    (el.isContentEditable ||
      el.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable="false"])',
      ))
  );
}

export function resetKey(e: KeyboardEvent) {
  return (
    e.key === "0" &&
    !e.defaultPrevented &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.isComposing &&
    !editable(e.target) &&
    !editable(document.activeElement) &&
    !hasOpenModalDialog()
  );
}

export function nextApprovalKey(e: KeyboardEvent) {
  return (
    (e.key === "n" || e.key === "N") &&
    !e.defaultPrevented &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.isComposing &&
    !editable(e.target) &&
    !editable(document.activeElement) &&
    !hasOpenModalDialog()
  );
}

export function litWindows(day: Day) {
  return day === "night" || day === "dusk";
}

export function planVisualSignature(plan: Plan): string {
  let out = "";
  for (let i = 0; i < plan.slots.length; i++) {
    const s = plan.slots[i]!;
    out += `${s.key}:${s.state}:${s.decision ?? ""}:${s.figure ?? ""}:${s.outfit}|`;
  }
  for (let i = 0; i < plan.suites.length; i++) {
    const suite = plan.suites[i]!;
    out += `r:${suite.id}:${suite.title}:${suite.state}|`;
  }
  const handoffs = plan.handoffs;
  if (handoffs?.length) {
    for (let i = 0; i < handoffs.length; i++) {
      const h = handoffs[i]!;
      out += `h:${h.fromActor}->${h.toActor}:${h.kind}:${h.room ?? ""}|`;
    }
  }
  return out;
}
