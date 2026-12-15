import type { HerdrCoreLaunchRequest, HerdrCoreTerminal } from "./types";

export function terminalIdentity(
  coreId: string | null | undefined,
  terminal: HerdrCoreTerminal,
) {
  return JSON.stringify([
    coreId,
    terminal.address,
    terminal.created_ms,
    terminal.pid,
  ]);
}

// Only a receipt from our own launch can authorize direct input. Locality,
// Room membership, labels and a shell-like title alone are never proof.
export function isPlainLaunch(request: HerdrCoreLaunchRequest) {
  return !(
    request.argv ||
    request.line ||
    request.template ||
    request.task ||
    (request.on && request.on !== "local") ||
    request.parent ||
    request.labels?.["herdr.space"]
  );
}

export function canResumeShell(terminal: HerdrCoreTerminal) {
  const labels = terminal.labels ?? {};
  return (
    terminal.state === "live" &&
    !terminal.address.includes("/") &&
    !terminal.template &&
    !terminal.parent &&
    !labels["linger.agent"] &&
    !labels["linger.origin"] &&
    !labels["herdr.space"] &&
    !terminal.reported
  );
}

export function readPreference(key: string | undefined) {
  try {
    return key ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}
export function writePreference(key: string | undefined, value: string) {
  try {
    if (key) localStorage.setItem(key, value);
  } catch {
    /* Storage may be disabled. */
  }
}
export function removePreference(key: string | undefined) {
  try {
    if (key) localStorage.removeItem(key);
  } catch {
    /* Storage may be disabled. */
  }
}

/**
 * Scopes global terminal project layouts per Account and Tenant so switching
 * Rooms preserves active projects, tabs, splits, and running PTY sessions.
 */
export function terminalProjectScope(accountId: string, tenantId: string) {
  return "linger.terminals.v2." + JSON.stringify([accountId, tenantId]);
}

export function isTerminalControl(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        '[data-pane-toolbar], [role="search"], [role="menu"], input, select, textarea:not(.xterm-helper-textarea), [contenteditable="true"]',
      ),
    )
  );
}

export function terminalMachine(term: HerdrCoreTerminal) {
  return (
    term.machine ||
    (term.address.includes("/") ? term.address.split("/")[0]! : "local")
  );
}
