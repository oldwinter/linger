import { useId } from "react";

import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";

import { computerSetupMessages } from "./computer-setup.messages";

export type ComputerPlatform = "darwin" | "linux" | "win32";

export function browserComputerPlatform(): ComputerPlatform {
  const platform = navigator.platform || navigator.userAgent;
  if (/windows|^win(?:32|64)/i.test(platform)) return "win32";
  if (/linux|x11/i.test(platform)) return "linux";
  return "darwin";
}

/**
 * The environment name a Web origin's Computer installs under, as the
 * installers derive it: the host's first label without "-linger",
 * "local" for loopback, or the dashed address for an IP, plus any non-default
 * port.
 */
export function computerEnvironmentName(origin: string): string {
  const url = new URL(origin);
  const host = url.hostname.toLowerCase();
  let name: string;
  if (
    ["localhost", "127.0.0.1", "[::1]"].includes(host) ||
    host.endsWith(".localhost")
  )
    name = "local";
  else if (host.startsWith("["))
    name = `ip-${host.slice(1, -1).replace(/[:.]/gu, "-")}`;
  else if (/^[0-9.]+$/u.test(host)) name = `ip-${host.replaceAll(".", "-")}`;
  else {
    name = host.split(".")[0]!;
    if (name !== "linger") name = name.replace(/-linger$/u, "");
  }
  return url.port ? `${name}-${url.port}` : name;
}

/**
 * Each environment's Computer has its own command, so Computers of several
 * environments can share one machine.
 */
export function computerCommand(
  origin: string = window.location.origin,
): string {
  return `linger-computer-${computerEnvironmentName(origin)}`;
}

export function computerInstallCommand(platform: ComputerPlatform): string {
  const origin = window.location.origin;
  return platform === "win32"
    ? `irm '${origin}/install/linger-computer.ps1' | iex`
    : `curl -fsSL "${origin}/install/linger-computer.sh" | bash`;
}

export function ComputerPlatformSelector({
  value,
  onChange,
}: {
  value: ComputerPlatform | "";
  onChange: (platform: ComputerPlatform) => void;
}) {
  const t = useT();
  const selectId = useId();
  const label = t(computerSetupMessages.operatingSystem);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <label htmlFor={selectId}>{label}</label>
      <Select
        aria-label={label}
        className="min-h-0 h-8 min-w-36 rounded-md border border-input px-2.5 py-0 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
        id={selectId}
        onValueChange={(next) => onChange(next as ComputerPlatform)}
        placeholder={t(computerSetupMessages.chooseOperatingSystem)}
        value={value}
        variant="field"
      >
        <SelectItem value="darwin">macOS</SelectItem>
        <SelectItem value="win32">Windows</SelectItem>
        <SelectItem value="linux">Linux</SelectItem>
      </Select>
    </div>
  );
}
