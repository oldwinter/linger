import { execFileSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

// Preserve fs.read's custom promisify symbols while forcing real short reads.
const io = vi.hoisted(() => ({
  onRead: undefined as ((fd: number) => void) | undefined,
  limit: undefined as number | undefined,
  onClose: undefined as ((fd: number) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    read: new Proxy(fs.read, {
      apply(target, receiver, args) {
        io.onRead?.(args[0]);
        if (io.limit) args[3] = Math.min(args[3], io.limit);
        return Reflect.apply(target, receiver, args);
      },
    }),
    closeSync(fd: number) {
      fs.closeSync(fd);
      io.onClose?.(fd);
    },
  };
});

async function withWorkspace(
  test: (root: string, service: HerdrCoreWorktreeService) => Promise<void>,
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "herdr-lines-"));
  try {
    await test(
      root,
      new HerdrCoreWorktreeService({ stateDir: path.join(root, "state") }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("local worktree line ranges", () => {
  it.each([
    ["", 1, 1, "", 0, false],
    ["a\nb\n", 3, 2, "", 0, false],
    ["a\nb", 4, 2, "", 0, false],
    ["a\nb", 2, 1, "b", 1, false],
    ["a\nb\n", 2, 1, "b\n", 1, false],
    ["a\nb\n", 1, 1, "a\n", 1, true],
    ["a\r\n\r\nb\r\nc", 2, 2, "\r\nb\r\n", 2, true],
    ["a\n\nb", 2, 5, "\nb", 2, false],
    ["\n\n", 1, 1, "\n", 1, true],
    ["x".repeat(65535) + "\r\nlast", 1, 1, "x".repeat(65535) + "\r\n", 1, true],
    ["x".repeat(65535) + "\n", 1, 1, "x".repeat(65535) + "\n", 1, false],
    ["x".repeat(65535) + "\ny", 1, 1, "x".repeat(65535) + "\n", 1, true],
  ] as const)(
    "preserves exact bytes and EOF metadata (case %#)",
    async (text, startLine, lineCount, content, returnedLines, hasMore) => {
      await withWorkspace(async (root, service) => {
        writeFileSync(path.join(root, "file"), text);
        expect(
          await service.inspectFile(root, "file", undefined, {
            startLine,
            lineCount,
          }),
        ).toMatchObject({
          ok: true,
          data: {
            content,
            startLine,
            endLine: startLine + returnedLines - 1,
            returnedLines,
            line_count: returnedLines,
            hasMore,
          },
        });
      });
    },
  );

  it("decodes a split UTF-8 character and preserves local bridge access checks", async () => {
    await withWorkspace(async (root, service) => {
      const prefix = "x".repeat(65533) + "\n";
      const line = "a\u4e2d\u6587\r\n";
      writeFileSync(path.join(root, "file"), prefix + line + "last");
      const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
      const port = await bridge.start();
      try {
        const url = `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(root)}&rel_path=file`;
        const headers = { authorization: `Bearer ${bridge.token()}` };
        const range = url + "&start_line=2&line_count=1";
        expect((await fetch(range)).status).toBe(401);
        const response = await fetch(range, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          content: line,
          startLine: 2,
          endLine: 2,
          returnedLines: 1,
          hasMore: true,
        });
        expect((await fetch(url + "&line_count=0", { headers })).status).toBe(
          400,
        );
        const legacy = await fetch(url, { headers });
        expect(await legacy.json()).not.toHaveProperty("startLine");
        expect(readFileSync(path.join(root, "file"), "utf8")).toBe(
          prefix + line + "last",
        );
      } finally {
        await bridge.stop();
      }
    });
  });

  it("accepts decimal ranges with either default and reports oversized lines over HTTP", async () => {
    await withWorkspace(async (root, service) => {
      writeFileSync(path.join(root, "file"), "first\n" + "line\n".repeat(201));
      const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
      const port = await bridge.start();
      try {
        const request = (query: string) =>
          fetch(
            `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(root)}&rel_path=file&${query}`,
            { headers: { authorization: `Bearer ${bridge.token()}` } },
          );
        expect(await (await request("start_line=2")).json()).toMatchObject({
          startLine: 2,
          endLine: 201,
          returnedLines: 200,
          hasMore: true,
        });
        expect(await (await request("line_count=1")).json()).toMatchObject({
          startLine: 1,
          endLine: 1,
          content: "first\n",
          hasMore: true,
        });
        for (const key of ["start_line", "line_count"]) {
          for (const value of [
            "0x10",
            "1e2",
            "%2B1",
            "01",
            "1234567890123456",
            "",
          ]) {
            const invalid = await request(`${key}=${value}`);
            expect(invalid.status).toBe(400);
            expect(await invalid.json()).toMatchObject({
              error: { code: "INVALID_RANGE" },
            });
          }
        }
        writeFileSync(path.join(root, "file"), "x".repeat(300000));
        const oversized = await request("line_count=1");
        expect(oversized.status).toBe(413);
        expect(await oversized.json()).toMatchObject({
          error: { code: "RANGE_TOO_LARGE" },
        });
      } finally {
        await bridge.stop();
      }
    });
  });

  it("cancels a pending bridge read when the client disconnects", async () => {
    await withWorkspace(async (root, service) => {
      let signal: AbortSignal | undefined;
      vi.spyOn(service, "inspectFile").mockImplementationOnce(
        (_root, _path, _max, _range, readSignal) => {
          signal = readSignal;
          return new Promise((resolve) =>
            readSignal?.addEventListener(
              "abort",
              () =>
                resolve({
                  ok: false,
                  status: 408,
                  code: "READ_ABORTED",
                  message: "Canceled",
                }),
              { once: true },
            ),
          );
        },
      );
      const bridge = new HerdrCoreLocalBridge({ worktreeService: service });
      const port = await bridge.start();
      const client = new AbortController();
      try {
        const request = fetch(
          `http://127.0.0.1:${port}/herdr-core/worktrees/file?path=${encodeURIComponent(root)}&rel_path=file&line_count=1`,
          {
            headers: { authorization: `Bearer ${bridge.token()}` },
            signal: client.signal,
          },
        );
        await vi.waitFor(() => expect(signal?.aborted).toBe(false));
        client.abort();
        await expect(request).rejects.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      } finally {
        await bridge.stop();
      }
    });
  });

  it("stops after the pending read and closes the descriptor even if close reports an error", async () => {
    await withWorkspace(async (root, service) => {
      writeFileSync(path.join(root, "file"), "x".repeat(262144));
      const controller = new AbortController();
      const read = () =>
        service.inspectFile(
          root,
          "file",
          undefined,
          { startLine: 2, lineCount: 1 },
          controller.signal,
        );
      const reads: number[] = [];
      const closed: number[] = [];
      io.onRead = (fd) => reads.push(fd);
      io.onClose = (fd) => {
        closed.push(fd);
        throw new Error("close error");
      };
      try {
        const pending = read();
        controller.abort();
        expect(await pending).toMatchObject({
          ok: false,
          code: "READ_ABORTED",
        });
        expect(await read()).toMatchObject({ ok: false, code: "READ_ABORTED" });
        expect(reads).toHaveLength(1);
        expect(closed).toEqual(reads);
        expect(() => fstatSync(reads[0]!)).toThrow(/EBADF/u);
      } finally {
        io.onRead = undefined;
        io.onClose = undefined;
      }
    });
  });

  it.each([
    ["a\nb\0c", 3],
    ["ab\n\0c", 1],
  ] as const)(
    "discards previously counted lines on a binary second read (case %#)",
    async (bytes, lineCount) => {
      await withWorkspace(async (root, service) => {
        writeFileSync(path.join(root, "file"), bytes);
        io.limit = 3;
        try {
          expect(
            await service.inspectFile(root, "file", undefined, {
              startLine: 1,
              lineCount,
            }),
          ).toMatchObject({
            ok: true,
            data: {
              is_binary: true,
              content: "",
              returnedLines: 0,
              line_count: 0,
              endLine: 0,
              hasMore: false,
            },
          });
        } finally {
          io.limit = undefined;
        }
      });
    },
  );

  it("rejects sensitive files, escaping links and invalid or oversized slices", async () => {
    await withWorkspace(async (root, service) => {
      const range = { startLine: 1, lineCount: 1 };
      const read = (file: string) =>
        service.inspectFile(root, file, undefined, range);
      mkdirSync(path.join(root, "folder"));
      expect(await read("folder")).toMatchObject({
        ok: false,
        status: 400,
        code: "NOT_A_FILE",
      });
      if (process.platform !== "win32") {
        execFileSync("mkfifo", [path.join(root, "fifo")]);
        expect(await read("fifo")).toMatchObject({
          ok: false,
          status: 400,
          code: "NOT_A_FILE",
        });
      }
      writeFileSync(path.join(root, ".env"), "private");
      expect(await read(".env")).toMatchObject({ ok: false, status: 403 });
      if (process.platform !== "win32") {
        await withWorkspace(async (outside) => {
          writeFileSync(path.join(outside, "file"), "private");
          symlinkSync(path.join(outside, "file"), path.join(root, "escape"));
          expect(await read("escape")).toMatchObject({
            ok: false,
            code: "PATH_OUTSIDE_WORKSPACE",
          });
        });
      }
      writeFileSync(path.join(root, "file"), "x".repeat(300000) + "\nlast");
      expect(await read("file")).toMatchObject({ ok: false, status: 413 });
      expect(
        await service.inspectFile(root, "file", 1024, {
          startLine: 2,
          lineCount: 1,
        }),
      ).toMatchObject({ ok: true, data: { content: "last", hasMore: false } });
      for (const invalid of [
        { startLine: -1, lineCount: 1 },
        { startLine: 1, lineCount: 10001 },
        { startLine: 1.5, lineCount: 2 },
      ]) {
        expect(
          await service.inspectFile(root, "missing", undefined, invalid),
        ).toMatchObject({ ok: false, status: 400 });
      }
      writeFileSync(path.join(root, "file"), "\0\ntext");
      expect(
        await service.inspectFile(root, "file", undefined, {
          startLine: 2,
          lineCount: 1,
        }),
      ).toMatchObject({
        ok: true,
        data: { is_binary: true, content: "", returnedLines: 0 },
      });
    });
  });

  it.each([32, 384])(
    "reads only 200 middle lines of a %i MiB file with bounded memory",
    async (mib) => {
      await withWorkspace(async (root, service) => {
        const file = path.join(root, "large.txt");
        const line = (n: number) => String(n).padEnd(1023, ".") + "\n";
        const buffer = Buffer.from(line(0).repeat(1024));
        const fd = openSync(file, "w");
        try {
          for (let block = 0; block < mib; block++) {
            for (let i = 0; i < 1024; i++) {
              buffer.write(String(block * 1024 + i + 1), i * 1024);
            }
            expect(writeSync(fd, buffer)).toBe(buffer.length);
          }
        } finally {
          closeSync(fd);
        }
        const startLine = mib * 512 + 1;
        const content = Array.from({ length: 200 }, (_, i) =>
          line(startLine + i),
        ).join("");
        const before = process.memoryUsage();
        let peakRSS = before.rss;
        let peakHeap = before.heapUsed;
        const sample = () => {
          const { rss, heapUsed } = process.memoryUsage();
          peakRSS = Math.max(peakRSS, rss);
          peakHeap = Math.max(peakHeap, heapUsed);
        };
        const timer = setInterval(sample, 1);
        try {
          const result = await service.inspectFile(
            root,
            "large.txt",
            undefined,
            { startLine, lineCount: 200 },
          );
          sample();
          expect(result).toMatchObject({
            ok: true,
            data: {
              size_bytes: mib * 1024 * 1024,
              content,
              startLine,
              endLine: startLine + 199,
              returnedLines: 200,
              hasMore: true,
            },
          });
        } finally {
          clearInterval(timer);
        }
        const rssDelta = peakRSS - before.rss;
        const heapDelta = peakHeap - before.heapUsed;
        expect(rssDelta).toBeLessThan(32 * 1024 * 1024);
        expect(heapDelta).toBeLessThan(16 * 1024 * 1024);
      });
    },
    30000,
  );
});
