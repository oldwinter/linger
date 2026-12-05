import { linkSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
  readPrivateFile,
} from "./private-files.js";

const failure = vi.hoisted(() => ({
  stage: undefined as "write" | "sync" | undefined,
  error: Object.assign(new Error("Private write failed"), { code: "ENOSPC" }),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (args[1] === "wx" && failure.stage === "write") {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
          await write("partial private contents");
          throw failure.error;
        });
      } else if (args[1] === "wx" && failure.stage === "sync") {
        vi.spyOn(handle, "sync").mockRejectedValueOnce(failure.error);
      }
      return handle;
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  failure.stage = undefined;
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it.each(["write", "sync"] as const)(
  "removes a temporary private file after a %s failure and permits retry",
  async (stage) => {
    const root = await mkdtemp(path.join(tmpdir(), "linger-private-write-"));
    roots.push(root);
    const file = path.join(root, "settings.json");
    await writeFile(file, "previous private contents", { mode: 0o600 });

    failure.stage = stage;
    await expect(atomicPrivate(file, "new private contents")).rejects.toBe(
      failure.error,
    );
    expect(await readFile(file, "utf8")).toBe("previous private contents");
    expect(await readdir(root)).toEqual(["settings.json"]);

    failure.stage = undefined;
    await atomicPrivate(file, "new private contents");
    expect(await readFile(file, "utf8")).toBe("new private contents");
    expect(await readdir(root)).toEqual(["settings.json"]);
  },
);

(process.platform === "win32" ? it.skip : it)(
  "rejects symlinked or non-private paths when reading private files and hardening directories",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "linger-private-fd-"));
    roots.push(root);
    const target = path.join(root, "target.json");
    const link = path.join(root, "link.json");
    await writeFile(target, "secret", { mode: 0o600 });
    await symlink(target, link);
    await expect(readPrivate(link)).rejects.toThrow(
      "Instance settings must be private owned files",
    );

    const worldReadable = path.join(root, "public.json");
    await writeFile(worldReadable, "public", { mode: 0o644 });
    await chmod(worldReadable, 0o644);
    await expect(readPrivate(worldReadable)).rejects.toThrow(
      "Instance settings must be private owned files",
    );

    const sub = path.join(root, "sub");
    await mkdir(sub, { mode: 0o755 });
    await chmod(sub, 0o755);
    await expect(readPrivate(sub)).rejects.toThrow(
      "Instance settings must be private owned files",
    );
    await privateDirectory(sub);
    expect((await stat(sub)).mode & 0o777).toBe(0o700);

    const dirLink = path.join(root, "sub-link");
    await symlink(sub, dirLink);
    await expect(privateDirectory(dirLink)).rejects.toThrow(
      "Instance directory must be an owned directory",
    );

    // Trailing separators must not cause POSIX open(..., O_NOFOLLOW) to traverse
    // a symlinked directory and chmod its target.
    const realTarget = path.join(root, "real-target");
    await mkdir(realTarget, { mode: 0o755 });
    await chmod(realTarget, 0o755);
    const trailingLink = path.join(root, "trailing-link");
    await symlink(realTarget, trailingLink);
    await expect(privateDirectory(`${trailingLink}/`)).rejects.toThrow(
      "Instance directory must be an owned directory",
    );
    await expect(privateDirectory(`${trailingLink}///`)).rejects.toThrow(
      "Instance directory must be an owned directory",
    );
    await expect(privateDirectory(`${trailingLink}/.`)).rejects.toThrow(
      "Instance directory must be an owned directory",
    );
    expect((await stat(realTarget)).mode & 0o777).toBe(0o755);

    // Unix domain sockets must map to the configured invalidMessage rather than
    // leaking raw OS/libuv errors.
    const sockPath = path.join(root, "private.sock");
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => resolve());
    });
    try {
      await expect(readPrivate(sockPath)).rejects.toThrow(
        "Instance settings must be private owned files",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Hard-linked private files (nlink > 1) and oversized reads must be rejected.
    const regular = path.join(root, "secret.txt");
    await writeFile(regular, "top-secret-value", { mode: 0o600 });
    await expect(
      readPrivateFile(regular, {
        maxBytes: 4,
        invalidMessage: "Oversized private file",
      }),
    ).rejects.toThrow("Oversized private file");

    const hardLink = path.join(root, "secret-link.txt");
    linkSync(regular, hardLink);
    await expect(readPrivate(regular)).rejects.toThrow(
      "Instance settings must be private owned files",
    );
    await rm(hardLink, { force: true });
  },
);
