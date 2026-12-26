export type AnnotationTool = "pin" | "box" | "redact" | "ocr";

export interface PinAnnotation {
  readonly kind: "pin";
  readonly id: string;
  readonly number: number;
  /** Normalized horizontal coordinate in [0, 1]. */
  readonly x: number;
  /** Normalized vertical coordinate in [0, 1]. */
  readonly y: number;
  readonly note: string;
}

export interface BoxAnnotation {
  readonly kind: "box";
  readonly id: string;
  readonly number: number;
  /** Normalized top-left horizontal coordinate in [0, 1]. */
  readonly x: number;
  /** Normalized top-left vertical coordinate in [0, 1]. */
  readonly y: number;
  /** Normalized width in (0, 1]. */
  readonly width: number;
  /** Normalized height in (0, 1]. */
  readonly height: number;
  readonly note: string;
  readonly noteSource?: "ocr";
}

export interface RedactAnnotation {
  readonly kind: "redact";
  readonly id: string;
  /** 1-based display index among redaction masks (separate from numbered pins/boxes). */
  readonly number: number;
  /** Normalized top-left horizontal coordinate in [0, 1]. */
  readonly x: number;
  /** Normalized top-left vertical coordinate in [0, 1]. */
  readonly y: number;
  /** Normalized width in (0, 1]. */
  readonly width: number;
  /** Normalized height in (0, 1]. */
  readonly height: number;
  readonly note: string;
}

export type MediaAnnotationItem =
  | PinAnnotation
  | BoxAnnotation
  | RedactAnnotation;

export interface CapturedFrameData {
  readonly dataUrl: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly timestampSec: number;
}

export interface VideoAnnotatedFrame {
  readonly id: string;
  readonly timestampSec: number;
  readonly dataUrl: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly annotations: readonly MediaAnnotationItem[];
}

export interface ImageAnnotationRequest {
  readonly kind: "image";
  readonly filename: string;
  readonly src: string;
  /** Set when annotating a pending image already staged in the composer. */
  readonly replaceAttachmentClientId?: string;
}

export interface VideoAnnotationRequest {
  readonly kind: "video";
  readonly filename: string;
  readonly videoUrl: string;
  readonly initialTimestampSec: number;
  readonly durationSec: number;
  readonly initialFrame?: CapturedFrameData;
  readonly initialError?: "cors_restricted" | "capture_failed";
}

export type MediaAnnotationRequest =
  | ImageAnnotationRequest
  | VideoAnnotationRequest;

export interface AnnotationSubmitPayload {
  readonly files: File[];
  readonly replaceAttachmentClientId?: string;
  readonly text: string;
}

export type AnnotationSubmitResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error:
        | "attachment_limit"
        | "composer_unavailable"
        | "stale_session";
    };

export type FrameCaptureResult =
  | {
      readonly ok: true;
      readonly frame: CapturedFrameData;
    }
  | {
      readonly ok: false;
      readonly reason: "cors_restricted" | "capture_failed" | "not_ready";
    };

export interface MediaAnnotationComposerBridge {
  addFiles: (files: File[]) => boolean;
  canAcceptFiles: () => boolean;
  replaceAttachment: (clientId: string, file: File) => boolean;
  restoreDraft: (draft: { body: string }) => void;
}
