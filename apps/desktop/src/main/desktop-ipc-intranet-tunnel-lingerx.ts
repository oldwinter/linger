// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
import { networkInterfaces } from "node:os";

import {
  checkTunnelList,
  type TunnelResult,
} from "@linger/service-kit/intranet-tunnel";
import { z } from "zod";

import { IPC } from "../shared/api.js";

const settingsSchema = z
  .object({
    enabled: z.boolean(),
    allowlist: z.array(z.string().max(259)).max(32),
  })
  .strict();

interface LocalControl {
  owns: () => Promise<boolean>;
  serverUrl: () => string | undefined;
  token: () => string | undefined;
}

function validate(input: unknown, checkLocal = false): TunnelResult {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const entries = parsed.data.allowlist;
  const issue = checkTunnelList(entries);
  if (issue) return { ok: false, reason: issue };
  if (checkLocal) {
    const local = new Set(
      Object.values(networkInterfaces()).flatMap(
        (group) => group?.map((entry) => entry.address) ?? [],
      ),
    );
    if (entries.some((entry) => local.has(entry.split(":")[0] ?? "")))
      return { ok: false, reason: "privateOnly" };
  }
  return {
    ok: true,
    settings: {
      enabled: parsed.data.enabled,
      allowlist: entries.map((entry) => entry.toLowerCase()),
    },
  };
}

// The owned installation stores the sole durable copy. A GET always reads it
// back from TeamHub, so a stale Desktop cache cannot re-enable the tunnel.
async function control(
  host: LocalControl,
  method: "GET" | "PUT",
  input?: unknown,
): Promise<TunnelResult> {
  const unavailable = { ok: false, reason: "unavailable" } as const;
  try {
    const raw = host.serverUrl();
    if (!raw || !(await host.owns()) || raw !== host.serverUrl())
      return { ok: false, reason: "hostOnly" };
    const url = new URL(raw);
    if (
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return { ok: false, reason: "hostOnly" };
    let body: string | undefined;
    if (method === "PUT") {
      const checked = validate(input, true);
      if (!checked.ok) return checked;
      body = JSON.stringify(checked.settings);
    }
    const token = host.token();
    if (!token) return unavailable;
    const response = await fetch(new URL("/v0/local/intranet-tunnel", url), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body ? { body } : {}),
    });
    if (raw !== host.serverUrl()) return unavailable;
    if (response.status === 400) {
      const parsed = z
        .object({
          error: z.object({ code: z.string(), reason: z.string().optional() }),
        })
        .safeParse(await response.json());
      if (!parsed.success) return unavailable;
      const { code, reason } = parsed.data.error;
      switch (reason ?? code) {
        case "BLOCKED_TUNNEL_PORT":
        case "BLOCKED_PORT":
        case "blockedPort":
          return { ok: false, reason: "blockedPort" };
        case "INVALID_TUNNEL_TARGET":
        case "privateOnly":
          return { ok: false, reason: "privateOnly" };
        default:
          return { ok: false, reason: "invalid" };
      }
    }
    if (!response.ok) return unavailable;
    return validate(await response.json());
  } catch {
    return unavailable;
  }
}

export function registerIntranetTunnelIpc(
  handle: (channel: string, handler: (...args: unknown[]) => unknown) => void,
  host: LocalControl,
): void {
  handle(IPC.intranetTunnelGet, () => control(host, "GET"));
  handle(IPC.intranetTunnelSet, (input) => control(host, "PUT", input));
}
