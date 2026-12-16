import type { DaemonControlRequester } from "../local-vaults.js";
import { callHerdrCoreRpc, type HerdrCoreDialTarget } from "./protocol.js";
import { terminalStatusWord, type HerdrCoreTerminal } from "./types.js";

export async function readTerminalScreen(
  target: HerdrCoreDialTarget,
  address: string,
  lines: number,
  created: number,
  requestDaemon?: DaemonControlRequester,
) {
  const screen = await callHerdrCoreRpc<Record<string, unknown>>(
    target,
    "terminal.read",
    {
      terminal: address,
      lines,
    },
  );
  if (
    !requestDaemon ||
    address.includes("/") ||
    !Number.isSafeInteger(created) ||
    created <= 0
  )
    return screen;

  // The daemon resolves the terminal independently. An offline or older
  // daemon must never turn a readable screen into an error.
  const identity = new URLSearchParams({
    address,
    created_ms: String(created),
  });
  const response = await requestDaemon(
    "GET",
    `/herdr-core/conversation?${identity}`,
  ).catch(() => null);
  if (response?.status !== 200) return screen;
  const envelope = response.body as { ok?: boolean; data?: unknown } | null;
  return envelope?.ok && envelope.data
    ? { ...screen, conversation: envelope.data }
    : screen;
}

export function matchesBlockedPrompt(
  current: HerdrCoreTerminal,
  expected: unknown,
) {
  if (!expected || typeof expected !== "object") return false;
  const guard = expected as Record<string, unknown>;
  return (
    current.state === "live" &&
    terminalStatusWord(current) === "blocked" &&
    current.created_ms === guard.created_ms &&
    typeof current.turn === "number" &&
    current.turn === guard.turn &&
    typeof current.status_ms === "number" &&
    current.status_ms === guard.status_ms
  );
}

// The caller holds a fresh terminal.get result. Check both the legacy turn
// and the exact prompt against that same snapshot before terminal.send.
export function terminalSendConflict(
  current: HerdrCoreTerminal,
  expectedStatus: "blocked" | "done" | "error",
  turn: unknown,
  blocked: unknown,
): string | undefined {
  const actual = terminalStatusWord(current);
  if (actual !== expectedStatus)
    return `Terminal status is "${actual ?? "none"}", expected "${expectedStatus}".`;
  if (expectedStatus === "blocked") {
    if (
      typeof turn === "number" &&
      Number.isInteger(turn) &&
      current.turn !== turn
    )
      return `Terminal turn is ${String(current.turn ?? "unknown")}, expected ${turn}.`;
    if (blocked !== undefined && !matchesBlockedPrompt(current, blocked))
      return "The blocked prompt changed.";
  }
}
