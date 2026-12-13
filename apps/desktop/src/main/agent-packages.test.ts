import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentPackages,
  MAX_DESKTOP_AGENT_PACKAGE_BYTES,
} from "./agent-packages.js";

describe("AgentPackages", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-agent-pkg-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("saves a .linger-agent.zip via Save As and allows revealing only saved paths", async () => {
    const downloadsDir = await makeTempDir();
    const chosenFile = path.join(
      downloadsDir,
      "release-agent.linger-agent.zip",
    );
    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: chosenFile,
    }));
    const showItemInFolder = vi.fn();

    const host = new AgentPackages({
      downloadsDir,
      showSaveDialog,
      showItemInFolder,
    });

    const bytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3, 4]);
    const saved = await host.savePackage({
      filename: "../evil/release-agent.linger-agent.zip",
      bytes,
    });

    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error("expected ok");
    expect(saved.filename).toBe("release-agent.linger-agent.zip");
    expect(saved.sizeBytes).toBe(bytes.byteLength);
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: path.join(downloadsDir, "release-agent.linger-agent.zip"),
      }),
    );

    const written = await fs.readFile(saved.path);
    expect(new Uint8Array(written)).toEqual(bytes);

    // Reveal the saved file succeeds
    const revealed = await host.revealSavedPackage(saved.path);
    expect(revealed).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledWith(saved.path);

    // Arbitrary unsaved paths are rejected
    const forbidden = await host.revealSavedPackage("/etc/hosts");
    expect(forbidden).toEqual({ ok: false, code: "NOT_ALLOWED" });
    expect(showItemInFolder).toHaveBeenCalledTimes(1);

    // Deleted saved file returns NOT_FOUND
    await fs.rm(saved.path);
    const missing = await host.revealSavedPackage(saved.path);
    expect(missing).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("preserves .linger-backup.enc filter and returns CANCELLED when dialog is dismissed", async () => {
    const downloadsDir = await makeTempDir();
    const showSaveDialog = vi.fn(async () => ({
      canceled: true,
      filePath: "",
    }));
    const host = new AgentPackages({
      downloadsDir,
      showSaveDialog,
      showItemInFolder: vi.fn(),
    });

    const result = await host.savePackage({
      filename: "full-backup.linger-backup.enc",
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(result).toEqual({ ok: false, code: "CANCELLED" });
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: path.join(downloadsDir, "full-backup.linger-backup.enc"),
        filters: [{ name: "LingerX Encrypted Backup", extensions: ["enc"] }],
      }),
    );
  });

  it("rejects empty or oversized payloads before opening the native Save dialog", async () => {
    const downloadsDir = await makeTempDir();
    const showSaveDialog = vi.fn();
    const host = new AgentPackages({
      downloadsDir,
      showSaveDialog,
      showItemInFolder: vi.fn(),
    });

    expect(
      await host.savePackage({
        filename: "empty.linger-agent.zip",
        bytes: new Uint8Array(0),
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" });

    expect(
      await host.savePackage({
        filename: "huge.linger-agent.zip",
        bytes: new Uint8Array(MAX_DESKTOP_AGENT_PACKAGE_BYTES + 1),
      }),
    ).toEqual({ ok: false, code: "FILE_TOO_LARGE" });

    expect(showSaveDialog).not.toHaveBeenCalled();
  });
});
