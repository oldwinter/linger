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

export async function matchesBlockedPrompt(
  target: HerdrCoreDialTarget,
  address: string,
  expected: unknown,
) {
  if (!expected || typeof expected !== "object") return false;
  const guard = expected as Record<string, unknown>;
  const current = await callHerdrCoreRpc<HerdrCoreTerminal>(
    target,
    "terminal.get",
    { terminal: address },
  );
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
