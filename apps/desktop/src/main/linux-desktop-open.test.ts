import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  openObsidianPathWithXdg,
  openSafeArtifactFileWithXdg,
  sanitizeLinuxArtifactFilePath,
  sanitizeObsidianOpenPathUri,
} from "./linux-desktop-open.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function makeFakeXdgOpen(
  script: string,
): Promise<{ readonly command: string; readonly captureFile: string }> {
  const dir = await makeTempDir("linger-linux-xdg-cmd-");
  const command = path.join(dir, "xdg-open");
  const captureFile = path.join(dir, "capture.json");
  await writeFile(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: {
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
    ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null,
    LD_PRELOAD: process.env.LD_PRELOAD ?? null,
    LINGER_COMPUTER_TOKEN: process.env.LINGER_COMPUTER_TOKEN ?? null,
    TEAMHUB_LOCAL_IDENTITY_KEY: process.env.TEAMHUB_LOCAL_IDENTITY_KEY ?? null,
  },
}));
${script}
`,
    { mode: 0o700 },
  );
  return { command, captureFile };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")(
  "openSafeArtifactFileWithXdg",
  () => {
    it("opens validated non-executable artifact files cleanly via xdg-open", async () => {
      const dir = await makeTempDir("linger-linux-artifact-ok-");
      const { command, captureFile } = await makeFakeXdgOpen("process.exit(0)");

      for (const name of [
        "report.pdf",
        "diagram.png",
        "notes.md",
        "readme.txt",
        "proposal.docx",
        "metrics.csv",
      ]) {
        const filePath = path.join(dir, name);
        await writeFile(filePath, `sample-${name}`, { mode: 0o600 });
        const expectedReal = await realpath(filePath);

        await expect(
          openSafeArtifactFileWithXdg(filePath, {
            command,
            allowedRoots: [dir],
          }),
        ).resolves.toBeUndefined();

        const captured = JSON.parse(await readFile(captureFile, "utf8")) as {
          argv: string[];
          env: Record<string, string | null>;
        };
        expect(captured.argv).toEqual([expectedReal]);
        expect(captured.env.NODE_OPTIONS).toBeNull();
        expect(captured.env.ELECTRON_RUN_AS_NODE).toBeNull();
        expect(captured.env.LD_PRELOAD).toBeNull();
        expect(captured.env.LINGER_COMPUTER_TOKEN).toBeNull();
        expect(captured.env.TEAMHUB_LOCAL_IDENTITY_KEY).toBeNull();
      }
    });

    it("propagates xdg-open failures and treats a long-lived viewer as opened", async () => {
      const dir = await makeTempDir("linger-linux-artifact-proc-");
      const pdf = path.join(dir, "spec.pdf");
      await writeFile(pdf, "%PDF-1.7", { mode: 0o644 });

      const failing = await makeFakeXdgOpen("process.exit(3)");
      await expect(
        openSafeArtifactFileWithXdg(pdf, { command: failing.command }),
      ).rejects.toThrow("xdg-open exited with 3");

      await expect(
        openSafeArtifactFileWithXdg(pdf, {
          command: path.join(dir, "missing-xdg-open"),
        }),
      ).rejects.toThrow(/ENOENT/);

      const persistent = await makeFakeXdgOpen("setTimeout(() => {}, 2000)");
      await expect(
        openSafeArtifactFileWithXdg(pdf, {
          command: persistent.command,
          waitMs: 80,
        }),
      ).resolves.toBeUndefined();
    });

    it("rejects symlinks (including trailing slash), directories, executables, dangerous types, and malformed targets fail-closed", async () => {
      const dir = await makeTempDir("linger-linux-artifact-sec-");
      const { command } = await makeFakeXdgOpen("process.exit(0)");

      const realPdf = path.join(dir, "real.pdf");
      await writeFile(realPdf, "%PDF-1.7", { mode: 0o600 });

      const fileSymlink = path.join(dir, "link.pdf");
      await symlink(realPdf, fileSymlink);

      const subDir = path.join(dir, "folder");
      await mkdir(subDir);

      const execTxt = path.join(dir, "notes.txt");
      await writeFile(execTxt, "#!/bin/sh\necho hi\n", { mode: 0o755 });
      await chmod(execTxt, 0o755);

      const execExtensionless = path.join(dir, "payload");
      await writeFile(execExtensionless, "#!/bin/sh\necho hi\n", {
        mode: 0o700,
      });

      const appBundleDir = path.join(dir, "Evil.app");
      await mkdir(appBundleDir);
      const fileInBundle = path.join(appBundleDir, "notes.txt");
      await writeFile(fileInBundle, "inside bundle", { mode: 0o600 });
      const bundleAliasDir = path.join(dir, "safe-alias");
      await symlink(appBundleDir, bundleAliasDir);
      const aliasedBundleFile = path.join(bundleAliasDir, "notes.txt");

      const realSubdir = path.join(dir, "real-sub");
      await mkdir(realSubdir);
      const benignPdf = path.join(realSubdir, "report.pdf");
      await writeFile(benignPdf, "%PDF-1.7", { mode: 0o600 });
      const benignAncestorAlias = path.join(dir, "alias");
      await symlink(realSubdir, benignAncestorAlias);
      const aliasedBenignPdf = path.join(benignAncestorAlias, "report.pdf");

      const outsideDir = await makeTempDir("linger-linux-artifact-outside-");
      const outsidePdf = path.join(outsideDir, "outside.pdf");
      await writeFile(outsidePdf, "%PDF-1.7", { mode: 0o600 });
      const escapingAncestorAlias = path.join(dir, "escape-alias");
      await symlink(outsideDir, escapingAncestorAlias);
      const escapingAliasedPdf = path.join(
        escapingAncestorAlias,
        "outside.pdf",
      );

      const siblingEvilDir = `${dir}-evil`;
      await mkdir(siblingEvilDir);
      tempDirs.push(siblingEvilDir);
      const siblingEvilPdf = path.join(siblingEvilDir, "report.pdf");
      await writeFile(siblingEvilPdf, "%PDF-1.7", { mode: 0o600 });

      const dotDesktopOnDisk = path.join(dir, ".desktop");
      const dotShOnDisk = path.join(dir, ".sh");
      const dotAppImageOnDisk = path.join(dir, ".AppImage");
      const spaceDotDesktopOnDisk = path.join(dir, " .desktop");
      for (const dotFile of [
        dotDesktopOnDisk,
        dotShOnDisk,
        dotAppImageOnDisk,
        spaceDotDesktopOnDisk,
      ]) {
        await writeFile(dotFile, "[Desktop Entry]\n", { mode: 0o600 });
      }

      // Symlink file, trailing-slash symlink, directory, executable mode,
      // benign and escaping ancestor symlinks, and dotfile dangerous names.
      for (const badOnDisk of [
        fileSymlink,
        `${fileSymlink}/`,
        subDir,
        `${subDir}/`,
        execTxt,
        execExtensionless,
        aliasedBundleFile,
        aliasedBenignPdf,
        escapingAliasedPdf,
        dotDesktopOnDisk,
        dotShOnDisk,
        dotAppImageOnDisk,
        spaceDotDesktopOnDisk,
        path.join(dir, "does-not-exist.pdf"),
      ]) {
        await expect(
          openSafeArtifactFileWithXdg(badOnDisk, { command }),
        ).rejects.toThrow(/Refusing|ENOENT/i);
      }

      // Canonical allowedRoots confinement fails closed on outside, sibling-prefix,
      // ancestor-symlink, empty, root, missing, and non-directory roots.
      await expect(
        openSafeArtifactFileWithXdg(aliasedBenignPdf, {
          command,
          allowedRoots: [dir],
        }),
      ).rejects.toThrow(/Refusing symlinked ancestor/);
      await expect(
        openSafeArtifactFileWithXdg(escapingAliasedPdf, {
          command,
          allowedRoots: [dir],
        }),
      ).rejects.toThrow(/Refusing symlinked ancestor/);
      for (const confinedCase of [
        { target: outsidePdf, allowedRoots: [dir] },
        { target: siblingEvilPdf, allowedRoots: [dir] },
        { target: realPdf, allowedRoots: [] },
        { target: realPdf, allowedRoots: ["/"] },
        { target: realPdf, allowedRoots: [path.join(dir, "missing-root")] },
        { target: realPdf, allowedRoots: [realPdf] },
      ]) {
        await expect(
          openSafeArtifactFileWithXdg(confinedCase.target, {
            command,
            allowedRoots: confinedCase.allowedRoots,
          }),
        ).rejects.toThrow(/Refusing.*outside allowed roots/);
      }

      // Static path validation rejects dangerous extensions (including dotfiles),
      // traversal, control chars, flags, and non-POSIX paths.
      for (const badStatic of [
        "",
        "/",
        "relative/report.pdf",
        "./report.pdf",
        "--help",
        "-e",
        "//fileserver/share/report.pdf",
        "\\\\fileserver\\share\\report.pdf",
        "/tmp/dir\\report.pdf",
        "/tmp/safe/../../etc/passwd",
        "/tmp/safe/./report.pdf",
        "/tmp/launcher.desktop/.",
        "/tmp/report\x00.pdf",
        "/tmp/report\n.pdf",
        "/tmp/report\r.pdf",
        `/tmp/${"a".repeat(9000)}.pdf`,
        "/tmp/.desktop",
        "/tmp/.sh",
        "/tmp/.AppImage",
        "/tmp/ .desktop",
        "/tmp/.desktop.",
        "/tmp/ .sh   ",
        "/tmp/.html",
        "/tmp/.svg",
        "/tmp/.app/notes.txt",
        "/tmp/launcher.desktop",
        "/tmp/run.sh",
        "/tmp/run.sh.",
        "/tmp/app.AppImage",
        "/tmp/script.bash",
        "/tmp/script.py",
        "/tmp/payload.exe",
        "/tmp/payload.bat",
        "/tmp/payload.command",
        "/tmp/index.html",
        "/tmp/index.htm",
        "/tmp/vector.svg",
        "/tmp/libhook.so",
        "/tmp/Evil.app/Contents/notes.txt",
        "file:///tmp/report.pdf",
        "javascript:alert(1)",
      ]) {
        expect(() => sanitizeLinuxArtifactFilePath(badStatic)).toThrow(
          /Refusing|Invalid/,
        );
        await expect(
          openSafeArtifactFileWithXdg(badStatic, { command }),
        ).rejects.toThrow(/Refusing|Invalid/);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")("openObsidianPathWithXdg", () => {
  it("opens allowlisted obsidian://open?path=... directories with canonical URI", async () => {
    const dir = await makeTempDir("linger-linux-obsidian-ok-");
    const vaultDir = path.join(dir, "My Vault C++");
    await mkdir(vaultDir);
    const realVaultDir = await realpath(vaultDir);
    const { command, captureFile } = await makeFakeXdgOpen("process.exit(0)");

    const rawUri = `obsidian://open?path=${encodeURIComponent(vaultDir)}`;
    await expect(
      openObsidianPathWithXdg(rawUri, { command, allowedRoots: [dir] }),
    ).resolves.toBeUndefined();

    const captured = JSON.parse(await readFile(captureFile, "utf8")) as {
      argv: string[];
      env: Record<string, string | null>;
    };
    expect(captured.argv).toEqual([
      `obsidian://open?path=${encodeURIComponent(realVaultDir)}`,
    ]);
    expect(captured.env.NODE_OPTIONS).toBeNull();
    expect(captured.env.LD_PRELOAD).toBeNull();
    expect(captured.env.LINGER_COMPUTER_TOKEN).toBeNull();
  });

  it("propagates xdg-open exit errors and counts running Obsidian process as opened", async () => {
    const dir = await makeTempDir("linger-linux-obsidian-proc-");
    const vaultDir = path.join(dir, "vault");
    await mkdir(vaultDir);
    const uri = `obsidian://open?path=${encodeURIComponent(vaultDir)}`;

    const failing = await makeFakeXdgOpen("process.exit(3)");
    await expect(
      openObsidianPathWithXdg(uri, { command: failing.command }),
    ).rejects.toThrow("xdg-open exited with 3");

    const persistent = await makeFakeXdgOpen("setTimeout(() => {}, 2000)");
    await expect(
      openObsidianPathWithXdg(uri, { command: persistent.command, waitMs: 80 }),
    ).resolves.toBeUndefined();
  });

  it("rejects non-obsidian URLs, symlinks (including trailing slash), files, extra params, and injection payloads fail-closed", async () => {
    const dir = await makeTempDir("linger-linux-obsidian-sec-");
    const { command } = await makeFakeXdgOpen("process.exit(0)");

    const realDir = path.join(dir, "real-vault");
    await mkdir(realDir);
    const symlinkDir = path.join(dir, "link-vault");
    await symlink(realDir, symlinkDir);
    const regularFile = path.join(dir, "notes.md");
    await writeFile(regularFile, "# notes", { mode: 0o600 });

    const bundleDir = path.join(dir, "Trojan.app");
    await mkdir(bundleDir);
    const aliasToBundle = path.join(dir, "alias-vault");
    await symlink(bundleDir, aliasToBundle);

    const parentReal = path.join(dir, "parent-real");
    const vaultInParent = path.join(parentReal, "vault-real");
    await mkdir(vaultInParent, { recursive: true });
    const parentAlias = path.join(dir, "parent-alias");
    await symlink(parentReal, parentAlias);
    const aliasedBenignVault = path.join(parentAlias, "vault-real");

    const outsideRoot = await makeTempDir("linger-linux-obsidian-outside-");
    const outsideVault = path.join(outsideRoot, "vault-outside");
    await mkdir(outsideVault);
    const escapingParentAlias = path.join(dir, "escape-parent");
    await symlink(outsideRoot, escapingParentAlias);
    const aliasedEscapingVault = path.join(
      escapingParentAlias,
      "vault-outside",
    );

    const siblingEvilDir = `${dir}-evil`;
    await mkdir(siblingEvilDir);
    tempDirs.push(siblingEvilDir);

    const dotDesktopDir = path.join(dir, ".desktop");
    const spaceDotDesktopDir = path.join(dir, " .desktop");
    await mkdir(dotDesktopDir);
    await mkdir(spaceDotDesktopDir);

    // Disk checks: symlink dir, trailing-slash symlink dir, regular file, missing dir,
    // symlink to bundle, benign and escaping ancestor symlinks, and dotfile dirs.
    for (const badPath of [
      symlinkDir,
      `${symlinkDir}/`,
      regularFile,
      path.join(dir, "missing-vault"),
      aliasToBundle,
      aliasedBenignVault,
      aliasedEscapingVault,
      dotDesktopDir,
      spaceDotDesktopDir,
    ]) {
      const uri = `obsidian://open?path=${encodeURIComponent(badPath)}`;
      await expect(openObsidianPathWithXdg(uri, { command })).rejects.toThrow(
        /Refusing|ENOENT/i,
      );
    }

    // Canonical allowedRoots confinement fails closed on outside, sibling-prefix,
    // ancestor-symlink, empty, root, and missing roots.
    await expect(
      openObsidianPathWithXdg(
        `obsidian://open?path=${encodeURIComponent(aliasedBenignVault)}`,
        { command, allowedRoots: [dir] },
      ),
    ).rejects.toThrow(/Refusing symlinked ancestor/);
    await expect(
      openObsidianPathWithXdg(
        `obsidian://open?path=${encodeURIComponent(aliasedEscapingVault)}`,
        { command, allowedRoots: [dir] },
      ),
    ).rejects.toThrow(/Refusing symlinked ancestor/);
    for (const confinedCase of [
      { target: outsideVault, allowedRoots: [dir] },
      { target: siblingEvilDir, allowedRoots: [dir] },
      { target: realDir, allowedRoots: [] },
      { target: realDir, allowedRoots: ["/"] },
      { target: realDir, allowedRoots: [path.join(dir, "missing-root")] },
      { target: realDir, allowedRoots: [regularFile] },
    ]) {
      await expect(
        openObsidianPathWithXdg(
          `obsidian://open?path=${encodeURIComponent(confinedCase.target)}`,
          { command, allowedRoots: confinedCase.allowedRoots },
        ),
      ).rejects.toThrow(/Refusing.*outside allowed roots/);
    }

    // Static URI checks: wrong scheme/host/pathname/query/fragment/credentials/control chars/flags/traversal.
    for (const badUri of [
      "",
      "--help",
      "-e",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<h1>x</h1>",
      "https://example.com",
      "http://127.0.0.1:3000",
      "obsidian://evil?path=%2Ftmp%2Fvault",
      "obsidian://new?path=%2Ftmp%2Fvault",
      "obsidian://advanced-uri?vault=demo&filepath=note.md",
      "obsidian://advanced-uri?path=%2Ftmp%2Fvault",
      "obsidian://open/sub?path=%2Ftmp%2Fvault",
      "obsidian://user:pass@open?path=%2Ftmp%2Fvault",
      "obsidian://open:8080?path=%2Ftmp%2Fvault",
      "obsidian://open",
      "obsidian://open?vault=demo",
      "obsidian://open?path=/tmp/a&path=/tmp/b",
      "obsidian://open?path=%2Ftmp%2Fa&path=%2Ftmp%2Fb",
      "obsidian://open?path=%2Ftmp%2Fvault&file=evil.md",
      "obsidian://open?vault=demo&path=%2Ftmp%2Fvault",
      "obsidian://open?path=%2Ftmp%2Fvault#heading",
      "obsidian://open?path=",
      "obsidian://open?path=%2F",
      "obsidian://open?path=--help",
      "obsidian://open?path=relative%2Fvault",
      "obsidian://open?path=%2Ftmp%2F..%2Fetc",
      "obsidian://open?path=%2Ftmp%2F.%2Fvault",
      "obsidian://open?path=%2F%2Ffileserver%2Fshare",
      "obsidian://open?path=%5C%5Cfileserver%5Cshare",
      "obsidian://open?path=%2Ftmp%2Fvault%00evil",
      "obsidian://open?path=%2Ftmp%2Fvault%0A--evil",
      "obsidian://open?path=%E0%A4%A",
      "obsidian://open?path=%2Ftmp%2F.desktop",
      "obsidian://open?path=%2Ftmp%2F.sh",
      "obsidian://open?path=%2Ftmp%2F.AppImage",
      "obsidian://open?path=%2Ftmp%2F%20.desktop",
      "obsidian://open?path=%2Ftmp%2F.app",
      "obsidian://open?path=%2Ftmp%2F.app%2Fvault",
      "obsidian://open?path=%2Ftmp%2FTrojan.app",
      "obsidian://open?path=%2Ftmp%2Flauncher.desktop",
      "obsidian://open?path=%2Ftmp%2Frun.sh",
      "obsidian://open?path=/tmp/vault\n--evil",
      " obsidian://open?path=%2Ftmp%2Fvault",
    ]) {
      expect(() => sanitizeObsidianOpenPathUri(badUri)).toThrow(
        /Refusing|Invalid/,
      );
      await expect(
        openObsidianPathWithXdg(badUri, { command }),
      ).rejects.toThrow(/Refusing|Invalid/);
    }
  });
});
