import gifEncoderWorkerUrl from "./gif-encoder.worker.ts?worker&url";
import type {
  GifWorkerEncodeRequest,
  GifWorkerResponse,
} from "./gif-encoder.worker";

export interface GifWorkerLike {
  onerror: ((event: ErrorEvent) => void) | null;
  onmessage: ((event: MessageEvent<GifWorkerResponse>) => void) | null;
  postMessage: (
    message: GifWorkerEncodeRequest,
    transfer: Transferable[],
  ) => void;
  terminate: () => void;
}

export interface RunGifWorkerOptions {
  readonly createWorker?: () => GifWorkerLike;
  readonly delaysMs: readonly number[];
  readonly frameBuffers: readonly ArrayBuffer[];
  readonly height: number;
  readonly loopCount?: number;
  readonly onProgress?: (percent: number) => void;
  readonly signal?: AbortSignal;
  readonly width: number;
}

/**
 * Runs adaptive-palette GIF89a quantization and LZW compression off the main
 * thread via Vite `?worker&url`, transferring RGBA frame ArrayBuffers with zero
 * copy and strictly terminating the worker on completion, error, or abort.
 */
export async function encodeGifInWorker(
  options: RunGifWorkerOptions,
): Promise<Uint8Array> {
  const {
    createWorker,
    delaysMs,
    frameBuffers,
    height,
    loopCount = 0,
    onProgress,
    signal,
    width,
  } = options;

  if (signal?.aborted) {
    throw new DOMException("Export canceled", "AbortError");
  }

  const worker: GifWorkerLike = createWorker
    ? createWorker()
    : new Worker(gifEncoderWorkerUrl, { type: "module" });

  return await new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener("abort", handleAbort);
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // Ignore termination failures on already-closed workers.
      }
    };

    const finishResolve = (bytes: Uint8Array) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(bytes);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const handleAbort = () => {
      finishReject(new DOMException("Export canceled", "AbortError"));
    };

    signal?.addEventListener("abort", handleAbort, { once: true });

    worker.onmessage = (event: MessageEvent<GifWorkerResponse>) => {
      const data = event.data;
      if (!data) return;
      if (data.type === "progress") {
        onProgress?.(data.percent);
      } else if (data.type === "done") {
        finishResolve(new Uint8Array(data.gifBuffer));
      } else if (data.type === "error") {
        finishReject(new Error(data.message || "GIF worker encoding failed."));
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      finishReject(
        new Error(event.message || "GIF encoder Web Worker crashed."),
      );
    };

    const payload: GifWorkerEncodeRequest = {
      delaysMs,
      frameBuffers,
      height,
      loopCount,
      width,
    };

    try {
      worker.postMessage(payload, [...frameBuffers]);
    } catch (error) {
      finishReject(error);
    }
  });
}
