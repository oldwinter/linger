import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

import { downloadVerified } from "./download.js";

type MirrorBehavior =
  | "ok_full"
  | "ok_range"
  | "ignore_range_200"
  | "drop_midstream"
  | "truncate_eof"
  | "http_500"
  | "http_404"
  | "oversize_stream";

interface Act {
  op: "download";
  m1: MirrorBehavior;
  m2: MirrorBehavior;
  resumable: boolean;
}

interface Reply {
  op: "download";
  ok: boolean;
  error?: string;
}

interface Snap {
  readonly outputExists: boolean;
  readonly partExists: boolean;
  readonly outputMatchesExpected: boolean;
  readonly lastOk: boolean;
  readonly lastError: string | null;
  readonly hadHealthyMirror: boolean;
  readonly healthyMirrorFailed: boolean;
}

const PAYLOAD = new Uint8Array(64);
for (let i = 0; i < PAYLOAD.length; i += 1) {
  PAYLOAD[i] = (i * 7 + 3) & 0xff;
}
const DIGEST = createHash("sha256").update(PAYLOAD).digest("hex");
const MAX_BYTES = 80;
const URL_M1 = "https://mirror1.example.com/pkg.bin";
const URL_M2 = "https://mirror2.example.com/pkg.bin";

function makeStream(
  chunks: Uint8Array[],
  failAfterChunks?: Error,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]!);
        return;
      }
      if (failAfterChunks) {
        controller.error(failAfterChunks);
        return;
      }
      controller.close();
    },
  });
}

function serveBehavior(
  behavior: MirrorBehavior,
  rangeHeader: string | null,
): Response {
  let start = 0;
  if (rangeHeader) {
    const m = /^bytes=(\d+)-$/u.exec(rangeHeader);
    if (m) start = Number(m[1]);
  }
  const rest = PAYLOAD.subarray(Math.min(start, PAYLOAD.length));

  switch (behavior) {
    case "ok_full":
    case "ok_range": {
      if (start > 0 && start >= PAYLOAD.length) {
        return new Response(null, { status: 416 });
      }
      if (start > 0 && behavior === "ok_range") {
        return new Response(
          makeStream([rest.subarray(0, 16), rest.subarray(16)]),
          {
            status: 206,
            headers: {
              "content-length": String(rest.byteLength),
              "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
            },
          },
        );
      }
      return new Response(
        makeStream([PAYLOAD.subarray(0, 24), PAYLOAD.subarray(24)]),
        {
          status: 200,
          headers: { "content-length": String(PAYLOAD.byteLength) },
        },
      );
    }
    case "ignore_range_200": {
      return new Response(
        makeStream([PAYLOAD.subarray(0, 20), PAYLOAD.subarray(20)]),
        {
          status: 200,
          headers: { "content-length": String(PAYLOAD.byteLength) },
        },
      );
    }
    case "drop_midstream": {
      const slice = rest.subarray(0, Math.min(20, rest.byteLength));
      if (start > 0) {
        return new Response(makeStream([slice], new Error("tcp reset")), {
          status: 206,
          headers: {
            "content-length": String(rest.byteLength),
            "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
          },
        });
      }
      return new Response(
        makeStream([PAYLOAD.subarray(0, 20)], new Error("tcp reset")),
        {
          status: 200,
          headers: { "content-length": String(PAYLOAD.byteLength) },
        },
      );
    }
    case "truncate_eof": {
      // Sends fewer bytes than Content-Length, then closes cleanly.
      const slice = rest.subarray(0, Math.min(16, rest.byteLength));
      if (start > 0) {
        return new Response(makeStream([slice]), {
          status: 206,
          headers: {
            "content-length": String(rest.byteLength),
            "content-range": `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
          },
        });
      }
      return new Response(makeStream([PAYLOAD.subarray(0, 16)]), {
        status: 200,
        headers: { "content-length": String(PAYLOAD.byteLength) },
      });
    }
    case "http_500":
      return new Response("err", { status: 500 });
    case "http_404":
      return new Response("not found", { status: 404 });
    case "oversize_stream": {
      // Corrupt/bad mirror streaming more than maxBytes without content-length
      const bad1 = new Uint8Array(50).fill(0xaa);
      const bad2 = new Uint8Array(50).fill(0xbb);
      return new Response(makeStream([bad1, bad2]), { status: 200 });
    }
  }
}

class DownloadHarness {
  readonly dir: string;
  readonly output: string;
  readonly partPath: string;
  lastOk = false;
  lastError: string | null = null;
  hadHealthyMirror = false;
  healthyMirrorFailed = false;
  constructor(baseDir: string) {
    this.dir = mkdtempSync(path.join(baseDir, "dl-"));
    this.output = path.join(this.dir, "pkg.bin");
    this.partPath = `${this.output}.part`;
  }

  async perform(a: Act): Promise<Reply> {
    if (existsSync(this.output)) rmSync(this.output, { force: true });
    const ac = new AbortController();
    const isHealthy = (b: MirrorBehavior) =>
      b === "ok_full" || b === "ok_range" || b === "ignore_range_200";
    this.hadHealthyMirror = isHealthy(a.m1) || isHealthy(a.m2);

    const fetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      const behavior = url === URL_M1 ? a.m1 : a.m2;
      return serveBehavior(behavior, range);
    };

    try {
      await downloadVerified(
        {
          url: URL_M1,
          mirrors: [URL_M2],
          output: this.output,
          algorithm: "sha256",
          digest: DIGEST,
          maxBytes: MAX_BYTES,
          signal: ac.signal,
          resumable: a.resumable,
        },
        fetcher,
        {
          attempts: 2,
          retryDelayMs: 1,
          idleTimeoutMs: 500,
        },
      );
      this.lastOk = true;
      this.lastError = null;
      this.healthyMirrorFailed = false;
      return { op: "download", ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastOk = false;
      this.lastError = msg;
      // If a healthy mirror is available AND we did not start with a corrupt
      // partial file from an earlier non-healthy mirror? Wait: even if an earlier
      // call failed with oversize_stream, a subsequent call with a healthy mirror
      // should not be poisoned by corrupt bytes!
      if (this.hadHealthyMirror) {
        this.healthyMirrorFailed = true;
      }
      return { op: "download", ok: false, error: msg };
    }
  }

  observe(): Snap {
    const outputExists = existsSync(this.output);
    const partExists = existsSync(this.partPath);
    let outputMatchesExpected = true;
    if (outputExists) {
      const got = readFileSync(this.output);
      outputMatchesExpected =
        got.byteLength === PAYLOAD.byteLength &&
        got.every((b, idx) => b === PAYLOAD[idx]);
    }
    return {
      outputExists,
      partExists,
      outputMatchesExpected,
      lastOk: this.lastOk,
      lastError: this.lastError,
      hadHealthyMirror: this.hadHealthyMirror,
      healthyMirrorFailed: this.healthyMirrorFailed,
    };
  }

  close(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const dlHost = host<DownloadHarness, Act, Reply, Snap>({
  open: (ctx) => new DownloadHarness(ctx.dataDir ?? os.tmpdir()),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { dl: typeof dlHost }>({
  id: "download-verified",
  maxSteps: 5,
  hosts: { dl: dlHost },
  choices(): Choice<Act>[] {
    return [
      choice(
        {
          op: "download",
          m1: "drop_midstream",
          m2: "ok_range",
          resumable: true,
        },
        2,
      ),
      choice(
        {
          op: "download",
          m1: "drop_midstream",
          m2: "ignore_range_200",
          resumable: true,
        },
        2,
      ),
      choice(
        { op: "download", m1: "truncate_eof", m2: "ok_range", resumable: true },
        2,
      ),
      choice({
        op: "download",
        m1: "http_500",
        m2: "ok_full",
        resumable: true,
      }),
      choice({
        op: "download",
        m1: "http_404",
        m2: "ok_full",
        resumable: false,
      }),
      choice(
        {
          op: "download",
          m1: "oversize_stream",
          m2: "http_500",
          resumable: true,
        },
        2,
      ),
      choice(
        { op: "download", m1: "ok_range", m2: "ok_full", resumable: true },
        3,
      ),
    ];
  },
  act(w, a) {
    w.hosts.dl.send(a);
  },
  check(w) {
    const s = w.snapshots.dl;
    if (s.lastOk) {
      assert(s.outputExists, "published-output-exists");
      assert(s.outputMatchesExpected, "published-output-matches-digest");
      assert(!s.partExists, "no-part-file-left-after-publish");
    }
    assert(
      !s.healthyMirrorFailed,
      "healthy-mirror-recovers-and-succeeds",
      `download failed despite healthy mirror: ${s.lastError}`,
    );
  },
});
