// Pure clipboard helpers for copying PNG and non-PNG (JPEG/WebP/etc.) gallery images.

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    if (typeof canvas.toBlob !== "function") {
      reject(new Error("canvas_to_blob_unavailable"));
      return;
    }
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("canvas_to_blob_failed"));
      }
    }, "image/png");
  });
}

function drawSourceToPngBlob(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob> {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return Promise.reject(new Error("invalid_image_dimensions"));
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width);
  canvas.height = Math.round(height);
  const context = canvas.getContext("2d");
  if (!context) {
    return Promise.reject(new Error("canvas_context_unavailable"));
  }
  context.drawImage(source, 0, 0);
  return canvasToPngBlob(canvas);
}

function loadHtmlImage(objectUrl: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image_decode_failed"));
    img.src = objectUrl;
  });
}

/**
 * Ensures any raster image Blob is represented as `image/png` for browser
 * ClipboardItem compatibility (Chromium/WebKit reject non-PNG raster writes).
 * Returns PNG inputs directly and cleanly releases bitmap / object URL handles.
 */
export async function blobToPngBlob(blob: Blob): Promise<Blob> {
  if (blob.type.toLowerCase() === "image/png") {
    return blob;
  }

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    try {
      return await drawSourceToPngBlob(bitmap, bitmap.width, bitmap.height);
    } finally {
      bitmap.close?.();
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadHtmlImage(objectUrl);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return await drawSourceToPngBlob(img, width, height);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Copies an image Blob promise to the system clipboard as `image/png`.
 * Calls `navigator.clipboard.write` synchronously with a Promise-valued
 * `ClipboardItem` before any `await` to preserve Safari/WebKit user activation,
 * falling back to an awaited Blob `ClipboardItem` on engines that reject
 * Promise-valued items.
 */
export async function copyImageBlobToClipboard(
  sourceBlobPromise: Promise<Blob>,
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    sourceBlobPromise.catch(() => undefined);
    throw new Error("clipboard_unavailable");
  }

  const pngBlobPromise = sourceBlobPromise.then((blob) => blobToPngBlob(blob));
  // Attach a no-op rejection handler so early synchronous errors in ClipboardItem
  // never trigger an unhandledRejection before the fallback awaits pngBlobPromise.
  pngBlobPromise.catch(() => undefined);

  try {
    const promiseItem = new ClipboardItem({ "image/png": pngBlobPromise });
    await navigator.clipboard.write([promiseItem]);
    return;
  } catch (promiseWriteError) {
    const pngBlob = await pngBlobPromise;
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": pngBlob }),
      ]);
    } catch {
      throw promiseWriteError;
    }
  }
}
