import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { NativeImage } from "electron";
import type { LocalImagePreview } from "../shared/api.js";

const maxBytes = 10 * 1024 * 1024;
const maxEdge = 640;
const unavailable = { ok: false } as const;

// Admit one file read/decode and retain only the latest waiting hover. The
// pending request holds a path, never a file buffer or a renderer.
export class LocalImageQueue {
  #active?: AbortController;
  #pending?: { start(): void; cancel(): void };

  request(read: (signal: AbortSignal) => Promise<LocalImagePreview>) {
    return new Promise<LocalImagePreview>((resolve) => {
      const start = async () => {
        const controller = new AbortController();
        this.#active = controller;
        try {
          const result = await read(controller.signal);
          resolve(controller.signal.aborted ? unavailable : result);
        } catch {
          resolve(unavailable);
        } finally {
          this.#active = undefined;
          const next = this.#pending;
          this.#pending = undefined;
          next?.start();
        }
      };
      if (!this.#active) {
        void start();
        return;
      }
      this.#pending?.cancel();
      this.#pending = {
        start: () => void start(),
        cancel: () => resolve(unavailable),
      };
    });
  }

  cancel = () => {
    this.#pending?.cancel();
    this.#pending = undefined;
    this.#active?.abort();
  };
}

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

export async function previewLocalImage(
  rawPath: unknown,
  roots: readonly string[],
  decode: (
    data: Buffer,
    type: NonNullable<ReturnType<typeof imageType>>,
    maxEdge: number,
  ) => Promise<NativeImage>,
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
    const image = await decode(bytes, type, maxEdge);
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
