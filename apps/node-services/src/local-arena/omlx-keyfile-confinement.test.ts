import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { probeLoopbackOmlxAvailability } from "../hybrid-router/omlx-status-probe.js";
import {
  ArenaOmlxDescriptorCache,
  inspectLocalArenaOmlxDescriptor,
  resolveLoopbackOmlxTarget,
} from "./omlx-runtime.js";
import {
  assertLoopbackUrl,
  createLoopbackLlmCaller,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
} from "./types.js";

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = "linger-omlx-keyconf-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
}

async function startCaptureLoopbackServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | undefined;
  }>;
}> {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | undefined;
  }> = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization,
    });
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "mlx-community/Qwen3-8B-4bit", object: "model" }],
        }),
      );
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  openServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${String(port)}`, requests };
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
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "omlx-runtime api_key_file directory confinement (real POSIX, #3506 P1-1)",
  () => {
    it("rejects arbitrary outside regular api_key_file (nlink=1) so zero external secrets leak across loopback probes or chat calls", async () => {
      const baseDir = makeTempDir();
      const outsideSecretsDir = path.join(baseDir, "outside-secrets");
      const stateDir = path.join(baseDir, "local-models");
      const siblingPrefixDir = path.join(baseDir, "local-models-evil");
      mkdirSync(outsideSecretsDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(siblingPrefixDir, { recursive: true });

      const outsideSecretValue = "ghp_OUTSIDE_GIT_CREDENTIALS_SECRET_3506";
      const outsideSecretPath = path.join(outsideSecretsDir, "git-credentials");
      writeFileSync(outsideSecretPath, `${outsideSecretValue}\n`, {
        mode: 0o600,
      });
      const siblingSecretPath = path.join(siblingPrefixDir, "sibling.key");
      writeFileSync(siblingSecretPath, "SIBLING_PREFIX_SPOOF_SECRET\n", {
        mode: 0o600,
      });
      const symlinkSubdir = path.join(stateDir, "escaped-sub");
      symlinkSync(outsideSecretsDir, symlinkSubdir);

      const server = await startCaptureLoopbackServer();
      const descriptorPath = path.join(stateDir, "omlx-runtime.json");

      // Exhaustive list of unconfined/escaped api_key_file candidates:
      // 1. Direct external absolute regular file (nlink=1, 0o600) — the zero-race P1-1 exploit.
      // 2. Sibling prefix-spoofing directory (`local-models-evil`).
      // 3. Lexical `..` traversal escaping `local-models`.
      // 4. Relative filename and relative traversal.
      // 5. Symlink subdirectory inside `local-models` pointing to `outside-secrets`.
      const unconfinedKeyCandidates = [
        outsideSecretPath,
        siblingSecretPath,
        path.join(stateDir, "..", "outside-secrets", "git-credentials"),
        "omlx-api-key",
        "../outside-secrets/git-credentials",
        path.join(symlinkSubdir, "git-credentials"),
      ];

      for (const candidate of unconfinedKeyCandidates) {
        server.requests.length = 0;
        writeFileSync(
          descriptorPath,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: server.baseUrl,
            api_key_file: candidate,
            chat_model: "mlx-community/Qwen3-8B-4bit",
          }),
          { mode: 0o600 },
        );

        const inspected = inspectLocalArenaOmlxDescriptor(
          descriptorPath,
          assertLoopbackUrl,
        );
        expect(inspected.kind).toBe("omlx");
        if (inspected.kind === "omlx") {
          expect(inspected.descriptor.apiKey).toBeUndefined();
        }

        const cache = new ArenaOmlxDescriptorCache({
          assertLoopback: assertLoopbackUrl,
        });
        const target = resolveLoopbackOmlxTarget({
          configuredUrl: new URL(DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL),
          defaultUrl: DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
          descriptorFile: descriptorPath,
          environment: {},
          cache,
          assertLoopback: assertLoopbackUrl,
          normalizeChatUrl: normalizeLoopbackChatCompletionsUrl,
        });
        expect(target.apiKey).toBeUndefined();

        // Probe hits /v1/models/status, /api/status, and /v1/models (3 probes); none may leak an Authorization header.
        await probeLoopbackOmlxAvailability({
          baseRootUrl: server.baseUrl,
          apiKey: target.apiKey,
          descriptorChatModel: target.chatModel,
          probeTimeoutMs: 2_000,
        });
        expect(server.requests.length).toBeGreaterThanOrEqual(3);
        for (const req of server.requests) {
          expect(req.authorization).toBeUndefined();
        }

        // Loopback chat caller also sends zero external credentials.
        const caller = createLoopbackLlmCaller({
          baseUrl: server.baseUrl,
          descriptorFile: descriptorPath,
          environment: {},
          timeoutMs: 2_000,
        });
        const res = await caller({
          modelId: "mlx-community/Qwen3-8B-4bit",
          messages: [{ role: "user", content: "ping" }],
          maxTokens: 16,
        });
        expect(res.content).toBe("ok");
        expect(
          server.requests.every((req) => req.authorization === undefined),
        ).toBe(true);
      }
    });

    it("rejects hardlink, symlink, FIFO, and swapped-parent keyfiles while allowing legitimate same-dir and nested-subdir keyfiles", async () => {
      const baseDir = makeTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const stateDir = path.join(baseDir, "local-models");
      const deploySubdir = path.join(stateDir, "deploy-1");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(deploySubdir, { recursive: true });

      const outsideSecret = path.join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "OUTSIDE_SECRET_NEVER_LEAK\n", {
        mode: 0o600,
      });

      const server = await startCaptureLoopbackServer();
      const descriptorPath = path.join(stateDir, "omlx-runtime.json");

      // 1. Legitimate same-dir keyfile works end-to-end.
      const sameDirKey = path.join(stateDir, "omlx-api-key");
      writeFileSync(sameDirKey, "legit-same-dir-key-1\n", { mode: 0o600 });
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "omlx",
          base_url: server.baseUrl,
          api_key_file: sameDirKey,
          chat_model: "mlx-community/Qwen3-8B-4bit",
        }),
        { mode: 0o600 },
      );

      const cache = new ArenaOmlxDescriptorCache({
        assertLoopback: assertLoopbackUrl,
        refreshIntervalMs: 60_000,
      });
      const sameDirState = cache.readState(descriptorPath);
      expect(sameDirState).toEqual({
        kind: "omlx",
        descriptor: {
          version: 1,
          baseUrl: server.baseUrl,
          apiKey: "legit-same-dir-key-1",
          chatModel: "mlx-community/Qwen3-8B-4bit",
        },
      });

      // Key rotation in place inside the confined directory is detected on subsequent cache reads.
      const rotatedTmp = path.join(stateDir, "omlx-api-key.new");
      writeFileSync(rotatedTmp, "legit-rotated-key-2\n", { mode: 0o600 });
      renameSync(rotatedTmp, sameDirKey);
      const rotatedState = cache.readState(descriptorPath);
      expect(rotatedState.kind).toBe("omlx");
      if (rotatedState.kind === "omlx") {
        expect(rotatedState.descriptor.apiKey).toBe("legit-rotated-key-2");
      }

      // 2. Legitimate nested-subdir keyfile under descriptor's pinned directory works end-to-end.
      const nestedKey = path.join(deploySubdir, "api-key");
      writeFileSync(nestedKey, "legit-nested-subdir-key-3\n", { mode: 0o600 });
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider: "omlx",
          base_url: server.baseUrl,
          api_key_file: nestedKey,
          chat_model: "mlx-community/Qwen3-8B-4bit",
        }),
        { mode: 0o600 },
      );
      const nestedCaller = createLoopbackLlmCaller({
        baseUrl: server.baseUrl,
        descriptorFile: descriptorPath,
        environment: {},
        timeoutMs: 2_000,
      });
      await nestedCaller({
        modelId: "mlx-community/Qwen3-8B-4bit",
        messages: [{ role: "user", content: "hello" }],
        maxTokens: 16,
      });
      expect(
        server.requests.some(
          (r) => r.authorization === "Bearer legit-nested-subdir-key-3",
        ),
      ).toBe(true);

      // 3. Hardlink, symlink, and real mkfifo inside stateDir fail closed fast without FD leaks.
      const hardlinkKey = path.join(stateDir, "hardlink.key");
      const symlinkKey = path.join(stateDir, "symlink.key");
      const fifoKey = path.join(stateDir, "fifo.key");
      linkSync(outsideSecret, hardlinkKey);
      symlinkSync(outsideSecret, symlinkKey);
      execFileSync("mkfifo", [fifoKey], { windowsHide: true });

      const fdsBefore = countOpenFds();
      for (const badKey of [hardlinkKey, symlinkKey, fifoKey]) {
        writeFileSync(
          descriptorPath,
          JSON.stringify({
            version: 1,
            provider: "omlx",
            base_url: server.baseUrl,
            api_key_file: badKey,
          }),
          { mode: 0o600 },
        );
        const start = performance.now();
        const state = inspectLocalArenaOmlxDescriptor(
          descriptorPath,
          assertLoopbackUrl,
        );
        expect(performance.now() - start).toBeLessThan(50);
        expect(state.kind).toBe("omlx");
        if (state.kind === "omlx") {
          expect(state.descriptor.apiKey).toBeUndefined();
        }
      }
      expect(countOpenFds() - fdsBefore).toBe(0);

      // 4. Parent directory swap-out to symlink fails closed on cached descriptor re-read.
      const savedStateDir = path.join(baseDir, "local-models.saved");
      writeFileSync(
        path.join(outsideDir, "omlx-runtime.json"),
        JSON.stringify({
          version: 1,
          provider: "omlx",
          base_url: server.baseUrl,
          api_key: "SWAPPED_PARENT_SECRET",
        }),
        { mode: 0o600 },
      );
      renameSync(stateDir, savedStateDir);
      symlinkSync(outsideDir, stateDir);
      try {
        expect(cache.readState(descriptorPath)).toEqual({ kind: "absent" });
      } finally {
        unlinkSync(stateDir);
        renameSync(savedStateDir, stateDir);
      }
    });
  },
);
