import { encodeGif89a, MAX_GIF_DIMENSION, MAX_GIF_FRAMES } from "./gif-encoder";

export interface GifWorkerEncodeRequest {
  readonly delaysMs: readonly number[];
  readonly frameBuffers: readonly ArrayBuffer[];
  readonly height: number;
  readonly loopCount?: number;
  readonly width: number;
}

export type GifWorkerResponse =
  | { readonly percent: number; readonly type: "progress" }
  | { readonly gifBuffer: ArrayBuffer; readonly type: "done" }
  | { readonly message: string; readonly type: "error" };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<GifWorkerEncodeRequest>) => void) | null;
  postMessage: (message: GifWorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (event: MessageEvent<GifWorkerEncodeRequest>) => {
  try {
    const payload = event.data;
    if (
      !payload ||
      !Number.isInteger(payload.width) ||
      !Number.isInteger(payload.height) ||
      payload.width <= 0 ||
      payload.height <= 0 ||
      payload.width > MAX_GIF_DIMENSION ||
      payload.height > MAX_GIF_DIMENSION
    ) {
      throw new Error("Invalid GIF worker dimensions.");
    }
    if (
      !Array.isArray(payload.frameBuffers) ||
      payload.frameBuffers.length === 0 ||
      payload.frameBuffers.length > MAX_GIF_FRAMES ||
      payload.frameBuffers.length !== payload.delaysMs.length
    ) {
      throw new Error("Invalid GIF worker frame payload.");
    }

    const expectedBytes = payload.width * payload.height * 4;
    const frames = payload.frameBuffers.map((buffer, index) => {
      if (buffer.byteLength < expectedBytes) {
        throw new Error("GIF worker frame buffer size mismatch.");
      }
      return {
        delayMs: payload.delaysMs[index] ?? 80,
        rgba: new Uint8ClampedArray(buffer),
      };
    });

    let lastReported = -1;
    const gifBytes = encodeGif89a({
      frames,
      height: payload.height,
      loopCount: payload.loopCount ?? 0,
      onProgress: (fraction) => {
        const percent = Math.max(0, Math.min(99, Math.round(fraction * 100)));
        if (percent !== lastReported) {
          lastReported = percent;
          workerScope.postMessage({ percent, type: "progress" });
        }
      },
      width: payload.width,
    });

    const outBuffer = new Uint8Array(gifBytes).buffer;
    workerScope.postMessage({ gifBuffer: outBuffer, type: "done" }, [
      outBuffer,
    ]);
  } catch (error) {
    workerScope.postMessage({
      message:
        error instanceof Error ? error.message : "GIF worker encoding failed.",
      type: "error",
    });
  }
};
