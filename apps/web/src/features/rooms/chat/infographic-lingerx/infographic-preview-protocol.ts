export const infographicPreviewRuntimePath =
  "/infographic-preview-runtime.html";
export const infographicPreviewLoadTimeoutMs = 15_000;
export const infographicPreviewRenderTimeoutMs = 5_000;
export const infographicPreviewMaxSourceLength = 65_536;
export const infographicPreviewMaxSvgLength = 4_000_000;
export const infographicDefaultRenderWidth = 760;

export type InfographicSurfaceTheme = "light" | "dark" | "black";

export interface InfographicPreviewRequest {
  kind: "linger.infographic.render";
  requestId: string;
  source: string;
  theme: InfographicSurfaceTheme;
  width: number;
}

export type InfographicPreviewResponse =
  | { kind: "linger.infographic.ready" }
  | {
      kind: "linger.infographic.result";
      requestId: string;
      svg: string;
    }
  | {
      error: string;
      kind: "linger.infographic.error";
      requestId: string;
    };
