export type TerminalTarget =
  | { computerId: string; address: string; roomId?: string; workItemId?: never }
  | {
      workItemId: string;
      roomId?: string;
      computerId?: never;
      address?: never;
    };

const eventName = "linger:open-terminal";

export function openTerminal(target?: TerminalTarget) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: target ?? null }));
}

export function subscribeTerminalTarget(
  open: (target?: TerminalTarget) => void,
) {
  function handle(event: Event) {
    if (event instanceof CustomEvent) {
      open((event.detail as TerminalTarget | null | undefined) ?? undefined);
    }
  }
  window.addEventListener(eventName, handle);
  return () => window.removeEventListener(eventName, handle);
}

export function desktopTerminalTarget(path: string, tenantId: string) {
  const prefix = `/t/${encodeURIComponent(tenantId)}/terminal?`;
  if (!path.startsWith(prefix)) return;
  const query = new URLSearchParams(path.slice(prefix.length));
  const computerId = query.get("computerId");
  const address = query.get("address");
  const roomId = query.get("roomId") || undefined;
  if (computerId && address) {
    return roomId ? { computerId, address, roomId } : { computerId, address };
  }
}
