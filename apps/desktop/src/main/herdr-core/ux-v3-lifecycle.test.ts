import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import { HerdrCoreUxV3Service } from "./ux-v3.js";

const dirs: string[] = [];
function setup() {
  const stateDir = mkdtempSync(path.join(tmpdir(), "linger-ux-state-"));
  dirs.push(stateDir);
  const make = () => new HerdrCoreUxV3Service({ stateDir, homeDir: stateDir });
  return { stateDir, make, service: make() };
}
function isolatedDetectorDeps(stateDir: string) {
  return {
    platform: process.platform,
    homeDir: stateDir,
    env: {
      HOME: stateDir,
      XDG_STATE_HOME: stateDir,
      XDG_CONFIG_HOME: stateDir,
    },
    isExecutable: () => false,
    isSocket: () => false,
    readFile: () => null,
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

it("shares cold archive load, indexes saved entries and forgets deleted entries", async () => {
  const { make, service } = setup();
  const arc = await service.createArchive({ address: "a", title: "Cobalt" });
  if (!arc.ok) throw new Error(arc.message);
  const cold = make();
  const results = await Promise.all([
    cold.getArchiveEntry(arc.entry.id),
    cold.getArchiveEntry(arc.entry.id),
  ]);
  expect.soft(results.every(Boolean)).toBe(true);
  expect.soft((await cold.searchSessions("cobalt")).hits).toHaveLength(1);
  await cold.listArchive();
  await cold.deleteArchive(arc.entry.id);
  expect((await cold.searchSessions("cobalt")).hits).toHaveLength(0);
});
it("keeps failed archive writes out of memory", async () => {
  const { stateDir, service } = setup();
  mkdirSync(path.join(stateDir, "archive.json"));
  await expect(
    service.createArchive({ address: "a", title: "Cobalt" }),
  ).rejects.toThrow();
  expect((await service.listArchive()).entries).toHaveLength(0);
});
it("does not sleep on a failed exit or stay asleep after input", async () => {
  const { service } = setup();
  await service.updateSleepSettings({ auto_sleep_enabled: true });
  const candidates = [
    {
      address: "a",
      workspace: "w",
      cwd: "",
      agent: "claude",
      lastActivityMs: 1,
      isWorking: false,
      isViewed: false,
      hasChildProcess: false,
    },
  ];
  await service.evaluateIdleSleepTick(candidates, {
    sendGracefulExit: async () => {
      throw new Error("busy");
    },
  });
  expect.soft(service.isSleeping("a")).toBe(false);
  await service.evaluateIdleSleepTick(candidates, {
    sendGracefulExit: async () => {},
  });
  expect(service.isSleeping("a")).toBe(true);
  service.recordTypedInto("a");
  expect(service.isSleeping("a")).toBe(false);
});
it("does not dispatch a cancelled send or overwrite a replacement during dispatch", async () => {
  const { service, make } = setup();
  const dispatch = vi.fn(async () => true);
  await service.putScheduledSend({ id: "id", address: "a", text: "first" });
  await service.tickScheduledSends(async () => {
    await service.deleteScheduledSend("id");
    return "idle";
  }, dispatch);
  expect.soft(dispatch).not.toHaveBeenCalled();
  expect.soft((await make().listScheduledSends()).items).toHaveLength(0);
  await service.putScheduledSend({ id: "id", address: "a", text: "first" });
  await service.tickScheduledSends(
    async () => "idle",
    async () => {
      await service.putScheduledSend({ id: "id", address: "b", text: "next" });
      return true;
    },
  );
  expect((await make().listScheduledSends()).items[0]).toMatchObject({
    text: "next",
    status: "pending",
  });
});
it("round trips Unicode paths in preview, rewind, and undo", async () => {
  const { service } = setup();
  const repo = mkdtempSync(path.join(tmpdir(), "linger-ux-repo-"));
  dirs.push(repo);
  execFileSync("git", ["init", "-q", repo]);
  const point = await service.createCheckpoint(repo, "a", "turn");
  const name = "\u6d4b\u8bd5.txt";
  const file = path.join(repo, name);
  writeFileSync(file, "extra");
  expect
    .soft((await service.previewRewind(repo, "a", point.id))?.files)
    .toEqual([name]);
  const input = { repo_root: repo, address: "a", mode: "code" as const };
  const undo = await service.executeRewind({ ...input, message_id: point.id });
  expect.soft(existsSync(file)).toBe(false);
  await service.executeRewind({
    ...input,
    message_id: String(undo?.undo_checkpoint_id),
  });
  expect(readFileSync(file, "utf8")).toBe("extra");
});

it("keeps the same scheduled PUT idempotent across restart", async () => {
  const { service, make } = setup();
  const input = {
    id: "job",
    address: "a",
    text: "once",
    scheduled_for: "2026-01-01T00:00:00Z",
  };
  const dispatch = vi.fn(async () => true);
  for (const current of [service, make()]) {
    await current.putScheduledSend(input);
    await current.tickScheduledSends(async () => "idle", dispatch);
  }
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("reports branch launch failure when the core is unavailable without dialing a socket", async () => {
  const { stateDir } = setup();
  let dialedSocket = false;
  let dummyServer: net.Server | undefined;
  let sockPath: string | undefined;
  if (process.platform !== "win32") {
    const sockDir = mkdtempSync(
      path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "hc-"),
    );
    dirs.push(sockDir);
    const listenPath = path.join(sockDir, "d.sock");
    sockPath = listenPath;
    const server = net.createServer((socket) => {
      dialedSocket = true;
      socket.destroy();
    });
    dummyServer = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPath, () => resolve());
    });
  }
  const baseDeps = isolatedDetectorDeps(stateDir);
  const bridge = new HerdrCoreLocalBridge({
    uxStateDir: stateDir,
    uxHomeDir: stateDir,
    detectorDeps: {
      ...baseDeps,
      env: {
        ...baseDeps.env,
        ...(sockPath ? { HC_SOCKET: sockPath } : {}),
      },
    },
  });
  try {
    const port = await bridge.start();
    const response = await fetch(`http://127.0.0.1:${port}/herdr-core/branch`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge.token()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ address: "a", message_id: "m1", mode: "after" }),
    });
    expect(response.status).toBe(503);
    const payload = (await response.json()) as {
      readonly error?: { readonly code?: string };
    };
    expect(payload.error?.code).toBe("HERDR_CORE_UNAVAILABLE");
    expect(dialedSocket).toBe(false);
  } finally {
    await bridge.stop();
    const server = dummyServer;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

it("pages the read-only archive backwards in bytes over the local bridge", async () => {
  const { stateDir } = setup();
  const dir = path.join(stateDir, ".claude", "projects", "demo");
  mkdirSync(dir, { recursive: true });
  const line = (text: string) =>
    JSON.stringify({
      type: "user",
      cwd: stateDir,
      sessionId: "page-test",
      message: { role: "user", content: text },
    }) + "\n";
  const first = line("First \u2603");
  const middle = line("Middle");
  const content = first + middle + line("Last");
  const source = path.join(dir, "page-test.jsonl");
  writeFileSync(source, content);
  const bridge = new HerdrCoreLocalBridge({
    uxStateDir: stateDir,
    uxHomeDir: stateDir,
    detectorDeps: isolatedDetectorDeps(stateDir),
  });
  try {
    const port = await bridge.start();
    const headers = { Authorization: `Bearer ${bridge.token()}` };
    const { entries } = await bridge.uxV3().listArchive();
    const id = entries.find((e) => e.session_id === "page-test")!.id;
    const url = `http://127.0.0.1:${port}/herdr-core/archive/conversation?id=${id}&limit=2`;
    const last = await (await fetch(url, { headers })).json();
    expect(last).toMatchObject({
      start: Buffer.byteLength(first),
      end: Buffer.byteLength(content),
      has_more: true,
      items: [{ text: "Middle" }, { text: "Last" }],
    });
    const older = await (
      await fetch(url + "&before=" + Buffer.byteLength(first), { headers })
    ).json();
    expect(older).toMatchObject({
      start: 0,
      end: Buffer.byteLength(first),
      has_more: false,
      items: [{ text: "First \u2603" }],
    });
    expect(
      await (await fetch(url + "&before=0", { headers })).json(),
    ).toMatchObject({ items: [] });
    expect((await fetch(url + "&before=-1", { headers })).status).toBe(400);
    expect(readFileSync(source, "utf8")).toBe(content);
  } finally {
    await bridge.stop();
  }
});

it("captures a preview from the active conversation for desktop archive requests with only terminal metadata", async () => {
  const { stateDir } = setup();
  const bridge = new HerdrCoreLocalBridge({
    uxStateDir: stateDir,
    uxHomeDir: stateDir,
    detectorDeps: isolatedDetectorDeps(stateDir),
    requestDaemon: async () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          supported: true,
          agent: "claude",
          session_id: "s-one",
          items: [{ kind: "user", text: "Last saved line" }],
        },
      },
    }),
  });
  try {
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };
    const url = `http://127.0.0.1:${port}/herdr-core/archive`;
    const result = await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ address: "a", title: "Demo", cwd: stateDir }),
      })
    ).json();
    expect(result).toMatchObject({
      entry: {
        session_id: "s-one",
        agent: "claude",
        preview: "Last saved line",
      },
    });
  } finally {
    await bridge.stop();
  }
});

it("preserves captured archive metadata over empty request fields and trailing textless tool items", async () => {
  const { stateDir } = setup();
  const bridge = new HerdrCoreLocalBridge({
    uxStateDir: stateDir,
    uxHomeDir: stateDir,
    detectorDeps: isolatedDetectorDeps(stateDir),
    requestDaemon: async () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          supported: true,
          agent: "claude",
          session_id: "s-two",
          items: [
            { kind: "user", text: "First prompt" },
            { kind: "assistant", text: "Latest assistant summary" },
            { kind: "tool", text: "" },
            { kind: "tool" },
          ],
        },
      },
    }),
  });
  try {
    const port = await bridge.start();
    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };
    const url = `http://127.0.0.1:${port}/herdr-core/archive`;
    const emptyFieldsResult = await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "a",
          title: "Demo",
          cwd: stateDir,
          agent: "",
          session_id: "   ",
          preview: "",
        }),
      })
    ).json();
    expect(emptyFieldsResult).toMatchObject({
      entry: {
        session_id: "s-two",
        agent: "claude",
        preview: "Latest assistant summary",
      },
    });

    const explicitPreviewResult = await (
      await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "b",
          title: "Override",
          cwd: stateDir,
          agent: "",
          session_id: "",
          preview: "Caller summary",
        }),
      })
    ).json();
    expect(explicitPreviewResult).toMatchObject({
      entry: {
        session_id: "s-two",
        agent: "claude",
        preview: "Caller summary",
      },
    });
  } finally {
    await bridge.stop();
  }
});

it("serializes overlapping checkpoint, preview, and rewind operations without poisoning the queue", async () => {
  const { service } = setup();
  const repo = mkdtempSync(path.join(tmpdir(), "linger-ux-race-repo-"));
  const outside = mkdtempSync(path.join(tmpdir(), "linger-ux-race-outside-"));
  dirs.push(repo, outside);
  execFileSync("git", ["init", "-q", repo]);
  mkdirSync(path.join(repo, "sub"), { recursive: true });
  writeFileSync(path.join(repo, "sub", "tracked.txt"), "v1\n");

  const created = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      service.createCheckpoint(repo, "a", `turn-${i}`),
    ),
  );
  expect(created).toHaveLength(5);
  const listed = await service.listRewindPoints(repo, "a");
  expect(listed.points).toHaveLength(5);
  expect(new Set(listed.points.map((p) => p.message_id))).toEqual(
    new Set(["turn-0", "turn-1", "turn-2", "turn-3", "turn-4"]),
  );

  // Overlapping preview, rewind, and checkpoint operations on the same repo must not race on shadow.index.
  writeFileSync(path.join(repo, "sub", "tracked.txt"), "v2\n");
  writeFileSync(path.join(repo, "extra.txt"), "temp\n");
  const [preview1, rewound, cpAfter, preview2] = await Promise.all([
    service.previewRewind(repo, "a", "turn-0"),
    service.executeRewind({
      repo_root: repo,
      address: "a",
      message_id: "turn-0",
      mode: "code",
    }),
    service.createCheckpoint(repo, "a", "turn-after"),
    service.previewRewind(repo, "a", "turn-0"),
  ]);
  expect(preview1?.affected_files).toBeGreaterThanOrEqual(2);
  expect(rewound?.code_restored).toBe(true);
  expect(cpAfter.message_id).toBe("turn-after");
  expect(preview2?.affected_files).toBe(0);
  expect(readFileSync(path.join(repo, "sub", "tracked.txt"), "utf8")).toBe(
    "v1\n",
  );
  expect(existsSync(path.join(repo, "extra.txt"))).toBe(false);

  // A rejected rewind in the queue must not poison subsequent queued operations on the same repo.
  if (process.platform !== "win32") {
    writeFileSync(path.join(outside, "tracked.txt"), "outside\n");
    rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    symlinkSync(outside, path.join(repo, "sub"));
    await expect(
      service.executeRewind({
        repo_root: repo,
        address: "a",
        message_id: "turn-0",
        mode: "code",
      }),
    ).rejects.toThrow(/outside repository root/u);
    rmSync(path.join(repo, "sub"), { force: true });
    const recovered = await service.executeRewind({
      repo_root: repo,
      address: "a",
      message_id: "turn-0",
      mode: "code",
    });
    expect(recovered?.code_restored).toBe(true);
    expect(readFileSync(path.join(repo, "sub", "tracked.txt"), "utf8")).toBe(
      "v1\n",
    );
    expect(readFileSync(path.join(outside, "tracked.txt"), "utf8")).toBe(
      "outside\n",
    );
  }
});

it.each([256, 1048575, 1048576, 1048577, 1100000, 2097155])(
  "reads a %i-byte middle record without gaps at archive window boundaries",
  async (bytes) => {
    const { service, stateDir } = setup();
    const dir = path.join(stateDir, ".claude", "projects", "demo");
    mkdirSync(dir, { recursive: true });
    const record = (text: string, metadata = "") =>
      JSON.stringify({
        type: "user",
        sessionId: "window",
        cwd: stateDir,
        text,
        metadata,
      }) + "\n";
    const first = record("first");
    const middle = record(
      "middle \u2603",
      "x".repeat(bytes - Buffer.byteLength(record("middle \u2603"))),
    );
    const last = record("last");
    const content = first + middle + last;
    const file = path.join(dir, "window.jsonl");
    writeFileSync(file, content);
    const id = (await service.listArchive()).entries.find(
      (e) => e.session_id === "window",
    )!.id;
    const firstEnd = Buffer.byteLength(first);
    const middleEnd = firstEnd + bytes;
    const end = Buffer.byteLength(content);
    const lastPage = await service.getArchiveConversation(id, 1);
    expect(lastPage).toMatchObject({
      supported: true,
      items: [{ id: "arc." + middleEnd, text: "last" }],
      start: middleEnd,
      end,
      has_more: true,
    });
    const middlePage = await service.getArchiveConversation(
      id,
      1,
      Number(lastPage!.start),
    );
    expect(middlePage).toMatchObject({
      supported: true,
      items: [{ id: "arc." + firstEnd, text: "middle \u2603" }],
      start: firstEnd,
      end: middleEnd,
      has_more: true,
    });
    const firstPage = await service.getArchiveConversation(
      id,
      1,
      Number(middlePage!.start),
    );
    expect(firstPage).toMatchObject({
      supported: true,
      items: [{ id: "arc.0", text: "first" }],
      start: 0,
      end: firstEnd,
      has_more: false,
    });
    expect(await service.getArchiveConversation(id, 3)).toMatchObject({
      start: 0,
      end,
      has_more: false,
      items: [{ text: "first" }, { text: "middle \u2603" }, { text: "last" }],
    });
    expect(readFileSync(file, "utf8")).toBe(content);
  },
);
