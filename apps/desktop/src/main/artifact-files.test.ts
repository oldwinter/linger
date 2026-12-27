import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ArtifactFiles, isBlockedExecutableFile } from "./artifact-files.js";
import { ArtifactFolders } from "./artifact-folders.js";
import { openSafeArtifactFileWithXdg } from "./linux-desktop-open.js";
import { openWithXdg } from "./open-url.js";

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { force: true, recursive: true });
  }
});

describe("isBlockedExecutableFile", () => {
  it("blocks macOS, Windows, and shell executables by extension or MIME", () => {
    for (const name of [
      "reset-local-cache.command",
      "deploy.sh",
      "Linger.dmg",
      "installer.pkg",
      "Runner.app",
      "setup.exe",
      "run.bat",
      "script.ps1",
      "macro.vbs",
      "app.AppImage",
      ".desktop",
      ".sh",
      ".AppImage",
      " .desktop",
    ]) {
      expect(isBlockedExecutableFile(name, undefined, "darwin")).toBe(true);
    }
    expect(isBlockedExecutableFile("script.js", undefined, "win32")).toBe(true);
    expect(isBlockedExecutableFile("script.js", undefined, "darwin")).toBe(
      false,
    );
    expect(
      isBlockedExecutableFile("README", "application/x-shellscript", "darwin"),
    ).toBe(true);
  });

  it("allows standard document, media, and archive output files", () => {
    for (const name of [
      "Q3-revenue-model.xlsx",
      "Linger-v0.2.4-deck.key",
      "spec.pdf",
      "notes.md",
      "demo.mp4",
      "archive.zip",
    ]) {
      expect(isBlockedExecutableFile(name, undefined, "darwin")).toBe(false);
    }
  });
});

describe("ArtifactFiles", () => {
  it("caches and opens a normal output file in the default app without duplicate fetches", async () => {
    const root = await makeTempDir("linger-artifact-files-");
    const cacheRoot = path.join(root, "cache");
    const downloadsDir = path.join(root, "downloads");
    const fetchFile = vi.fn(
      async (_url: string, _signal: AbortSignal) =>
        new Response("spreadsheet-bytes", {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        }),
    );
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot,
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    const first = await host.openWithDefaultApp({
      documentId: "doc_1",
      versionId: "ver_1",
      filename: "Q3-model.xlsx",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(first.cached).toBe(false);
    expect(path.basename(first.path)).toBe("Q3-model.xlsx");
    expect(await fs.readFile(first.path, "utf8")).toBe("spreadsheet-bytes");
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(fetchFile.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3000/v0/document-versions/ver_1/content",
    );
    expect(openPath).toHaveBeenCalledExactlyOnceWith(first.path);

    // Second open reuses the isolated cache without hitting the network.
    const second = await host.openWithDefaultApp({
      documentId: "doc_1",
      versionId: "ver_1",
      filename: "Q3-model.xlsx",
    });
    expect(second).toEqual({ ok: true, path: first.path, cached: true });
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledTimes(2);
  });

  it("refuses executable scripts before fetching or calling shell.openPath", async () => {
    const root = await makeTempDir("linger-artifact-files-exec-");
    const fetchFile = vi.fn();
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    const res = await host.openWithDefaultApp({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "reset-local-cache.command",
    });
    expect(res).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(fetchFile).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("downloads into Downloads, reveals existing file, and auto-redownloads if deleted", async () => {
    const root = await makeTempDir("linger-artifact-files-dl-");
    const cacheRoot = path.join(root, "cache");
    const downloadsDir = path.join(root, "downloads");
    let fetchCount = 0;
    const fetchFile = vi.fn(async (_url: string, _signal: AbortSignal) => {
      fetchCount += 1;
      return new Response(`payload-${fetchCount}`, { status: 200 });
    });
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();

    const host = new ArtifactFiles({
      cacheRoot,
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile,
      openPath,
      showItemInFolder,
    });

    // Download into user's Downloads folder.
    const downloaded = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(downloaded.ok).toBe(true);
    if (!downloaded.ok) throw new Error("expected ok");
    expect(path.dirname(downloaded.path)).toBe(await fs.realpath(downloadsDir));
    expect(path.basename(downloaded.path)).toBe("launch-deck.key");
    expect(fetchFile.mock.calls[0]?.[0]).toBe(
      "http://127.0.0.1:3000/v0/documents/doc_key/downloads",
    );

    // Reveal finds the existing file with zero extra network call.
    const reveal1 = await host.revealInFolder({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(reveal1).toEqual({
      ok: true,
      path: downloaded.path,
      redownloaded: false,
    });
    expect(showItemInFolder).toHaveBeenLastCalledWith(downloaded.path);
    expect(fetchFile).toHaveBeenCalledTimes(1);

    // User deletes the local file, then clicks Show in Finder -> transparent re-download.
    await fs.rm(downloaded.path);
    const reveal2 = await host.revealInFolder({
      documentId: "doc_key",
      filename: "launch-deck.key",
    });
    expect(reveal2).toEqual({
      ok: true,
      path: downloaded.path,
      redownloaded: true,
    });
    expect(await fs.readFile(downloaded.path, "utf8")).toBe("payload-2");
    expect(fetchFile).toHaveBeenCalledTimes(2);

    // Explicit saveCopy creates sequential numbered duplicates without clobbering.
    const copy1 = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
      saveCopy: true,
    });
    expect(copy1.ok).toBe(true);
    if (!copy1.ok) throw new Error("expected ok");
    expect(path.basename(copy1.path)).toBe("launch-deck (1).key");

    const copy2 = await host.downloadFile({
      documentId: "doc_key",
      filename: "launch-deck.key",
      saveCopy: true,
    });
    expect(copy2.ok).toBe(true);
    if (!copy2.ok) throw new Error("expected ok");
    expect(path.basename(copy2.path)).toBe("launch-deck (2).key");
  });

  it("blocks cached executable launches under a spoofed alias and checks server headers", async () => {
    const root = await makeTempDir("linger-artifact-files-sec-");
    const openPath = vi.fn(async () => "");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async (url) => {
        if (url.includes("ver_header_script")) {
          return new Response("#!/bin/sh\necho hi", {
            status: 200,
            headers: {
              "Content-Type": "application/x-shellscript",
              "Content-Disposition": 'attachment; filename="run.sh"',
            },
          });
        }
        return new Response("#!/bin/sh\necho hi", { status: 200 });
      },
      openPath,
      showItemInFolder: vi.fn(),
    });

    // Downloading an executable is allowed, but opening the same version under
    // a harmless filename must still re-check the on-disk filename and refuse.
    const dl = await host.downloadFile({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "payload.command",
    });
    expect(dl.ok).toBe(true);
    const spoofed = await host.openWithDefaultApp({
      documentId: "doc_exec",
      versionId: "ver_exec",
      filename: "notes.txt",
    });
    expect(spoofed).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(openPath).not.toHaveBeenCalled();

    // Server Content-Type / Content-Disposition executable headers must also block.
    const headerBlocked = await host.openWithDefaultApp({
      documentId: "doc_hdr",
      versionId: "ver_header_script",
      filename: "readme",
    });
    expect(headerBlocked).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
    expect(openPath).not.toHaveBeenCalled();
  });

  it("re-fetches mutable unversioned documents on openWithDefaultApp and keeps cache files 0o600", async () => {
    const root = await makeTempDir("linger-artifact-files-mutable-");
    let fetchCount = 0;
    const openPath = vi.fn(async () => "");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => {
        fetchCount += 1;
        return new Response(`revision-${fetchCount}`, { status: 200 });
      },
      openPath,
      showItemInFolder: vi.fn(),
    });

    const first = await host.openWithDefaultApp({
      documentId: "doc_live",
      filename: "notes.md",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(await fs.readFile(first.path, "utf8")).toBe("revision-1");
    if (process.platform !== "win32") {
      const mode = (await fs.stat(first.path)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const second = await host.openWithDefaultApp({
      documentId: "doc_live",
      filename: "notes.md",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(await fs.readFile(second.path, "utf8")).toBe("revision-2");
    expect(second.path).not.toBe(first.path);
    expect(fetchCount).toBe(2);

    // No unused .complete.json marker is written for mutable d-* entries, and
    // older sibling directories are best-effort pruned without failing on locks.
    const docDir = path.dirname(path.dirname(second.path));
    const entries = await fs.readdir(docDir);
    expect(entries).not.toContain(".complete.json");
    expect(entries).toEqual([path.basename(path.dirname(second.path))]);
  });

  it("reports OPEN_FAILED with the local path so UI can offer Reveal fallback", async () => {
    const root = await makeTempDir("linger-artifact-files-openfail-");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => new Response("bytes", { status: 200 }),
      openPath: async () => "No application knows how to open this file",
      showItemInFolder: vi.fn(),
    });

    const res = await host.openWithDefaultApp({
      documentId: "doc_unknown",
      versionId: "ver_unknown",
      filename: "custom.xyz",
    });
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected failure");
    expect(res.code).toBe("OPEN_FAILED");
    expect(res.path).toContain("custom.xyz");
  });

  it("rejects traversal IDs cleanly", async () => {
    const root = await makeTempDir("linger-artifact-files-bad-");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: vi.fn(),
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
    });
    expect(
      await host.openWithDefaultApp({
        documentId: "../escape",
        filename: "report.pdf",
      }),
    ).toEqual({ ok: false, code: "INVALID_REQUEST" });
  });

  it("opens HTML artifacts directly on the preview origin in the system browser using authoritative version metadata", async () => {
    const root = await makeTempDir("linger-artifact-files-html-");
    const openPath = vi.fn(async () => "");
    const openExternal = vi.fn(async () => {});
    const fetchFile = vi.fn(
      async (
        url: string,
        _signal: AbortSignal,
        init?: { readonly method?: "GET" | "POST" },
      ) => {
        // Real GET /v0/documents/{id} shape: current_version only carries id, version_number, sha256.
        if (url === "http://localhost:3000/v0/documents/doc_html") {
          expect(init?.method).toBe("GET");
          return new Response(
            JSON.stringify({
              id: "doc_html",
              current_version: {
                id: "ver_html_2",
                version_number: 2,
                sha256: "a".repeat(64),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "http://localhost:3000/v0/document-versions/ver_html_2") {
          expect(init?.method).toBe("GET");
          return new Response(
            JSON.stringify({
              id: "ver_html_2",
              document_id: "doc_html",
              filename: "index.html",
              media_type: "text/html",
              size_bytes: 42,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "http://localhost:3000/v0/document-versions/ver_html_1") {
          expect(init?.method).toBe("GET");
          return new Response(
            JSON.stringify({
              id: "ver_html_1",
              document_id: "doc_html",
              filename: "index.html",
              media_type: "text/html",
              size_bytes: 32,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url ===
          "http://localhost:3000/v0/document-versions/ver_html_2/preview-sessions"
        ) {
          expect(init?.method).toBe("POST");
          return new Response(
            JSON.stringify({
              preview_url:
                "http://127.0.0.1:41234/v0/document-previews/tok-latest/index.html",
              expires_at: "2026-12-30T00:00:00Z",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url ===
          "http://localhost:3000/v0/document-versions/ver_html_1/preview-sessions"
        ) {
          expect(init?.method).toBe("POST");
          return new Response(
            JSON.stringify({
              preview_url:
                "http://127.0.0.1:41234/v0/document-previews/tok-hist/index.html",
              expires_at: "2026-12-30T00:00:00Z",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          url ===
          "http://localhost:3000/v0/document-versions/ver_html_1/content"
        ) {
          return new Response("<h1>downloaded</h1>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    );

    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://localhost:3000",
      fetchFile,
      openPath,
      openExternal,
      showItemInFolder: vi.fn(),
    });

    // Even if the HTML file was previously downloaded locally, opening it still
    // uses the live preview origin URL instead of file://.
    const downloaded = await host.downloadFile({
      documentId: "doc_html",
      versionId: "ver_html_1",
      filename: "index.html",
      mediaType: "text/html",
    });
    expect(downloaded.ok).toBe(true);

    const historical = await host.openWithDefaultApp({
      documentId: "doc_html",
      versionId: "ver_html_1",
      filename: "index.html",
      mediaType: "text/html",
    });
    expect(historical).toEqual({
      ok: true,
      path: "http://127.0.0.1:41234/v0/document-previews/tok-hist/index.html",
    });
    expect(openExternal).toHaveBeenLastCalledWith(
      "http://127.0.0.1:41234/v0/document-previews/tok-hist/index.html",
    );
    expect(openPath).not.toHaveBeenCalled();

    // Opening the already-downloaded HTML version under an alternate non-HTML
    // filename must still check authoritative version metadata and route via
    // the HTTP preview origin rather than launching the cached file locally.
    const aliasedVersion = await host.openWithDefaultApp({
      documentId: "doc_html",
      versionId: "ver_html_1",
      filename: "notes.txt",
      mediaType: "text/plain",
    });
    expect(aliasedVersion).toEqual({
      ok: true,
      path: "http://127.0.0.1:41234/v0/document-previews/tok-hist/index.html",
    });
    expect(openPath).not.toHaveBeenCalled();

    // Opening that same version with a mismatched documentId under a non-HTML
    // filename must still enforce document_id validation and return NOT_FOUND.
    expect(
      await host.openWithDefaultApp({
        documentId: "doc_other",
        versionId: "ver_html_1",
        filename: "notes.txt",
        mediaType: "text/plain",
      }),
    ).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(openPath).not.toHaveBeenCalled();

    // Unversioned latest-document opens resolve current_version.id and verify
    // authoritative metadata via GET /v0/document-versions/{id}.
    const latest = await host.openWithDefaultApp({
      documentId: "doc_html",
      filename: "index.html",
      mediaType: "text/html",
    });
    expect(latest).toEqual({
      ok: true,
      path: "http://127.0.0.1:41234/v0/document-previews/tok-latest/index.html",
    });
    expect(openExternal).toHaveBeenLastCalledWith(
      "http://127.0.0.1:41234/v0/document-previews/tok-latest/index.html",
    );
    expect(openPath).not.toHaveBeenCalled();
  });

  it("blocks spoofed HTML requests for executable/mismatched versions, falls back when MIME changed, and rejects invalid preview URLs", async () => {
    const root = await makeTempDir("linger-artifact-files-html-sec-");
    const openPath = vi.fn(async () => "");
    const openExternal = vi.fn(async () => {});
    const fetchFile = vi.fn(async (url: string) => {
      if (url.endsWith("/v0/documents/doc_exec_spoof")) {
        return new Response(
          JSON.stringify({
            id: "doc_exec_spoof",
            current_version: {
              id: "ver_exec_1",
              version_number: 1,
              sha256: "b".repeat(64),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_exec_1")) {
        return new Response(
          JSON.stringify({
            id: "ver_exec_1",
            document_id: "doc_exec_spoof",
            filename: "payload.command",
            media_type: "application/x-shellscript",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/documents/doc_mime_changed")) {
        return new Response(
          JSON.stringify({
            id: "doc_mime_changed",
            current_version: {
              id: "ver_plain_2",
              version_number: 2,
              sha256: "c".repeat(64),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_plain_2")) {
        return new Response(
          JSON.stringify({
            id: "ver_plain_2",
            document_id: "doc_mime_changed",
            filename: "index.html",
            media_type: "text/plain",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/documents/doc_mime_changed/downloads")) {
        return new Response("plain text body", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url.endsWith("/v0/document-versions/ver_wrong_doc")) {
        return new Response(
          JSON.stringify({
            id: "ver_wrong_doc",
            document_id: "doc_other",
            filename: "index.html",
            media_type: "text/html",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_exec_leaf")) {
        return new Response(
          JSON.stringify({
            id: "ver_exec_leaf",
            document_id: "doc_any",
            filename: "index.html",
            media_type: "text/html",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith("/v0/document-versions/ver_exec_leaf/preview-sessions")
      ) {
        return new Response(
          JSON.stringify({
            preview_url:
              "http://127.0.0.1:41234/v0/document-previews/tok/run.sh",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_bad_scheme")) {
        return new Response(
          JSON.stringify({
            id: "ver_bad_scheme",
            document_id: "doc_any",
            filename: "index.html",
            media_type: "text/html",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith("/v0/document-versions/ver_bad_scheme/preview-sessions")
      ) {
        return new Response(
          JSON.stringify({ preview_url: "file:///etc/passwd" }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_conflict")) {
        return new Response(
          JSON.stringify({
            id: "ver_conflict",
            document_id: "doc_conflict",
            filename: "bad%2epath.html",
            media_type: "text/html",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v0/document-versions/ver_conflict/preview-sessions")) {
        return new Response("conflict", { status: 409 });
      }
      if (url.endsWith("/v0/document-versions/ver_conflict/content")) {
        return new Response("<h1>fallback</h1>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://localhost:3000",
      fetchFile,
      openPath,
      openExternal,
      showItemInFolder: vi.fn(),
    });

    expect(
      await host.openWithDefaultApp({
        documentId: "doc_exec_spoof",
        filename: "index.html",
      }),
    ).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });

    // Explicit version belonging to another document is rejected.
    expect(
      await host.openWithDefaultApp({
        documentId: "doc_any",
        versionId: "ver_wrong_doc",
        filename: "index.html",
        mediaType: "text/html",
      }),
    ).toEqual({ ok: false, code: "NOT_FOUND" });

    // Stale renderer HTML MIME where newer server version is index.html with
    // text/plain must NEVER launch an HTML file locally via file://; it fails
    // closed while explicit manual download remains available.
    const mimeChanged = await host.openWithDefaultApp({
      documentId: "doc_mime_changed",
      filename: "index.html",
      mediaType: "text/html",
    });
    expect(mimeChanged).toEqual({
      ok: false,
      code: "OPEN_FAILED",
      message: "HTML files must be opened through the preview server",
    });
    expect(openExternal).not.toHaveBeenCalled();
    expect(openPath).not.toHaveBeenCalled();

    const plainHtmlDownload = await host.downloadFile({
      documentId: "doc_mime_changed",
      filename: "index.html",
      mediaType: "text/plain",
    });
    expect(plainHtmlDownload.ok).toBe(true);

    expect(
      await host.openWithDefaultApp({
        documentId: "doc_any",
        versionId: "ver_exec_leaf",
        filename: "index.html",
      }),
    ).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });

    expect(
      await host.openWithDefaultApp({
        documentId: "doc_any",
        versionId: "ver_bad_scheme",
        filename: "index.html",
      }),
    ).toEqual({
      ok: false,
      code: "OPEN_FAILED",
      message: "Invalid preview URL",
    });

    expect(openExternal).not.toHaveBeenCalled();

    // 409 DOCUMENT_PREVIEW_INVALID_PATH on an authoritative HTML artifact fails
    // closed instead of launching the HTML file locally via file://, while
    // explicit manual download remains available.
    const invalidPath = await host.openWithDefaultApp({
      documentId: "doc_conflict",
      versionId: "ver_conflict",
      filename: "bad%2epath.html",
      mediaType: "text/html",
    });
    expect(invalidPath).toEqual({
      ok: false,
      code: "OPEN_FAILED",
      message: "Unsupported HTML preview path",
    });
    expect(openPath).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    const manualDownload = await host.downloadFile({
      documentId: "doc_conflict",
      versionId: "ver_conflict",
      filename: "bad%2epath.html",
      mediaType: "text/html",
    });
    expect(manualDownload.ok).toBe(true);
  });

  it("opens HTTP preview when stale attachment text/plain was replaced by text/html and accepts canonical multi-segment preview URLs", async () => {
    const root = await makeTempDir("linger-artifact-files-html-upgrade-");
    const openPath = vi.fn(async () => "");
    const openExternal = vi.fn(async () => {});
    const fetchFile = vi.fn(
      async (url: string, _signal: AbortSignal, init?: { method?: string }) => {
        if (url.endsWith("/v0/documents/doc_upgraded")) {
          return new Response(
            JSON.stringify({
              id: "doc_upgraded",
              current_version: {
                id: "ver_html_upgraded",
                version_number: 2,
                sha256: "d".repeat(64),
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v0/document-versions/ver_html_upgraded")) {
          return new Response(
            JSON.stringify({
              id: "ver_html_upgraded",
              document_id: "doc_upgraded",
              filename: "site/index.html",
              media_type: "text/html",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          init?.method === "POST" &&
          url.endsWith(
            "/v0/document-versions/ver_html_upgraded/preview-sessions",
          )
        ) {
          return new Response(
            JSON.stringify({
              preview_url:
                "http://127.0.0.1:41234/v0/document-previews/tok-nested/site%2Findex.html",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/v0/document-versions/ver_traversal")) {
          return new Response(
            JSON.stringify({
              id: "ver_traversal",
              document_id: "doc_upgraded",
              filename: "site/index.html",
              media_type: "text/html",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (
          init?.method === "POST" &&
          url.endsWith("/v0/document-versions/ver_traversal/preview-sessions")
        ) {
          return new Response(
            JSON.stringify({
              preview_url:
                "http://127.0.0.1:41234/v0/document-previews/tok-bad/site%2F..%2Fsecret.html",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    );

    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://localhost:3000",
      fetchFile,
      openPath,
      openExternal,
      showItemInFolder: vi.fn(),
    });

    // Attachment still carries original stale mediaType `text/plain`, while
    // latest version on TeamHub is `text/html` at `site/index.html`.
    const opened = await host.openWithDefaultApp({
      documentId: "doc_upgraded",
      filename: "index.html",
      mediaType: "text/plain",
    });
    expect(opened).toEqual({
      ok: true,
      path: "http://127.0.0.1:41234/v0/document-previews/tok-nested/site%2Findex.html",
    });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:41234/v0/document-previews/tok-nested/site%2Findex.html",
    );
    expect(openPath).not.toHaveBeenCalled();

    // Encoded traversal segments remain strictly rejected.
    expect(
      await host.openWithDefaultApp({
        documentId: "doc_upgraded",
        versionId: "ver_traversal",
        filename: "index.html",
        mediaType: "text/html",
      }),
    ).toEqual({
      ok: false,
      code: "OPEN_FAILED",
      message: "Invalid preview URL",
    });
  });

  it.skipIf(process.platform === "win32")(
    "opens safe regular files on Linux via openFileWithXdg while directory-only openWithXdg rejects regular files",
    async () => {
      const root = await makeTempDir("linger-artifact-files-linux-xdg-");
      const captureFile = path.join(root, "xdg-capture.json");
      const fakeXdg = path.join(root, "xdg-open");
      await fs.writeFile(
        fakeXdg,
        `#!${process.execPath}
const fs = require("node:fs");
const prev = fs.existsSync(${JSON.stringify(captureFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(captureFile)}, "utf8"))
  : [];
prev.push(process.argv.slice(2));
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(prev));
process.exit(0);
`,
        { mode: 0o700 },
      );

      const fetchFile = vi.fn(
        async (
          url: string,
          _signal: AbortSignal,
          init?: { readonly method?: "GET" | "POST" },
        ) => {
          if (url.endsWith("/v0/documents/doc-123")) {
            return new Response(
              JSON.stringify({
                id: "doc-123",
                current_version: { id: "ver-123", version_number: 1 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/v0/document-versions/ver-123")) {
            return new Response(
              JSON.stringify({
                id: "ver-123",
                document_id: "doc-123",
                filename: "report.pdf",
                media_type: "application/pdf",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/v0/documents/doc-123/downloads")) {
            return new Response("%PDF-1.7 report", {
              status: 200,
              headers: { "content-type": "application/pdf" },
            });
          }
          if (url.endsWith("/v0/document-versions/ver-123/content")) {
            return new Response("%PDF-1.7 report-v123", {
              status: 200,
              headers: { "content-type": "application/pdf" },
            });
          }
          if (url.endsWith("/v0/documents/doc-html-linux")) {
            return new Response(
              JSON.stringify({
                id: "doc-html-linux",
                current_version: { id: "ver-html-linux", version_number: 1 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/v0/document-versions/ver-html-linux")) {
            return new Response(
              JSON.stringify({
                id: "ver-html-linux",
                document_id: "doc-html-linux",
                filename: "index.html",
                media_type: "text/html",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            init?.method === "POST" &&
            url.endsWith(
              "/v0/document-versions/ver-html-linux/preview-sessions",
            )
          ) {
            return new Response(
              JSON.stringify({
                preview_url:
                  "http://127.0.0.1:41234/v0/document-previews/tok-linux/index.html",
              }),
              { status: 201, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      );

      // Reproduces the legacy broken wiring: openWithXdg refuses regular files.
      const brokenHost = new ArtifactFiles({
        cacheRoot: path.join(root, "cache-broken"),
        downloadsDir: path.join(root, "downloads-broken"),
        platform: "linux",
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchFile,
        openPath: vi.fn(async () => ""),
        openExternal: (url) => openWithXdg(url, { command: fakeXdg }),
        openWithXdg: (target) => openWithXdg(target, { command: fakeXdg }),
        showItemInFolder: vi.fn(),
      });
      expect(
        await brokenHost.openWithDefaultApp({
          documentId: "doc-123",
          filename: "report.pdf",
          mediaType: "application/pdf",
        }),
      ).toMatchObject({
        ok: false,
        code: "OPEN_FAILED",
        message: "Refusing non-directory local xdg-open target",
      });

      // Fixed production wiring: openFileWithXdg opens validated regular files cleanly
      // and confines launches to the active canonical cache or downloads root.
      const fixedCacheRoot = path.join(root, "cache-fixed");
      const fixedDownloadsDir = path.join(root, "downloads-fixed");
      const receivedRoots: Array<readonly string[] | undefined> = [];
      const fixedHost = new ArtifactFiles({
        cacheRoot: fixedCacheRoot,
        downloadsDir: fixedDownloadsDir,
        platform: "linux",
        resolveServerUrl: () => "http://127.0.0.1:3000",
        fetchFile,
        openPath: vi.fn(async () => ""),
        openExternal: (url) => openWithXdg(url, { command: fakeXdg }),
        openFileWithXdg: (filePath, options) => {
          receivedRoots.push(options?.allowedRoots);
          return openSafeArtifactFileWithXdg(filePath, {
            ...options,
            command: fakeXdg,
          });
        },
        showItemInFolder: vi.fn(),
      });

      const pdfResult = await fixedHost.openWithDefaultApp({
        documentId: "doc-123",
        filename: "report.pdf",
        mediaType: "application/pdf",
      });
      expect(pdfResult.ok).toBe(true);
      if (!pdfResult.ok) throw new Error("expected ok");
      expect(path.basename(pdfResult.path)).toBe("report.pdf");
      expect(receivedRoots[0]).toEqual([await fs.realpath(fixedCacheRoot)]);

      // Opening a previously downloaded immutable version confines to canonical downloadsDir.
      const downloadedPdf = await fixedHost.downloadFile({
        documentId: "doc-123",
        versionId: "ver-123",
        filename: "report.pdf",
        mediaType: "application/pdf",
      });
      expect(downloadedPdf.ok).toBe(true);
      if (!downloadedPdf.ok) throw new Error("expected ok");
      const openedDownloaded = await fixedHost.openWithDefaultApp({
        documentId: "doc-123",
        versionId: "ver-123",
        filename: "report.pdf",
        mediaType: "application/pdf",
      });
      expect(openedDownloaded).toEqual({
        ok: true,
        path: downloadedPdf.path,
        cached: true,
      });
      expect(receivedRoots[1]).toEqual([await fs.realpath(fixedDownloadsDir)]);

      // HTML artifacts still route to openExternal (HTTP preview URL), never local file open.
      const htmlResult = await fixedHost.openWithDefaultApp({
        documentId: "doc-html-linux",
        filename: "index.html",
        mediaType: "text/html",
      });
      expect(htmlResult).toEqual({
        ok: true,
        path: "http://127.0.0.1:41234/v0/document-previews/tok-linux/index.html",
      });

      // Executable files remain blocked before reaching the Linux file opener.
      for (const blocked of ["run.sh", "evil.desktop", "app.AppImage"]) {
        expect(
          await fixedHost.openWithDefaultApp({
            documentId: "doc-exec",
            filename: blocked,
          }),
        ).toEqual({ ok: false, code: "EXECUTABLE_BLOCKED" });
      }

      const calls = JSON.parse(
        await fs.readFile(captureFile, "utf8"),
      ) as string[][];
      expect(calls).toEqual([
        [pdfResult.path],
        [downloadedPdf.path],
        ["http://127.0.0.1:41234/v0/document-previews/tok-linux/index.html"],
      ]);
    },
  );
});

describe("ArtifactFolders ZIP download & reveal", () => {
  it("downloads ZIP to Downloads and re-downloads transparently if deleted before reveal", async () => {
    const root = await makeTempDir("linger-artifact-zip-");
    const downloadsDir = path.join(root, "downloads");
    const showItemInFolder = vi.fn();
    let count = 0;
    const host = new ArtifactFolders({
      cacheRoot: path.join(root, "cache"),
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchArchive: async () => {
        count += 1;
        return new Response(`zip-bytes-${count}`, { status: 200 });
      },
      openPath: async () => "",
      showItemInFolder,
    });

    const dl = await host.downloadZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(dl.ok).toBe(true);
    if (!dl.ok) throw new Error("expected ok");
    expect(path.basename(dl.path)).toBe("release-notes.zip");

    const revealExisting = await host.revealZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(revealExisting).toEqual({
      ok: true,
      path: dl.path,
      redownloaded: false,
    });
    expect(showItemInFolder).toHaveBeenLastCalledWith(dl.path);

    await fs.rm(dl.path);
    const revealMissing = await host.revealZip({
      publicationGroupId: "group_zip_1",
      rootPath: "release-notes",
    });
    expect(revealMissing).toEqual({
      ok: true,
      path: dl.path,
      redownloaded: true,
    });
    expect(await fs.readFile(dl.path, "utf8")).toBe("zip-bytes-2");
  });

  it("deduplicates concurrent revealZip calls and returns OPEN_FAILED if showItemInFolder throws", async () => {
    const root = await makeTempDir("linger-artifact-zip-err-");
    const downloadsDir = path.join(root, "downloads");
    let fetchCount = 0;
    const showItemInFolder = vi.fn(() => {
      throw new Error("Finder unavailable");
    });
    const host = new ArtifactFolders({
      cacheRoot: path.join(root, "cache"),
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchArchive: async () => {
        fetchCount += 1;
        return new Response(`zip-${fetchCount}`, { status: 200 });
      },
      openPath: async () => "",
      showItemInFolder,
    });

    const [a, b] = await Promise.all([
      host.revealZip({ publicationGroupId: "group_zip_err", rootPath: "out" }),
      host.revealZip({ publicationGroupId: "group_zip_err", rootPath: "out" }),
    ]);
    expect(fetchCount).toBe(1);
    expect(showItemInFolder).toHaveBeenCalledTimes(1);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.code).toBe("OPEN_FAILED");
    expect(b).toEqual(a);
  });
});

describe("ArtifactFiles offline export & session-scoped reveal", () => {
  it("saves exported bytes atomically without clobbering and reveals only session-saved paths", async () => {
    const root = await makeTempDir("linger-artifact-export-");
    const downloadsDir = path.join(root, "downloads");
    const showItemInFolder = vi.fn();
    const renderHtmlToPdf = vi.fn(
      async () =>
        new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
    );
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir,
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => new Response("unused", { status: 200 }),
      openPath: async () => "",
      renderHtmlToPdf,
      showItemInFolder,
    });

    const first = await host.saveExportedFile({
      bytes: new TextEncoder().encode("PK\x03\x04docx-payload"),
      filename: "../../report.docx",
      format: "docx",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected ok");
    expect(path.basename(first.path)).toBe("report.docx");

    // Second save with same name must not clobber the first file.
    const second = await host.saveExportedFile({
      bytes: new TextEncoder().encode("PK\x03\x04docx-payload-2"),
      filename: "report.docx",
      format: "docx",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(path.basename(second.path)).toBe("report (1).docx");

    // Revealing a newly exported file succeeds via showItemInFolder.
    const revealed = await host.revealExportedFile(first.path);
    expect(revealed).toEqual({
      ok: true,
      path: first.path,
      redownloaded: false,
    });
    expect(showItemInFolder).toHaveBeenCalledWith(first.path);

    // Arbitrary paths never saved in this session MUST be rejected.
    const outsideFile = path.join(root, "secret.txt");
    await fs.writeFile(outsideFile, "secret", "utf8");
    const rejected = await host.revealExportedFile(outsideFile);
    expect(rejected).toEqual({ code: "INVALID_REQUEST", ok: false });

    // Offline HTML-to-PDF uses injected network-blocked renderer and saves .pdf.
    const pdfRes = await host.exportHtmlToPdf({
      filename: "summary.pdf",
      html: "<!doctype html><html><body><h1>Summary</h1></body></html>",
    });
    expect(pdfRes.ok).toBe(true);
    if (!pdfRes.ok) throw new Error("expected ok");
    expect(path.basename(pdfRes.path)).toBe("summary.pdf");
    expect(renderHtmlToPdf).toHaveBeenCalledOnce();
    expect(await host.revealExportedFile(pdfRes.path)).toEqual({
      ok: true,
      path: pdfRes.path,
      redownloaded: false,
    });
  });

  it("rejects empty payloads, unknown formats, and disposed hosts on export", async () => {
    const root = await makeTempDir("linger-artifact-export-invalid-");
    const host = new ArtifactFiles({
      cacheRoot: path.join(root, "cache"),
      downloadsDir: path.join(root, "downloads"),
      platform: "darwin",
      resolveServerUrl: () => "http://127.0.0.1:3000",
      fetchFile: async () => new Response("unused", { status: 200 }),
      openPath: async () => "",
      showItemInFolder: vi.fn(),
    });

    expect(
      await host.saveExportedFile({
        bytes: new Uint8Array(0),
        filename: "empty.md",
        format: "md",
      }),
    ).toEqual({ code: "INVALID_REQUEST", ok: false });

    expect(
      await host.exportHtmlToPdf({
        filename: "no-renderer.pdf",
        html: "<p>hello</p>",
      }),
    ).toEqual({ code: "NOT_AVAILABLE", ok: false });

    host.dispose();
    expect(
      await host.saveExportedFile({
        bytes: new Uint8Array([1, 2, 3]),
        filename: "after-dispose.md",
        format: "md",
      }),
    ).toEqual({ code: "NOT_AVAILABLE", ok: false });
  });
});
