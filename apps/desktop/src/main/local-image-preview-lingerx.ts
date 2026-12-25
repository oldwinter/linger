import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { nativeImage, WebContentsView } from "electron";
import type { LocalImagePreview } from "../shared/api.js";

const maxBytes = 10 * 1024 * 1024;
const maxEdge = 640;
const unavailable = { ok: false } as const;

function imageType(data: Buffer) {
  if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png";
  if (data.subarray(0, 3).toString("hex") === "ffd8ff") return "jpeg";
  const header = data.toString("latin1", 0, 12);
  if (/^GIF8[79]a/.test(header)) return "gif";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP") return "webp";
  return null;
}

// Grant paths are canonical at approval time. Do not follow a grant directory
// replaced with a link, or accept another drive, a sibling prefix or the root.
function contains(root: string, file: string) {
  const relative = path.relative(root, file);
  return (
    path.isAbsolute(root) &&
    root !== path.parse(root).root &&
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function readImage(rawPath: string, roots: readonly string[]) {
  const file = await realpath(rawPath);
  if (!roots.some((root) => contains(root, file))) return null;
  const info = await stat(file);
  if (!info.isFile() || info.size < 1 || info.size > maxBytes) return null;
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.dev !== info.dev ||
      actual.ino !== info.ino ||
      actual.size !== info.size ||
      (await realpath(file)) !== file
    )
      return null;
    // Bound the read even if another process appends to the open file.
    const data = Buffer.alloc(actual.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    return bytesRead === actual.size ? data.subarray(0, bytesRead) : null;
  } finally {
    await handle.close();
  }
}

// NativeImage's buffer decoder accepts PNG and JPEG only. Decode the first
// GIF/WebP frame in an unprivileged, offscreen Chromium document. Only the
// already checked bytes cross this boundary, never a local path or file URL.
async function decodeFrame(data: Buffer, type: "gif" | "webp") {
  const { webContents } = new WebContentsView({
    webPreferences: {
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      partition: "glance-decoder",
    },
  });
  try {
    await webContents.loadURL(
      "data:text/html," +
        encodeURIComponent(
          '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">',
        ),
    );
    const png: string = await webContents.executeJavaScript(`(async () => {
      const image = await createImageBitmap(new Blob([Uint8Array.fromBase64("${data.toString("base64")}")],{type:"image/${type}"}));
      const canvas = document.createElement("canvas");
      const ratio = Math.min(1, ${maxEdge} / Math.max(image.width, image.height));
      canvas.width = Math.max(1, Math.round(image.width * ratio));
      canvas.height = Math.max(1, Math.round(image.height * ratio));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL();
    })()`);
    return nativeImage.createFromDataURL(png);
  } finally {
    if (!webContents.isDestroyed()) webContents.close();
  }
}

export async function previewLocalImage(
  rawPath: unknown,
  roots: readonly string[],
): Promise<LocalImagePreview> {
  if (
    typeof rawPath !== "string" ||
    rawPath.length > 4096 ||
    !roots.length ||
    !path.isAbsolute(rawPath) ||
    /^(?:\\\\|\/\/)|\0/.test(rawPath) ||
    rawPath.split(/[\\/]/).includes("..") ||
    !/\.(?:png|jpe?g|gif|webp)$/i.test(rawPath) ||
    (process.platform === "win32" && !/^[a-z]:[\\/][^:]+$/i.test(rawPath))
  )
    return unavailable;
  try {
    const bytes = await readImage(rawPath, roots);
    if (!bytes) return unavailable;
    const type = imageType(bytes);
    if (!type) return unavailable;
    const image =
      type === "gif" || type === "webp"
        ? await decodeFrame(bytes, type)
        : nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return unavailable;
    const { width, height } = image.getSize();
    const thumb =
      Math.max(width, height) <= maxEdge
        ? image
        : image.resize(
            width > height ? { width: maxEdge } : { height: maxEdge },
          );
    if (!thumb.isEmpty()) return { ok: true, dataUrl: thumb.toDataURL() };
  } catch {
    // All failures are deliberately indistinguishable to the page.
  }
  return unavailable;
}
