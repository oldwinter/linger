import {
  closeSync,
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
import { describe, expect, it } from "vitest";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreWorktreeService } from "./worktree-service.js";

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

  it("rejects sensitive files, escaping links and invalid or oversized slices", async () => {
    await withWorkspace(async (root, service) => {
      const range = { startLine: 1, lineCount: 1 };
      const read = (file: string) =>
        service.inspectFile(root, file, undefined, range);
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
          await service.inspectFile(root, "file", undefined, invalid),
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
        let samples = 0;
        const sample = () => {
          const { rss, heapUsed } = process.memoryUsage();
          peakRSS = Math.max(peakRSS, rss);
          peakHeap = Math.max(peakHeap, heapUsed);
          samples++;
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
        process.stdout.write(
          JSON.stringify({
            mib,
            startLine,
            samples,
            peakRSS,
            rssDelta,
            peakHeap,
            heapDelta,
          }) + "\n",
        );
        expect(rssDelta).toBeLessThan(32 * 1024 * 1024);
        expect(heapDelta).toBeLessThan(16 * 1024 * 1024);
      });
    },
    30000,
  );
});
