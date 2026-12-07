export type PinnedCardSizePreset = "compact" | "medium" | "wide";

export const MAX_PINNED_CARD_WINDOWS = 3;
export const MAX_PINNED_CARD_HTML_BYTES = 128 * 1024;
export const MAX_PINNED_CARD_TITLE_CHARS = 120;
export const MIN_PINNED_CARD_OPACITY = 0.5;
export const MAX_PINNED_CARD_OPACITY = 1.0;

export const PINNED_CARD_DIMENSIONS: Readonly<
  Record<
    PinnedCardSizePreset,
    { readonly width: number; readonly height: number }
  >
> = {
  compact: { width: 320, height: 240 },
  medium: { width: 420, height: 320 },
  wide: { width: 560, height: 360 },
};

export interface DesktopPinnedCardOpenRequest {
  readonly widgetId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
  readonly title: string;
  readonly htmlFragment: string;
  readonly sizePreset?: PinnedCardSizePreset;
  readonly opacity?: number;
  readonly alwaysOnTop?: boolean;
  readonly replaceWidgetId?: string;
}

export interface DesktopPinnedCardUpdatePatch {
  readonly title?: string;
  readonly htmlFragment?: string;
  readonly sizePreset?: PinnedCardSizePreset;
  readonly opacity?: number;
  readonly alwaysOnTop?: boolean;
}

export interface DesktopPinnedCardWindowView {
  readonly widgetId: string;
  readonly sourceRoomId: string;
  readonly sourceMessageId: string;
  readonly title: string;
  readonly sizePreset: PinnedCardSizePreset;
  readonly opacity: number;
  readonly alwaysOnTop: boolean;
}

export interface DesktopPinnedCardState {
  readonly maxWindows: number;
  readonly items: readonly DesktopPinnedCardWindowView[];
}

export type DesktopPinnedCardOpenResult =
  | {
      readonly ok: true;
      readonly card: DesktopPinnedCardWindowView;
      readonly activeCount: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "PINNED_CARD_LIMIT_REACHED"
        | "INVALID_PINNED_CARD"
        | "PAYLOAD_TOO_LARGE"
        | "REPLACE_TARGET_NOT_FOUND"
        | "UNAVAILABLE";
      readonly message: string;
      readonly maxWindows: number;
      readonly activeIds: readonly string[];
    };

export interface DesktopPinnedCardsApi {
  list(): Promise<DesktopPinnedCardState>;
  open(
    request: DesktopPinnedCardOpenRequest,
  ): Promise<DesktopPinnedCardOpenResult>;
  update(
    widgetId: string,
    patch: DesktopPinnedCardUpdatePatch,
  ): Promise<DesktopPinnedCardWindowView | null>;
  close(widgetId: string): Promise<boolean>;
  closeAll(): Promise<number>;
  onChange(callback: (state: DesktopPinnedCardState) => void): () => void;
}
