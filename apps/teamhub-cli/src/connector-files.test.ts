import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandExecutionContext } from "./command-definition.js";
import {
  assertNewOutput,
  readConnectorFile,
  saveConnectorBytes,
  snapshotConnectorFiles,
  validateLocalFiles,
} from "./connector-files.js";

const roots: string[] = [];
async function root() {
  const value = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "teamhub-attach-")),
  );
  roots.push(value);
  return value;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((value) => rm(value, { recursive: true, force: true })),
  );
});

describe("connector downloads", () => {
  it("checks protected segments before normalization and directory creation", async () => {
    const cwd = await root();
    for (const name of [
      ".mcp.json",
      ".ENV.local",
      ".Git./hooks/file",
      "x\\.git\\hooks\\file",
      ".git/../file",
    ]) {
      await expect(assertNewOutput(name, cwd)).rejects.toThrow(/protected/i);
      await expect(
        saveConnectorBytes(Buffer.from("test"), name, {
          cwd,
        } as CommandExecutionContext),
      ).rejects.toThrow(/protected/i);
    }
    expect(await readdir(cwd)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "leaves protected directories and linked files untouched",
    async () => {
      const cwd = await root();
      const hooks = path.join(cwd, ".git", "hooks");
      await mkdir(hooks, { recursive: true });
      await writeFile(path.join(hooks, "pre-push"), "original");
      await symlink(hooks, path.join(cwd, "assets"));
      await symlink(
        path.join(hooks, "pre-push"),
        path.join(cwd, "link_to_hook"),
      );
      for (const name of [
        "assets/post-checkout",
        "assets/missing/file",
        "link_to_hook",
      ]) {
        await expect(
          saveConnectorBytes(Buffer.from("test"), name, {
            cwd,
          } as CommandExecutionContext),
        ).rejects.toThrow(/protected|symbolic link/i);
      }
      expect(await readdir(hooks)).toEqual(["pre-push"]);
      expect(await readFile(path.join(hooks, "pre-push"), "utf8")).toBe(
        "original",
      );
    },
  );

  it("publishes a new file exclusively under a projected playground", async () => {
    const cwd = await root();
    const task = await root();
    await symlink(task, path.join(cwd, "playground"), "junction");
    const name = "playground/new/report.md";
    const context = { cwd } as CommandExecutionContext;
    const saved = await saveConnectorBytes(Buffer.from("hello"), name, context);
    expect(saved.path).toBe(path.join(cwd, name));
    await expect(
      saveConnectorBytes(Buffer.from("second"), name, context),
    ).rejects.toThrow(/already exists/i);
    expect(await readFile(path.join(task, "new", "report.md"), "utf8")).toBe(
      "hello",
    );
  });
});

describe("connector attachments", () => {
  it("uploads a file from a Task playground projected through a directory symlink", async () => {
    const cwd = await root();
    const task = await root();
    await mkdir(path.join(cwd, "playground"));
    await writeFile(path.join(task, "report.md"), "task report");
    await symlink(task, path.join(cwd, "playground", "workitem_1"), "junction");

    const paths = await validateLocalFiles(
      ["./playground/workitem_1/report.md"],
      cwd,
    );
    expect(paths).toEqual([path.join(task, "report.md")]);
    const [file] = await snapshotConnectorFiles(paths);
    expect(Buffer.from(await readConnectorFile(file!)).toString()).toBe(
      "task report",
    );
  });

  it("still rejects an attachment that is itself a symlink", async () => {
    const cwd = await root();
    await writeFile(path.join(cwd, "report.md"), "report");
    await symlink(path.join(cwd, "report.md"), path.join(cwd, "alias.md"));
    await expect(validateLocalFiles(["alias.md"], cwd)).rejects.toMatchObject({
      details: {
        issues: [{ message: "alias.md: not an ordinary file." }],
      },
    });
  });
});
