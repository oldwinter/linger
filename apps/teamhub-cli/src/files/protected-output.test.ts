import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandExecutionContext } from "../command-definition.js";
import { saveRemoteFiles } from "../connector-media.js";
import {
  assertPublicDirectory,
  writeProtectedFileNoFollow,
} from "./protected-output.js";

const roots: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "teamhub-protected-out-")),
  );
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("protected output directories and files", () => {
  it("rejects direct protected segments and symlinked ancestors pointing into .git/hooks", async () => {
    const cwd = await tempDir();
    const hooks = path.join(cwd, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    await symlink(path.join(cwd, ".git"), path.join(cwd, "link_to_git"));

    await expect(assertPublicDirectory(".git", cwd)).rejects.toThrow(
      /protected/i,
    );
    await expect(assertPublicDirectory(".git/hooks/out", cwd)).rejects.toThrow(
      /protected/i,
    );
    await expect(
      assertPublicDirectory("link_to_git/hooks", cwd),
    ).rejects.toThrow(/protected/i);
    await expect(
      assertPublicDirectory("link_to_git/hooks/sub", cwd),
    ).rejects.toThrow(/protected/i);
    await expect(
      assertPublicDirectory("link_to_git/hooks", cwd, {
        rejectSymlinkAncestors: true,
      }),
    ).rejects.toThrow(/protected|symbolic link/i);
    expect(await readdir(hooks)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "rejects non-protected symlinked ancestors when rejectSymlinkAncestors is enabled",
    async () => {
      const cwd = await tempDir();
      const outside = path.join(cwd, "outside", "existing");
      await mkdir(outside, { recursive: true });
      await symlink(path.join(cwd, "outside"), path.join(cwd, "link_outside"));

      await expect(
        assertPublicDirectory("link_outside/existing", cwd, {
          rejectSymlinkAncestors: true,
        }),
      ).rejects.toThrow(/symbolic link/i);

      await expect(
        writeProtectedFileNoFollow({
          rootDir: path.join(cwd, "link_outside/existing"),
          targetPath: path.join(cwd, "link_outside/existing/out.md"),
          cwd,
          content: "blocked\n",
          force: true,
          rejectSymlinkAncestors: true,
        }),
      ).rejects.toThrow(/symbolic link/i);
      expect(await readdir(outside)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "allows projected playground symlinks for connector multi-file directories while blocking .git/hooks mkdir",
    async () => {
      const cwd = await tempDir();
      const task = await tempDir();
      const hooks = path.join(cwd, ".git", "hooks");
      await mkdir(hooks, { recursive: true });
      await symlink(task, path.join(cwd, "playground"), "junction");
      await symlink(hooks, path.join(cwd, "link_hooks"));

      const safe = await assertPublicDirectory("playground/renders", cwd);
      expect(safe.canonicalPath).toBe(path.join(task, "renders"));

      const context = { cwd } as CommandExecutionContext;
      await expect(
        saveRemoteFiles(
          [
            { url: "https://untrusted.example.test/a.png", label: "a" },
            { url: "https://untrusted.example.test/b.png", label: "b" },
          ],
          "link_hooks/injected-dir",
          context,
        ),
      ).rejects.toThrow(/protected/i);
      expect(await readdir(hooks)).toEqual([]);
    },
  );
});
