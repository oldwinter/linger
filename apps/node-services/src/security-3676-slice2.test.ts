import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SoulGrowthService,
  SoulGrowthStore,
  SoulGrowthSymlinkError,
} from "./agent/agent-features/soul-growth-lingerx/index.js";
import { encodeExecutionContextRef } from "./agent/executor/context-ref.js";
import type { RuntimeViewPlan } from "./agent/executor/workspace.js";
import { createContextViewContent } from "./agent/runner-gateway/context-view-content.js";
import { CompanionLocalTtsReferenceError } from "./companion-local-tts.js";
import { verifyReadableReferenceAudioFile } from "./companion-tts-reference.js";
import { WikiOperationState } from "./llm-wiki/actor-wiki/wiki-operation-state.js";
import {
  checkpointTree,
  MAX_WIKI_PAGE_BYTES,
  scanGeneratedWiki,
} from "./llm-wiki/actor-wiki/wiki-workspace.js";
import {
  COMPANION_LOCAL_TTS_PATH,
  handleCompanionLocalTtsRequest,
} from "./voice/companion-tts-relay.js";

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createFifo(fifoPath: string): void {
  execFileSync("mkfifo", [fifoPath]);
}

function makeMinimalWav(): Buffer {
  const wav = Buffer.alloc(48);
  wav.write("RIFF", 0, 4, "ascii");
  wav.writeUInt32LE(40, 4);
  wav.write("WAVE", 8, 4, "ascii");
  wav.write("fmt ", 12, 4, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24);
  wav.writeUInt32LE(48_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, 4, "ascii");
  wav.writeUInt32LE(4, 40);
  return wav;
}

function silentLogger() {
  return createJsonLogger({
    service: "security-3676-slice2-test",
    write: () => {},
  });
}

function makeTtsRequest(body: Record<string, unknown>): Request {
  return new Request(`http://127.0.0.1:4319${COMPANION_LOCAL_TTS_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer sec3676-token",
    },
    body: JSON.stringify(body),
  });
}

function makeContextPlan(
  memoryRoot: string,
  playgroundRoot: string,
  extraMappings: RuntimeViewPlan["mappings"] = [],
): RuntimeViewPlan {
  const ref = {
    kind: "meta" as const,
    agentId: "agent-sec3676",
    roomId: "room-sec3676",
  };
  return {
    ref,
    contextKey: encodeExecutionContextRef(ref),
    mappings: [
      {
        kind: "memory",
        sourcePath: memoryRoot,
        targetPath: "/workspace/memory",
        access: "read_only",
      },
      {
        kind: "playground",
        sourcePath: playgroundRoot,
        targetPath: "/workspace/playground",
        access: "read_write",
      },
      ...extraMappings,
    ],
  };
}

function extractToken(contentUrl: string): string {
  return contentUrl.slice(contentUrl.lastIndexOf("/") + 1);
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security 3676 Slice 2 - Zero-mock POSIX filesystem confinement", () => {
  describe("P1-6: companion-tts-reference hardlink, FIFO, and symlink ancestor hardening", () => {
    it("blocks hardlinked WAV, FIFO WAV, and symlinked ancestor while allowing benign single-link WAV", async () => {
      const root = createTempDir("sec3676-p1-6-");
      const clipsDir = path.join(root, "clips");
      const nestedDir = path.join(clipsDir, "nested");
      const outsideDir = path.join(root, "outside");
      mkdirSync(nestedDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const externalWav = path.join(outsideDir, "secret-voice.wav");
      writeFileSync(externalWav, makeMinimalWav());

      // 1. Hardlinked external .wav (nlink === 2) inside allowedRootDir -> HTTP 403
      const hardlinkedWav = path.join(clipsDir, "escaped.wav");
      linkSync(externalWav, hardlinkedWav);
      expect(lstatSync(hardlinkedWav, { bigint: true }).nlink).toBe(2n);

      await expect(
        verifyReadableReferenceAudioFile(hardlinkedWav, clipsDir),
      ).rejects.toMatchObject({
        name: "CompanionLocalTtsReferenceError",
        code: "reference_audio_forbidden",
        statusCode: 403,
      });

      await expect(
        verifyReadableReferenceAudioFile(hardlinkedWav),
      ).rejects.toMatchObject({
        name: "CompanionLocalTtsReferenceError",
        code: "reference_audio_forbidden",
        statusCode: 403,
      });

      const synthesize = vi.fn();
      const hardlinkResponse = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest({
          input: "Hardlink exploit probe",
          voice: "vp_host",
          reference_audio_path: hardlinkedWav,
        }),
        token: "sec3676-token",
        referenceAudioRootDir: clipsDir,
        synthesize: () => synthesize,
        logger: silentLogger(),
      });
      expect(hardlinkResponse.status).toBe(403);
      expect(hardlinkResponse.headers.get("x-tts-error-code")).toBe(
        "reference_audio_forbidden",
      );
      expect(synthesize).not.toHaveBeenCalled();

      // 2. FIFO .wav inside allowedRootDir fails fast without hanging
      if (process.platform === "linux") {
        const fifoWav = path.join(clipsDir, "hang.wav");
        createFifo(fifoWav);
        const startMs = Date.now();
        await expect(
          verifyReadableReferenceAudioFile(fifoWav, clipsDir),
        ).rejects.toBeInstanceOf(CompanionLocalTtsReferenceError);
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 3. Symlinked ancestor above allowedRootDir and symlinked subdir inside allowedRootDir
      const symParent = path.join(root, "sym-parent");
      symlinkSync(root, symParent);
      const benignWav = path.join(nestedDir, "vp_benign.wav");
      writeFileSync(benignWav, makeMinimalWav());

      const viaSymAncestorRoot = path.join(symParent, "clips");
      const viaSymAncestorFile = path.join(
        viaSymAncestorRoot,
        "nested",
        "vp_benign.wav",
      );
      await expect(
        verifyReadableReferenceAudioFile(
          viaSymAncestorFile,
          viaSymAncestorRoot,
        ),
      ).rejects.toMatchObject({
        code: "reference_audio_forbidden",
        statusCode: 403,
      });

      const symSubdir = path.join(clipsDir, "sym-sub");
      symlinkSync(outsideDir, symSubdir);
      await expect(
        verifyReadableReferenceAudioFile(
          path.join(symSubdir, "secret-voice.wav"),
          clipsDir,
        ),
      ).rejects.toMatchObject({
        code: "reference_audio_forbidden",
        statusCode: 403,
      });

      // 4. Benign single-link WAV inside allowedRootDir succeeds end-to-end
      const verified = await verifyReadableReferenceAudioFile(
        benignWav,
        clipsDir,
      );
      expect(verified).toBe(benignWav);

      const benignAudio = makeMinimalWav();
      const benignResponse = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest({
          input: "Benign cloned clip",
          voice: "vp_host",
          reference_audio_path: benignWav,
        }),
        token: "sec3676-token",
        referenceAudioRootDir: clipsDir,
        synthesize: () => async (req) => {
          expect(req.referenceAudioPath).toBe(benignWav);
          return {
            audioWavBase64: benignAudio.toString("base64"),
            contentType: "audio/wav",
            sampleRate: 24_000,
            durationSeconds: 0.5,
            model: "kokoro",
            voice: "vp_host",
          };
        },
        logger: silentLogger(),
      });
      expect(benignResponse.status).toBe(200);
    });
  });

  describe("P1-7: SoulGrowthStore cross-tenant hardlink, ancestor symlink, and FIFO confinement", () => {
    it("blocks cross-tenant hardlinks, symlink ancestors above rootDir, and FIFOs while preserving benign tenant I/O", async () => {
      const root = createTempDir("sec3676-p1-7-");
      const storeRoot = path.join(root, "soul-growth");
      const victimDir = path.join(storeRoot, "tenants", "tenant_victim");
      const attackerDir = path.join(storeRoot, "tenants", "tenant_attacker");
      mkdirSync(victimDir, { recursive: true, mode: 0o700 });
      mkdirSync(attackerDir, { recursive: true, mode: 0o700 });

      const victimSecretFile = path.join(victimDir, "agent_secret.md");
      writeFileSync(
        victimSecretFile,
        "## Evolved Traits\n\n- [2027-01-01] TOP_SECRET_VICTIM_TRAIT\n",
        { encoding: "utf8", mode: 0o600 },
      );

      // 1. Cross-tenant hardlink (nlink === 2) leaks 0 bytes across sync & async reads
      const attackerHardlink = path.join(attackerDir, "agent_secret.md");
      linkSync(victimSecretFile, attackerHardlink);
      expect(lstatSync(attackerHardlink, { bigint: true }).nlink).toBe(2n);

      const store = new SoulGrowthStore(storeRoot);
      expect(() =>
        store.readTextIfExistsSync("tenant_attacker", "agent_secret.md"),
      ).toThrow(SoulGrowthSymlinkError);
      expect(() =>
        store.readTraitsDocumentSync("tenant_attacker", "agent_secret"),
      ).toThrow(SoulGrowthSymlinkError);
      await expect(
        store.readTraitsDocument("tenant_attacker", "agent_secret"),
      ).rejects.toBeInstanceOf(SoulGrowthSymlinkError);
      expect(() => store.hasPersistedTenantSync("tenant_attacker")).toThrow(
        SoulGrowthSymlinkError,
      );

      const service = new SoulGrowthService({
        storageDir: storeRoot,
        logger: silentLogger(),
      });
      const cached = service.getCachedInjectionTraits(
        "tenant_attacker",
        "agent_secret",
      );
      expect(cached.traits).toEqual([]);
      expect(JSON.stringify(cached)).not.toContain("TOP_SECRET_VICTIM_TRAIT");

      // Hardlinked state.json fails closed on both read and write
      const outsideState = path.join(root, "outside-state.json");
      writeFileSync(
        outsideState,
        JSON.stringify({
          version: 1,
          config: { enabled: true, everyDays: 3 },
          agents: {},
        }),
        "utf8",
      );
      linkSync(outsideState, path.join(attackerDir, "state.json"));
      expect(() => store.readStateSync("tenant_attacker")).toThrow(
        SoulGrowthSymlinkError,
      );
      await expect(
        store.updateConfig("tenant_attacker", { enabled: false }),
      ).rejects.toBeInstanceOf(SoulGrowthSymlinkError);

      // 2. Symlink ancestor ABOVE rootDir -> upsertRegisteredAgentSync writes 0 outside files
      const outsideWriteTarget = path.join(root, "outside-write-target");
      mkdirSync(outsideWriteTarget, { recursive: true });
      const symAboveRoot = path.join(root, "sym-above-root");
      symlinkSync(outsideWriteTarget, symAboveRoot);

      const escapedStore = new SoulGrowthStore(
        path.join(symAboveRoot, "soul-growth-nested"),
      );
      expect(() =>
        escapedStore.upsertRegisteredAgentSync("tenant_x", "agent_x", {
          agentName: "Escaped",
        }),
      ).toThrow(SoulGrowthSymlinkError);
      await expect(
        escapedStore.updateConfig("tenant_x", { enabled: false }),
      ).rejects.toBeInstanceOf(SoulGrowthSymlinkError);
      await expect(
        escapedStore.applyReflectionTrait("tenant_x", "agent_x", {
          trait: "Must not write outside",
          date: "2027-01-01",
        }),
      ).rejects.toBeInstanceOf(SoulGrowthSymlinkError);
      expect(() =>
        escapedStore.readTextIfExistsSync("tenant_x", "agent_x.md"),
      ).toThrow(SoulGrowthSymlinkError);
      expect(readdirSync(outsideWriteTarget)).toEqual([]);

      // 3. FIFO fails fast without blocking on both sync and async reads
      if (process.platform === "linux") {
        const fifoTenantDir = path.join(storeRoot, "tenants", "tenant_fifo");
        mkdirSync(fifoTenantDir, { recursive: true, mode: 0o700 });
        createFifo(path.join(fifoTenantDir, "agent_fifo.md"));
        const startMs = Date.now();
        expect(() =>
          store.readTextIfExistsSync("tenant_fifo", "agent_fifo.md"),
        ).toThrow(SoulGrowthSymlinkError);
        await expect(
          store.readTraitsDocument("tenant_fifo", "agent_fifo"),
        ).rejects.toBeInstanceOf(SoulGrowthSymlinkError);
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 4. Benign single-link tenant read/write works cleanly with 0700/0600 modes
      const benignChanged = store.upsertRegisteredAgentSync(
        "tenant_benign",
        "agent_benign",
        { agentName: "Benign Agent", agentType: "general" },
        "2027-01-01T00:00:00.000Z",
      );
      expect(benignChanged).toBe(true);
      expect(
        store.readPersistedAgentSync("tenant_benign", "agent_benign")
          ?.agentName,
      ).toBe("Benign Agent");

      const applied = await store.applyReflectionTrait(
        "tenant_benign",
        "agent_benign",
        {
          trait: "Prefers concise engineering checklists",
          date: "2027-01-01",
        },
      );
      expect(applied.status).toBe("added");
      expect(
        store.readTextIfExistsSync("tenant_benign", "agent_benign.md"),
      ).toContain("Prefers concise engineering checklists");

      const benignTenantPath = path.join(storeRoot, "tenants", "tenant_benign");
      expect(lstatSync(benignTenantPath).mode & 0o777).toBe(0o700);
      expect(
        lstatSync(path.join(benignTenantPath, "registry.json")).mode & 0o777,
      ).toBe(0o600);
      expect(
        lstatSync(path.join(benignTenantPath, "agent_benign.md")).mode & 0o777,
      ).toBe(0o600);
    });
  });

  describe("P1-8: WikiOperationState and wiki-workspace POSIX confinement", () => {
    it("leaves hardlinked external file POSIX mode 0644 untouched on WikiOperationState.start() and blocks symlinked dataDirectory deletion", async () => {
      const root = createTempDir("sec3676-p1-8-ops-");

      // (a) Hardlinked external file inside operations/candidate-stale/ keeps mode 0644
      const dataDir = path.join(root, "wiki-state");
      const staleCandidate = path.join(
        dataDir,
        "operations",
        "candidate-stale",
      );
      const staleReadOnlySubdir = path.join(staleCandidate, "ro-sub");
      mkdirSync(staleReadOnlySubdir, { recursive: true });

      const externalFile = path.join(root, "external-0644.txt");
      writeFileSync(externalFile, "EXTERNAL_UNMODIFIED", "utf8");
      chmodSync(externalFile, 0o644);
      expect(lstatSync(externalFile).mode & 0o777).toBe(0o644);

      const hardlinkedInOps = path.join(staleCandidate, "hardlinked.txt");
      linkSync(externalFile, hardlinkedInOps);
      expect(lstatSync(hardlinkedInOps, { bigint: true }).nlink).toBe(2n);

      const localReadOnlyFile = path.join(staleReadOnlySubdir, "local.md");
      writeFileSync(localReadOnlyFile, "# Local", "utf8");
      chmodSync(localReadOnlyFile, 0o400);
      chmodSync(staleReadOnlySubdir, 0o500);

      if (process.platform === "linux") {
        createFifo(path.join(staleCandidate, "hang.fifo"));
      }

      const startMs = Date.now();
      const state = new WikiOperationState({ dataDirectory: dataDir });
      await state.start();
      expect(Date.now() - startMs).toBeLessThan(2_000);

      expect(existsSync(staleCandidate)).toBe(false);
      expect(existsSync(externalFile)).toBe(true);
      expect(readFileSync(externalFile, "utf8")).toBe("EXTERNAL_UNMODIFIED");
      expect(lstatSync(externalFile, { bigint: true }).nlink).toBe(1n);
      expect(lstatSync(externalFile).mode & 0o777).toBe(0o644);

      // (b) Symlinked dataDirectory -> outside/operations/precious.txt survives intact
      const outsideTarget = path.join(root, "outside-target");
      const preciousDir = path.join(outsideTarget, "operations");
      mkdirSync(preciousDir, { recursive: true });
      const preciousFile = path.join(preciousDir, "precious.txt");
      writeFileSync(preciousFile, "DO_NOT_DELETE_ME", "utf8");

      const symDataDir = path.join(root, "sym-data-dir");
      symlinkSync(outsideTarget, symDataDir);
      await expect(
        new WikiOperationState({ dataDirectory: symDataDir }).start(),
      ).rejects.toThrow();
      expect(existsSync(preciousFile)).toBe(true);
      expect(readFileSync(preciousFile, "utf8")).toBe("DO_NOT_DELETE_ME");

      // Symlinked operations directory inside real dataDirectory -> precious.txt survives
      const realDataWithSymOps = path.join(root, "real-data-sym-ops");
      mkdirSync(realDataWithSymOps, { recursive: true });
      symlinkSync(preciousDir, path.join(realDataWithSymOps, "operations"));
      await expect(
        new WikiOperationState({ dataDirectory: realDataWithSymOps }).start(),
      ).rejects.toThrow();
      expect(existsSync(preciousFile)).toBe(true);
      expect(readFileSync(preciousFile, "utf8")).toBe("DO_NOT_DELETE_ME");

      // Benign createOperation and release continue working
      const operation = await state.createOperation();
      writeFileSync(
        path.join(operation.directory, "index.md"),
        "# Benign\n",
        "utf8",
      );
      await operation.release();
      expect(existsSync(operation.directory)).toBe(false);
    });

    it("rejects hardlinked markdown, FIFOs, symlinked ancestors, and oversized files in scanGeneratedWiki and checkpointTree while allowing benign candidates", async () => {
      const root = createTempDir("sec3676-p1-8-wiki-");
      const outsideSecret = path.join(root, "outside-secret.md");
      writeFileSync(outsideSecret, "# SECRET_WIKI_INJECTION\n", "utf8");

      // 1. Hardlinked external .md (nlink === 2) inside candidate dir -> rejected
      const hardlinkCandidate = path.join(root, "cand-hardlink");
      mkdirSync(hardlinkCandidate, { recursive: true });
      writeFileSync(path.join(hardlinkCandidate, "index.md"), "# Home\n");
      const hardlinkedMd = path.join(hardlinkCandidate, "injected.md");
      linkSync(outsideSecret, hardlinkedMd);
      expect(lstatSync(hardlinkedMd, { bigint: true }).nlink).toBe(2n);

      await expect(scanGeneratedWiki(hardlinkCandidate)).rejects.toThrow(
        /hard-linked/i,
      );
      await expect(checkpointTree(hardlinkCandidate)).rejects.toThrow(
        /hard-linked/i,
      );

      // 2. FIFO inside candidate dir -> fails fast and rejects
      if (process.platform === "linux") {
        const fifoCandidate = path.join(root, "cand-fifo");
        mkdirSync(fifoCandidate, { recursive: true });
        writeFileSync(path.join(fifoCandidate, "index.md"), "# Home\n");
        createFifo(path.join(fifoCandidate, "hang.md"));
        const startMs = Date.now();
        await expect(scanGeneratedWiki(fifoCandidate)).rejects.toThrow();
        await expect(checkpointTree(fifoCandidate)).rejects.toThrow();
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 3. Symlinked ancestor above candidate dir -> rejected
      const symCandidateParent = path.join(root, "sym-cand-parent");
      symlinkSync(root, symCandidateParent);
      const benignCandidate = path.join(root, "cand-benign");
      mkdirSync(path.join(benignCandidate, "topics"), { recursive: true });
      writeFileSync(path.join(benignCandidate, "index.md"), "# Wiki Index\n");
      writeFileSync(
        path.join(benignCandidate, "topics", "guide.md"),
        "# Guide\n\nBenign single-link content.\n",
      );
      writeFileSync(path.join(benignCandidate, "_plan.md"), "# Plan\n");

      await expect(
        scanGeneratedWiki(path.join(symCandidateParent, "cand-benign")),
      ).rejects.toThrow(/symlink/i);

      // 4. Oversized file (> MAX_WIKI_PAGE_BYTES) -> rejected without reading into memory
      const hugeCandidate = path.join(root, "cand-huge");
      mkdirSync(hugeCandidate, { recursive: true });
      writeFileSync(path.join(hugeCandidate, "index.md"), "# Home\n");
      const hugeFile = path.join(hugeCandidate, "huge.md");
      writeFileSync(hugeFile, "# Huge\n");
      truncateSync(hugeFile, MAX_WIKI_PAGE_BYTES + 1024);
      await expect(scanGeneratedWiki(hugeCandidate)).rejects.toThrow();
      await expect(checkpointTree(hugeCandidate)).rejects.toThrow();

      // 5. Benign candidate succeeds cleanly
      const scanned = await scanGeneratedWiki(benignCandidate);
      expect(scanned.pageCount).toBe(2);
      expect(scanned.files.map((f) => f.relativePath)).toEqual([
        "index.md",
        "topics/guide.md",
      ]);
      const checkpoint = await checkpointTree(benignCandidate);
      expect(checkpoint.size).toBe(3);
      expect(checkpoint.has("topics/guide.md")).toBe(true);
    });
  });

  describe("P1-9: ContextViewContent hardlink, FIFO, and post-snapshot TOCTOU confinement", () => {
    it("rejects hardlinked host files and FIFOs in snapshot() and live HTTP serving while serving benign workspace files", async () => {
      const root = createTempDir("sec3676-p1-9-");
      const memoryDir = path.join(root, "memory");
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(path.join(memoryDir, "MEMORY.md"), "Benign memory\n");

      const hostSecret = path.join(root, "host-secret.txt");
      writeFileSync(hostSecret, "HOST_SECRET_EXFIL_PAYLOAD\n", "utf8");

      const views = createContextViewContent({
        publicOrigin: "https://agent.example",
        signingKey: "s".repeat(32),
        isCurrentConnection: (computerId, epoch) =>
          computerId === "computer-sec" && epoch === 1,
      });

      // 1. Hardlinked outside host file (nlink === 2) at playground/stolen.txt -> rejected by snapshot()
      const hardlinkPlayground = path.join(root, "playground-hardlink");
      mkdirSync(hardlinkPlayground, { recursive: true });
      writeFileSync(path.join(hardlinkPlayground, "ok.txt"), "safe\n");
      const stolenPath = path.join(hardlinkPlayground, "stolen.txt");
      linkSync(hostSecret, stolenPath);
      expect(lstatSync(stolenPath, { bigint: true }).nlink).toBe(2n);

      await expect(
        views.snapshot({
          computerId: "computer-sec",
          plan: makeContextPlan(memoryDir, hardlinkPlayground),
          runtimeInstanceId: "runtime-sec",
          skills: [],
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/hard-linked/i);

      // 2. FIFO at playground/hang.txt -> rejected fast by snapshot()
      if (process.platform === "linux") {
        const fifoPlayground = path.join(root, "playground-fifo");
        mkdirSync(fifoPlayground, { recursive: true });
        createFifo(path.join(fifoPlayground, "hang.txt"));
        const startMs = Date.now();
        await expect(
          views.snapshot({
            computerId: "computer-sec",
            plan: makeContextPlan(memoryDir, fifoPlayground),
            runtimeInstanceId: "runtime-sec",
            skills: [],
            signal: new AbortController().signal,
          }),
        ).rejects.toThrow();
        expect(Date.now() - startMs).toBeLessThan(1_000);
      }

      // 3. Symlinked ancestor above playground -> rejected by snapshot()
      const benignPlayground = path.join(root, "playground-benign");
      mkdirSync(path.join(benignPlayground, "notes"), { recursive: true });
      const liveFile = path.join(benignPlayground, "notes", "live.txt");
      writeFileSync(liveFile, "BENIGN_PLAYGROUND_CONTENT\n", "utf8");

      const symRoot = path.join(root, "sym-root");
      symlinkSync(root, symRoot);
      await expect(
        views.snapshot({
          computerId: "computer-sec",
          plan: makeContextPlan(
            memoryDir,
            path.join(symRoot, "playground-benign"),
          ),
          runtimeInstanceId: "runtime-sec",
          skills: [],
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/symlink/i);

      // 4. Benign single-link snapshot serves HTTP 200 cleanly
      const snapshot = await views.snapshot({
        computerId: "computer-sec",
        plan: makeContextPlan(memoryDir, benignPlayground),
        runtimeInstanceId: "runtime-sec",
        skills: [],
        signal: new AbortController().signal,
      });
      const url = views.contentUrl("computer-sec", 1);
      const token = extractToken(url);
      const manifestRes = await views.handle(
        token,
        "views",
        snapshot.viewDigest,
        new Request(`${url}/views/${snapshot.viewDigest}`),
      );
      expect(manifestRes.status).toBe(200);
      const manifest = (await manifestRes.json()) as {
        mappings: Array<{
          kind: string;
          files: Array<{ relative_path: string; sha256: string }>;
        }>;
      };
      const playgroundFiles =
        manifest.mappings.find((m) => m.kind === "playground")?.files ?? [];
      expect(playgroundFiles.map((f) => f.relative_path)).toEqual([
        "notes/live.txt",
      ]);
      const liveSha = playgroundFiles[0]!.sha256;

      const okFileRes = await views.handle(
        token,
        "files",
        liveSha,
        new Request(`${url}/files/${liveSha}`),
      );
      expect(okFileRes.status).toBe(200);
      expect(await okFileRes.text()).toBe("BENIGN_PLAYGROUND_CONTENT\n");

      // 5. Post-snapshot hardlink (nlink 1 -> 2, identical bytes/sha256) -> HTTP 409, 0 bytes leaked
      const extraLink = path.join(root, "post-snapshot-link.txt");
      linkSync(liveFile, extraLink);
      expect(lstatSync(liveFile, { bigint: true }).nlink).toBe(2n);

      const postHardlinkRes = await views.handle(
        token,
        "files",
        liveSha,
        new Request(`${url}/files/${liveSha}`),
      );
      expect(postHardlinkRes.status).toBe(409);
      expect(await postHardlinkRes.text()).toBe("");
      unlinkSync(extraLink);

      // 6. Post-snapshot swap to FIFO -> fails fast with HTTP 409, 0 bytes leaked
      if (process.platform === "linux") {
        unlinkSync(liveFile);
        createFifo(liveFile);
        const startMs = Date.now();
        const postFifoRes = await views.handle(
          token,
          "files",
          liveSha,
          new Request(`${url}/files/${liveSha}`),
        );
        expect(Date.now() - startMs).toBeLessThan(1_000);
        expect(postFifoRes.status).toBe(409);
        expect(await postFifoRes.text()).toBe("");
      }

      snapshot.release();

      // 7. fileLinkRootPaths allows single-link file inside allowed root and rejects hardlinked target
      const allowedLinkRoot = path.join(root, "agent-root");
      const inboxViewDir = path.join(allowedLinkRoot, "inbox-view");
      mkdirSync(inboxViewDir, { recursive: true });
      const linkedSingleFile = path.join(allowedLinkRoot, "attachment.txt");
      writeFileSync(linkedSingleFile, "ALLOWED_SINGLE_LINK_ATTACHMENT\n");
      symlinkSync(linkedSingleFile, path.join(inboxViewDir, "doc.txt"));

      const linkSnap = await views.snapshot({
        computerId: "computer-sec",
        plan: makeContextPlan(memoryDir, path.join(root, "memory"), [
          {
            kind: "inbox_view",
            sourcePath: inboxViewDir,
            fileLinkRootPaths: [allowedLinkRoot],
            targetPath: "/workspace/doc-view",
            access: "read_only",
          },
        ]),
        runtimeInstanceId: "runtime-sec-link",
        skills: [],
        signal: new AbortController().signal,
      });
      linkSnap.release();

      // Hardlinking the target inside fileLinkRootPaths fails closed
      const outsideLinkAlias = path.join(root, "outside-attachment-alias.txt");
      linkSync(linkedSingleFile, outsideLinkAlias);
      await expect(
        views.snapshot({
          computerId: "computer-sec",
          plan: makeContextPlan(memoryDir, path.join(root, "memory"), [
            {
              kind: "inbox_view",
              sourcePath: inboxViewDir,
              fileLinkRootPaths: [allowedLinkRoot],
              targetPath: "/workspace/doc-view",
              access: "read_only",
            },
          ]),
          runtimeInstanceId: "runtime-sec-link",
          skills: [],
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/invalid file link/i);
    });
  });
});
