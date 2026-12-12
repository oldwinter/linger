// Pure helper that summarizes live herdr-core terminals for Pocket Handoff and
// the Desktop Dynamic Island HUD, prioritizing blocked agents before working
// agents and extracting cross-machine host metadata from terminal addresses.
import {
  terminalStatusWord,
  type HerdrCoreActivitySummary,
  type HerdrCoreActivityTerminal,
  type HerdrCoreTerminal,
} from "./types.js";

function machineNameFromAddress(address: string): string {
  const slash = address.indexOf("/");
  return slash === -1 ? "local" : address.slice(0, slash);
}

export function summarizeHerdrTerminals(
  terminals: readonly HerdrCoreTerminal[],
): HerdrCoreActivitySummary {
  let workingCount = 0;
  let blockedCount = 0;
  let primaryLabel: string | undefined;
  const blockedEntries: HerdrCoreActivityTerminal[] = [];
  const workingEntries: HerdrCoreActivityTerminal[] = [];

  for (const term of terminals) {
    if (term.state !== "live") continue;
    const word = terminalStatusWord(term);
    if (word !== "blocked" && word !== "working") continue;
    const label =
      term.status?.app?.trim() ||
      term.name?.trim() ||
      term.template?.trim() ||
      undefined;
    const machineName = machineNameFromAddress(term.address);
    const isRemote = machineName !== "local";
    const detail =
      term.status?.detail?.trim() ||
      term.status?.msg?.trim() ||
      term.status?.title?.trim() ||
      term.title?.trim() ||
      undefined;
    const rawProgress = term.status?.progress;
    const progress =
      typeof rawProgress === "number" && Number.isFinite(rawProgress)
        ? Math.max(0, Math.min(100, Math.round(rawProgress)))
        : undefined;
    const entry: HerdrCoreActivityTerminal = {
      address: term.address,
      label: label ?? "Agent",
      status: word,
      ...(detail ? { detail } : {}),
      ...(isRemote ? { machine: machineName } : {}),
      isRemote,
      ...(progress !== undefined ? { progress } : {}),
    };
    if (word === "blocked") {
      blockedCount += 1;
      primaryLabel ??= label;
      blockedEntries.push(entry);
    } else {
      workingCount += 1;
      primaryLabel ??= label;
      workingEntries.push(entry);
    }
  }

  const summarized = [...blockedEntries, ...workingEntries].slice(0, 8);
  return {
    available: true,
    workingCount,
    blockedCount,
    ...(primaryLabel ? { primaryLabel } : {}),
    ...(summarized.length > 0 ? { terminals: summarized } : {}),
  };
}
