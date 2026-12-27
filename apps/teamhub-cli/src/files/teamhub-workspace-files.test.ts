import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  readdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";
import { replaceHostFile } from "./host-file-system.js";
import {
  createHostTeamHubWorkingCopyStateFiles,
  createHostTeamHubWorkspaceFiles,
} from "./teamhub-workspace-files.js";

const RECORD = `${"b".repeat(64)}.json`;

vi.mock("./host-file-system.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./host-file-system.js")>();
  return { ...actual, replaceHostFile: vi.fn(actual.replaceHostFile) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});
const actualHostFS = await vi.importActual<
  typeof import("./host-file-system.js")
>("./host-file-system.js");
const actualFS =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const platform = process.platform;
const roots: string[] = [];
const activeLocks = new Set<{
  close(force?: boolean): Promise<number | null>;
}>();
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
  vi.mocked(replaceHostFile)
    .mockReset()
    .mockImplementation(actualHostFS.replaceHostFile);
  vi.mocked(fs.open).mockReset().mockImplementation(actualFS.open);
  vi.mocked(fs.rename).mockReset().mockImplementation(actualFS.rename);
  await Promise.all(
    [...activeLocks].map((lock) => lock.close(true).catch(() => null)),
  );
  activeLocks.clear();
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      }),
    ),
  );
});
async function fixture(runtimeWorkspacePath?: string) {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "teamhub-native-files-")),
  );
  roots.push(root);
  const workspace = path.join(root, "Café space");
  await mkdir(workspace);
  const input = {
    workspacePath: workspace,
    runtimeWorkspacePath: runtimeWorkspacePath ?? workspace,
    readOnlyPaths: ["documents"],
    signal: new AbortController().signal,
  };
  return {
    root,
    workspace,
    input,
    files: createHostTeamHubWorkspaceFiles(input),
  };
}

describe("native TeamHub workspace paths", () => {
  it.each([
    "C:\\Runtime work\\Agentür",
    "\\\\server\\share\\Agentür",
    "C:\\",
    "C:\\Runtime work\\Agentür\\",
  ])("normalizes native Windows paths under %s", async (root) => {
    const f = await fixture(root);
    expect(f.files.normalize(path.win32.join(root, "Résumé result.txt"))).toBe(
      "Résumé result.txt",
    );
    expect(
      f.files.normalize(
        `${root.toLowerCase().replaceAll("\\", "/").replace(/\/$/u, "")}/Résumé result.txt`,
      ),
    ).toBe("Résumé result.txt");
    expect(() =>
      f.files.normalize(`${root.replace(/[\\/]$/u, "")}-outside\\secret`),
    ).toThrow();
    await f.files.install(
      "Résumé result.txt",
      Buffer.from("published bytes"),
      null,
    );
    expect(await f.files.read("Résumé result.txt")).toMatchObject({
      sha256: sha("published bytes"),
    });
  });

  it.each([
    "..\\secret",
    "folder\\..\\secret",
    ".TEAMHUB\\state.json",
    ".AGENTS\\private",
    "DOCUMENTS\\draft",
    "report.txt:private",
    "report.txt.",
    "folder \\report",
    "NUL",
    "CON.txt",
    "CON .txt",
    "CONIN$",
    "COM1.log",
    "COM\u00b9.log",
    "name?",
    "folder\\\\file",
  ])("rejects Windows aliases and traversal %s", async (relative) => {
    const f = await fixture("C:\\workspace");
    expect(() => f.files.normalize(`C:\\workspace\\${relative}`)).toThrow();
  });

  it("keeps writable mappings authoritative across Windows separator and case variants", async () => {
    const f = await fixture("C:\\workspace");
    const source = path.join(f.root, "playground");
    await mkdir(source);
    await symlink(f.root, path.join(f.workspace, "Playground"), "junction");
    const files = createHostTeamHubWorkspaceFiles({
      ...f.input,
      writableMappings: [{ relativePath: "playground", sourcePath: source }],
    });
    await files.install(
      files.normalize("c:/workspace/Playground/result.txt"),
      Buffer.from("mapped"),
      null,
    );
    expect(await readFile(path.join(source, "result.txt"), "utf8")).toBe(
      "mapped",
    );
  });

  it("installs, replaces and persists working-copy records on the native filesystem", async () => {
    const f = await fixture();
    const relative = f.files.normalize(
      path.join(f.workspace, "Résumé result.txt"),
    );
    await f.files.install(relative, Buffer.from("first"), null);
    await f.files.install(relative, Buffer.from("second"), sha("first"));
    expect(await f.files.read(relative)).toMatchObject({
      content: Buffer.from("second"),
    });
    await expect(
      f.files.install(relative, Buffer.from("third"), sha("first")),
    ).rejects.toMatchObject({ code: "file_changed" });
    const state = createHostTeamHubWorkingCopyStateFiles({
      ...f.input,
      namespace: "fixture",
    });
    await state.write(RECORD, Buffer.from('{"operation_id":"fixture"}'));
    expect(Buffer.from((await state.read(RECORD, 4096))!).toString()).toBe(
      '{"operation_id":"fixture"}',
    );
    expect(await state.read(`${"c".repeat(64)}.json`, 4096)).toBeNull();
  });

  it("rejects recovery hard links and workspace directory links", async () => {
    const f = await fixture();
    const outside = path.join(f.root, "outside.txt");
    await writeFile(outside, "outside");
    const state = createHostTeamHubWorkingCopyStateFiles({
      ...f.input,
      namespace: "fixture",
    });
    await state.ensure();
    await link(outside, path.join(state.key, RECORD));
    await expect(state.read(RECORD, 4096)).rejects.toMatchObject({
      code: "state_unavailable",
    });
    await symlink(f.root, path.join(f.workspace, "escape"), "junction");
    await expect(f.files.read("escape/outside.txt")).rejects.toMatchObject({
      code: "invalid_path",
    });
    await expect(
      f.files.install("escape/new.txt", Buffer.from("bad"), null),
    ).rejects.toMatchObject({ code: "invalid_path" });
  });

  it("rejects a linked metadata directory", async () => {
    const f = await fixture();
    await symlink(f.root, path.join(f.workspace, ".teamhub"), "junction");
    const state = createHostTeamHubWorkingCopyStateFiles({ ...f.input });
    await expect(state.ensure()).rejects.toMatchObject({
      code: "state_unavailable",
    });
  });

  it.each(["EBUSY", "EACCES", "EPERM"])(
    "recovers a short Windows read lock (%s)",
    async (code) => {
      const f = await fixture();
      const target = path.join(f.workspace, "book.xlsx");
      await writeFile(target, "first");
      Object.defineProperty(process, "platform", { value: "win32" });
      let locked = true;
      vi.mocked(fs.open).mockImplementation(async (...args) => {
        if (args[0] === target && locked) {
          locked = false;
          throw Object.assign(new Error("sharing violation"), { code });
        }
        return actualFS.open(...args);
      });
      await f.files.install("book.xlsx", Buffer.from("second"), sha("first"));
      expect(await readFile(target, "utf8")).toBe("second");
      expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
    },
  );

  it("reports a persistent Windows read lock without leaving temporary files", async () => {
    const f = await fixture();
    const target = path.join(f.workspace, "book.xlsx");
    await writeFile(target, "first");
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (args[0] === target)
        throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
      return actualFS.open(...args);
    });
    let clock = 0;
    let retries = 0;
    vi.mocked(replaceHostFile).mockImplementationOnce(
      (source, destination, beforeReplace) =>
        actualHostFS.replaceHostFile(source, destination, beforeReplace, {
          sleep: async (ms) => {
            retries += 1;
            clock += ms;
          },
          now: () => clock,
        }),
    );
    await expect(
      f.files.install("book.xlsx", Buffer.from("second"), sha("first")),
    ).rejects.toMatchObject({ code: "file_in_use" });
    expect(retries).toBeGreaterThan(2);
    expect(await readFile(target, "utf8")).toBe("first");
    expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
  });

  it("preserves an edit made while a Windows read lock clears", async () => {
    const f = await fixture();
    const target = path.join(f.workspace, "book.xlsx");
    await writeFile(target, "first");
    Object.defineProperty(process, "platform", { value: "win32" });
    let locked = true;
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (args[0] === target && locked) {
        locked = false;
        await writeFile(target, "local edit");
        throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
      }
      return actualFS.open(...args);
    });
    await expect(
      f.files.install("book.xlsx", Buffer.from("second"), sha("first")),
    ).rejects.toMatchObject({ code: "file_changed" });
    expect(await readFile(target, "utf8")).toBe("local edit");
    expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
  });

  it("rechecks the expected SHA after a Windows replacement lock", async () => {
    const f = await fixture();
    const target = path.join(f.workspace, "book.xlsx");
    await writeFile(target, "first");
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(fs.rename).mockImplementationOnce(async () => {
      await writeFile(target, "local edit");
      throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    });
    await expect(
      f.files.install("book.xlsx", Buffer.from("second"), sha("first")),
    ).rejects.toMatchObject({ code: "file_changed" });
    expect(await readFile(target, "utf8")).toBe("local edit");
    expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
  });

  it.runIf(process.platform === "win32")(
    "recovers when a real exclusive Windows lock closes",
    async () => {
      const f = await fixture();
      const target = path.join(f.workspace, "book.xlsx");
      await writeFile(target, "first");
      let retries = 0;
      let exitCode: number | null;
      const lock = await holdExclusiveWindowsFile(target);
      vi.mocked(replaceHostFile).mockImplementationOnce(
        (source, destination, beforeReplace) =>
          actualHostFS.replaceHostFile(source, destination, beforeReplace, {
            onRetry: () => {
              retries += 1;
              if (retries === 1) lock.release();
            },
          }),
      );
      try {
        await f.files.install("book.xlsx", Buffer.from("second"), sha("first"));
      } finally {
        exitCode = await lock.close();
      }
      expect(retries).toBeGreaterThanOrEqual(1);
      expect(exitCode).toBe(0);
      expect(await readFile(target, "utf8")).toBe("second");
      expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
    },
    20_000,
  );

  it.runIf(process.platform === "win32")(
    "reports file_in_use while a real exclusive Windows lock stays open",
    async () => {
      const f = await fixture();
      const target = path.join(f.workspace, "book.xlsx");
      await writeFile(target, "first");
      let exitCode: number | null;
      const lock = await holdExclusiveWindowsFile(target);
      try {
        await expect(
          f.files.install("book.xlsx", Buffer.from("second"), sha("first")),
        ).rejects.toMatchObject({
          code: "file_in_use",
        });
      } finally {
        exitCode = await lock.close();
      }
      expect(exitCode).toBe(0);
      expect(await readFile(target, "utf8")).toBe("first");
      expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
    },
    20_000,
  );

  it("reports a Windows target that stays open in another program", async () => {
    const f = await fixture();
    await f.files.install("book.xlsx", Buffer.from("first"), null);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.mocked(replaceHostFile).mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "EBUSY" }),
    );
    try {
      await expect(
        f.files.install("book.xlsx", Buffer.from("second"), sha("first")),
      ).rejects.toMatchObject({
        code: "file_in_use",
        message: expect.stringContaining("open in another program"),
      });
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expect(await readdir(f.workspace)).toEqual(["book.xlsx"]);
    expect(await readFile(path.join(f.workspace, "book.xlsx"), "utf8")).toBe(
      "first",
    );
  });
});

async function holdExclusiveWindowsFile(target: string) {
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    "$f = [IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', 'None'); " +
    "try { [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } " +
    "finally { $f.Close() }";
  const child = spawn(
    windowsPowerShellPath(process.env),
    windowsPowerShellArguments(script),
    {
      env: { ...windowsPowerShellEnv(process.env), HOLD_PATH: target },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  child.stdin.on("error", () => {
    // The exit handler settles the helper lifecycle.
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  closed.catch(() => {});

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    child.stdin.end("\n");
  };
  const lock = {
    release,
    async close(force = false) {
      activeLocks.delete(lock);
      release();
      if (force) child.kill();
      return closed;
    },
  };
  activeLocks.add(lock);

  try {
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      const cleanup = () => {
        child.stdout.off("data", onData);
        child.off("error", onError);
        child.off("close", onClose);
      };
      const onData = (chunk: string) => {
        stdout += chunk;
        if (
          stdout.includes("\n") &&
          stdout.split(/\r?\n/u).some((line) => line.trim() === "held")
        ) {
          cleanup();
          resolve();
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = (code: number | null) => {
        cleanup();
        reject(
          new Error(
            `Lock holder exited with code ${String(code)} before acquiring ${target}: ${stderr.trim()}`,
          ),
        );
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", onData);
      child.once("error", onError);
      child.once("close", onClose);
    });
  } catch (error) {
    await lock.close(true).catch(() => null);
    throw error;
  }

  return lock;
}
