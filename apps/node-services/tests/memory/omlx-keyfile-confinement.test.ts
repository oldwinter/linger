import { execFileSync } from "node:child_process";
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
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

import {
  lstatSafeSingleLinkFileSync,
  readSafeRegularFileSync,
} from "../../src/memory/fs-safe-paths.js";
import { LocalDecisionClient } from "../../src/memory/local-decision-client.js";
import {
  LocalRetrievalClient,
  OMLXDescriptorWatcher,
  readOMLXRuntimeDescriptor,
} from "../../src/memory/local-retrieval-client.js";

const openServers: http.Server[] = [];
const tempDirs: string[] = [];

function makeRealTempDir(prefix = "linger-memory-omlx-conf-"): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function countOpenFds(): number {
  const fdDir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  return fs.readdirSync(fdDir).length;
}

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
}

async function startCaptureLoopbackServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      authorization: req.headers.authorization,
    });
    if (req.url === "/v1/embeddings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ index: 0, embedding: [1, 0, 0, 0] }],
        }),
      );
      return;
    }
    if (req.url === "/v1/systemone") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            memory_status: {
              type: "choice",
              choice: "current",
              probabilities: {
                current: 0.9,
                superseded: 0.04,
                conflict: 0.03,
                unrelated: 0.03,
              },
            },
          },
          usage: { input_tokens: 12, output_tokens: 0 },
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
  "memory oMLX api_key_file confinement and fs-safe-paths POSIX hardening",
  () => {
    it("leaks zero Bearer bytes in LocalRetrievalClient.embedTexts and LocalDecisionClient.evaluateSystemOne for unconfined api_key_file paths", async () => {
      const baseDir = makeRealTempDir();
      const outsideSecretsDir = path.join(baseDir, "outside-secrets");
      const stateDir = path.join(baseDir, "local-models");
      const siblingPrefixDir = path.join(baseDir, "local-models-evil");
      mkdirSync(outsideSecretsDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(siblingPrefixDir, { recursive: true });

      const outsideSecretPath = path.join(outsideSecretsDir, "credentials");
      writeFileSync(outsideSecretPath, "OUTSIDE_ABSOLUTE_SECRET_TOKEN\n", {
        mode: 0o600,
      });
      const siblingSecretPath = path.join(siblingPrefixDir, "sibling.key");
      writeFileSync(siblingSecretPath, "SIBLING_PREFIX_SECRET_TOKEN\n", {
        mode: 0o600,
      });
      const symlinkSubdir = path.join(stateDir, "escaped-sub");
      symlinkSync(outsideSecretsDir, symlinkSubdir);

      const server = await startCaptureLoopbackServer();
      const descriptorPath = path.join(stateDir, "omlx-runtime.json");

      const unconfinedCandidates = [
        outsideSecretPath,
        siblingSecretPath,
        path.join(stateDir, "..", "outside-secrets", "credentials"),
        "omlx-api-key",
        "../outside-secrets/credentials",
        path.join(symlinkSubdir, "credentials"),
      ];

      for (const candidate of unconfinedCandidates) {
        server.requests.length = 0;
        writeFileSync(
          descriptorPath,
          JSON.stringify({
            version: 1,
            base_url: server.baseUrl,
            api_key_file: candidate,
            embedding_model: "Qwen3-Embedding-0.6B",
            decision_model: "clef-flash-4bit",
          }),
          { mode: 0o600 },
        );

        const parsed = readOMLXRuntimeDescriptor(descriptorPath);
        expect(parsed).toBeDefined();
        expect(parsed?.apiKey).toBeUndefined();

        const retrieval = new LocalRetrievalClient({
          enabled: true,
          descriptorFile: descriptorPath,
          embeddingDimensions: 4,
        });
        const vectors = await retrieval.embedTexts(["hello world"]);
        expect(vectors).toEqual([[1, 0, 0, 0]]);

        const decision = new LocalDecisionClient({
          enabled: true,
          descriptorFile: descriptorPath,
        });
        const evaluated = await decision.evaluateSystemOne({
          state: { existing_memory: "A", candidate_evidence: "B" },
          questions: {
            memory_status: {
              type: "choice",
              instructions: "Classify",
              criteria: {
                current: "current",
                superseded: "superseded",
                conflict: "conflict",
                unrelated: "unrelated",
              },
            },
          },
        });
        expect(evaluated).not.toBeNull();
        expect(server.requests).toHaveLength(2);
        for (const req of server.requests) {
          expect(req.authorization).toBeUndefined();
        }
      }
    });

    it("rejects hardlink, symlink, FIFO, and swapped-parent keyfiles while allowing benign same-dir and nested-subdir keyfiles", async () => {
      const baseDir = makeRealTempDir();
      const outsideDir = path.join(baseDir, "outside");
      const stateDir = path.join(baseDir, "local-models");
      const nestedDir = path.join(stateDir, "deploy-1");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(nestedDir, { recursive: true });

      const outsideSecret = path.join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "OUTSIDE_SECRET_NEVER_LEAK\n", {
        mode: 0o600,
      });

      const server = await startCaptureLoopbackServer();
      const descriptorPath = path.join(stateDir, "omlx-runtime.json");

      const sameDirKey = path.join(stateDir, "omlx-api-key");
      writeFileSync(sameDirKey, "legit-same-dir-key-1\n", { mode: 0o600 });
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          base_url: server.baseUrl,
          api_key_file: sameDirKey,
          embedding_model: "Qwen3-Embedding-0.6B",
          decision_model: "clef-flash-4bit",
        }),
        { mode: 0o600 },
      );

      let nowMs = 1_000;
      const watcher = new OMLXDescriptorWatcher({
        descriptorPath,
        refreshIntervalMs: 5_000,
        now: () => nowMs,
      });
      expect(watcher.refresh(true).descriptor?.apiKey).toBe(
        "legit-same-dir-key-1",
      );

      const retrieval = new LocalRetrievalClient({
        enabled: true,
        descriptorFile: descriptorPath,
        embeddingDimensions: 4,
      });
      const decision = new LocalDecisionClient({
        enabled: true,
        descriptorFile: descriptorPath,
      });
      await retrieval.embedTexts(["probe"]);
      await decision.evaluateSystemOne({
        state: { a: 1 },
        questions: {
          memory_status: {
            type: "choice",
            instructions: "Classify",
            criteria: { current: "current" },
          },
        },
      });
      expect(server.requests.map((r) => r.authorization)).toEqual([
        "Bearer legit-same-dir-key-1",
        "Bearer legit-same-dir-key-1",
      ]);

      const rotatedTmp = path.join(stateDir, "omlx-api-key.new");
      writeFileSync(rotatedTmp, "legit-rotated-key-2\n", { mode: 0o600 });
      renameSync(rotatedTmp, sameDirKey);
      nowMs += 6_000;
      const rotated = watcher.refresh(false);
      expect(rotated.changed).toBe(true);
      expect(rotated.descriptor?.apiKey).toBe("legit-rotated-key-2");

      const nestedKey = path.join(nestedDir, "nested.key");
      writeFileSync(nestedKey, "legit-nested-key-3\n", { mode: 0o600 });
      writeFileSync(
        descriptorPath,
        JSON.stringify({
          version: 1,
          base_url: server.baseUrl,
          api_key_file: nestedKey,
          embedding_model: "Qwen3-Embedding-0.6B",
        }),
        { mode: 0o600 },
      );
      expect(readOMLXRuntimeDescriptor(descriptorPath)?.apiKey).toBe(
        "legit-nested-key-3",
      );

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
            base_url: server.baseUrl,
            api_key_file: badKey,
            embedding_model: "Qwen3-Embedding-0.6B",
          }),
          { mode: 0o600 },
        );
        const start = performance.now();
        const desc = readOMLXRuntimeDescriptor(descriptorPath);
        expect(performance.now() - start).toBeLessThan(50);
        expect(desc?.apiKey).toBeUndefined();
      }
      expect(countOpenFds() - fdsBefore).toBe(0);

      const savedStateDir = path.join(baseDir, "local-models.saved");
      writeFileSync(
        path.join(outsideDir, "omlx-runtime.json"),
        JSON.stringify({
          version: 1,
          base_url: server.baseUrl,
          api_key: "SWAPPED_PARENT_KEY",
          embedding_model: "Qwen3-Embedding-0.6B",
        }),
        { mode: 0o600 },
      );
      renameSync(stateDir, savedStateDir);
      symlinkSync(outsideDir, stateDir);
      try {
        nowMs += 6_000;
        const swapped = watcher.refresh(false);
        expect(swapped.descriptor).toBeUndefined();
      } finally {
        unlinkSync(stateDir);
        renameSync(savedStateDir, stateDir);
      }
    });

    it("rejects ancestor symlinks, leaf symlinks, hardlinks, and FIFOs in fs-safe-paths sync helpers", () => {
      const baseDir = makeRealTempDir();
      const realDir = path.join(baseDir, "real");
      const linkDir = path.join(baseDir, "link-dir");
      mkdirSync(realDir, { recursive: true });
      symlinkSync(realDir, linkDir);

      const goodFile = path.join(realDir, "good.txt");
      writeFileSync(goodFile, "benign-data", { mode: 0o600 });

      const viaSymlinkAncestor = path.join(linkDir, "good.txt");
      expect(lstatSafeSingleLinkFileSync(viaSymlinkAncestor)).toBeUndefined();
      expect(
        readSafeRegularFileSync(viaSymlinkAncestor, { maxBytes: 1024 }),
      ).toBeUndefined();

      const leafSymlink = path.join(realDir, "leaf-link.txt");
      symlinkSync(goodFile, leafSymlink);
      expect(lstatSafeSingleLinkFileSync(leafSymlink)).toBeUndefined();
      expect(
        readSafeRegularFileSync(leafSymlink, { maxBytes: 1024 }),
      ).toBeUndefined();

      const linkedSource = path.join(realDir, "source.txt");
      const hardlinkFile = path.join(realDir, "hardlink.txt");
      writeFileSync(linkedSource, "shared-inode", { mode: 0o600 });
      linkSync(linkedSource, hardlinkFile);
      expect(lstatSafeSingleLinkFileSync(hardlinkFile)).toBeUndefined();
      expect(
        readSafeRegularFileSync(hardlinkFile, { maxBytes: 1024 }),
      ).toBeUndefined();

      const fifoPath = path.join(realDir, "pipe.txt");
      execFileSync("mkfifo", [fifoPath], { windowsHide: true });
      const fdsBefore = countOpenFds();
      const start = performance.now();
      expect(lstatSafeSingleLinkFileSync(fifoPath)).toBeUndefined();
      expect(
        readSafeRegularFileSync(fifoPath, { maxBytes: 1024 }),
      ).toBeUndefined();
      expect(performance.now() - start).toBeLessThan(50);
      expect(countOpenFds() - fdsBefore).toBe(0);

      expect(lstatSafeSingleLinkFileSync(goodFile)).toBeDefined();
      const benign = readSafeRegularFileSync(goodFile, { maxBytes: 1024 });
      expect(benign?.bytes.toString("utf8")).toBe("benign-data");
    });
  },
);
