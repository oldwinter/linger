import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  openWithXdg,
  sanitizeExternalUrl,
  sanitizeXdgEnv,
  sanitizeXdgTarget,
} from "./open-url.js";

const clean: string[] = [];
afterEach(async () => {
  for (const dir of clean.splice(0))
    await rm(dir, { recursive: true, force: true });
});

// A stand-in xdg-open that runs the given script.
const opener = async (script: string): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "xdg-open-"));
  clean.push(dir);
  const command = path.join(dir, "xdg-open");
  await writeFile(command, `#!${process.execPath}\n${script}`, {
    mode: 0o700,
  });
  return command;
};

describe.skipIf(process.platform === "win32")("openWithXdg", () => {
  it("opens when xdg-open exits cleanly", async () => {
    const command = await opener("process.exit(0)");
    await expect(
      openWithXdg("https://example.com", { command }),
    ).resolves.toBeUndefined();
  });

  it("fails when xdg-open finds no browser", async () => {
    // xdg-open exits 3 when it has no way to open the link.
    const command = await opener("process.exit(3)");
    await expect(
      openWithXdg("https://example.com", { command }),
    ).rejects.toThrow("xdg-open exited with 3");
  });

  it("fails when there is no xdg-open", async () => {
    await expect(
      openWithXdg("https://example.com", {
        command: path.join(tmpdir(), "no-such-xdg-open"),
      }),
    ).rejects.toThrow(/ENOENT/);
  });

  it("counts a browser that keeps running as opened", async () => {
    const command = await opener("setTimeout(() => {}, 2000)");
    await expect(
      openWithXdg("https://example.com", { command, waitMs: 100 }),
    ).resolves.toBeUndefined();
  });

  it("rejects dangerous schemes, credentials, control characters, and option injection", async () => {
    expect(sanitizeXdgTarget("https://example.com/path")).toBe(
      "https://example.com/path",
    );
    expect(sanitizeXdgTarget("/tmp/models/demo")).toBe("/tmp/models/demo");
    expect(sanitizeXdgTarget("/tmp/models/demo/.")).toBe("/tmp/models/demo");

    const command = await opener("process.exit(0)");
    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<h1>x</h1>",
      "https://user:secret@example.com/",
      "https://example.com/\r\ninjected",
      "--help",
      "-e",
      "relative/path",
      `https://example.com/${"a".repeat(9000)}`,
      "smb://fileserver.local/share/payload.sh",
      "search-ms:query=passwords",
      "ms-msdt:/id PCWDiagnostic",
      "\\\\fileserver\\share\\evil.bat",
      "//fileserver/share/evil.sh",
      "/tmp/models/../../etc/passwd",
      "/tmp/Evil.app",
      "/tmp/Evil.app/Contents/MacOS",
      "/tmp/Installer.pkg",
      "/tmp/launch.command",
      "/tmp/run.bat",
      "/tmp/run.sh",
      "/tmp/launcher.desktop",
      "/tmp/evil.desktop/.",
      "/tmp/payload.AppImage",
    ]) {
      expect(() => sanitizeXdgTarget(bad)).toThrow(
        /Refusing|Invalid xdg-open target/,
      );
      await expect(openWithXdg(bad, { command })).rejects.toThrow(
        /Refusing|Invalid xdg-open target/,
      );
    }
  });

  it("supports strict external URL allowlist, rejects non-directory local targets, and sanitizes child env", async () => {
    expect(sanitizeExternalUrl("https://example.com/a?x=1")).toBe(
      "https://example.com/a?x=1",
    );
    expect(
      sanitizeExternalUrl("mailto:support@example.com", { allowMailto: true }),
    ).toBe("mailto:support@example.com");
    expect(sanitizeExternalUrl("mailto:support@example.com")).toBeUndefined();
    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,hi",
      "smb://host/share",
      "search-ms:query=x",
      "ms-msdt:/id",
      "\\\\server\\share\\file",
      "//server/share/file",
      "mailto:bad@example.com\r\nBcc:evil@example.com",
    ]) {
      expect(sanitizeExternalUrl(bad, { allowMailto: true })).toBeUndefined();
    }

    const dir = await mkdtemp(path.join(tmpdir(), "xdg-dir-"));
    clean.push(dir);
    const subDir = path.join(dir, "workspace");
    await mkdir(subDir);
    const regularFile = path.join(dir, "extensionless-binary");
    await writeFile(regularFile, "#!/bin/sh\necho hi\n", { mode: 0o700 });
    const linkedDir = path.join(dir, "symlink-dir");
    await symlink(subDir, linkedDir);

    const command = await opener("process.exit(0)");
    await expect(openWithXdg(subDir, { command })).resolves.toBeUndefined();
    await expect(openWithXdg(regularFile, { command })).rejects.toThrow(
      /non-directory/i,
    );
    await expect(openWithXdg(linkedDir, { command })).rejects.toThrow(
      /non-directory/i,
    );
    // #2605: trailing slashes must not let POSIX lstat dereference a symlink directory.
    await expect(openWithXdg(`${linkedDir}/`, { command })).rejects.toThrow(
      /non-directory/i,
    );
    await expect(openWithXdg(`${linkedDir}///`, { command })).rejects.toThrow(
      /non-directory/i,
    );
    await expect(openWithXdg(`${linkedDir}/./`, { command })).rejects.toThrow(
      /non-directory/i,
    );
    expect(sanitizeXdgTarget(`${subDir}/`)).toBe(subDir);
    expect(sanitizeXdgTarget("/")).toBe("/");

    const cleanEnv = sanitizeXdgEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/home/alice",
      DISPLAY: ":0",
      NODE_OPTIONS: "--require=/tmp/evil.js",
      ELECTRON_RUN_AS_NODE: "1",
      LD_PRELOAD: "/tmp/hook.so",
      DYLD_INSERT_LIBRARIES: "/tmp/hook.dylib",
      LINGER_COMPUTER_TOKEN: "secret-computer-token",
      TEAMHUB_LOCAL_IDENTITY_KEY: "secret-identity-key",
      OPENAI_API_KEY: "synthetic-key",
    });
    expect(cleanEnv.PATH).toBe("/usr/bin:/bin");
    expect(cleanEnv.DISPLAY).toBe(":0");
    expect(cleanEnv.NODE_OPTIONS).toBeUndefined();
    expect(cleanEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(cleanEnv.LD_PRELOAD).toBeUndefined();
    expect(cleanEnv.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(cleanEnv.LINGER_COMPUTER_TOKEN).toBeUndefined();
    expect(cleanEnv.TEAMHUB_LOCAL_IDENTITY_KEY).toBeUndefined();
    expect(cleanEnv.OPENAI_API_KEY).toBeUndefined();
  });
});
