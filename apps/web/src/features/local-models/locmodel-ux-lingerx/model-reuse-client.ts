export interface VisionReceipt {
  readonly code: "vision_memory" | "vision_projector";
  readonly released: boolean;
  readonly token: string;
  readonly model: string;
}

export interface ReuseView {
  readonly directories: readonly {
    id: string;
    name: string;
    unavailable?: boolean;
  }[];
  readonly models: readonly {
    id: string;
    name: string;
    source: string;
    format: string;
    bytes: number;
  }[];
  readonly duplicates: number;
  readonly pending?: readonly VisionReceipt[];
}

export type ReuseCommand =
  | { action: "list" | "pending" | "add" }
  | { action: "remove"; id: string }
  | { action: "confirm" | "cancel"; token: string };

export type ReuseApi = (
  request: ReuseCommand,
) => Promise<{ ok: true; data: ReuseView } | { ok: false; code: string }>;

export function desktopReuseApi(): ReuseApi | undefined {
  if (typeof window === "undefined") return;
  return (
    window as { lingerDesktop?: { localModelsUx?: { reuseModels?: ReuseApi } } }
  ).lingerDesktop?.localModelsUx?.reuseModels;
}
