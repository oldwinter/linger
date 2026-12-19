import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileOrganizerBridge } from "./file-organizer.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: execute,
}));

const pick = { action: "pick", tenantId: "tenant", computerId: "local" };
const sandboxes: string[] = [];
async function setup() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "organizer-"));
  sandboxes.push(temp);
  const folder = path.join(temp, "chosen");
  await mkdir(folder);
  const config = {
    tenantId: "tenant",
    computerId: "local",
    ownerActorId: "owner",
    serverUrl: "http://localhost:1234",
  };
  const host = {
    config: () => config,
    home: path.join(temp, "internal"),
    userData: path.join(temp, "data"),
    signedInAs: vi.fn(async () => true),
    confirm: vi.fn(async () => true),
    pick: vi.fn(async () => folder),
    executable: () => path.join(temp, "daemon"),
  };
  const input = vi.fn();
  execute.mockImplementation((_file, _args, _opts, done) => ({
    stdin: {
      on: vi.fn(),
      end: (text: string) => {
        input(JSON.parse(text));
        done(
          null,
          JSON.stringify({
            plan: {
              rootId: "root",
              rules: [],
              skipped: 0,
              items: [
                {
                  source: "file.txt",
                  group: "Documents",
                  folder: "Documents",
                  name: "file.txt",
                  state: "pending",
                  stamp: "private",
                },
              ],
            },
            batches: [],
            more: false,
          }),
        );
      },
    },
  }));
  return { bridge: new FileOrganizerBridge(host), host, config, input };
}
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(
    sandboxes
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("accepts only picker output and an authenticated enrollment, never an IPC path or plan", async () => {
  const { bridge, host, config } = await setup();
  expect(await bridge.invoke({ ...pick, root: "/" })).toEqual({
    code: "invalid",
  });
  expect(await bridge.invoke({ ...pick, computerId: "other" })).toEqual({
    code: "denied",
  });
  expect(host.pick).not.toHaveBeenCalled();
  host.signedInAs.mockResolvedValueOnce(false);
  expect(await bridge.invoke(pick)).toEqual({ code: "denied" });
  expect(execute).not.toHaveBeenCalled();
  const { view } = await bridge.invoke(pick);
  expect(view?.folder).toBe("chosen");
  expect(JSON.stringify(view)).not.toContain("private");
  const run = { action: "run", token: view!.token };
  expect(await bridge.invoke({ ...run, plan: {} })).toEqual({
    code: "invalid",
  });
  config.ownerActorId = "different";
  expect(await bridge.invoke(run)).toEqual({ code: "denied" });
  expect(host.confirm).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
});

it("requires native consent, rechecks the account, and consumes the exact preview once", async () => {
  const { bridge, host, input } = await setup();
  const { view } = await bridge.invoke(pick);
  const run = { action: "run", token: view!.token };
  host.confirm.mockResolvedValueOnce(false);
  expect(await bridge.invoke(run)).toEqual({ code: "cancelled" });
  host.signedInAs.mockResolvedValueOnce(false);
  expect(await bridge.invoke(run)).toEqual({ code: "denied" });
  expect(input).toHaveBeenCalledTimes(1);
  const updated = await bridge.invoke(run);
  expect(input.mock.calls[1]?.[0].plan.items[0].stamp).toBe("private");
  expect(await bridge.invoke(run)).toEqual({ code: "denied" });
  await bridge.invoke({ action: "close", token: updated.view!.token });
  expect(
    await bridge.invoke({ action: "run", token: updated.view!.token }),
  ).toEqual({ code: "denied" });
});

it("blocks concurrent submissions and revokes a pending confirmation on close", async () => {
  const { bridge, host } = await setup();
  const { view } = await bridge.invoke(pick);
  const run = { action: "run", token: view!.token };
  let resolveApproval!: (value: boolean) => void;
  const approval = new Promise<boolean>((resolve) => {
    resolveApproval = resolve;
  });
  host.confirm.mockReturnValueOnce(approval);
  const pending = bridge.invoke(run);
  expect(await bridge.invoke(run)).toEqual({ code: "busy" });
  await bridge.invoke({ action: "close", token: view!.token });
  resolveApproval(true);
  expect(await pending).toEqual({ code: "stopped" });
  expect(execute).toHaveBeenCalledTimes(1);
});
