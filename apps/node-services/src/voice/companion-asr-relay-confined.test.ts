import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildCompanionLocalAsrRelayUrl,
  handleCompanionLocalAsrRequest,
} from "./companion-asr-relay.js";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-asr-confined-"));
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({ service: "voice-test", write: () => undefined });
}

function makeAsrRequest(token: string): Request {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(Buffer.from("RIFF0000WAVEfmt ", "ascii"))], {
      type: "audio/wav",
    }),
    "clip.wav",
  );
  form.append("model", "default");
  form.append("response_format", "json");
  return new Request(
    buildCompanionLocalAsrRelayUrl("http://127.0.0.1:4319", token),
    { method: "POST", body: form },
  );
}

async function startCaptureAsrServer(): Promise<{
  readonly baseUrl: string;
  readonly authHeaders: Array<string | undefined>;
}> {
  const authHeaders: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    authHeaders.push(req.headers.authorization);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "hello", language: "en" }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${String(port)}`, authHeaders };
}

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "companion-asr-relay key_file POSIX confinement (#3506 sibling)",
  () => {
    it("blocks outside regular key_file, traversal, hardlinks, symlinks, and FIFOs without freezing or leaking secrets", async () => {
      const baseDir = await makeTempDir();
      const outsideDir = path.join(baseDir, "outside-secrets");
      const computerStateDir = path.join(baseDir, "computer-state");
      const localModelsDir = path.join(computerStateDir, "local-models");
      const speechDir = path.join(localModelsDir, "speech");
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.mkdir(speechDir, { recursive: true });

      const outsideSecret = path.join(outsideDir, "git-credentials");
      await fs.writeFile(outsideSecret, "OUTSIDE_SECRET_DO_NOT_EXFIL\n", {
        mode: 0o600,
      });

      const server = await startCaptureAsrServer();

      // 1. speech/runtime.json pointing key_file to outside regular file (nlink=1) sends NO Authorization header.
      await fs.writeFile(
        path.join(speechDir, "runtime.json"),
        JSON.stringify({
          running: true,
          state: "loaded",
          base_url: server.baseUrl,
          key_file: outsideSecret,
        }),
        { mode: 0o600 },
      );
      const outsideRes = await handleCompanionLocalAsrRequest({
        request: makeAsrRequest("cap-tok-1"),
        token: "cap-tok-1",
        environment: { LINGER_COMPUTER_STATE_DIR: computerStateDir },
        logger: silentLogger(),
      });
      expect(outsideRes.status).toBe(200);
      expect(server.authHeaders).toEqual([undefined]);

      // 2. runtime-index.json pointing speech.api_key_file to outside file / traversal / hardlink / symlink / FIFO fails closed fast.
      const hardlinkKey = path.join(speechDir, "hardlink-key");
      const symlinkKey = path.join(speechDir, "symlink-key");
      const fifoKey = path.join(speechDir, "fifo-key");
      await fs.link(outsideSecret, hardlinkKey);
      await fs.symlink(outsideSecret, symlinkKey);
      execFileSync("mkfifo", [fifoKey], { windowsHide: true });

      for (const badKey of [
        outsideSecret,
        path.join(
          localModelsDir,
          "..",
          "..",
          "outside-secrets",
          "git-credentials",
        ),
        hardlinkKey,
        symlinkKey,
        fifoKey,
      ]) {
        server.authHeaders.length = 0;
        await fs.writeFile(
          path.join(localModelsDir, "runtime-index.json"),
          JSON.stringify({
            speech: {
              running: true,
              state: "loaded",
              base_url: server.baseUrl,
              api_key_file: badKey,
            },
          }),
          { mode: 0o600 },
        );
        const start = performance.now();
        const res = await handleCompanionLocalAsrRequest({
          request: makeAsrRequest("cap-tok-2"),
          token: "cap-tok-2",
          environment: { LINGER_COMPUTER_STATE_DIR: computerStateDir },
          logger: silentLogger(),
        });
        expect(performance.now() - start).toBeLessThan(150);
        expect(res.status).toBe(200);
        expect(server.authHeaders).toEqual([undefined]);
      }

      // 3. FIFO runtime-index.json and FIFO speech/runtime.json return 503 fast without blocking event loop.
      await fs.rm(path.join(localModelsDir, "runtime-index.json"), {
        force: true,
      });
      await fs.rm(path.join(speechDir, "runtime.json"), { force: true });
      execFileSync(
        "mkfifo",
        [path.join(localModelsDir, "runtime-index.json")],
        {
          windowsHide: true,
        },
      );
      execFileSync("mkfifo", [path.join(speechDir, "runtime.json")], {
        windowsHide: true,
      });
      const fifoStart = performance.now();
      const fifoRes = await handleCompanionLocalAsrRequest({
        request: makeAsrRequest("cap-tok-3"),
        token: "cap-tok-3",
        environment: { LINGER_COMPUTER_STATE_DIR: computerStateDir },
        logger: silentLogger(),
      });
      expect(performance.now() - fifoStart).toBeLessThan(100);
      expect(fifoRes.status).toBe(503);

      // 4. Benign runtime-index.json referencing nested speech/api-key succeeds with Bearer auth.
      await fs.rm(path.join(localModelsDir, "runtime-index.json"), {
        force: true,
      });
      const legitKey = path.join(speechDir, "api-key");
      await fs.writeFile(legitKey, "legit-speech-sidecar-key\n", {
        mode: 0o600,
      });
      await fs.writeFile(
        path.join(localModelsDir, "runtime-index.json"),
        JSON.stringify({
          speech: {
            running: true,
            state: "loaded",
            base_url: server.baseUrl,
            api_key_file: legitKey,
          },
        }),
        { mode: 0o600 },
      );
      server.authHeaders.length = 0;
      const okRes = await handleCompanionLocalAsrRequest({
        request: makeAsrRequest("cap-tok-4"),
        token: "cap-tok-4",
        environment: { LINGER_COMPUTER_STATE_DIR: computerStateDir },
        logger: silentLogger(),
      });
      expect(okRes.status).toBe(200);
      expect(server.authHeaders).toEqual(["Bearer legit-speech-sidecar-key"]);
    });
  },
);
