// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.
export interface IntranetTunnelSettings {
  readonly enabled: boolean;
  readonly allowlist: readonly string[];
}

export type TunnelProblem =
  | "invalid"
  | "privateOnly"
  | "unsafePort"
  | "blockedPort"
  | "duplicate"
  | "full";
export type TunnelResult =
  | { readonly ok: true; readonly settings: IntranetTunnelSettings }
  | {
      readonly ok: false;
      readonly reason: TunnelProblem | "unavailable" | "hostOnly";
    };

export interface IntranetTunnelBridge {
  get(): Promise<TunnelResult>;
  set(settings: IntranetTunnelSettings): Promise<TunnelResult>;
}

const blockedPorts = new Set([
  22, 23, 135, 139, 445, 3306, 3389, 5432, 6379, 2375, 2376, 27017,
]);
const metadata = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.aws.internal",
]);

// Desktop and Web share early validation. TeamHub independently checks every
// literal, DNS result and local interface at connection time.
export function checkTunnelAddress(raw: string): TunnelProblem | undefined {
  const parts = /^([a-zA-Z0-9.-]{1,253}):([1-9][0-9]{0,4})$/u.exec(raw);
  if (!parts?.[1] || !parts[2] || parts[0] !== raw || Number(parts[2]) > 65535)
    return "invalid";
  const host = parts[1].toLowerCase();
  if (blockedPorts.has(Number(parts[2]))) return "unsafePort";
  if (host === "localhost" || host.endsWith(".localhost") || metadata.has(host))
    return "privateOnly";
  const labels = host.split(".");
  if (
    labels.some(
      (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
    )
  )
    return "invalid";
  if (labels.every((label) => /^(?:[0-9]+|0x[a-f0-9]+)$/u.test(label))) {
    if (
      labels.length !== 4 ||
      labels.some(
        (label) =>
          String(Number(label)) !== label ||
          !/^[0-9]{1,3}$/u.test(label) ||
          Number(label) > 255,
      )
    )
      return "invalid";
    const a = Number(labels[0]),
      b = Number(labels[1]);
    if (
      a !== 10 &&
      !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168)
    )
      return "privateOnly";
  }
  return undefined;
}

export function checkTunnelList(
  entries: readonly string[],
): TunnelProblem | undefined {
  if (entries.length > 32) return "full";
  const seen = new Set<string>();
  for (const entry of entries) {
    const problem = checkTunnelAddress(entry);
    if (problem) return problem;
    if (seen.has(entry.toLowerCase())) return "duplicate";
    seen.add(entry.toLowerCase());
  }
  return undefined;
}
