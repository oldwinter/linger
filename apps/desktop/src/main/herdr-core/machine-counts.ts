import {
  terminalStatusWord,
  type HerdrCoreMachine,
  type HerdrCoreTerminal,
} from "./types.js";

function normalizeMachineKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "local") {
    return "local";
  }
  return trimmed;
}

export function terminalMachineKey(address: string): string {
  const trimmed = address.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    return "local";
  }
  return normalizeMachineKey(trimmed.slice(0, slash));
}

export interface MachineTerminalCounts {
  readonly liveByMachine: ReadonlyMap<string, number>;
  readonly blockedByMachine: ReadonlyMap<string, number>;
}

export function countTerminalsByMachine(
  terminals: readonly HerdrCoreTerminal[],
): MachineTerminalCounts {
  const liveByMachine = new Map<string, number>();
  const blockedByMachine = new Map<string, number>();
  for (const term of terminals) {
    if ((term.state ?? "").trim().toLowerCase() !== "live") {
      continue;
    }
    const key = terminalMachineKey(term.address ?? "");
    liveByMachine.set(key, (liveByMachine.get(key) ?? 0) + 1);
    if (terminalStatusWord(term)?.toLowerCase() === "blocked") {
      blockedByMachine.set(key, (blockedByMachine.get(key) ?? 0) + 1);
    }
  }
  return { liveByMachine, blockedByMachine };
}

function clampNonNegativeCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

/**
 * Enriches raw herdr-core machine entries with per-machine live_count and
 * blocked_count derived from the hub's terminal snapshot. Passing `null`
 * indicates terminal enumeration failed and falls back to any counts already
 * present on the machine entry (defaulting to 0).
 */
export function enrichMachinesWithTerminalCounts(
  machines: readonly HerdrCoreMachine[],
  terminals: readonly HerdrCoreTerminal[] | null,
): HerdrCoreMachine[] {
  if (terminals === null) {
    return machines.map((machine) => ({
      ...machine,
      live_count: clampNonNegativeCount(machine.live_count),
      blocked_count: clampNonNegativeCount(machine.blocked_count),
    }));
  }
  const { liveByMachine, blockedByMachine } =
    countTerminalsByMachine(terminals);
  return machines.map((machine) => {
    const key = normalizeMachineKey(machine.name ?? "");
    return {
      ...machine,
      live_count: liveByMachine.get(key) ?? 0,
      blocked_count: blockedByMachine.get(key) ?? 0,
    };
  });
}
