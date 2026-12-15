import { useEffect, useState } from "react";

export interface OptionalVoicePackStatus {
  readonly id: "voice";
  readonly state:
    | "not-installed"
    | "downloading"
    | "verifying"
    | "extracting"
    | "installed"
    | "bundled"
    | "error"
    | "unsupported-platform";
  readonly supported: boolean;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
  readonly error?: string;
}

export interface OptionalVoicePackPlan {
  readonly id: "voice";
  readonly archiveFilename?: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly downloadUrl?: string;
}

export interface DesktopOptionalPacksBridge {
  readonly getSnapshot?: () => Promise<{
    readonly profile: "slim" | "offline-full";
    readonly packs: readonly {
      readonly id: string;
      readonly state: OptionalVoicePackStatus["state"];
      readonly supported: boolean;
      readonly downloadedBytes?: number;
      readonly totalBytes?: number;
      readonly error?: string;
    }[];
  } | null>;
  readonly previewInstall?: (
    packId: "voice",
  ) => Promise<OptionalVoicePackPlan | null>;
  readonly install?: (
    packId: "voice",
    confirmed: boolean,
  ) => Promise<OptionalVoicePackStatus>;
  readonly cancel?: (packId: "voice") => Promise<boolean>;
}

export function getDesktopOptionalPacksBridge():
  | DesktopOptionalPacksBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as {
      lingerDesktop?: { optionalPacks?: DesktopOptionalPacksBridge };
    }
  ).lingerDesktop?.optionalPacks;
}

export interface VoicePackAvailability {
  readonly bridgeAvailable: boolean;
  readonly installableOnSlim: boolean;
  readonly pack: OptionalVoicePackStatus | null;
}

/**
 * Probes the Desktop optional-packs bridge only when running in Desktop and
 * voice media is not yet ready, so Slim builds can surface the empty-composer
 * waveform trigger with one-click local Voice Pack installation.
 */
export function useVoicePackAvailability(
  enabled: boolean,
): VoicePackAvailability {
  const bridge = getDesktopOptionalPacksBridge();
  const [pack, setPack] = useState<OptionalVoicePackStatus | null>(null);

  useEffect(() => {
    if (!enabled || !bridge?.getSnapshot) {
      setPack(null);
      return;
    }
    let active = true;
    void bridge
      .getSnapshot()
      .then((snapshot) => {
        if (!active || !snapshot) return;
        const found = snapshot.packs.find((item) => item.id === "voice");
        if (!found) {
          setPack(null);
          return;
        }
        setPack({
          id: "voice",
          state: found.state,
          supported: found.supported,
          downloadedBytes: found.downloadedBytes,
          totalBytes: found.totalBytes,
          error: found.error,
        });
      })
      .catch(() => {
        if (active) setPack(null);
      });
    return () => {
      active = false;
    };
  }, [bridge, enabled]);

  const installableOnSlim = Boolean(
    pack &&
    pack.supported &&
    pack.state !== "installed" &&
    pack.state !== "bundled" &&
    pack.state !== "unsupported-platform",
  );

  return {
    bridgeAvailable: Boolean(bridge?.getSnapshot),
    installableOnSlim,
    pack,
  };
}
