import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewLocalImage } from "./local-image-preview-lingerx.js";

const decode = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ nativeImage: { createFromBuffer: decode } }));
let root: string;
let grant: string;
const png = Buffer.from("89504e470d0a1a0a", "hex");
const unavailable = { ok: false };
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "glance-")));
  grant = path.join(root, "allowed");
  await mkdir(grant);
  decode.mockReset();
});
afterEach(async () => rm(root, { recursive: true, force: true }));

describe("local image previews", () => {
  it("does not decode siblings, escapes, non-files, disguised SVG, or growing oversized files", async () => {
    const file = path.join(grant, "sample.png");
    const sibling = path.join(root, "allowed-other");
    await mkdir(sibling);
    const secret = path.join(sibling, "private.png");
    await writeFile(secret, png);
    const alias = path.join(grant, "link");
    await symlink(sibling, alias, "junction");
    await writeFile(file, "<svg onload='alert(1)'/>");
    const directory = path.join(grant, "folder.png");
    await mkdir(directory);
    for (const name of [
      null,
      42,
      secret,
      file,
      directory,
      "relative.png",
      "file:///demo.png",
      path.join(alias, "private.png"),
      path.join(grant, "no.png"),
      grant + "/../allowed/sample.png",
    ]) {
      expect(await previewLocalImage(name, [grant])).toEqual(unavailable);
    }
    await writeFile(file, png);
    await truncate(file, 10 * 1024 * 1024 + 1);
    expect(await previewLocalImage(file, [grant])).toEqual(unavailable);
    expect(decode).not.toHaveBeenCalled();
  });

  it("returns only the re-encoded thumbnail and fails closed on decoder errors", async () => {
    const file = path.join(grant, "photo.jpg");
    await writeFile(file, Buffer.from("ffd8ffdb", "hex"));
    const dataUrl = "data:image/png;base64,AQ==";
    const resize = vi.fn(() => ({
      isEmpty: () => false,
      toDataURL: () => dataUrl,
    }));
    decode.mockReturnValueOnce({
      isEmpty: () => false,
      getSize: () => ({ width: 1600, height: 800 }),
      resize,
    });
    expect(await previewLocalImage(file, [grant])).toEqual({
      ok: true,
      dataUrl,
    });
    expect(resize).toHaveBeenCalledWith({ width: 640 });
    decode.mockImplementation(() => {
      throw new Error(file);
    });
    expect(await previewLocalImage(file, [grant])).toEqual(unavailable);
    expect(await previewLocalImage(file, [])).toEqual(unavailable);
  });
});
